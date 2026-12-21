/**
 * Parallel chunk upload assembly (src/lib/uploads.ts): out-of-order chunks must
 * assemble byte-identically, duplicates are idempotent only with identical
 * bytes, incomplete uploads are rejected, and geometry/oversize violations
 * throw. Legacy sequential append keeps working.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { appendChunk, assertUploadComplete, removeUploads, uploadPath, writeChunkAtOffset } from "../src/lib/uploads";

let passed = 0;
let failed = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}`);
  }
};
const throws = async (fn: () => Promise<unknown>, name: string) => {
  try {
    await fn();
    ok(false, name);
  } catch {
    ok(true, name);
  }
};

const CHUNK = 1024 * 1024;
const data = randomBytes(CHUNK * 3 + 12345); // 3 full chunks + short tail
const spec = (index: number) => ({
  index,
  offset: index * CHUNK,
  totalSize: data.length,
  chunkSize: CHUNK,
  chunkCount: 4,
});
const piece = (index: number) => data.subarray(index * CHUNK, Math.min((index + 1) * CHUNK, data.length));

async function main() {
  process.env.NETACT_TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "netact-upload-test-"));
  const id = "testparallel1";
  // Out of order, concurrently.
  const results = await Promise.all([2, 0, 3, 1].map((i) => writeChunkAtOffset(id, piece(i), spec(i))));
  ok(results.some((r) => r.complete), "parallel upload reports complete");
  ok(
    results.every((r) => r.receivedBytes <= data.length),
    "received bytes never exceed total",
  );
  const assembled = await fs.readFile(uploadPath(id));
  ok(assembled.equals(data), "out-of-order chunks assemble byte-identically");
  await assertUploadComplete(id);
  ok(true, "complete upload passes assertUploadComplete");

  // Duplicate with identical bytes is a safe retry; different bytes reject.
  const dup = await writeChunkAtOffset(id, piece(1), spec(1));
  ok(dup.duplicate && dup.complete, "identical duplicate chunk is idempotent");
  const corrupted = Buffer.from(piece(1));
  corrupted[0] ^= 0xff;
  await throws(() => writeChunkAtOffset(id, corrupted, spec(1)), "different duplicate chunk rejected");
  await removeUploads([id]);
  ok(
    (await fs.stat(uploadPath(id)).catch(() => null)) === null,
    "removeUploads deletes data and sidecar",
  );

  // Missing chunk: not complete, assert rejects.
  const id2 = "testmissing22";
  await writeChunkAtOffset(id2, piece(0), spec(0));
  await throws(() => assertUploadComplete(id2), "incomplete upload rejected by assertUploadComplete");
  await removeUploads([id2]);

  // Geometry violations.
  const id3 = "testgeometry3";
  await throws(
    () => writeChunkAtOffset(id3, piece(0), { ...spec(0), index: 4, offset: 4 * CHUNK }),
    "out-of-range index rejected",
  );
  await throws(
    () => writeChunkAtOffset(id3, piece(1), { ...spec(1), offset: 0 }),
    "offset/index mismatch rejected",
  );
  await throws(
    () => writeChunkAtOffset(id3, piece(0).subarray(0, 10), spec(0)),
    "short chunk rejected",
  );
  await throws(
    () =>
      writeChunkAtOffset(id3, piece(0), {
        index: 0,
        offset: 0,
        totalSize: 5000 * 1024 * 1024,
        chunkSize: CHUNK,
        chunkCount: 5000,
      }),
    "oversize total rejected",
  );
  await throws(
    () => writeChunkAtOffset(id3, piece(0), { ...spec(0), chunkCount: 3 }),
    "wrong chunkCount rejected",
  );
  await removeUploads([id3]);

  // Legacy sequential append still works and has no completeness sidecar.
  const id4 = "testlegacy444";
  await appendChunk(id4, piece(0));
  const total = await appendChunk(id4, piece(1));
  ok(total === CHUNK * 2, "legacy append accumulates");
  await assertUploadComplete(id4);
  ok(true, "legacy upload passes assertUploadComplete");
  await removeUploads([id4]);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
