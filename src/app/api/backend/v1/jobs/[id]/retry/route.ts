import { NextResponse } from "next/server";
import { authorizeBackend, readBackendBody } from "@/lib/remote/backendAuth";
import { retryRemoteJob } from "@/lib/remote/jobManager";
import { isJobId } from "@/lib/remote/paths";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Context = { params: Promise<{ id: string }> };

/** Re-runs a failed job from its original presigned URLs while they remain valid. */
export async function POST(request: Request, { params }: Context) {
  const body = await readBackendBody(request);
  if ("response" in body) return body.response;
  const raw = body.raw;
  const auth = await authorizeBackend(request, raw);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!isJobId(id)) return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  const job = await retryRemoteJob(id);
  if (!job) return NextResponse.json({ error: "Job not found." }, { status: 404 });
  if (job.phase !== "error" && job.phase !== "queued" && job.phase !== "download" && job.phase !== "prepare") {
    return NextResponse.json({ job }, { status: 200 });
  }
  return NextResponse.json({ job }, { status: 202 });
}
