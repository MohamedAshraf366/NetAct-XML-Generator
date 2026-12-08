import { clsForDn, type DbLoad, type DbObject } from "./xmlscan";

/**
 * Validation and atomic merging of a Rust scan result.
 *
 * The Rust binary re-implements a byte-level quirk-for-quirk copy of `xmlscan.ts`; a validation
 * failure means "something is wrong, use JavaScript", never "trust it anyway". Nothing reaches the
 * caller's `DbLoad` until the whole result has been checked.
 */

export type ScanResultErrorCode =
  | "invalid_json"
  | "invalid_result"
  | "dn_outside_wanted"
  | "duplicate_dn"
  | "param_outside_wanted"
  | "cls_mismatch";

export class ScanResultError extends Error {
  constructor(
    public readonly code: ScanResultErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ScanResultError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Parses the JSON written by `rust-scan --out` and enforces the same invariants the JavaScript
 * scanner guarantees by construction. Throws `ScanResultError` on any violation.
 */
export function parseScanResult(
  raw: string,
  wanted: Set<string>,
  wantedParams: Set<string> | null,
): DbLoad {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ScanResultError("invalid_json", "result is not valid JSON");
  }

  if (!isRecord(parsed)) throw new ScanResultError("invalid_result", "result is not an object");

  const scanned = parsed.scanned;
  if (typeof scanned !== "number" || !Number.isSafeInteger(scanned) || scanned < 0) {
    throw new ScanResultError("invalid_result", "scanned is not a non-negative integer");
  }
  if (!Array.isArray(parsed.objects)) {
    throw new ScanResultError("invalid_result", "objects is not an array");
  }

  const restrictParams = wantedParams !== null && wantedParams.size > 0;
  const objects = new Map<string, DbObject>();

  for (const entry of parsed.objects) {
    if (!isRecord(entry)) throw new ScanResultError("invalid_result", "object entry is not an object");

    const dn = entry.dn;
    if (typeof dn !== "string" || dn.length === 0) {
      throw new ScanResultError("invalid_result", "object has no distName");
    }
    if (!wanted.has(dn)) {
      throw new ScanResultError("dn_outside_wanted", `unexpected distName ${dn}`);
    }
    if (objects.has(dn)) {
      throw new ScanResultError("duplicate_dn", `duplicate distName ${dn}`);
    }

    const cls = entry.cls;
    if (typeof cls !== "string") throw new ScanResultError("invalid_result", `${dn}: cls is not a string`);
    if (cls !== clsForDn(dn)) {
      throw new ScanResultError("cls_mismatch", `${dn}: unexpected class ${cls}`);
    }

    const version = entry.version;
    if (typeof version !== "string") {
      throw new ScanResultError("invalid_result", `${dn}: version is not a string`);
    }

    const pRaw = entry.p;
    if (!isRecord(pRaw)) throw new ScanResultError("invalid_result", `${dn}: p is not an object`);
    const p: Record<string, string> = {};
    for (const [name, value] of Object.entries(pRaw)) {
      if (typeof value !== "string") {
        throw new ScanResultError("invalid_result", `${dn}: parameter ${name} is not a string`);
      }
      if (restrictParams && !wantedParams!.has(name)) {
        throw new ScanResultError("param_outside_wanted", `${dn}: unexpected parameter ${name}`);
      }
      p[name] = value;
    }

    objects.set(dn, { cls, version, p });
  }

  return { objects, filesRead: 0, scanned };
}

/**
 * Merges a validated per-file result into an aggregate, reproducing the JavaScript sink's
 * last-file-wins semantics: a non-empty version overwrites, parameters merge key by key, and the
 * class of an existing object is never rewritten.
 */
export function mergeLoad(into: DbLoad, src: DbLoad): void {
  into.scanned += src.scanned;
  for (const [dn, o] of src.objects) {
    const current = into.objects.get(dn);
    if (!current) {
      into.objects.set(dn, { cls: o.cls, version: o.version, p: { ...o.p } });
      continue;
    }
    if (o.version) current.version = o.version;
    for (const name of Object.keys(o.p)) current.p[name] = o.p[name];
  }
}

export type CanonObject = { dn: string; cls: string; version: string; p: Record<string, string> };
export type Canon = { scanned: number; objects: CanonObject[] };

/** Deterministic, JSON-serialisable view of a load, used for shadow comparison and CI parity. */
export function canonOf(load: DbLoad): Canon {
  const objects = [...load.objects.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([dn, o]) => {
      const p: Record<string, string> = {};
      for (const k of Object.keys(o.p).sort()) p[k] = o.p[k];
      return { dn, cls: o.cls, version: o.version, p };
    });
  return { scanned: load.scanned, objects };
}

export function canonEqual(a: DbLoad, b: DbLoad): boolean {
  return JSON.stringify(canonOf(a)) === JSON.stringify(canonOf(b));
}

/**
 * A short, value-free description of a shadow divergence: counts only. DistNames and parameter
 * values are never logged (they identify customer cells).
 */
export function describeDivergence(a: DbLoad, b: DbLoad): string {
  const aKeys = new Set(a.objects.keys());
  const bKeys = new Set(b.objects.keys());
  let onlyJs = 0;
  let onlyRust = 0;
  let valueDiff = 0;
  let clsDiff = 0;
  let versionDiff = 0;

  for (const [dn, oa] of a.objects) {
    const ob = b.objects.get(dn);
    if (!ob) {
      onlyJs++;
      continue;
    }
    if (oa.cls !== ob.cls) clsDiff++;
    else if (oa.version !== ob.version) versionDiff++;
    else {
      const keys = new Set([...Object.keys(oa.p), ...Object.keys(ob.p)]);
      for (const k of keys) {
        if (oa.p[k] !== ob.p[k]) {
          valueDiff++;
          break;
        }
      }
    }
  }
  for (const dn of bKeys) if (!aKeys.has(dn)) onlyRust++;

  return `scanned ${a.scanned}/${b.scanned}, onlyJs ${onlyJs}, onlyRust ${onlyRust}, cls ${clsDiff}, version ${versionDiff}, value ${valueDiff}`;
}
