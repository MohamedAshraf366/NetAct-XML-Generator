import { NextResponse } from "next/server";
import { releaseMemorySoon } from "@/lib/mem";
import { UPLOAD_CHUNK_MAX, appendChunk, isUploadId, sweepUploads, writeChunkAtOffset } from "@/lib/uploads";

export const runtime = "nodejs";
export const maxDuration = 300;

const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

const intField = (form: FormData, name: string): number | null => {
  const raw = form.get(name);
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : NaN;
};

/**
 * Receives one chunk of a large database file (see src/lib/uploads.ts). Each request carries a
 * small body, so hosting proxies that cut off long uploads (Railway: 5 minutes per request body)
 * never see a long-running upload. Current clients send index/offset/totalSize/chunkSize/
 * chunkCount and upload 4 chunks in parallel; requests without those fields keep the legacy
 * sequential-append behaviour. The assembled file is picked up by /api/convert, /api/inspect
 * or /api/fill through `dbRef`/`xmlRef`/`templateRef` fields and deleted right after.
 */
export async function POST(req: Request) {
  try {
    const form = await req.formData();
    const id = String(form.get("id") ?? "");
    if (!isUploadId(id)) return fail("Invalid upload id.");
    const chunk = form.get("chunk");
    if (!(chunk instanceof Blob) || chunk.size === 0) return fail("Empty chunk.");
    if (chunk.size > UPLOAD_CHUNK_MAX) return fail("Chunk is too large.");
    const bytes = Buffer.from(await chunk.arrayBuffer());

    const index = intField(form, "index");
    if (index === null) {
      const total = await appendChunk(id, bytes);
      return NextResponse.json({ ok: true, bytes: total });
    }
    const offset = intField(form, "offset");
    const totalSize = intField(form, "totalSize");
    const chunkSize = intField(form, "chunkSize");
    const chunkCount = intField(form, "chunkCount");
    if (offset === null || totalSize === null || chunkSize === null || chunkCount === null) {
      return fail("Parallel upload chunks must carry offset, totalSize, chunkSize and chunkCount.");
    }
    const result = await writeChunkAtOffset(id, bytes, { index, offset, totalSize, chunkSize, chunkCount });
    return NextResponse.json({ ok: true, bytes: result.receivedBytes, ...result });
  } catch (e) {
    console.error(e);
    const msg = e instanceof Error ? e.message : "Upload failed.";
    const clientError = /^(Invalid|Upload|A different|The database file exceeds|Parallel)/.test(msg);
    return fail(msg, clientError ? 400 : 500);
  } finally {
    releaseMemorySoon();
    void sweepUploads(); // drop chunks abandoned by earlier sessions
  }
}
