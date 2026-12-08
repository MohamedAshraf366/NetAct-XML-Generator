# Final Test Matrix — isolated release candidate

Labels: **PASS** · **FAIL** · **NOT RUN** · **BLOCKED** · **N/A**.
Nothing below is marked PASS without execution evidence in FINAL-VALIDATION-REPORT.md.

## Dependencies & security

| Check | Env | Status | Evidence |
|---|---|---|---|
| `npm ci` (clean) | Win N22/N24, Linux-musl N22/N24 | **PASS** | exit 0 (esbuild install-script warning only) |
| `npm ls` (invalid/peers) | Win N24 | **PASS** | exit 0, no problems reported |
| next@16.5.1 / react@19.3.1 compat | all | **PASS** | peer ranges satisfied; builds pass |
| fast-xml-parser@5.12.1 | all | **PASS** | in-range update; audit cleared |
| postcss-selector-parser@6.1.6 | all | **PASS** | in-range update; audit cleared |
| `npm audit` | Win N24 (final) | **PASS** | 7 moderate / 0 high / 0 critical (exceljs chain) |
| `npm audit --omit=dev` | Win N24 (final) | **PASS** | 7 moderate (all prod exceljs chain) |
| `npm audit fix --force` | — | **N/A** | deliberately never used |
| ExcelJS/uuid override | — | **N/A** | deliberately not applied; analysed in SECURITY report |

## Application functional

| Check | Env | Status |
|---|---|---|
| XML upload → DB load → RAML output (HTTP `POST /api/convert`) | Win standalone N24 | **PASS** (200, generated RAML) |
| `GET /` health | Win + Linux standalone | **PASS** (200) |
| Malformed POST handling | Win standalone | **PASS** (JSON error, server up; framework 500 noted) |
| `npm run verify` (20 pipeline fixtures) | Win N22/N24, Linux N22/N24 | **PASS** |
| `npm run test:mdb` | Win N22/N24, Linux N22/N24 | **PASS** 7/7 (live-DB part skips w/o cached.mdb, by design) |
| Empty/garbage inputs JS≡Rust | Win N24 focused | **PASS** |
| Multi-file last-wins, duplicates | parity harness | **PASS** |
| Invalid params / out-of-wanted fallback | test:scan | **PASS** |

## Rust scanner (test-only mode switching in isolated harnesses)

| Check | Env | Status |
|---|---|---|
| `npm run test:scan` (fault injection, atomicity, timeout, caps, breaker, cleanup) | Win N22/N24, Linux N22/N24 | **PASS** 25/25 |
| `npm run scan:parity` (off≡shadow≡auto) | Win N22/N24, Linux N22/N24 | **PASS** 236/236 |
| Log-leak regression (no distNames/paths in logs) | Win N24 | **PASS** (fix + new test) |
| Unicode path / CRLF / read-only caller file | Win N24 focused | **PASS** |
| Concurrent ×8 (cap 2), repeated ×20 | Win N24 focused | **PASS** |
| Production default `off` | all | **PASS** (verified in config, Docker file, standalone boot) |

## Benchmarks (JS vs Rust, equal outputs asserted)

| Dataset | Status | Result |
|---|---|---|
| lte-small 19.5 MB | **PASS** | JS 131 ms vs Rust 172 ms (median) |
| nr-medium 99.5 MB | **PASS** | JS 461 ms vs Rust 554 ms |
| lte-medium 194.8 MB | **PASS** | JS 1,051 ms vs Rust 897 ms |
| lte-large 487.2 MB | **PASS** | JS 2,613 ms vs Rust 2,270 ms |
| Peak memory RSS | **NOT RUN** | Windows `maxrss` unavailable (NaN); no claim made |
| CPU usage | **NOT RUN** | not instrumented; wall-time only |

## Platforms

| Platform | Status | Notes |
|---|---|---|
| Windows Node 24 suite (typecheck/verify/test:scan/parity/mdb/build) | **PASS** | full green, incl. final clean-`npm ci` rerun |
| Windows Node 22 suite | **PASS** | v22.23.5 via fnm; full green |
| Linux (Alpine 3.22.8/musl) Node 24 suite | **PASS** | typecheck/verify/test:scan/parity/mdb/build green |
| Linux (Alpine) Node 22 suite | **PASS** | fresh `npm ci`; full green |
| Linux glibc (Ubuntu) | **NOT RUN** | no glibc env on host; CI jobs defined (§CI) |
| musl static binary build+exec+parity | **PASS** | static-pie, 512 KB, `--version` 0, parity green in Alpine |
| musl binary in Alpine *container* | **BLOCKED** | no Docker/Podman; executed directly in Alpine WSL instead |
| Windows standalone build+boot+convert | **PASS** | traced `.exe`, HTTP 200s |
| Linux standalone build+boot | **PASS** | traced static binary `755`, HTTP 200 |

## Docker & CI

| Check | Status | Reason / evidence |
|---|---|---|
| Docker image build | **BLOCKED / NOT RUN** | no Docker/Podman runtime on host; Dockerfile inspected only |
| Docker runtime (env, `--version`, HTTP, shutdown, libc, arch) | **NOT RUN** | depends on image build above |
| CI job 1–4: scan (Win/Linux × Node 22/24) | **NOT RUN** | no `gh`, no remote; instructions in SECURITY report |
| CI job 5: musl/static | **NOT RUN** (local equivalent **PASS** in Alpine) | CI itself not executed |
| CI job 6: standalone | **NOT RUN** (local equivalent **PASS** Win+Linux) | CI itself not executed |
| CI job 7: docker | **NOT RUN** | as above |
| No build tools in runtime image | **NOT RUN** | Dockerfile inspection only (multi-stage, pruned deps, `USER node`) |

## Security review

| Area | Status |
|---|---|
| Command injection | **PASS** (shell:false argv spawn) |
| Path traversal / temp isolation | **PASS** |
| Resource exhaustion / DoS bounds | **PASS** (timeout/caps/breaker/queue; residual exceljs chain documented) |
| Secrets in logs | **PASS after fix** (was FAIL: distName in log detail → sanitized + regression test) |
| Dependency vulnerabilities | **PASS** (0 high/critical; 7 moderate documented) |
| Docker runtime privileges | **NOT RUN** (inspection: `USER node`) |
| Error-message path leakage | **PASS** (scrubbed scanner details; API errors generic) |

## Overall

Every locally executable check **PASS**es. **BLOCKED/NOT RUN:** Docker image
build/runtime and all seven GitHub Actions jobs (no Docker/`gh`/remote on this
host) — instructions prepared, awaiting authorization. glibc-Ubuntu execution
and RSS measurement **NOT RUN** for the reasons recorded above.
