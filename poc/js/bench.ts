/**
 * POC benchmark + equivalence harness.
 *
 * For every case it runs the unmodified JS scanner (run-js.ts) and the Rust scanner on the same
 * bytes, compares their canonical output, and reports scan time, wall time and peak memory.
 *
 * Usage: node --import tsx poc/js/bench.ts [--prepare] [--quick]
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diffCanon, readCanon } from "./common";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const poc = path.join(root, "poc");
const data = path.join(poc, "data");
const out = path.join(poc, "out");
fs.mkdirSync(out, { recursive: true });

const exe = path.join(
  poc,
  "rust-scan",
  "target",
  "release",
  process.platform === "win32" ? "rust-scan.exe" : "rust-scan",
);
if (!fs.existsSync(exe)) {
  console.error(`Rust binary not found: ${exe}\nBuild it first: cd poc/rust-scan && cargo build --release`);
  process.exit(2);
}

const args = new Set(process.argv.slice(2));
const quick = args.has("--quick");

type RunResult = { code: number | null; stdout: string; stderr: string; wallMs: number };

function run(cmd: string, argv: string[], stdinFile?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(cmd, argv, {
      cwd: root,
      stdio: [stdinFile ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr!.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    if (stdinFile) fs.createReadStream(stdinFile).pipe(child.stdin!);
    child.on("close", (code) => resolve({ code, stdout, stderr, wallMs: performance.now() - t0 }));
  });
}

function prep(script: string, argv: string[]): void {
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(poc, "js", script), ...argv], {
    cwd: root,
    stdio: "inherit",
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function ensureDataset(name: string, argv: string[]): void {
  if (fs.existsSync(path.join(data, `${name}.xml`))) return;
  console.log(`generating ${name} ...`);
  prep("gen.ts", ["--out", path.join(data, `${name}.xml`), ...argv]);
}

function ensureSamples(): { csv: string; xml: string }[] {
  const list: { csv: string; xml: string }[] = [
    { csv: "700.csv", xml: "700.test-db.xml" },
    { csv: "1800.csv", xml: "1800.test-db.xml" },
    { csv: "2600.csv", xml: "2600.test-db.xml" },
    { csv: "pci700.csv", xml: "pci700.test-db.xml" },
    { csv: "pci1800.csv", xml: "pci1800.test-db.xml" },
    { csv: "pci2600.csv", xml: "pci2600.test-db.xml" },
    { csv: "5g.csv", xml: "5g.expected.xml" },
  ];
  for (const s of list) {
    const prefix = path.join(out, `sample-${path.basename(s.csv, ".csv")}`);
    if (!fs.existsSync(`${prefix}.wanted.txt`)) {
      prep("prep-samples.ts", [path.join(root, "samples", s.csv), prefix]);
    }
  }
  return list;
}

type Case = { name: string; xml: string; wanted: string; params: string; reps?: number };

function buildCases(samples: { csv: string; xml: string }[]): Case[] {
  const cases: Case[] = samples.map((s) => ({
    name: `sample-${path.basename(s.csv, ".csv")}`,
    xml: path.join(root, "samples", s.xml),
    wanted: path.join(out, `sample-${path.basename(s.csv, ".csv")}.wanted.txt`),
    params: path.join(out, `sample-${path.basename(s.csv, ".csv")}.params.txt`),
    reps: 3,
  }));

  cases.push(
    { name: "edge-selected", xml: path.join(data, "edge.xml"), wanted: path.join(data, "edge.wanted.txt"), params: path.join(data, "edge.params.txt"), reps: 5 },
    { name: "edge-all-params", xml: path.join(data, "edge.xml"), wanted: path.join(data, "edge.wanted.txt"), params: "-", reps: 5 },
    { name: "edge-truncated", xml: path.join(data, "edge-truncated.xml"), wanted: path.join(data, "edge-truncated.wanted.txt"), params: path.join(data, "edge.params.txt"), reps: 5 },
    { name: "synth-small", xml: path.join(data, "lte-small.xml"), wanted: path.join(data, "lte-small.wanted.txt"), params: path.join(data, "lte-small.params.txt"), reps: 3 },
    { name: "synth-medium", xml: path.join(data, "lte-medium.xml"), wanted: path.join(data, "lte-medium.wanted.txt"), params: path.join(data, "lte-medium.params.txt"), reps: 3 },
    { name: "synth-medium-sparse", xml: path.join(data, "lte-medium.xml"), wanted: path.join(data, "lte-medium.sparse.wanted.txt"), params: path.join(data, "lte-medium.params.txt"), reps: 3 },
    { name: "synth-large", xml: path.join(data, "lte-large.xml"), wanted: path.join(data, "lte-large.wanted.txt"), params: path.join(data, "lte-large.params.txt"), reps: 2 },
    { name: "nr-medium", xml: path.join(data, "nr-medium.xml"), wanted: path.join(data, "nr-medium.wanted.txt"), params: path.join(data, "nr-medium.params.txt"), reps: 3 },
  );
  return quick ? cases.filter((c) => !c.name.startsWith("synth-large")) : cases;
}

type Stats = { scanMs: number; wallMs: number; peakMB: number; writeMs?: number };

async function one(c: Case, impl: "js" | "rust", outFile: string, stdinMode = false): Promise<{ stats: Stats; scanned: number; matched: number }> {
  if (impl === "js") {
    const r = await run(process.execPath, [
      "--import",
      "tsx",
      path.join(poc, "js", "run-js.ts"),
      "--xml",
      c.xml,
      "--wanted",
      c.wanted,
      "--params",
      c.params,
      "--out",
      outFile,
    ]);
    if (r.code !== 0) throw new Error(`js failed: ${r.stderr}`);
    const line = r.stdout.trim().split(/\r?\n/).filter(Boolean).pop()!;
    const j = JSON.parse(line) as { scanMs: number; maxRSSMB: number; scanned: number; matched: number };
    return { stats: { scanMs: j.scanMs, wallMs: r.wallMs, peakMB: j.maxRSSMB }, scanned: j.scanned, matched: j.matched };
  }
  const argv = [
    "--xml",
    stdinMode ? "-" : c.xml,
    "--wanted",
    c.wanted,
    "--params",
    c.params,
    "--out",
    outFile,
    "--stats",
  ];
  const r = await run(exe, argv, stdinMode ? c.xml : undefined);
  if (r.code !== 0) throw new Error(`rust failed: ${r.stderr}`);
  const line = r.stderr.split(/\r?\n/).filter((l) => l.includes('"impl":"rust"')).pop();
  if (!line) throw new Error(`rust stats missing: ${r.stderr}`);
  const j = JSON.parse(line) as { scanMs: number; writeMs: number; peakMB: number; scanned: number; matched: number };
  return { stats: { scanMs: j.scanMs, writeMs: j.writeMs, wallMs: r.wallMs, peakMB: j.peakMB }, scanned: j.scanned, matched: j.matched };
}

function fmt(n: number, d = 1): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

function mb(bytes: number): string {
  return `${fmt(bytes / 1024 / 1024, 1)} MB`;
}

async function main() {
  ensureDataset("lte-small", ["--mode", "lte", "--cells", "2000", "--extra", "20000"]);
  ensureDataset("lte-medium", ["--mode", "lte", "--cells", "20000", "--extra", "200000"]);
  ensureDataset("nr-medium", ["--mode", "nr", "--cells", "10000", "--extra", "100000"]);
  if (!quick) ensureDataset("lte-large", ["--mode", "lte", "--cells", "50000", "--extra", "500000"]);
  const sampleList = ensureSamples();
  const cases = buildCases(sampleList);

  // Node/tsx baseline: what an empty run costs, so JS RSS can be read as "runtime + scan".
  const baseline: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await run(process.execPath, ["-e", "console.log(String(process.resourceUsage().maxRSS/1024))"]);
    if (r.code === 0) baseline.push(Number(r.stdout.trim()));
  }
  const jsBaselineMB = baseline.length ? Math.min(...baseline) : 0;

  // Rust process start-up: tiny file, empty wanted set.
  const tiny = path.join(data, "tiny.xml");
  fs.writeFileSync(tiny, '<?xml version="1.0"?><raml><cmData type="actual"></cmData></raml>');
  const emptyWanted = path.join(data, "empty.wanted.txt");
  fs.writeFileSync(emptyWanted, "");
  const rustStarts: number[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await one({ name: "tiny", xml: tiny, wanted: emptyWanted, params: "-" }, "rust", path.join(out, "tiny.rust.json"));
    rustStarts.push(r.stats.wallMs);
  }

  const results: any[] = [];
  console.log("");
  console.log("| case | input | scanned | matched | JS scan | Rust scan | speedup | JS RSS | Rust peak | identical |");
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |");

  for (const c of cases) {
    const size = fs.statSync(c.xml).size;
    const reps = c.reps ?? 3;
    const jsRuns: Stats[] = [];
    const rustRuns: Stats[] = [];
    let scanned = 0;
    let matched = 0;
    const jsOut = path.join(out, `${c.name}.js.json`);
    const rustOut = path.join(out, `${c.name}.rust.json`);

    // warm-up (also produces the files we compare)
    const jw = await one(c, "js", jsOut);
    const rw = await one(c, "rust", rustOut);
    scanned = jw.scanned;
    matched = jw.matched;
    const diffs = diffCanon(readCanon(jsOut), readCanon(rustOut));
    if (diffs.length) {
      console.error(`\nMISMATCH ${c.name}:`);
      for (const d of diffs) console.error(`  ${d}`);
    }
    jsRuns.push(jw.stats);
    rustRuns.push(rw.stats);

    for (let i = 1; i < reps; i++) {
      jsRuns.push((await one(c, "js", jsOut)).stats);
      rustRuns.push((await one(c, "rust", rustOut)).stats);
    }

    const pick = (runs: Stats[], key: keyof Stats) => Math.min(...runs.map((r) => r[key] ?? Infinity));
    const jsScan = pick(jsRuns, "scanMs");
    const rustScan = pick(rustRuns, "scanMs");
    const jsRss = Math.max(...jsRuns.map((r) => r.peakMB));
    const rustPeak = Math.max(...rustRuns.map((r) => r.peakMB));

    const row = {
      name: c.name,
      bytes: size,
      scanned,
      matched,
      js: { scanMs: jsScan, wallMs: pick(jsRuns, "wallMs"), peakMB: jsRss },
      rust: { scanMs: rustScan, wallMs: pick(rustRuns, "wallMs"), peakMB: rustPeak, writeMs: pick(rustRuns, "writeMs") },
      speedupScan: jsScan / rustScan,
      speedupWall: pick(jsRuns, "wallMs") / pick(rustRuns, "wallMs"),
      identical: diffs.length === 0,
      diffs,
    };
    results.push(row);

    console.log(
      `| ${c.name} | ${mb(size)} | ${scanned.toLocaleString()} | ${matched.toLocaleString()} | ${fmt(jsScan)} ms | ${fmt(rustScan)} ms | ${fmt(row.speedupScan, 2)}x | ${fmt(jsRss)} MB | ${fmt(rustPeak)} MB | ${row.identical ? "yes" : "NO"} |`,
    );
  }

  // Stdin (archive-stream) path vs file path on the medium dump.
  const medium: Case = {
    name: "synth-medium",
    xml: path.join(data, "lte-medium.xml"),
    wanted: path.join(data, "lte-medium.wanted.txt"),
    params: path.join(data, "lte-medium.params.txt"),
  };
  const stdinFile = await one(medium, "rust", path.join(out, "stdin.rust.json"), true);
  const fileFile = results.find((r) => r.name === "synth-medium")?.rust;

  const machine = {
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpu: os.cpus()[0]?.model ?? "unknown",
    cores: os.cpus().length,
    totalMB: Math.round(os.totalmem() / 1024 / 1024),
    node: process.version,
  };
  const summary = {
    machine,
    jsBaselineMB,
    rustStartupMs: Math.min(...rustStarts),
    cases: results,
    stdin: {
      scanMs: stdinFile.stats.scanMs,
      wallMs: stdinFile.stats.wallMs,
      peakMB: stdinFile.stats.peakMB,
      fileScanMs: fileFile?.scanMs,
      fileWallMs: fileFile?.wallMs,
    },
  };
  fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(summary, null, 2));

  console.log("");
  console.log(`Node/tsx baseline RSS: ${fmt(jsBaselineMB)} MB`);
  console.log(`Rust process start-up (min): ${fmt(summary.rustStartupMs, 1)} ms`);
  console.log(
    `stdin path (medium): scan ${fmt(stdinFile.stats.scanMs)} ms / wall ${fmt(stdinFile.stats.wallMs)} ms / peak ${fmt(stdinFile.stats.peakMB)} MB` +
      (fileFile ? `  vs file ${fmt(fileFile.scanMs)} ms / ${fmt(fileFile.wallMs)} ms` : ""),
  );
  const allOk = results.every((r) => r.identical);
  console.log(`Equivalence: ${allOk ? "all cases identical" : "MISMATCHES FOUND"}`);
  console.log(`Results: ${path.join(out, "results.json")}`);
  if (!allOk) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
