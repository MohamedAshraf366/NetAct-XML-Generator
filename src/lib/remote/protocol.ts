import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { InputKind } from "./paths";

/**
 * Request authentication between Vercel and the Docker backend.
 *
 * Every backend request carries a short-lived timestamp, a random nonce and an HMAC over:
 *
 *   NETACT-HMAC-V1 \n METHOD \n PATH \n TIMESTAMP \n NONCE \n SHA256(body)
 *
 * The path is signed so a captured request cannot be replayed against another job. The nonce is
 * remembered until the clock-skew window closes, which rejects replay of the exact same request.
 * The backend secret never leaves the two servers.
 */

export const HMAC_VERSION = "NETACT-HMAC-V1";
export const HEADER_VERSION = "x-netact-version";
export const HEADER_TIMESTAMP = "x-netact-timestamp";
export const HEADER_NONCE = "x-netact-nonce";
export const HEADER_SIGNATURE = "x-netact-signature";

const MIN_NONCE = 16;
const MAX_NONCE = 128;

export function sha256Hex(body: string | Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export function canonicalString(input: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  bodyHash: string;
}): string {
  return [
    HMAC_VERSION,
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.nonce,
    input.bodyHash,
  ].join("\n");
}

export function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

export type SignedHeaders = Record<string, string>;

export function signRequest(
  secret: string,
  input: { method: string; path: string; body?: string | Uint8Array; timestamp?: number; nonce?: string },
): SignedHeaders {
  const timestamp = String(input.timestamp ?? Date.now());
  const nonce = input.nonce ?? randomBytes(18).toString("base64url");
  const signature = hmacHex(
    secret,
    canonicalString({
      method: input.method,
      path: input.path,
      timestamp,
      nonce,
      bodyHash: sha256Hex(input.body ?? ""),
    }),
  );
  return {
    [HEADER_VERSION]: "1",
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: signature,
  };
}

export type VerifyResult = { ok: true } | { ok: false; status: number; error: string };

type ReplayEntry = { expiresAt: number };
const replay = new Map<string, ReplayEntry>();

/** Test helper: clears the nonce cache. */
export function resetReplayCacheForTests(): void {
  replay.clear();
}

function pruneReplay(now: number): void {
  if (replay.size < 2048) return;
  for (const [nonce, entry] of replay) {
    if (entry.expiresAt <= now) replay.delete(nonce);
  }
}

function header(headers: Headers | Record<string, string | undefined>, name: string): string {
  if (headers instanceof Headers) return headers.get(name) ?? "";
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return String(found?.[1] ?? "");
}

/** Constant-time compare of two hex digests. */
function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyRequest(
  secret: string,
  input: {
    method: string;
    path: string;
    body: string | Uint8Array;
    headers: Headers | Record<string, string | undefined>;
    now?: number;
    maxSkewMs?: number;
    /** Set to false only in tests that intentionally re-use a nonce. */
    enforceReplay?: boolean;
  },
): VerifyResult {
  if (!secret || secret.length < 32) return { ok: false, status: 503, error: "Backend authentication is not configured." };
  const version = header(input.headers, HEADER_VERSION);
  if (version !== "1") return { ok: false, status: 401, error: "Unsupported authentication version." };

  const timestampRaw = header(input.headers, HEADER_TIMESTAMP);
  const nonce = header(input.headers, HEADER_NONCE);
  const signature = header(input.headers, HEADER_SIGNATURE);
  if (!timestampRaw || !nonce || !signature) return { ok: false, status: 401, error: "Missing authentication headers." };
  if (!/^\d{10,16}$/.test(timestampRaw)) return { ok: false, status: 401, error: "Invalid timestamp." };
  if (nonce.length < MIN_NONCE || nonce.length > MAX_NONCE) return { ok: false, status: 401, error: "Invalid nonce." };

  const now = input.now ?? Date.now();
  const skew = Math.abs(now - Number(timestampRaw));
  const maxSkew = input.maxSkewMs ?? 300_000;
  if (skew > maxSkew) return { ok: false, status: 401, error: "The request timestamp is outside the allowed clock skew." };

  const expected = hmacHex(
    secret,
    canonicalString({
      method: input.method,
      path: input.path,
      timestamp: timestampRaw,
      nonce,
      bodyHash: sha256Hex(input.body),
    }),
  );
  if (!safeEqualHex(expected, signature)) return { ok: false, status: 401, error: "Invalid signature." };

  if (input.enforceReplay !== false) {
    pruneReplay(now);
    const seen = replay.get(nonce);
    if (seen && seen.expiresAt > now) return { ok: false, status: 401, error: "This request was already used." };
    replay.set(nonce, { expiresAt: now + maxSkew + 60_000 });
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------------------------- */
/* Upload tickets                                                                                */
/* -------------------------------------------------------------------------------------------- */

export type UploadTicket = {
  v: 1;
  id: string;
  kind: InputKind;
  pathname: string;
  name: string;
  size: number;
  max: number;
  iat: number;
  exp: number;
};

const b64url = (value: string | Buffer) =>
  Buffer.from(value).toString("base64url");
const fromB64url = (value: string) => Buffer.from(value, "base64url");

export function issueUploadTicket(secret: string, ticket: UploadTicket): string {
  const payload = b64url(JSON.stringify(ticket));
  const sig = createHmac("sha256", secret).update(`netact-ticket-v1\n${payload}`).digest("base64url");
  return `${payload}.${sig}`;
}

export type TicketResult =
  | { ok: true; ticket: UploadTicket }
  | { ok: false; error: string };

export function verifyUploadTicket(secret: string, token: string, now = Date.now()): TicketResult {
  if (!secret || secret.length < 32) return { ok: false, error: "Upload authorization is not configured." };
  if (!token || token.length > 4096) return { ok: false, error: "Invalid upload authorization." };
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return { ok: false, error: "Invalid upload authorization." };
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(`netact-ticket-v1\n${payload}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, error: "Invalid upload authorization." };

  let parsed: unknown;
  try {
    parsed = JSON.parse(fromB64url(payload).toString("utf8"));
  } catch {
    return { ok: false, error: "Invalid upload authorization." };
  }
  const t = parsed as Partial<UploadTicket>;
  if (
    !t ||
    t.v !== 1 ||
    typeof t.id !== "string" ||
    (t.kind !== "xml" && t.kind !== "template") ||
    typeof t.pathname !== "string" ||
    typeof t.name !== "string" ||
    !Number.isFinite(t.size) ||
    !Number.isFinite(t.max) ||
    !Number.isFinite(t.exp) ||
    !Number.isFinite(t.iat)
  ) {
    return { ok: false, error: "Invalid upload authorization." };
  }
  if ((t.exp as number) <= now) return { ok: false, error: "Upload authorization expired. Choose the file again." };
  if ((t.iat as number) > now + 300_000) return { ok: false, error: "Invalid upload authorization." };
  return { ok: true, ticket: t as UploadTicket };
}
