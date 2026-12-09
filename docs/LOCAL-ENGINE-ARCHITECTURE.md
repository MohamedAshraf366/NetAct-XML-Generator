# Local Rust Engine — Architecture

## Goal and non-goals

Move heavy local file processing off cloud hosts and onto the user's own Windows
computer, while the website remains hosted on Vercel and the existing
JavaScript implementation stays available as the guaranteed fallback.

Non-goals for this iteration: replacing the MDB writer, changing any existing
API contract, or making the engine a network service. The engine is
**experimental**; `/capabilities` is the single source of truth for what it can
do, and the website's Automatic mode falls back whenever the engine is absent,
unpaired, too old, or lacks the requested operation.

## Existing pipeline (unchanged, still the fallback)

```text
/fill (local/Docker):  browser chunks ─▶ /api/upload ─▶ /api/fill ─▶ fillJobs
  └─ prepare: .gz/.rar unpacked to temp XML (native unrar stream / zlib)
  └─ fill.ts: buildFillSchema (mdb-reader reads IMPORT_* tables) +
              XML row production (JS workers) ──H/R lines──▶ Java Jackcess (MdbFill)
  └─ yazl ZIP ─▶ /api/fill/download

/fill (Vercel):        browser ─direct─▶ private Blob ─presigned─▶ Docker backend (same fillJobs)
```

## Engine architecture (`local-engine/`)

```text
netact-engine.exe
├─ config.rs     env config, data dir (%LOCALAPPDATA%\NetActEngine), token file,
│                CORS origins, allowed roots (canonicalized)
├─ server.rs     axum router on 127.0.0.1 only; CORS allowlist + Chrome
│                Private-Network-Access preflight; manual body limits
├─ auth.rs       pairing-token check (constant-time) for job endpoints
├─ jobs.rs       job manager: private dir per job, ≤2 concurrent worker threads,
│                atomic progress, cooperative cancel, TTL sweep + delete
├─ archive.rs    magic-byte sniffing; streaming gzip; RAR via system UnRAR
│                (list → first .xml member → capped stream to fixed temp name)
├─ scan.rs       streaming scanner ported from poc/rust-scan (proven parity
│                with src/lib/xmlscan.ts), + capture-all + cancel/progress
└─ main.rs       serve / token / rotate-token / scan CLI
```

Security invariants: loopback-only bind (a non-loopback bind is never
attempted — the bind address is hard-coded); token on every job endpoint;
JSON path-mode confined to canonicalized allowed roots; uploads staged into
the job's own temp dir with byte caps; results served from a fixed filename
inside the job dir; no shell execution (UnRAR is invoked with an argv array
and validated member names); error messages never contain the token.

## Browser ↔ engine communication

The site is HTTPS (Vercel) and the engine is `http://127.0.0.1:3717`. Three
browser mechanisms matter:

1. **Mixed content / secure contexts.** Loopback addresses are treated as
   trustworthy by Chrome/Firefox/Edge, so an HTTPS page may `fetch`
   `http://127.0.0.1` — a non-loopback `http://` target would be blocked.
2. **CORS.** The engine answers with an allowlist (`NETACT_ENGINE_ORIGINS`):
   exact origins plus `https://*.vercel.app` by default (production alias +
   previews). The token header requires preflight approval
   (`Access-Control-Allow-Headers: x-netact-engine-token`).
3. **Private Network Access (PNA, Chrome).** A public-origin page fetching a
   private/loopback target triggers a preflight carrying
   `Access-Control-Request-Private-Network: true`; the engine replies
   `Access-Control-Allow-Private-Network: true` **only** for allowlisted
   origins (tower-http `allow_private_network(true)` in the CORS layer).
   Firefox does not (yet) enforce PNA the same way; the CORS+token rules are
   identical either way.

This browser matrix is implemented and unit/integration tested at the HTTP
level; a real-browser end-to-end check is still outstanding (see REPORT.md).

### Pairing and recovery

The engine generates a 256-bit random token on first start
(`%LOCALAPPDATA%\NetActEngine\token.txt`, per-user directory). The user runs
`netact-engine token` (or reads that file), pastes it once into the website's
panel, and the site keeps it in `sessionStorage` (tab-scoped, never in the
frontend bundle/env, never persisted server-side). Recovery: re-run
`netact-engine token`; rotate with `netact-engine rotate-token` and re-pair.
Lost/stolen token ⇒ anyone with it can submit jobs to the loopback service
from that machine only — rotate to revoke.

## File handoff decision

Browser `<input type=file>` exposes a `File` object, never a filesystem path,
so the website cannot hand the engine a path. Options considered:

- **(Chosen) Browser uploads the file bytes straight to the loopback engine**
  (multipart streaming to the job temp dir with size caps). Bytes travel only
  browser → 127.0.0.1 on the user's machine (fast, no Vercel transit), works in
  every browser, and needs no native dialogs. This is the `/fill` panel's
  "Scan locally" flow and the intended path for a future Rust fill.
- **Engine-side native file picker** (`rfd` dialog): rejected for now — the
  engine is a headless console service; a dialog couples job creation to GUI
  interaction with a separate window and is hard to test/automate.
- **JSON `inputPath` mode**: kept for local tools/tests/scripting on the same
  machine, confined to canonicalized allowed roots. The website cannot use it
  (it has no real paths), which is by design.

## Why fill is not in Rust yet (and the port plan)

A faithful Rust fill needs three pieces:

1. **Template schema read** — `IMPORT_CLASS_FILTER`, `IMPORT_LIST_MAPPING`,
   `IMPORT_PARAMETER_FILTER` rows plus table/column metadata from the template
   MDB (`src/lib/fill.ts: buildFillSchema`, today via `mdb-reader`). Rust has
   no mature, proven Jet/MDB reader we could adopt blindly; writing one is out
   of proportion for this iteration.
2. **Row production** — port `fillDatabase`'s sink: parent rows, child lists,
   flattened lists/params, same-distName block tables, meta columns, typed
   value conversion and the H/R escaping protocol.
3. **MDB writer** — keep the existing Java Jackcess helper (`MdbFill.java`),
   spawned by the engine with the identical H/R/stdin protocol. This retains
   a Java 17 runtime requirement for fill only, documented honestly.

Plan when resumed: (a) add a tiny read-only Jackcess schema-dump mode (new
Java file, existing classes untouched) emitting the filter tables + column
metadata as JSON; (b) port schema compilation + row production to Rust behind
`fillSupported: false` until parity passes; (c) equivalence-test against the
JS pipeline on synthetic templates first, then a genuine NetAct template;
(d) only then flip the capability and the website's Local mode. Until then
Automatic/Cloud are the fill paths and nothing regresses.

## Deployment split

- **Vercel**: Next.js site (unchanged contracts). Optional
  `NEXT_PUBLIC_LOCAL_ENGINE_URL` if the engine port differs from 3717.
- **User machine**: `netact-engine.exe` + `scripts/*.ps1`; data under
  `%LOCALAPPDATA%\NetActEngine` (token, jobs temp, logs, pid). No installer is
  built yet — distribution is copy-the-exe + scripts (see engine README).
- **Engine offline**: health probe fails fast; Automatic behaves exactly as
  before (local JS chunks on a self-hosted site, or the Blob remote backend on
  Vercel). Nothing queues or silently retries against Vercel.
- **Updates**: replace the exe, restart; token file and data dir persist.
  The website checks `version`/`capabilities` on every visit — bump the
  capability flags, never the probe contract.
- **macOS/Linux**: not validated. The code is portable by structure
  (temp-dir data fallback, `/proc` peak-memory branch, UnRAR PATH lookup);
  Windows is the only verified target today.

## Tracing the workload

For a scan job the engine does: sniff (magic) → [rar: extract first XML member
to temp] → streaming scan (8 MiB chunks, bodies only for kept objects, ≤64 MiB
per object) → canonical JSON written incrementally → serves the result file.
Peak memory tracks the kept-objects map (merge semantics require it) plus
fixed buffers — measured 112 MB peak for the 510 MB export in benchmarks.
