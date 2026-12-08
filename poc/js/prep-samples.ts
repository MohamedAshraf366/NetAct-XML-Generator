/**
 * Builds the wanted-distName / wanted-parameter files for a sample CSV exactly the way the convert
 * route does (technology, TDD, default parameters, unknown-header fallback).
 *
 * Usage: node --import tsx poc/js/prep-samples.ts <csv> <out-prefix>
 */
import fs from "node:fs";
import path from "node:path";
import {
  ALL_PARAM_NAMES,
  PARAM_ALIASES,
  defaultParamNamesFor,
  paramsFor,
  type ParamDef,
  type Tech,
} from "../../src/lib/config";
import { dbParamNames, wantedDistNames } from "../../src/lib/diff";
import { canonicalize, readInput } from "../../src/lib/input";

const ID_COLUMNS = ["mrbtsId", "lnBtsId", "lnCelId", "lnRelId", "nrBtsId", "nrCellId"];

async function main() {
  const csv = process.argv[2];
  const prefix = process.argv[3];
  if (!csv || !prefix) {
    console.error("usage: prep-samples.ts <csv> <out-prefix>");
    process.exit(2);
  }

  const parsed = await readInput(path.basename(csv), fs.readFileSync(csv));
  const { header, rows } = canonicalize(
    parsed.header,
    parsed.rows,
    [...ID_COLUMNS, ...ALL_PARAM_NAMES],
    PARAM_ALIASES,
  );
  const tech: Tech = header.includes("nrCellId") ? "NR" : "LTE";
  const tdd =
    tech === "LTE" && (header.includes("dlSectorBFWeightProfName") || header.includes("mMimoSectorBFProfName"));

  const defs: Record<string, ParamDef> = { ...paramsFor(tech) };
  for (const col of header) {
    if (!ID_COLUMNS.includes(col) && !defs[col]) {
      defs[col] =
        tech === "NR"
          ? { cls: "com.nokia.srbts.nrbts:NRCELL", suffix: "", defaultOn: false, tech: "NR" }
          : { cls: "NOKLTE:LNCEL", suffix: "", defaultOn: false, tech: "LTE" };
    }
  }
  const params = defaultParamNamesFor(tech).filter((p) => defs[p] && header.includes(p));
  const wanted = [...wantedDistNames(rows, params, defs, tdd)];
  const wantedParams = [...dbParamNames(params, defs)];

  fs.mkdirSync(path.dirname(prefix), { recursive: true });
  fs.writeFileSync(`${prefix}.wanted.txt`, wanted.join("\n") + "\n");
  fs.writeFileSync(`${prefix}.params.txt`, wantedParams.join("\n") + "\n");

  console.log(
    JSON.stringify({
      csv,
      tech,
      tdd,
      rows: rows.length,
      params: params.length,
      wanted: wanted.length,
      wantedParams: wantedParams.length,
    }),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
