import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse } from "next/server";
import { frontendConfig, isRemoteMode } from "@/lib/remote/config";
import { isOurInputPathname, inputKindOf, limitFor } from "@/lib/remote/paths";
import { verifyUploadTicket } from "@/lib/remote/protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Token exchange for a browser→Blob client upload. The file body goes straight from the browser
 * to Vercel Blob; this Function only sees `blob.generate-client-token` JSON.
 *
 * Authentication is capability-based: the browser must present the ticket minted by
 * /api/remote/uploads (HMAC-signed, 2 h, bound to one pathname/kind/size). No Blob token or
 * backend secret is ever returned to the browser.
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

  let body: HandleUploadBody;
  try {
    body = (await request.json()) as HandleUploadBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  try {
    const result = await handleUpload({
      body,
      request,
      token: process.env.BLOB_READ_WRITE_TOKEN,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        const verified = verifyUploadTicket(cfg.uploadTicketSecret, clientPayload ?? "");
        if (!verified.ok) throw new Error(verified.error);
        const ticket = verified.ticket;
        if (pathname !== ticket.pathname) throw new Error("The upload path does not match its authorization.");
        if (!isOurInputPathname(pathname)) throw new Error("Invalid upload pathname.");
        if (inputKindOf(ticket.name) !== ticket.kind) throw new Error("The upload file type does not match its authorization.");

        const limit = Math.min(ticket.max, limitFor(ticket.kind, cfg.limits));
        return {
          // The authoritative type check is the magic-byte validation after download on the
          // backend; MIME types reported by browsers are not trustworthy.
          maximumSizeInBytes: limit,
          addRandomSuffix: false,
          allowOverwrite: false,
          // The Vercel client upload token defaults to 1 hour. A large export on a slow uplink
          // can take longer, so let it live for the remaining ticket lifetime (default 2 h).
          validUntil: ticket.exp,
          ttlDays: cfg.uploadTtlDays,
          tokenPayload: JSON.stringify({ id: ticket.id, kind: ticket.kind }),
        };
      },
    });

    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not authorize the upload.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
