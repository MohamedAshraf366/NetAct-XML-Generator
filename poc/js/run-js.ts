/**
 * POC run-js: runs the unmodified production streaming scanner over one XML file.
 *
 * Usage:
 *   node --import tsx poc/js/run-js.ts --xml <file> --wanted <file|-> --params <file|-> --out <file>
 *
 * Prints one JSON line of stats to stdout. The canonical result (same shape as rust-scan's
 * --out JSON) goes to --out so the two implementations can be compared byte for byte.
 */
import fs from "node:fs";
import { makeScanSink, parseXmlStream, type DbLoad } from "../../src/lib/xmlscan";
import { canonLoad, parseArgs, readLines, writeCanon } from "./common";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const xmlPath = args.xml;
  if (!xmlPath) {
    console.error("missing --xml");
    process.exit(2);
  }

  const wanted = new Set(readLines(args.wanted ?? "-"));
  const wantedParams =
    args.params === undefined || args.params === "-" ? null : new Set(readLines(args.params));

  const into: DbLoad = { objects: new Map(), filesRead: 0, scanned: 0 };
  const sink = makeScanSink(wanted, wantedParams && wantedParams.size > 0 ? wantedParams : null, into);

  const started = performance.now();
  await parseXmlStream(fs.createReadStream(xmlPath, { highWaterMark: 1024 * 1024 }), sink);
  const scanMs = performance.now() - started;

  const canon = canonLoad(into);
  if (args.out) writeCanon(args.out, canon);

  const usage = process.resourceUsage();
  console.log(
    JSON.stringify({
      impl: "js",
      scanMs: Number(scanMs.toFixed(3)),
      scanned: into.scanned,
      matched: into.objects.size,
      maxRSSMB: Number((usage.maxRSS / 1024).toFixed(1)),
      rssMB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    }),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
