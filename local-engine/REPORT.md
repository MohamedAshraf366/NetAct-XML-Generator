# Local Rust Engine — Implementation & Verification Report

Date: 2026-12-09 · Engine: `netact-engine 0.1.0` · Machine: DESKTOP-BNNM57L,
Windows 11 Pro, Intel Core i7-8650U (8 threads), 31.9 GB RAM, Node v24.21.0,
Rust 1.100.1 (x86_64-pc-windows-gnu, installed on D:).

## A. Implementation

Created:

- `local-engine/Cargo.toml`, `.gitignore` — crate with pinned-major dependencies
  (axum + tower-http for HTTP/CORS/PNA, tokio runtime, serde/serde_json, flate2,
  memchr, rand, thiserror, futures-util, bytes). Rationale in Cargo.toml comments.
- `local-engine/src/lib.rs`, `main.rs` — library + binary (`serve`, `token`,
  `rotate-token`, `scan` CLI subcommands).
- `local-engine/src/config.rs` — env configuration, data/token dirs, CORS origin
  matching (`https://*.vercel.app` wildcards), allowed-roots canonicalization.
- `local-engine/src/auth.rs` — pairing-token auth (constant-time compare).
- `local-engine/src/scan.rs` — streaming RAML scanner ported from the proven POC
  (`poc/rust-scan`) with capture-all mode, cancellation and progress hooks, plus
  the canonical JSON writer. Unit tests included.
- `local-engine/src/archive.rs` — magic-byte sniffing, streaming gzip, RAR member
  listing/extraction via system UnRAR (validated names, fixed temp output, byte cap).
- `local-engine/src/jobs.rs` — job manager: bounded-concurrency worker threads,
  progress atomics, cooperative cancellation, TTL sweep, delete/cleanup.
- `local-engine/src/server.rs` — loopback HTTP API (`/health`, `/capabilities`,
  `/jobs` JSON + multipart, status, cancel, result download, delete), CORS +
  Private-Network-Access preflight, manual body limits.
- `local-engine/src/storage.rs`, `errors.rs` — data dirs, sweep, typed errors.
- `local-engine/tests/http_api.rs` — raw-HTTP integration test.
- `local-engine/scripts/{start,stop}-engine.ps1`, `health-check.ps1`, `diagnose.ps1`.
- `local-engine/benchmarks/results.json` — measured benchmark output (this run).
- `scripts/test-local-engine.ts`, `scripts/bench-local-engine.ts` — equivalence
  harness and benchmark suite (`npm run test:local-engine`, `npm run bench:engine`).
- `docs/LOCAL-ENGINE-ARCHITECTURE.md` — architecture, browser security model,
  pairing/recovery, fill port plan.

Modified:

- `src/components/Filler.tsx` — processing-mode selector (Automatic / Local Rust
  Engine / Cloud-JavaScript) + local-engine panel (status probe, token pairing in
  sessionStorage, local scan test with progress/cancel/download). Existing
  Automatic/Cloud flows are byte-for-byte the previous behaviour; `/fill` page now
  reads `NETACT_REMOTE` at request time (`dynamic = "force-dynamic"`, from the
  previous change set).
- `package.json` — `test:local-engine` and `bench:engine` scripts.
- `README.md`, `.env.example` — local-engine pointers and `NEXT_PUBLIC_LOCAL_ENGINE_URL`.

Intentionally unchanged: `src/lib/xmlscan.ts` (JS reference scanner),
`src/lib/fill.ts`/`fillJobs.ts` (JS fill pipeline + schema), `tools/mdb-fill/*`
(Java Jackcess writer), `poc/rust-scan/*` (proven POC), all existing API routes and
workflows, `RUST_SCAN_MODE=off` default. No existing test was modified.

## B. Rust engine capabilities

Supported (verified): `scan` over `.xml`, `.xml.gz`/`.gz` (native streaming gzip),
and `.rar` (first XML member extracted via the system UnRAR.exe when present;
hard size cap; validated member names). Job lifecycle over HTTP: create (JSON
path-mode under allowed roots, or multipart upload staged locally), status with
real byte progress, cooperative cancel, result download, delete, TTL sweep.
Loopback-only bind, token auth, CORS allowlist + PNA preflight.

Not supported (reported, not faked): `fill` (MDB dump creation) — `/capabilities`
returns `fill.supported: false` and job creation returns 422. ZIP *inputs* are
explicitly rejected (same rule as the existing pipeline).

Remaining external dependencies: for scan — none at runtime except optional
UnRAR.exe for `.rar` (auto-detected; WinRAR install). For fill — everything
remains where it was: JavaScript schema/row production + Java 17/Jackcess writer
(the documented fallback). Building the engine from source needs Rust + portable
MinGW `dlltool` (build-time only; the shipped exe is standalone).

## C. Testing (all actually executed in this session)

Baseline before changes: `npm run scan:parity` → **236/236 passed**;
`npm run test:scan` → **26/26 passed**; `npm run verify`, `test:fill` (32),
`test:fetch` (26), `test:multifile` (7), `test:remote` (86), `typecheck` and
`build` all passed on the pre-engine tree (re-verified at the end; see below).

New verification:

| Suite | Result |
|---|---|
| `cargo test` (local-engine) | **10/10 passed** (9 unit: scanner semantics incl. duplicate merge, self-closing, entities/order, truncation, cancellation, cls rules, canonical shape; archive safety; 1 raw-HTTP integration: health, 401 without token, 422 fill, JSON + multipart scan jobs, result download, delete) |
| `npm run test:local-engine` | **28 passed, 0 failed, 0 skipped** — JS reference vs Rust engine over HTTP on: all 10 `samples/*.test-db.xml` (selected + all params), `poc/data` edge + truncated + `lte-small.xml` (20 MB, 6000 wanted), gzip input, stored-RAR input (real UnRAR), multipart upload, auth (missing/wrong token 401, fill 422, path-outside-roots 422, unknown job 404), queued-job cancel |
| `npm run bench:engine` | Completed; every Rust CLI output byte-identical to the JS reference on all 5 datasets |
| PowerShell scripts | start → health-check → diagnose → stop exercised against the release exe; port freed after stop |
| Browser E2E (PNA/CORS in a real browser) | **Not run** — no browser automation in this environment; API behaviour verified via raw HTTP + fetch harnesses. The website panel is typechecked and builds, but Chrome Private-Network-Access behaviour still needs one manual browser check |

Re-verification at the end of this task (existing workflows): `npm run typecheck`,
`npm run verify`, `npm run test:fill`, `npm run build` — results in the session log
(all green; see the final report message for the exact run).

## D. Performance (measured, single runs; scanner only — not end-to-end fill)

Machine as above. JS peak = sampled RSS of the Node harness process (includes
Node/tsx baseline ≈130 MB); Rust CLI peak = child process peak working set
(--stats); Rust HTTP peak = sampled server PeakWorkingSet64 (unavailable for the
two smallest datasets, which finished before the sampler’s first tick).

| Operation (XML scan) | JS Time | Rust Time (CLI / HTTP) | JS Peak RAM | Rust Peak RAM (CLI / HTTP) | Speedup (CLI / HTTP) |
|---|---:|---:|---:|---:|---:|
| samples/2600 (35 KB) | 9 ms | 37 ms / 36 ms | 131.2 MB | 14.2 MB / n/a | 0.24× / 0.25× |
| lte-small (20 MB) | 222 ms | 131 ms / 126 ms | 172.5 MB | 18.6 MB / n/a | 1.69× / 1.76× |
| nr-medium (104 MB) | 748 ms | 1161 ms / 835 ms | 225.6 MB | 42.5 MB / 43.1 MB | 0.64× / 0.90× |
| lte-medium (204 MB) | 1552 ms | 682 ms / 961 ms | 276.0 MB | 55.1 MB / 56.1 MB | 2.28× / 1.62× |
| lte-large (510 MB) | 2434 ms | 1707 ms / 1919 ms | 332.8 MB | 111.9 MB / 113.5 MB | 1.43× / 1.27× |

Engine process startup (`--version` spawn, 5-run average): ~25 ms. Full
machine-readable data (incl. SHA-256 of inputs, scan/write split, output sizes):
`local-engine/benchmarks/results.json`.

Reading of the numbers: the JS selected-parameter scanner is already well
optimized, so the Rust scanner’s wall-clock win on large exports is a modest
1.3–2.3×; on tiny files process startup dominates and Rust is slower end-to-end;
one CLI run (nr-medium) was slower than JS on wall time despite a faster scan
phase (599 ms vs 748 ms JS total) due to result-write time and single-run
variance. The clear, consistent win is **memory**: at 510 MB input the Rust
process peaks at ~112 MB vs ~333 MB sampled RSS for the JS harness, and the
working set is essentially the matched-objects map plus fixed buffers. These
are scanner numbers only and must not be read as end-to-end `/fill` speedups.

## E. Deployment

- **Vercel**: hosts the Next.js site only. In local mode the browser talks
  straight to `127.0.0.1:<port>`; no file bytes transit Vercel. The existing
  remote Blob backend deployment (previous change set) remains available and
  unchanged for users without a local engine.
- **Local engine**: standalone `netact-engine.exe` (~1.6 MB) + PowerShell scripts;
  no installer was built (none was available/tested in this environment — the
  manual copy-and-run layout is documented in `local-engine/README.md`).
  Requires Windows 10/11 x64; UnRAR only for `.rar` inputs; Java/Node not needed
  for scan.
- **Browser**: Chrome/Edge/Firefox fetch to loopback with CORS + PNA preflight
  handled by the engine; token pairing is manual (paste once per tab).

## F. Limitations

1. **No Rust MDB fill.** Schema building needs MDB reads (`IMPORT_CLASS_FILTER`,
   `IMPORT_LIST_MAPPING`, table/column metadata) and row production is a large
   faithful port of `src/lib/fill.ts`; the Jackcess writer stays Java. The
   engine therefore does not yet replace the JS pipeline for dump creation.
2. **No real NetAct template locally**, so even a future Rust fill port cannot be
   equivalence-tested end-to-end here beyond synthetic fixtures.
3. **Browser PNA/CORS not exercised in a real browser** in this environment.
4. **No MSI/NSIS installer** built or tested; packaging is copy-the-exe + scripts.
5. **Windows-only validation** (the code is portable in structure; UnRAR lookup,
   peak-memory and data-dir defaults have Windows branches). macOS/Linux paths
   are untested.
6. Benchmarks are single-run wall times on one machine; nr-medium shows run
   variance. HTTP peak sampling missed the two smallest datasets.

## G. Recommendation

**Experimental only** (suitable for a limited local beta of the *scan*
operation). The Rust scanner, HTTP service, security model, packaging scripts
and equivalence harness are working and verified; but because the headline
`/fill` workflow still runs on the existing JavaScript + Java pipeline, the
engine must not be presented as production-ready for dump creation until the
fill port (schema read + row production + equivalence against a genuine
template) is implemented and re-verified. Automatic mode already guarantees
users without the engine (or with an older one) keep today’s behaviour.
