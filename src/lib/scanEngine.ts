import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { makeScanSink, parseXmlStream, type DbLoad } from "./xmlscan";
import { loadScanConfig, type ScanConfig } from "./scanConfig";
import { getRuntime } from "./scanExec";
import { runRustScan, tempRoot, type ScanReason } from "./rustScan";
import { canonEqual, describeDivergence, mergeLoad } from "./rustScanValidate";
import type { XmlSource } from "./xmlSource";

/**
 * Hybrid dispatcher for the wanted-object XML scan.
 *
 *   off     - JavaScript only (the default; deploying changes nothing).
 *   shadow  - run Rust and JavaScript on the same bytes, compare, always serve JavaScript.
 *   auto    - prefer Rust for eligible files, fall back to JavaScript on any doubt.
 *
 * Rust can only make a request faster or equal: it can never change the response. Every failure
 * path replays the same bytes through the unmodified `parseXmlStream`/`makeScanSink` pipeline.
 */

export type ScanMetrics = {
  rustRuns: number;
  jsRuns: number;
  fallbacks: number;
  mismatches: number;
  lastReason: ScanReason | "start";
};

const metrics: ScanMetrics = { rustRuns: 0, jsRuns: 0, fallbacks: 0, mismatches: 0, lastReason: "start" };

export function getScanMetrics(): ScanMetrics {
  return { ...metrics };
}

export function __resetScanMetricsForTests(): void {
  metrics.rustRuns = 0;
  metrics.jsRuns = 0;
  metrics.fallbacks = 0;
  metrics.mismatches = 0;
  metrics.lastReason = "start";
}

const warned = new Set<string>();

function warnConfigOnce(warnings: string[]): void {
  for (const w of warnings) {
    if (warned.has(w)) continue;
    warned.add(w);
    console.warn(`[xml-scan] ${w}`);
  }
}

export function __resetConfigWarningsForTests(): void {
  warned.clear();
}

function logScan(
  cfg: ScanConfig,
  fields: {
    engine: "js" | "rust";
    mode: string;
    reason: ScanReason;
    bytes: number;
    scanned: number;
    matched: number;
    ms: number;
    rustMs?: number;
    detail?: string;
  },
): void {
  if (!cfg.log) return;
  console.log(
    JSON.stringify({
      event: "xml_scan",
      mode: fields.mode,
      engine: fields.engine,
      reason: fields.reason,
      bytes: fields.bytes,
      scanned: fields.scanned,
      matched: fields.matched,
      ms: Math.round(fields.ms),
      ...(fields.rustMs === undefined ? {} : { rustMs: Math.round(fields.rustMs) }),
      ...(fields.detail ? { detail: fields.detail } : {}),
    }),
  );
}

async function drain(src: AsyncIterable<Buffer | Uint8Array>): Promise<void> {
  for await (const _c of src) void _c;
}

async function runJs(
  src: AsyncIterable<Buffer | Uint8Array>,
  wanted: Set<string>,
  wantedParams: Set<string> | null,
  into: DbLoad,
): Promise<void> {
  await parseXmlStream(src, makeScanSink(wanted, wantedParams, into));
}

function jsFromPath(filePath: string): AsyncIterable<Buffer> {
  return fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
}

/**
 * Copies a non-replayable stream to a private temp directory so both engines can read the same
 * bytes. Returns the file and a cleanup that removes the whole directory.
 */
async function spool(
  src: AsyncIterable<Buffer | Uint8Array>,
): Promise<{ path: string; size: number; cleanup: () => Promise<void> }> {
  const dir = await fsp.mkdtemp(path.join(tempRoot(), "netact-scan-spool-"));
  const file = path.join(dir, "input.xml");
  const out = fs.createWriteStream(file);
  let size = 0;
  try {
    for await (const c0 of src) {
      const c = Buffer.isBuffer(c0) ? c0 : Buffer.from(c0.buffer, c0.byteOffset, c0.byteLength);
      size += c.length;
      if (!out.write(c)) {
        await new Promise<void>((resolve, reject) => {
          out.once("drain", resolve);
          out.once("error", reject);
        });
      }
    }
    await new Promise<void>((resolve, reject) =>
      out.end((e?: Error | null) => (e ? reject(e) : resolve())),
    );
    return {
      path: file,
      size,
      cleanup: async () => {
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
      },
    };
  } catch (e) {
    out.destroy();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/**
 * Scans one XML source into `into`.
 *
 * The caller owns `into`; a Rust result is validated in full before any of it is merged, so a
 * malformed or failed child leaves the aggregate untouched and JavaScript produces the answer.
 */
export async function scanXml(
  input: XmlSource,
  wanted: Set<string>,
  wantedParams: Set<string> | null,
  into: DbLoad,
): Promise<void> {
  const { config: cfg, warnings } = loadScanConfig();
  warnConfigOnce(warnings);

  const started = Date.now();
  const beforeScanned = into.scanned;
  const beforeMatched = into.objects.size;
  const params = wantedParams !== null && wantedParams.size > 0 ? wantedParams : null;
  const bytes = input.bytes;

  const finish = (engine: "js" | "rust", reason: ScanReason, rustMs?: number, detail?: string) => {
    metrics.lastReason = reason;
    logScan(cfg, {
      engine,
      mode: cfg.mode,
      reason,
      bytes,
      scanned: into.scanned - beforeScanned,
      matched: into.objects.size - beforeMatched,
      ms: Date.now() - started,
      rustMs,
      detail,
    });
  };

  // No wanted objects: drain (a piped archive member must still be consumed) exactly as before.
  if (wanted.size === 0) {
    await drain(input);
    metrics.jsRuns++;
    finish("js", "not_eligible");
    return;
  }

  if (cfg.mode === "off") {
    await runJs(input.openStream(), wanted, params, into);
    metrics.jsRuns++;
    finish("js", "mode_off");
    return;
  }

  const tooSmall = () => (bytes > 0 ? bytes < cfg.minBytes : false);
  if (tooSmall()) {
    await runJs(input.openStream(), wanted, params, into);
    metrics.jsRuns++;
    finish("js", "too_small");
    return;
  }

  const deadline = started + cfg.timeoutMs;

  // One replayable on-disk source for both engines: an existing path, or a spool of the stream.
  let sourcePath: string;
  let sourceBytes = bytes;
  let cleanup: (() => Promise<void>) | null = null;

  if (input.path) {
    sourcePath = input.path;
  } else {
    const sp = await spool(input.openStream());
    sourcePath = sp.path;
    sourceBytes = sp.size;
    cleanup = sp.cleanup;
  }

  try {
    // Unknown size was decided above; a spooled file may still turn out to be below the threshold.
    if (sourceBytes > 0 && sourceBytes < cfg.minBytes) {
      await runJs(jsFromPath(sourcePath), wanted, params, into);
      metrics.jsRuns++;
      finish("js", "too_small");
      return;
    }

    const runtime = getRuntime(cfg);
    const ready = await runtime.ready();
    if (!ready.ok) {
      await runJs(jsFromPath(sourcePath), wanted, params, into);
      metrics.jsRuns++;
      metrics.fallbacks++;
      finish("js", ready.reason);
      return;
    }

    const release = await runtime.sem.acquire(deadline);
    if (!release) {
      await runJs(jsFromPath(sourcePath), wanted, params, into);
      metrics.jsRuns++;
      metrics.fallbacks++;
      finish("js", "queue_timeout");
      return;
    }

    let outcome: Awaited<ReturnType<typeof runRustScan>>;
    try {
      outcome = await runRustScan(sourcePath, wanted, params, cfg, deadline, runtime);
    } finally {
      release();
    }

    if (!outcome.ok) {
      runtime.noteFailure();
      await runJs(jsFromPath(sourcePath), wanted, params, into);
      metrics.jsRuns++;
      metrics.fallbacks++;
      finish("js", outcome.reason, outcome.ms, outcome.detail);
      return;
    }
    runtime.noteSuccess();

    if (cfg.mode === "shadow") {
      const jsLoad: DbLoad = { objects: new Map(), filesRead: 0, scanned: 0 };
      await runJs(jsFromPath(sourcePath), wanted, params, jsLoad);
      metrics.jsRuns++;
      metrics.rustRuns++;
      // Shadow always serves the JavaScript result; the Rust result is compared, never merged.
      // Merge BEFORE finish() so the log's scanned/matched deltas reflect the served result.
      mergeLoad(into, jsLoad);
      if (!canonEqual(jsLoad, outcome.load)) {
        metrics.mismatches++;
        finish("js", "shadow_mismatch", outcome.ms, describeDivergence(jsLoad, outcome.load));
      } else {
        finish("js", "shadow_ok", outcome.ms);
      }
      return;
    }

    // auto: validated Rust result only.
    mergeLoad(into, outcome.load);
    metrics.rustRuns++;
    finish("rust", "ok", outcome.ms);
  } finally {
    if (cleanup) await cleanup();
  }
}
