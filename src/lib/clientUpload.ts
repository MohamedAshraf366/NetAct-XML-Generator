/**
 * Browser-side chunked upload to /api/upload.
 *
 * Large files are sent in 8 MiB chunks with up to 4 requests in flight, so a
 * high-latency uplink (e.g. Egypt -> Amsterdam) is not serialised behind one
 * request at a time. Each chunk carries its index/offset/total so the server
 * can write it at the right place and verify completeness; a failed chunk is
 * retried on its own instead of restarting the whole file.
 */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 3;

const newUploadId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().replace(/-/g, "")
    : `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  let msg = text.trim().slice(0, 300);
  try {
    msg = String((JSON.parse(text) as { error?: unknown }).error ?? msg);
  } catch {
    /* plain-text proxy error */
  }
  return msg || `Request failed (${res.status}).`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ChunkUploadOptions = {
  /** Called with acknowledged bytes and total bytes after each chunk lands. */
  onProgress?: (sentBytes: number, totalBytes: number) => void;
};

/**
 * Uploads `file` in parallel chunks and returns the "<id>|<name>" reference
 * the convert/inspect/fill routes accept. Throws with a user-facing message.
 */
export async function uploadFileInChunks(file: File, opts: ChunkUploadOptions = {}): Promise<string> {
  const id = newUploadId();
  const totalSize = file.size;
  const chunkCount = Math.max(1, Math.ceil(totalSize / UPLOAD_CHUNK_BYTES));
  let nextIndex = 0;
  let acknowledged = 0;
  let failure: Error | null = null;

  async function sendChunk(index: number): Promise<void> {
    const offset = index * UPLOAD_CHUNK_BYTES;
    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, totalSize);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const fd = new FormData();
        fd.append("id", id);
        fd.append("index", String(index));
        fd.append("offset", String(offset));
        fd.append("totalSize", String(totalSize));
        fd.append("chunkSize", String(UPLOAD_CHUNK_BYTES));
        fd.append("chunkCount", String(chunkCount));
        fd.append("chunk", file.slice(offset, end), file.name);
        const res = await fetch("/api/upload", { method: "POST", body: fd });
        if (!res.ok) {
          const msg = await errorMessage(res);
          // 4xx validation errors will not heal by retrying the same bytes.
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
            throw new Error(`Uploading ${file.name} failed: ${msg}`);
          }
          throw new Error(msg);
        }
        acknowledged += end - offset;
        opts.onProgress?.(Math.min(acknowledged, totalSize), totalSize);
        return;
      } catch (e) {
        const permanent = e instanceof Error && e.message.startsWith(`Uploading ${file.name} failed:`);
        if (permanent || attempt === MAX_ATTEMPTS) {
          throw permanent
            ? e
            : new Error(
                `The upload of ${file.name} was interrupted. Please check your connection and retry.`,
              );
        }
        await sleep(500 * attempt * attempt);
      }
    }
  }

  async function worker(): Promise<void> {
    while (!failure) {
      const index = nextIndex++;
      if (index >= chunkCount) return;
      try {
        await sendChunk(index);
      } catch (e) {
        failure ??= e instanceof Error ? e : new Error(String(e));
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunkCount) }, () => worker()));
  if (failure) throw failure;
  return `${id}|${file.name}`;
}
