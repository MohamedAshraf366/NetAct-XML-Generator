import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { hostAllowed, redactUrl } from "./config";

/**
 * Streaming transfers between the backend and private storage.
 *
 * Both directions use fetch with a web ReadableStream body, so a 1.3 GB result and a 120 MB
 * input are never buffered in memory. URLs are presigned and single-purpose, so redirects are
 * refused (a redirect would be an SSRF escape from the host allowlist).
 */

export type TransferConfig = {
  allowedHosts: string[];
  allowHttp: boolean;
  timeoutMs: number;
  maxBytes: number;
  /** Aborted when the operator cancels a job that is still transferring. */
  signal?: AbortSignal;
  attempts?: number;
};

export class TransferError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(message: string, options: { status?: number | null; retryable?: boolean } = {}) {
    super(message);
    this.name = "TransferError";
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
  }
}

function checkUrl(raw: string, cfg: TransferConfig, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TransferError(`${label} URL is invalid.`, { retryable: false });
  }
  if (!hostAllowed(url, cfg)) {
    throw new TransferError(`${label} host is not allowed: ${url.hostname}.`, { retryable: false });
  }
  return url;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Total request timeout, or an operator cancellation, whichever happens first. */
function transferSignal(cfg: TransferConfig): AbortSignal {
  const timeout = AbortSignal.timeout(cfg.timeoutMs);
  if (!cfg.signal) return timeout;
  if (cfg.signal.aborted) return cfg.signal;
  const controller = new AbortController();
  cfg.signal.addEventListener("abort", () => controller.abort(), { once: true });
  timeout.addEventListener("abort", () => controller.abort(), { once: true });
  return controller.signal;
}

function errorDetail(res: Response): string {
  return `${res.status} ${res.statusText || ""}`.trim();
}

async function readPrefix(file: string, n: number): Promise<Buffer> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Downloads a presigned URL to `dest` while enforcing a hard byte cap. Returns the bytes written
 * and a small prefix so the caller can verify the real file type (magic bytes, not file name).
 */
export async function downloadToFile(
  rawUrl: string,
  dest: string,
  cfg: TransferConfig & { onProgress?: (bytes: number) => void },
): Promise<{ size: number; contentType: string | null; head: Buffer }> {
  const url = checkUrl(rawUrl, cfg, "Input download");
  const attempts = Math.max(1, cfg.attempts ?? 2);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let fh: Awaited<ReturnType<typeof fsp.open>> | null = null;
    try {
      const res = await fetch(url, {
        redirect: "error",
        signal: transferSignal(cfg),
        headers: { "accept-encoding": "identity" },
      });
      if (!res.ok || !res.body) {
        throw new TransferError(
          `Input download failed from ${redactUrl(rawUrl)} (${errorDetail(res)}).`,
          { status: res.status, retryable: retryableStatus(res.status) },
        );
      }

      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > cfg.maxBytes) {
        throw new TransferError(`The input file exceeds the ${Math.round(cfg.maxBytes / 1048576)} MB limit.`);
      }

      fh = await fsp.open(dest, "w");
      let size = 0;
      const prefix: Buffer[] = [];
      let prefixLength = 0;
      const body = Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
      for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buf.length;
        if (size > cfg.maxBytes) {
          throw new TransferError(`The input file exceeds the ${Math.round(cfg.maxBytes / 1048576)} MB limit.`);
        }
        if (prefixLength < 64) {
          const take = buf.subarray(0, 64 - prefixLength);
          prefix.push(Buffer.from(take));
          prefixLength += take.length;
        }
        await fh.write(buf);
        cfg.onProgress?.(size);
      }
      await fh.close();
      fh = null;
      const head = prefixLength > 0 ? Buffer.concat(prefix, prefixLength) : Buffer.alloc(0);
      return { size, contentType: res.headers.get("content-type"), head };
    } catch (error) {
      const err =
        cfg.signal?.aborted
          ? new TransferError("The transfer was cancelled.", { retryable: false })
          : error instanceof TransferError
            ? error
            : error instanceof Error && error.name === "TimeoutError"
              ? new TransferError("The input download timed out.", { retryable: true })
              : new TransferError("The input download was interrupted.", { retryable: true });
      if (fh) await fh.close().catch(() => {});
      await fsp.unlink(dest).catch(() => {});
      if (!err.retryable || attempt === attempts) throw err;
      await delay(500 * attempt);
    }
  }

  throw new TransferError("The input download failed.");
}

/** Prefix-only read used after a download to validate the actual file signature. */
export async function filePrefix(file: string, n = 64): Promise<Buffer> {
  return readPrefix(file, n);
}

/**
 * Uploads a file to a presigned PUT URL as a stream. Retries only transient failures; a 401/403
 * (expired presigned URL) is reported immediately instead of retrying a lost cause.
 */
export async function uploadFile(
  rawUrl: string,
  filePath: string,
  cfg: TransferConfig & {
    contentType: string;
    onProgress?: (bytes: number) => void;
  },
): Promise<{ size: number }> {
  const url = checkUrl(rawUrl, cfg, "Result upload");
  const stat = await fsp.stat(filePath);
  if (!stat.isFile() || stat.size <= 0) throw new TransferError("The generated result file is missing.");
  if (stat.size > cfg.maxBytes) {
    throw new TransferError(
      `The result is ${Math.round(stat.size / 1048576)} MB, above the ${Math.round(cfg.maxBytes / 1048576)} MB remote limit.`,
    );
  }
  const attempts = Math.max(1, cfg.attempts ?? 3);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const source = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    let sent = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sent += chunk.length;
        cfg.onProgress?.(sent);
        callback(null, chunk);
      },
    });
    source.on("error", (error) => counter.destroy(error));
    const body = Readable.toWeb(source.pipe(counter)) as unknown as BodyInit;

    try {
      const res = await fetch(url, {
        method: "PUT",
        body,
        duplex: "half",
        redirect: "error",
        signal: transferSignal(cfg),
        headers: {
          "content-type": cfg.contentType,
          "content-length": String(stat.size),
        },
      } as RequestInit & { duplex: "half" });

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new TransferError(
          `Result upload failed to ${redactUrl(rawUrl)} (${errorDetail(res)}).`,
          { status: res.status, retryable: retryableStatus(res.status) },
        );
      }
      await res.body?.cancel().catch(() => {});
      return { size: stat.size };
    } catch (error) {
      source.destroy();
      counter.destroy();
      const err =
        cfg.signal?.aborted
          ? new TransferError("The transfer was cancelled.", { retryable: false })
          : error instanceof TransferError
            ? error
            : error instanceof Error && error.name === "TimeoutError"
              ? new TransferError("The result upload timed out.", { retryable: true })
              : new TransferError("The result upload was interrupted.", { retryable: true });
      if (!err.retryable || attempt === attempts) throw err;
      await delay(1000 * attempt);
    }
  }

  throw new TransferError("The result upload failed.");
}
