import { NextResponse } from "next/server";
import { authorizeBackend, readBackendBody } from "@/lib/remote/backendAuth";
import { cancelRemoteJob, getRemoteJob } from "@/lib/remote/jobManager";
import { isJobId } from "@/lib/remote/paths";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const body = await readBackendBody(request);
  if ("response" in body) return body.response;
  const raw = body.raw;
  const auth = await authorizeBackend(request, raw);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!isJobId(id)) return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  const job = getRemoteJob(id);
  if (!job) return NextResponse.json({ error: "Job not found." }, { status: 404 });
  return NextResponse.json({ job });
}

export async function DELETE(request: Request, { params }: Context) {
  const body = await readBackendBody(request);
  if ("response" in body) return body.response;
  const raw = body.raw;
  const auth = await authorizeBackend(request, raw);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!isJobId(id)) return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  if (!getRemoteJob(id)) return NextResponse.json({ error: "Job not found." }, { status: 404 });
  if (!cancelRemoteJob(id)) {
    return NextResponse.json({ error: "This job can no longer be cancelled." }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}
