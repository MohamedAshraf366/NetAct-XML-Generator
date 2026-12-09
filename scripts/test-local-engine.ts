/**
 * npm run test:local-engine - end-to-end equivalence tests for the Rust local engine.
 *
 * Builds nothing itself: it spawns the release binary (local-engine/target/release/
 * netact-engine(.exe), override with NETACT_ENGINE_BIN), then compares engine HTTP scan
 * jobs against the JavaScript reference scanner (src/lib/xmlscan.ts makeScanSink +
 * canonOf) on identical inputs: the samples/*.test-db.xml fixtures, poc/data edge
 * cases, the 20 MB lte-small export (poc/data), a gzip input, a stored RAR (when
 * UnRAR is available), and a multipart browser-style upload. Also covers token auth,
 * path allowlist rejection, unsupported-fill reporting, and cancelling a queued job.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { parseXmlStream, makeScanSink, type DbLoad } from "../src/lib/xmlscan";
import { canonOf } from "../src/lib/rustScanValidate";
import { ALL_PARAM_NAMES } from "../src/lib/config";

const root = path.join(__dirname, "..");
const samplesDir = path.join(root, "samples");
const pocData = path.join(root, "poc", "data");
const engineBin =
  process.env.NETACT_ENGINE_BIN ||
  path.join(root, "local-engine", "target", "release", process.platform === "win32" ? "netact-engine.exe" : "netact-engine");

let pass = 0;
let fail = 0;
let skip = 0;
function ok(condition: boolean, label: string, extra = ""): void {
  if (condition) pass += 1;
  else fail += 1;
  console.log(`${condition ? "PASS" : "FAIL"}  ${label}${extra ? ` -> ${extra}` : ""}`);
}
function skipped(label: string, why: string): void {
  skip += 1;
  console.log(`SKIP  ${label} -> ${why}`);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function distNamesOf(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/distName="([^"]+)"/g)) out.add(m[1]);
  return [...out];
}
function linesOf(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

async function jsScan(file: string, wanted: Set<string>, params: Set<string> | null) {
  const load: DbLoad = { objects: new Map(), filesRead: 0, scanned: 0 };
  await parseXmlStream(fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 }), makeScanSink(wanted, params, load));
  return canonOf(load);
}

/** tiny stored (uncompressed) RAR 4 archive holding one file (same construction as test-fetch) */
function makeRar(name: string, data: Buffer): Buffer {
  const crc32 = (b: Buffer) => zlib.crc32(b) >>> 0;
  const blk = (type: number, flags: number, body: Buffer) => {
    const hdr = Buffer.concat([Buffer.from([type]), u16(flags), u16(7 + body.length), body]);
    return Buffer.concat([u16(crc32(hdr) & 0xffff), hdr]);
  };
  const u16 = (n: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n);
    return b;
  };
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
  };
  const nm = Buffer.from(name);
  const fileBody = Buffer.concat([
    u32(data.length),
    u32(data.length),
    Buffer.from([2]),
    u32(crc32(data)),
    u32(0x5a3f0000),
    Buffer.from([20, 0x30]),
    u16(nm.length),
    u32(0x20),
    nm,
  ]);
  return Buffer.concat([
    Buffer.from("Rar!\x1a\x07\x00", "latin1"),
    blk(0x73, 0, Buffer.alloc(6)),
    blk(0x74, 0x8000, fileBody),
    data,
    Buffer.from([0xc4, 0x3d, 0x7b, 0x00, 0x40, 0x07, 0x00]),
  ]);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

type CanonJson = { scanned: number; objects: { dn: string; cls: string; version: string; p: Record<string, string> }[] };

async function main(): Promise<void> {
  if (!fs.existsSync(engineBin)) {
    console.log(`FAIL  engine binary not found at ${engineBin} (build with: cargo build --release in local-engine/)`);
    fail += 1;
    return;
  }
  const tmpRoot = path.join(root, ".tmp", `local-engine-test-${process.pid}`);
  fs.mkdirSync(tmpRoot, { recursive: true });
  const engineHome = path.join(tmpRoot, "engine-home");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  let child: ChildProcess | null = null;
  let logs = "";
  try {
    child = spawn(engineBin, ["serve"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NETACT_ENGINE_HOME: engineHome,
        NETACT_ENGINE_PORT: String(port),
        NETACT_ENGINE_ALLOWED_ROOTS: [tmpRoot, samplesDir, pocData].join(";"),
      },
    });
    child.stdout?.on("data", (d: Buffer) => (logs += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (logs += d.toString()));

    let healthy = false;
    for (let i = 0; i < 100 && !healthy; i++) {
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
        healthy = res.ok;
        if (healthy) {
          const body = (await res.json()) as { name?: string; version?: string };
          ok(body.name === "netact-local-engine", "engine health reports identity", body.version ?? "");
        }
      } catch {
        await sleep(100);
      }
    }
    if (!healthy) throw new Error(`engine did not become healthy.\n${logs.slice(-2000)}`);

    const token = fs.readFileSync(path.join(engineHome, "token.txt"), "utf8").trim();
    ok(token.length >= 32, "pairing token file created under engine home");
    const auth = { "x-netact-engine-token": token };

    const capabilitiesRes = await fetch(`${base}/capabilities`);
    const capabilities = (await capabilitiesRes.json()) as {
      operations: { scan: { supported: boolean }; fill: { supported: boolean } };
      archive: { rar: boolean };
    };
    ok(capabilities.operations.scan.supported === true, "capabilities: scan supported");
    ok(capabilities.operations.fill.supported === false, "capabilities: fill honestly unsupported");

    async function api(pathname: string, init: RequestInit = {}): Promise<{ status: number; json: unknown }> {
      const res = await fetch(`${base}${pathname}`, init);
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text.slice(0, 200) };
      }
      return { status: res.status, json };
    }

    async function engineScanPath(file: string, distNames: string[] | null, params: string[] | null): Promise<CanonJson> {
      const body: Record<string, unknown> = { operation: "scan", inputPath: file };
      if (distNames) body.distNames = distNames;
      if (params) body.params = params;
      const created = await api("/jobs", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (created.status !== 202) throw new Error(`job create failed (${created.status}): ${JSON.stringify(created.json)}`);
      const id = (created.json as { id: string }).id;
      const deadline = Date.now() + 180_000;
      for (;;) {
        const status = await api(`/jobs/${id}`, { headers: auth });
        const job = status.json as { state: string; error?: string | null };
        if (job.state === "done") break;
        if (job.state === "failed" || job.state === "cancelled") throw new Error(`job ${job.state}: ${job.error ?? ""}`);
        if (Date.now() > deadline) throw new Error("job timed out");
        await sleep(50);
      }
      const res = await fetch(`${base}/jobs/${id}/result`, { headers: auth });
      if (!res.ok) throw new Error(`result download failed (${res.status})`);
      return (await res.json()) as CanonJson;
    }

    const sameCanon = (a: CanonJson, b: CanonJson) => JSON.stringify(a) === JSON.stringify(b);

    // --- sample fixtures (path mode), alternating selected/all params
    const sampleFiles = fs.readdirSync(samplesDir).filter((f) => f.endsWith(".test-db.xml")).sort();
    for (let i = 0; i < sampleFiles.length; i++) {
      const file = path.join(samplesDir, sampleFiles[i]);
      const text = fs.readFileSync(file, "utf8");
      const wanted = distNamesOf(text);
      const params = i % 2 === 0 ? ALL_PARAM_NAMES : null;
      const expected = await jsScan(file, new Set(wanted), params ? new Set(params) : null);
      const got = await engineScanPath(file, wanted, params);
      ok(sameCanon(expected, got), `sample ${sampleFiles[i]} (${params ? "selected" : "all"} params)`, `scanned=${got.scanned} objects=${got.objects.length}`);
    }

    // --- poc edge cases
    {
      const file = path.join(pocData, "edge.xml");
      const wanted = linesOf(path.join(pocData, "edge.wanted.txt"));
      const params = linesOf(path.join(pocData, "edge.params.txt"));
      const expected = await jsScan(file, new Set(wanted), new Set(params));
      const got = await engineScanPath(file, wanted, params);
      ok(sameCanon(expected, got), "poc edge.xml selected params");
      const expectedAll = await jsScan(file, new Set(wanted), null);
      const gotAll = await engineScanPath(file, wanted, null);
      ok(sameCanon(expectedAll, gotAll), "poc edge.xml all params");
    }
    {
      const file = path.join(pocData, "edge-truncated.xml");
      const wanted = linesOf(path.join(pocData, "edge-truncated.wanted.txt"));
      const expected = await jsScan(file, new Set(wanted), null);
      const got = await engineScanPath(file, wanted, null);
      ok(sameCanon(expected, got), "poc edge-truncated.xml keeps partial object");
    }

    // --- real 20 MB export (poc/data/lte-small.xml)
    {
      const file = path.join(pocData, "lte-small.xml");
      const wanted = linesOf(path.join(pocData, "lte-small.wanted.txt"));
      const params = linesOf(path.join(pocData, "lte-small.params.txt"));
      const expected = await jsScan(file, new Set(wanted), new Set(params));
      const got = await engineScanPath(file, wanted, params);
      ok(sameCanon(expected, got), `lte-small.xml 20 MB (${wanted.length} wanted)`, `scanned=${got.scanned} objects=${got.objects.length}`);
    }

    // --- gzip input
    {
      const plain = path.join(samplesDir, "2600.test-db.xml");
      const gzFile = path.join(tmpRoot, "2600.xml.gz");
      fs.writeFileSync(gzFile, zlib.gzipSync(fs.readFileSync(plain)));
      const wanted = distNamesOf(fs.readFileSync(plain, "utf8"));
      const expected = await jsScan(plain, new Set(wanted), new Set(ALL_PARAM_NAMES));
      const got = await engineScanPath(gzFile, wanted, ALL_PARAM_NAMES);
      ok(sameCanon(expected, got), "gzip input matches plain reference");
    }

    // --- RAR input (only when UnRAR is available to the engine)
    if (capabilities.archive.rar) {
      const plain = path.join(samplesDir, "2600.test-db.xml");
      const rarFile = path.join(tmpRoot, "2600.rar");
      fs.writeFileSync(rarFile, makeRar("export.xml", fs.readFileSync(plain)));
      const wanted = distNamesOf(fs.readFileSync(plain, "utf8"));
      const expected = await jsScan(plain, new Set(wanted), null);
      const got = await engineScanPath(rarFile, wanted, null);
      ok(sameCanon(expected, got), "stored RAR input matches plain reference");
    } else {
      skipped("stored RAR input", "no UnRAR executable found by the engine");
    }

    // --- multipart browser-style upload
    {
      const plain = path.join(samplesDir, "700.test-db.xml");
      const wanted = distNamesOf(fs.readFileSync(plain, "utf8"));
      const form = new FormData();
      form.append("operation", "scan");
      form.append("distNames", JSON.stringify(wanted));
      form.append("file", new Blob([fs.readFileSync(plain)], { type: "application/xml" }), "700.test-db.xml");
      const created = await api("/jobs", { method: "POST", headers: auth, body: form });
      ok(created.status === 202, "multipart job creation accepted", `${created.status}`);
      const id = (created.json as { id: string }).id;
      const deadline = Date.now() + 60_000;
      let done = false;
      while (!done && Date.now() < deadline) {
        const status = await api(`/jobs/${id}`, { headers: auth });
        const job = status.json as { state: string };
        done = job.state === "done";
        if (!done) await sleep(50);
      }
      const res = await fetch(`${base}/jobs/${id}/result`, { headers: auth });
      const got = (await res.json()) as CanonJson;
      const expected = await jsScan(plain, new Set(wanted), null);
      ok(done && sameCanon(expected, got), "multipart upload scan matches JS reference");
    }

    // --- auth and validation
    {
      const noToken = await api("/jobs/0123456789abcdef");
      ok(noToken.status === 401, "missing token rejected (401)");
      const wrongToken = await api("/jobs/0123456789abcdef", { headers: { "x-netact-engine-token": "wrong-token-value-0123456789abcdef" } });
      ok(wrongToken.status === 401, "wrong token rejected (401)");
      const fill = await api("/jobs", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ operation: "fill", inputPath: path.join(samplesDir, "700.test-db.xml") }),
      });
      ok(fill.status === 422, "fill operation reported unsupported (422)", `${fill.status}`);
      const outside = await api("/jobs", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ operation: "scan", inputPath: path.join(root, "package.json") }),
      });
      ok(outside.status === 422, "path outside allowed roots rejected (422)", `${outside.status}`);
      const missing = await api(`/jobs/${"f".repeat(16)}`, { headers: auth });
      ok(missing.status === 404, "unknown job is 404");
    }

    // --- cancel a queued job (gate holds 2 running; the 3rd waits)
    {
      const bigFile = path.join(tmpRoot, "big-cancel.xml");
      const oneObject =
        '<managedObject version="v1" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1"><p name="angle">1</p><p name="pMax">2</p></managedObject>';
      const block = oneObject.repeat(60000);
      const stream = fs.createWriteStream(bigFile);
      for (let i = 0; i < 40; i++) {
        if (!stream.write(block)) await new Promise<void>((r) => stream.once("drain", () => r()));
      }
      await new Promise<void>((r) => stream.end(() => r()));

      async function createOnBig(): Promise<string> {
        const created = await api("/jobs", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ operation: "scan", inputPath: bigFile }),
        });
        if (created.status !== 202) throw new Error(`big job create failed ${created.status}`);
        return (created.json as { id: string }).id;
      }
      const first = await createOnBig();
      const second = await createOnBig();
      let cancelledId: string | null = null;
      for (let attempt = 0; attempt < 4 && !cancelledId; attempt++) {
        const third = await createOnBig();
        const cancelRes = await api(`/jobs/${third}/cancel`, { method: "POST", headers: auth });
        if (cancelRes.status !== 202) continue;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const status = await api(`/jobs/${third}`, { headers: auth });
          const state = (status.json as { state: string }).state;
          if (state === "cancelled") {
            cancelledId = third;
            break;
          }
          if (state === "done" || state === "failed") break;
          await sleep(50);
        }
      }
      ok(cancelledId !== null, "queued job cancellation reaches cancelled state");
      void first;
      void second;
    }
  } catch (error) {
    fail += 1;
    console.log(`FAIL  harness error -> ${error instanceof Error ? error.message : String(error)}`);
    if (logs) console.log(`--- engine output (tail) ---\n${logs.slice(-1500)}`);
  } finally {
    try {
      child?.kill();
    } catch {
      /* already gone */
    }
    await sleep(300);
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main()
  .catch((error) => {
    fail += 1;
    console.error("FAIL  test-local-engine crashed ->", error instanceof Error ? error.message : String(error));
  })
  .finally(() => {
    console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
    process.exit(fail ? 1 : 0);
  });
