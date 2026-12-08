# Final Validation Report — NetAct XML Generator (isolated release candidate)

**Scope:** complete end-to-end validation of the isolated upgraded copy only.
Original checkout untouched. Production default `RUST_SCAN_MODE=off` preserved.
No deployment, no merge, no Shadow/Auto activation (test-only in-process mode
switching inside the isolated test harnesses, as in `scan:parity`/`test:scan`).

| | |
|---|---|
| Isolated project | `D:\Programming\Task - Project\NetAct-XML-Generator-main--security-upgrade` |
| Original (untouched) | `D:\Programming\Task - Project\NetAct-XML-Generator-main` |
| Final patch | `security-upgrade.patch` in the isolated copy root |
| Benchmark raw output | `docs/benchmark-results.txt` |
| Validation date | 2026-12-07 |
| Host | Windows (Win32), Node v24.21.0 / npm 11.21.1 (system) + v22.23.5 / npm 10.9.9 (fnm); Linux via WSL2 Alpine 3.22.8 (musl) |

Labels: **PASS** executed & passed · **FAIL** executed & failed · **NOT RUN**
not executed (reason given) · **BLOCKED** external blocker · **N/A** not applicable.

## 1. Dependency & security state

Commands: `npm ci`, `npm ls`, `npm audit`, `npm audit --omit=dev` (fresh clean installs).

- `next@16.5.1` ✅ (was 16.4.1; 7 Nov-2026 advisories fixed — see SECURITY-UPGRADE-REPORT)
- `react@19.3.1` / `react-dom@19.3.1` compatibility ✅ (peer `^19.0.0`; also newest stable)
- `fast-xml-parser@5.12.1` ✅ · `postcss-selector-parser@6.1.6` ✅ (in-range patches)
- `npm ls` exit 0 — no invalid/missing/extraneous, no peer problems ✅
- Audit final: **7 moderate, 0 high, 0 critical** (416 deps; `--omit=dev` also 7) —
  all 7 are the pre-existing exceljs subtree (analysed in SECURITY-UPGRADE-REPORT:
  write/extract code paths unused by this read-only-xlsx app; no in-range fix exists;
  `uuid` override candidate deliberately not applied). No `--force` used. **PASS**
- `npm run test:mdb` ✅ **7 passed, 0 failed** (Windows N22+N24, Linux musl N22+N24)

## 2. Application functional tests

| Area | Evidence | Status |
|---|---|---|
| XML upload + DB generation + output generation (HTTP E2E) | Standalone server: `POST /api/convert` with `samples/700.csv` + `700.test-db.xml` → HTTP 200, 18,712-byte JSON containing generated RAML `<managedObject>` output | **PASS** |
| XML parsing / validation / scanner parity | `npm run verify` (20 pipeline fixtures: CSV→DB→diff→XML) + `scan:parity` 236/236 | **PASS** |
| Archive extraction (gz/zip/rar member scan) | parity via real `loadDb`→`ingest` incl. spooled members; multi-file last-wins case | **PASS** |
| MDB processing | `test:mdb` 7/7 (kind detection, fixture table/row reads) on Win+Linux, N22+N24 | **PASS** |
| Multi-file / last-wins / duplicates | parity `multi-file last-wins` + synthetic duplicate-distName fixture, all modes equal | **PASS** |
| Empty & malformed inputs | focused checks: empty file + garbage bytes JS≡Rust; edge-truncated fixture in parity; empty POST (no multipart) → handled JSON error (HTTP 500 framework message, server unaffected) | **PASS** (handled; see note) |
| Large files | benchmarks to 487 MB (see §7), all outputs equal | **PASS** |
| Invalid parameters / out-of-wanted results | `test:scan` validation cases (dn/param/cls/duplicate/schema) with atomic fallback | **PASS** |
| Temporary-file cleanup | `test:scan` cleanup cases + bench stress (8 concurrent scans → 0 leftovers; final check 0) | **PASS** |
| Error handling (missing input file field etc.) | HTTP E2E above; `verify` negative paths unchanged | **PASS** |

Note: the malformed-POST case returns HTTP 500 (Next formData content-type error
surfacing through the route catch) rather than 400 — observed, handled as JSON,
server remains up. Not changed (unrelated to this validation scope).

## 3. Rust scanner tests (off / shadow / auto in isolated harnesses only)

`npm run test:scan` **25/25** and `npm run scan:parity` **236/236** on Windows
(Node 22+24) and Linux/Alpine-musl (Node 22+24). Covered: parity in all modes,
atomic validation before merge, invalid-JSON fallback, nonzero-exit fallback,
timeout kill + grace, output-size cap, concurrency cap serialisation, queue
deadline, circuit breaker open/half-open, temp cleanup incl. Windows open-handle
retry, replayable/spooled sources, caller-file preservation, duplicate DN,
parameter/cls validation, empty-wanted drain, **log-leak regression test (new)**.
Production default remains `off` (verified `loadScanConfig({}).mode === "off"`).
**PASS**

### Fix applied during validation (isolated copy only)

Finding: structured `xml_scan` log `detail` could contain a customer distName
(validation messages) and absolute paths (spawn/OS/stderr messages).
Reproduced with a sentinel DN (`PLMN-PLMN/MRBTS-SENTINELLEAK/…` appeared verbatim).
Fix in `src/lib/rustScan.ts`: error details are now stable codes only
(validation code, spawn `code`, OS error `code`/`name`); child stderr is
first-line-only and scrubbed (`sourcePath`, temp dir/root, absolute
Windows/UNC/POSIX paths → `<path>`). Regression test added to
`scripts/test-scan.ts` (“structured logs never contain distNames or filesystem
paths” — suite now 25 tests). Re-verified: sentinel no longer appears; suites green.
Included in the final patch (see §10).

## 4. Windows tests

Node **v22.23.5** (fnm) and **v24.21.0** (system), identical lockfile:
typecheck ✅ · verify ✅ · test:scan **25/25** ✅ · parity **236/236** ✅ ·
test:mdb **7/7** ✅ · build ✅ on both. Paths-with-spaces exercised throughout
(the project path contains spaces). Focused checks: unicode path
(`ünïcödé-文件/données-文件.xml`, path-backed) JS≡Rust ✅ · CRLF file JS≡Rust≡LF ✅ ·
read-only caller file scanned intact (SHA-256 unchanged, file preserved) ✅ ·
process termination via timeout tests ✅ · temp cleanup ✅ · Windows standalone
build+boot+convert E2E ✅. **PASS**

## 5. Linux tests (WSL2 Alpine 3.22.8, musl)

Environment provisioned for this cycle: Alpine minirootfs 3.22.8 imported into
WSL2 (initially on C:, relocated to D: after C: filled — see Limitations),
`apk` Node **v22.23.5**/npm 11.6.4 and official Node **v24.21.0 musl**
tarball/npm 11.19.0. Fresh `npm ci` per Node version.

- Node 24 (musl): ci ✅ typecheck ✅ verify ✅ test:scan **25/25** ✅ parity **236/236** ✅ test:mdb **7/7** ✅ build ✅
- Node 22 (musl): ci ✅ typecheck ✅ verify ✅ test:scan **25/25** ✅ parity **236/236** ✅ test:mdb **7/7** ✅ build ✅
- Linux standalone (Node 24): build ✅, traced binary present `755`, `--version` ✅, boot + HTTP 200 ✅

**PASS** (Alpine/musl Linux; glibc-Ubuntu execution is covered by the same
code paths plus CI job definitions — see §8).

## 6. musl / Alpine tests

Rust built in Alpine: default target gave a *dynamic* musl binary; rebuilt with
`RUSTFLAGS="-C target-feature=+crt-static"` → **`static-pie linked`** (512,112 B,
stripped, x86-64), placed at `bin/rust-scan/linux-x64/rust-scan`, `--version`
exit 0 inside Alpine. Scanner parity (236/236) and fault-injection (25/25) pass
against this static binary on both Node versions. No missing shared libraries
(static-pie; glibc loader not required). **PASS**

## 7. Performance & stress (benchmarks; mode `off` remains production default)

Fair same-machine JS (`parseXmlStream`+sink) vs Rust (`scanXml` auto, path-backed),
warmup discarded where reps > 1. Raw output: `docs/benchmark-results.txt`.
Outputs verified canonically equal on every dataset.

| Dataset | Size | Scanned → matched | JS median | Rust median | Equal |
|---|---|---|---|---|---|
| lte-small | 19.5 MB | 22,000 → 2,000 | 131 ms (n=3) | 172 ms | ✅ |
| nr-medium | 99.5 MB | 110,000 → 10,000 | 461 ms (n=1) | 554 ms | ✅ |
| lte-medium | 194.8 MB | 220,000 → 20,000 | 1,051 ms (n=1) | 897 ms | ✅ |
| lte-large | 487.2 MB | 550,000 → 50,000 | 2,613 ms (n=1) | 2,270 ms | ✅ |

Reading: Rust is slower below ~100 MB (spawn + temp-file + JSON overhead — the
reason production thresholds default to 20 MB Win / 2 MB Linux) and ~13–15%
faster at 195–487 MB. **Benchmarks do not change the deployment mode.**

Stress: 8 concurrent scans (cap 2): 4,089 ms wall, all results equal, 0 temp
leftovers. 20 repeated scans: all equal. Empty/garbage inputs: JS≡Rust.
Interrupted/hung child: covered by timeout tests in `test:scan`.
Peak memory: **NOT MEASURED** — Windows `process.resourceUsage().maxrss` is
unavailable (NaN); both engines are streaming by design and no RSS claim is made.

## 8. Next.js standalone tests

Windows (Node 24) and Linux/Alpine (Node 24 musl): `NETACT_STANDALONE=1 npm run build` ✅,
traced binary present with correct permissions (`755` Linux; `.exe` Windows),
`rust-scan --version` → `rust-scan 0.1.0` exit 0, server boots, `GET /` → **200**,
scanner mode default `off`. Windows additionally exercised `POST /api/convert`
end-to-end (200 + generated RAML). **PASS**

## 9. Docker tests — NOT RUN / BLOCKED

No Docker (or Podman) runtime exists on this host and `gh` is absent, so **no
image was built and Docker is NOT marked passed**. Evidence available:
`Dockerfile` inspection (multi-stage: `rust:1-slim` cargo stage → stripped binary
at `/app/bin/rust-scan/linux-x64/rust-scan`, `RUST_SCAN_BIN` set,
`RUST_SCAN_MODE=off` pinned, `--version` executed at build time; runtime stage
`USER node`, prod deps pruned, no cargo/build tools in final image) and the CI
`docker` job definition. A podman-in-WSL build was not attempted (nested
virtualization + multi-GB multi-stage pulls); the CI docker job remains the
authoritative path and is **NOT RUN**.

## 10. CI validation — NOT RUN / BLOCKED

`.github/workflows/scan-ci.yml` unchanged (byte-identical to original).
Jobs: `scan` ×4 (Windows/Linux × Node 22/24), `musl`, `standalone`, `docker`.
**None have executed** — no `gh`, no remote, publishing requires your
authorization. Exact execution instructions: SECURITY-UPGRADE-REPORT §CI execution.
Status per job: **NOT RUN** (7/7). Workflow URLs: none (no run exists).

## 11. Final security review

| Area | Finding | Status |
|---|---|---|
| Command injection | `spawn(argv, {shell:false})`; binary path from operator env/config only; args are generated file paths | **PASS** — no injection surface found |
| Path traversal | Scanner temp files use fixed names inside private `mkdtemp` dirs; caller upload paths never written/deleted; archive member names not used as disk paths by the scanner | **PASS** |
| Unsafe file handling / temp isolation | Per-scan private dirs, `finally` removal with retries, 1 h orphan sweep; spooled copies removed; caller files preserved (tested incl. read-only) | **PASS** |
| Resource exhaustion / DoS | Timeout+kill grace, deadline queue, concurrency cap, output cap (256 MB default), breaker, size thresholds; audit-remaining exceljs chain is read-path-bounded (see SECURITY report) | **PASS** with documented residual (below) |
| Secrets/paths in logs | **FAIL found & fixed**: log `detail` leaked distNames/paths → sanitized to codes (see §3); regression test added. Residual informational: config warnings echo operator-supplied env values to server logs (not secrets by design) | **PASS after fix** |
| Dependency vulnerabilities | 0 high/critical; 7 moderate exceljs-chain documented with paths/usage/remediations in SECURITY-UPGRADE-REPORT | **PASS** (residual documented) |
| Docker runtime privileges | Inspected only: `USER node`, binary `755`, no build tools in runtime stage | **NOT RUN** (image build blocked, §9) |
| Error messages leaking paths | API responses tested return generic errors; scanner stderr scrubbed in logs. Route catch-all can surface framework messages (observed content-type error) without paths/stack | **PASS** |

## 12. Final regression (clean install)

`npm ci` (fresh) → typecheck ✅ · verify ✅ · test:scan **25/25** ✅ ·
parity **236/236** ✅ · test:mdb **7/7** ✅ · build ✅ · audit **7 moderate /
0 high / 0 critical** ✅ · standalone build+boot+HTTP 200 ✅. Docker/CI:
**NOT RUN** (§9–10). **PASS** for everything executed.

## 13. Fixes made in the isolated copy this cycle

1. `src/lib/rustScan.ts` — log-detail sanitization (codes only; stderr path scrub).
2. `scripts/test-scan.ts` — new regression test (suite 24 → 25 tests).
3. Lockfile-only transitive patches from the security task remain:
   `fast-xml-parser` 5.12.1, `postcss-selector-parser` 6.1.6.
No other application/Rust/config changes. Scratch validation scripts were
deleted after use; raw benchmark output retained in `docs/benchmark-results.txt`.

## 14. Limitations & blockers

- **Docker: BLOCKED/NOT RUN** — no Docker/Podman runtime on this host.
- **GitHub Actions: NOT RUN** — no `gh`, no remote; 7 jobs pending your authorization.
- **glibc Linux**: executed on Alpine/musl Linux only; Ubuntu/glibc node_modules
  behaviour is expected identical (pure-JS deps + static Rust binary) but is
  evidenced only via CI definitions until they run.
- **Peak memory**: not measured (Windows `maxrss` unavailable, §7).
- **Dec 15, 2026 Next.js security release** still pending on 16.5.x — apply when shipped.
- **Host disk note:** C: reached 100% during WSL work (vhdx on C:); distro was
  relocated to D: and removed afterwards (C: free space restored). Unrelated to the app.
- Sample live-DB MDB tests skip when `cached.mdb` absent (by design in `test:mdb`).

## 15. Deliverables & patch

- `docs/FINAL-VALIDATION-REPORT.md` (this file)
- `docs/FINAL-TEST-MATRIX.md`
- `docs/SECURITY-UPGRADE-REPORT.md` (updated with final-validation addendum)
- `docs/benchmark-results.txt` (raw bench+stress output)
- Final patch: `security-upgrade.patch` (isolated root) — contains
  `package.json`, `package-lock.json`, `docs/SECURITY-UPGRADE-REPORT.md`,
  `docs/FINAL-VALIDATION-REPORT.md`, `docs/FINAL-TEST-MATRIX.md`,
  `docs/benchmark-results.txt`, `src/lib/rustScan.ts`, `scripts/test-scan.ts`.
  `git apply --check` re-verified clean; applies byte-identically
  (`core.autocrlf=false`). No other application files.
- CI workflow URLs: **none — no run has occurred.**
- Docker evidence: **none — not run** (inspection only, §9).

**Production configuration remains `RUST_SCAN_MODE=off`. Nothing deployed or merged.**
