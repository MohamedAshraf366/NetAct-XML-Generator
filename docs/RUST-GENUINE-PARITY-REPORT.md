# Phase 5 — Genuine NetAct MDB End-to-End Parity: **BLOCKED (inputs unavailable)**

Date: 2026-12-09 · Status: **STOPPED at §2 (Genuine Input Discovery) per instructions.**
No genuine comparison was run, no synthetic substitute was used, no production
code was modified, nothing was committed/pushed/deployed.

## Backup (taken before discovery)

`D:\Programming\Task - Project\NetAct-XML-Generator-main--backup-genuine-parity-20261209-164509`
— 308 source files (excl. `node_modules/.next/.git/.tmp/target`), SHA-256 verified
identical on `fill.ts`, `MdbFill.java`, `RUST-FILL-PARITY-REPORT.md`.

## Disk state at discovery

- C: **1.76 GB free** — do not use for workspaces/builds.
- D: **13.84 GB free** — all future parity workspaces must live on D:.

Estimated need when genuine inputs arrive (3 GB XML in RAR + ~126 MB–1.25 GB
template class): JS reference run peaks at template copy + growing output MDB +
ZIP (parallel path also materializes the 3 GB unpacked XML; forcing
`MDB_FILL_WORKERS=1` avoids that copy and streams instead) ≈ 6–9 GB sequential
peak; Rust-hybrid run needs its own template copy + extracted XML if RAR
(3 GB, removable after) ≈ 5–7 GB. Sequential runs with cleanup between them fit
in 13.8 GB, but freeing a few GB on D: first is strongly recommended.

## Discovery evidence

Searched (2026-12-09): repo root, `samples/fixtures/`, `poc/data/`,
`C:\Users\ELBOSTAN\Downloads` (incl. recursive), `Documents`, `Desktop`,
user-profile root, `D:\` root, `D:\Programming\Task - Project` (top two levels,
incl. `files/` recursive).

The genuine files the repo’s own `scripts/test-big.ts` expects are **absent**:

| Expected path (from `test-big.ts`) | Exists? |
|---|---|
| `C:\Users\ELBOSTAN\Downloads\12-1-2026.rar` (genuine export, 3.0 GB XML inside) | **No** |
| `C:\Users\ELBOSTAN\Downloads\18-10-2026.rar` (genuine dump MDB inside) | **No** |

Found-but-not-genuine (recorded only to close the search; **not used** as substitutes):

| File | Size | SHA-256 | Why not genuine |
|---|---|---|---|
| `samples/fixtures/mdb-fill-test.mdb` | 221,184 | `D37824859834198A7FA5E5C3BB1F85FFE26770914B0B628C0493BD3483FAC740` | Synthetic test fixture (single `Table1`) |
| `samples/fixtures/mdb-reader-test.mdb` | 118,784 | `27788B47E17412427830E80C2CB69366885AA11B12C61422DE73029194BEF135` | Synthetic test fixture |
| `Downloads\attach 1800.rar` | 902,869 | `5444B97B694C10637954EB2DF59E56EFFA78124E3C83DA5B129AB302BA920222` | Contains only `attach 1800.trp` (trace file) |
| `Downloads\UL throughput 41194.xml` | 796 | `3E97EF78520FD2168DA317BF73544314FAC39AA4B4C8EBC1DABE4A5FD50BFF55` | 796-byte unrelated XML snippet |

No `.mdb`/`.accdb` other than the two synthetic fixtures exists anywhere searched.

## Exactly what is missing

1. **A genuine NetAct template MDB** — the empty dump used in `/fill`
   (e.g. `Dump 4G+5G.mdb`, historically ~120 MB, Jet4). A *filled* dump is not a
   substitute for template semantics unless the operator explicitly accepts
   append-into-filled-copy semantics recorded as a deviation.
2. **A genuine RAML XML export matching that template generation** —
   `.xml`, `.xml.gz`, or `.rar` (historically `12-1-2026.rar`, ~3 GB XML inside;
   a smaller genuine export is acceptable and preferable for disk headroom).

Place copies (never move/overwrite originals) under e.g. `D:\genuine-parity-inputs\`
and record size + SHA-256 on arrival; hashes are re-verified after the runs to
prove the sources stayed unchanged.

## Resume procedure (execute verbatim once inputs exist)

Workspace: `D:\genuine-parity-work\` with `js-tmp\`, `rust-tmp\`, `js-out\`,
`rust-out\` subdirs; `NETACT_TMP_DIR` pointed at the D: workspace per run.

1. Hash + `kindOf`-sniff both inputs; verify template opens read-only in both
   jetdb (`mdb-schema-spike`) and Jackcess (`SchemaDump`) — schema equality
   first (Phase 3 method).
2. **JS reference (unmodified production path):** scripted `createFillJob`
   (fillJobs) with `MDB_FILL_WORKERS=1` (deterministic row order; documented
   operator config), template copy in the job dir; record wall time, peak RSS
   (sampled), result stats (objects/rows/errors/skips), ZIP MDB size + SHA-256.
3. **Rust-hybrid:** `fill-rows-spike --template <copy> --xml <export> --format lines`
   piped into the existing `MdbFill` on a *second separate* template copy
   (existing helper unmodified); same recordings.
4. **Compare:** canonical per-table cell dumps from both MDBs via Jackcess
   (sorted rows; typed cell rendering incl. NULL-vs-empty, dates as epoch ms,
   decimals verbatim, TEXT post-truncation), schema diff (extend Phase-3
   `SchemaDump` output), per-table row counts, error/skip counts, dual
   read-back (Jackcess + `mdb-reader`). Classify any mismatch per §7
   (Rust defect / JS behavior / unsupported template feature / nondeterministic
   metadata / known conversion approximation) with table/row/column context.
5. Re-hash originals; delete workspaces only after the report is written.

## Recommendation

**Stop (blocked).** Parity cannot be declared or tested without the genuine
pair above. This is an input-availability block, not a Rust/JS parity failure:
all prior phases (schema spike exactness, row-production parity on synthetic
template incl. 800k-row stress) remain green and unchanged. Provide the two
files (or restore the two `test-big.ts` Downloads paths) and the run above can
execute immediately, subject to freeing disk headroom on D: first.
