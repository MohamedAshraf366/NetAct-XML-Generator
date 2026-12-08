# `poc/` — Rust scan core POC

Standalone proof-of-concept for replacing the hot loop in `src/lib/xmlscan.ts` with a Rust binary.
See **[REPORT.md](./REPORT.md)** for results, ROI and Next.js/Docker notes,
**[PHASE2-INTEGRATION.md](./PHASE2-INTEGRATION.md)** for the production integration design, and
**[IMPLEMENTATION-CHECKLIST.md](./IMPLEMENTATION-CHECKLIST.md)** for the review/sign-off checklist.

Production `src/` is **not** modified and the JS implementation remains the reference/fallback.

## Layout

```
poc/
  rust-scan/          Rust crate (memchr only) -> rust-scan(.exe)
  js/
    run-js.ts         runs the unmodified production scanner on one file
    prep-samples.ts   builds wanted/params files from a sample CSV (convert-route equivalent)
    gen.ts            synthetic LTE/NR dumps + wanted/sparse/params sets
    common.ts         canonical JSON + equality diff
    bench.ts          runs both, checks equality, benchmarks, writes out/results.json
  data/               generated + edge datasets (git-ignored scratch; large)
  out/                canonical outputs + results.json
```

## Build

Any recent stable Rust works. The reference run used a portable
`stable-x86_64-pc-windows-gnu` toolchain + MinGW because this machine has no MSVC C++ workload;
substitute your normal toolchain.

```powershell
cd poc/rust-scan
cargo build --release
# -> target/release/rust-scan.exe
```

Linux/macOS: `cargo build --release` (for Alpine/Docker ship a `*-musl` static build).

## Run the benchmark / equality check

```powershell
cd <repo root>
node --import tsx poc/js/bench.ts          # full, generates lte-large (487 MB) on first run
node --import tsx poc/js/bench.ts --quick  # skip the 487 MB dataset
```

Output: a markdown table to stdout and `poc/out/results.json` (machine info, timings, memory,
`identical` per case). Each case also leaves `<name>.js.json` / `<name>.rust.json` canonical
outputs in `poc/out/` for inspection.

## One-off scan

```powershell
# reference JS
node --import tsx poc/js/run-js.ts --xml file.xml --wanted wanted.txt --params params.txt --out out.json

# Rust
poc/rust-scan/target/release/rust-scan.exe --xml file.xml --wanted wanted.txt --params params.txt --out out.json --stats
```

`--xml -` reads stdin (slower than a file path). `--params -` selects the fallback "keep every
parameter" mode. `--stats` prints scan/write ms and peak RSS to stderr.

## Notes

- Datasets under `poc/data/` are generated and large (~1.2 GB including `lte-large.xml`); delete
  them freely — `bench.ts` regenerates what it needs.
- The Rust binary intentionally mirrors `xmlscan.ts` byte semantics (not a real XML parser),
  including its quirks, so results can be compared byte-for-byte.
