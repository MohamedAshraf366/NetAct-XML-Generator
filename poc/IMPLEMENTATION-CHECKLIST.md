# Implementation checklist — hybrid Rust/JS XML scan (v1)

**Status:** review-ready · **implementation NOT authorised** until §H is signed.
**Source of truth:** `poc/PHASE2-INTEGRATION.md` §12 (this document must stay consistent with it).
**Scope:** the `loadDb` XML wanted-object scan behind `POST /api/convert`. `.mdb`, `fill`, and
`inspect` are out of scope. No production file is changed until this checklist is approved.

---

## Conventions

- `- [ ]` is a checklist item that must be ticked with evidence (PR link, CI run, log, drill note).
- **M** = **mandatory** for v1 sign-off. Every M item must be checked.
- **O** = **optional improvement**, tracked here but **not a blocker** for v1. Listed in §I.
- "Blocking" means the CI job fails the build / blocks merge.
- "Deploy gate" items are required before enabling `shadow`; "promotion gate" items are required
  before enabling canary `auto`.
- The approved v1 decisions are binding: thresholds **20 MB Windows / 2 MB Linux** (env-tunable),
  `RUST_SCAN_MODE=off` by default, **`shadow` first and always serve JS**, **no `enforce`**, and the
  replayable-source / atomic-merge / bounded-concurrency / cleanup guarantees.

---

## A. Binary & CLI contract

- [ ] **M** `--version` prints a version and exits `0`.
- [ ] **M** Stable exit codes: `0` ok, `2` usage, `3` I/O, `4` internal. Preserve
      `--xml/--wanted/--params/--out/--stats`.
- [ ] **M** Release build with `--locked`; reproducible profile (`lto`, `codegen-units=1`,
      `panic=abort`).
- [ ] **M** Artifacts built for `win32-x64`, `linux-x64` (glibc), `linux-x64` (musl static).
- [ ] **O** Artifact for `linux-arm64`.
- [ ] **M** Each shipped artifact passes `--version` and one scan of the edge fixture in CI.
- [ ] **M** Artifacts published under `bin/rust-scan/` with checksums; `RUST_SCAN_BIN` documented.
- [ ] **M** No non-system runtime dependency in the shipped binaries (verify with `objdump`/`ldd`).

## B. Configuration

- [ ] **M** `scanConfig.ts` parses and validates:
      `RUST_SCAN_MODE` (`off|shadow|auto`; `enforce` **rejected** → `off` + one warning),
      `RUST_SCAN_BIN`, `RUST_SCAN_MIN_MB_WINDOWS` (default **20**),
      `RUST_SCAN_MIN_MB_LINUX` (default **2**), `RUST_SCAN_MIN_MB` (optional cross-platform
      override), `RUST_SCAN_CONCURRENCY`, `RUST_SCAN_TIMEOUT_MS`, `RUST_SCAN_MAX_OUTPUT_MB`,
      `RUST_SCAN_HEALTH_TTL_MS`, `RUST_SCAN_LOG`.
- [ ] **M** Threshold precedence documented and unit-tested:
      platform-specific → global override → built-in default.
- [ ] **M** Invalid/negative values fall back to the default and log once.
- [ ] **M** `RUST_SCAN_MODE` defaults to `off`; an unset environment changes no behaviour.
- [ ] **M** No new dependency and no `package.json` change.

## C. Execution, safety and cleanup

- [ ] **M** Deadline-aware semaphore (`RUST_SCAN_CONCURRENCY`), one per Node process.
- [ ] **M** Timeout: kill, bounded wait for `close`, then fallback.
- [ ] **M** Minimal child env; `windowsHide`; never `shell: true`.
- [ ] **M** Health probe (`--version`) with TTL; circuit breaker closed/open/half-open.
- [ ] **M** Replayable-source invariant enforced: Rust is never fed a non-replayable stream.
- [ ] **M** Spool only when no path is available; no spool for path-backed scans.
- [ ] **M** Validate-then-merge atomically; a failed result leaves the aggregate `DbLoad` untouched.
- [ ] **M** `shadow` validates/compares but **never merges** the Rust result; it serves JS.
- [ ] **M** Per-scan temp dir, `finally` cleanup, `fs.rm` retries, orphan sweeper, and never delete
      caller-owned paths.
- [ ] **M** Structured log line per scan with reason codes; **no DN or parameter values logged**.

## D. Production seam

- [ ] **M** `archive.ts`: pass `{ path?, bytes, openStream }` to the xml sink; path only when
      `stat.isFile()`; `openStream` documented single-use.
- [ ] **M** `db.ts`: `DbSinks.xml` delegates to `scanEngine.scanXml`; keep `filesRead`, the
      empty-wanted drain, and `scanMdb` unchanged.
- [ ] **M** `scanEngine.ts` implements exactly `off|shadow|auto` (no `enforce`).
- [ ] **M** `xmlscan.ts`, `mem.ts`, `uploads.ts` unchanged.
- [ ] **M** `RUST_SCAN_MODE=off` and the missing-binary case both produce byte-identical JS results.

## E. Required CI tests (Windows + Linux)

All E1–E5 jobs are **blocking**. Run on **`windows-latest` x64 and `ubuntu-latest` x64**; include
**Node 22** (production Docker base) and **Node 24** (current dev/runtime). Reuse the POC harness.

**E.0 CI matrix (mandatory)**

| Job | Windows x64 | Linux x64 glibc | Linux x64 musl (Alpine) |
| --- | :---: | :---: | :---: |
| Build + `--version` + edge scan (A) | required | required | required |
| E1 canonical parity | required | required | required |
| E2 fallback fault injection | required | required | — |
| E3 temp lifecycle | required | required | — |
| E4 shadow semantics | required | required | — |
| E5 concurrency / memory / regressions | required | required | — |

`windows-latest` is required for the spawn path, path handling and the open-handle race. The musl
artifact must at least build, pass `--version`, and pass E1 inside an Alpine container.

**E1 — Canonical parity (blocking)**
- [ ] **M** 7 real samples (`700`, `1800`, `2600`, `pci700`, `pci1800`, `pci2600`, `5g`) with
      convert-route-equivalent wanted/params — byte-identical canonical JSON.
- [ ] **M** Edge cases: entities, self-closing `<p/>` and `<managedObject/>`, duplicate objects,
      single-quoted attributes, CDATA, surrounding whitespace, UTF-8, truncated body.
- [ ] **M** Synthetic LTE small/medium/large **dense** and medium **sparse**; NR medium.
- [ ] **M** Selected-params mode **and** all-params (`params -`) mode.
- [ ] **M** Multi-file merge order: two XML files for the same DN → last-file-wins, matches JS.
- [ ] **M** Empty wanted set → stream drained, nothing scanned, same as JS.
- [ ] **M** Assert `scanned`, every object, every parameter map, and `cls`/`version` equal.

**E2 — Fallback fault injection (blocking)**
- [ ] **M** Missing binary; non-executable binary; wrong-architecture (`ENOEXEC`).
- [ ] **M** Forced non-zero exit; forced timeout; killed child.
- [ ] **M** Truncated JSON; invalid JSON; missing/wrong-typed fields; duplicate DN; DN outside
      wanted; parameter outside `wantedParams`; output over the size cap.
- [ ] **M** Concurrency queue timeout at cap 1; breaker opens after N failures and recovers after
      the TTL.
- [ ] **M** For every case: request succeeds, result is byte-identical to JS, expected reason code
      is logged.

**E3 — Temp lifecycle**
- [ ] **M** Cleanup after success, after JS fallback, and after timeout.
- [ ] **M** Hard process kill → orphan sweeper removes the `netact-scan-*` dir.
- [ ] **M** Windows open-handle race → `fs.rm` retries, eventually removed.
- [ ] **M** Caller-owned upload path is never deleted.

**E4 — Shadow semantics**
- [ ] **M** `shadow` response is byte-identical to `off` (JS served).
- [ ] **M** Rust result is compared but not merged (no double count).
- [ ] **M** Injected divergence logs `shadow_mismatch` (bounded diff) and still serves JS.

**E5 — Concurrency, memory, regressions**
- [ ] **M** N parallel conversions at cap 1 and 2: no interleaved/mixed results.
- [ ] **M** 195 MB and 487 MB dumps: peak memory within POC figures; no temp leftovers.
- [ ] **M** `npm run typecheck`, `scripts/bench.ts`, `scripts/verify.ts`, `scripts/test-big.ts`,
      `scripts/test-mdb.ts` all pass.
- [ ] **M** `scanMdb` and the inspect/fill consumers are unaffected.
- [ ] **O** Nightly differential fuzz (random XML + random wanted/params vs JS) as an extra signal.

## F. Deployment prerequisites (deploy gate → `shadow`)

- [ ] **M** Binary present at `RUST_SCAN_BIN`, executable by the runtime user (`node`), `--version`
      OK.
- [ ] **M** glibc/musl and CPU architecture match the runtime image; build-time `--version` gate
      passes.
- [ ] **M** `RUST_SCAN_MODE` unset/`off` at deploy time (shadow is a separate env flip).
- [ ] **M** `NETACT_TMP_DIR` writable with headroom for the largest spool + wanted/params + result
      (size the volume; account for concurrent scans).
- [ ] **M** Container memory sized for `RUST_SCAN_CONCURRENCY × peak` (≈55–128 MB/process) plus Node.
- [ ] **M** Route budget (`maxDuration = 300`) leaves room for timeout + JS fallback; timeout tuned
      below it.
- [ ] **M** Log collection captures the new `xml_scan` event; dashboards/alerts from §9.3 of the
      integration doc are configured.
- [ ] **M** Rollback env (`RUST_SCAN_MODE=off`) known and rehearsed on one instance.
- [ ] **M** Confirmed the JS fallback remains shipped and callable; no code path removes it.
- [ ] **M** Ops runbook links: feature-flag flip, binary rollback, temp-dir cleanup, incident owner.

## G. Definition of done / promotion gates (promotion gate → canary `auto`)

- [ ] **M** A–E complete; CI green on Windows and Linux (Node 22 and 24).
- [ ] **M** Shadow parity: **zero canonical mismatches** over staging and the production sample
      window.
- [ ] **M** Performance: p95 scan time improves, peak memory drops, no new 5xx, no temp orphans.
- [ ] **M** Alerts quiet; fallback rate and reasons understood and documented.
- [ ] **M** Rollback drill recorded; `RUST_SCAN_MODE=off` restored JS behaviour on a live instance.
- [ ] **M** Review of this checklist recorded in §H before any production code change is authorised.

---

## H. Approval and sign-off

Production implementation may begin **only** when every mandatory item above is checked and this
section is signed.

**Gate checks**
- [ ] **M** All A–G mandatory boxes checked, each with evidence (PR / CI run / drill note).
- [ ] **M** CI matrix (§E.0) green on Windows and Linux, Node 22 and 24.
- [ ] **M** Shadow parity evidence attached (zero mismatches; window and sample size stated).
- [ ] **M** Rollback drill evidence attached.
- [ ] **M** Document version and source revision recorded below.

**Decision** (tick exactly one)
- [ ] Approved for implementation
- [ ] Approved with conditions (record below)
- [ ] Not approved

**Record**

| Field | Value |
| --- | --- |
| Checklist version | |
| Date | |
| Source document / revision | `poc/PHASE2-INTEGRATION.md` §12 @ |
| Evidence bundle (links) | |

**Approvers**

| Role | Name | Signature | Date |
| --- | --- | --- | --- |
| Engineering lead | | | |
| Rust / native owner | | | |
| Backend / Next.js owner | | | |
| SRE / DevOps | | | |
| Security (if required) | | | |

**Conditions / notes**

```
-
-
```

**Authorisation statement.** Signing this section authorises a *separate* production change set that
implements only the approved v1 scope. It does **not** authorise enabling Rust; activation proceeds
through the §10 rollout (`shadow` first, canary `auto` only after §G). Any deviation from the approved
v1 decisions — thresholds, default `off`, shadow-first, no `enforce`, or the fallback/replayability
guarantees — requires re-approval.

---

## I. Optional improvements (not v1 blockers)

These are tracked for later and must **not** delay v1. Each still follows the same fallback and
no-production-change-until-approved rules.

- [ ] **O** `linux-arm64` artifact and CI row.
- [ ] **O** Long-lived sidecar / napi process to remove per-request spawn overhead (revisit only if
      shadow data shows it matters).
- [ ] **O** Compact/binary output protocol to replace JSON serialise + parse on very large dumps.
- [ ] **O** Nightly differential fuzz (E5 optional item).
- [ ] **O** Automated threshold tuning from shadow metrics (still applied via env, not code).
- [ ] **O** `enforce` mode — explicitly deferred; out of scope for v1 and not to be implemented.

---

## Summary

| Section | Mandatory items | Optional items |
| --- | ---: | ---: |
| A. Binary & CLI contract | 7 | 1 |
| B. Configuration | 5 | 0 |
| C. Execution, safety, cleanup | 10 | 0 |
| D. Production seam | 5 | 0 |
| E. CI tests (E0–E5) | 23 | 1 |
| F. Deployment prerequisites | 10 | 0 |
| G. Promotion gates | 6 | 0 |
| H. Approval & sign-off | 5 gate checks | 0 |
| I. Optional improvements | — | 6 |

Counts are indicative; the checked boxes are the contract.
