# Phase 3 — Rust Schema Reader Spike Report (jetdb 0.4.0)

Date: 2026-12-09 · Scope: isolated proof of concept only. No production code changed,
no MDB writing attempted, no commit/push/deploy.
Verified backup before implementation:
`D:\Programming\Task - Project\NetAct-XML-Generator-main--backup-schema-spike-20261209-155426`
(296 source files; SHA-256 matched on `fill.ts`, `MdbFill.java`, engine files).

## Files created / modified

Created:

- `local-engine/src/bin/mdb-schema-spike.rs` — standalone read-only CLI: catalog +
  TDEF schema dump as deterministic JSON (tables sorted by name, columns by
  `(display_index, col_num)`, indexes/relationships sorted). Never calls
  `read_table_rows`; no table data is loaded.
- `local-engine/spike/SchemaDump.java` — Jackcess reference dump used only for
  comparison (new scratch tool; `MdbFill.java` untouched).
- `local-engine/spike/compare.mjs` — Rust-vs-Jackcess comparator (see its header
  for the exact commands).
- This report.

Modified: `local-engine/Cargo.toml` (+`jetdb = "0.4.0"`, marked spike-only; the
production `netact-engine` binary does not link it) and `Cargo.lock`.
`src/lib/fill.ts`, `src/lib/fillJobs.ts`, `tools/mdb-fill/MdbFill.java`,
`RUST_SCAN_MODE` defaults: untouched (verified via `git status`).

## Crate and APIs used

`jetdb 0.4.0` (pure Rust, MIT OR Apache-2.0, MSRV 1.87; Jet3→ACE17 reading).
APIs exercised: `PageReader::open`, `read_catalog` (`CatalogEntry {name,
object_type, table_page, flags}`, `is_system()`), `read_table_def`
(`TableDef {columns, indexes, num_rows, …}`), `ColumnDef {name, col_type,
col_size, scale, precision, is_fixed, is_auto_number(), display_index, …}`,
`TableDef::shown_size`, `IndexDef {name, index_num, index_type, columns:
Vec<IndexColumn{col_num, order}>, flags}`, `ColumnType::{to_byte,
is_variable_length}` + `Display`, and `read_relationships`
(`Relationship {name, from_table, to_table, columns, flags}`,
`has_referential_integrity()`).

## Supported vs unsupported schema fields

Supported and **exact vs Jackcess** on both fixtures (user tables):
table names/set, column names + order (design/display order), column types
(Access type byte 1:1), column sizes (TEXT in characters via `shown_size` ↔
Jackcess `lengthInUnits`; other types in bytes), variable-length flags,
AutoNumber flags, index names + column lists + sort order + primary-key flags.

Type pairs observed (Rust ↔ Jackcess, all byte-identical):
Boolean(1), Byte(2), Int(3), Long(4) ×2, Money(5), Double(7),
Timestamp(8)↔SHORT_DATE_TIME(8), Text(10) ×93, Guid(15) — 102 columns total.

Unsupported / not covered:

- **Writing** — jetdb is read-only by design (no write APIs exist). This spike attempts none.
- **Password-protected .accdb** — spike uses `PageReader::open`; jetdb requires
  `open_with_password` there. Error is explicit (exit 3).
- **Relationships on the Java side** — jetdb reads them (`read_relationships`),
  both fixtures contain none (Rust returned `[]`); the Jackcess scratch dump
  exposes no relationships API, so relationship equality is unverified.
- **System tables** — Rust enumerates MSys* tables (6–9 per fixture) with their
  indexes; Jackcess `getTableNames()` excludes them. User-table comparison is
  exact; system-table scope differs by design.
- **Types not present in fixtures** — Float, Binary, Ole, Memo, Numeric,
  BigInt, DateTimeExtended, ComplexType are exposed by the APIs but untested here.
- Index *unique/required/ignore-nulls* flags: jetdb exposes raw `flags`; the
  comparator did not decode them (Jackcess `isUnique` was dumped but not asserted).

## Rust vs Jackcess comparison

`node local-engine/spike/compare.mjs` → **ALL COMPARISON CHECKS PASSED** on
`samples/fixtures/mdb-fill-test.mdb` and `mdb-reader-test.mdb` (user tables):
identical table sets, column sequences, sizes, varlen/auto-number flags, and
index names/columns/PK/order. Output is deterministic (identical SHA-256 across
repeated runs). Error cases: missing file → exit 3 `cannot open … (os error 2)`;
non-MDB input → exit 3 `unknown Jet version byte: 0x6F`.

Fixture integrity: SHA-256 of both tracked fixtures is unchanged after all runs
(the spike is read-only in practice as well as by API design).

## Performance (this machine, release builds)

| Fixture | Rust spike wall (20-run avg, incl. spawn) | Rust peak working set | Jackcess dump wall (3-run avg, incl. JVM start) | Java peak |
|---|---|---:|---|---:|
| mdb-fill-test.mdb (216 KB, 1 user table) | 35.6 ms | 4.6 MB | 807 ms | — |
| mdb-reader-test.mdb (116 KB, 4 user tables, 102 cols) | 36.1 ms | 5.1 MB | 855 ms | 51.6 MB |

Peak measured via sampled `PeakWorkingSet64` (spike `--hold-ms` keeps the
process alive only so the counter can be sampled; it does not affect the dump).

## Test results

- `cargo test` (local-engine): **10/10 passed** (9 unit + 1 HTTP integration) — unchanged.
- `npm run test:fill`: **32/32 passed** — production fill pipeline untouched.
- Comparator: **all checks passed** on both fixtures (see above).
- Determinism + error cases: pass (exit codes 0/2/3 as designed).

## Recommendation

**Proceed** to Phase-2 plan Stage 2 (XML→row transformation port) on the hybrid
track, with the schema stage based on `jetdb`. The spike proves the reader half
on fixtures; the remaining gates before any fill enablement are unchanged:
genuine-template schema equality (Stage 6), row-production parity, and
read-back validation. Stop here per instructions — no Rust Fill implementation
was started.
