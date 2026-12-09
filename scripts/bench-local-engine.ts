/**
 * npm run bench:engine - reproducible scanner benchmarks: JavaScript reference
 * (src/lib/xmlscan.ts) vs the Rust engine CLI vs the Rust engine HTTP API, on the
 * same datasets (samples + poc/data real exports up to ~510 MB).
 *
 * Writes machine-readable results to local-engine/benchmarks/results.json and
 * prints a table. Peak memory: JS = sampled process RSS; Rust CLI = the
 * process's own peak working set (--stats); Rust HTTP = peak working set of
 * the server process sampled via PowerShell while jobs run.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseXmlStream, makeScanSink, type DbLoad } from "../src/lib/xmlscan";
import { canonOf } from "../src/lib/rustScanValidate";
import { ALL_PARAM_NAMES } from "../src/lib/config";

const root = path.join(__dirname, "..");
const pocData = path.join(root, "poc", "data");
const engineBin =
  process.env.NETACT_ENGINE_BIN ||
  path.join(root, "local-engine", "target", "release", process.platform === "win32" ? "netact-engine.exe" : "netact-engine");
const outDir = path.join(root, "local-engine", "benchmarks");
const tmpRoot = path.join(root, ".tmp", `bench-engine-${process.pid}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mb = (n: number) => Math.round((n / (1024 * 1024)) * 10) / 10;

type Dataset = {
  name: string;
  file: string;
  wantedFile: string; // line file for CLI/engine
  paramsFile: string | null;
  wanted: Set<string>;
  params: Set<string> | null;
};

function linesOf(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 8 * 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function jsScan(d: Dataset): Promise<{ ms: number; peakRssMB: number; canon: string }> {
  const load: DbLoad = { objects: new Map(), filesRead: 0, scanned: 0 };
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 25);
  const started = performance.now();
  try {
    await parseXmlStream(
      fs.createReadStream(d.file, { highWaterMark: 4 * 1024 * 1024 }),
      makeScanSink(d.wanted, d.params, load),
    );
  } finally {
    clearInterval(timer);
  }
  const ms = performance.now() - started;
  const canon = JSON.stringify(canonOf(load));
  (globalThis as { gc?: () => void }).gc?.();
  return { ms, peakRssMB: mb(peak), canon };
}

function runFile(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], cwd: root });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      const ms = performance.now() - started;
      if (code !== 0) reject(new Error(`${cmd} ${args.join(" ")} exited ${code}: ${stderr.slice(-500)}`));
      else resolve({ stdout, stderr, ms });
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

function startPeakSampler(pid: number, file: string): ChildProcess {
  const script = [
    `$max = 0`,
    `while ($true) {`,
    `  $pr = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    `  if (-not $pr) { break }`,
    `  try { if ($pr.PeakWorkingSet64 -gt $max) { $max = $pr.PeakWorkingSet64 } } catch {}`,
    `  Set-Content -Path '${file.replace(/'/g, "''")}' -Value $max`,
    `  Start-Sleep -Milliseconds 100`,
    `}`,
  ].join("\n");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore" });
}

async function main(): Promise<void> {
  if (!fs.existsSync(engineBin)) throw new Error(`engine binary missing at ${engineBin} (cargo build --release in local-engine first)`);
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  // datasets
  const datasets: Dataset[] = [];
  const addPoc = (name: string, xml: string, wantedTxt: string, paramsTxt: string | null) => {
    const wanted = new Set(linesOf(path.join(pocData, wantedTxt)));
    const params = paramsTxt ? new Set(linesOf(path.join(pocData, paramsTxt))) : null;
    datasets.push({
      name,
      file: path.join(pocData, xml),
      wantedFile: path.join(pocData, wantedTxt),
      paramsFile: paramsTxt ? path.join(pocData, paramsTxt) : null,
      wanted,
      params: params && params.size > 0 ? params : null,
    });
  };
  {
    const sample = path.join(root, "samples", "2600.test-db.xml");
    const text = fs.readFileSync(sample, "utf8");
    const wanted = [...new Set([...text.matchAll(/distName="([^"]+)"/g)].map((m) => m[1]))];
    const wantedFile = path.join(tmpRoot, "2600.wanted.txt");
    const paramsFile = path.join(tmpRoot, "2600.params.txt");
    fs.writeFileSync(wantedFile, wanted.join("\n"));
    fs.writeFileSync(paramsFile, ALL_PARAM_NAMES.join("\n"));
    datasets.push({ name: "samples/2600", file: sample, wantedFile, paramsFile, wanted: new Set(wanted), params: new Set(ALL_PARAM_NAMES) });
  }
  addPoc("lte-small (20 MB)", "lte-small.xml", "lte-small.wanted.txt", "lte-small.params.txt");
  addPoc("nr-medium (104 MB)", "nr-medium.xml", "nr-medium.wanted.txt", "nr-medium.params.txt");
  addPoc("lte-medium (204 MB)", "lte-medium.xml", "lte-medium.wanted.txt", "lte-medium.params.txt");
  addPoc("lte-large (510 MB)", "lte-large.xml", "lte-large.wanted.txt", "lte-large.params.txt");

  // startup overhead: --version spawn time (5 runs)
  const versionRun = await runFile(engineBin, ["--version"], process.env);
  const engineVersion = versionRun.stdout.trim().replace("netact-engine ", "");
  let startupMs = 0;
  for (let i = 0; i < 5; i++) {
    const r = await runFile(engineBin, ["--version"], process.env);
    startupMs += r.ms;
  }
  startupMs /= 5;

  // HTTP engine for the http measurements
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const engineHome = path.join(tmpRoot, "engine-home");
  const engine = spawn(engineBin, ["serve"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NETACT_ENGINE_HOME: engineHome,
      NETACT_ENGINE_PORT: String(port),
      NETACT_ENGINE_ALLOWED_ROOTS: [pocData, path.join(root, "samples"), tmpRoot].join(";"),
    },
  });
  let sampler: ChildProcess | null = null;
  const peakFile = path.join(tmpRoot, "peak.txt");
  const results: unknown[] = [];
  try {
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) break;
      } catch {
        await sleep(100);
      }
      if (i === 99) throw new Error("engine did not start for benchmarks");
    }
    const token = fs.readFileSync(path.join(engineHome, "token.txt"), "utf8").trim();
    const auth = { "x-netact-engine-token": token };
    sampler = startPeakSampler(engine.pid ?? 0, peakFile);

    for (const d of datasets) {
      if (!fs.existsSync(d.file)) {
        console.log(`SKIP dataset ${d.name} (missing ${d.file})`);
        continue;
      }
      const sizeBytes = fs.statSync(d.file).size;
      console.log(`\n=== ${d.name} (${mb(sizeBytes)} MB, wanted=${d.wanted.size}) ===`);
      const sha256 = await hashFile(d.file);

      const js = await jsScan(d);
      console.log(`JS      wall=${Math.round(js.ms)}ms peakRSS=${js.peakRssMB}MB`);

      const cliOut = path.join(tmpRoot, `cli-${d.name.replace(/[^a-z0-9]+/gi, "-")}.json`);
      const cliArgs = ["scan", "--xml", d.file, "--wanted", d.wantedFile, "--out", cliOut, "--stats"];
      if (d.paramsFile) cliArgs.push("--params", d.paramsFile);
      const cli = await runFile(engineBin, cliArgs, process.env);
      const statsLine = cli.stderr.trim().split("\n").filter(Boolean).pop() ?? "{}";
      const stats = JSON.parse(statsLine) as { scanMs: number; writeMs: number; totalMs: number; peakMB: number; scanned: number; matched: number };
      const cliCanon = fs.readFileSync(cliOut, "utf8");
      const cliMatches = cliCanon === js.canon;
      console.log(
        `RUST CLI wall=${Math.round(cli.ms)}ms scan=${Math.round(stats.scanMs)}ms write=${Math.round(stats.writeMs)}ms peak=${stats.peakMB}MB match=${cliMatches}`,
      );
      if (!cliMatches) console.log("  WARNING: CLI output differs from JS reference for this dataset");

      const httpStarted = performance.now();
      const created = await fetch(`${base}/jobs`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          operation: "scan",
          inputPath: d.file,
          distNames: [...d.wanted],
          params: d.params ? [...d.params] : undefined,
        }),
      });
      if (!created.ok) throw new Error(`HTTP job create failed ${created.status}: ${await created.text()}`);
      const { id } = (await created.json()) as { id: string };
      let jobState = "";
      let resultBytes: number | null = null;
      for (;;) {
        const statusRes = await fetch(`${base}/jobs/${id}`, { headers: auth });
        const job = (await statusRes.json()) as { state: string; error?: string | null };
        jobState = job.state;
        if (job.state === "done") {
          const resultRes = await fetch(`${base}/jobs/${id}/result`, { headers: auth });
          resultBytes = Number(resultRes.headers.get("content-length") ?? resultRes.headers.get("Content-Length") ?? 0) || null;
          await resultRes.body?.cancel().catch(() => undefined);
          break;
        }
        if (job.state === "failed" || job.state === "cancelled") throw new Error(`HTTP job ${job.state}: ${job.error ?? ""}`);
        await sleep(100);
      }
      const httpMs = performance.now() - httpStarted;
      const sampledPeak = fs.existsSync(peakFile) ? Number(fs.readFileSync(peakFile, "utf8").trim()) : 0;
      console.log(`RUST HTTP wall=${Math.round(httpMs)}ms peakSampled=${sampledPeak ? mb(sampledPeak) : "?"}MB state=${jobState}`);

      results.push({
        dataset: d.name,
        file: path.basename(d.file),
        inputBytes: sizeBytes,
        sha256,
        wantedCount: d.wanted.size,
        paramsMode: d.params ? "selected" : "all",
        js: { wallMs: Math.round(js.ms), peakRssMB: js.peakRssMB },
        rustCli: {
          wallMs: Math.round(cli.ms),
          scanMs: Math.round(stats.scanMs),
          writeMs: Math.round(stats.writeMs),
          peakMB: Math.round(stats.peakMB * 10) / 10,
          scanned: stats.scanned,
          matched: stats.matched,
          outputBytes: fs.statSync(cliOut).size,
          matchesJs: cliMatches,
        },
        rustHttp: {
          wallMs: Math.round(httpMs),
          peakMB: sampledPeak ? Math.round(mb(sampledPeak) * 10) / 10 : null,
          peakSource: sampledPeak ? "sampled server PeakWorkingSet64" : "unavailable",
          resultBytes,
        },
        speedupCliVsJs: Math.round((js.ms / cli.ms) * 100) / 100,
        speedupHttpVsJs: Math.round((js.ms / httpMs) * 100) / 100,
      });
    }
  } finally {
    try {
      sampler?.kill();
    } catch {
      /* already gone */
    }
    try {
      engine.kill();
    } catch {
      /* already gone */
    }
    await sleep(300);
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    machine: {
      hostname: os.hostname(),
      platform: `${os.platform()}-${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      totalMemoryGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
      node: process.version,
      engineVersion,
      engineStartupMsAvg: Math.round(startupMs * 10) / 10,
    },
    notes: [
      "JS peak is sampled process RSS while scanning in-process (includes the harness); Rust CLI peak is the child process peak working set reported by --stats; Rust HTTP peak is the sampled server PeakWorkingSet64.",
      "Wall times are single runs on this machine; Rust CLI wall includes process startup unless noted.",
      "Fill (MDB) is not implemented in the Rust engine and is therefore not benchmarked; these are XML scan numbers only, not end-to-end fill numbers.",
    ],
    results,
  };
  const resultsPath = path.join(outDir, "results.json");
  fs.writeFileSync(resultsPath, JSON.stringify(payload, null, 2));
  console.log(`\nWrote ${resultsPath}`);

  console.log("\n| Dataset | JS ms | Rust CLI ms | Rust HTTP ms | Speedup CLI | Speedup HTTP |");
  console.log("|---|---:|---:|---:|---:|---:|");
  for (const r of results as { dataset: string; js: { wallMs: number }; rustCli: { wallMs: number }; rustHttp: { wallMs: number }; speedupCliVsJs: number; speedupHttpVsJs: number }[]) {
    console.log(`| ${r.dataset} | ${r.js.wallMs} | ${r.rustCli.wallMs} | ${r.rustHttp.wallMs} | ${r.speedupCliVsJs}x | ${r.speedupHttpVsJs}x |`);
  }
}

main()
  .catch((error) => {
    console.error("bench failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  });
