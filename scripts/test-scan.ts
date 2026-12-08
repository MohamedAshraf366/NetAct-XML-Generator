/**
 * Fault-injection and safety tests:  npm run test:scan
 *
 * No real binary is needed: a fake spawn simulates missing/hanging/crashing children and malformed
 * results, and the suite proves that every failure path still returns the JavaScript answer.
 *
 * Covers: config precedence, result validation, atomic merge, shadow semantics, timeout,
 * output cap, breaker, queue timeout, concurrency cap, spool/no-spool, temp cleanup.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { loadScanConfig, builtInThresholdMb, defaultBinPath } from "../src/lib/scanConfig";
import { DeadlineSemaphore, __resetRuntimeForTests, __setSpawnForTests } from "../src/lib/scanExec";
import {
  __resetConfigWarningsForTests,
  __resetScanMetricsForTests,
  getScanMetrics,
  scanXml,
} from "../src/lib/scanEngine";
import {
  canonEqual,
  canonOf,
  mergeLoad,
  parseScanResult,
  ScanResultError,
  type Canon,
} from "../src/lib/rustScanValidate";
import { __resetSweepForTests } from "../src/lib/rustScan";
import { makeScanSink, parseXmlStream, type DbLoad } from "../src/lib/xmlscan";
import { makeXmlSource } from "../src/lib/xmlSource";

const MB = 1024 * 1024;
const tmpRoot = path.join(os.tmpdir(), `netact-scan-tests-${process.pid}-${Date.now().toString(36)}`);

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e instanceof Error ? e.message : String(e)}`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/* ------------------------------------------------------------------ fixtures */

const D1 = "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1";
const D2 = "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-2";
const D3 = "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-3";
const WANTED = new Set([D1, D2, D3]);
const PARAMS = new Set(["angle", "pMax"]);

function sampleXml(cells = 3): string {
  const objects: string[] = [];
  for (let i = 1; i <= cells; i++) {
    objects.push(
      `<managedObject class="NOKLTE:LNCEL" version="xL24R3_2413_110" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-${i}">` +
        `<p name="angle">${10 + i}</p><p name="pMax">${30 + i}</p><p name="other">ignored</p>` +
        `</managedObject>`,
    );
  }
  return `<?xml version="1.0"?><raml xmlns="raml21.xsd" version="2.1"><cmData type="actual">${objects.join("")}</cmData></raml>`;
}

const XML = sampleXml();
const XML_BYTES = Buffer.byteLength(XML);

function emptyLoad(): DbLoad {
  return { objects: new Map(), filesRead: 0, scanned: 0 };
}

async function reference(xmlText = XML, wanted = WANTED, params = PARAMS): Promise<DbLoad> {
  const into = emptyLoad();
  await parseXmlStream(
    (async function* () {
      yield Buffer.from(xmlText);
    })(),
    makeScanSink(wanted, params, into),
  );
  return into;
}

function memorySource(xmlText = XML) {
  return makeXmlSource(
    async function* () {
      yield Buffer.from(xmlText);
    },
    Buffer.byteLength(xmlText),
  );
}

/* ------------------------------------------------------------------ fake spawn */

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  constructor(private readonly onKill: () => void) {
    super();
  }
  kill(): boolean {
    this.killed = true;
    this.onKill();
    return true;
  }
}

type FakeCtx = {
  args: string[];
  child: FakeChild;
  outPath?: string;
  close: (code?: number) => void;
};

let scanCalls = 0;
let active = 0;
let maxActive = 0;

function installFake(behavior: (ctx: FakeCtx) => void): void {
  scanCalls = 0;
  active = 0;
  maxActive = 0;
  __setSpawnForTests(((bin: string, args: string[]) => {
    let child!: FakeChild;
    child = new FakeChild(() => setImmediate(() => child.emit("close", null, "SIGKILL")));
    setImmediate(() => {
      if (args[0] === "--version") {
        child.emit("close", 0, null);
        return;
      }
      scanCalls++;
      active++;
      maxActive = Math.max(maxActive, active);
      child.once("close", () => {
        active--;
      });
      const oi = args.indexOf("--out");
      const outPath = oi >= 0 ? args[oi + 1] : undefined;
      const close = (code = 0) => child.emit("close", code, null);
      try {
        behavior({ args, child, outPath, close });
      } catch (e) {
        child.emit("error", e);
      }
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn);
}

function writeAndClose(canon: Canon | string, code = 0) {
  return (ctx: FakeCtx) => {
    if (!ctx.outPath) return ctx.close(code);
    fs.writeFileSync(ctx.outPath, typeof canon === "string" ? canon : JSON.stringify(canon));
    ctx.close(code);
  };
}

/* ------------------------------------------------------------------ env */

type EnvOpts = {
  mode?: "off" | "shadow" | "auto";
  bin?: string;
  concurrency?: number;
  timeoutMs?: number;
  maxOutputMb?: number;
  healthTtlMs?: number;
};

const ENV_KEYS = [
  "RUST_SCAN_MODE",
  "RUST_SCAN_BIN",
  "RUST_SCAN_MIN_MB",
  "RUST_SCAN_MIN_MB_WINDOWS",
  "RUST_SCAN_MIN_MB_LINUX",
  "RUST_SCAN_CONCURRENCY",
  "RUST_SCAN_TIMEOUT_MS",
  "RUST_SCAN_MAX_OUTPUT_MB",
  "RUST_SCAN_HEALTH_TTL_MS",
  "RUST_SCAN_LOG",
];

function configure(opts: EnvOpts = {}): void {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.RUST_SCAN_MODE = opts.mode ?? "auto";
  process.env.RUST_SCAN_BIN = opts.bin ?? "fake-rust-scan";
  process.env.RUST_SCAN_MIN_MB = "0";
  process.env.RUST_SCAN_CONCURRENCY = String(opts.concurrency ?? 1);
  process.env.RUST_SCAN_TIMEOUT_MS = String(opts.timeoutMs ?? 5_000);
  process.env.RUST_SCAN_MAX_OUTPUT_MB = String(opts.maxOutputMb ?? 256);
  process.env.RUST_SCAN_HEALTH_TTL_MS = String(opts.healthTtlMs ?? 10_000);
  process.env.RUST_SCAN_LOG = "0";
  process.env.NETACT_TMP_DIR = tmpRoot;
  __resetRuntimeForTests();
  __resetScanMetricsForTests();
  __resetConfigWarningsForTests();
  __resetSweepForTests();
}

async function scan(source = memorySource(), target = emptyLoad()): Promise<DbLoad> {
  await scanXml(source, WANTED, PARAMS, target);
  return target;
}

function scanDirs(): string[] {
  try {
    return fs.readdirSync(tmpRoot).filter((n) => n.startsWith("netact-scan-"));
  } catch {
    return [];
  }
}

async function waitFor(pred: () => boolean, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

/* ------------------------------------------------------------------ tests */

async function main(): Promise<void> {
  await fsp.mkdir(tmpRoot, { recursive: true });

  await test("config defaults: off, platform threshold, bounded concurrency", () => {
    const { config } = loadScanConfig({});
    assert(config.mode === "off", `mode=${config.mode}`);
    assert(config.minBytes === builtInThresholdMb() * MB, `minBytes=${config.minBytes}`);
    assert(config.concurrency >= 1 && config.concurrency <= 2, `concurrency=${config.concurrency}`);
    assert(config.timeoutMs === 120_000, `timeout=${config.timeoutMs}`);
    assert(config.maxOutputBytes === 256 * MB, `maxOutput=${config.maxOutputBytes}`);
    assert(config.binPath === defaultBinPath(), `bin=${config.binPath}`);
  });

  await test("config threshold precedence: platform > global > default", () => {
    const platformVar = process.platform === "win32" ? "RUST_SCAN_MIN_MB_WINDOWS" : "RUST_SCAN_MIN_MB_LINUX";
    const a = loadScanConfig({ [platformVar]: "5", RUST_SCAN_MIN_MB: "9" });
    assert(a.config.minBytes === 5 * MB, `platform wins: ${a.config.minBytes}`);
    const b = loadScanConfig({ RUST_SCAN_MIN_MB: "9" });
    assert(b.config.minBytes === 9 * MB, `global override: ${b.config.minBytes}`);
    const c = loadScanConfig({ [platformVar]: "nope" });
    assert(c.config.minBytes === builtInThresholdMb() * MB, `invalid falls back: ${c.config.minBytes}`);
    assert(c.warnings.length === 1, `expected one warning, got ${c.warnings.length}`);
    const zero = loadScanConfig({ [platformVar]: "0" });
    assert(zero.config.minBytes === 0, "zero is a valid threshold");
  });

  await test("config rejects enforce and invalid values", () => {
    const a = loadScanConfig({ RUST_SCAN_MODE: "enforce" });
    assert(a.config.mode === "off", `enforce -> ${a.config.mode}`);
    assert(a.warnings.some((w) => w.includes("enforce")), "no enforce warning");
    const b = loadScanConfig({ RUST_SCAN_MODE: "AUTO" });
    assert(b.config.mode === "auto", "case-insensitive auto");
    const c = loadScanConfig({ RUST_SCAN_CONCURRENCY: "-2" });
    assert(c.config.concurrency >= 1, "negative concurrency rejected");
  });

  await test("validation rejects malformed results", async () => {
    const good = canonOf(await reference());
    const tryBad = (raw: string, code: string, params: Set<string> | null = PARAMS) => {
      try {
        parseScanResult(raw, WANTED, params);
      } catch (e) {
        assert(e instanceof ScanResultError, "not a ScanResultError");
        assert(e.code === code, `expected ${code}, got ${e.code}`);
        return;
      }
      throw new Error(`expected ${code}`);
    };
    tryBad("{not json", "invalid_json");
    tryBad(JSON.stringify({ scanned: -1, objects: [] }), "invalid_result");
    tryBad(JSON.stringify({ scanned: 1, objects: {} }), "invalid_result");
    tryBad(JSON.stringify({ scanned: 1, objects: [{ dn: "x", cls: "NOKLTE:LNCEL", version: "", p: {} }] }), "dn_outside_wanted");
    tryBad(
      JSON.stringify({ scanned: 2, objects: [good.objects[0], good.objects[0]] }),
      "duplicate_dn",
    );
    tryBad(
      JSON.stringify({
        scanned: 1,
        objects: [{ ...good.objects[0], p: { notWanted: "x" } }],
      }),
      "param_outside_wanted",
    );
    tryBad(
      JSON.stringify({ scanned: 1, objects: [{ ...good.objects[0], cls: "WRONG:X" }] }),
      "cls_mismatch",
    );
    tryBad(
      JSON.stringify({ scanned: 1, objects: [{ ...good.objects[0], p: { angle: 5 } }] }),
      "invalid_result",
    );
    const ok = parseScanResult(JSON.stringify(good), WANTED, PARAMS);
    assert(canonEqual(ok, await reference()), "valid result changed");
  });

  await test("mergeLoad reproduces last-file-wins semantics", async () => {
    const into = emptyLoad();
    const a: DbLoad = {
      objects: new Map([[D1, { cls: "NOKLTE:LNCEL", version: "v1", p: { angle: "1", pMax: "2" } }]]),
      filesRead: 0,
      scanned: 4,
    };
    const b: DbLoad = {
      objects: new Map([[D1, { cls: "NOKLTE:LNCEL", version: "", p: { angle: "9" } }]]),
      filesRead: 0,
      scanned: 3,
    };
    mergeLoad(into, a);
    mergeLoad(into, b);
    const o = into.objects.get(D1)!;
    assert(into.scanned === 7, `scanned=${into.scanned}`);
    assert(o.version === "v1", `version=${o.version}`);
    assert(o.p.angle === "9" && o.p.pMax === "2", `p=${JSON.stringify(o.p)}`);
  });

  await test("off mode never spawns the binary", async () => {
    configure({ mode: "off" });
    installFake(() => {
      throw new Error("must not spawn");
    });
    const got = await scan();
    assert(scanCalls === 0, `spawned ${scanCalls} times`);
    assert(canonEqual(got, await reference()), "off result changed");
    assert(getScanMetrics().jsRuns === 1 && getScanMetrics().rustRuns === 0, "metrics wrong");
  });

  await test("auto success uses the Rust result", async () => {
    configure();
    const ref = await reference();
    installFake(writeAndClose(canonOf(ref)));
    const got = await scan();
    assert(canonEqual(got, ref), "result differs from the reference");
    const m = getScanMetrics();
    assert(m.rustRuns === 1 && m.jsRuns === 0 && m.fallbacks === 0, JSON.stringify(m));
  });

  await test("invalid JSON falls back to JavaScript", async () => {
    configure();
    installFake(writeAndClose("{truncated"));
    const got = await scan();
    assert(canonEqual(got, await reference()), "fallback result differs");
    const m = getScanMetrics();
    assert(m.fallbacks === 1 && m.jsRuns === 1 && m.rustRuns === 0, JSON.stringify(m));
    assert(m.lastReason === "invalid_json", `reason=${m.lastReason}`);
  });

  await test("non-zero exit falls back", async () => {
    configure();
    installFake((ctx) => ctx.close(1));
    const got = await scan();
    assert(canonEqual(got, await reference()), "fallback result differs");
    assert(getScanMetrics().lastReason === "exit_nonzero", `reason=${getScanMetrics().lastReason}`);
  });

  await test("timeout kills the child and falls back", async () => {
    configure({ timeoutMs: 120 });
    installFake(() => {
      /* hang until killed */
    });
    const t = Date.now();
    const got = await scan();
    const elapsed = Date.now() - t;
    assert(canonEqual(got, await reference()), "fallback result differs");
    assert(getScanMetrics().lastReason === "timeout", `reason=${getScanMetrics().lastReason}`);
    assert(elapsed >= 100 && elapsed < 2_000, `elapsed=${elapsed}`);
  });

  await test("output over the size cap falls back", async () => {
    configure({ maxOutputMb: 1 });
    installFake((ctx) => {
      fs.writeFileSync(ctx.outPath!, Buffer.alloc(2 * MB, 0x20));
      ctx.close(0);
    });
    const got = await scan();
    assert(canonEqual(got, await reference()), "fallback result differs");
    assert(getScanMetrics().lastReason === "output_too_large", `reason=${getScanMetrics().lastReason}`);
  });

  await test("missing binary falls back with bin_missing", async () => {
    configure({ bin: path.join(tmpRoot, "missing-dir", "rust-scan-does-not-exist") });
    __setSpawnForTests(null); // use the real spawn so ENOENT happens
    const got = await scan();
    assert(canonEqual(got, await reference()), "fallback result differs");
    assert(getScanMetrics().lastReason === "bin_missing", `reason=${getScanMetrics().lastReason}`);
  });

  await test("spawn ENOEXEC falls back with spawn_error", async () => {
    configure();
    installFake((ctx) => {
      const e = Object.assign(new Error("not a valid executable"), { code: "ENOEXEC" });
      ctx.child.emit("error", e);
    });
    const got = await scan();
    assert(canonEqual(got, await reference()), "fallback result differs");
    assert(getScanMetrics().lastReason === "spawn_error", `reason=${getScanMetrics().lastReason}`);
  });

  await test("atomic: a result that fails validation is not partially merged", async () => {
    configure();
    const good = canonOf(await reference());
    installFake(
      writeAndClose({
        scanned: 1,
        objects: [
          good.objects[0],
          { dn: "PLMN-PLMN/MRBTS-9/LNBTS-9/LNCEL-9", cls: "NOKLTE:LNCEL", version: "", p: {} },
        ],
      }),
    );
    const got = await scan();
    assert(canonEqual(got, await reference()), "partial Rust merge detected");
    assert(got.objects.size === 3 && got.scanned === 3, `objects=${got.objects.size} scanned=${got.scanned}`);
    assert(getScanMetrics().lastReason === "dn_outside_wanted", `reason=${getScanMetrics().lastReason}`);
  });

  await test("structured logs never contain distNames or filesystem paths", async () => {
    configure();
    process.env.RUST_SCAN_LOG = "1";
    const sentinel = "PLMN-PLMN/MRBTS-SENTINELLEAK/LNBTS-9/LNCEL-9";
    installFake(
      writeAndClose({
        scanned: 1,
        objects: [{ dn: sentinel, cls: "NOKLTE:LNCEL", version: "", p: {} }],
      }),
    );
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      await scan();
    } finally {
      console.log = origLog;
    }
    assert(lines.length >= 1, "no log line captured");
    const joined = lines.join("\n");
    assert(joined.includes("dn_outside_wanted"), `reason missing from log: ${joined}`);
    assert(!joined.includes(sentinel), `distName leaked into log: ${joined}`);
    assert(!joined.includes("SENTINELLEAK"), `distName fragment leaked into log: ${joined}`);
    assert(!joined.includes(tmpRoot), `temp path leaked into log: ${joined}`);
    assert(!joined.includes(os.tmpdir()), `tmpdir path leaked into log: ${joined}`);
  });

  await test("shadow compares but always serves JavaScript", async () => {
    configure({ mode: "shadow" });
    const ref = await reference();
    installFake(writeAndClose(canonOf(ref)));
    const got = await scan();
    assert(canonEqual(got, ref), "shadow result differs");
    const m = getScanMetrics();
    assert(m.rustRuns === 1 && m.mismatches === 0, JSON.stringify(m));
  });

  await test("shadow mismatch logs, serves JS and does not double count", async () => {
    configure({ mode: "shadow" });
    const ref = await reference();
    const can = canonOf(ref);
    can.objects[0].p.angle = "999";
    installFake(writeAndClose(can));
    const got = await scan();
    assert(canonEqual(got, ref), "shadow served the Rust value");
    assert(got.objects.get(D1)!.p.angle === "11", `angle=${got.objects.get(D1)!.p.angle}`);
    assert(got.scanned === ref.scanned, `scanned=${got.scanned}`);
    assert(getScanMetrics().mismatches === 1, `mismatches=${getScanMetrics().mismatches}`);
  });

  await test("shadow log metrics are recorded after the JS merge (scanned/matched)", async () => {
    configure({ mode: "shadow" });
    process.env.RUST_SCAN_LOG = "1";
    const ref = await reference();
    installFake(writeAndClose(canonOf(ref)));
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      const got = await scan();
      assert(canonEqual(got, ref), "shadow result differs");
    } finally {
      console.log = origLog;
    }
    const entries = lines
      .map((l) => {
        try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; }
      })
      .filter((e) => e.event === "xml_scan");
    assert(entries.length >= 1, `no xml_scan log line captured: ${lines.join(" | ")}`);
    const entry = entries[entries.length - 1];
    assert(entry.reason === "shadow_ok", `reason=${String(entry.reason)}`);
    assert(entry.scanned === ref.scanned, `log scanned=${String(entry.scanned)} expected ${ref.scanned}`);
    assert(entry.matched === ref.objects.size, `log matched=${String(entry.matched)} expected ${ref.objects.size}`);
  });

  await test("queue timeout returns null without blocking", async () => {
    const sem = new DeadlineSemaphore(1);
    const release = await sem.acquire(Date.now() + 1_000);
    assert(release, "first acquire failed");
    const t = Date.now();
    const second = await sem.acquire(Date.now() + 40);
    assert(second === null, "second acquire should time out");
    assert(Date.now() - t < 300, "queue timeout was not prompt");
    release!();
    const third = await sem.acquire(Date.now() + 1_000);
    assert(third, "slot was not released");
    third!();
  });

  await test("concurrency cap serialises scans", async () => {
    configure({ concurrency: 1, timeoutMs: 10_000 });
    const ref = await reference();
    installFake((ctx) => {
      setTimeout(() => writeAndClose(canonOf(ref))(ctx), 60);
    });
    const a = emptyLoad();
    const b = emptyLoad();
    await Promise.all([
      scanXml(memorySource(), WANTED, PARAMS, a),
      scanXml(memorySource(), WANTED, PARAMS, b),
    ]);
    assert(maxActive === 1, `max concurrent=${maxActive}`);
    assert(scanCalls === 2, `scanCalls=${scanCalls}`);
    assert(canonEqual(a, ref) && canonEqual(b, ref), "a scan result differs");
  });

  await test("breaker opens after 3 failures and recovers after the cooldown", async () => {
    configure({ healthTtlMs: 150, timeoutMs: 5_000 });
    installFake((ctx) => ctx.close(1));
    for (let i = 0; i < 3; i++) await scan();
    assert(scanCalls === 3, `scanCalls=${scanCalls}`);
    assert(getScanMetrics().lastReason === "exit_nonzero", `reason=${getScanMetrics().lastReason}`);

    const blocked = await scan();
    assert(canonEqual(blocked, await reference()), "breaker fallback differs");
    assert(scanCalls === 3, "breaker still spawned");
    assert(getScanMetrics().lastReason === "breaker_open", `reason=${getScanMetrics().lastReason}`);

    installFake(writeAndClose(canonOf(await reference())));
    await new Promise((r) => setTimeout(r, 200));
    const recovered = await scan();
    assert(canonEqual(recovered, await reference()), "recovered result differs");
    assert(Number(scanCalls) === 1, `half-open scans=${scanCalls}`);
    assert(getScanMetrics().rustRuns >= 1, "half-open did not use Rust");
  });

  await test("temp directory is removed after success", async () => {
    configure();
    installFake(writeAndClose(canonOf(await reference())));
    await scan();
    assert(await waitFor(() => scanDirs().length === 0), `leftovers: ${scanDirs().join(",")}`);
  });

  await test("spool and scan directories are removed after a memory-source scan", async () => {
    configure();
    installFake(writeAndClose(canonOf(await reference())));
    await scan(memorySource());
    assert(await waitFor(() => scanDirs().length === 0), `leftovers: ${scanDirs().join(",")}`);
  });

  await test("path-backed scans never spool and never delete the caller's file", async () => {
    configure();
    const file = path.join(tmpRoot, "caller-owned.xml");
    fs.writeFileSync(file, XML);
    const ref = await reference();
    let sawSpool = false;
    installFake((ctx) => {
      sawSpool = fs.readdirSync(tmpRoot).some((n) => n.startsWith("netact-scan-spool-"));
      fs.writeFileSync(ctx.outPath!, JSON.stringify(canonOf(ref)));
      ctx.close(0);
    });
    const src = makeXmlSource(() => fs.createReadStream(file), fs.statSync(file).size, file);
    const got = await scan(src);
    assert(canonEqual(got, ref), "path-backed result differs");
    assert(!sawSpool, "a spool directory was created for a path-backed scan");
    assert(fs.existsSync(file), "the caller's file was deleted");
    assert(await waitFor(() => scanDirs().length === 0), `leftovers: ${scanDirs().join(",")}`);
  });

  await test("cleanup survives an open handle (Windows retry path)", async () => {
    configure();
    const ref = await reference();
    let handle: number | null = null;
    installFake((ctx) => {
      fs.writeFileSync(ctx.outPath!, JSON.stringify(canonOf(ref)));
      try {
        handle = fs.openSync(ctx.outPath!, "r");
      } catch {
        handle = null;
      }
      setTimeout(() => {
        if (handle !== null) fs.closeSync(handle);
        handle = null;
      }, 75);
      ctx.close(0);
    });
    const got = await scan();
    assert(canonEqual(got, ref), "result differs");
    assert(await waitFor(() => scanDirs().length === 0), `leftovers: ${scanDirs().join(",")}`);
  });

  await test("empty wanted set drains without spawning", async () => {
    configure();
    installFake(() => {
      throw new Error("must not spawn");
    });
    const into = emptyLoad();
    await scanXml(memorySource(), new Set(), null, into);
    assert(into.scanned === 0 && into.objects.size === 0, "empty wanted scanned something");
    assert(scanCalls === 0, `spawned ${scanCalls} times`);
    assert(getScanMetrics().jsRuns === 1 && getScanMetrics().rustRuns === 0, "metrics wrong");
  });

  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});

  console.log(`\n${passed}/${passed + failed} tests passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
