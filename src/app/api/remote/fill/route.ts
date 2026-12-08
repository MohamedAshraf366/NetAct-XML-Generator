import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { BackendCallError, callBackend, backendFailure } from "@/lib/remote/backendClient";
import { frontendConfig, isRemoteMode, type FrontendConfig } from "@/lib/remote/config";
import {
  baseName,
  inputKindOf,
  isJobId,
  isOurInputPathname,
  isOurResultPathname,
  isPlainFileName,
  limitFor,
  resultPathname,
} from "@/lib/remote/paths";
import { verifyUploadTicket, type UploadTicket } from "@/lib/remote/protocol";
import { storage, describeStorageError, type BlobHead } from "@/lib/remote/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type UploadRef = { pathname?: unknown; name?: unknown; size?: unknown; ticket?: unknown };
type FillBody = { xml?: UploadRef; template?: UploadRef; retry?: unknown };

type RemoteJobJson = {
  id: string;
  phase: string;
  resultPathname?: string | null;
  downloadUrl?: string | null;
  [key: string]: unknown;
};

class HttpError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

async function configOrThrow(): Promise<FrontendConfig> {
  try {
    return frontendConfig();
  } catch (error) {
    throw new HttpError(error instanceof Error ? error.message : "Remote processing is not configured.", 503);
  }
}

async function headWithRetry(pathname: string) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await storage().head(pathname);
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
  }
  return null;
}

async function validateRef(
  ref: UploadRef | undefined,
  kind: "xml" | "template",
  cfg: FrontendConfig,
): Promise<{ ticket: UploadTicket; head: BlobHead }> {
  if (!ref || typeof ref !== "object") throw new HttpError(`Choose the ${kind === "xml" ? "RAML XML export" : "NetAct dump template"}.`);
  const verified = verifyUploadTicket(cfg.uploadTicketSecret, String(ref.ticket ?? ""));
  if (!verified.ok) throw new HttpError(verified.error);
  const ticket = verified.ticket;
  if (ticket.kind !== kind) throw new HttpError("The upload does not match the selected input.");
  if (typeof ref.pathname !== "string" || ref.pathname !== ticket.pathname) {
    throw new HttpError("The uploaded file does not match its authorization.");
  }
  if (!isOurInputPathname(ticket.pathname)) throw new HttpError("Invalid upload pathname.");
  if (!isPlainFileName(ticket.name) || inputKindOf(ticket.name) !== kind) {
    throw new HttpError("The uploaded file name or type is invalid.");
  }

  const head = await headWithRetry(ticket.pathname);
  if (!head) throw new HttpError("The uploaded file is not available yet. Wait a moment and try again.", 409);
  if (head.size <= 0) throw new HttpError("The uploaded file is empty.");
  const limit = limitFor(kind, cfg.limits);
  if (head.size > limit) {
    throw new HttpError(
      `The ${kind === "xml" ? "export" : "template"} is larger than the ${Math.round(limit / 1048576)} MB limit.`,
      413,
    );
  }
  return { ticket, head };
}

async function enrich(job: RemoteJobJson, cfg: FrontendConfig): Promise<RemoteJobJson> {
  if (job.phase !== "done" || typeof job.resultPathname !== "string") return job;
  if (!isOurResultPathname(job.resultPathname)) {
    job.downloadUrl = null;
    return job;
  }
  try {
    job.downloadUrl = await storage().presignGet(job.resultPathname, cfg.downloadUrlTtlMs);
  } catch (error) {
    console.error("could not presign the result download", describeStorageError(error));
    job.downloadUrl = null;
  }
  return job;
}

function jobFrom(response: { body: unknown }): RemoteJobJson {
  const body = response.body as { job?: RemoteJobJson } | null;
  if (!body?.job || typeof body.job.id !== "string" || typeof body.job.phase !== "string") {
    throw new HttpError("The processing server returned an invalid job.", 502);
  }
  return body.job;
}

/** Starts a remote fill (JSON only) or retries a failed one. */
export async function POST(request: Request) {
  if (!isRemoteMode()) return json({ error: "Not found." }, 404);

  try {
    const cfg = await configOrThrow();
    let body: FillBody;
    try {
      body = (await request.json()) as FillBody;
    } catch {
      throw new HttpError("Invalid JSON body.");
    }

    const retryId = typeof body.retry === "string" ? body.retry : new URL(request.url).searchParams.get("retry");
    if (retryId) {
      if (!isJobId(retryId)) throw new HttpError("Invalid job id.");
      const response = await callBackend("POST", `/api/backend/v1/jobs/${retryId}/retry`, undefined);
      if (response.status === 404) {
        throw new HttpError("The processing server no longer has this job. Start the dump again.", 404);
      }
      if (!response.ok) throw new HttpError(backendFailure(response), 502);
      const job = await enrich(jobFrom(response), cfg);
      return json({ job }, 202);
    }

    const xml = await validateRef(body.xml, "xml", cfg);
    const netactTemplate = await validateRef(body.template, "template", cfg);
    if (xml.ticket.pathname === netactTemplate.ticket.pathname) throw new HttpError("Choose two different files.");

    const jobId = randomBytes(12).toString("hex");
    const resultPath = resultPathname(jobId, xml.ticket.name);
    const resultValidUntil = Date.now() + cfg.resultUrlTtlMs;

    const [xmlUrl, templateUrl, resultPutUrl, xmlDeleteUrl, templateDeleteUrl] = await Promise.all([
      storage().presignGet(xml.ticket.pathname, cfg.inputUrlTtlMs),
      storage().presignGet(netactTemplate.ticket.pathname, cfg.inputUrlTtlMs),
      storage().presignPut(resultPath, {
        maxBytes: cfg.limits.maxResultBytes,
        ttlDays: cfg.resultTtlDays,
        validUntilMs: resultValidUntil,
        contentType: "application/zip",
      }),
      storage().presignDelete(xml.ticket.pathname, cfg.resultUrlTtlMs),
      storage().presignDelete(netactTemplate.ticket.pathname, cfg.resultUrlTtlMs),
    ]);

    const payload = {
      id: jobId,
      xml: {
        url: xmlUrl,
        name: xml.ticket.name,
        size: xml.head.size,
        maxBytes: limitFor("xml", cfg.limits),
      },
      template: {
        url: templateUrl,
        name: netactTemplate.ticket.name,
        size: netactTemplate.head.size,
        maxBytes: limitFor("template", cfg.limits),
      },
      result: {
        putUrl: resultPutUrl,
        pathname: resultPath,
        name: `${baseName(xml.ticket.name)}.zip`,
        maxBytes: cfg.limits.maxResultBytes,
      },
      cleanup: { deleteUrls: [xmlDeleteUrl, templateDeleteUrl] },
    };

    const response = await callBackend("POST", "/api/backend/v1/jobs", JSON.stringify(payload));
    if (response.status === 400) throw new HttpError(backendFailure(response), 400);
    if (!response.ok) throw new HttpError(backendFailure(response), 502);
    const job = await enrich(jobFrom(response), cfg);
    return json({ job }, 202);
  } catch (error) {
    return errorResponse(error);
  }
}

/** Returns backend status and, when finished, a fresh short-lived download URL. */
export async function GET(request: Request) {
  if (!isRemoteMode()) return json({ error: "Not found." }, 404);

  try {
    const cfg = await configOrThrow();
    const id = new URL(request.url).searchParams.get("job") ?? "";
    if (!isJobId(id)) throw new HttpError("Invalid job id.");
    const response = await callBackend("GET", `/api/backend/v1/jobs/${id}`);
    if (response.status === 404) throw new HttpError("Job not found. The processing server may have restarted.", 404);
    if (!response.ok) throw new HttpError(backendFailure(response), 502);
    const job = await enrich(jobFrom(response), cfg);
    return json({ job });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  if (!isRemoteMode()) return json({ error: "Not found." }, 404);

  try {
    await configOrThrow();
    const id = new URL(request.url).searchParams.get("job") ?? "";
    if (!isJobId(id)) throw new HttpError("Invalid job id.");
    const response = await callBackend("DELETE", `/api/backend/v1/jobs/${id}`);
    if (response.status === 404) throw new HttpError("Job not found.", 404);
    if (!response.ok) throw new HttpError(backendFailure(response), 409);
    return json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}

function errorResponse(error: unknown) {
  if (error instanceof HttpError) return json({ error: error.message }, error.status);
  if (error instanceof BackendCallError) return json({ error: error.message }, 502);
  console.error("remote proxy failed", error instanceof Error ? error.message : String(error));
  return json({ error: "Could not reach the processing service." }, 502);
}
