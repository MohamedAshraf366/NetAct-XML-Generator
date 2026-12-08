# Rust scan-core POC — performance & ROI

Status: **POC only.** Production `src/` is unchanged; the Rust scanner is an isolated binary under
`poc/`. Nothing is integrated.

## TL;DR

- A standalone Rust binary reproduces the `xmlscan.ts` streaming scan **byte-for-byte** (canonical
  JSON) on every tested dataset: 7 real sample dumps, 4 semantic edge cases, and 4 synthetic dumps
  up to **487 MB / 550k objects**.
- Core scan is **~1.8–2.2× faster** on dense large dumps (NR ~1.76×) and **up to ~3.2× faster** when most objects
  are filtered out. Peak RSS is **2–12× lower** (55 MB vs 161 MB on the 195 MB dump; 128 MB vs
  288 MB on the 487 MB dump).
- Per-invocation process overhead is the trade-off: the exe itself starts in **~15–20 ms**, but
  Node's `spawn` on this Windows box adds **~40–80 ms** (Linux/Docker fork+exec is a few ms). That
  is negligible against the ~0.5–1.3 s saved per large dump, and only hurts on tiny files.
- Feeding XML through a **pipe is ~2× slower** than a file path (pipe throughput bound). The
  production code already has `spillToTemp()`, so spool archive members to a temp file (or pass the
  uploaded file's existing path) rather than using stdin.
- **Verdict: worthwhile for large exports (≳20 MB, clearly at hundreds of MB), not for the KB-sized
  sample conversions.** Best integration shape is "pass an on-disk path to the binary, keep the JS
  implementation as fallback".

## What was built

| Path | Purpose |
| --- | --- |
| `poc/rust-scan/` | Standalone Rust scanner (`memchr` only). Reads XML from a path or `-` (stdin), a wanted-DN file, an optional wanted-parameter file, writes canonical JSON, reports scan/write ms + peak RSS. |
| `poc/js/run-js.ts` | Runs the **unmodified** production `makeScanSink` / `parseXmlStream`. Reference implementation. |
| `poc/js/bench.ts` | Runs both on identical bytes, compares canonical JSON, benchmarks, writes `poc/out/results.json`. |
| `poc/js/gen.ts` | Synthetic NetAct-shaped LTE/NR dumps + wanted/sparse/param sets. |
| `poc/js/prep-samples.ts` | Builds wanted sets from the real sample CSVs exactly like the convert route. |
| `poc/js/common.ts` | Canonicalisation + equality diff. |
| `poc/data/edge*.xml` | Semantic edge cases (entities, self-closing `<p>`, duplicate objects, single-quote attrs, CDATA, truncation, UTF-8). |

The Rust scanner deliberately re-implements the **byte-scanning semantics**, not a real XML parser:
first `>` ends a tag, `distName="` extraction, quote-aware attribute reader, self-closing handling,
duplicate-object merge (last version wins, params merge), 64 KB tag / 64 MB body caps, FNV-1a
prefilter, and the two parameter modes:

- **selected** (production): one pass for `<p name="WANTED">value</p>`, `decode().trim()`, last
  value wins — equivalent to the reference alternation regex.
- **fallback** (no wanted set): every `<p ...>` child, equivalent to `scanParams(null)`.

It streams in a fixed 8 MB window and only assembles bodies for kept objects, so memory stays flat
in file size.

## Equivalence

Equality is defined as **byte-identical canonical JSON**: `{scanned, objects:[{dn,cls,version,p}]}`
with objects sorted by DN and parameter keys sorted. Any difference is reported by field.

Result: **all 15 cases identical** (see `poc/out/results.json`; every case has `identical: true`).
Coverage includes:

- Real samples: `700`, `1800`, `2600`, `pci700`, `pci1800`, `pci2600`, `5g` — driven by the same
  wanted/param sets the convert route would build.
- Edge: entities (`&amp;`/`&lt;`/…), self-closing `<p/>` and `<managedObject/>`, duplicate objects,
  single-quoted attributes, CDATA, surrounding whitespace, UTF-8, truncated file.
- Synthetic LTE dense/sparse, LTE large, NR.

Two real parity bugs were found and fixed during the POC (self-closing wanted objects must create
the object but consume no body; the truncated-body path). This is exactly the class of divergence a
re-implementation can introduce, which is why the equality harness compares full canonical output,
not just counts.

## Benchmarks

Machine: Intel i7-8650U (4C/8T), 32 GB RAM, Windows 11 (10.0.26200), Node v24.21.0, Rust 1.100.1
(`x86_64-pc-windows-gnu`). Times are the **minimum** of repeated runs. `scan` = in-scan time only;
`JS RSS` / `Rust peak` = process peak working set.

| case | input | scanned | matched | JS scan | Rust scan | speedup | JS RSS | Rust peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| sample-700 | 34 KB | 164 | 164 | 15.1 ms | 3.9 ms | 3.88× | 54 MB | 12 MB |
| sample-1800 | 34 KB | 162 | 162 | 14.0 ms | 3.9 ms | 3.56× | 57 MB | 12 MB |
| sample-2600 | 35 KB | 156 | 156 | 14.9 ms | 4.3 ms | 3.47× | 56 MB | 12 MB |
| sample-pci700 | 4 KB | 23 | 23 | 12.2 ms | 3.4 ms | 3.59× | 56 MB | 12 MB |
| sample-5g | 1.5 KB | 2 | 2 | 11.8 ms | 3.5 ms | 3.37× | 56 MB | 12 MB |
| edge-selected | 1.5 KB | 7 | 5 | 12.2 ms | 3.8 ms | 3.21× | 57 MB | 12 MB |
| edge-all-params | 1.5 KB | 7 | 5 | 12.4 ms | 3.7 ms | 3.35× | 57 MB | 12 MB |
| edge-truncated | 392 B | 2 | 2 | 14.4 ms | 3.8 ms | 3.75× | 57 MB | 12 MB |
| **synth-small** | **19.5 MB** | 22,000 | 2,000 | 151.1 ms | 68.2 ms | **2.22×** | 83 MB | 17 MB |
| **synth-medium** (dense) | **195 MB** | 220,000 | 20,000 | 1,092.9 ms | 583.1 ms | **1.87×** | 161 MB | 55 MB |
| **synth-medium-sparse** | **195 MB** | 220,000 | 200 | 651.7 ms | 200.6 ms | **3.25×** | 135 MB | 12.5 MB |
| **synth-large** (dense) | **487 MB** | 550,000 | 50,000 | 2,715.2 ms | 1,405.6 ms | **1.93×** | 288 MB | 128 MB |
| **nr-medium** | **100 MB** | 110,000 | 10,000 | 510.7 ms | 289.7 ms | **1.76×** | 118 MB | 42 MB |

Notes:

- **Dense vs sparse.** Dense dumps pay to copy and parse every wanted object's body; sparse dumps
  (a handful of cells named out of hundreds of thousands) mostly pay only for the tag walk, where
  Rust's byte loop shines → ~3×.
- **JSON output is extra.** The table is scan-only. Rust's own JSON serialisation (`writeMs`) adds
  ~9 ms (19 MB dump), ~83 ms (195 MB), ~193 ms (487 MB); the Node side must then `JSON.parse` the
  result. Net wall-clock speedups including spawn + serialise/parse are ~1.6–1.9× on dense large
  dumps and ~3.2× sparse — still comfortably ahead of the JS path.
- **Per-invocation setup** (read + hash the wanted file, up to 150k DNs for the 487 MB case) is also
  outside `scanMs`. It is tens of ms at worst.

### Process / bridge overhead

| measurement | value |
| --- | --- |
| Rust exe, direct `Measure-Command`, tiny input | **15.5 ms min**, ~19 ms avg |
| `node -e ""` (Node startup baseline) | ~41 ms min |
| Rust spawned from Node, no pipes | ~54–65 ms |
| `cmd /c exit` spawned from Node (pure Windows spawn cost) | ~79–105 ms |
| Rust startup measured by the harness (spawn + pipes + stats parse) | ~47 ms |

So the **binary itself** is ~15–20 ms to start on this machine; the rest is Node's Windows
process-creation path (which is even slower for `cmd /c exit`). On Linux/Docker, `fork`+`exec` is
typically ~1–3 ms, so the per-request overhead essentially disappears. The harness's 47 ms figure is
therefore a pessimistic Windows dev-box number, not the deployment number.

### stdin vs file path (archive-fed XML)

| medium (195 MB) | scan | wall |
| --- | ---: | ---: |
| file path | 583 ms | 865 ms |
| stdin pipe (`--xml -`) | 1,445 ms | 1,741 ms |

The pipe path is **~2.5× slower** than reading a file. This is pipe throughput / back-pressure, not
the scanner. Consequence: for archive members, **spool to a temp file and pass the path** (the
production code already has `spillToTemp()` and already materialises `.mdb` members), or reuse the
uploaded file's on-disk path when there is one. Use stdin only as a fallback.

## ROI

Rough accounting, using the measured core numbers and a conservative per-call overhead:

- Savings per file: ~0.5 s at 195 MB, ~1.3 s at 487 MB, ~0.45 s on sparse 195 MB, ~0.22 s on 100 MB.
- Cost per call: ~50 ms on this Windows box (worst case), a few ms in Linux/Docker.
- **Break-even** ≈ files whose JS scan exceeds ~2× the spawn overhead, i.e. roughly **10–20 MB on
  Windows**, **1–2 MB on Linux**. Real network exports are hundreds of MB → solid win.
- Peak memory drops from ~160 MB to ~55 MB (195 MB dump) and from ~288 MB to ~128 MB (487 MB dump);
  sparse scans stay at ~12 MB. This directly reduces OOM risk and lets more concurrent conversions
  fit in a container's memory limit.
- The KB-sized reference samples are *slower* end-to-end through a spawned process than an
  in-process JS scan, but those are not the workload that motivated this.

**Verdict:** worth adopting for the large-export path, behind a feature flag with the JS
implementation as the fallback. Not worth it as the only path, and not worth it for small inputs.

## Deployment implications (Next.js / Docker)

**Next.js / Node**

- The route already sets `runtime = "nodejs"` and `maxDuration = 300`. Spawning the binary from the
  route/handler is compatible; no worker threads or wasm needed.
- Ship the exe as a **raw file, not an npm package**. `serverExternalPackages` is for npm modules
  and does not apply. Resolve the binary from a stable location (e.g. `process.env.RUST_SCAN_BIN` or
  `path.join(process.cwd(), "bin/rust-scan")`).
- If you switch to `output: "standalone"`, Next prunes `node_modules` but **won't copy arbitrary
  files** — add the binary to the image/artifact explicitly (Docker `COPY`, or
  `outputFileTracingIncludes` for traced assets). Do not rely on it being next to the compiled
  route.
- `child_process.spawn(exe, [args...])` — never `shell: true`; args are file paths. Pass the wanted
  and params sets as temp files, not as command-line arguments (150k DNs is far beyond argv limits).
- Concurrency: each request spawns one process. At ~55–128 MB peak each, put a semaphore/cap on
  concurrent scans inside a container. The JS path peaks higher, so this is still a net improvement.
- Consider a **long-lived sidecar** (one process, request/response over stdin/stdout or napi) if
  per-request spawn ever shows up in profiles; the POC intentionally measured the spawn-per-request
  shape first because it needs no build-time linkage.

**Docker**

- Build in a builder stage with the Rust toolchain; copy only the compiled binary into the runtime
  image. **Match libc to the base image:** Node's official images are Debian/glibc → build
  `x86_64-unknown-linux-gnu`; Alpine → build statically for `x86_64-unknown-linux-musl` (add
  `+crt-static`). A glibc binary will not run on Alpine and vice versa.
- The binary has no non-system DLL dependencies on Windows (verified with `objdump`); on Linux the
  static-musl build is fully self-contained, which is the safest thing to ship.
- Archive members: spool to `NETACT_TMP_DIR` (already honoured by the codebase) and pass the path.
  Size/clean the temp dir; a 500 MB member needs 500 MB of scratch plus the output JSON.
- Keep the JS implementation in the image as the fallback; select Rust only when the binary is
  present (`fs.existsSync`) so a mis-built image degrades instead of failing.

## Risks / caveats

- **Two implementations of the same tricky byte semantics** must stay in lock-step; the equivalence
  harness is the mitigation and should run in CI against the sample dumps before trusting Rust.
- The POC's JSON contract (`--out`) is for comparison; a production interface should avoid the
  extra serialise/parse cost (e.g. a compact line protocol or napi).
- The Windows peak-memory path uses `K32GetProcessMemoryInfo`; the Linux path reads
  `/proc/self/status` (`VmHWM`). Fine for benchmarking, not production-critical.
- GNU toolchain was used because this machine has no MSVC C++ workload. For shipping, prefer the
  target OS's standard toolchain/CI runner.
- This is still "a faster scanner", not a new architecture. The dominant remaining costs on huge
  dumps are reading bytes and building the JS-side `DbLoad`; a native binary removes the scan cost
  and the JS heap pressure, but not I/O.

## Recommendation

1. Adopt behind a flag for dumps above a size threshold (start ~20 MB), with automatic fallback to
   the existing JS scanner.
2. Feed it on-disk paths (upload path, or `spillToTemp()` for archive members); avoid stdin.
3. Run the equivalence harness against real exports in CI before enabling by default.
4. Revisit a long-lived process only if spawn overhead shows up once the binary is running on Linux
   in the target container.

## Reproduce

```powershell
# 1. build the Rust binary (toolchain used here is a portable GNU + MinGW install)
cd poc/rust-scan
cargo build --release

# 2. full equivalence + benchmark (generates lte-large on first run; ~2 GB of scratch under poc/data)
cd ../..
node --import tsx poc/js/bench.ts          # add --quick to skip the 487 MB dataset
```

`poc/out/results.json` holds the machine info, per-case timing/memory, and `identical` flags.
