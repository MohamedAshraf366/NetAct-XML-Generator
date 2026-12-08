# Phase 2 — Production integration design (hybrid Rust/JS XML scan)

Status: **design only — decisions approved, implementation NOT authorised.** No production code is
changed in this phase, no dependencies are added, and `package.json` is untouched. The checklist in
§12 is the authorisation gate for a later, separate change set.

The POC (`poc/REPORT.md`) proved the Rust scanner is byte-identical to `xmlscan.ts` and ~1.8–3.2×
faster with 2–12× less peak memory on large dumps. This document turns that into a production-ready
design: where it plugs in, how it fails safely, how it is configured, packaged, observed and rolled
back.

### Approved v1 decisions (binding)

1. **Thresholds:** provisional **20 MB on Windows** and **2 MB on Linux**, each overridable by
   environment variable (no code change to re-tune).
2. **Default mode:** **`RUST_SCAN_MODE=off`**. Deploying the code changes nothing until an operator
   opts in.
3. **First activation = `shadow`:** run Rust and JavaScript on the same bytes, compare canonical
   output, **always serve the JavaScript result**. Zero response-behaviour change.
4. **`auto` only after shadow proves out:** promote to canary `auto` only when shadow parity is
   consistent and performance is stable (gates in §10).
5. **No `enforce` in v1.** JavaScript is the guaranteed fallback forever; there is no mode that
   removes it.
6. **Preserve the guarantees:** replayable source for every fallback, validate-then-merge
   atomically, bounded concurrency, and success/failure/timeout temp cleanup.

---

## 1. Scope and non-goals

**In scope**

- The `loadDb` XML wanted-object scan used by `POST /api/convert` (`makeScanSink` semantics).
- Hybrid engine selection (Rust for large XML, existing JS otherwise), with automatic fallback.
- configurable threshold / feature flag / concurrency, temp-file lifecycle, cross-platform binaries,
  logging/monitoring, rollout/rollback.

**Out of scope (unchanged in this phase)**

- `.mdb` / `.accdb` scanning (`scanMdb`, `mdb-reader`) — stays JS.
- `fill.ts` / `fillWorker.ts` (different sink, writes an external DB) and `inspectXmlStream`
  (counts classes/params, different output) — separate consumers of `xmlscan.ts`. They are **not**
  routed through the Rust binary in v1.
- Any change to `src/`, `package.json`, or the Rust CLI beyond the additive `--version` health probe
  described in §6.
- Performance work on the JS path.

---

## 2. Current production flow (exact integration points)

### 2.1 Call graph

```
POST /api/convert                         src/app/api/convert/route.ts:37
  readInput(...)                          route.ts:89
  wantedDistNames(rows, params, defs)     route.ts:159   (Set<string> of wanted DNs)
  loadDb(sources, wanted, dbParams)       route.ts:160
    └─ src/lib/db.ts:254 loadDb
         makeScanSink(wanted, params, into)         db.ts:260
         for each source: ingest(...)               db.ts:276-279
           └─ src/lib/archive.ts:440 ingest
                xml  -> sinks.xml(stream, name, size)   archive.ts:452-457
                gz   -> ingestStream(...)               archive.ts:390-392
                zip  -> ingestZip / member stream        archive.ts:325-340
                rar  -> native unrar member stream       archive.ts:281-293
                mdb  -> sinks.mdb(path, ...)             archive.ts:458-469  (JS only)
         └─ db.ts:262-269 DbSinks.xml
              parseXmlStream(source, scanSink)          db.ts:265
                └─ src/lib/xmlscan.ts:120 parseXmlStream
                     makeScanSink.onTag / onBody        xmlscan.ts:269-320
                     scanParams(body, ..., paramRx)      xmlscan.ts:61-92
```

`into` (`DbLoad`, `db.ts:259`) is the single aggregation target: `.objects: Map<dn, DbObject>`,
`.filesRead`, `.scanned`.

### 2.2 Where the integration goes — one seam

**Primary seam: `src/lib/db.ts`, the `DbSinks.xml` handler (lines 262-269).**

This is the only place that has *all* of: the wanted DN set, the wanted parameter set, the
aggregate `into`, and the per-file byte source. `archive.ts` has the source but not the wanted sets;
`route.ts` has the CSV but not the archive expansion. So the hybrid dispatcher is called here,
replacing the single `parseXmlStream(source, scanSink)` call.

To let the dispatcher use an existing file **without re-streaming it**, the sink needs the on-disk
path that `archive.ts` already knows (`stat.isFile()` branch, `archive.ts:453-454`). Proposed target
interface (a later change to `archive.ts` + `db.ts` only):

```ts
// src/lib/archive.ts (proposed)
type XmlScanInput = {
  /** Present when the XML already exists on disk (upload, local file, dbRef). */
  path?: string;
  /** Known byte size, or 0 when unknown (archive stream). */
  bytes: number;
  /** Single-use; the adapter makes it replayable by spooling if it needs a second pass. */
  openStream: () => AsyncIterable<Buffer | Uint8Array>;
};
type DbSinks = {
  xml: (input: XmlScanInput, name: string, bytes: number) => void | Promise<void>;
  mdb: (path: string, name: string, size: number) => void | Promise<void>;
};
```

`archive.ts` changes are mechanical:

- `stat?.isFile()` → `{ path: filePath, bytes: stat.size, openStream: () => streamToAsync(fs.createReadStream(filePath!, { highWaterMark: 4*1024*1024 })) }`
- in-memory buffer → `{ bytes: data.length, openStream: () => once(data) }`
- archive member / gz stream → `{ bytes: expected, openStream: () => replay }` where `expected` is
  0 when the member size is unknown.

`db.ts` then becomes:

```ts
xml: async (input) => {
  into.filesRead++;
  if (!scanSink) { for await (const _ of input.openStream()) void _; return; } // preserve backpressure
  await scanXml(input, { wanted, wantedParams, into, jsSink: scanSink, session });
},
```

The `openStream` is treated as single-use. The dispatcher owns replayability: if it spools, the
spool file is the replay source for fallback. If it does not spool (path available), the path is the
replay source. This is important because `parseXmlStream` consumes a stream exactly once.

**Alternative seam (zero `archive.ts` change), for reference.** Keep the current
`xml: (source, name, bytes)` signature and always spool the stream in the dispatcher when Rust is
enabled, then decide by the spooled size. Simpler to reason about but doubles disk I/O for
already-on-disk dumps (the dominant large case), so the path-passing interface above is recommended.

### 2.3 What must **not** change

- `makeScanSink`/`parseXmlStream` stay exactly as they are; they remain the reference and the
  fallback.
- `scanMdb` stays JS.
- `route.ts` keeps calling `loadDb` with the same arguments.
- `scripts/bench.ts`, `scripts/verify.ts`, `scripts/test-big.ts`, `scripts/test-mdb.ts` call
  `loadDb` directly, so they will exercise the hybrid path automatically — useful for local
  verification without HTTP.

---

## 3. Hybrid architecture

### 3.1 Components (all Node built-ins — no new dependencies)

| Proposed file | Responsibility |
| --- | --- |
| `src/lib/scanConfig.ts` | Parse/validate env once; expose typed config + derived defaults. |
| `src/lib/scanExec.ts` | Semaphore (concurrency), per-scan deadline/timeout, health probe, circuit breaker. |
| `src/lib/rustScan.ts` | Build temp files, spawn the binary, capture/validate output, clean up. |
| `src/lib/rustScanValidate.ts` | Strict schema + invariant validation of the Rust JSON; `DbLoad` merge. |
| `src/lib/scanEngine.ts` | The dispatcher: eligibility → engine choice → run → fallback → merge/log. |
| `src/lib/db.ts` *(modified)* | `DbSinks.xml` delegates to `scanEngine`; no other change. |
| `src/lib/archive.ts` *(modified)* | Pass `{ path?, bytes, openStream }` to the xml sink. |
| `bin/rust-scan/…` | Shipped binaries (win32-x64, linux-x64, optional linux-x64-musl/arm64). |

`scanEngine` is the only new module that `db.ts` imports. The rest are internal to the feature, so
the blast radius is one call site.

### 3.2 Decision matrix

Let `bytes` be the known size (0 = unknown) and `threshold` the **effective platform threshold**
(20 MB Windows / 2 MB Linux by default; §4). `enforce` is intentionally **not a v1 mode** — JS can
never be removed.

| Flag / mode | wanted empty | `.mdb` | XML `bytes >= threshold` | XML `bytes < threshold` | XML `bytes == 0` |
| --- | --- | --- | --- | --- | --- |
| `off` (default) | JS drain | JS | JS | JS | JS |
| `shadow` | JS drain | JS | Rust **and** JS, compare, **serve JS** | JS | spool → decide by real size; if eligible, compare and **serve JS** |
| `auto` | JS drain | JS | **Rust** (path if present, else spool), fallback→JS | JS | spool → decide by real size; Rust if eligible, fallback→JS |

`shadow` is the first activation stage: it never changes the response, it only measures parity, and
it uses exactly the same eligibility rules (and therefore the same population) that `auto` will use.
`auto` is the only mode that serves a Rust result, and only after validation; every failure path
replays the source through JavaScript.

### 3.3 Byte-source strategy ("spool only when necessary")

The dispatcher needs one of two things to run Rust: an on-disk path or a temp copy.

1. **Path present** (upload via `/api/upload` `dbRef`, local file, `file://`, in-place XML): pass it
   straight to the binary. No copy, no extra I/O. This is the common large-dump case.
2. **Path absent, size known and ≥ threshold** (in-memory HTTP download, `dbRef` prefix, archive
   member with a known size): write the stream to a temp file once, then Rust.
3. **Path absent, size unknown** (gz output, zip/rar member stream, RAR `expected == 0`): spool to a
   temp file while counting bytes (constant memory, capped by `MAX_EXTRACT_MB`), then decide by the
   *actual* size. If it is below threshold, the JS engine reads the spool file; if above, Rust reads
   it. Either way the bytes are replayable for fallback.
4. **Size known and < threshold**: never spool; stream straight into the JS sink.

This means the only new disk writes are for archive members and in-memory buffers that are large
enough to use Rust — the same population that benefits from it.

### 3.4 Result merge (must match JS exactly)

Rust returns `{ scanned, objects: [{ dn, cls, version, p }] }` for one file. `loadDb` scans multiple
files into one `into`, in order, with "last file wins" per parameter. After validation, merge
**atomically per file**:

```ts
into.scanned += result.scanned;
for (const o of result.objects) {
  const existing = into.objects.get(o.dn);
  if (!existing) {
    into.objects.set(o.dn, { cls: o.cls, version: o.version, p: { ...o.p } });
  } else {
    if (o.version) existing.version = o.version;      // mirrors `if (version) obj.version = version`
    Object.assign(existing.p, o.p);                    // later file overwrites, like scanParams
  }
}
```

`cls` is derived from the DN on both sides (`clsForDn`), and Rust already merges duplicate
`<managedObject>` tags within a file exactly like `onTag`/`onBody`. Merge only **after** the whole
result validates, so a failure never leaves partial state in `into`.

---

## 4. Configuration

Env-only (no `package.json` change, no new dependency). Parsed and validated once in `scanConfig.ts`;
invalid values fall back to safe defaults and log once.

| Variable | Values / default | Purpose |
| --- | --- | --- |
| `RUST_SCAN_MODE` | `off` \| `shadow` \| `auto` — **default `off`** | Master flag. `enforce` is **not implemented in v1**. `off` until an operator opts in. |
| `RUST_SCAN_BIN` | path — default resolves `bin/rust-scan/<platform>` | Explicit binary path (Docker sets this). |
| `RUST_SCAN_MIN_MB_WINDOWS` | number, **default `20`** | Windows size threshold in MB. |
| `RUST_SCAN_MIN_MB_LINUX` | number, **default `2`** | Linux size threshold in MB. |
| `RUST_SCAN_MIN_MB` | number, unset | Optional cross-platform override used when the platform-specific var is unset. |
| `RUST_SCAN_CONCURRENCY` | integer, **default `max(1, min(2, floor(cpus/2)))`** | Max concurrent Rust processes per Node process. |
| `RUST_SCAN_TIMEOUT_MS` | integer, **default `120000`** | Per-file hard timeout. Must stay below the route budget. |
| `RUST_SCAN_MAX_OUTPUT_MB` | integer, **default `256`** | Reject/fallback if the JSON output exceeds this (memory guard). |
| `RUST_SCAN_HEALTH_TTL_MS` | integer, **default `60000`** | Re-probe interval / circuit-breaker reset. |
| `RUST_SCAN_LOG` | `error` \| `warn` \| `info` \| `debug` — default `info` | Verbosity for scan events. |
| `NETACT_TMP_DIR` | path — existing | Temp root (reuse `uploads.ts` convention). |
| `MAX_EXTRACT_MB` | integer — existing | Upper bound for spooling a decompressed member. |

Flag semantics: the **default is `off`**, so deploying the code without config changes is a no-op.
Operators turn it on per environment. Threshold and concurrency are independent knobs so a cautious
rollout can enable Rust only for very large files at low concurrency.

Threshold precedence (highest wins): `RUST_SCAN_MIN_MB_WINDOWS` / `RUST_SCAN_MIN_MB_LINUX` →
`RUST_SCAN_MIN_MB` → built-in platform default (**20 MB Windows, 2 MB Linux**). Both platform
thresholds are therefore independently configurable without a code change; an invalid/negative
value falls back to the default and logs once. `RUST_SCAN_MODE=enforce` is not a valid v1 value and
is treated as `off` (with a one-time config warning).

No dependency is added: `node:child_process`, `node:fs/promises`, `node:os`, `node:path`,
`node:crypto` suffice. The semaphore is ~20 lines of promise chaining.

---

## 5. Automatic fallback

### 5.1 The rule

**Rust can only make a request faster or equal; it can never make it fail or return a different
answer.** Any doubt → discard Rust's output and run JS. The JS path is always available.

Fallback triggers, all mapped to a stable reason code:

| Trigger | Reason code | Notes |
| --- | --- | --- |
| Mode `off`, small file, empty wanted, `.mdb` | `not_eligible` | Expected, not an error; debug log. |
| Binary missing / not a file | `bin_missing` | Health probe caches this briefly. |
| Spawn error (`ENOENT`/`EACCES`/`ENOEXEC`) | `spawn_error` | Wrong arch/permissions/AV. |
| Non-zero exit | `exit_nonzero` | Include bounded stderr tail. |
| Timeout / killed | `timeout` | Kill, then fallback if budget allows. |
| Output unreadable / too large | `output_io` | Guarded by `RUST_SCAN_MAX_OUTPUT_MB`. |
| JSON parse failure | `bad_json` | |
| Schema/invariant failure | `bad_output` | See §5.2. |
| Concurrency wait exceeds deadline | `queue_timeout` | Use JS rather than blow the route budget. |
| Circuit breaker open | `breaker_open` | Skip Rust for `HEALTH_TTL` after repeated failures. |
| Spool/write error (`ENOSPC`, `EACCES`) | `spool_error` | Fallback to JS on the original stream if it is still unconsumed **and replayable**; otherwise surface the error. |

**Replayability is a hard requirement for fallback.** The dispatcher must always know how to obtain
the bytes a second time:

- path present → re-open the path;
- spooled → read the spool file;
- stream consumed directly into JS (Rust never ran) → nothing to replay.

If a stream is consumed by Rust without being spooled, fallback is impossible; the design therefore
**never feeds Rust from a non-replayable source**. It either uses the path or spools first. This is
the single most important correctness rule of the integration.

### 5.2 Output validation (strict, cheap, no second scan)

`rustScanValidate.ts` accepts only if all hold:

1. Top-level is an object with exactly `scanned:number` (finite, integer, ≥ 0) and
   `objects:array` (length ≤ `scanned` and ≤ `wanted.size` if wanted is finite).
2. Every `dn` is a string **and is in `wanted`** (Rust must never invent or retain a non-wanted DN).
3. Every `cls` equals `clsForDn(dn)`; `version` is a string.
4. Every `p` is a flat object of string→string; in selected mode every key is in `wantedParams`
   (in all-params mode this check is skipped, matching JS).
5. No object appears twice; every DN appears at most once.
6. Optional cross-check: `result.scanned` ≥ `result.objects.length` (duplicates are merged, so the
   count can only be larger).

Failure of any check → `bad_output` → fallback. Validation reads the parsed structure only; it does
not rescan the XML.

Structural (`bad_json`/`bad_output`/`exit_nonzero`/`timeout`/`spawn_error`) failures additionally
feed the circuit breaker (§6.3).

### 5.3 What fallback is *not*

- It is not a silent retry loop. One Rust attempt, then one JS attempt, then propagate the JS result
  or the original error.
- It does not paper over a persistent misconfiguration: the breaker opens and `fallback_total`
  climbs, which is an alertable condition.
- It cannot detect a *logically* wrong but well-formed result. That is covered by the `shadow`
  rollout mode and the CI parity harness (§10), not at runtime.

---

## 6. Execution, concurrency, timeouts, health

### 6.1 Dispatcher pseudocode

```ts
async function scanXml(input, { wanted, wantedParams, into, jsSink, session }, ctx) {
  const cfg = scanConfig();
  const runJs = () => parseXmlStream(input.openStream(), jsSink);

  if (!eligible(cfg, wanted, input, ctx)) return runJs();          // off / small / empty

  const deadline = ctx.deadline - cfg.reserveMs;                   // route budget - diff/write reserve
  if (ctx.now() >= deadline) return runJs();                       // no time for Rust + fallback

  // 1. obtain a replayable on-disk source (path or spool)
  const source = await ensureReplayable(input, session, cfg);      // { path, bytes, cleanup? }
  if (!source) return runJs();

  try {
    if (source.bytes < cfg.minBytes) return runJsFrom(source);     // spooled but small
    if (!(await breaker.allow(cfg))) return runJsFrom(source);

    const release = await session.sem.acquire(deadline);
    if (!release) return runJsFrom(source);                        // queue timeout
    let result;
    try {
      result = await withTimeout(
        () => rustScan.run(source, wanted, wantedParams, cfg, session),
        min(cfg.timeoutMs, deadline - ctx.now()),
      );
    } finally { release(); }

    validate(result, { wanted, wantedParams });                    // throws -> fallback

    if (cfg.mode === 'shadow') {
      // Compare on the same bytes, then serve JS. The Rust result is NEVER merged in shadow.
      const jsInto = emptyInto();
      await parseXmlStream(openFrom(source), makeScanSink(wanted, paramsOrNull, jsInto));
      if (!equal(jsInto, result)) log.mismatch(...);               // alertable
      breaker.success();
      merge(into, jsInto);                                         // serve the JS result
      return;
    }

    merge(into, result);                                           // auto: atomic, after validation
    breaker.success();
  } catch (e) {
    breaker.failure(e);
    log.fallback(e, source);
    return runJsFrom(source);                                      // replay from path/spool
  } finally {
    await source.cleanup?.();                                      // never masks the result
  }
}
```

In `shadow`, only the JS result is merged and served; the Rust result is validated and compared but
**discarded (never merged)**, so there is no double count and no response change. In `auto`, the Rust
result is merged after validation. `enforce` does not exist in v1.

### 6.2 Concurrency

- One `Semaphore` per Node process, size `RUST_SCAN_CONCURRENCY`.
- Files within a single `loadDb` call are scanned **sequentially**, preserving "last file wins"
  merge order; concurrency is across requests, not within one.
- Waiting is deadline-aware: if the queue would push past the request budget, take the JS path
  instead (which uses more memory, so the connection/route budget still governs).
- Document the fleet-wide bound: `concurrency × replicas`. Each Rust process peaks at ~55 MB
  (195 MB dump) to ~128 MB (487 MB dump) per the POC; size container memory accordingly.

### 6.3 Health probe + circuit breaker

- **Probe:** on first eligible use, spawn `<bin> --version` with a 2 s timeout, cache
  `{available, version}`. A negative result is cached for `RUST_SCAN_HEALTH_TTL_MS`, then retried
  (so mounting the binary later self-heals without a restart).
- **Breaker:** closed → on N consecutive failures (default 3) open for the TTL → half-open with a
  single trial → closed on success. While open, eligible requests go straight to JS (`breaker_open`).
- This prevents a missing/wrong-arch binary from adding a failed spawn to *every* large request.

### 6.4 Timeouts and process control

- Manual timer (not just `spawn.timeout`) so we can distinguish timeout and guarantee `close` before
  cleanup: on timeout, `child.kill('SIGKILL')` (Windows maps to terminate), await `close` with a
  short grace, then fall back.
- `spawn(bin, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: minimalEnv() })`.
  Never `shell: true`. Pass paths as argv only; never build a shell string.
- `minimalEnv()` forwards only `PATH`, `SystemRoot`, `TEMP`/`TMP` (Windows) and `TMPDIR` (POSIX), so
  the child does not inherit the app's secrets.
- Bound captured stderr (e.g. 64 KB) and include its tail in logs/errors.
- The Rust side may also accept `--timeout-ms` as defence in depth, but the caller's timer is
  authoritative.

---

## 7. Temporary-file lifecycle

All temp artefacts live under `NETACT_TMP_DIR` (existing convention) in a **per-scan directory** so
cleanup is a single recursive remove.

```
<tmp>/netact-scan-<pid>-<rand>/
  input.xml      # only when the source had to be spooled
  wanted.txt     # wanted DNs, one per line
  params.txt     # wanted params, one per line (omitted/“-” = all-params mode)
  result.json    # Rust --out
  stderr.log     # optional; otherwise captured in memory, bounded
```

Rules:

1. **Create** with `fs.mkdtemp(path.join(tmpRoot, "netact-scan-"))`; files written `{ mode: 0o600 }`
   where supported. `mkdir(tmpRoot, { recursive: true })` first.
2. **Own** every path the adapter creates; never unlink a caller path (uploads are removed by
   `removeUploads` in the route's `finally`, `route.ts:195`).
3. **Cleanup in `finally`**, after the output is fully read/validated *and* after any JS fallback
   finished reading the spool. Use `fs.rm(dir, { recursive: true, force: true, maxRetries: 5,
   retryDelay: 100 })` for Windows handle-race tolerance. Cleanup failure logs and is swallowed.
4. **Wait for `close`** before deleting (`result.json` / spool are open while the child runs). On
   timeout, kill, await `close` (bounded), then delete.
5. **Session reuse:** the wanted/params files are built once per `loadDb` call and reused for every
   XML file in that request; they are deleted when the session is disposed.
6. **Orphan sweep:** a module-init sweep + a periodic `unref`'d interval (mirror `sweepUploads`,
   `uploads.ts:47-57`) removes `netact-scan-*` dirs older than ~1 h whose pid is not alive (or simply
   by age). This covers a hard process kill where `finally` never ran.
7. **Space guard:** refuse to spool beyond `MAX_EXTRACT_MB`; treat `ENOSPC` as `spool_error` →
   fallback where replayable, else a clear 500.
8. **No user input in paths:** names are `pid` + cryptographic random; the original file name is not
   used on disk.

The upload path itself (`uploads.ts:25-27`) is unchanged and remains owned by the route.

---

## 8. Cross-platform binaries

### 8.1 Targets

| Platform | Target triple | Notes |
| --- | --- | --- |
| Windows x64 | `x86_64-pc-windows-msvc` (preferred) or `...-gnu` | POC used GNU + MinGW; MSVC is the normal CI choice. |
| Linux x64 glibc | `x86_64-unknown-linux-gnu` | Matches Debian/Ubuntu Node images (this repo's Dockerfile: `node:22-slim`). |
| Linux x64 musl | `x86_64-unknown-linux-musl` (`+crt-static`) | Required for Alpine; self-contained. |
| Linux arm64 *(optional)* | `aarch64-unknown-linux-gnu` | Only if the deploy target is ARM. |

### 8.2 Resolution and packaging

- Ship under `bin/rust-scan/` with platform-suffixed names:
  `rust-scan-win32-x64.exe`, `rust-scan-linux-x64`, `rust-scan-linux-x64-musl`, …
- Resolution order (in `scanConfig.ts`): `RUST_SCAN_BIN` → `bin/rust-scan/rust-scan-<platform>-<arch>`
  → `bin/rust-scan/rust-scan` (single-binary images).
- Detect musl without a new dependency: an explicit `RUST_SCAN_BIN` is the simplest and most
  reliable; otherwise check for `/etc/alpine-release` or the absence of
  `process.report.getReport().header.glibcVersionRuntime`.
- The binary is **not imported as a module**, so webpack/Turbopack never sees it and
  `serverExternalPackages` is irrelevant to it (that setting stays for `node-unrar-js`, `exceljs`,
  `mdb-reader`).
- Health probe (`--version`) is the runtime architecture check; `ENOEXEC` at spawn is the other.

### 8.3 Next.js standalone

If the deployment later moves to `output: "standalone"`:

- Standalone traces *imported* files, not arbitrary binaries. Either
  (a) `COPY` the binary in the runtime image and set `RUST_SCAN_BIN` to its absolute path, or
  (b) add it to `outputFileTracingIncludes` for the convert route (a `next.config.mjs` change, later).
- Resolve an absolute path (env or `process.cwd()`-based); never rely on the binary sitting beside a
  compiled chunk.
- Keep the JS fallback in the bundle regardless; a missing binary must degrade, not crash.

### 8.4 Docker (this repo)

Current image: `node:22-slim` (Debian/glibc), runs `next start` with the full `node_modules`, copies
`src` at runtime for the fill worker, and drops to `USER node`. Proposed additions (later, not now):

```dockerfile
# builder stage: match the runtime libc
FROM rust:1-bookworm AS rustscan
WORKDIR /b
COPY poc/rust-scan/Cargo.toml poc/rust-scan/Cargo.lock ./
COPY poc/rust-scan/src ./src
RUN cargo build --release --locked

FROM base AS run
# ... existing COPYs ...
COPY --from=rustscan --chown=node:node /b/target/release/rust-scan /app/bin/rust-scan
RUN chmod 0755 /app/bin/rust-scan
ENV RUST_SCAN_BIN=/app/bin/rust-scan
# RUST_SCAN_MODE stays unset (=off) until rollout; Linux threshold defaults to 2 MB.
ENV RUST_SCAN_MIN_MB_LINUX=2
```

- Build glibc on `bookworm` to match `node:22-slim`; for Alpine switch the runtime to
  `node:22-alpine` and build `--target x86_64-unknown-linux-musl` (static).
- `USER node` must be able to execute the binary and write the temp dir; `/tmp` is fine, or set
  `NETACT_TMP_DIR=/app/tmp` with a writable dir/volume.
- Optionally add a build-time `RUN /app/bin/rust-scan --version` to fail the image early on an
  architecture mismatch.
- The current Dockerfile already demonstrates the pattern for non-npm assets (unrar, JRE, Java
  classes); the Rust binary follows it exactly.
- Windows is dev-only here; production images are Linux.

---

## 9. Errors, logging and monitoring

### 9.1 Error handling

- Never throw from the Rust attempt; convert every failure into a fallback unless the JS path is also
  impossible (e.g. an unrecoverable spool error before anything was scanned) — then surface a clear
  500 like today.
- Preserve the existing user-facing behaviour and messages; the engine choice is invisible to the
  client.
- Distinguish **expected** (not_eligible) from **suspicious** (bad_output, timeout, spawn_error) so
  logs and alerts do not fire on small files.
- On fallback, include the reason code and a bounded stderr tail; never include DN lists or parameter
  values (network identifiers) — counts only.

### 9.2 Structured logging (one line per scanned file)

```json
{"event":"xml_scan","engine":"rust|js","outcome":"ok|fallback|shadow_mismatch|skipped",
 "reason":"not_eligible|timeout|bad_output|...","mode":"auto",
 "bytes":204294770,"scanned":220000,"matched":20000,
 "spooled":false,"queueMs":0,"spawnMs":18,"scanMs":583,"totalMs":640,
 "fallback":false,"requestId":"...","file":"dump.xml","rustVersion":"1.100.1"}
```

Use the existing `console` (structured JSON strings), gated by `RUST_SCAN_LOG`. `shadow_mismatch`
should log the first few differing DNs/fields (bounded) to make triage possible.

### 9.3 Metrics / alerts (log-derived until a metrics backend exists)

Counters/histograms to derive from the logs (no metrics dependency added):

- `scan_total{engine,outcome,reason}`, `scan_bytes{engine}`.
- `scan_duration_ms{engine,phase=queue|spawn|scan|total}` (histogram).
- `fallback_total{reason}`; `shadow_mismatch_total`.
- `scan_inflight` (gauge), `rust_health` (0/1), `tmp_orphans` (sweep count).

Alerts:

- any `shadow_mismatch` (blocks promotion; page);
- `bad_output` or `exit_nonzero` > 0 (page);
- `timeout` rate > 0.5% over 15 min;
- fallback rate > 5% over 15 min;
- `rust_health == 0` for > 5 min while mode is `auto`.

---

## 10. Rollout and rollback

### 10.1 Rollout

| Phase | Config | Gate to advance |
| --- | --- | --- |
| 0 — CI parity | tests only | POC golden cases + real exports (700/1800/2600/pci/5g + a large synthetic) byte-identical on Windows and Linux; all fallback tests green (§12-E). |
| 1 — shadow (staging) | `RUST_SCAN_MODE=shadow`, provisional thresholds (20 MB Win / 2 MB Linux) | **zero canonical mismatches** over the staging corpus; Rust never served; latency/memory logged; no temp leftovers. |
| 2 — shadow (production sample) | `shadow` | zero canonical mismatches over a representative multi-day window; performance stable; every fallback reason understood and expected. |
| 3 — canary auto | `auto`, `RUST_SCAN_CONCURRENCY=1`, provisional thresholds | shadow parity continues; fallback < 1%; no new 5xx; p95 improves; memory down; orphan sweep clean. |
| 4 — default auto | `auto`, provisional thresholds, concurrency sized to the container | steady state; alerts quiet; fallback rate within target. |

Promotion rule: **a single canonical mismatch in shadow blocks promotion and triggers triage.** The
thresholds stay at the approved provisional values (20 MB / 2 MB) for canary; any re-tuning is an env
change, not a code change. **There is no `enforce` phase in v1** — `auto` is the terminal state and
JavaScript remains the guaranteed fallback.

Deploying with `RUST_SCAN_MODE=off` (the default) is always a no-op; adoption is entirely config-driven.

### 10.2 Rollback

- **Immediate:** set `RUST_SCAN_MODE=off` (env + restart/redeploy) → pure JS, no code change. Or
  remove/rename the binary → health probe fails → automatic JS fallback even in `auto`.
- **Automatic:** the circuit breaker already falls back after repeated failures; a crash-looping or
  wrong-arch binary cannot take conversions down.
- **Verify:** logs show `engine:"js"` / `reason:"not_eligible"` (or `bin_missing`), `fallback_total`
  stops climbing, no `rust_scan` errors, temp sweep returns 0 orphans.
- **Data safety:** results are already canonical-validated and merged atomically; rollback changes
  speed, never correctness.
- **No migration:** nothing is persisted by the scan engine; no schema or stored-state rollback.

---

## 11. Proposed file structure (target, after authorisation)

```
src/lib/
  scanConfig.ts          NEW   env parsing/validation, binary resolution
  scanExec.ts            NEW   semaphore, deadline, timeout, health probe, circuit breaker
  rustScan.ts            NEW   temp session, spawn, I/O, bounded stderr
  rustScanValidate.ts    NEW   schema + invariant checks, DbLoad merge
  scanEngine.ts          NEW   dispatcher (eligibility, shadow, fallback, logging)
  db.ts                  EDIT  xml sink delegates to scanEngine; everything else unchanged
  archive.ts             EDIT  xml sink receives { path?, bytes, openStream }
  xmlscan.ts             UNCHANGED (reference/fallback)
  mem.ts                 UNCHANGED
bin/rust-scan/
  rust-scan-win32-x64.exe        shipped artifact (dev/Windows)
  rust-scan-linux-x64            shipped artifact (Debian/glibc)
  rust-scan-linux-x64-musl       optional (Alpine)
poc/
  rust-scan/             source of the binary (already exists)
  PHASE2-INTEGRATION.md  this document
scripts/
  scan-parity.ts         NEW (later) CI wrapper around the POC harness
Dockerfile               EDIT (later) multi-stage Rust build + COPY + ENV
```

Only `db.ts` and `archive.ts` change inside existing production files; the new logic is isolated in
new modules so it can be reviewed, flagged off, and deleted cleanly if abandoned.

---

## 12. Final implementation checklist (authorisation gate)

Nothing below is authorised yet. The change set is approved for implementation only when every
`[ ]` item can be checked and the gates in §12.G are met. Section E is the required CI suite and
section F lists the deployment prerequisites (required before `shadow`); §12.G lists the promotion
gates (required before canary `auto`).

The review-ready, sign-off copy of this section lives in
**[`poc/IMPLEMENTATION-CHECKLIST.md`](./IMPLEMENTATION-CHECKLIST.md)**; keep the two in sync.

### A. Binary & CLI contract

- [ ] `--version` prints a version and exits `0`.
- [ ] Stable exit codes: `0` ok, `2` usage, `3` I/O, `4` internal. Preserve
      `--xml/--wanted/--params/--out/--stats`.
- [ ] Release build with `--locked`; reproducible profile (`lto`, `codegen-units=1`, `panic=abort`).
- [ ] Artifacts built for `win32-x64`, `linux-x64` (glibc), `linux-x64` (musl static).
- [ ] *(optional)* Artifact for `linux-arm64`.
- [ ] Each shipped artifact passes `--version` and one scan of the edge fixture in CI.
- [ ] Artifacts published under `bin/rust-scan/` with checksums; `RUST_SCAN_BIN` documented.
- [ ] No non-system runtime dependency in the shipped binaries (verify with `objdump`/`ldd`).

### B. Configuration

- [ ] `scanConfig.ts` parses and validates:
      `RUST_SCAN_MODE` (`off|shadow|auto`; `enforce` **rejected** → `off` + one warning),
      `RUST_SCAN_BIN`, `RUST_SCAN_MIN_MB_WINDOWS` (default 20),
      `RUST_SCAN_MIN_MB_LINUX` (default 2), `RUST_SCAN_MIN_MB` (optional cross-platform override),
      `RUST_SCAN_CONCURRENCY`, `RUST_SCAN_TIMEOUT_MS`, `RUST_SCAN_MAX_OUTPUT_MB`,
      `RUST_SCAN_HEALTH_TTL_MS`, `RUST_SCAN_LOG`.
- [ ] Threshold precedence documented and unit-tested:
      platform-specific → global override → built-in default.
- [ ] Invalid/negative values fall back to the default and log once.
- [ ] `RUST_SCAN_MODE` defaults to `off`; an unset environment changes no behaviour.
- [ ] No new dependency and no `package.json` change.

### C. Execution, safety and cleanup

- [ ] Deadline-aware semaphore (`RUST_SCAN_CONCURRENCY`), one per Node process.
- [ ] Timeout: kill, bounded wait for `close`, then fallback.
- [ ] Minimal child env; `windowsHide`; never `shell: true`.
- [ ] Health probe (`--version`) with TTL; circuit breaker closed/open/half-open.
- [ ] Replayable-source invariant enforced: Rust is never fed a non-replayable stream.
- [ ] Spool only when no path is available; no spool for path-backed scans.
- [ ] Validate-then-merge atomically; a failed result leaves the aggregate `DbLoad` untouched.
- [ ] `shadow` validates/compares but **never merges** the Rust result; it serves JS.
- [ ] Per-scan temp dir, `finally` cleanup, `fs.rm` retries, orphan sweeper, and never delete
      caller-owned paths.
- [ ] Structured log line per scan with reason codes; **no DN or parameter values logged**.

### D. Production seam

- [ ] `archive.ts`: pass `{ path?, bytes, openStream }` to the xml sink; path only when
      `stat.isFile()`; `openStream` documented single-use.
- [ ] `db.ts`: `DbSinks.xml` delegates to `scanEngine.scanXml`; keep `filesRead`, the empty-wanted
      drain, and `scanMdb` unchanged.
- [ ] `scanEngine.ts` implements exactly `off|shadow|auto` (no `enforce`).
- [ ] `xmlscan.ts`, `mem.ts`, `uploads.ts` unchanged.
- [ ] `RUST_SCAN_MODE=off` and the missing-binary case both produce byte-identical JS results.

### E. Required CI tests

All E1–E5 jobs are **blocking**. Run on **`windows-latest` x64 and `ubuntu-latest` x64**, with
**Node 22** (production Docker base) and **Node 24** (current dev/runtime). Reuse the POC harness.

**E0 — CI matrix (mandatory)**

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
- [ ] 7 real samples (`700`, `1800`, `2600`, `pci700`, `pci1800`, `pci2600`, `5g`) with
      convert-route-equivalent wanted/params — byte-identical canonical JSON.
- [ ] Edge cases: entities, self-closing `<p/>` and `<managedObject/>`, duplicate objects,
      single-quoted attributes, CDATA, surrounding whitespace, UTF-8, truncated body.
- [ ] Synthetic LTE small/medium/large **dense** and medium **sparse**; NR medium.
- [ ] Selected-params mode **and** all-params (`params -`) mode.
- [ ] Multi-file merge order: two XML files for the same DN → last-file-wins, matches JS.
- [ ] Empty wanted set → stream drained, nothing scanned, same as JS.
- [ ] Assert `scanned`, every object, every parameter map, and `cls`/`version` equal.

**E2 — Fallback fault injection (blocking)**
- [ ] Missing binary; non-executable binary; wrong-architecture (`ENOEXEC`).
- [ ] Forced non-zero exit; forced timeout; killed child.
- [ ] Truncated JSON; invalid JSON; missing/wrong-typed fields; duplicate DN; DN outside wanted;
      parameter outside `wantedParams`; output over the size cap.
- [ ] Concurrency queue timeout at cap 1; breaker opens after N failures and recovers after
      the TTL.
- [ ] For every case: request succeeds, result is byte-identical to JS, expected reason code is
      logged.

**E3 — Temp lifecycle**
- [ ] Cleanup after success, after JS fallback, and after timeout.
- [ ] Hard process kill → orphan sweeper removes the `netact-scan-*` dir.
- [ ] Windows open-handle race → `fs.rm` retries, eventually removed.
- [ ] Caller-owned upload path is never deleted.

**E4 — Shadow semantics**
- [ ] `shadow` response is byte-identical to `off` (JS served).
- [ ] Rust result is compared but not merged (no double count).
- [ ] Injected divergence logs `shadow_mismatch` (bounded diff) and still serves JS.

**E5 — Concurrency, memory, regressions**
- [ ] N parallel conversions at cap 1 and 2: no interleaved/mixed results.
- [ ] 195 MB and 487 MB dumps: peak memory within POC figures; no temp leftovers.
- [ ] `npm run typecheck`, `scripts/bench.ts`, `scripts/verify.ts`, `scripts/test-big.ts`,
      `scripts/test-mdb.ts` all pass.
- [ ] `scanMdb` and the inspect/fill consumers are unaffected.
- [ ] *(optional)* Nightly differential fuzz (random XML + random wanted/params vs JS) as an extra
      signal.

### F. Deployment prerequisites (**deploy** → shadow)

- [ ] Binary present at `RUST_SCAN_BIN`, executable by the runtime user (`node`), `--version` OK.
- [ ] glibc/musl and CPU architecture match the runtime image; build-time `--version` gate passes.
- [ ] `RUST_SCAN_MODE` unset/`off` at deploy time (shadow is a separate env flip).
- [ ] `NETACT_TMP_DIR` writable with headroom for the largest spool + wanted/params + result
      (size the volume; account for concurrent scans).
- [ ] Container memory sized for `RUST_SCAN_CONCURRENCY × peak` (≈55–128 MB/process) plus Node.
- [ ] Route budget (`maxDuration = 300`) leaves room for timeout + JS fallback; timeout tuned below it.
- [ ] Log collection captures the new `xml_scan` event; dashboards/alerts from §9.3 of the
      integration doc are configured.
- [ ] Rollback env (`RUST_SCAN_MODE=off`) known and rehearsed on one instance.
- [ ] Confirmed the JS fallback remains shipped and callable; no code path removes it.
- [ ] Ops runbook links: feature-flag flip, binary rollback, temp-dir cleanup, incident owner.

### G. Definition of done / promotion gates

- [ ] A–E complete; CI green on Windows and Linux (Node 22 and 24).
- [ ] Shadow parity: **zero canonical mismatches** over staging and the production sample window.
- [ ] Performance: p95 scan time improves, peak memory drops, no new 5xx, no temp orphans.
- [ ] Alerts quiet; fallback rate and reasons understood and documented.
- [ ] Rollback drill recorded; `RUST_SCAN_MODE=off` restored JS behaviour on a live instance.
- [ ] Review of this checklist recorded in §H before any production code change is authorised.

### H. Approval and sign-off

The signature record lives in **[`poc/IMPLEMENTATION-CHECKLIST.md`](./IMPLEMENTATION-CHECKLIST.md)
§H** (single source of truth — signatures are not duplicated here). The gate is:

- [ ] All A–G mandatory boxes checked, each with evidence (PR / CI run / drill note).
- [ ] CI matrix (§E.0) green on Windows and Linux, Node 22 and 24.
- [ ] Shadow parity evidence attached (zero mismatches; window and sample size stated).
- [ ] Rollback drill evidence attached.
- [ ] Document version and source revision recorded below.

**Decision** (tick exactly one)

- [ ] Approved for implementation
- [ ] Approved with conditions (record below)
- [ ] Not approved

Signing authorises the separate production change set only. It does **not** authorise enabling Rust;
activation still follows the §10 rollout (`shadow` first, canary `auto` only after §G).

### I. Optional improvements (not v1 blockers)

- [ ] *(optional)* `linux-arm64` artifact and CI row.
- [ ] *(optional)* Long-lived sidecar / napi process to remove per-request spawn overhead (revisit
      only if shadow data shows it matters).
- [ ] *(optional)* Compact/binary output protocol to replace JSON serialise + parse on very large
      dumps.
- [ ] *(optional)* Nightly differential fuzz (E5 optional item).
- [ ] *(optional)* Automated threshold tuning from shadow metrics (still applied via env, not code).
- [ ] *(optional)* `enforce` mode — explicitly deferred; out of scope for v1 and not to be implemented.

---

## 13. Risks and open decisions

- **Duplicate semantics.** Rust must track `xmlscan.ts` byte quirks forever. Mitigation: the CI
  parity harness is a release gate; any `xmlscan.ts` behaviour change requires re-running it.
- **Serialisation cost.** JSON output (`writeMs` ~83–193 ms on 195–487 MB) and Node `JSON.parse` are
  real overhead. Acceptable now; a compact/binary protocol is a possible Phase 3 optimisation, not a
  blocker.
- **Wanted-set size.** Writing up to ~150k DNs (~8 MB) per request adds tens of ms. Reusing one file
  per `loadDb` session mitigates it; a persistent sidecar could eliminate it later.
- **Windows spawn overhead** (~50–100 ms in the POC environment) makes Rust unattractive for small
  files there; the default threshold plus `off` default keep that out of the hot path.
- **Process-per-request vs sidecar.** v1 uses spawn-per-request (no linkage, simplest). If spawn
  overhead is measurable in production after shadow data, revisit a long-lived sidecar/napi — but
  that is a different, larger change.
- **Decided:** thresholds are **20 MB Windows / 2 MB Linux**, adjustable by env; re-tune only with
  shadow data.
- **Decided:** **`enforce` is out of scope for v1**; `auto` is the terminal state and JavaScript is
  always the fallback.
- **Decided:** `shadow` compares by re-running JS from the same path/spool (simple and exact); it
  never merges the Rust result.
- **Still open (not blocking):** whether a long-lived sidecar is worth it if spawn overhead is
  measurable in production, and whether a compact output protocol replaces JSON in a later phase.

---

## 14. One-line summary

Add one dispatcher at the `DbSinks.xml` seam in `db.ts`, feed it `{ path?, bytes, openStream }` from
`archive.ts`, and keep `parseXmlStream` as the always-available reference. `RUST_SCAN_MODE=off` by
default; the first activation is `shadow` (compare, always serve JS) at **20 MB Windows / 2 MB
Linux**, and only a zero-mismatch shadow window promotes to canary `auto`. `enforce` does not exist
in v1, so a broken or missing binary can only ever cost speed, never correctness.
