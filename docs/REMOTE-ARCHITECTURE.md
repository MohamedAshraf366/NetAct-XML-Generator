# Remote /fill deployment: Vercel frontend + Docker backend

This deployment fixes the Vercel `413 FUNCTION_PAYLOAD_TOO_LARGE` failure for the **Create
dump** (`/fill`) workflow. File bytes never enter a Vercel Function:

```text
Browser ── direct upload ──────────────▶ private Vercel Blob
Browser ── small JSON (ticket/status) ─▶ Vercel /api/remote/*
Vercel  ── HMAC-signed JSON only ──────▶ Docker backend /api/backend/v1/*
Backend ── presigned GET (inputs) ─────▶ private Vercel Blob
Backend ── presigned PUT (result ZIP) ─▶ private Vercel Blob
Browser ── short-lived presigned GET ──▶ private Vercel Blob   (download)
```

The browser uploads the RAR/XML export and the `.mdb` template **directly to private Vercel
Blob**. The Vercel Functions only exchange tickets/status JSON and mint short-lived presigned
URLs. The Docker backend on a VPS downloads the inputs from presigned URLs, runs the existing
Java 17 / Jackcess fill (`createFillJob`), streams the resulting ZIP to a presigned PUT URL,
then deletes the Blob inputs. The finished download is a ZIP containing the `.mdb` — the same
output the local flow already produced; there is no RAR output conversion.

> Scope note: this split applies to `/fill`. The change-plan workflow (`/create-xml`, inspect/
> convert of database uploads) remains a local/Docker-only flow and is not suitable for Vercel
> Functions with large databases. `RUST_SCAN_MODE=off` remains the production default and the
> XML scanner is unchanged.

## 1. Create the private Vercel Blob store

1. In the Vercel project go to **Storage → Create Database → Blob**.
2. Create/select a **private** Blob store and connect it to this project (Production; also
   Preview if you use preview deployments).
3. Confirm `BLOB_READ_WRITE_TOKEN` is present in the project's environment variables.
   - The token stays in Vercel's server environment only. It is required by the frontend for
     client-upload token exchange (`/api/remote/blob`) and for minting presigned URLs.
   - **Never** put it in the backend container, in browser code, or in any `NEXT_PUBLIC_*`
     variable. The backend receives only short-lived, single-object presigned URLs.
4. Deploy the frontend only after step 3 (below), so the token exists at runtime.

Objects are created under app-scoped prefixes:

- inputs: `netact/tmp/<upload-id>/(xml|template)-<name>` (upload TTL, default 1 day)
- results: `netact/results/<job-id>/<name>.zip` (result TTL, default 7 days)

## 2. Backend VPS (Docker)

Point a dedicated subdomain (for example `backend.example.com`) at the VPS and terminate
HTTPS there (the example `deploy/Caddyfile.example` proxies to the loopback-only app port).

```bash
git clone <your-repo-url> netact-backend
cd netact-backend
cp deploy/backend.env.example deploy/backend.env
# Edit deploy/backend.env: set NETACT_BACKEND_SECRET (see secret generation below).

docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
curl -fsS https://backend.example.com/api/backend/health
# -> {"ok":true,"role":"backend"}
```

Install/reload Caddy with the site from `deploy/Caddyfile.example` (adjust the host name).
Keep ports 80/443 (HTTPS) and SSH open; the app itself binds `127.0.0.1:3000` only.
Synchronise the VPS clock (NTP): signed requests allow 5 minutes of skew by default.

Generate secrets (at least 32 characters; 64 hex characters shown):

```bash
openssl rand -hex 32
# or: node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Disk sizing for `NETACT_TMP_DIR` (the `/data/tmp` volume): during a job the backend holds the
downloaded inputs, the unpacked XML (for `.gz`/`.rar`), a working copy of the template/MDB
and the final ZIP. Provision roughly **unpacked XML + 2 × finished dump + headroom** — for a
3.3 GB XML producing a 1.3 GB dump, keep well over 8 GB free.

## 3. Vercel frontend environment variables

Set these on the Vercel project (Production; Preview too if previews must run `/fill`), then
redeploy. A ready-to-copy list is in `.env.example`.

| Variable | Required | Meaning |
|----------|----------|---------|
| `NETACT_REMOTE` | **yes** | `1` — enables the Blob/remote `/fill` flow and disables the local `/api/fill` routes on this deployment |
| `NETACT_BACKEND_URL` | **yes** | Public HTTPS root of the backend, e.g. `https://backend.example.com` (no path/credentials) |
| `NETACT_BACKEND_SECRET` | **yes** | Shared HMAC secret (≥ 32 chars); must match the backend exactly |
| `BLOB_READ_WRITE_TOKEN` | **yes** | From the connected private Blob store (added automatically by Vercel) |
| `NETACT_ROLE` | recommended | `frontend` on Vercel (backend routes also refuse to run without `NETACT_ROLE=backend`) |
| `NETACT_UPLOAD_TICKET_SECRET` | optional | Distinct upload-ticket HMAC secret (≥ 32 chars). If unset, the backend secret is used. All Vercel instances must share it. |

Backend-only variables (in `deploy/backend.env` on the VPS):

| Variable | Required | Meaning |
|----------|----------|---------|
| `NETACT_ROLE` | **yes** | `backend` — enables the signed `/api/backend/v1/*` routes only in this process |
| `NETACT_BACKEND_SECRET` | **yes** | Same value as on Vercel |
| `NETACT_TMP_DIR` | recommended | Scratch volume, e.g. `/data/tmp` in `../deploy/docker-compose.yml` |
| `RUST_SCAN_MODE` | recommended | `off` (production default; do not enable for this rollout) |

Do not set `NETACT_REMOTE=1` on the backend container.

## 4. Limits and TTLs (optional tuning)

Set the same limit values on both sides — the frontend enforces them at ticket/head time and
the backend re-enforces them on the job payload and during transfer.

| Variable | Default |
|----------|---------|
| `NETACT_REMOTE_MAX_XML_MB` | `4096` |
| `NETACT_REMOTE_MAX_TEMPLATE_MB` | `2048` |
| `NETACT_REMOTE_MAX_RESULT_MB` | `16384` |
| `NETACT_REMOTE_INPUT_URL_TTL_MINUTES` | `60` (presigned GETs for inputs) |
| `NETACT_REMOTE_RESULT_URL_TTL_HOURS` | `6` (presigned PUT for the result + input DELETEs) |
| `NETACT_REMOTE_DOWNLOAD_URL_TTL_MINUTES` | `15` (presigned GET handed to the browser; refreshed on click while the page is open) |
| `NETACT_REMOTE_UPLOAD_TICKET_TTL_HOURS` | `2` (also caps the Blob client-upload token lifetime) |
| `NETACT_REMOTE_UPLOAD_TTL_DAYS` | `1` (automatic Blob expiry for inputs) |
| `NETACT_REMOTE_RESULT_TTL_DAYS` | `7` (automatic Blob expiry for results) |
| `NETACT_REMOTE_SWEEP_UPLOADS_AFTER_HOURS` | `24` (opportunistic sweep of abandoned uploads) |
| `NETACT_BACKEND_MAX_CLOCK_SKEW_SECONDS` | `300` |
| `NETACT_REMOTE_DOWNLOAD_TIMEOUT_MINUTES` / `NETACT_REMOTE_UPLOAD_TIMEOUT_MINUTES` | `30` / `60` |
| `NETACT_REMOTE_JOB_TTL_HOURS` | `12` (in-memory job records + temp dirs) |

`NETACT_REMOTE_ALLOWED_HOSTS` defaults to `vercel-storage.com,vercel.com`: presigned GETs live
on `<store>.private.blob.vercel-storage.com`, while presigned PUT/DELETE live on the Blob
control API at `vercel.com/api/blob`. Do not broaden this list in production.
`NETACT_REMOTE_ALLOW_HTTP=1` (loopback only) exists solely for automated local tests.

## 5. How a job flows

1. Browser asks `/api/remote/uploads` for a ticket (metadata only). The ticket is an
   HMAC-signed capability bound to one pathname, kind, size and expiry.
2. Browser uploads straight to Blob via `@vercel/blob/client` (multipart above 8 MB); the
   `/api/remote/blob` Function only exchanges the ticket for a client token. No file bytes and
   no storage token reach the browser beyond that scoped token.
3. Browser posts the two upload refs to `/api/remote/fill`. Vercel verifies the tickets,
   `head`s both objects, mints presigned GET (inputs), PUT (result) and DELETE (cleanup)
   URLs, and calls the backend with a signed JSON payload (202).
4. Backend re-validates ids/names/extensions/sizes and every URL host, downloads both inputs
   in parallel with streaming + byte caps, verifies the real file type from magic bytes
   (XML/RAR/GZ and MDB signatures — not the browser-supplied name), then runs the existing
   local fill engine. Status phases: `queued → download → prepare → fill → zip → upload →
   done` (or `error`/`cancelled`), with download/upload byte progress.
5. Backend streams the ZIP to the presigned PUT URL (content-type and size enforced by Blob),
   releases the local fill job, deletes its temp directory and issues the presigned DELETEs
   for the Blob inputs. Failures keep the job retryable (except file-content mismatches,
   which cannot succeed on retry); cancel works while queued, downloading or uploading. A
   running Java fill cannot be force-cancelled, matching the local engine.
6. The UI polls `/api/remote/fill`; when done, Vercel returns a fresh 15-minute presigned
   download URL (the download button re-fetches one on click, so an expired link recovers).

Security properties:

- Vercel↔backend requests are HMAC-SHA256 signed over method, path, timestamp, nonce and the
  SHA-256 of the exact body, with clock-skew and replay (nonce) rejection and a 128 KiB body
  cap before authentication. Secrets are validated server-side only.
- Presigned URLs are single-pathname, single-operation and short-lived; the backend refuses
  redirects and non-allowlisted hosts, so a captured URL cannot be retargeted.
- The backend must be deployed separately from Vercel; it holds no Blob token at all.

Known limits: backend job state is in memory (a backend restart drops queued/finished job
status and temp files; the UI then asks for a fresh start). Retry is possible only while the
original presigned URLs remain valid (inputs: 60 minutes by default) — after that, start a new
job. Results expire in Blob after 7 days by default.

## 6. Operations

```bash
# from the backend checkout
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f backend
curl -fsS https://backend.example.com/api/backend/health

# update after pulling new code
git pull
docker compose -f deploy/docker-compose.yml up -d --build
```

The backend keeps one fill running at a time (the existing local engine queues the rest
behind the download phase). Watch the `/data/tmp` volume: only the current/retryable jobs'
files should accumulate, and the sweep removes finished jobs older than the job TTL.

## 7. Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| `413 FUNCTION_PAYLOAD_TOO_LARGE` | Old build, or `NETACT_REMOTE` is not `1` on Vercel so `/fill` fell back to local chunked upload. Check the Vercel env and redeploy. |
| `401` from the backend | `NETACT_BACKEND_SECRET` differs between Vercel and the backend, or the VPS clock is skewed beyond 5 minutes. |
| `404` "Job not found … may have restarted" | Backend restarted (in-memory jobs) or wrong backend URL. Start the job again. |
| "host is not allowed" on the backend | `NETACT_REMOTE_ALLOWED_HOSTS` on the backend does not include the presigned-URL hosts; keep the production default. |
| "processing server is unreachable" | `NETACT_BACKEND_URL` wrong/unreachable, or Caddy/Docker down. Check `/api/backend/health`. |
| "BLOB_READ_WRITE_TOKEN is required…" | Private Blob store not connected to the Vercel project/environment. |
| Download link expired | The 15-minute URL lapsed; click Download again on the open page to mint a fresh one, or re-run the job after a restart. |
| Disk fills on the VPS | Check `/data/tmp` growth and the job TTL sweep; provision per the sizing note above. |

## 8. Verification checklist

Automated (offline, no genuine NetAct template needed — the Java processor is stubbed):

```bash
npm run test:remote   # HMAC/replay/tickets, host allowlist, 64 MiB streamed transfer,
                      # orchestration, cleanup, retry/cancel, backend routes, Vercel proxy
npm run test:blob     # OPTIONAL live private-Blob smoke test; skips without BLOB_READ_WRITE_TOKEN
npm run typecheck && npm run verify && npm run test:fill && npm run build
```

Production acceptance (requires real credentials and files — do not skip):

- [ ] Private Blob store connected; `BLOB_READ_WRITE_TOKEN` present on Vercel only.
- [ ] Backend container healthy; `GET /api/backend/health` returns `{"ok":true,"role":"backend"}` over HTTPS.
- [ ] Unsigned backend job calls are rejected (401); wrong-secret calls are rejected.
- [ ] Small end-to-end `/fill` with a real template produces a downloadable ZIP containing the `.mdb`.
- [ ] Large-file run (the production sizes: ~54 MB RAR export, ~120 MB template, ~1.3 GB result) completes without any Function payload errors, with download/upload progress shown.
- [ ] Browser dev-tools/network show uploads going directly to Blob storage (no `/api/fill` multipart through Vercel).
- [ ] After success, `netact/tmp/...` inputs are deleted and only `netact/results/...` remains (until its TTL).
- [ ] A deliberately failed job can be retried from the UI; a downloading/uploading job can be cancelled.
- [ ] Backend restart behaviour understood/tested: queued or finished jobs must be started again.
- [ ] Secrets audited: no `BLOB_READ_WRITE_TOKEN` or backend secret in the backend container, client bundle, or git history.
