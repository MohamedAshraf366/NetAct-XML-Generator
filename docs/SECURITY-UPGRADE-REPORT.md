# Next.js Security Upgrade Report — Isolated Working Copy

**Status: upgrade prepared and verified locally in an isolated copy. NOT applied to the
original checkout. NOT merged, deployed, or published. `RUST_SCAN_MODE=off` throughout.**

| | |
|---|---|
| Original project (untouched) | `D:\Programming\Task - Project\NetAct-XML-Generator-main` |
| Isolated working copy | `D:\Programming\Task - Project\NetAct-XML-Generator-main--security-upgrade` |
| Patch file | `D:\Programming\Task - Project\NetAct-XML-Generator-main--security-upgrade\security-upgrade.patch` |
| Investigation date | 2026-12-07 |

## Executive summary

Next.js was upgraded **16.4.1 → 16.5.1** in the isolated copy only, via a one-line
`package.json` change (`"next": "^16.4.1"` → `"^16.5.1"`) plus the corresponding
`package-lock.json` update. React / React DOM stay at **19.3.1** (already the newest stable).
The 7 November-2026 Next.js advisories affecting 16.4.1 no longer appear in `npm audit`.
Two further in-range transitive patches were applied lockfile-only (`fast-xml-parser`
5.11.2→5.12.1, `postcss-selector-parser` 6.1.4→6.1.6), leaving **7 moderate** findings —
all in the exceljs chain, analysed in §Dependency vulnerability analysis. Final local
suite re-run: typecheck ✅, verify ✅, test:scan **24/24** ✅, parity **236/236** ✅,
build ✅, standalone build+boot ✅ (HTTP 200), extra `test:mdb` 7/7 ✅.
The full Phase 3 test suite passes unchanged on the upgraded copy: typecheck, verify,
**24/24** fault-injection tests, **236/236** parity checks, production build, and a
standalone build/boot check. Docker and GitHub Actions could **not** be executed on this
host (neither `docker` nor `gh` is installed, and the copy has no remote) — those jobs are
inspected and listed below as still-to-run. A further Next.js security release is scheduled
for **2026-12-15** on the 16.5.x line; applying it is a follow-up after it ships.

## Original vs upgraded versions

| Component | Original | Upgraded (isolated) |
|---|---|---|
| Node.js (host) | v24.21.0 | v24.21.0 (unchanged) |
| npm | 11.21.1 | 11.21.1 (unchanged) |
| next | 16.4.1 | **16.5.1** |
| react | 19.3.1 | 19.3.1 (unchanged — newest stable) |
| react-dom | 19.3.1 | 19.3.1 (unchanged) |
| @types/react / react-dom | ^19.3.0 | unchanged |
| Lockfile | lockfileVersion 3, 406 packages | lockfileVersion 3, **417 packages** |
| `npm audit` | 10 moderate, 0 high, 0 critical (405 deps) | **7 moderate, 0 high, 0 critical (416 deps)** — all 7 in the exceljs chain (see analysis) |
| Git | not a repository (confirmed: no `.git`, `git status` → “not a git repository”) | not a repository (Git was **not** initialized anywhere) |

Isolation: the copy was made with `robocopy /E /XD node_modules .next target` from the
original. All **239 copied files were verified SHA-256-identical** to a pre-copy manifest of
the original (excluding `node_modules`, `.next`, `poc/rust-scan/target`). The original was
re-hashed after all work (see Verification) — untouched.

## Official security advisory references

Sources checked 2026-12-07:

- Next.js blog index — https://nextjs.org/blog
- November 2026 Security Release (2026-11-03) — https://nextjs.org/blog/november-2026-security-release
- Upcoming December Security Release (2026-12-01) — https://nextjs.org/blog/upcoming-nextjs-security-release-december-2026
- Next.js 16.5 release (2026-12-02) — https://nextjs.org/blog/next-16-5
- Support policy — https://nextjs.org/support-policy (16.x = **Active LTS**, 15.x = Maintenance LTS)
- npm registry: `npm view next version` → `16.5.1`; `dist-tags.latest` → `16.5.1`
  (canary `16.6.0-canary.7` and rc/preview tags exist but were **not** used);
  `npm view react version` → `19.3.1` (= installed).

### Advisories affecting next@16.4.1 (from `npm audit` GHSA data, fixed in 16.4.5, 2026-11-03)

| Advisory | CVE | Severity (blog / audit) | Fixed in |
|---|---|---|---|
| GHSA-mfr8-8qww-v76h — cross-tenant cache disclosure (`unstable_cache` + `use cache`) | CVE-2026-119790 | High / moderate | 16.4.5 |
| GHSA-vc7v-qv4w-wrv8 — cross-root-parameter disclosure, nested `use cache` | CVE-2026-119351 | Medium | 16.4.5 |
| GHSA-rhh4-g77r-r9qj — cross-user cache disclosure via binary `use cache` args | CVE-2026-119349 | Medium | 16.4.5 |
| GHSA-vvgp-ww4w-46vf — shared fallback-shell cache poisoning | CVE-2026-119350 | Medium | 16.4.5 |
| GHSA-pc58-hwjq-p385 — cross-client response injection/disclosure (stale compressed framing) | CVE-2026-119348 | Medium | 16.4.5 |
| GHSA-f3mh-rxg3-f5g2 — HttpOnly cookie exposure via internal header (Edge routes) | CVE-2026-119346 | Medium | 16.4.5 |
| GHSA-7qx7-33qx-rqx2 — SVG rejection bypass in Image Optimization | CVE-2026-119347 | Medium | 16.4.5 |

Applicability note: several of these require Cache Components / `use cache`, Edge cookie
routes, `next/image` SVG handling, or response-forwarding proxies. They are reported here
because the installed framework version is in the affected range; exploitability of this
specific app was not separately assessed and is not claimed either way.

### Verification that 16.5.1 fixes every November advisory affecting 16.4.1

Official advisory records (GitHub Advisory Database, `vercel/next.js`):

- https://github.com/vercel/next.js/security/advisories/GHSA-mfr8-8qww-v76h — affected `>=16.3.0, <=16.4.4`, patched **16.4.5** (page inspected directly)
- https://github.com/vercel/next.js/security/advisories/GHSA-vc7v-qv4w-wrv8 — affected `>=16.2.0, <=16.4.4`, patched **16.4.5** (page inspected directly)
- https://github.com/vercel/next.js/security/advisories/GHSA-rhh4-g77r-r9qj — affected `>=16.0.0, <=16.4.4` (CVE-2026-119349)
- https://github.com/vercel/next.js/security/advisories/GHSA-vvgp-ww4w-46vf — affected `>=16.4.0, <=16.4.4` (CVE-2026-119350)
- https://github.com/vercel/next.js/security/advisories/GHSA-pc58-hwjq-p385 — affected `>=16.0.0, <=16.4.4` (CVE-2026-119348)
- https://github.com/vercel/next.js/security/advisories/GHSA-f3mh-rxg3-f5g2 — affected `>=16.0.0, <=16.4.4` (CVE-2026-119346)
- https://github.com/vercel/next.js/security/advisories/GHSA-7qx7-33qx-rqx2 — affected `>=16.0.0, <=16.4.4` (CVE-2026-119347)

Patched-version evidence chain:

1. The official November 3, 2026 release post states the fixes shipped in **16.4.5**
   (Active LTS) — https://nextjs.org/blog/november-2026-security-release — and every
   affected range above ends at `<=16.4.4`.
2. **16.5.1 is a later release on the same Active LTS line** (16.5.0 published 2026-12-02,
   16.5.1 on 2026-12-07; npm `latest` dist-tag = 16.5.1), so it contains the 16.4.5 fixes
   and is outside every affected range.
3. Empirical confirmation on this tree: `npm audit` **before** the upgrade listed
   `next@16.4.1` (range `16.0.0–16.4.4`) vulnerable to exactly these 7 GHSA IDs;
   **after** the upgrade (`next@16.5.1`) `next` no longer appears in audit output at all.
   OSV-based listings likewise report no known advisories for 16.5.1.

Conclusion: **all 7 November advisories affecting 16.4.1 are fixed in 16.5.1.** (The
forthcoming 2026-12-15 release is separate and not yet included — see below.)

### December 2026 release — not yet shipped

Announced 2026-12-01 for **2026-12-15**: eight high, one medium, one low severity issues in
Next.js plus one medium in Vercel’s Next.js integration. **As of this investigation
(2026-12-07) it has not shipped** (no release post; `latest` remains 16.5.1, published
2026-12-07). Vercel states the patch will be on the **16.5.x line** — a reason to be on
16.5.x rather than staying on 16.4.x. **Action required after 2026-12-15:** apply the
16.5.x security patch promptly.

### Target selection

**Selected: `next@16.5.1`** — newest stable (`latest` dist-tag), Active LTS (16.x),
`engines.node >=20.9.0` (satisfied by Node 22/24), peer `react ^19.0.0` (satisfied by
19.3.1, the newest stable React; canary/experimental React channels ignored).
The minimal alternative, 16.4.6 (last 16.4.x, published 2026-11-09, also clears the
November advisories), was rejected because the December patches land only on 16.5.x.
No `next upgrade --agent=security` and no `npm audit fix --force` were run.

Cross-check: OSV-based listings report no known advisories for 16.5.1 (or 16.4.6).
One third-party listing (Sonatype) showed “1 Critical” for 16.5.1 while `npm audit`
(GHSA) reports none for `next@16.5.1` in this tree; the discrepancy is unresolved and is
another reason to re-audit after the Dec 15 release rather than declaring “secure” by
version number alone.

## Dependency changes (isolated copy only)

- `package.json`: exactly one line — `"next": "^16.4.1"` → `"^16.5.1"`. No new direct
  dependencies; React/React DOM and all other direct deps unchanged.
- `package-lock.json`: 406 → 417 packages; **45 version-changed, 12 added, 1 removed**:
  - Changed: `next`, `@next/env`, `@next/swc-*` (9 platform pkgs) 16.4.1 → 16.5.1;
    `sharp` 0.35.5 → 0.35.6 and `@img/sharp*` / `sharp-libvips*` 1.3.4 → 1.3.5 (25 pkgs);
    `@swc/helpers` 0.5.23 → 0.5.24; `semver` 7.8.5 → 7.8.6; `tslib` 2.8.1 → 2.9.1;
    `fast-xml-parser` 5.11.2 → 5.12.1 + `xml-naming` 0.3.0 → 0.3.1 (in-range, see analysis);
    `postcss-selector-parser` 6.1.4 → 6.1.6 (in-range, dev-only).
  - Added: `@next/safe-image-optimization@0.0.5` + 11 platform variants (Next 16.5 dep).
  - Removed: `cssesc@3.0.0` (dropped by postcss-selector-parser 6.1.6).

## Exact commands executed (isolated copy, unless noted)

```powershell
# Baseline (original, read-only): versions, git status, SHA-256 manifest (239 files)
robocopy <orig> <isolated> /E /XD node_modules .next target   # copy; then hash-verify 239/239
npm view next version ; npm view next dist-tags --json ; npm view next time --json
npm view react version ; npm view next@16.5.1 engines peerDependencies
npm ci
npm ls next react react-dom
npm audit --json                                # BEFORE: 10 moderate incl. next x7 advisories
npm install next@16.5.1                          # Next upgrade (package.json + lockfile)
npm audit --json ; npm audit --omit=dev          # AFTER Next: 9 moderate, next advisory gone
npm explain next exceljs archiver archiver-utils zip-stream glob rimraf uuid fast-xml-parser postcss-selector-parser
npm update fast-xml-parser postcss-selector-parser   # in-range lockfile-only security patches
npm audit --json                                 # FINAL: 7 moderate (exceljs chain only)
npm run test:mdb                                 # extra: 7 passed (mdb-reader/fast-xml-parser path)
$env:RUST_SCAN_LOG=0; Remove-Item Env:RUST_SCAN_MODE, Env:NETACT_STANDALONE
npm run typecheck                                # pass
npm run verify                                   # pass (all checks)
npm run test:scan                                # 24/24 passed
npm run scan:parity                              # 236/236 passed
npm run build                                    # pass (Next.js 16.5.1, Turbopack)
$env:NETACT_STANDALONE=1; npm run build          # standalone build pass
.next\standalone\bin\rust-scan\win32-x64\rust-scan.exe --version   # rust-scan 0.1.0, exit 0
node .next\standalone\server.js (PORT=3101) + HTTP GET /           # 200
```

Original-checkout commands were read-only (hashing, `Get-Content`, `git status` probe,
`npm view`); no builds or installs were run there.

## Test results (isolated upgraded copy, Node v24.21.0)

| Check | Result |
|---|---|
| `npm run typecheck` | ✅ pass |
| `npm run verify` (JS path, mode unset→off) | ✅ All checks passed |
| `npm run test:scan` | ✅ **24/24** |
| `npm run scan:parity` | ✅ **236/236**, 0 FAIL — shadow no mismatches, auto zero fallbacks |
| `npm run build` | ✅ pass (16.5.1; no security reminder printed) |
| Standalone build | ✅ pass; `server.js` present; rust binary traced; `--version` → `rust-scan 0.1.0` |
| Standalone boot | ✅ HTTP 200 on `/`; mode default verified `off` |
| Rust disabled by default | ✅ `loadScanConfig({}).mode === "off"`; Docker pins `RUST_SCAN_MODE=off` |
| `npm run test:mdb` (extra, fast-xml-parser path) | ✅ 7 passed, 0 failed |
| Full suite re-run after transitive lockfile updates | ✅ typecheck/verify/test:scan 24/24/parity 236/236/build/standalone all pass again |

### Final check status (this review)

| Check | Status |
|---|---|
| Advisory verification (16.5.1 ⊇ 16.4.5 fixes) | **PASS** (official GHSA ranges + audit before/after) |
| `npm run typecheck` | **PASS** |
| `npm run verify` | **PASS** |
| `npm run test:scan` | **PASS** (24/24) |
| `npm run scan:parity` | **PASS** (236/236) |
| `npm run build` | **PASS** |
| Standalone build + `--version` + boot/HTTP 200 | **PASS** |
| Patch `git apply --check` | **PASS** (see §Patch verification) |
| Docker build/test | **NOT RUN** — Docker unavailable on this host |
| GitHub Actions (7 jobs) | **NOT RUN** — no `gh`, no remote; instructions in §CI execution |
| Original checkout untouched | **PASS** (SHA-256 manifest re-verified, 0 deviations) |

Scanner invariants re-verified by the suites above: JS output unchanged (verify + parity
`off` leg), shadow never serves Rust, invalid Rust output falls back atomically, timeout/
kill behavior, concurrency cap + queue deadlines, temp-dir cleanup incl. Windows
open-handle retry, caller-owned files preserved, multi-file last-wins identical.
`src/lib/xmlscan.ts` SHA-256 is `BC98AEFB…D0FE59` in **both** trees (unchanged).

Note: npm warns that `esbuild@0.28.2`’s postinstall script is not covered by allowScripts
in this npm version; all tsx-based suites nevertheless passed. No allowlist change was made.

## Docker results — NOT RUN locally

`docker` is not installed on this host (`Get-Command docker` → not found), so **no Docker
build or container test was executed and none is claimed**. Inspected instead:

- `Dockerfile`: `rust:1-slim` stage builds `poc/rust-scan` (`cargo build --release --locked`),
  binary installed to `/app/bin/rust-scan/linux-x64/rust-scan`, `RUST_SCAN_BIN` set,
  `RUST_SCAN_MODE=off` pinned, `rust-scan --version` executed at image build time.
- CI `docker` job (below) builds the image and asserts binary + env in-container.

## CI results — NOT RUN (inspected only)

`gh` is not installed and the isolated copy is not a Git repository / has no GitHub remote;
publishing was out of scope and prohibited here. **The workflow has not been triggered and
is not green.** `.github/workflows/scan-ci.yml` (byte-identical in both trees) covers:

- `scan` ×4 — windows-latest/ubuntu-latest × Node 22/24: `npm ci`, Rust build `--locked`,
  binary `--version`, typecheck, `verify` (mode off), `test:scan`, `scan:parity`, `next build`
- `musl` — static `x86_64-unknown-linux-musl` build + `ldd` static check + tests/parity
- `standalone` — `NETACT_STANDALONE=1` build, traced-binary assertions, server boot + HTTP 200
- `docker` — `docker build` + in-image `--version` / `RUST_SCAN_MODE=off` / `RUST_SCAN_BIN` checks

**Still to run after review/push:** all 7 jobs above (4 matrix + musl + standalone + docker).

## Security & integration review (Phase 3 code, unchanged by this patch)

- Process execution: argv-array `spawn(bin, args, { shell: false })`; binary/args are data,
  not a command line. Child env is an allowlist (PATH, SystemRoot, TEMP/TMP/TMPDIR, HOME,
  LANG/LC_ALL) — no app secrets reach the child.
- Argument/path safety: wanted/params/out paths are generated inside a private
  `mkdtemp` dir (`netact-scan-*`); input path is caller-owned and never deleted; spool dirs
  likewise scoped and removed in `finally` (with Windows retries) + 1 h orphan sweep.
- Resource bounds: per-scan timeout (default 120 s) with SIGKILL + 5 s grace resolve;
  deadline-aware semaphore (default concurrency 1–2); output cap (default 256 MB);
  circuit breaker (3 failures → open, half-open after cooldown); `enforce` rejected → `off`.
- Atomicity: full schema/invariant validation (`rustScanValidate`) completes before
  `mergeLoad`; shadow divergence logging includes counts only — no distNames, values,
  file paths, or secrets. Structured `xml_scan` log line likewise carries counts/timings.
- Secrets scan: `src/` contains no credentials, tokens, or local machine paths (only benign
  uses of the words “password/token” in comments/user-facing archive errors, pre-existing).
- Packaging: Dockerfile pins `RUST_SCAN_MODE=off`; standalone tracing includes
  `bin/rust-scan/**/*` (verified locally on 16.5.1). No mode was enabled anywhere by this work.

## Dependency vulnerability analysis (all 9 original moderate findings)

Final audit state: **7 moderate, 0 high, 0 critical** — all 7 in the exceljs chain.
Two findings were fixed in this patch by in-range lockfile updates (below).
No `--force`, no overrides, and no unrelated upgrades were used.

| # | Package@installed | Direct? | Full dependency path (`npm explain`) | App code path actually used? | Smallest safe remediation |
|---|---|---|---|---|---|
| 1 | `next@16.5.1` | **Direct** | root → `next` | Framework (all routes) | Fixed by this upgrade (was 16.4.1). ✅ Done |
| 2 | `fast-xml-parser@5.11.2` | Transitive | root → `mdb-reader@3.2.0` (`^4\|\|^5`) → `fast-xml-parser` | Indirect: mdb-reader uses `XMLParser` only in `EncryptionDescriptor.js` (agile-encrypted DBs); the app never calls `XMLValidator`, and never enables stop-node tags | ✅ **Fixed in patch**: in-range `npm update` → **5.12.1** (clears GHSA-474x & GHSA-7cfw); validated by `test:mdb` 7/7 |
| 3 | `postcss-selector-parser@6.1.4` | Transitive, **dev-only** | root(dev) → `tailwindcss@3.4.19` (`^6.1.2`, `^6.1.1` via `postcss-nested`) | **No** — build-time CSS parsing of this repo’s own CSS only; not shipped/run in production | ✅ **Fixed in patch**: in-range `npm update` → **6.1.6** (clears GHSA-rj75) |
| 4 | `exceljs@4.4.0` | **Direct** (`^4.4.0`) | root → `exceljs` | **Yes, read-only**: `src/lib/input.ts` streaming `WorkbookReader` (+ `Workbook.xlsx.load` fallback) for user `.xlsx` uploads. App never calls ExcelJS write APIs | No upstream fix (latest stable is still 4.4.0). Audit’s `fixAvailable: exceljs@3.4.0` is a breaking downgrade — **do not take**. See chain items below |
| 5 | `archiver@5.3.2` | Transitive | root → `exceljs` (`^5.0.0`) → `archiver` | **No** — only reached via ExcelJS *write* (`workbook-writer.js`), never called by this app | None in-range (exceljs pins `^5`; latest archiver 8.x is out of range). Accept until exceljs updates; do not override blindly |
| 6 | `archiver-utils@2.1.0` + nested `3.0.4` | Transitive | `exceljs` → `archiver@5.3.2` (`^2.1.0`) → utils@2.1.0; `archiver` → `zip-stream@4.1.1` (`^3.0.4`) → utils@3.0.4 | **No** (write path only, as above) | None in-range. Same as #5 |
| 7 | `zip-stream@4.1.1` | Transitive | `exceljs` → `archiver` (`^4.1.0`) → `zip-stream`; also ExcelJS internal `utils/zip-stream` for write | **No** for the npm `zip-stream` (write path). ExcelJS *read* uses `unzipper.Parse` (`workbook-reader.js:82`), not zip-stream | None in-range (latest 7.0.5 out of range). Same as #5 |
| 8 | `glob@7.2.3` (GHSA-c6wh-w8c3-cv3g) | Transitive | `archiver-utils@2.1.0` (`^7.1.4`), `archiver-utils@3.0.4` (`^7.2.3`), `rimraf@2.7.1` (`^7.1.3`) → hoisted `glob@7.2.3` | **No practical path**: the vulnerable absolute-`ignore`-pattern bypass needs attacker-controlled glob patterns/cwd-with-braces; app passes no patterns to glob. Callers are write-path (archiver) / extract-path (rimraf) only | Patched glob is ≥14.0.6 line; all parents require `^7` (callback API removed in modern glob) — **no safe override**. Accept + monitor exceljs upstream |
| 9 | `rimraf@2.7.1` (via glob) | Transitive | root → `exceljs` → `unzipper@0.10.14` (`^0.10.11`) → `fstream@1.0.12` (`"2"`) → `rimraf@2.7.1` (`^7.1.3` → glob) | **No** — `fstream`/`rimraf` are only used by unzipper’s on-disk `Extract`; ExcelJS/app use streaming `unzip.Parse({forceStream:true})` in memory | None in-range (`fstream` pins rimraf `"2"`). Accept; streaming use avoids the code path entirely |
| 10 | `uuid@8.3.2` (GHSA-w5hq-g745-h8pq) | Transitive | root → `exceljs` (`^8.3.0`) → `uuid@8.3.2` | **Vulnerable API not used**: exceljs’s only uuid call is `const {v4} = require('uuid')` (`cf-rule-ext-xform.js`, write path); the GHSA affects v3/v5/v6 *with a caller-supplied `buf`* — never passed here | Candidate smallest fix: `"overrides": { "uuid": "^11.1.1" }` (last patched 11.x; v4 API preserved) **plus** xlsx write/read tests — deliberately **not** applied in this patch (write path unused by app; override needs its own reviewed change). Alternative: wait for exceljs ≥4.4.1 |

Summary: of the original 9 moderate *packages*, 2 (`fast-xml-parser`,
`postcss-selector-parser`) are fixed in this patch; the remaining 7 are one exceljs
subtree whose vulnerable code paths (zip *writing*, on-disk extraction, glob patterns,
uuid v3/v5/v6-with-buf) are not exercised by this read-only-xlsx application.
The exceljs subtree should be revisited when exceljs ships a release with updated
sub-dependencies, or via a separately reviewed `uuid` override. `npm audit fix --force`
was not run at any point.

## Known limitations

1. **Dec 15, 2026 security release pending** — 16.5.1 does not yet contain those fixes;
   re-check advisories and patch on/after 2026-12-15.
2. Docker and GitHub Actions were **not executed** (tools unavailable); local evidence is
   Windows + Node 24 only. Linux, Node 22, and musl coverage exists only as CI definitions.
3. Third-party Sonatype listing disagrees with GHSA/OSV on 16.5.1 (see above) — unresolved.
4. `npm audit` exit status alone is not treated as proof of security; remaining moderates
   and the pending December release are documented above.

## Changed files (patch contents)

- `package.json` — `next ^16.4.1 → ^16.5.1` (only change)
- `package-lock.json` — Next 16.5.1 subtree + in-range transitive security patches
  (`fast-xml-parser` 5.12.1, `postcss-selector-parser` 6.1.6; see Dependency changes)
- `docs/SECURITY-UPGRADE-REPORT.md` — this report (new)
- `docs/FINAL-VALIDATION-REPORT.md`, `docs/FINAL-TEST-MATRIX.md`,
  `docs/benchmark-results.txt` — final validation cycle (see addendum below)
- `src/lib/rustScan.ts` — log-detail sanitization fix (see addendum below)
- `scripts/test-scan.ts` — regression test for the log fix (suite now 25 tests)

No source, script, Rust, Docker, CI, or config files are modified by the patch.
Patch: `security-upgrade.patch` in the isolated copy root.

## Patch verification

- Contents (`git apply --stat`): `package.json` (1 line), `package-lock.json`,
  `docs/SECURITY-UPGRADE-REPORT.md`, `docs/FINAL-VALIDATION-REPORT.md`,
  `docs/FINAL-TEST-MATRIX.md`, `docs/benchmark-results.txt` (new),
  `src/lib/rustScan.ts` (log-detail sanitization only — no scanner behaviour change),
  `scripts/test-scan.ts` (one regression test). **No Rust binary source
  (`poc/rust-scan/**`), no `xmlscan.ts`, and no other production application code
  is included.**
- Re-checked at final review: in a scratch directory containing only the original
  `package.json`/`package-lock.json`, `git apply --check` exits **0** and applying the
  patch reproduces the isolated `package.json`, `package-lock.json`, and report
  **byte-identically** (with `core.autocrlf=false`; on hosts with autocrlf enabled the
  applied files are CRLF-converted but content-identical).
- Isolated-vs-original file comparison: only `package.json` and `package-lock.json`
  differ (plus this report, the patch file itself, and generated artifacts:
  `tsconfig.tsbuildinfo`, `node_modules/`, `.next/` — all excluded from the patch).

## CI execution instructions (exact — NOT RUN yet)

CI has **not** been executed. To run the existing seven jobs on the isolated upgrade,
without touching the original checkout:

```powershell
# 1. Work from a fresh copy of the isolated tree (never the original), excluding
#    reproducible generated dirs. Example (PowerShell, paths adjusted as needed):
robocopy "D:\Programming\Task - Project\NetAct-XML-Generator-main--security-upgrade" `
         "D:\Programming\Task - Project\NetAct-XML-Generator-main-security-ci" `
         /E /XD node_modules .next target
Set-Location "D:\Programming\Task - Project\NetAct-XML-Generator-main-security-ci"

# 2. Initialize Git ONLY in this CI copy and commit the upgraded tree:
git init -b main
git add -A
git commit -m "Next.js 16.5.1 security upgrade (isolated)"
#    (.gitignore already excludes node_modules/.next/target/*.test-db.xml)

# 3. Create/select the GitHub repository and push a branch
#    (requires your GitHub auth; e.g. with GitHub CLI):
gh auth login
gh repo create netact-xml-generator-security-review --private --source=. --remote=origin
git push -u origin main
#    …or create the repo empty in the GitHub UI, then:
#    git remote add origin <repo-url> ; git push -u origin main

# 4a. Trigger via push/PR (workflow triggers on package.json/package-lock.json changes):
#     opening a PR from a branch carrying this patch will run scan-ci automatically.
# 4b. Or trigger manually (workflow_dispatch) — workflow file must exist on the ref:
gh workflow run scan-ci.yml --ref main

# 5. Watch and inspect ALL seven jobs:
gh run list --workflow=scan-ci.yml
gh run watch <run-id>
gh run view <run-id>          # per-job status: scan ×4 (Windows/Linux × Node 22/24), musl, standalone, docker
gh run view <run-id> --log-failed   # only if something fails

# 6. Docker is covered by the `docker` job (in-image rust-scan --version,
#    RUST_SCAN_MODE=off, RUST_SCAN_BIN assertions). Local equivalent, if Docker
#    is available on the CI machine:
docker build -t netact-scan-ci .
docker run --rm --entrypoint /app/bin/rust-scan/linux-x64/rust-scan netact-scan-ci --version
```

Do not report CI or Docker as passed until `gh run view` shows all seven jobs
completed successfully. Nothing above pushes or publishes anything without your
explicit authorization — steps 3–4 are for when you choose to run them.

## Final validation addendum (full cycle, isolated copy only)

A complete end-to-end validation cycle was run on this isolated copy
(see `docs/FINAL-VALIDATION-REPORT.md` and `docs/FINAL-TEST-MATRIX.md` for the
labelled PASS / FAIL / NOT RUN / BLOCKED matrix):

- Windows Node 22.23.5 + 24.21.0: typecheck, verify, test:scan **25/25**,
  parity **236/236**, test:mdb **7/7**, build — all PASS, incl. a final
  clean-`npm ci` regression run.
- Linux (WSL2 Alpine 3.22.8/musl): Node 24.21.0-musl and 22.23.5 suites all PASS
  (fresh `npm ci` each); static-pie musl `rust-scan` built with
  `+crt-static`, `--version` OK, parity green against it; Linux standalone
  build+boot HTTP 200 PASS.
- HTTP E2E on Windows standalone: `POST /api/convert` (700.csv + test-db XML)
  → 200 with generated RAML; malformed POST handled without crashing.
- Benchmarks (JS vs Rust, outputs verified equal): Rust slower ≤100 MB
  (spawn overhead), ~13–15% faster at 195–487 MB. Raw: `docs/benchmark-results.txt`.
  Peak RSS **NOT MEASURED** (unavailable on Windows) — no memory claim made.
- Focused checks PASS: unicode path, CRLF file, read-only caller file intact,
  empty/garbage inputs, 8× concurrent scans (0 temp leftovers), 20× repeats.
- **Fix found & applied:** structured scan logs could leak distNames/paths via
  error `detail` — sanitized to stable codes + stderr path scrubbing in
  `src/lib/rustScan.ts`, with a regression test in `scripts/test-scan.ts`.
- **Docker: NOT RUN / BLOCKED** (no Docker/Podman runtime on this host;
  Dockerfile inspected only). **GitHub Actions: NOT RUN** (no `gh`/remote;
  7 jobs pending authorization — instructions above). glibc-Ubuntu execution
  likewise NOT RUN (Alpine/musl evidence + CI definitions only until CI runs).
- Final audit: **7 moderate / 0 high / 0 critical** (exceljs chain, documented).
- Patch regenerated to include the two validation-fix files and three new docs;
  `git apply --check` re-verified clean and byte-identical on apply.

## Recommended next actions

1. Review this report + patch. Nothing is applied to the main project yet.
2. On your authorization only: apply the patch to the main checkout, then push and let CI
   run all 7 jobs (matrix ×4, musl, standalone, docker); fix any failures in that context.
3. On/after **2026-12-15**: apply the 16.5.x December security patch and re-run audit + suites.
4. Open a separate follow-up for the 7 remaining exceljs-chain moderates
   (see §Dependency vulnerability analysis — no in-range fix; candidate `uuid` override
   needs its own reviewed change with xlsx tests).
5. Keep `RUST_SCAN_MODE=off`. Shadow Mode only on separate explicit authorization;
   `auto` only after Shadow review and explicit approval.
