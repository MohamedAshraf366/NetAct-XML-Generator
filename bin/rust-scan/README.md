# rust-scan binaries

Optional native XML scanner used by `src/lib/scanEngine.ts`. The application ships and runs
correctly with **no binary at all** — JavaScript (`src/lib/xmlscan.ts`) is always the fallback,
and the deployment default is `RUST_SCAN_MODE=off`.

Built binaries are local build artifacts (git-ignored). Sources live in `poc/rust-scan/`.

## Layout

The default lookup path is `<cwd>/bin/rust-scan/<platform>-<arch>/rust-scan[.exe]`, where
`<platform>` is Node's `process.platform` (`win32`, `linux`, `darwin`) and `<arch>` is
`process.arch` (`x64`, `arm64`). `RUST_SCAN_BIN` overrides the path entirely.

```
bin/rust-scan/
  README.md                <- this file
  win32-x64/rust-scan.exe  <- Windows x64 (built locally / in CI)
  linux-x64/rust-scan      <- Linux x64 glibc (Docker image, CI)
```

## Build

Requires a Rust toolchain (stable). Dependencies are locked (`Cargo.lock`).

```bash
cd poc/rust-scan
cargo build --release --locked
```

Then copy the artifact into place:

```bash
# Linux / macOS
mkdir -p ../../bin/rust-scan/linux-x64
cp target/release/rust-scan ../../bin/rust-scan/linux-x64/rust-scan
chmod 755 ../../bin/rust-scan/linux-x64/rust-scan
../../bin/rust-scan/linux-x64/rust-scan --version   # rust-scan 0.1.0
```

```powershell
# Windows (PowerShell)
New-Item -ItemType Directory -Force ../../bin/rust-scan/win32-x64
Copy-Item target/release/rust-scan.exe ../../bin/rust-scan/win32-x64/rust-scan.exe
bin\rust-scan\win32-x64\rust-scan.exe --version     # rust-scan 0.1.0  (exit 0)
```

Exit codes: `0` ok, `2` usage/bad arguments, `3` I/O failure.

## Docker & standalone

- The `Dockerfile` builds the binary in a `rust:1-slim` stage (`cargo build --release --locked`),
  copies it to `/app/bin/rust-scan/linux-x64/rust-scan`, sets
  `RUST_SCAN_BIN=/app/bin/rust-scan/linux-x64/rust-scan` and `RUST_SCAN_MODE=off`, and runs
  `rust-scan --version` at image build time so a libc/executable mismatch fails the build.
- Next.js standalone builds trace `bin/rust-scan/**/*` via `outputFileTracingIncludes`
  (`next.config.mjs`, key `/*`). Enable with `NETACT_STANDALONE=1 npm run build`; the binary
  must already exist under `bin/rust-scan/<platform>-<arch>/` at build time to be traced.

## Operating modes

`RUST_SCAN_MODE` is `off` (default, JavaScript only), `shadow` (run both, compare, serve
JavaScript) or `auto` (prefer Rust for large files, fall back to JavaScript on any doubt).
`enforce` is rejected in v1 and treated as `off`. See `src/lib/scanConfig.ts` for thresholds
(`RUST_SCAN_MIN_MB_WINDOWS` default 20, `RUST_SCAN_MIN_MB_LINUX` default 2) and limits.
