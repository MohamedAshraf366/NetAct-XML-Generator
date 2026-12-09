# Rust MDB Fill — Feasibility & Implementation Plan (Phase 2)

Date: 2026-12-09 · Status: **plan only — no Rust Fill code was implemented in this phase.**
Verified backup taken before any work:
`D:\Programming\Task - Project\NetAct-XML-Generator-main--backup-rustfill-plan-20261209-154459`
(295 source files, SHA-256 verified on key files). Existing JS/Java pipeline untouched.

## 0. Verdict

| Question | Answer |
|---|---|
| Can Rust replace the JS XML→row production? | **Yes** — it is a well-defined port (schema compilation + sink rules below). The proven Rust scanner already covers the streaming/tokenizing layer. |
| Can Rust replace the MDB *schema read*? | **Probably, via a read-only crate** (`jetdb`, verified read-only) — subject to a spike against a genuine template. Fallback: a new tiny read-only Jackcess schema-dump helper (existing `MdbFill.java` untouched). |
| Can Rust replace the MDB *writer* safely today? | **No.** No mature, proven pure-Rust Jet/ACE *append-to-existing-template* writer exists. One crate (`datacraft-jet`) claims a Jet4 writer, but it is pre-1.0, whole-dataset oriented, and unproven for our append/index/long-value workload. |
| Recommended architecture | **Hybrid**: Rust does schema + XML→rows + orchestration; the existing Java Jackcess writer (`MdbFill`, unchanged) still writes the MDB via the identical H/R protocol. Native writer only later, behind a capability flag, after read-back parity. |
| Production default until then | Existing JS pipeline (Automatic/Cloud). Rust engine stays `fillSupported:false`. |

---

## 1. Pipeline audit (current JS/Java fill)

### 1.1 Flow diagram

```text
Browser ──chunked──▶ /api/upload ──────────────┐ (local/Docker)
Browser ──direct───▶ private Vercel Blob ──────┤ (Vercel; backend downloads presigned)
                                                ▼
fillable inputs:  dump.xml | dump.xml.gz | dump.rar     template: Dump 4G+5G.mdb
                                                │
  fillJobs.run (src/lib/fillJobs.ts)            ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ 1 validate template magic (kindOf) → copy template → jobDir/out.mdb    │
  │ 2 validate export kind (xml|gz|rar; ZIP rejected with guidance)        │
  │ 3 prepare (only if parallel workers available):                        │
  │     gz/rar ──stream-unpack──▶ jobDir/*.unpacked.xml  (disk-guarded;     │
  │     on DiskSpaceError → fall back to streaming ingest path)            │
  │ 4 buildFillSchema(out.mdb)          [mdb-reader, file-backed pages]    │
  │ 5 fillDatabase:                                                        │
  │     exportTime = <log dateTime> (wall clock, interpreted UTC)          │
  │     ├─ single-stream: parseXmlStream ─▶ createFillSink ─▶ RowWriter ─┐ │
  │     └─ parallel (≥64 MiB seekable XML, workers>1): byte-range split  │ │
  │        at <managedObject boundaries; N×fillWorker (own schema+rows) ─┤ │
  │                                                                      ▼ ▼
  │                                            Java 17: MdbFill (Jackcess 5.0.4)
  │                                            H/R/E lines on stdin, ROWS/ERR/DONE on stderr
  │ 6 yazl ZIP (store, no compression): jobDir/<base>.zip  containing <base>.mdb
  │ 7 job done → downloadable 12 h (sweep) → /api/fill/download streams ZIP
  └─────────────────────────────────────────────────────────────────────────┘
```

One fill job runs at a time per process (`fillJobs` queue; the remote backend
reuses the same engine). Cancel only works while queued. On error the job dir
and uploads are deleted by `cleanupJob`.

### 1.2 Input validation & preparation (`fillJobs.ts`, `archive.ts`)

- Template: first 64 bytes must sniff as MDB (`Standard Jet DB`/`Standard ACE DB`
  at offset 4) else the job fails before any work. Template is **copied** to
  `out.mdb`; the uploaded template is deleted right after copying.
- Export must sniff as `xml | gz | rar`; ZIP is rejected with explicit guidance;
  anything else fails with “not a RAML XML (or RAR/GZ containing one)”.
- Parallel eligibility: kind `xml` ≥ 64 MiB seekable file, or gz/rar that can be
  materialized, **and** workers > 1 (`MDB_FILL_WORKERS`, default
  `max(2, min(4, CPUs−1))`), **and** `fillWorker.ts` exists. Materialization
  streams the *first* XML member to `*.unpacked.xml` (duplicates drained),
  pre-checks free disk (expected + 256 MiB; gzip size peeked from header when
  available) and aborts to the streaming path if free space drops below 128 MiB.
- Streaming path uses `ingest()` (archive.ts): native `unrar` streaming into the
  sink when available, WASM fallback otherwise; gzip via zlib stream.

### 1.3 Schema discovery (`buildFillSchema`, `fill.ts:176`)

Reads the template copy through `mdb-reader` over a file-backed buffer. Only
three metadata tables plus table/column catalogs are consumed:

- **`IMPORT_CLASS_FILTER`** — rows with `raml2_dn_format`, `class`,
  `raml2_dn_parameters`. Sorted OSS-first (`class_filter_name === "OSS"` wins);
  first row per db-class wins (`filterByClass`). Generic/SCF/NAdC rows remain as
  fallbacks in the rule index.
- **Rule index**: `compileDnFormat` turns `PLMN-PLMN/MRBTS-%d/LNBTS-%d` into an
  anchored regex (`%…[dsi]` → `[^/]+`). Every trailing suffix of the db-class
  tokens is indexed (`…_LNCEL_FDD` registers `lncel_fdd`, `fdd`, …) so XML class
  names resolve regardless of vendor prefix length.
- **ID capture**: `compileDnCapture` builds a capturing regex (`%5d%d` → two
  groups, `%s` → `([^/]+)`); a leading empty `raml2_dn_parameters` entry means
  “PLMN placeholder” and sets `idOffset = captureCount − idNames.length`.
  If counts mismatch, it falls back to one-id-per-segment. Id columns must all
  exist in `A_<dbClass>` or the class is disabled (`classes.set(dbClass, null)`).
- **OSS format groups**: db-classes sharing the same lower-cased OSS dn-format
  form *block-table groups* (LNCEL + its 13 block tables, etc.).
- **`IMPORT_LIST_MAPPING`** (OSS rows only): `mapping_type=1` → child tables
  (`A_<child_class>`; values = child columns minus id/`listId`/meta columns;
  single-value plans become `scalarLists` for name-drift adoption);
  `mapping_type=2` → flattened lists (`parameter_prefix_list` targets mapped
  with every `_suffix` key, destination matched by dn regex, not by class).
- **`IMPORT_PARAMETER_FILTER`** (OSS): parent params stored in same-distName
  block tables (`external_name ?? parameter` → destination column).
- Meta columns excluded from param mapping: `template_name`, `template_set`,
  `status`, `last_modified`, `last_actual_import`. Their positions are kept
  per table (`metaOf`).

### 1.4 XML → row transformation (`parseManagedObjectBody:592`, `createFillSink:726`)

The sink consumes `parseXmlStream` tag/body events (same streaming walker as the
scanner; bodies ≤64 MiB assembled only for resolved objects):

1. `onTag`: read `class` + `distName`; `resolveClass`:
   fast path via `simple` map (single candidate class) with exact-capture then
   segment fallback; otherwise per-dnShape cache, preferring the rule whose
   format matches a `PLMN-PLMN/…` distName. Unresolvable → `skippedClass++`,
   body skipped without assembly. Self-closing objects are queued
   (`pendingSelf`) and emitted with an empty body at the next object/EOF —
   i.e. they still create id-only parent + block rows. **Duplicate distNames
   are NOT merged in fill** (unlike scan): every occurrence emits its own rows;
   uniqueness, if any, is enforced (or not) by the MDB indexes at write time.
2. Body parse: flat `<p>` params (document order, decoded, trimmed) plus
   top-level `<list>` blocks; list items are `<item>` blocks of `<p>` children,
   or direct scalar `<p>` values when there are no items. Nested lists stop
   item parsing (`parseP` returns at `<list`).
3. Parent row: id columns from captured dn values, then params mapped
   case-insensitively (`paramLookup` cache; name → column index). Unmapped
   params try `flatParams` (block-table destinations matched by dn regex +
   id availability), else `unknownParams++` and the value is dropped.
   Empty-string values later vanish (see §1.5).
4. Child lists (`mapping_type=1`): one row per item (or per scalar), parent id
   columns repeated, `listId = itemIndex+1` when the child has a `listId`
   column; item params mapped by lower-case name; unknown item params counted.
   Scalar-list adoption: an unmapped scalar list is adopted by the class’s
   single scalar child list if exactly one exists (export/template name drift).
5. Flat lists (`mapping_type=2`): all items merge into **one** destination row
   per table (created on first touch via `flatDest`); repeated columns are
   last-value-wins within that row.
6. Block tables: for every same-format sibling table, an (possibly empty) row
   is materialized per parent object when its id columns resolve — NetAct
   semantics, even when no param targets the block.
7. Per-object emission order: parent row, child rows (list order), flat/block
   rows. Stats: `objects`, `parentRows`, `childRows`, plus `skippedClass`,
   `unknownParams`, `unknownLists` counters (top-N surfaced in the UI/result).

### 1.5 Row encoding & Java writer (`createRowWriter:906`, `MdbFill.java`)

Transport (UTF-8 lines; `!` = empty; `\t \n \r \\` escaped; literal `!` → `\!`):

```text
H\t<id>\t<table>\t<col1>\t<col2>…     once per table (all table columns, catalog order)
R\t<id>\t<idx>:<value>\t…             sparse row; idx = position in the H declaration
E                                      flush + close
```

JS-side rules before sending: empty/`null` values are **omitted entirely**
(a param with empty XML value leaves the column NULL); `nms_id` defaults to
`1` when the column exists and the row doesn’t set it; `status="ACTUAL"`,
`last_modified = last_actual_import = exportMs` are appended to every row
whose table has those meta columns. `exportMs` = `<log dateTime>` wall clock
interpreted as UTC (`wallClockMs`), falling back to `Date.now()`; the JVM runs
with `-Duser.timezone=UTC` so Access serial dates match NetAct’s verbatim
wall-clock storage.

Java-side rules (`convert:382`, `parseRow:267`): empty → null (column unset);
`BOOLEAN`: `"1"|"true"|"yes"` (case-insensitive) else false; `BYTE/INT/LONG`
via `Long.parseLong` + cast (out-of-range wraps); `BIG_INT/NUMERIC/MONEY` →
`BigDecimal`; `FLOAT/DOUBLE` → `Double`; `TEXT` silently truncated to the
column’s max length; `MEMO` verbatim; dates: epoch-ms long → `Date`, else
ISO `OffsetDateTime`, else `LocalDateTime` (space→`T`) in the JVM zone (UTC).
A conversion failure increments `errors`, prints `ERR <table> <column> <why>`,
and drops only that value; a row with zero converted values is dropped silently.

Batching/atomicity: per-table batches of 500 rows (`MDB_FILL_BATCH`), global
cap 1 M buffered rows (`MDB_FILL_GLOBAL_BATCH`) flushing the largest table;
stdin reader thread feeds a 50k-line queue. `Database` is opened
`setReadOnly(false).setAutoSync(false)`, foreign keys unenforced, expressions
unevaluated. `Table.addRows` per flush; on `BatchUpdateException` the update
count salvages the good prefix, the offending row is counted/skipped and the
rest retried; other failures fall back to row-by-row inserts with per-row
`ERR` counting. There is **no transaction rollback**: a failed job’s partial
MDB is discarded with the job dir, but a successful job is exactly the rows
Jackcess accepted — errors are reported, not fatal.

Indexes/relationships: the writer never creates or alters schema — it appends
to the template copy. Jackcess maintains the template’s existing indexes as
rows are added (this is the hard part any native writer must reproduce);
foreign keys are explicitly not enforced during fill.

### 1.6 Parallel path (`fillDatabaseParallel:1191`, `fillWorker.ts`)

For seekable XML ≥64 MiB: byte ranges split at `<managedObject` boundaries
(found within a 64 MiB probe window); each worker rebuilds the schema from the
template copy, uses **deterministic table ids** (sorted table names, index+1 —
so concurrent `H` declarations agree), parses only its range, and streams
H/R lines to its stdout; the parent forwards worker output into the single
Java stdin with pause/resume backpressure. Row order across workers is
completion order (documented nondeterminism for duplicate keys — set
`MDB_FILL_WORKERS=1` for deterministic single-stream order). Worker stats are
merged centrally; Java `ERR` accounting is global.

### 1.7 Temp-file & disk lifecycle

Under `NETACT_TMP_DIR` (`netact-fill/<jobId>/`): template copy `out.mdb`
(grows to final dump), optional `*.unpacked.xml`, final `<base>.zip`
(stored/uncompressed via yazl; MDB deleted after zipping). Uploads live under
`netact-uploads/` and are removed as soon as copied/consumed. Finished jobs
are swept after 12 h. Peak disk ≈ compressed inputs + unpacked XML +
template copy + growing MDB + ZIP (staged, not all simultaneously at max).

---

## 2. Rust MDB feasibility

### 2.1 Crate survey (checked 2026-12-09 via crates.io API + docs.rs/GitHub READMEs)

| Crate | Version / updated | Claim | Evidence | Verdict for fill |
|---|---|---|---|---|
| `jetdb` | 0.4.0, 2026-10-27, ~45k downloads, MIT/Apache-2.0 | Pure-Rust **reading** .mdb/.accdb (Jet3→ACE17) | README: “Read-only (no write support)”; MSRV 1.87 | **Schema-reader candidate** — spike must confirm catalog + `IMPORT_*` row access and column-name fidelity on a genuine template |
| `datacraft-jet` (+ `datacraft-core`) | 0.2.4, 2026-12-05, ~4.7k downloads | Jet3/4 read; **Jet4/ACE writer** (tables/rows/schema, AutoNumber counter, documented type mapping) | docs.rs `port_write` mapping table is real, but the crate sits behind DataCraft’s `StoragePort` whole-dataset model (load → batch ops → atomic write-back); pre-1.0, single-vendor | **Spike-only candidate for a native writer.** Unproven: streaming append into an existing 1.3 GB template without loading/index-rebuilding everything; long-value/MEMO overflow behavior; index fidelity vs Jackcess. Do not base the plan on it |
| `mdbsql` | 0.1.8, 2026-11-05 | SQL over Access via FFI to C `libmdbsql` (mdbtools) | README: FFI/pkg-config or vendored C build; mdbtools is a query/read tool | Rejected: C FFI + build complexity (even with `bundled`), read/query oriented, no streaming append story |
| `mdbtools-pure-rs` | 0.1.0, 2026-06-01, ~0.8k downloads | Pure-Rust port of mdbtools reading | README/description: reading | Dominated by `jetdb`; not pursued |
| `odbc-api` + ACE redistributable | mature | ODBC INSERTs into MDB | Requires Microsoft Access Database Engine install (bitness-locked, not standalone) | Rejected: driver distribution + not portable; violates standalone goal |
| Hand-rolled Jet4 writer | — | Append rows to template copy | Format work below (§2.2) | Only after hybrid ships, behind a flag, with read-back parity gates |

### 2.2 What writing an MDB actually entails (even “append-only”)

Access Jet3/Jet4 files are paged databases: header + catalog (`MSysObjects`)
describing tables/columns/indexes; per-table data pages with row records;
overflow pages for long TEXT/MEMO/OLE values; index pages (B-tree) per index
in the template; free-space tracking; AutoNumber counters in table defs;
Jet4 text is UTF-16. Appending millions of rows correctly means: allocating
pages, placing rows, chaining overflow values, maintaining **every template
index** incrementally, respecting column nullability/types/page-size variants
(1K/2K/4K), and leaving a file that Access, Jackcess *and* `mdb-reader` all
read identically — including the template’s existing (empty) rows and
relationships metadata. This is precisely the battle-tested part Jackcess
already does; reimplementing it is a multi-month, high-corruption-risk effort
with no current parity test asset (no genuine template in-repo). Reading, by
contrast, is a solved problem in Rust (`jetdb`) and is all the schema stage
needs — the Java writer re-reads real column types itself at `H` time, so the
Rust schema port only needs *names/order + the three IMPORT_* tables’ rows*.

### 2.3 Hybrid vs native

**Hybrid (recommended):** Rust owns everything except the final MDB page
writes. Schema via `jetdb` (spike-gated) or a new read-only Jackcess dump
helper; row production ported faithfully; rows streamed to the **existing**
`MdbFill` process over the identical H/R protocol (same batching, same
conversion/truncation/error semantics — zero behavioral drift in the only
irreversible step). Java 17 remains a fill-only runtime requirement,
documented in `local-engine/README.md` capabilities.

**Native writer (later, optional):** evaluate `datacraft-jet` in a throwaway
spike (append 100k rows to a template copy without loading it whole; read back
with Jackcess *and* `mdb-reader`; compare index integrity + cell values).
Only if that passes does a native writer become a roadmap item — and even
then it ships behind `fillSupported` gating with the hybrid path as rollback.

---

## 3. Recommended architecture (hybrid fill in the local engine)

```text
local-engine (new fill operation)
  schema.rs   jetdb (spike) ─▶ FillSchema { rules, classes, lists, blocks, flat }
              └─ fallback: spawn NEW MdbSchemaDump.java (read-only Jackcess dump → JSON lines)
  fill.rs     streaming XML (existing scan walker adapted) ─▶ sink ─▶ sparse rows
              row writer (H/R encoding incl. ACTUAL/export-time/nms_id rules)
  writer.rs   spawn existing MdbFill (tools/mdb-fill/classes + jackcess jar,
              Java resolved like fill.ts: MDB_FILL_JAVA → JAVA_HOME → tools/jre → PATH)
  jobs.rs     fill job: stage files in job dir (template copy first), progress
              (objects/rows/bytes), cancel = terminate Java child + discard output,
              result = ZIP (stored) streamed to download
```

Single-stream first (matches JS semantics exactly, incl. row order); byte-range
parallelism second (Rust threads over the same split points, deterministic
sorted table ids). `RUST_SCAN_MODE` is untouched — this is the *engine’s* fill
operation, not the website scanner dispatch.

---

## 4. Staged implementation roadmap

### Stage 1 — MDB schema reader (spike, then integrate)
- **Files:** new `local-engine/src/mdb_schema.rs`; `Cargo.toml` (+`jetdb`); fixture test comparing dump vs `mdb-reader` output on `samples/fixtures/mdb-fill-test.mdb` and (operator-provided) a genuine template.
- **Deps:** `jetdb 0.4` (dev spike first; promote only if gate passes).
- **Tests:** table list, column names/order for `A_*`/`IMPORT_*`, row values of the three IMPORT tables (stringified) equal to JS `buildFillSchema` inputs; Jet3 fixture + Jet4 template both open.
- **Risks:** column-type metadata differences (mitigated: writer re-reads types); password/encrypted templates (out of scope — engine rejects with clear error). **Fallback:** new read-only `tools/mdb-fill/MdbSchemaDump.java` (additive file; `MdbFill.java` untouched).
- **Rollback:** delete module + dependency; capability stays false. **Gate:** byte-equal schema inputs on fixture + genuine template.

### Stage 2 — XML→row transformation (pure port, offline)
- **Files:** new `local-engine/src/fill_schema.rs` (compile rules/captures/blocks/flat plans), `fill_sink.rs` (parseManagedObjectBody + build rules + stats), `row_writer.rs` (H/R encoding). Reuse the Phase-1 scanner walker.
- **Tests:** golden unit tests per rule in §1.4: id capture incl. `%5d%d` + PLMN offset, segment fallback, duplicate occurrences (no merge), self-closing queue, child/flat/block/scalar-adoption, unknown param/list/class counters, meta exclusion. Cross-check emitted H/R lines against JS `createRowWriter` output for synthetic objects fed through both sinks.
- **Risks:** regex semantics (JS `RegExp` vs Rust `regex` crate — anchored `[^^/]` classes and `\d{width}` captures port cleanly; dnShape cache keyed identically). **Rollback:** module-compiled only, not wired to jobs. **Gate:** golden H/R equality on the synthetic suite.

### Stage 3 — Writer integration (hybrid)
- **Files:** new `local-engine/src/fill.rs` (Java resolution mirroring `fill.ts: resolveJava/ensureJavaRuntime`, helper presence checks), job staging mirroring `fillJobs` (template copy, kind validation, gz/rar materialize-or-stream), ZIP step (stored entries, streamed).
- **Deps:** none new (existing jars/classes shipped/traced as today). **Tests:** synthetic-template fill via engine HTTP job vs JS fill: row counts per table, cell-by-cell canonical dump equality (§5), error/sample counts.
- **Risks:** row-order differences only from parallelism (single-stream stage is deterministic); Java stderr parsing parity. **Rollback:** operation stays capability-off. **Gate:** canonical equality on synthetic template.

### Stage 4 — Batching, progress, cancellation, recovery
- **Files:** `jobs.rs` fill variant; progress = objects/rows/bytes (bytes only measurable single-stream/materialized); cancel = kill Java child + workers, discard partial MDB (improvement over today’s queued-only cancel, but result discarded either way); crash recovery = job dir sweep (records are in-memory, same contract as scan).
- **Tests:** cancel during Java write leaves no result and cleans temp; progress monotonic; backpressure (writer queue caps) under slow Java. **Rollback:** n/a (additive). **Gate:** cancel test + no orphan `java` processes.

### Stage 5 — Parallel row production (optional, after 1–4 pass)
- **Files:** `fill.rs` byte-range split (`xmlSplitPoints` semantics) with Rust threads; deterministic sorted table ids. **Tests:** parallel vs single-stream canonical equality (order-insensitive compare), split-boundary objects never lost/duplicated. **Risks:** completion-order row order (documented, matches JS). **Gate:** parity + measured speedup; else stay single-stream.

### Stage 6 — Genuine NetAct template compatibility
- **Needs:** operator-provided genuine template + real export (never committed). Run JS vs Rust-hybrid fills; canonical per-table dumps compared cell-by-cell (types via Jackcess read-back + `mdb-reader` cross-read); investigate every mismatch (expected hunting grounds: block tables, flat lists, WRITE of dates/booleans, TEXT truncation edges).
- **Gate:** zero unexplained mismatches on the genuine pair. This gate — not the build — authorizes flipping `fillSupported`.

### Stage 7 — Output validation & read-back (permanent harness)
- **Files:** `scripts/test-fill-parity.ts` (new) — canonical dump comparator (sorted tables/rows/values incl. type tags), schema comparator (tables/columns/indexes via Jackcess dump), corruption probes (Jackcess open + `mdb-reader` open + row-count reconciliation vs stats). Runs in CI on synthetic template; genuine-template run stays manual/operator-side.

---

## 5. Performance testing plan (Phase 4 — not executed this phase)

Identical inputs for both pipelines: same export file, same template copy bytes.
Datasets: `poc/data/lte-medium.xml` + a genuine template (operator-provided);
synthetic template for CI. Metrics per run: total wall time (stage-split:
prepare/schema/fill/zip), peak RSS per process (JS workers + JVM separately;
Rust engine + JVM), temp-disk peak (job-dir sampling), output MDB size,
rows per table, errors/skipped counts. Correctness gates before any timing
claim: schema equality (tables/columns/indexes), per-table row counts,
cell-by-cell value+type equality via canonical dump (dates compared as epoch
serials, floats as exact Java conversions, TEXT post-truncation), successful
read-back by Jackcess **and** `mdb-reader`, MDB opens in Access-compatible
tooling where available. Timing is reported only for configurations passing
all gates (per prompt rule: no fake/simulated results). Expected profile based
on Phase-1 scan benchmarks: Rust row production should hold peak RAM near
schema + one object body + writer queue; JVM heap behavior unchanged (448 MB
default) since the writer is shared; wall-clock delta vs JS comes from
row-production/parse speed, not from the shared Jackcess write.

## 6. Hardware requirements (estimate, from measured Phase-1 numbers)

- **RAM:** 4 GB minimum comfortable (8 GB recommended): JVM writer heap
  448 MB default + Rust engine (~112 MB peak scanning 510 MB in Phase-1 bench,
  schema+rows similar) + OS. JS parallel path peaks higher (per-worker Node).
- **Disk:** free ≥ unpacked XML + 2 × final dump + inputs during a job
  (3.3 GB XML → >8 GB free, per existing README guidance); engine job TTL sweep
  bounds retention.
- **CPU:** 4+ threads to benefit from parallel production (Stage 5); single-stream is single-core-bound by design.
- **Runtime (hybrid):** Windows 10/11 x64, Java 17+ JRE (fill only), UnRAR only for `.rar` inputs. No Rust/Node needed by end users.

## 7. Exact files to modify in the next phase

New (additive only):
`local-engine/src/mdb_schema.rs`, `fill_schema.rs`, `fill_sink.rs`,
`row_writer.rs`, `fill.rs`; `local-engine/tests/fill_parity.rs` (or under
`scripts/test-fill-parity.ts`); optionally `tools/mdb-fill/MdbSchemaDump.java`
**only if** the `jetdb` spike fails (existing `MdbFill.java` untouched).

Modified (small, capability-gated): `local-engine/Cargo.toml` (+`jetdb` after
spike), `local-engine/src/server.rs` (fill op wiring + capability flip at
Stage 6 gate only), `local-engine/src/jobs.rs` (fill job variant),
`local-engine/src/main.rs` (CLI parity if wanted), `local-engine/README.md`,
`src/components/Filler.tsx` (enable Local-mode Create only after Stage 6).

Explicitly **not** modified: `src/lib/fill.ts`, `src/lib/fillJobs.ts`,
`src/lib/fillWorker.ts`, `tools/mdb-fill/MdbFill.java`, `src/lib/xmlscan.ts`,
all API routes, `RUST_SCAN_MODE` defaults.

## 8. Decision summary

Proceed hybrid-first: Stage 1 spike (`jetdb` vs genuine template) is the
critical path and is cheap to falsify. Native Rust MDB writing is a separate,
later decision gated on a `datacraft-jet` append-spike that must prove
streaming append + index maintenance + dual-reader read-back at production
scale. Until Stage 6 passes, Rust Fill must not be claimed implemented.
