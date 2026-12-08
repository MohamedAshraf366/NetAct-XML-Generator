import { NextResponse } from "next/server";
import { authorizeBackend, readBackendBody } from "@/lib/remote/backendAuth";
import { createRemoteJob, RemoteValidationError, safeMessage } from "@/lib/remote/jobManager";
import type { RemoteJobPayload } from "@/lib/remote/jobManager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Creates a remote fill job. The work runs in this Node process after the 202 response. */
export async function POST(request: Request) {
  const body = await readBackendBody(request);
  if ("response" in body) return body.response;
  const raw = body.raw;
  const auth = await authorizeBackend(request, raw);
  if (!auth.ok) return auth.response;

  let payload: RemoteJobPayload;
  try {
    payload = JSON.parse(raw) as RemoteJobPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  try {
    const job = createRemoteJob(payload);
    return NextResponse.json({ job }, { status: 202 });
  } catch (error) {
    if (error instanceof RemoteValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("remote job creation failed", safeMessage(error));
    return NextResponse.json({ error: "Could not create the fill job." }, { status: 500 });
  }
}
