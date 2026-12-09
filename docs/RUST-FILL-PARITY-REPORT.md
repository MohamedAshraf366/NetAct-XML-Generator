# Phase 4 — Rust Row Production Parity Report (no MDB writing)

Date: 2026-12-09 · Scope: isolated Rust port of XML→row production, proven
against the JavaScript reference. **No MDB was written or modified by the Rust
code** (schema is read via jetdb; rows are emitted as JSON/H/R text only).
Verified backup before implementation:
`D:\Programming\Task - Project\NetAct-XML-Generator-main--backup-fill-parity-20261209-161145`
(300 source files, SHA-256 verified). Production pipeline untouched
(`fill.ts`/`fillJobs.ts`/`MdbFill.java` clean in `git status`;
`RUST_SCAN_MODE=off` unchanged; nothing committed/pushed/deployed).

## Files created / modified

Created:

- `local-engine/src/fill_schema.rs` — jetdb-backed schema reader + faithful
  `buildFillSchema`/`resolveClass` port (DN format/capture compilation incl.
  `%5d%d` stacked-quantifier semantics and PLMN offset, OSS-first filter
  precedence, suffix rule index, child/flat/block plans, scalar lists,
  `IMPORT_PARAMETER_FILTER` flat params, dnShape cache, simple-map fast path).
- `local-engine/src/row_producer.rs` — `parseXmlStream` walker port,
  `parseManagedObjectBody`, `createFillSink` port (parent/child/flat/block
  rules, self-closing queue, duplicate non-merging, unknown counters),
  `createRowWriter` port (H/R encoding, empty omission, `nms_id=1`,
  `status=ACTUAL`, export-time meta), export-time helpers.
- `local-engine/src/row_model.rs` — `FillTable`/`FillCol`/`MetaCols`/
  `OrderedValues`/`FillRow` mirroring the JS shapes.
- `local-engine/src/value_conversion.rs` — port of Jackcess `convert()` +
  `parseRow()` application: Java `Long.parseLong`, narrowing BYTE/INT casts,
  BOOLEAN semantics, `BigDecimal` canonical form, `Double.parseDouble`
  subset (incl. hex floats/suffixes), date parsing (epoch/ISO/local/offset),
  TEXT truncation by UTF-16 units, per-value error counting, row-drop rule.
- `local-engine/src/bin/fill-rows-spike.rs` — parity CLI
  (`--format rows|lines|converted`, `--stats` peak self-report).
- `local-engine/spike/MakeFillTemplate.java` — generates the synthetic
  NetAct-like template MDB used by the harness (Jackcess; scratch tooling,
  `MdbFill.java` untouched).
- `scripts/test-fill-parity.ts` — JS-vs-Rust comparison harness
  (`npm run test:fill-parity`).

Modified: `local-engine/Cargo.toml` (+`regex = "1"`; `jetdb` was added in
Phase 3), `Cargo.lock`, `local-engine/src/lib.rs` (new `pub mod`s — not wired
into the engine server), `package.json` (one script entry).

## Parity results (exact, all executed)

`npm run test:fill-parity` → **22 passed, 0 failed**:

| Case | Rows | Stats | H/R lines |
|---|---|---|---|
| basic (parent/child/flat/block/scalar-adoption, duplicates, self-closing, unknowns, empty values) | ✅ exact (15 rows) | ✅ | ✅ byte-exact |
| entities + ADCE (`%5d%d` 7- and 10-digit splits, unicode, tab/newline/backslash/`!` escaping) | ✅ exact | ✅ | ✅ byte-exact |
| truncated final object | ✅ exact | ✅ | ✅ byte-exact |
| gzip input (vs plain twin reference) | ✅ exact | ✅ | ✅ byte-exact |
| converted spot checks (Long/Bool/Double/Decimal `12.3400`, ACTUAL, export-ms dates) | ✅ | — | — |
| large stress (200k objects → 800k rows) | ✅ canonical hash equal (`b48f4e4c83fde4e4`) | ✅ | ✅ hash equal |

Row ordering (parent → children → flat/block), duplicate handling (no merge —
both duplicate parent rows present), empty-value omission at the line layer,
and PLMN-offset id extraction all match exactly. No unexplained differences.

Conversion expectations are hand-derived from `MdbFill.java` source (the
converter is private and exercising it would require running the Java writer,
which this phase forbids); 13 unit tests cover overflow/wrapping
(`300→Byte(44)`, `3000000000→Int(-1294967296)`), decimal canonical forms
(`1E+2`, `0.0000001→1E-7`, `123.4500e2→12345.00`), dates, truncation, and
row-drop/error counting.

## Performance & memory (this machine, single runs)

Large stress (200k objects / 800k rows, ~40 MB XML):

- JS in-process (sink + writer, harness also clones every row): **11.3 s** wall.
- Rust CLI `--format lines`: **14.6 s** internal (23.9 s wall for `--format rows`,
  dominated by per-row `serde_json` serialization of the canonical rows output),
  **peak 22.6 MB** (self-reported process peak). Rust is *not* faster here —
  the JS sink is already optimized and the harness wall includes CLI spawn +
  jetdb schema build. converting/optimizing serialization and reusing a
  long-lived engine process (amortized schema) are the obvious next levers;
  parity, not speed, was this phase’s gate.

Small cases: JS 5–52 ms in-process vs Rust CLI 61–78 ms wall (spawn + schema
build dominate). `cargo test`: **22 lib tests + 1 HTTP integration test pass**
(includes 13 new unit tests across schema/conversion/producer modules).
Regression: `npm run test:fill` **32/32**, `npm run test:local-engine` **28/28**,
`npm run typecheck` clean — production behaviour unchanged.

## Known gaps

1. **No genuine NetAct template tested yet** — parity is proven on a synthetic
   template exercising every rule family, but a real template + export pair is
   still required before any fill enablement (Phase 2 plan, Stage 6).
2. **Parallel byte-range production not ported** — Rust spike is single-stream
   (deterministic order); the JS parallel path’s completion-order rows are out
   of scope for exact-parity purposes.
3. **Conversion approximations (documented in code):** TEXT truncation drops a
   straddling astral character instead of emitting a lone surrogate; dates
   truncate sub-ms fractions; hex-float parsing is simple-case exact;
   `BigDecimal` exponent range is i64-bounded; JS `Number::toString` for
   non-integral metadata cells is approximated.
4. **Converted-mode reference is hand-derived**, not Java-executed (see above).

## Readiness for a genuine-template test

**Ready to attempt it.** The schema reader (jetdb), rule compilation, sink,
writer encoding and conversion port are proven byte-exact against the JS
reference on a synthetic template covering all rule families. The next step is
exactly the Phase-2 Stage 6 gate: run both pipelines (JS today; Rust-hybrid
with the existing Java writer writes the MDB) against an operator-provided
genuine template + export and compare canonical cell-by-cell dumps. Until that
passes, `fillSupported` stays `false` and production fill is unchanged.
