/**
 * POC dataset generator. Mirrors the shape of scripts/bench.ts's synthetic NetAct dump but writes
 * it to disk so both scanners can be compared on the same bytes.
 *
 * Usage:
 *   node --import tsx poc/js/gen.ts --mode lte --cells 20000 --extra 200000 --other 120 \
 *     --out poc/data/lte-medium.xml --wanted-every 1
 *   node --import tsx poc/js/gen.ts --mode nr --cells 10000 --extra 100000 --out poc/data/nr-medium.xml
 */
import fs from "node:fs";
import path from "node:path";
import { paramsFor, type Tech } from "../../src/lib/config";
import { dbParamNames, wantedDistNames } from "../../src/lib/diff";
import type { Row } from "../../src/lib/types";
import { parseArgs } from "./common";

const args = parseArgs(process.argv.slice(2));
const mode = (args.mode ?? "lte") as "lte" | "nr";
const tech: Tech = mode === "nr" ? "NR" : "LTE";
const cells = Number(args.cells ?? 20000);
const extra = Number(args.extra ?? 200000);
const other = Number(args.other ?? 120);
const every = Math.max(1, Number(args["wanted-every"] ?? 1));
const out = args.out;
if (!out) {
  console.error("missing --out");
  process.exit(2);
}

const defs = paramsFor(tech);
const paramNames = Object.keys(defs).filter((p) => !defs[p].idColumn);
const wantedParams = [...dbParamNames(paramNames, defs)];

fs.mkdirSync(path.dirname(out), { recursive: true });
const fd = fs.openSync(out, "w");
let bytes = 0;
const write = (s: string) => {
  bytes += Buffer.byteLength(s);
  fs.writeSync(fd, s);
};

write('<?xml version="1.0" encoding="UTF-8"?>\n<raml xmlns="raml21.xsd" version="2.1">\n<cmData type="actual">\n');

const noiseClasses = ["ANR", "IRAT", "PAG", "RAC", "HOC"];
for (let n = 0; n < extra; n++) {
  const cls = noiseClasses[n % noiseClasses.length];
  const ps: string[] = [];
  for (let k = 0; k < 20; k++) ps.push(`<p name="filler${k}">${k}</p>`);
  write(
    `<managedObject class="NOKLTE:${cls}" operation="create" version="xL24R3" distName="PLMN-PLMN/MRBTS-${n % 900}/LNBTS-${n % 900}/${cls}-${n}">${ps.join("")}</managedObject>\n`,
  );
}

const rows: Row[] = [];
for (let n = 0; n < cells; n++) {
  const mrbts = 100000 + Math.floor(n / 20);
  const cel = 100 + (n % 20);
  if (tech === "NR") {
    const bts = 200000 + Math.floor(n / 20);
    rows.push({ mrbtsId: String(mrbts), nrBtsId: String(bts), nrCellId: String(cel) });
    const ps: string[] = [];
    for (let k = 0; k < other; k++) ps.push(`<p name="otherParam${k}">${k}</p>`);
    for (const p of paramNames) {
      const value = p === "angle" ? String(10 + (n % 350)) : p === "csirsPower" ? "20" : "OLD";
      ps.push(`<p name="${p}">${value}</p>`);
    }
    write(
      `<managedObject class="com.nokia.srbts.nrbts:NRCELL" operation="create" version="NRBTSCL24R3_2413_120" distName="PLMN-PLMN/MRBTS-${mrbts}/NRBTS-${bts}/NRCELL-${cel}">${ps.join("")}</managedObject>\n`,
    );
  } else {
    rows.push({ mrbtsId: String(mrbts), lnBtsId: String(mrbts), lnCelId: String(cel) });
    const ps: string[] = [];
    for (let k = 0; k < other; k++) ps.push(`<p name="otherParam${k}">${k}</p>`);
    for (const p of paramNames) {
      let value = "OLD";
      if (p === "angle") value = String(10 + (n % 350));
      else if (p === "dlSectorBFWeightProfName" || p === "mMimoSectorBFProfName") value = "beam &amp; set A";
      else if (p === "raNondedPreamb") value = " 7 ";
      ps.push(`<p name="${p}">${value}</p>`);
    }
    write(
      `<managedObject class="NOKLTE:LNCEL" operation="create" version="xL24R3_2413_110" distName="PLMN-PLMN/MRBTS-${mrbts}/LNBTS-${mrbts}/LNCEL-${cel}">${ps.join("")}</managedObject>\n`,
    );
  }
}
write("</cmData>\n</raml>\n");
fs.closeSync(fd);

const wantedRows = rows.filter((_, i) => i % every === 0);
const wanted = [...wantedDistNames(wantedRows, paramNames, defs)];
const sparseRows = rows.filter((_, i) => i % 100 === 0);
const sparse = [...wantedDistNames(sparseRows, paramNames, defs)];
const base = out.replace(/\.xml$/i, "");
fs.writeFileSync(`${base}.wanted.txt`, wanted.join("\n") + "\n");
fs.writeFileSync(`${base}.sparse.wanted.txt`, sparse.join("\n") + "\n");
fs.writeFileSync(`${base}.params.txt`, wantedParams.join("\n") + "\n");
fs.writeFileSync(`${base}.params-all.txt`, "");

console.log(
  JSON.stringify({
    out,
    bytes,
    cells,
    extra,
    uniqueRows: rows.length,
    wanted: wanted.length,
    params: wantedParams.length,
  }),
);
