/**
 * npm run test:blob - OPTIONAL live Vercel Blob smoke test. Skipped (exit 0) unless
 * BLOB_READ_WRITE_TOKEN is set. Run it manually against a private Blob store; it writes one
 * tiny object, reads it back through a presigned GET, deletes it through a presigned DELETE,
 * and removes it again directly so nothing is left behind.
 */
import { del, head as blobHead, put } from "@vercel/blob";
import { storage } from "../src/lib/remote/storage";

async function main(): Promise<void> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    console.log("SKIP  BLOB_READ_WRITE_TOKEN is not set (live Blob test not run).");
    return;
  }

  const pathname = `netact/tests/smoke-${Date.now()}.txt`;
  const body = "netact-blob-smoke-test";
  try {
    const putResult = await put(pathname, body, {
      access: "private",
      token,
      ttlDays: 1,
      allowOverwrite: false,
    });
    console.log(`PASS  put private blob -> ${putResult.pathname}`);

    const head = await blobHead(pathname, { token });
    if (head.size !== Buffer.byteLength(body)) throw new Error(`unexpected size ${head.size}`);
    console.log(`PASS  head size matches (${head.size} bytes)`);

    const getUrl = await storage().presignGet(pathname, 5 * 60_000);
    const res = await fetch(getUrl, { redirect: "error" });
    const text = await res.text();
    if (!res.ok || text !== body) throw new Error(`presigned GET returned ${res.status}: ${text.slice(0, 80)}`);
    console.log("PASS  presigned GET round-trip");

    const deleteUrl = await storage().presignDelete(pathname, 5 * 60_000);
    const delRes = await fetch(deleteUrl, { method: "DELETE", redirect: "error" });
    if (!delRes.ok) throw new Error(`presigned DELETE returned ${delRes.status}`);
    console.log("PASS  presigned DELETE");
  } finally {
    await del([pathname], { token }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(`FAIL  live Blob smoke test -> ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
