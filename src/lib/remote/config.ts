import os from "node:os";
import path from "node:path";

/**
 * Configuration for the split deployment:
 *
 *   Browser ──direct upload──> Vercel Blob (private)
 *   Browser ──JSON───────────> Vercel `/api/remote/*`
 *   Vercel  ──HMAC JSON─────> Docker backend `/api/backend/v1/*`
 *   Backend ──presigned URLs─> Vercel Blob
 *
 * Nothing here is imported by a client component. Secrets therefore never enter the browser
 * bundle; the UI only switches behaviour on a boolean prop resolved in a server component.
 */

export type StorageMode = "local" | "remote";

const bool = (value: string | undefined) => ["1", "true", "yes", "on"].includes(String(value ?? "").toLowerCase());
const int = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/** True when this deployment must use Blob uploads + a remote backend (Vercel). */
export function isRemoteMode(): boolean {
  return bool(process.env.NETACT_REMOTE);
}

export type Role = "frontend" | "backend" | "all";
export function role(): Role {
  const value = String(process.env.NETACT_ROLE ?? "all").toLowerCase();
  return value === "frontend" || value === "backend" ? value : "all";
}

/** Backend-only routes refuse to run unless the operator explicitly selected the role. */
export function isBackendRole(): boolean {
  return role() === "backend";
}

export type RemoteLimits = {
  maxXmlBytes: number;
  maxTemplateBytes: number;
  maxResultBytes: number;
};

export function remoteLimits(): RemoteLimits {
  return {
    maxXmlBytes: int(process.env.NETACT_REMOTE_MAX_XML_MB, 4096) * 1024 * 1024,
    maxTemplateBytes: int(process.env.NETACT_REMOTE_MAX_TEMPLATE_MB, 2048) * 1024 * 1024,
    maxResultBytes: int(process.env.NETACT_REMOTE_MAX_RESULT_MB, 16384) * 1024 * 1024,
  };
}

/** Temporary files on the backend (both input downloads and the generated ZIP). */
export function remoteBaseDir(): string {
  return path.join(process.env.NETACT_TMP_DIR || os.tmpdir(), "netact-remote");
}

const MIN_SECRET_LENGTH = 32;

export type FrontendConfig = {
  backendUrl: string;
  backendSecret: string;
  uploadTicketSecret: string;
  inputUrlTtlMs: number;
  resultUrlTtlMs: number;
  downloadUrlTtlMs: number;
  uploadTicketTtlMs: number;
  uploadTtlDays: number;
  resultTtlDays: number;
  sweepUploadsOlderMs: number;
  limits: RemoteLimits;
};

function secretValue(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback ?? "";
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `${name} must be at least ${MIN_SECRET_LENGTH} characters. Generate one with: openssl rand -hex 32`,
    );
  }
  return value;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export function normalizeBackendUrl(raw: string): string {
  const url = new URL(raw.trim());
  const allowHttp = bool(process.env.NETACT_REMOTE_ALLOW_HTTP);
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error("NETACT_BACKEND_URL must be https:// (http is only allowed for localhost test runs).");
  }
  if (url.username || url.password) throw new Error("NETACT_BACKEND_URL must not contain credentials.");
  return url.toString().replace(/\/+$/, "");
}

/** Validates everything the Vercel side needs, with actionable messages. */
export function frontendConfig(): FrontendConfig {
  const backendUrl = normalizeBackendUrl(required("NETACT_BACKEND_URL"));
  const backendSecret = secretValue("NETACT_BACKEND_SECRET");
  const uploadTicketSecret = secretValue("NETACT_UPLOAD_TICKET_SECRET", backendSecret);
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    // OIDC works for server-side Blob reads/writes, but `handleUpload` (used to mint client
    // upload tokens) requires the static token, so make that explicit instead of failing later.
    throw new Error(
      "BLOB_READ_WRITE_TOKEN is required on the Vercel frontend: connect a private Blob store and add its read-write token.",
    );
  }
  return {
    backendUrl,
    backendSecret,
    uploadTicketSecret,
    inputUrlTtlMs: int(process.env.NETACT_REMOTE_INPUT_URL_TTL_MINUTES, 60) * 60_000,
    resultUrlTtlMs: int(process.env.NETACT_REMOTE_RESULT_URL_TTL_HOURS, 6) * 3600_000,
    downloadUrlTtlMs: int(process.env.NETACT_REMOTE_DOWNLOAD_URL_TTL_MINUTES, 15) * 60_000,
    uploadTicketTtlMs: int(process.env.NETACT_REMOTE_UPLOAD_TICKET_TTL_HOURS, 2) * 3600_000,
    uploadTtlDays: int(process.env.NETACT_REMOTE_UPLOAD_TTL_DAYS, 1),
    resultTtlDays: int(process.env.NETACT_REMOTE_RESULT_TTL_DAYS, 7),
    sweepUploadsOlderMs: int(process.env.NETACT_REMOTE_SWEEP_UPLOADS_AFTER_HOURS, 24) * 3600_000,
    limits: remoteLimits(),
  };
}

export type BackendConfig = {
  secret: string;
  allowedHosts: string[];
  allowHttp: boolean;
  requestMaxSkewMs: number;
  downloadTimeoutMs: number;
  uploadTimeoutMs: number;
  jobTtlMs: number;
  pollIntervalMs: number;
  limits: RemoteLimits;
};

/**
 * Allowed download/upload destinations. Entries are host suffixes:
 *   - `vercel-storage.com` covers `<store>.private.blob.vercel-storage.com` (presigned GET)
 *   - `vercel.com` covers `vercel.com/api/blob` (presigned PUT/DELETE control API)
 * Only short-lived, object-scoped presigned URLs are ever handed to the backend.
 */
function allowedHosts(): string[] {
  return String(process.env.NETACT_REMOTE_ALLOWED_HOSTS ?? "vercel-storage.com,vercel.com")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function backendConfig(): BackendConfig {
  return {
    secret: secretValue("NETACT_BACKEND_SECRET"),
    allowedHosts: allowedHosts(),
    allowHttp: bool(process.env.NETACT_REMOTE_ALLOW_HTTP),
    requestMaxSkewMs: int(process.env.NETACT_BACKEND_MAX_CLOCK_SKEW_SECONDS, 300) * 1000,
    downloadTimeoutMs: int(process.env.NETACT_REMOTE_DOWNLOAD_TIMEOUT_MINUTES, 30) * 60_000,
    uploadTimeoutMs: int(process.env.NETACT_REMOTE_UPLOAD_TIMEOUT_MINUTES, 60) * 60_000,
    jobTtlMs: int(process.env.NETACT_REMOTE_JOB_TTL_HOURS, 12) * 3600_000,
    pollIntervalMs: int(process.env.NETACT_REMOTE_POLL_INTERVAL_MS, 1500),
    limits: remoteLimits(),
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`${name} is not set.`);
  return value.trim();
}

/** Redacts credentials from URLs before they can reach a log line or an API error. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

export function hostAllowed(url: URL, cfg: Pick<BackendConfig, "allowedHosts" | "allowHttp">): boolean {
  if (url.protocol !== "https:" && !(cfg.allowHttp && url.protocol === "http:")) return false;
  if (cfg.allowHttp && url.protocol === "http:" && !isLoopbackHost(url.hostname)) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return cfg.allowedHosts.some((entry) => {
    const suffix = entry.replace(/^\./, "");
    return host === suffix || host.endsWith(`.${suffix}`);
  });
}
