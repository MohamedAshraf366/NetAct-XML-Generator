import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ScanConfig, ScanMode } from "./scanConfig";
import { runProcess, type ScanRuntime } from "./scanExec";
import { parseScanResult, ScanResultError } from "./rustScanValidate";
import type { DbLoad } from "./xmlscan";

/**
 * One Rust scan = one private temp directory: wanted set, parameter set and `result.json`. The
 * directory is always removed, whatever the outcome, and the input file is never touched (it may be
 * a caller-owned upload).
 */

export type ScanReason =
  | "ok"
  | "mode_off"
  | "not_eligible"
  | "too_small"
  | "shadow_ok"
  | "shadow_mismatch"
  | "bin_missing"
  | "health_failed"
  | "breaker_open"
  | "queue_timeout"
  | "spawn_error"
  | "timeout"
  | "exit_nonzero"
  | "output_too_large"
  | "invalid_json"
  | "invalid_result"
  | "dn_outside_wanted"
  | "duplicate_dn"
  | "param_outside_wanted"
  | "cls_mismatch"
  | "internal_error";

export type RustScanOutcome =
  | { ok: true; load: DbLoad; ms: number }
  | { ok: false; reason: ScanReason; ms: number; detail?: string };

export function tempRoot(): string {
  return process.env.NETACT_TMP_DIR || os.tmpdir();
}

let swept = false;

/** Removes abandoned `netact-scan-*` directories from earlier hard-killed processes. */
export async function sweepOrphanScanDirs(maxAgeMs = 60 * 60 * 1000): Promise<void> {
  if (swept) return;
  swept = true;
  let entries: string[];
  try {
    entries = await fsp.readdir(tempRoot());
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith("netact-scan-")) continue;
    const dir = path.join(tempRoot(), name);
    try {
      const st = await fsp.stat(dir);
      if (st.isDirectory() && now - st.mtimeMs > maxAgeMs) {
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    } catch {
      /* another process may own it */
    }
  }
}

export function __resetSweepForTests(): void {
  swept = false;
}

async function removeTempDir(dir: string): Promise<void> {
  try {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    /* the orphan sweeper picks it up later */
  }
}

const shortDetail = (s: string): string => s.trim().split(/\r?\n/)[0].slice(0, 200);

/**
 * Log-safe error detail. Structured scan logs must never contain distNames, parameter
 * values, or absolute filesystem paths (validation messages embed distNames; spawn/OS
 * messages embed paths) — so details are reduced to stable codes. Child stderr (the only
 * free-text source) is additionally scrubbed of the paths this scan knows about and of
 * any remaining absolute Windows/UNC/POSIX paths.
 */
function errorCode(e: unknown): string {
  const err = e as { code?: unknown; name?: unknown } | null;
  if (err && typeof err.code === "string" && err.code.length > 0) return err.code;
  if (err && typeof err.name === "string" && err.name.length > 0) return err.name;
  return "error";
}

function sanitizeDetail(text: string, hide: string[] = []): string {
  let out = shortDetail(text);
  for (const h of hide) {
    if (h) out = out.split(h).join("<path>");
  }
  out = out.replace(/[A-Za-z]:\\[^\s'"]*/g, "<path>");
  out = out.replace(/\\\\[^\s'"]+/g, "<path>");
  out = out.replace(/(^|[\s:'"])\/(?:[^\s/:*?"<>|]+\/)+[^\s/:*?"<>|]*/g, "$1<path>");
  return out;
}

function reasonForValidation(e: ScanResultError): ScanReason {
  switch (e.code) {
    case "invalid_json":
      return "invalid_json";
    case "dn_outside_wanted":
      return "dn_outside_wanted";
    case "duplicate_dn":
      return "duplicate_dn";
    case "param_outside_wanted":
      return "param_outside_wanted";
    case "cls_mismatch":
      return "cls_mismatch";
    default:
      return "invalid_result";
  }
}

/**
 * Runs the scanner against an on-disk XML file. The caller guarantees `sourcePath` is replayable
 * (the original upload or a temporary spool) and owns its lifetime.
 */
export async function runRustScan(
  sourcePath: string,
  wanted: Set<string>,
  wantedParams: Set<string> | null,
  cfg: ScanConfig,
  deadline: number,
  runtime: ScanRuntime,
): Promise<RustScanOutcome> {
  const started = Date.now();
  const remaining = deadline - started;
  if (remaining <= 0) return { ok: false, reason: "queue_timeout", ms: 0 };

  await sweepOrphanScanDirs().catch(() => {});

  let dir: string;
  try {
    dir = await fsp.mkdtemp(path.join(tempRoot(), "netact-scan-"));
  } catch (e) {
    return { ok: false, reason: "internal_error", ms: Date.now() - started, detail: errorCode(e) };
  }

  try {
    const wantedPath = path.join(dir, "wanted.txt");
    const paramsPath = path.join(dir, "params.txt");
    const outPath = path.join(dir, "result.json");

    const useParams =
      wantedParams !== null && wantedParams.size > 0 ? wantedParams : null;

    const writes: Promise<unknown>[] = [
      fsp.writeFile(wantedPath, [...wanted].join("\n"), "utf8"),
    ];
    if (useParams) writes.push(fsp.writeFile(paramsPath, [...useParams].join("\n"), "utf8"));
    await Promise.all(writes);

    const args = [
      "--xml",
      sourcePath,
      "--wanted",
      wantedPath,
      "--params",
      useParams ? paramsPath : "-",
      "--out",
      outPath,
    ];

    const timeoutMs = Math.max(1, Math.min(cfg.timeoutMs, deadline - Date.now()));
    const proc = await runProcess(cfg.binPath, args, { timeoutMs });
    const ms = Date.now() - started;

    if (proc.spawnError) {
      const reason: ScanReason =
        proc.spawnError.code === "ENOENT" || proc.spawnError.code === "EACCES" ? "bin_missing" : "spawn_error";
      return { ok: false, reason, ms, detail: errorCode(proc.spawnError) };
    }
    if (proc.timedOut) return { ok: false, reason: "timeout", ms };
    if (proc.code !== 0) {
      return {
        ok: false,
        reason: "exit_nonzero",
        ms,
        detail: `exit ${proc.code ?? "signal " + (proc.signal ?? "?")}${proc.stderr ? `: ${sanitizeDetail(proc.stderr, [sourcePath, dir, tempRoot()])}` : ""}`,
      };
    }

    let size: number;
    try {
      const st = await fsp.stat(outPath);
      size = st.size;
    } catch (e) {
      return { ok: false, reason: "internal_error", ms, detail: errorCode(e) };
    }
    if (size === 0) return { ok: false, reason: "invalid_json", ms, detail: "empty output" };
    if (size > cfg.maxOutputBytes) {
      return { ok: false, reason: "output_too_large", ms, detail: `${size} bytes` };
    }

    let raw: string;
    try {
      raw = await fsp.readFile(outPath, "utf8");
    } catch (e) {
      return { ok: false, reason: "internal_error", ms, detail: errorCode(e) };
    }

    try {
      const load = parseScanResult(raw, wanted, wantedParams);
      return { ok: true, load, ms };
    } catch (e) {
      if (e instanceof ScanResultError) {
        // Code only: the message embeds the offending distName/parameter name.
        return { ok: false, reason: reasonForValidation(e), ms, detail: e.code };
      }
      return { ok: false, reason: "invalid_result", ms, detail: errorCode(e) };
    }
  } catch (e) {
    return { ok: false, reason: "internal_error", ms: Date.now() - started, detail: errorCode(e) };
  } finally {
    await removeTempDir(dir);
  }
}

/** Mode-aware debug helper used in log lines. */
export function engineForMode(mode: ScanMode): "js" | "rust" {
  return mode === "auto" ? "rust" : "js";
}

/** True when a filesystem path exists and is a regular file (cheap readiness check). */
export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
