import { defaultParamNamesFor, paramsFor, type ParamDef, type Tech } from "./config";
import type { Row } from "./types";

export type PlannedInput = { name: string; header: string[]; rows: Row[] };

export type FilePlan = {
  name: string;
  rows: Row[];
  tech: Tech;
  tdd: boolean;
  params: string[];
  paramDefs: Record<string, ParamDef>;
};

/** TDD exports use a different child object for dlRsBoost (LNCEL_TDD instead of LNCEL_FDD). */
export function isTddHeader(header: string[]): boolean {
  return header.includes("dlSectorBFWeightProfName") || header.includes("mMimoSectorBFProfName");
}

/**
 * Plan every uploaded file on its own: its own technology, TDD flag, parameter definitions and
 * compared parameter list. This is what keeps an FDD file's `dlRsBoost` on `LNCEL_FDD-0` when a
 * TDD file (whose header carries the TDD-only columns) is uploaded in the same run.
 *
 * A file with no matching parameter column still gets a plan; the caller decides whether to skip
 * it (it cannot contribute any change).
 */
export function planInputFiles(
  files: PlannedInput[],
  requested: string[],
  customMappings: Record<string, ParamDef>,
  idColumns: string[],
): { plans: FilePlan[]; knownNames: string[] } {
  const known = new Set<string>();
  const plans: FilePlan[] = [];

  for (const file of files) {
    const tech: Tech = file.header.includes("nrCellId") ? "NR" : "LTE";
    const tdd = tech === "LTE" && isTddHeader(file.header);
    const paramDefs: Record<string, ParamDef> = { ...paramsFor(tech), ...customMappings };

    // Fallback: an unrecognised header column is mapped to this technology's base cell class.
    for (const col of file.header) {
      if (!idColumns.includes(col) && !paramDefs[col]) {
        paramDefs[col] =
          tech === "NR"
            ? { cls: "com.nokia.srbts.nrbts:NRCELL", suffix: "", defaultOn: false, tech: "NR" }
            : { cls: "NOKLTE:LNCEL", suffix: "", defaultOn: false, tech: "LTE" };
      }
    }
    for (const name of Object.keys(paramDefs)) known.add(name);

    const chosen = requested.filter((p) => p in paramDefs);
    const defaults = defaultParamNamesFor(tech).filter((p) => paramDefs[p]);
    const params = (chosen.length ? chosen : defaults).filter((p) => file.header.includes(p));

    plans.push({ name: file.name, rows: file.rows, tech, tdd, params, paramDefs });
  }

  return { plans, knownNames: [...known] };
}
