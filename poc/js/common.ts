import fs from "node:fs";
import type { DbLoad } from "../../src/lib/xmlscan";

export type CanonObject = {
  dn: string;
  cls: string;
  version: string;
  p: Record<string, string>;
};
export type Canon = { scanned: number; objects: CanonObject[] };

export function readLines(path: string): string[] {
  if (!path || path === "-") return [];
  const text = fs.readFileSync(path, "utf8");
  return text.split(/\r?\n/).filter((l) => l.length > 0);
}

function sortedRecord(p: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(p).sort()) out[k] = p[k];
  return out;
}

export function canonLoad(load: DbLoad): Canon {
  const objects = [...load.objects.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([dn, o]) => ({
      dn,
      cls: o.cls,
      version: o.version,
      p: sortedRecord(o.p),
    }));
  return { scanned: load.scanned, objects };
}

export function writeCanon(path: string, canon: Canon): void {
  fs.writeFileSync(path, JSON.stringify(canon));
}

export function readCanon(path: string): Canon {
  return JSON.parse(fs.readFileSync(path, "utf8")) as Canon;
}

/** Human-readable list of the first differences between two canonical results. */
export function diffCanon(a: Canon, b: Canon, limit = 10): string[] {
  const out: string[] = [];
  if (a.scanned !== b.scanned) out.push(`scanned: ${a.scanned} vs ${b.scanned}`);
  const am = new Map(a.objects.map((o) => [o.dn, o]));
  const bm = new Map(b.objects.map((o) => [o.dn, o]));
  for (const [dn, oa] of am) {
    const ob = bm.get(dn);
    if (!ob) {
      out.push(`missing in right: ${dn}`);
    } else if (oa.cls !== ob.cls) {
      out.push(`${dn}: cls ${oa.cls} vs ${ob.cls}`);
    } else if (oa.version !== ob.version) {
      out.push(`${dn}: version ${oa.version} vs ${ob.version}`);
    } else {
      const keys = new Set([...Object.keys(oa.p), ...Object.keys(ob.p)]);
      for (const k of keys) {
        if (oa.p[k] !== ob.p[k]) {
          out.push(`${dn}: ${k} ${JSON.stringify(oa.p[k])} vs ${JSON.stringify(ob.p[k])}`);
          break;
        }
      }
    }
    if (out.length >= limit) return out;
  }
  for (const dn of bm.keys()) {
    if (!am.has(dn)) {
      out.push(`missing in left: ${dn}`);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = "true";
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}
