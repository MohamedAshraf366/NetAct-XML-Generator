import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { logTiming } from "./timing";

/**
 * Chunked database uploads. Hosting proxies (e.g. Railway's edge) close any request whose body
 * takes longer than ~5 minutes to arrive, and a slow uplink can exceed that even for a ~60 MB
 * archive. The UI therefore sends large database files in small chunks.
 *
 * Two protocols share this module:
 *  - Parallel (current UI): each chunk carries index/offset/totalSize/chunkSize/chunkCount and
 *    is written at its offset in a preallocated temp file, so 4 chunks can be in flight at
 *    once. A sidecar JSON tracks received indexes; an upload is only complete when every
 *    index arrived and the file size equals totalSize exactly.
 *  - Legacy append: chunks without index/offset are appended in arrival order, exactly as
 *    before, so older clients keep working.
 *
 * The convert / inspect / fill routes read the assembled file back by id and delete it
 * afterwards. Uploads abandoned mid-way are swept after a few hours.
 */
const ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

/** Chunks posted by the UI; larger pieces are rejected. */
export const UPLOAD_CHUNK_MAX = 16 * 1024 * 1024;

const maxBytes = () => (Number(process.env.MAX_UPLOAD_MB) || 4096) * 1024 * 1024;
const limitError = () =>
  new Error(`The database file exceeds the ${Math.round(maxBytes() / 1048576)} MB limit.`);

export function isUploadId(id: string): boolean {
  return ID_RE.test(id);
}

const dir = () => path.join(process.env.NETACT_TMP_DIR || os.tmpdir(), "netact-uploads");

export function uploadPath(id: string): string {
  return path.join(dir(), `${id}.bin`);
}

const metaPath = (id: string): string => path.join(dir(), `${id}.json`);

type UploadMeta = {
  totalSize: number;
  chunkSize: number;
  chunkCount: number;
  received: number[];
  startedAt: number;
  completedAt: number | null;
};

/** Serialises meta read/write per upload id within this process. */
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(
    id,
    run.catch(() => {}),
  );
  return run;
}

async function readMeta(id: string): Promise<UploadMeta | null> {
  try {
    const raw = await fsp.readFile(metaPath(id), "utf8");
    const m = JSON.parse(raw) as UploadMeta;
    if (
      typeof m.totalSize !== "number" ||
      typeof m.chunkSize !== "number" ||
      typeof m.chunkCount !== "number" ||
      !Array.isArray(m.received)
    ) {
      return null;
    }
    return m;
  } catch {
    return null;
  }
}

async function writeMeta(id: string, meta: UploadMeta): Promise<void> {
  const tmp = `${metaPath(id)}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(meta));
  await fsp.rename(tmp, metaPath(id));
}

const expectedChunkLength = (meta: Pick<UploadMeta, "totalSize" | "chunkSize">, index: number): number =>
  Math.min(meta.chunkSize, meta.totalSize - index * meta.chunkSize);

const receivedBytes = (meta: UploadMeta): number =>
  meta.received.reduce((n, i) => n + expectedChunkLength(meta, i), 0);

/** Appends one chunk (legacy protocol); returns the total size so far. Throws past the size cap. */
export async function appendChunk(id: string, chunk: Uint8Array): Promise<number> {
  await fsp.mkdir(dir(), { recursive: true });
  const p = uploadPath(id);
  const before = await fsp.stat(p).then((s) => s.size).catch(() => 0);
  if (before + chunk.byteLength > maxBytes()) {
    await fsp.unlink(p).catch(() => {});
    throw limitError();
  }
  await fsp.appendFile(p, chunk);
  return before + chunk.byteLength;
}

export type ParallelChunk = {
  index: number;
  offset: number;
  totalSize: number;
  chunkSize: number;
  chunkCount: number;
};

export type ParallelChunkResult = {
  receivedBytes: number;
  totalSize: number;
  receivedChunks: number;
  chunkCount: number;
  complete: boolean;
  duplicate: boolean;
};

/**
 * Writes one chunk at its offset (parallel protocol). Validates every field
 * against the declared geometry; a re-sent chunk is accepted only when its
 * bytes are identical to what is already on disk (safe client retry).
 */
export async function writeChunkAtOffset(
  id: string,
  chunk: Uint8Array,
  spec: ParallelChunk,
): Promise<ParallelChunkResult> {
  const { index, offset, totalSize, chunkSize, chunkCount } = spec;
  for (const [name, v] of Object.entries(spec)) {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`Invalid upload ${name}.`);
  }
  if (totalSize === 0) throw new Error("Invalid upload totalSize.");
  if (totalSize > maxBytes()) throw limitError();
  if (chunkSize === 0 || chunkSize > UPLOAD_CHUNK_MAX) throw new Error("Invalid upload chunkSize.");
  if (chunkCount !== Math.ceil(totalSize / chunkSize)) throw new Error("Invalid upload chunkCount.");
  if (index >= chunkCount) throw new Error("Upload chunk index out of range.");
  if (offset !== index * chunkSize) throw new Error("Upload chunk offset does not match its index.");
  const expected = expectedChunkLength(spec, index);
  if (chunk.byteLength !== expected) {
    throw new Error(`Upload chunk has the wrong size (expected ${expected} bytes).`);
  }

  return withLock(id, async () => {
    await fsp.mkdir(dir(), { recursive: true });
    const p = uploadPath(id);
    let meta = await readMeta(id);
    if (!meta) {
      meta = { totalSize, chunkSize, chunkCount, received: [], startedAt: Date.now(), completedAt: null };
      // Preallocate (sparse where the filesystem allows) so offset writes land in place.
      const fh = await fsp.open(p, "w");
      try {
        await fh.truncate(totalSize);
      } finally {
        await fh.close();
      }
      await writeMeta(id, meta);
    } else if (meta.totalSize !== totalSize || meta.chunkSize !== chunkSize || meta.chunkCount !== chunkCount) {
      throw new Error("Upload chunk does not match the upload already in progress.");
    }

    const duplicate = meta.received.includes(index);
    if (duplicate) {
      const fh = await fsp.open(p, "r");
      try {
        const existing = Buffer.alloc(expected);
        const { bytesRead } = await fh.read(existing, 0, expected, offset);
        if (bytesRead !== expected || !existing.equals(Buffer.from(chunk))) {
          throw new Error("A different chunk was already received for this index.");
        }
      } finally {
        await fh.close();
      }
    } else {
      const fh = await fsp.open(p, "r+");
      try {
        let written = 0;
        while (written < chunk.byteLength) {
          const { bytesWritten } = await fh.write(chunk, written, chunk.byteLength - written, offset + written);
          if (bytesWritten === 0) throw new Error("Could not write the upload chunk to disk.");
          written += bytesWritten;
        }
      } finally {
        await fh.close();
      }
      meta.received.push(index);
      meta.received.sort((a, b) => a - b);
    }

    const complete = meta.received.length === meta.chunkCount;
    if (complete) {
      const st = await fsp.stat(p);
      if (st.size !== meta.totalSize) throw new Error("The assembled upload has the wrong size.");
      if (meta.completedAt === null) {
        meta.completedAt = Date.now();
        logTiming("upload", performance.now() - (meta.completedAt - meta.startedAt), {
          bytes: meta.totalSize,
          count: meta.chunkCount,
        });
      }
    }
    await writeMeta(id, meta);
    return {
      receivedBytes: receivedBytes(meta),
      totalSize: meta.totalSize,
      receivedChunks: meta.received.length,
      chunkCount: meta.chunkCount,
      complete,
      duplicate,
    };
  });
}

/**
 * Rejects a parallel upload that never finished, so a half-written sparse
 * file is never parsed as if it were the real database. Legacy appends have
 * no sidecar and are accepted as before.
 */
export async function assertUploadComplete(id: string): Promise<void> {
  const meta = await readMeta(id);
  if (!meta) return;
  if (meta.received.length !== meta.chunkCount) {
    throw new Error(
      `The upload is incomplete (${meta.received.length} of ${meta.chunkCount} chunks received). Please retry the upload.`,
    );
  }
  const st = await fsp.stat(uploadPath(id)).catch(() => null);
  if (!st?.isFile() || st.size !== meta.totalSize) {
    throw new Error("The uploaded file was not found on the server. Please retry the upload.");
  }
}

export async function removeUploads(ids: string[]): Promise<void> {
  await Promise.all(
    ids.flatMap((id) => [
      fsp.unlink(uploadPath(id)).catch(() => {}),
      fsp.unlink(metaPath(id)).catch(() => {}),
    ]),
  );
}

/** Drops chunks from sessions that were abandoned (default: older than 6 hours). */
export async function sweepUploads(olderThanMs = 6 * 3600_000): Promise<void> {
  const cutoff = Date.now() - olderThanMs;
  const entries = await fsp.readdir(dir()).catch(() => [] as string[]);
  await Promise.all(
    entries.map(async (name) => {
      const p = path.join(dir(), name);
      const st = await fsp.stat(p).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fsp.unlink(p).catch(() => {});
    }),
  );
}
