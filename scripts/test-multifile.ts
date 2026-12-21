/**
 * Planned values may arrive as several CSV/XLSX files (or a folder). The converter plans every
 * file on its own - its technology, TDD flag and parameter set come from that file's header - and
 * then merges the resulting changes. This locks in per-file TDD resolution (dlRsBoost on FDD vs
 * TDD cells) and the merge rules.
 */
import { ALL_PARAM_NAMES, PARAM_ALIASES } from "../src/lib/config";
import { canonicalize, readInput } from "../src/lib/input";
import { planInputFiles } from "../src/lib/plan";
import { mergeChanges, wantedDistNames } from "../src/lib/diff";
import type { Change } from "../src/lib/types";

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
  return { name, ...canonicalize(parsed.header, parsed.rows, [...ID_COLUMNS, ...ALL_PARAM_NAMES], PARAM_ALIASES) };
}

async function main() {
  const fdd = await parse("FDD.csv", "mrbtsId,lnBtsId,lnCelId,angle,dlRsBoost\n19641,19641,1,50,1000\n");
  const tdd = await parse(
    "TDD.csv",
    "mrbtsId,lnBtsId,lnCelId,dlSectorBFWeightProfName,mMimoSectorBFProfName,angle,dlRsBoost\n" +
      "18879,18879,11,202,,25,1300\n",
  );
  const pci = await parse("PCI.csv", "mrbtsId,lnBtsId,lnCelId,phyCellId\n15390,15390,3,322\n");

  const { plans } = planInputFiles([fdd, tdd, pci], [], {}, ID_COLUMNS);
  ok(plans.length === 3, "every file gets its own plan");
  ok(plans[0].tech === "LTE" && !plans[0].tdd, "an FDD file is planned as non-TDD LTE");
  ok(plans[1].tdd, "a file with dlSectorBFWeightProfName is planned as TDD");
  ok(plans[2].params.join(",") === "phyCellId", "each file keeps only the parameters its header has");
  ok(
    plans[1].params.includes("dlRsBoost") && plans[1].params.includes("dlSectorBFWeightProfName"),
    "the TDD file compares its own TDD columns",
  );

  // The bug this fixes: merging the headers used to make the FDD file's dlRsBoost target TDD.
  const fddTargets = [...wantedDistNames(plans[0].rows, ["dlRsBoost"], plans[0].paramDefs, plans[0].tdd)];
  ok(
    fddTargets.length === 1 && fddTargets[0].endsWith("/LNCEL_FDD-0"),
    "FDD dlRsBoost still targets LNCEL_FDD-0 when a TDD file is uploaded too",
  );
  const tddTargets = [...wantedDistNames(plans[1].rows, ["dlRsBoost"], plans[1].paramDefs, plans[1].tdd)];
  ok(
    tddTargets.length === 1 && tddTargets[0].endsWith("/LNCEL_TDD-0"),
    "TDD dlRsBoost still targets LNCEL_TDD-0",
  );

  // Requested parameters are filtered against each file's own header.
  const requested = planInputFiles([fdd, tdd], ["dlSectorBFWeightProfName", "dlRsBoost"], {}, ID_COLUMNS).plans;
  ok(requested[0].params.join(",") === "dlRsBoost", "an FDD file ignores a requested TDD-only column");
  ok(
    requested[1].params.join(",") === "dlSectorBFWeightProfName,dlRsBoost",
    "the TDD file keeps the requested columns it actually has",
  );

  // Merge rules: same object from two files, later file wins per parameter, no duplicate names.
  const a: Change[] = [
    {
      distName: "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1",
      cls: "NOKLTE:LNCEL",
      version: "v",
      mrbts: 1,
      cel: 1,
      params: [
        { name: "angle", old: "", new: "10" },
        { name: "tac", old: "", new: "1" },
      ],
    },
  ];
  const b: Change[] = [
    {
      distName: "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1",
      cls: "NOKLTE:LNCEL",
      version: "v",
      mrbts: 1,
      cel: 1,
      params: [{ name: "angle", old: "", new: "20" }],
    },
  ];
  const into = new Map<string, Change>();
  mergeChanges(into, a);
  mergeChanges(into, b);
  const merged = into.get("PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1")!;
  ok(merged.params.length === 2, "merging two files does not duplicate a parameter");
  ok(merged.params.find((p) => p.name === "angle")!.new === "20", "the later file wins for the same parameter");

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
