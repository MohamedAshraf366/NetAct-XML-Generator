import { NextResponse } from "next/server";
import { isBackendRole } from "@/lib/remote/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Unauthenticated liveness probe for Docker/VPS health checks. It exposes no secrets. */
export async function GET() {
  if (!isBackendRole()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  return NextResponse.json({ ok: true, role: "backend" });
}
