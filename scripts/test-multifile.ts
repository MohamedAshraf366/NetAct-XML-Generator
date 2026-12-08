/**
 * Planned values may arrive as several CSV/XLSX files (or a folder). Each file is parsed and
 * canonicalized on its own, then mergeInputs() builds the header union the diff consumes.
 * This test locks in that merge: union header, file order, and blank cells for absent columns.
 */
import { ALL_PARAM_NAMES, PARAM_ALIASES } from "../src/lib/config";
import { canonicalize, mergeInputs, readInput } from "../src/lib/input";

let passed = 0;
let failed = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}`);
  }
};

const ID_COLUMNS = ["mrbtsId", "lnBtsId", "lnCelId", "lnRelId", "nrBtsId", "nrCellId"];

async function parse(name: string, text: string) {
  const parsed = await readInput(name, Buffer.from(text));
  return canonicalize(parsed.header, parsed.rows, [...ID_COLUMNS, ...ALL_PARAM_NAMES], PARAM_ALIASES);
}

async function main() {
  const a = await parse("a.csv", "mrbtsId,lnBtsId,lnCelId,csirsPower\n1,1,101,10\n2,2,102,12\n");
  const b = await parse("b.csv", "mrbtsId,lnCelId,dlRsBoost\n3,103,5\n");
  const merged = mergeInputs([a, b]);

  ok(
    merged.header.join(",") === "mrbtsId,lnBtsId,lnCelId,csirsPower,dlRsBoost",
    "header is the union of both files, in first-seen order",
  );
  ok(merged.header.filter((h) => h === "lnCelId").length === 1, "a column present in both files appears once");
  ok(merged.rows.length === 3, "all rows from both files are kept");
  ok(
    merged.rows[0].csirsPower === "10" && merged.rows[1].csirsPower === "12" && merged.rows[2].dlRsBoost === "5",
    "rows keep their own values",
  );
  ok(
    merged.rows[2].csirsPower === undefined && merged.rows[0].dlRsBoost === undefined,
    "columns missing from one file stay unset (nothing planned) on its rows",
  );

  const upper = await parse("upper.csv", "MRBTSID,LNCELID,CSIrsPower\n4,104,7\n");
  ok(
    upper.header.includes("mrbtsId") && upper.header.includes("lnCelId") && upper.header.includes("csirsPower"),
    "headers are canonicalized per file before merging",
  );

  const single = mergeInputs([await parse("one.csv", "mrbtsId,lnCelId,csirsPower\n9,109,1\n")]);
  ok(single.rows.length === 1 && single.header.length === 3, "a single file still merges unchanged");

  if (failed > 0) {
    console.log(`\n${failed} failed, ${passed} passed`);
    process.exitCode = 1;
  } else {
    console.log(`\n${passed} passed, 0 failed`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
