import { NextResponse } from "next/server";
import { backendConfig, isBackendRole, type BackendConfig } from "./config";
import { verifyRequest } from "./protocol";

/** Backend calls carry only small signed JSON payloads. Refuse larger bodies before buffering. */
export const BACKEND_BODY_MAX_BYTES = 128 * 1024;

export async function readBackendBody(
  request: Request,
): Promise<{ raw: string } | { response: NextResponse }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > BACKEND_BODY_MAX_BYTES) {
    return { response: NextResponse.json({ error: "Request body is too large." }, { status: 413 }) };
  }
  if (!request.body) return { raw: "" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > BACKEND_BODY_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return { response: NextResponse.json({ error: "Request body is too large." }, { status: 413 }) };
    }
    chunks.push(value);
  }
  return { raw: Buffer.concat(chunks, total).toString("utf8") };
}

/**
 * Gate for every backend route. Requests are accepted only when:
 *   - this process was started with NETACT_ROLE=backend,
 *   - the shared secret is configured,
 *   - the HMAC, timestamp and nonce are valid (no replays).
 *
 * The route must read the raw body and pass that exact string here; a parsed-and-restringified
 * body would change the hash and be rejected.
 */
export async function authorizeBackend(
  request: Request,
  rawBody: string,
): Promise<{ ok: true; config: BackendConfig } | { ok: false; response: NextResponse }> {
  if (!isBackendRole()) {
    return { ok: false, response: NextResponse.json({ error: "Not found." }, { status: 404 }) };
  }

  let config: BackendConfig;
  try {
    config = backendConfig();
  } catch (error) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: error instanceof Error ? error.message : "The backend is not configured." },
        { status: 503 },
      ),
    };
  }

  const result = verifyRequest(config.secret, {
    method: request.method,
    path: new URL(request.url).pathname,
    body: rawBody,
    headers: request.headers,
    maxSkewMs: config.requestMaxSkewMs,
  });
  if (!result.ok) {
    return { ok: false, response: NextResponse.json({ error: result.error }, { status: result.status }) };
  }
  return { ok: true, config };
}
