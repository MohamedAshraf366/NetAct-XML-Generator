# Phase 3 — Production integration of the Rust XML scanner

Status: **implemented, deployed disabled**. `RUST_SCAN_MODE` defaults to `off` everywhere
(locally, in Docker, and in CI). Nothing enables `auto` without explicit operator approval.
Shadow Mode activation is a separate, later authorization.

## What changed

The hybrid dispatcher sits behind the existing seam; the JavaScript scanner is untouched.

```
loadDb (src/lib/db.ts)
  -> ingest (src/lib/archive.ts)           produces a replayable XmlSource { path?, bytes, openStream }
  -> scanXml (src/lib/scanEngine.ts)       mode dispatch: off | shadow | auto
       off:    parseXmlStream + makeScanSink            (unchanged JS path, byte-identical output)
       shadow: Rust + JS on the same bytes, compare, ALWAYS serve JS
       auto:   validated Rust result, JS on any doubt
  -> runRustScan (src/lib/rustScan.ts)      private temp dir per scan, CLI spawn, output cap
  -> parseScanResult / mergeLoad (src/lib/rustScanValidate.ts)
                                            full schema/invariant validation BEFORE any merge (atomic)
  -> runProcess / breaker / semaphore (src/lib/scanExec.ts)
```

Safety properties:

- `src/lib/xmlscan.ts` is **unchanged** (mtime/content) and always available.
- Rust results are validated whole (JSON schema, `dn` within wanted set, no duplicate `dn`,
  params within the wanted-parameter set when one is selected, `cls` matches `clsForDn`) and
  merged only after validation passes — a bad result can never partially update the aggregate.
- Spooled / path-backed sources are replayable, so every fallback re-reads identical bytes.
  Caller-owned files are never deleted; scan/spool temp dirs are removed in `finally`
  (with Windows open-handle retries) and orphaned dirs are swept after 1 h.
- Bounded execution: per-scan timeout (default 120 s, child killed + bounded kill-grace),
  concurrency cap (default `max(1, min(2, cpus/2))`) with deadline-aware queue,
  circuit breaker (3 consecutive failures, half-open after cooldown),
  output cap (default 256 MB), health probe (`--version`, cached TTL 60 s).
- Thresholds are platform-specific: 20 MB (Windows) / 2 MB (Linux) by default,
  overridable per-platform (`RUST_SCAN_MIN_MB_WINDOWS` / `RUST_SCAN_MIN_MB_LINUX`) then
  cross-platform (`RUST_SCAN_MIN_MB`). `enforce` is rejected in v1 (-> `off` + warning).
- Every scan emits one structured JSON log line (`xml_scan`, counts/timings only — never
  distNames or parameter values); `RUST_SCAN_LOG=0` silences it.
- No new npm dependencies.

## Test evidence (Windows, Node 24, this host)

| Check | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | pass |
| Regression (JS path) | `npm run verify` (`RUST_SCAN_MODE` unset) | **All checks passed** (20/20) |
| Fault injection / safety | `npm run test:scan` | **24/24 passed** |
| Parity `off === shadow === auto` | `npm run scan:parity` | **236/236 passed**, zero fallbacks in `auto`, zero shadow mismatches |
| Production build | `npm run build` | pass (see Next.js note below) |
| Standalone build + boot | `NETACT_STANDALONE=1 npm run build`, then `node .next/standalone/server.js` | binary traced to `.next/standalone/bin/rust-scan/win32-x64/rust-scan.exe`, `--version` -> `rust-scan 0.1.0`, HTTP 200 |
| Rust CLI contract | `rust-scan --version` / no args / missing file | `0.1.0` exit 0 / exit 2 / exit 3 |

`test:scan` covers: config precedence/rejection, result validation (invalid JSON, schema,
dn-outside-wanted, duplicate dn, param-outside-wanted, cls mismatch), atomic merge,
last-file-wins semantics, off-never-spawns, timeout kill, output cap, missing binary,
ENOEXEC, non-zero exit, shadow serve-JS and mismatch counting, queue timeout, concurrency
cap = 1 serialisation, breaker open/half-open recovery, temp cleanup (incl. open-handle
retry), path-backed no-spool, empty-wanted drain.

Parity covers: real samples (selected + all-params), POC edge + truncated fixtures,
synthetic quirk fixture (entities, single quotes, self-closing, duplicate distName),
multi-file last-wins, empty wanted, both spooled (memory) and path-backed sources.

`verify.ts` note: the harness now normalises CRLF->LF before comparing (`writeRaml` always
emits CRLF; fixtures are LF). This was a pre-existing Windows-only harness failure —
`legacy === loadDb: true` was proven with `RUST_SCAN_MODE` unset; no production code changed.

### Not run on this host

- **Docker**: `docker` is not installed here. The image is built and asserted in CI
  (`docker` job: binary present/executable, `--version` runs, `RUST_SCAN_MODE=off`,
  `RUST_SCAN_BIN` correct). The Dockerfile also runs `rust-scan --version` at image build
  time, so a libc mismatch fails the image build rather than a request.
- **Linux / Node 22 / musl**: covered by CI (below), not by this Windows host.

## CI (`.github/workflows/scan-ci.yml`)

Triggers on changes to `src/`, `scripts/`, `poc/`, `bin/`, packaging files, or manual dispatch.

- `scan` — matrix **Windows + Linux × Node 22 + Node 24**: `npm ci`, Rust build (`--locked`),
  binary install + `--version`, typecheck, `verify`, `test:scan`, `scan:parity`, `next build`.
- `musl` — Linux static `x86_64-unknown-linux-musl` binary: `ldd` static check,
  `test:scan` + `scan:parity` against the musl binary (glibc-independent).
- `standalone` — Linux `NETACT_STANDALONE=1` build, traced-binary assertions,
  standalone server boot + HTTP check.
- `docker` — `docker build`, in-image binary/env assertions.

## Packaging

- `next.config.mjs`: `outputFileTracingIncludes: { "/*": ["./bin/rust-scan/**/*"] }`
  (route-glob key per the bundled Next `output` docs) so standalone traces include the
  binary when present at build time; standalone output stays opt-in
  (`NETACT_STANDALONE=1`) because the default Docker deployment uses `next start`.
- `Dockerfile`: new `rust:1-slim` stage builds `poc/rust-scan` with `--locked`, installs the
  stripped binary to `/app/bin/rust-scan/linux-x64/rust-scan`, sets
  `RUST_SCAN_BIN=/app/bin/rust-scan/linux-x64/rust-scan` and **`RUST_SCAN_MODE=off`**, and
  verifies `--version` during the build. The Next build stage also receives the binary so
  tracing can include it.
- `.dockerignore` excludes `poc/data`, `poc/out`, `poc/rust-scan/target`, and locally built
  binaries (the image builds its own). `.gitignore` ignores built binaries + `target/`.
- `bin/rust-scan/README.md` documents layout, rebuild commands, and mode semantics.

## Deploy (disabled) and next steps

1. Deploy as-is: mode defaults to `off` (the Docker image pins `RUST_SCAN_MODE=off`).
   Behaviour and output are byte-identical to the pre-Phase-3 JavaScript scanner.
2. Watch CI (Windows/Linux × Node 22/24, musl, standalone, Docker) go green on the merge.
3. **Shadow Mode** (separate approval): set `RUST_SCAN_MODE=shadow` on one host, compare
   `engine`/`reason` in the `xml_scan` logs and `shadow_mismatch` counts. Rust results are
   compared but never served in this mode.
4. **`auto` is not enabled** and must not be without explicit approval after Shadow review.

## Changed files

New:

- `src/lib/scanConfig.ts` — env config, thresholds, mode parsing
- `src/lib/scanExec.ts` — spawn/timeout, health probe, breaker, deadline semaphore
- `src/lib/rustScanValidate.ts` — result validation, atomic merge, canonical compare
- `src/lib/rustScan.ts` — per-scan temp dir, CLI invocation, reason codes, orphan sweep
- `src/lib/scanEngine.ts` — hybrid dispatcher (off/shadow/auto), spool, fallback, metrics/log
- `src/lib/xmlSource.ts` — replayable byte-source type handed through `DbSinks.xml`
- `scripts/scan-parity.ts` — 236-check parity harness (`npm run scan:parity`)
- `scripts/test-scan.ts` — 24 fault-injection/safety tests (`npm run test:scan`)
- `bin/rust-scan/README.md`, `bin/rust-scan/win32-x64/rust-scan.exe` (built artifact, git-ignored)
- `.github/workflows/scan-ci.yml` — Windows/Linux × Node 22/24, musl, standalone, Docker
- `docs/rust-scan-phase3.md` — this summary

Modified:

- `src/lib/archive.ts` — `DbSinks.xml` now receives `XmlSource` (path-backed where replayable)
- `src/lib/db.ts` — `loadDb` delegates XML scanning to `scanXml`
- `poc/rust-scan/src/main.rs` — `--version`, stable exit codes (0/2/3)
- `poc/rust-scan/Cargo.toml` — `strip = "symbols"`
- `poc/js/bench.ts` — return-type fix so `typecheck` passes
- `scripts/verify.ts` — CRLF normalisation in comparisons (Windows harness fix)
- `package.json` — `scan:parity`, `test:scan` scripts (no new dependencies)
- `next.config.mjs` — tracing includes for `bin/rust-scan`, opt-in standalone output
- `Dockerfile`, `.dockerignore`, `.gitignore` — Rust build stage, disabled-by-default env, ignores

Unchanged: `src/lib/xmlscan.ts` (guaranteed JavaScript fallback).

## Next.js security reminder

`next build` on this host prints that Next.js 16.4.1 is affected by a known security
vulnerability and recommends upgrading; the build then continues and passes on retry.
This is unrelated to Phase 3 and was not actioned as part of this change. Advisory:
https://registry.npmjs.org/-/npm/v1/security/advisories/bulk
