import fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { kindOf } from "../archive";
import {
  cancelFillJob,
  createFillJob,
  fillJobFile,
  getFillJob,
  releaseFillJob,
  type FillJobView,
} from "../fillJobs";
import { backendConfig, hostAllowed, remoteBaseDir, type BackendConfig } from "./config";
import { downloadToFile, filePrefix, uploadFile, TransferError } from "./http";
import {
  inputKindOf,
  isJobId,
  isOurInputPathname,
  isOurResultPathname,
  isPlainFileName,
  safeFileName,
} from "./paths";

/**
 * Backend job manager for remote fills.
 *
 * A remote job downloads its two inputs from short-lived presigned URLs, feeds the existing
 * local fill engine, streams the produced ZIP to a presigned PUT URL, then deletes the inputs
 * from Blob. Jobs live in this process (like the local fill engine); a restart drops status,
 * while the startup/opportunistic sweep removes stale temp directories.
 *
 * The processor is injectable so the orchestration can be tested end to end without a genuine
 * NetAct template (which is not available in this repository).
 */

export type RemotePhase =
  | "queued"
  | "download"
  | "prepare"
  | "fill"
  | "zip"
  | "upload"
  | "done"
  | "error"
  | "cancelled";

export type RemoteResult = {
  objects: number;
  rows: number;
  errors: number;
  sizeMB: number;
  seconds: number;
  exportTime: string | null;
  errorSamples: string[];
  errorTables: [string, number][];
  unknownLists: [string, number][];
};

export type RemoteJobView = {
  id: string;
  remote: true;
  phase: RemotePhase;
  queuePosition: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  xmlName: string;
  templateName: string;
  bytes: number;
  totalBytes: number;
  objects: number;
  rows: number;
  elapsedSeconds: number;
  etaSeconds: number | null;
  downloadBytes: number;
  downloadTotalBytes: number;
  uploadBytes: number;
  uploadTotalBytes: number;
  result: RemoteResult | null;
  error: string | null;
  retryable: boolean;
  downloadUrl: string | null;
  zipName: string | null;
  resultPathname: string | null;
};

export type RemoteInput = {
  url: string;
  name: string;
  size: number;
  maxBytes: number;
};

export type RemoteJobPayload = {
  id: string;
  xml: RemoteInput;
  template: RemoteInput;
  result: {
    putUrl: string;
    pathname: string;
    name: string;
    maxBytes: number;
  };
  cleanup?: {
    deleteUrls?: string[];
  };
};

export type ProcessorInput = {
  xmlPath: string;
  xmlName: string;
  templatePath: string;
  templateName: string;
};

export type ProcessorView = Pick<
  FillJobView,
  | "id"
  | "phase"
  | "queuePosition"
  | "objects"
  | "rows"
  | "bytes"
  | "totalBytes"
  | "elapsedSeconds"
  | "etaSeconds"
  | "error"
  | "zipName"
> & {
  result: RemoteResult | null;
};

export type RemoteProcessor = {
  start(input: ProcessorInput): ProcessorView;
  get(id: string): ProcessorView | null;
  result(id: string): { path: string; name: string } | null;
  cancel(id: string): boolean;
  release(id: string): Promise<boolean>;
};

const localProcessor: RemoteProcessor = {
  start: (input) =>
    createFillJob({
      xmlPath: input.xmlPath,
      xmlName: input.xmlName,
      templatePath: input.templatePath,
      templateName: input.templateName,
    }),
  get: (id) => getFillJob(id),
  result: (id) => fillJobFile(id, "zip"),
  cancel: (id) => cancelFillJob(id),
  release: (id) => releaseFillJob(id),
};

let processorOverride: RemoteProcessor | null = null;

/** Test seam: swaps the Java-backed processor for a stub. */
export function __setRemoteProcessorForTests(processor: RemoteProcessor | null): void {
  processorOverride = processor;
}

type Job = {
  id: string;
  phase: RemotePhase;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  payload: RemoteJobPayload;
  dir: string;
  processor: RemoteProcessor;
  localJobId: string | null;
  localResult: { path: string; name: string } | null;
  queuePosition: number | null;
  bytes: number;
  totalBytes: number;
  objects: number;
  rows: number;
  elapsedSeconds: number;
  etaSeconds: number | null;
  downloadBytes: number;
  downloadTotalBytes: number;
  uploadBytes: number;
  uploadTotalBytes: number;
  result: RemoteResult | null;
  error: string | null;
  retryable: boolean;
  cancelRequested: boolean;
  inputsReady: boolean;
  abort: AbortController;
};

type Store = { jobs: Map<string, Job> };
const store: Store = ((globalThis as { __netactRemoteJobs?: Store }).__netactRemoteJobs ??= {
  jobs: new Map<string, Job>(),
});

class RemoteValidationError extends Error {}

const isTerminal = (phase: RemotePhase) => phase === "done" || phase === "error" || phase === "cancelled";

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/https?:\/\/[^\s]+/g, "(url)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
}

function validateInput(input: RemoteInput | undefined, kind: "xml" | "template", limits: BackendConfig["limits"]) {
  if (!input || typeof input !== "object") throw new RemoteValidationError(`Missing ${kind} input.`);
  if (typeof input.url !== "string" || input.url.length > 8192) throw new RemoteValidationError(`Invalid ${kind} URL.`);
  if (typeof input.name !== "string" || !isPlainFileName(input.name)) {
    throw new RemoteValidationError(`Invalid ${kind} file name.`);
  }
  if (inputKindOf(input.name) !== kind) throw new RemoteValidationError(`The ${kind} file has the wrong extension.`);
  const limit = kind === "xml" ? limits.maxXmlBytes : limits.maxTemplateBytes;
  if (!Number.isFinite(input.size) || input.size <= 0) throw new RemoteValidationError(`Invalid ${kind} size.`);
  if (input.size > limit) {
    throw new RemoteValidationError(`The ${kind} file exceeds the ${Math.round(limit / 1048576)} MB limit.`);
  }
  if (!Number.isFinite(input.maxBytes) || input.maxBytes <= 0 || input.maxBytes > limit) {
    throw new RemoteValidationError(`Invalid ${kind} size limit.`);
  }
}

function assertAllowedUrl(raw: string, label: string, cfg: BackendConfig): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteValidationError(`Invalid ${label} URL.`);
  }
  if (!hostAllowed(url, cfg)) throw new RemoteValidationError(`The ${label} URL host is not allowed.`);
  return url;
}

function validatePayload(payload: RemoteJobPayload, cfg: BackendConfig): void {
  const limits = cfg.limits;
  if (!payload || typeof payload !== "object") throw new RemoteValidationError("Invalid job payload.");
  if (typeof payload.id !== "string" || !isJobId(payload.id)) throw new RemoteValidationError("Invalid job id.");
  validateInput(payload.xml, "xml", limits);
  validateInput(payload.template, "template", limits);
  assertAllowedUrl(payload.xml.url, "xml input", cfg);
  assertAllowedUrl(payload.template.url, "template input", cfg);

  const result = payload.result;
  if (!result || typeof result !== "object") throw new RemoteValidationError("Missing result destination.");
  if (typeof result.putUrl !== "string" || result.putUrl.length > 8192) {
    throw new RemoteValidationError("Invalid result upload URL.");
  }
  assertAllowedUrl(result.putUrl, "result upload", cfg);
  if (typeof result.pathname !== "string" || !isOurResultPathname(result.pathname)) {
    throw new RemoteValidationError("Invalid result pathname.");
  }
  if (!result.pathname.startsWith(`netact/results/${payload.id}/`)) {
    throw new RemoteValidationError("The result pathname does not belong to this job.");
  }
  if (typeof result.name !== "string" || !/^[A-Za-z0-9._-]+\.zip$/i.test(result.name)) {
    throw new RemoteValidationError("Invalid result file name.");
  }
  if (!Number.isFinite(result.maxBytes) || result.maxBytes <= 0 || result.maxBytes > limits.maxResultBytes) {
    throw new RemoteValidationError("Invalid result size limit.");
  }

  const urls = payload.cleanup?.deleteUrls;
  if (urls !== undefined) {
    if (!Array.isArray(urls) || urls.length > 4 || urls.some((u) => typeof u !== "string" || u.length > 8192)) {
      throw new RemoteValidationError("Invalid cleanup URLs.");
    }
    for (const url of urls) assertAllowedUrl(url, "cleanup", cfg);
  }

  // Blob input URLs must point at one of our own temporary upload pathnames. Custom storage
  // providers (tests/self-hosting) are governed by the host allowlist instead.
  for (const input of [payload.xml, payload.template]) {
    try {
      const url = new URL(input.url);
      if (
        (url.hostname === "blob.vercel-storage.com" || url.hostname.endsWith(".blob.vercel-storage.com")) &&
        !isOurInputPathname(url.pathname.replace(/^\/+/, ""))
      ) {
        throw new RemoteValidationError("Invalid input pathname.");
      }
    } catch (error) {
      if (error instanceof RemoteValidationError) throw error;
      throw new RemoteValidationError("Invalid input URL.");
    }
  }
}

function view(job: Job): RemoteJobView {
  const now = job.finishedAt ?? Date.now();
  const elapsed = job.startedAt ? Math.max(0, Math.round((now - job.startedAt) / 1000)) : 0;
  return {
    id: job.id,
    remote: true,
    phase: job.phase,
    queuePosition: job.queuePosition,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    xmlName: job.payload.xml.name,
    templateName: job.payload.template.name,
    bytes: job.bytes,
    totalBytes: job.totalBytes,
    objects: job.objects,
    rows: job.rows,
    elapsedSeconds: elapsed,
    etaSeconds: job.etaSeconds,
    downloadBytes: job.downloadBytes,
    downloadTotalBytes: job.downloadTotalBytes,
    uploadBytes: job.uploadBytes,
    uploadTotalBytes: job.uploadTotalBytes,
    result: job.result,
    error: job.error,
    retryable: job.retryable,
    downloadUrl: null,
    zipName: job.result ? job.payload.result.name : null,
    resultPathname: job.phase === "done" ? job.payload.result.pathname : null,
  };
}

export function getRemoteJob(id: string): RemoteJobView | null {
  const job = store.jobs.get(id);
  return job ? view(job) : null;
}

export function createRemoteJob(
  payload: RemoteJobPayload,
  processor: RemoteProcessor = processorOverride ?? localProcessor,
): RemoteJobView {
  const cfg = backendConfig();
  validatePayload(payload, cfg);

  const existing = store.jobs.get(payload.id);
  if (existing) return view(existing);

  const job: Job = {
    id: payload.id,
    phase: "queued",
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    payload,
    dir: path.join(remoteBaseDir(), payload.id),
    processor,
    localJobId: null,
    localResult: null,
    queuePosition: null,
    bytes: 0,
    totalBytes: 0,
    objects: 0,
    rows: 0,
    elapsedSeconds: 0,
    etaSeconds: null,
    downloadBytes: 0,
    downloadTotalBytes: payload.xml.size + payload.template.size,
    uploadBytes: 0,
    uploadTotalBytes: 0,
    result: null,
    error: null,
    retryable: false,
    cancelRequested: false,
    inputsReady: false,
    abort: new AbortController(),
  };
  store.jobs.set(job.id, job);
  void sweepRemoteJobs().catch(() => {});
  void runJob(job, cfg).catch((error) => failJob(job, error));
  return view(job);
}

async function runJob(job: Job, cfg: BackendConfig): Promise<void> {
  job.phase = "download";
  job.startedAt = job.startedAt ?? Date.now();
  job.finishedAt = null;
  job.error = null;
  await fsp.mkdir(job.dir, { recursive: true });

  const xmlPath = path.join(job.dir, `xml-${safeFileName(job.payload.xml.name)}`);
  const templatePath = path.join(job.dir, `template-${safeFileName(job.payload.template.name)}`);

  let xmlBytes = 0;
  let templateBytes = 0;
  const transferConfig = {
    allowedHosts: cfg.allowedHosts,
    allowHttp: cfg.allowHttp,
    timeoutMs: cfg.downloadTimeoutMs,
    signal: job.abort.signal,
  };

  await Promise.all([
    downloadToFile(job.payload.xml.url, xmlPath, {
      ...transferConfig,
      maxBytes: Math.min(job.payload.xml.maxBytes, cfg.limits.maxXmlBytes),
      onProgress: (n) => {
        xmlBytes = n;
        job.downloadBytes = xmlBytes + templateBytes;
      },
    }),
    downloadToFile(job.payload.template.url, templatePath, {
      ...transferConfig,
      maxBytes: Math.min(job.payload.template.maxBytes, cfg.limits.maxTemplateBytes),
      onProgress: (n) => {
        templateBytes = n;
        job.downloadBytes = xmlBytes + templateBytes;
      },
    }),
  ]);

  if (job.cancelRequested) return cancelledJob(job);

  const [xmlHead, templateHead] = await Promise.all([filePrefix(xmlPath), filePrefix(templatePath)]);
  const xmlKind = kindOf(job.payload.xml.name, xmlHead);
  if (xmlKind !== "xml" && xmlKind !== "rar" && xmlKind !== "gz") {
    // Magic-byte mismatch: re-running the same files would fail identically, so do not offer
    // a retry for this class of error.
    throw new RemoteValidationError(
      xmlKind === "zip"
        ? "ZIP archives are not supported: upload the XML itself, an XML.gz, or a RAR."
        : "The export does not look like a RAML XML (or a RAR/GZ containing one).",
    );
  }
  if (kindOf(job.payload.template.name, templateHead) !== "mdb") {
    throw new RemoteValidationError("The template does not look like an Access .mdb/.accdb database.");
  }
  job.inputsReady = true;
  job.downloadBytes = job.downloadTotalBytes;
  job.phase = "prepare";

  const local = job.processor.start({
    xmlPath,
    xmlName: job.payload.xml.name,
    templatePath,
    templateName: job.payload.template.name,
  });
  job.localJobId = local.id;
  job.queuePosition = local.queuePosition;
  job.phase = local.phase as RemotePhase;

  while (true) {
    if (job.cancelRequested) return cancelledJob(job);
    const current = job.localJobId ? job.processor.get(job.localJobId) : null;
    if (!current) throw new Error("The local fill job disappeared. Please start the job again.");
    job.queuePosition = current.queuePosition;
    job.bytes = current.bytes;
    job.totalBytes = current.totalBytes;
    job.objects = current.objects;
    job.rows = current.rows;
    job.elapsedSeconds = current.elapsedSeconds;
    job.etaSeconds = current.etaSeconds;

    if (current.phase === "done") break;
    if (current.phase === "error") throw new Error(current.error || "The MDB fill failed.");
    if (current.phase === "cancelled") return cancelledJob(job);
    job.phase = current.phase as RemotePhase;
    await delay(cfg.pollIntervalMs);
  }

  const resultFile = job.localJobId ? job.processor.result(job.localJobId) : null;
  if (!resultFile) throw new Error("The fill finished but its ZIP result is missing.");
  job.localResult = resultFile;
  job.phase = "upload";
  job.uploadBytes = 0;
  job.uploadTotalBytes = await fsp.stat(resultFile.path).then((s) => s.size).catch(() => 0);

  await uploadFile(job.payload.result.putUrl, resultFile.path, {
    allowedHosts: cfg.allowedHosts,
    allowHttp: cfg.allowHttp,
    timeoutMs: cfg.uploadTimeoutMs,
    maxBytes: job.payload.result.maxBytes,
    contentType: "application/zip",
    signal: job.abort.signal,
    onProgress: (n) => {
      job.uploadBytes = n;
    },
  });

  if (job.cancelRequested) return cancelledJob(job);

  const size = await fsp.stat(resultFile.path).then((s) => s.size).catch(() => 0);
  const current = job.localJobId ? job.processor.get(job.localJobId) : null;
  job.result = current?.result
    ? { ...current.result, sizeMB: Math.round(size / 1048576) }
    : {
        objects: job.objects,
        rows: job.rows,
        errors: 0,
        sizeMB: Math.round(size / 1048576),
        seconds: Math.round((Date.now() - (job.startedAt ?? Date.now())) / 1000),
        exportTime: null,
        errorSamples: [],
        errorTables: [],
        unknownLists: [],
      };
  job.phase = "done";
  job.finishedAt = Date.now();
  job.uploadBytes = size;
  job.uploadTotalBytes = size;
  job.retryable = false;

  await releaseLocal(job);
  await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
  void cleanupInputs(job.payload.cleanup?.deleteUrls ?? [], cfg).catch(() => {});
}

function cancelledJob(job: Job): void {
  job.phase = "cancelled";
  job.finishedAt = Date.now();
  job.error = null;
  job.retryable = false;
  void fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
  void releaseLocal(job).catch(() => {});
}

async function releaseLocal(job: Job): Promise<void> {
  if (!job.localJobId) return;
  const id = job.localJobId;
  job.localJobId = null;
  await job.processor.release(id).catch(() => false);
}

function failJob(job: Job, error: unknown): void {
  if (job.cancelRequested) {
    cancelledJob(job);
    return;
  }
  job.phase = "error";
  job.error = safeMessage(error);
  job.finishedAt = Date.now();
  // Transfer, fill and upload failures are retryable (inputs and/or the generated ZIP stay on
  // disk). A file-content mismatch is not: retrying the same bytes cannot succeed.
  job.retryable = !(error instanceof RemoteValidationError);
  // Keep downloaded inputs on failure so a retry does not re-transfer 175 MB. A successful
  // upload is the only point where the temp directory and Blob inputs are removed.
  void (async () => {
    if (job.localJobId) {
      const current = job.processor.get(job.localJobId);
      // Keep the local ZIP only when the failure happened during upload (it can be re-uploaded).
      if (!current || current.phase !== "done") await releaseLocal(job);
    }
  })();
}

export async function retryRemoteJob(id: string): Promise<RemoteJobView | null> {
  const job = store.jobs.get(id);
  if (!job) return null;
  if (job.phase !== "error" || !job.retryable) return getRemoteJob(id);
  await releaseLocal(job);
  // Start clean: a partially downloaded input or a stale ZIP must never be reused.
  await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
  job.phase = "queued";
  job.error = null;
  job.retryable = false;
  job.finishedAt = null;
  job.startedAt = Date.now();
  job.result = null;
  job.downloadBytes = 0;
  job.uploadBytes = 0;
  job.uploadTotalBytes = 0;
  job.localResult = null;
  job.inputsReady = false;
  job.abort = new AbortController();
  job.cancelRequested = false;
  void runJob(job, backendConfig()).catch((error) => failJob(job, error));
  return view(job);
}

export function cancelRemoteJob(id: string): boolean {
  const job = store.jobs.get(id);
  if (!job || isTerminal(job.phase) || job.cancelRequested) return false;
  // Downloads can be aborted immediately. A running Java fill cannot, matching local behaviour.
  if (job.phase === "download" || job.phase === "queued" || job.phase === "prepare") {
    job.cancelRequested = true;
    job.abort.abort();
    return true;
  }
  if (job.phase === "upload") {
    // The local fill is already finished; aborting the result transfer is safe and immediate.
    job.cancelRequested = true;
    job.abort.abort();
    return true;
  }
  if (job.phase === "fill" || job.phase === "zip") {
    const local = job.localJobId ? job.processor.cancel(job.localJobId) : false;
    if (local) return true;
    return false;
  }
  return false;
}

/** Removes finished jobs (and any orphaned directories) older than the TTL. */
export async function sweepRemoteJobs(olderThanMs?: number): Promise<number> {
  const ttl =
    olderThanMs ??
    (Number(process.env.NETACT_REMOTE_JOB_TTL_HOURS) || 12) * 3600_000;
  const cutoff = Date.now() - ttl;
  let removed = 0;
  const entries = await fsp.readdir(remoteBaseDir(), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const job = store.jobs.get(entry.name);
    if (job && !isTerminal(job.phase)) continue;
    const dir = path.join(remoteBaseDir(), entry.name);
    const st = await fsp.stat(dir).catch(() => null);
    if (!st || st.mtimeMs >= cutoff) continue;
    store.jobs.delete(entry.name);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    removed += 1;
  }
  for (const [id, job] of store.jobs) {
    if (isTerminal(job.phase) && (job.finishedAt ?? job.createdAt) < cutoff) store.jobs.delete(id);
  }
  return removed;
}

/** Test helper: clears in-memory jobs. */
export function __resetRemoteJobsForTests(): void {
  store.jobs.clear();
}

async function cleanupInputs(urls: string[], cfg: BackendConfig): Promise<void> {
  await Promise.all(
    urls.map(async (raw) => {
      try {
        const url = new URL(raw);
        if (!hostAllowed(url, cfg)) return;
        const res = await fetch(url, {
          method: "DELETE",
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Cleanup is best-effort; TTL on the uploaded objects is the safety net.
      }
    }),
  );
}

export { RemoteValidationError, safeMessage };
export type { TransferError };
