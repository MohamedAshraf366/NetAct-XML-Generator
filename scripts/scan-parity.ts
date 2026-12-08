/**
 * Canonical parity harness:  npm run scan:parity
 *
 * Runs the exact production seam (`loadDb` -> archive -> scanEngine) three times per case:
 *   off    - the untouched JavaScript scanner
 *   shadow - Rust compared against JS, JS served
 *   auto   - Rust served when eligible (threshold forced to 0)
 * and requires byte-identical canonical results. Also asserts that `auto` really used Rust and
 * that shadow observed no mismatch.
 *
 * Requires a built binary (RUST_SCAN_BIN or bin/rust-scan/<platform>-<arch>/rust-scan).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ALL_PARAM_NAMES } from "../src/lib/config";
import { loadDb } from "../src/lib/db";
import { defaultBinPath } from "../src/lib/scanConfig";
import { __resetRuntimeForTests } from "../src/lib/scanExec";
import { __resetScanMetricsForTests, getScanMetrics, scanXml } from "../src/lib/scanEngine";
import { canonEqual, canonOf } from "../src/lib/rustScanValidate";
import { makeXmlSource } from "../src/lib/xmlSource";
import { __resetSweepForTests } from "../src/lib/rustScan";

const root = path.join(__dirname, "..");
const samples = path.join(root, "samples");
const data = path.join(root, "poc", "data");
const selectedParams = new Set(ALL_PARAM_NAMES);

type Case = {
  name: string;
  files: { name: string; data: Buffer; path?: string; bytes?: number }[];
  wanted: Set<string>;
  params: Set<string> | null;
};

let failures = 0;
let checks = 0;

function distNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/distName="([^"]+)"/g)) out.add(m[1]);
  return out;
}

function readText(p: string): string {
  return fs.readFileSync(p, "utf8");
}

function fileCase(name: string, file: string, params: Set<string> | null, usePath: boolean, wantedText?: string): Case {
  const text = readText(file);
  const wanted = distNames(wantedText ?? text);
  const size = fs.statSync(file).size;
  const dataPrefix = usePath ? fs.readFileSync(file).subarray(0, 64) : fs.readFileSync(file);
  return {
    name,
    files: [
      {
        name: path.basename(file),
        data: dataPrefix,
        ...(usePath ? { path: file, bytes: size } : {}),
      },
    ],
    wanted,
    params,
  };
}

function syntheticXml(cells: number): string {
  const parts: string[] = ['<?xml version="1.0"?><raml xmlns="raml21.xsd" version="2.1"><cmData type="actual">'];
  for (let i = 1; i <= cells; i++) {
    const dn = `PLMN-PLMN/MRBTS-900/LNBTS-900/LNCEL-${i}`;
    parts.push(
      `<managedObject class="NOKLTE:LNCEL" operation="create" version="xL24R3_2413_110" distName="${dn}">` +
        `<p name="angle">${i % 60}</p><p name="pMax">${i % 7 === 0 ? "&lt;auto&gt;" : 40 + (i % 5)}</p>` +
        `<p name="ignored">x</p>` +
        `</managedObject>`,
    );
  }
  // Self-closing object, duplicate distName (last params win), single-quoted attributes, entities.
  parts.push(
    `<managedObject class="NOKLTE:LNCEL" version="v2" distName="PLMN-PLMN/MRBTS-900/LNBTS-900/LNCEL-1"/>`,
  );
  parts.push(
    `<managedObject class="NOKLTE:LNCEL" version="v3" distName='PLMN-PLMN/MRBTS-900/LNBTS-900/LNCEL-1'>` +
      `<p name="angle">99</p><p name="pMax">a&amp;b</p></managedObject>`,
  );
  parts.push(
    `<managedObject class="NOKLTE:LNCEL_FDD" version="v4" distName="PLMN-PLMN/MRBTS-900/LNBTS-900/LNCEL-2/LNCEL_FDD-0">` +
      `<p name="prachCS">7</p></managedObject>`,
  );
  parts.push("</cmData></raml>");
  return parts.join("");
}

function setMode(mode: "off" | "shadow" | "auto"): void {
  process.env.RUST_SCAN_MODE = mode;
  __resetRuntimeForTests();
  __resetScanMetricsForTests();
  __resetSweepForTests();
}

async function load(mode: "off" | "shadow" | "auto", c: Case) {
  setMode(mode);
  return loadDb(c.files, c.wanted, c.params);
}

function report(label: string, ok: boolean, detail: string): void {
  checks++;
  if (ok) {
    console.log(`PASS  ${label}`);
  } else {
    failures++;
    console.log(`FAIL  ${label}${detail ? `\n      ${detail}` : ""}`);
  }
}

async function checkCase(c: Case): Promise<void> {
  const off = await load("off", c);
  const shadow = await load("shadow", c);
  const shadowMetrics = getScanMetrics();
  const auto = await load("auto", c);
  const autoMetrics = getScanMetrics();

  const label = `${c.name} (${c.wanted.size} wanted, ${c.params ? "selected" : "all"})`;

  report(
    `${label} off === shadow`,
    canonEqual(off, shadow),
    `scanned ${off.scanned}/${shadow.scanned}, objects ${off.objects.size}/${shadow.objects.size}`,
  );
  report(
    `${label} off === auto`,
    canonEqual(off, auto),
    `scanned ${off.scanned}/${auto.scanned}, objects ${off.objects.size}/${auto.objects.size}`,
  );
  report(`${label} shadow had no mismatch`, shadowMetrics.mismatches === 0, `mismatches=${shadowMetrics.mismatches}`);
  report(
    `${label} auto used Rust`,
    c.wanted.size === 0 || autoMetrics.rustRuns >= 1,
    `rustRuns=${autoMetrics.rustRuns} jsRuns=${autoMetrics.jsRuns} fallbacks=${autoMetrics.fallbacks}`,
  );
  report(
    `${label} auto fell back to JS zero times`,
    c.wanted.size === 0 || autoMetrics.fallbacks === 0,
    `fallbacks=${autoMetrics.fallbacks}`,
  );
}

async function checkMultiFile(tmp: string): Promise<void> {
  const a = path.join(tmp, "a.xml");
  const b = path.join(tmp, "b.xml");
  const dn = "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1";
  fs.writeFileSync(
    a,
    `<?xml version="1.0"?><raml><cmData><managedObject class="NOKLTE:LNCEL" version="v1" distName="${dn}"><p name="angle">10</p><p name="pMax">20</p></managedObject></cmData></raml>`,
  );
  fs.writeFileSync(
    b,
    `<?xml version="1.0"?><raml><cmData><managedObject class="NOKLTE:LNCEL" version="v2" distName="${dn}"><p name="angle">11</p></managedObject></cmData></raml>`,
  );
  const c: Case = {
    name: "multi-file last-wins",
    files: [
      { name: "a.xml", data: fs.readFileSync(a) },
      { name: "b.xml", data: fs.readFileSync(b) },
    ],
    wanted: new Set([dn]),
    params: new Set(["angle", "pMax"]),
  };
  await checkCase(c);
}

async function checkEmptyWanted(): Promise<void> {
  const xml = syntheticXml(3);
  const into = { objects: new Map(), filesRead: 0, scanned: 0 } as {
    objects: Map<string, { cls: string; version: string; p: Record<string, string> }>;
    filesRead: number;
    scanned: number;
  };
  setMode("auto");
  const src = () =>
    makeXmlSource(
      async function* () {
        yield Buffer.from(xml);
      },
      Buffer.byteLength(xml),
    );
  await scanXml(src(), new Set(), null, into);
  const m = getScanMetrics();
  report(
    "empty wanted drains and never starts Rust",
    into.scanned === 0 && into.objects.size === 0 && m.rustRuns === 0 && m.jsRuns === 1,
    `scanned=${into.scanned} objects=${into.objects.size} rust=${m.rustRuns} js=${m.jsRuns}`,
  );
}

async function main(): Promise<void> {
  const bin = process.env.RUST_SCAN_BIN?.trim() || defaultBinPath();
  if (!fs.existsSync(bin)) {
    console.error(`rust-scan binary not found at ${bin}. Set RUST_SCAN_BIN or build it first.`);
    process.exit(2);
  }

  process.env.RUST_SCAN_BIN = bin;
  process.env.RUST_SCAN_MIN_MB = "0"; // every non-empty file is eligible
  delete process.env.RUST_SCAN_MIN_MB_WINDOWS;
  delete process.env.RUST_SCAN_MIN_MB_LINUX;
  process.env.RUST_SCAN_CONCURRENCY = process.env.RUST_SCAN_CONCURRENCY || "2";
  process.env.RUST_SCAN_TIMEOUT_MS = process.env.RUST_SCAN_TIMEOUT_MS || "120000";
  process.env.RUST_SCAN_LOG = "0";

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "netact-parity-"));
  try {
    const cases: Case[] = [];

    // Real exports / stand-in databases (verify.ts generates *.test-db.xml from the CSVs).
    const sampleFiles = fs
      .readdirSync(samples)
      .filter((f) => f.endsWith(".test-db.xml") || f.endsWith(".expected.xml"))
      .sort();
    let i = 0;
    for (const f of sampleFiles) {
      const file = path.join(samples, f);
      const text = readText(file);
      if (!text.includes("<managedObject")) continue;
      const base = f.replace(/\.(test-db|expected)\.xml$/, "");
      cases.push(fileCase(`${base}${f.includes("test-db") ? "-db" : "-plan"} selected`, file, selectedParams, i++ % 2 === 0));
      cases.push(fileCase(`${base}${f.includes("test-db") ? "-db" : "-plan"} all`, file, null, i++ % 2 === 0));
    }

    // POC edge fixtures (small, committed with the POC).
    for (const [xmlName, wantedName, paramsName] of [
      ["edge.xml", "edge.wanted.txt", "edge.params.txt"],
      ["edge-truncated.xml", "edge-truncated.wanted.txt", "edge.params.txt"],
    ] as const) {
      const xmlPath = path.join(data, xmlName);
      const wantedPath = path.join(data, wantedName);
      if (!fs.existsSync(xmlPath) || !fs.existsSync(wantedPath)) continue;
      const wanted = new Set(
        readText(wantedPath)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      );
      const params = new Set(
        readText(path.join(data, paramsName))
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      );
      for (const p of [params, null] as const) {
        cases.push({
          name: `${xmlName} ${p ? "selected" : "all"}`,
          files: [{ name: xmlName, data: fs.readFileSync(xmlPath) }],
          wanted,
          params: p,
        });
      }
    }

    // Generated fixture: quirks that real exports may not cover.
    const synth = path.join(tmp, "synthetic.xml");
    fs.writeFileSync(synth, syntheticXml(120));
    const synthWanted = distNames(readText(synth));
    cases.push({
      name: "synthetic selected (memory source, spooled)",
      files: [{ name: "synthetic.xml", data: fs.readFileSync(synth) }],
      wanted: synthWanted,
      params: new Set(["angle", "pMax", "prachCS"]),
    });
    cases.push(fileCase("synthetic all (path-backed)", synth, null, true));

    for (const c of cases) await checkCase(c);
    await checkMultiFile(tmp);
    await checkEmptyWanted();
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  console.log(`\n${checks - failures}/${checks} parity checks passed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
