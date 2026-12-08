import { frontendConfig } from "./config";
import { signRequest } from "./protocol";

/**
 * Server-to-server call from Vercel to the Docker backend. Only JSON metadata travels; file
 * bytes never pass through a Vercel Function. Every request is signed with the shared secret.
 */

export type BackendResponse = {
  status: number;
  ok: boolean;
  body: unknown;
};

export class BackendCallError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "BackendCallError";
    this.status = status;
  }
}

export async function callBackend(
  method: "GET" | "DELETE" | "POST",
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<BackendResponse> {
  const cfg = frontendConfig();
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const signed = signRequest(cfg.backendSecret, { method, path, body: text });

  let res: Response;
  try {
    res = await fetch(`${cfg.backendUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...signed },
      body: method === "GET" || method === "DELETE" ? undefined : text,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    throw new BackendCallError("The processing server is unreachable. Check NETACT_BACKEND_URL.", null);
  }

  const raw = await res.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = { error: raw.slice(0, 300) || `Processing server returned ${res.status}.` };
  }
  return { status: res.status, ok: res.ok, body: parsed };
}

export function backendFailure(response: BackendResponse): string {
  const body = response.body as { error?: unknown } | null;
  const message = body && typeof body.error === "string" ? body.error : "";
  if (response.status === 401 || response.status === 403) {
    return "The processing server rejected the request. Check that NETACT_BACKEND_SECRET matches on Vercel and the backend.";
  }
  if (message) return message;
  return `The processing server returned ${response.status}.`;
}
