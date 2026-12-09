# NetAct Local Engine (experimental)

A standalone Rust program that runs **on the user's own Windows computer** and does heavy
file processing locally, over a secure loopback-only HTTP API. The website stays on Vercel;
large files never need to pass through Vercel to reach this engine — the browser sends them
directly to `127.0.0.1`.

> **Status: experimental.** The streaming XML **scan** operation is implemented in Rust and
> verified equivalent to the JavaScript reference scanner. The MDB **fill** writer is *not*
> yet implemented in Rust (`fillSupported: false` in `/capabilities`); dump creation keeps
> using the existing JavaScript + Java Jackcess pipeline. See `REPORT.md` for the evidence
> and `../docs/LOCAL-ENGINE-ARCHITECTURE.md` for the design and the fill port plan.

## What it does today

| Operation | Supported | Inputs | Output |
|---|---|---|---|
| `scan` | ✅ (Rust, streaming) | `.xml`, `.xml.gz`/`.gz` (native gzip), `.rar` (via system UnRAR when present) | Canonical JSON `{scanned, objects:[{dn, cls, version, p}]}` |
| `fill` (MDB dump) | ❌ reported unsupported | — | Use Automatic/Cloud processing in the website |

The scanner preserves the reference semantics of `src/lib/xmlscan.ts`: one-pass streaming,
duplicate-object merge (last value wins), self-closing objects, selected-parameter mode
with all-parameter fallback, entity decoding order, and the 64 KiB tag / 64 MiB body limits.

## Quick start (Windows, no Rust install needed for end users)

You need: the release executable `netact-engine.exe` and the scripts in `scripts/`
(or build them below). No Node.js is required by the engine itself. Java is **not** required
for the scan operation. RAR input additionally needs WinRAR/UnRAR on the machine
(detected automatically; otherwise `.rar` inputs are reported unsupported).

```powershell
# from local-engine\  (installed layout: put netact-engine.exe next to the scripts)
powershell -ExecutionPolicy Bypass -File .\scripts\start-engine.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\health-check.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\stop-engine.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\diagnose.ps1   # versions, UnRAR, port, disk
```

Pairing (one time): the engine generates a random token on first start, stored at
`%LOCALAPPDATA%\NetActEngine\token.txt`. Show it with:

```powershell
.\netact-engine.exe token
```

Paste it once into the website's **Local Rust Engine** panel on `/fill` ("Pair"). It is kept
only in that browser tab's `sessionStorage`. Rotate it any time with
`netact-engine.exe rotate-token` (the website will then ask for the new token). To recover a
lost token, just run `netact-engine token` again — it prints the current one.

## Build from source (contributors)

Requires a Rust toolchain (Windows GNU target works; this repo was built with Rust 1.100.1
GNU installed under `D:\rustup`/`D:\cargo` to keep C: free) plus portable MinGW-w64
on `PATH` for `dlltool.exe` (needed by `windows-sys` on the GNU target):

```powershell
$env:RUSTUP_HOME = "D:\rustup"; $env:CARGO_HOME = "D:\cargo"
$env:PATH = "D:\mingw-extract\mingw64\bin;D:\cargo\bin;$env:PATH"
cargo build --release   # -> target\release\netact-engine.exe (~1.6 MB)
cargo test              # unit + HTTP integration tests
```

End users do **not** need Rust or MinGW — only the built `.exe`.

## HTTP API (loopback only)

Binds `127.0.0.1` exclusively (default port 3717, falling back to the next free ports).
All job endpoints require the pairing token header `x-netact-engine-token: <token>`
(or `Authorization: Bearer <token>`). `/health` and `/capabilities` are open (no data exposed).

| Endpoint | Auth | Description |
|---|---|---|
| `GET /health` | – | `{ok, name, version, platform, operations, fillSupported}` |
| `GET /capabilities` | – | Honest operation/format support + limits |
| `POST /jobs` | token | Start a job. Either multipart (`operation`, `file`, optional JSON `distNames`/`params`) or JSON `{operation, inputPath, distNames?, params?}` for files under allowed roots. Returns `202 {id, ...}` |
| `GET /jobs/:id` | token | State, stage, progress %, bytes read/total, scanned/matched, elapsed, error |
| `POST /jobs/:id/cancel` | token | Cooperative cancellation (queued/downloading/scanning jobs) |
| `GET /jobs/:id/result` | token | Download the finished result file (scan JSON) |
| `DELETE /jobs/:id` | token | Delete a finished job and its temp files |

`fill` job creation returns `422` with an explanation until the Rust fill writer lands.

### Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `NETACT_ENGINE_HOME` | `%LOCALAPPDATA%\NetActEngine` | Data dir (token, job temp dirs, pid file, logs) |
| `NETACT_ENGINE_PORT` | `3717` | Preferred loopback port (tries the next 20 if busy) |
| `NETACT_ENGINE_ORIGINS` | `http://localhost:3000`, `http://127.0.0.1:3000`, `https://*.vercel.app` | `;`-separated CORS origin allowlist (`https://*.vercel.app` = any Vercel subdomain) |
| `NETACT_ENGINE_ALLOWED_ROOTS` | `%USERPROFILE%\Downloads;Documents;Desktop` + engine jobs dir | `;`-separated roots the JSON `inputPath` mode may read |
| `NETACT_ENGINE_MAX_UPLOAD_MB` | `8192` | Upload/input size cap |
| `NETACT_ENGINE_MAX_EXTRACT_MB` | `8192` | RAR extraction cap |
| `NETACT_ENGINE_JOB_TTL_HOURS` | `24` | Finished-job/temp retention before sweep |
| `NETACT_UNRAR_PATH` | auto-detect | Explicit UnRAR.exe path |

## Security model

- Loopback-only listener; token required for every job endpoint; constant-time token compare.
- Strict CORS origin allowlist + Chrome Private-Network-Access preflight approval for
  allowlisted origins only.
- Path mode is confined to canonicalized allowed roots; uploads are staged into the job's
  own temp directory; result downloads serve a fixed file name inside the job directory.
  There is no directory browsing and no arbitrary file read.
- RAR member names are validated (no traversal/absolute/option-like names) and extraction
  writes to a fixed temp name under a byte cap; the member name is passed as a single
  argv entry (no shell).
- Request/body limits everywhere; the token is never logged or returned by the API.

## Tests and benchmarks

From the repository root:

```bash
npm run test:local-engine   # JS reference vs Rust engine over HTTP (samples, poc/data, gzip, RAR, multipart, auth, cancel)
cargo test                  # in local-engine/: scanner unit tests + raw-HTTP integration test
npm run bench:engine        # JS vs Rust CLI vs Rust HTTP; writes benchmarks/results.json
```

## Uninstall

Stop the engine (`scripts\stop-engine.ps1`), delete the `netact-engine.exe` + scripts folder,
and delete the data directory (`%LOCALAPPDATA%\NetActEngine`) to remove the token and temp jobs.
