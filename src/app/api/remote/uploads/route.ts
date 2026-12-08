import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { frontendConfig, isRemoteMode } from "@/lib/remote/config";
import { isPlainFileName, inputKindOf, limitFor, uploadPathname } from "@/lib/remote/paths";
import { issueUploadTicket } from "@/lib/remote/protocol";
import { storage } from "@/lib/remote/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MULTIPART_THRESHOLD = 8 * 1024 * 1024;

type Body = { kind?: unknown; name?: unknown; size?: unknown };

/**
 * Issues a short-lived, single-file upload ticket for a direct browser→Blob upload.
 *
 * This endpoint receives metadata only (a few hundred bytes), which is what keeps a 54 MB RAR
 * away from the Vercel Function body limit. The ticket is bound to one pathname, kind and size.
 */
export async function POST(request: Request) {
  if (!isRemoteMode()) return NextResponse.json({ error: "Not found." }, { status: 404 });

  let cfg;
  try {
    cfg = frontendConfig();
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Remote uploads are not configured." },
      { status: 503 },
    );
  }

  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const kind = body.kind;
  const name = body.name;
  const size = Number(body.size);
  if (kind !== "xml" && kind !== "template") {
    return NextResponse.json({ error: "Choose either the RAML export or the template." }, { status: 400 });
  }
  if (typeof name !== "string" || !isPlainFileName(name) || inputKindOf(name) !== kind) {
    return NextResponse.json(
      {
        error:
          kind === "xml"
            ? "The export must be a .xml, .xml.gz, .gz or .rar file."
            : "The template must be an .mdb or .accdb file.",
      },
      { status: 400 },
    );
  }
  const limit = limitFor(kind, cfg.limits);
  if (!Number.isFinite(size) || size <= 0) {
    return NextResponse.json({ error: "The selected file is empty." }, { status: 400 });
  }
  if (size > limit) {
    return NextResponse.json(
      { error: `The file is larger than the ${Math.round(limit / 1048576)} MB limit.` },
      { status: 413 },
    );
  }

  const uploadId = randomBytes(8).toString("hex");
  const pathname = uploadPathname(uploadId, kind, name);
  const now = Date.now();
  const ticket = issueUploadTicket(cfg.uploadTicketSecret, {
    v: 1,
    id: uploadId,
    kind,
    pathname,
    name,
    size,
    max: limit,
    iat: now,
    exp: now + cfg.uploadTicketTtlMs,
  });

  // Opportunistic cleanup of abandoned uploads; Blob TTL is the second safety net.
  void storage().sweepUploads(cfg.sweepUploadsOlderMs).catch(() => {});

  return NextResponse.json({
    ticket,
    pathname,
    maxBytes: limit,
    uploadUrl: "/api/remote/blob",
    multipart: size >= MULTIPART_THRESHOLD,
  });
}
