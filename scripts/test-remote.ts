/**
 * npm run test:remote - offline integration tests for the Vercel + Docker split deployment.
 *
 * Covers HMAC request authentication and replay rejection, upload tickets, host allowlists,
 * path/type validation, streamed downloads/uploads against a local HTTP storage server,
 * backend job orchestration with a stubbed Java fill processor, backend route handlers, and
 * the Vercel-side proxy routes with a fake Blob provider and fake signed backend.
 *
 * A genuine NetAct template is not required: the processor is stubbed, while every transfer,
 * validation, status, cleanup, retry and cancel path around it is exercised for real.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { downloadToFile, uploadFile } from "../src/lib/remote/http";
import { frontendConfig, backendConfig, hostAllowed, normalizeBackendUrl, remoteBaseDir, remoteLimits } from "../src/lib/remote/config";
import {
  __resetRemoteJobsForTests,
  __setRemoteProcessorForTests,
  cancelRemoteJob,
  createRemoteJob,
  getRemoteJob,
  RemoteValidationError,
  retryRemoteJob,
  type RemoteJobPayload,
  type RemoteProcessor,
} from "../src/lib/remote/jobManager";
import {
  baseName,
  inputKindOf,
  isOurInputPathname,
  isOurResultPathname,
  isPlainFileName,
  resultPathname,
  safeFileName,
  uploadPathname,
} from "../src/lib/remote/paths";
import { issueUploadTicket, resetReplayCacheForTests, signRequest, verifyRequest, verifyUploadTicket } from "../src/lib/remote/protocol";
import { __setStorageProviderForTests, type StorageProvider } from "../src/lib/remote/storage";
import { POST as backendCreateJob } from "../src/app/api/backend/v1/jobs/route";
import { GET as backendGetJob, DELETE as backendDeleteJob } from "../src/app/api/backend/v1/jobs/[id]/route";
import { POST as backendRetryJob } from "../src/app/api/backend/v1/jobs/[id]/retry/route";
import { GET as backendHealth } from "../src/app/api/backend/health/route";
import { POST as remoteUploads } from "../src/app/api/remote/uploads/route";
import { POST as remoteFill, GET as remoteFillGet } from "../src/app/api/remote/fill/route";
import { POST as remoteBlob } from "../src/app/api/remote/blob/route";
import { GET as localFillGet } from "../src/app/api/fill/route";

const TEST_SECRET = "0123456789abcdef".repeat(4);
const WRONG_SECRET = "fedcba9876543210".repeat(4);
const TICKET_SECRET = "0011223344556677".repeat(4);

let pass = 0;
let fail = 0;
function ok(condition: boolean, label: string, extra = ""): void {
  if (condition) pass += 1;
  else fail += 1;
  console.log(`${condition ? "PASS" : "FAIL"}  ${label}${extra ? ` -> ${extra}` : ""}`);
}
function expectThrows(fn: () => unknown, re: RegExp, label: string): void {
  try {
    fn();
    ok(false, label, "no error");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ok(re.test(message), label, message.slice(0, 120));
  }
}
async function expectRejects(promise: Promise<unknown>, re: RegExp, label: string): Promise<void> {
  try {
    await promise;
    ok(false, label, "no error");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ok(re.test(message), label, message.slice(0, 160));
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() > deadline) return false;
    await sleep(10);
  }
}
async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}
function hashBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/* -------------------------------------------------------------------------------------------- */
/* Local storage + fake backend HTTP server                                                      */
/* -------------------------------------------------------------------------------------------- */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "netact-remote-test-"));
const xmlBuf = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><cmData>${"x".repeat(4096)}</cmData>`);
const templateBuf = Buffer.alloc(128);
templateBuf.write("Standard Jet DB", 4, "ascii");
const xmlPath = path.join(tmpRoot, "export.xml");
const templatePath = path.join(tmpRoot, "template.mdb");
fs.writeFileSync(xmlPath, xmlBuf);
fs.writeFileSync(templatePath, templateBuf);

const BIG_BYTES = 64 * 1024 * 1024;
const bigPath = path.join(tmpRoot, "big.xml");
{
  const fd = fs.openSync(bigPath, "w");
  const first = Buffer.alloc(1024 * 1024, "y");
  Buffer.from(`<?xml version="1.0"?><cmData>`, "utf8").copy(first, 0);
  const rest = Buffer.alloc(1024 * 1024, "y");
  for (let i = 0; i < BIG_BYTES / (1024 * 1024); i += 1) fs.writeSync(fd, i === 0 ? first : rest);
  fs.closeSync(fd);
}

let base = "";
const hits = { flakyDownload: 0, flakyPut: 0, cleanup: [] as string[], uploads: [] as Array<{ path: string; size: number; hash: string }> };
const frontendCapture: { payload: RemoteJobPayload | null } = { payload: null };
const readFrontendCapture = (): RemoteJobPayload | null => frontendCapture.payload;

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function sendBuffer(res: http.ServerResponse, body: Buffer, contentType = "application/octet-stream"): void {
  res.writeHead(200, { "content-type": contentType, "content-length": String(body.length) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch((error) => {
    console.error("test server error", error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end("test server error");
  });
});

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = url.pathname;

  // Fake signed backend used by the Vercel proxy-route tests.
  if (route.startsWith("/api/backend/v1/jobs")) {
    const raw = (await readRequestBody(req)).toString("utf8");
    const plainHeaders: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      plainHeaders[name] = Array.isArray(value) ? value.join(",") : value;
    }
    const verified = verifyRequest(TEST_SECRET, {
      method: req.method ?? "GET",
      path: route,
      body: raw,
      headers: plainHeaders,
    });
    if (!verified.ok) {
      res.writeHead(verified.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: verified.error }));
      return;
    }
    if (req.method === "POST" && route === "/api/backend/v1/jobs") {
      frontendCapture.payload = JSON.parse(raw) as RemoteJobPayload;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ job: { id: frontendCapture.payload.id, phase: "queued" } }));
      return;
    }
    const match = route.match(/^\/api\/backend\/v1\/jobs\/([0-9a-f]{24})$/);
    if (req.method === "GET" && match) {
      const resultPathname = frontendCapture.payload?.result.pathname ?? `netact/results/${match[1]}/export.zip`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ job: { id: match[1], phase: "done", resultPathname } }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "fake backend: not found" }));
    return;
  }

  if (req.method === "GET" && route === "/inputs/export.xml") return sendBuffer(res, xmlBuf, "application/xml");
  if (req.method === "GET" && route === "/inputs/template.mdb") return sendBuffer(res, templateBuf);
  if (req.method === "GET" && route === "/inputs/bad.xml") return sendBuffer(res, templateBuf);
  if (req.method === "GET" && route === "/big.xml") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(BIG_BYTES) });
    fs.createReadStream(bigPath, { highWaterMark: 1024 * 1024 }).pipe(res);
    return;
  }
  if (req.method === "GET" && route === "/flaky-download") {
    hits.flakyDownload += 1;
    if (hits.flakyDownload === 1) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("try later");
      return;
    }
    return sendBuffer(res, xmlBuf, "application/xml");
  }
  if (req.method === "GET" && route === "/redirect") {
    res.writeHead(302, { location: "/inputs/export.xml" });
    res.end();
    return;
  }
  if (req.method === "GET" && route === "/slow-download") {
    res.writeHead(200, { "content-type": "application/xml", "content-length": String(xmlBuf.length) });
    let offset = 0;
    const timer = setInterval(() => {
      if (offset >= xmlBuf.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      const next = Math.min(offset + 128, xmlBuf.length);
      res.write(xmlBuf.subarray(offset, next));
      offset = next;
    }, 15);
    const stop = () => clearInterval(timer);
    req.on("close", stop);
    res.on("close", stop);
    return;
  }
  if (req.method === "PUT" && route === "/slow-upload") {
    req.on("data", () => {});
    req.on("close", () => res.destroy());
    return; // never respond: the client abort must win
  }
  if (req.method === "PUT" && (route === "/upload-result" || route === "/flaky-put")) {
    const body = await readRequestBody(req);
    if (route === "/flaky-put") {
      hits.flakyPut += 1;
      if (hits.flakyPut === 1) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("try later");
        return;
      }
    }
    hits.uploads.push({ path: route, size: body.length, hash: hashBuffer(body) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  if (req.method === "DELETE" && route.startsWith("/cleanup/")) {
    hits.cleanup.push(route);
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

/* -------------------------------------------------------------------------------------------- */
/* Stub fill processor                                                                           */
/* -------------------------------------------------------------------------------------------- */

type StubState = {
  phase: "fill" | "done" | "error" | "cancelled";
  resultPath: string | null;
  dir: string;
};
const stubJobs = new Map<string, StubState>();
let stubStarts = 0;
let stubReleased: string[] = [];
let stubLastHash = "";
let stubMode: "success" | "failFirst" = "success";

function stubView(id: string, state: StubState) {
  const done = state.phase === "done";
  return {
    id,
    phase: state.phase,
    queuePosition: null,
    objects: done ? 3 : 1,
    rows: done ? 5 : 2,
    bytes: done ? 100 : 50,
    totalBytes: 100,
    elapsedSeconds: 0,
    etaSeconds: null,
    error: state.phase === "error" ? "stub fill failed" : null,
    zipName: done ? "export.zip" : null,
    result: done
      ? {
          objects: 3,
          rows: 5,
          errors: 0,
          sizeMB: 0,
          seconds: 0,
          exportTime: "2026-01-01T00:00:00Z",
          errorSamples: [],
          errorTables: [] as [string, number][],
          unknownLists: [] as [string, number][],
        }
      : null,
  };
}

const stubProcessor: RemoteProcessor = {
  start(input) {
    stubStarts += 1;
    const id = stubStarts.toString(16).padStart(24, "0");
    const dir = path.join(path.dirname(input.xmlPath), `stub-${id}`);
    fs.mkdirSync(dir, { recursive: true });
    const failed = stubMode === "failFirst" && stubStarts === 1;
    let resultPath: string | null = null;
    if (!failed) {
      const xmlSize = fs.statSync(input.xmlPath).size;
      const templateSize = fs.statSync(input.templatePath).size;
      const content = Buffer.concat([
        Buffer.from(`PK\x03\x04stub:${xmlSize}:${templateSize}:`, "binary"),
        Buffer.alloc(8192, "x"),
      ]);
      resultPath = path.join(dir, "export.zip");
      fs.writeFileSync(resultPath, content);
      stubLastHash = hashBuffer(content);
    }
    const state: StubState = { phase: failed ? "error" : "done", resultPath, dir };
    stubJobs.set(id, state);
    return stubView(id, state);
  },
  get(id) {
    const state = stubJobs.get(id);
    return state ? stubView(id, state) : null;
  },
  result(id) {
    const state = stubJobs.get(id);
    return state?.phase === "done" && state.resultPath ? { path: state.resultPath, name: "export.zip" } : null;
  },
  cancel(id) {
    const state = stubJobs.get(id);
    if (!state || state.phase !== "fill") return false;
    state.phase = "cancelled";
    return true;
  },
  async release(id) {
    const state = stubJobs.get(id);
    if (!state) return false;
    stubJobs.delete(id);
    stubReleased.push(id);
    await fsp.rm(state.dir, { recursive: true, force: true }).catch(() => {});
    return true;
  },
};

function resetStub(mode: "success" | "failFirst" = "success"): void {
  stubMode = mode;
  stubStarts = 0;
  stubReleased = [];
  stubLastHash = "";
  stubJobs.clear();
  __resetRemoteJobsForTests();
  resetReplayCacheForTests();
}

/* -------------------------------------------------------------------------------------------- */
/* Payload + waiting helpers                                                                     */
/* -------------------------------------------------------------------------------------------- */

let jobCounter = 0;
function nextJobId(): string {
  jobCounter += 1;
  return jobCounter.toString(16).padStart(24, "0");
}
function payloadFor(id: string, overrides: Partial<RemoteJobPayload> = {}): RemoteJobPayload {
  return {
    id,
    xml: { url: `${base}/inputs/export.xml`, name: "export.xml", size: xmlBuf.length, maxBytes: 1024 * 1024 * 1024 },
    template: { url: `${base}/inputs/template.mdb`, name: "template.mdb", size: templateBuf.length, maxBytes: 1024 * 1024 * 1024 },
    result: {
      putUrl: `${base}/upload-result`,
      pathname: `netact/results/${id}/export.zip`,
      name: "export.zip",
      maxBytes: 1024 * 1024 * 1024,
    },
    cleanup: { deleteUrls: [`${base}/cleanup/xml`, `${base}/cleanup/template`] },
    ...overrides,
  };
}
async function waitForJob(id: string, phases: string[], timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = getRemoteJob(id);
    if (job && phases.includes(job.phase)) return job;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${phases.join("/")} (last=${job?.phase ?? "none"})`);
    await sleep(10);
  }
}
function signedBackendRequest(method: string, route: string, raw = ""): Request {
  const headers = new Headers(signRequest(TEST_SECRET, { method, path: route, body: raw }));
  headers.set("content-type", "application/json");
  return new Request(`http://127.0.0.1${route}`, {
    method,
    headers,
    body: method === "GET" || method === "DELETE" ? undefined : raw,
  });
}
async function backendJob(id: string) {
  const route = `/api/backend/v1/jobs/${id}`;
  const res = await backendGetJob(signedBackendRequest("GET", route), { params: Promise.resolve({ id }) });
  const body = (await res.json()) as { job?: ReturnType<typeof getRemoteJob> };
  return { status: res.status, job: body.job ?? null };
}
async function waitForBackendJob(id: string, phases: string[]): Promise<NonNullable<Awaited<ReturnType<typeof backendJob>>>["job"]> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { job } = await backendJob(id);
    if (job && phases.includes(job.phase)) return job;
    if (Date.now() > deadline) throw new Error(`timed out waiting for backend job ${phases.join("/")}`);
    await sleep(15);
  }
}

/* -------------------------------------------------------------------------------------------- */

async function run(): Promise<void> {
  process.env.NETACT_BACKEND_SECRET = TEST_SECRET;
  process.env.NETACT_UPLOAD_TICKET_SECRET = TICKET_SECRET;
  process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_dummy_token_for_local_tests_1234567890";
  process.env.NETACT_REMOTE_ALLOW_HTTP = "1";
  process.env.NETACT_REMOTE_ALLOWED_HOSTS = "127.0.0.1,localhost";
  process.env.NETACT_TMP_DIR = tmpRoot;
  process.env.NETACT_REMOTE_POLL_INTERVAL_MS = "10";
  process.env.NETACT_ROLE = "backend";
  process.env.NETACT_REMOTE = "1";

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.NETACT_BACKEND_URL = base;

  try {
    /* ---------------- pure config / paths ---------------- */
    const hosts = { allowedHosts: ["vercel-storage.com", "vercel.com"], allowHttp: false };
    ok(hostAllowed(new URL("https://store.private.blob.vercel-storage.com/netact/tmp/x"), hosts), "host allowlist: private Blob GET host");
    ok(hostAllowed(new URL("https://vercel.com/api/blob?pathname=x"), hosts), "host allowlist: Blob control PUT/DELETE host");
    ok(!hostAllowed(new URL("https://vercel.com.evil.example/x"), hosts), "host allowlist: lookalike suffix rejected");
    ok(!hostAllowed(new URL("https://evilvercel.com/x"), hosts), "host allowlist: prefix lookalike rejected");
    ok(!hostAllowed(new URL("http://127.0.0.1/x"), hosts), "host allowlist: http rejected when not opted in");
    ok(hostAllowed(new URL("http://127.0.0.1/x"), { allowedHosts: ["127.0.0.1"], allowHttp: true }), "host allowlist: loopback http for tests");
    ok(!hostAllowed(new URL("http://example.com/x"), { allowedHosts: ["example.com"], allowHttp: true }), "host allowlist: non-loopback http rejected");

    ok(normalizeBackendUrl("https://backend.example.com/") === "https://backend.example.com", "backend URL trailing slash normalized");
    process.env.NETACT_REMOTE_ALLOW_HTTP = "0";
    expectThrows(() => normalizeBackendUrl("http://127.0.0.1:3000"), /must be https/, "backend URL http rejected by default");
    process.env.NETACT_REMOTE_ALLOW_HTTP = "1";
    const frontend = frontendConfig();
    ok(frontend.backendUrl === base && frontend.limits.maxXmlBytes === 4096 * 1024 * 1024, "frontend config defaults", frontend.backendUrl);
    process.env.NETACT_REMOTE_MAX_XML_MB = "7";
    ok(remoteLimits().maxXmlBytes === 7 * 1024 * 1024, "remote limit env override");
    delete process.env.NETACT_REMOTE_MAX_XML_MB;
    ok(backendConfig().secret === TEST_SECRET, "backend config secret");

    ok(inputKindOf("09-10-2026.rar") === "xml", "input kind: rar is an XML input");
    ok(inputKindOf("export.xml.gz") === "xml", "input kind: xml.gz is an XML input");
    ok(inputKindOf("Dump 4G+5G.mdb") === "template", "input kind: mdb template");
    ok(inputKindOf("dump.accdb") === "template", "input kind: accdb template");
    ok(inputKindOf("export.zip") === null, "input kind: zip rejected");
    ok(isPlainFileName("export.xml") && !isPlainFileName("dir/export.xml") && !isPlainFileName("..\\evil.mdb"), "plain file names only");
    ok(safeFileName("../My Export (final).XML") === "My_Export_final.xml", "safe file name sanitized", safeFileName("../My Export (final).XML"));
    ok(baseName("export.xml.gz") === "export" && baseName("Dump 4G+5G.mdb") === "Dump_4G_5G", "result base name");
    ok(uploadPathname("0123456789abcdef", "xml", "a b.rar") === "netact/tmp/0123456789abcdef/xml-a_b.rar", "upload pathname");
    ok(resultPathname("a".repeat(24), "export.xml") === `netact/results/${"a".repeat(24)}/export.zip`, "result pathname");
    ok(isOurInputPathname("netact/tmp/0123456789abcdef/template-dump.mdb"), "own input pathname accepted");
    ok(!isOurInputPathname("netact/results/0123456789abcdef01234567/export.zip"), "foreign pathname rejected");
    ok(isOurResultPathname(`netact/results/${"b".repeat(24)}/export.zip`), "own result pathname accepted");

    /* ---------------- HMAC protocol + tickets ---------------- */
    resetReplayCacheForTests();
    const body = JSON.stringify({ hello: "world" });
    const signed = signRequest(TEST_SECRET, { method: "POST", path: "/api/backend/v1/jobs", body });
    const verify = (overrides: Partial<Parameters<typeof verifyRequest>[1]>) =>
      verifyRequest(TEST_SECRET, { method: "POST", path: "/api/backend/v1/jobs", body, headers: signed, ...overrides });
    ok(verify({}).ok, "HMAC: valid signature accepted");
    const replay = verify({});
    ok(!replay.ok && replay.status === 401, "HMAC: replayed nonce rejected");
    resetReplayCacheForTests();
    ok(!verify({ body: body + " " }).ok, "HMAC: tampered body rejected");
    ok(!verify({ path: "/api/backend/v1/jobs/other" }).ok, "HMAC: tampered path rejected");
    ok(!verify({ method: "GET" }).ok, "HMAC: tampered method rejected");
    const wrongSecret = verifyRequest(WRONG_SECRET, { method: "POST", path: "/api/backend/v1/jobs", body, headers: signed });
    ok(!wrongSecret.ok, "HMAC: wrong secret rejected");
    const stale = signRequest(TEST_SECRET, { method: "POST", path: "/api/backend/v1/jobs", body, timestamp: Date.now() - 10 * 60_000 });
    ok(!verifyRequest(TEST_SECRET, { method: "POST", path: "/api/backend/v1/jobs", body, headers: stale }).ok, "HMAC: stale timestamp rejected");

    const ticketPayload = {
      v: 1 as const,
      id: "0123456789abcdef",
      kind: "xml" as const,
      pathname: "netact/tmp/0123456789abcdef/xml-export.rar",
      name: "export.rar",
      size: 56_700_000,
      max: 4096 * 1024 * 1024,
      iat: Date.now(),
      exp: Date.now() + 3_600_000,
    };
    const ticket = issueUploadTicket(TICKET_SECRET, ticketPayload);
    const verifiedTicket = verifyUploadTicket(TICKET_SECRET, ticket);
    ok(verifiedTicket.ok && verifiedTicket.ticket.pathname === ticketPayload.pathname, "ticket: valid ticket accepted");
    ok(!verifyUploadTicket(TICKET_SECRET, ticket.slice(0, -2) + "xx").ok, "ticket: tampered signature rejected");
    ok(!verifyUploadTicket(WRONG_SECRET, ticket).ok, "ticket: wrong secret rejected");
    ok(!verifyUploadTicket(TICKET_SECRET, issueUploadTicket(TICKET_SECRET, { ...ticketPayload, exp: Date.now() - 1 })).ok, "ticket: expired ticket rejected");

    /* ---------------- streamed transfers ---------------- */
    const transferCfg = { allowedHosts: ["127.0.0.1"], allowHttp: true, timeoutMs: 30_000 };
    const downloadDest = path.join(tmpRoot, "downloaded.xml");
    const downloaded = await downloadToFile(`${base}/inputs/export.xml`, downloadDest, { ...transferCfg, maxBytes: 1024 * 1024 });
    ok(downloaded.size === xmlBuf.length && downloaded.head.toString("utf8").startsWith("<?xml"), "stream download small file", `${downloaded.size} bytes`);

    const bigDest = path.join(tmpRoot, "big-download.xml");
    let lastProgress = 0;
    const big = await downloadToFile(`${base}/big.xml`, bigDest, {
      ...transferCfg,
      maxBytes: BIG_BYTES + 1,
      onProgress: (n) => {
        lastProgress = n;
      },
    });
    ok(big.size === BIG_BYTES && lastProgress === BIG_BYTES, "stream download 64 MiB", `${big.size} bytes`);
    ok((await hashFile(bigDest)) === (await hashFile(bigPath)), "stream download 64 MiB hash matches");

    const cappedDest = path.join(tmpRoot, "capped.xml");
    await expectRejects(downloadToFile(`${base}/big.xml`, cappedDest, { ...transferCfg, maxBytes: 1024 }), /exceeds/, "download size cap enforced");
    ok(!fs.existsSync(cappedDest), "download cap removes partial file");

    await expectRejects(
      downloadToFile(`${base}/redirect`, path.join(tmpRoot, "redirect.xml"), { ...transferCfg, maxBytes: 1024 * 1024, attempts: 1 }),
      /./,
      "download redirects refused",
    );
    hits.flakyDownload = 0;
    const flaky = await downloadToFile(`${base}/flaky-download`, path.join(tmpRoot, "flaky.xml"), { ...transferCfg, maxBytes: 1024 * 1024 });
    ok(flaky.size === xmlBuf.length && hits.flakyDownload === 2, "download retries a transient 503");

    await expectRejects(
      downloadToFile("https://example.com/export.xml", path.join(tmpRoot, "evil.xml"), { ...transferCfg, maxBytes: 1024 }),
      /host is not allowed/,
      "download host allowlist enforced",
    );

    const uploadSource = path.join(tmpRoot, "result.zip");
    fs.writeFileSync(uploadSource, Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(16384, "z")]));
    hits.uploads.length = 0;
    const uploaded = await uploadFile(`${base}/upload-result`, uploadSource, {
      ...transferCfg,
      maxBytes: 1024 * 1024,
      contentType: "application/zip",
    });
    ok(uploaded.size === fs.statSync(uploadSource).size && hits.uploads[0]?.hash === (await hashFile(uploadSource)), "stream upload small file");

    hits.flakyPut = 0;
    await uploadFile(`${base}/flaky-put`, uploadSource, { ...transferCfg, maxBytes: 1024 * 1024, contentType: "application/zip" });
    ok(hits.flakyPut === 2, "upload retries a transient 503");

    /* ---------------- backend job orchestration (stub processor) ---------------- */
    __setRemoteProcessorForTests(stubProcessor);

    resetStub("success");
    hits.uploads.length = 0;
    hits.cleanup.length = 0;
    const successId = nextJobId();
    createRemoteJob(payloadFor(successId, { id: successId }));
    const doneJob = await waitForJob(successId, ["done"]);
    ok(doneJob.result?.objects === 3 && doneJob.result?.rows === 5, "orchestration: fill result reported");
    ok(doneJob.resultPathname === `netact/results/${successId}/export.zip`, "orchestration: result pathname reported");
    ok(hits.uploads.length === 1 && hits.uploads[0]?.hash === stubLastHash, "orchestration: ZIP streamed to presigned PUT");
    const cleaned = await waitUntil(
      () =>
        hits.cleanup.includes("/cleanup/xml") &&
        hits.cleanup.includes("/cleanup/template") &&
        !fs.existsSync(path.join(remoteBaseDir(), successId)),
    );
    ok(cleaned, "orchestration: input cleanup DELETEs sent and temp dir removed");
    ok(stubReleased.length === 1, "orchestration: local fill job released");

    resetStub("success");
    const badHost = payloadFor(nextJobId());
    badHost.result.putUrl = "https://example.com/upload";
    expectThrows(() => createRemoteJob(badHost), /host is not allowed/, "validation: result PUT host rejected before fill");
    ok(stubStarts === 0, "validation: processor not started for bad host");
    const badName = payloadFor(nextJobId());
    badName.xml.name = "export.zip";
    expectThrows(() => createRemoteJob(badName), /wrong extension|Invalid xml file name/, "validation: zip export rejected");
    const badId = payloadFor("not-a-job-id");
    expectThrows(() => createRemoteJob(badId), /Invalid job id/, "validation: malformed job id rejected");

    resetStub("success");
    const wrongMagicId = nextJobId();
    const wrongMagic = payloadFor(wrongMagicId, { id: wrongMagicId });
    wrongMagic.xml = { url: `${base}/inputs/bad.xml`, name: "export.xml", size: templateBuf.length, maxBytes: 1024 * 1024 };
    createRemoteJob(wrongMagic);
    const wrongMagicJob = await waitForJob(wrongMagicId, ["error"]);
    ok(wrongMagicJob.retryable === false && stubStarts === 0, "validation: wrong magic bytes are a non-retryable error", wrongMagicJob.error ?? "");
    const wrongMagicRetry = await retryRemoteJob(wrongMagicId);
    ok(wrongMagicRetry?.phase === "error" && stubStarts === 0, "validation: non-retryable job is not restarted");

    resetStub("failFirst");
    const retryId = nextJobId();
    createRemoteJob(payloadFor(retryId, { id: retryId }));
    const failedJob = await waitForJob(retryId, ["error"]);
    ok(failedJob.retryable === true && stubStarts === 1, "retry: fill failure is retryable");
    const uploadsBeforeRetry = hits.uploads.length;
    const retried = await retryRemoteJob(retryId);
    ok(retried !== null && ["queued", "download"].includes(retried.phase), "retry: job restarted", retried?.phase ?? "null");
    await waitForJob(retryId, ["done"]);
    ok(stubStarts === 2 && hits.uploads.length === uploadsBeforeRetry + 1, "retry: second attempt fills and uploads");

    resetStub("success");
    const cancelDownloadId = nextJobId();
    const cancelDownload = payloadFor(cancelDownloadId, { id: cancelDownloadId });
    cancelDownload.xml = { url: `${base}/slow-download`, name: "export.xml", size: xmlBuf.length, maxBytes: 1024 * 1024 };
    createRemoteJob(cancelDownload);
    await waitForJob(cancelDownloadId, ["download"]);
    ok(cancelRemoteJob(cancelDownloadId) === true, "cancel: downloading job can be cancelled");
    await waitForJob(cancelDownloadId, ["cancelled"]);
    ok(stubStarts === 0, "cancel: processor never started after download cancel");

    resetStub("success");
    const cancelUploadId = nextJobId();
    const cancelUpload = payloadFor(cancelUploadId, { id: cancelUploadId });
    cancelUpload.result.putUrl = `${base}/slow-upload`;
    createRemoteJob(cancelUpload);
    await waitForJob(cancelUploadId, ["upload"]);
    ok(cancelRemoteJob(cancelUploadId) === true, "cancel: uploading job can be cancelled");
    await waitForJob(cancelUploadId, ["cancelled"]);
    const cancelCleaned = await waitUntil(() => stubReleased.length >= 1 && !fs.existsSync(path.join(remoteBaseDir(), cancelUploadId)));
    ok(cancelCleaned, "cancel: upload cancel releases local job and temp dir");

    /* ---------------- backend route handlers ---------------- */
    resetStub("success");
    const health = await backendHealth();
    ok(health.status === 200, "backend route: health ok in backend role");

    const unsigned = await backendCreateJob(
      new Request(`http://127.0.0.1/api/backend/v1/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payloadFor(nextJobId())),
      }),
    );
    ok(unsigned.status === 401, "backend route: unsigned create rejected", `${unsigned.status}`);

    const oversized = await backendCreateJob(
      new Request(`http://127.0.0.1/api/backend/v1/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(128 * 1024 + 1),
      }),
    );
    ok(oversized.status === 413, "backend route: oversized body rejected before auth", `${oversized.status}`);

    const routeJobId = nextJobId();
    const createRes = await backendCreateJob(signedBackendRequest("POST", "/api/backend/v1/jobs", JSON.stringify(payloadFor(routeJobId, { id: routeJobId }))));
    ok(createRes.status === 202, "backend route: signed create accepted", `${createRes.status}`);
    const routed = await waitForBackendJob(routeJobId, ["done"]);
    ok(routed?.result?.rows === 5, "backend route: signed status poll reaches done");

    resetReplayCacheForTests();
    const replayRoute = `/api/backend/v1/jobs/${routeJobId}`;
    const replayReq = signedBackendRequest("GET", replayRoute);
    const first = await backendGetJob(replayReq, { params: Promise.resolve({ id: routeJobId }) });
    const second = await backendGetJob(replayReq, { params: Promise.resolve({ id: routeJobId }) });
    ok(first.status === 200 && second.status === 401, "backend route: replayed signed GET rejected", `${first.status}/${second.status}`);

    const missing = await backendJob("f".repeat(24));
    ok(missing.status === 404, "backend route: unknown job is 404");
    const invalidId = await backendGetJob(signedBackendRequest("GET", "/api/backend/v1/jobs/nope"), { params: Promise.resolve({ id: "nope" }) });
    ok(invalidId.status === 400, "backend route: malformed job id is 400");

    resetStub("failFirst");
    const routeRetryId = nextJobId();
    await backendCreateJob(signedBackendRequest("POST", "/api/backend/v1/jobs", JSON.stringify(payloadFor(routeRetryId, { id: routeRetryId }))));
    await waitForBackendJob(routeRetryId, ["error"]);
    const retryRoute = `/api/backend/v1/jobs/${routeRetryId}/retry`;
    const retryRes = await backendRetryJob(signedBackendRequest("POST", retryRoute), { params: Promise.resolve({ id: routeRetryId }) });
    ok(retryRes.status === 202, "backend route: retry accepted", `${retryRes.status}`);
    await waitForBackendJob(routeRetryId, ["done"]);
    ok(stubStarts === 2, "backend route: retry refilled the job");

    resetStub("success");
    const routeCancelId = nextJobId();
    const cancelPayload = payloadFor(routeCancelId, { id: routeCancelId });
    cancelPayload.xml = { url: `${base}/slow-download`, name: "export.xml", size: xmlBuf.length, maxBytes: 1024 * 1024 };
    await backendCreateJob(signedBackendRequest("POST", "/api/backend/v1/jobs", JSON.stringify(cancelPayload)));
    await waitForBackendJob(routeCancelId, ["download"]);
    const deleteRes = await backendDeleteJob(signedBackendRequest("DELETE", `/api/backend/v1/jobs/${routeCancelId}`), {
      params: Promise.resolve({ id: routeCancelId }),
    });
    ok(deleteRes.status === 200, "backend route: signed cancel accepted", `${deleteRes.status}`);
    await waitForBackendJob(routeCancelId, ["cancelled"]);

    /* ---------------- Vercel proxy routes with fake Blob + fake backend ---------------- */
    const fakeStorage: StorageProvider = {
      async head(pathname) {
        return { pathname, size: 12345, contentType: null, uploadedAt: Date.now() };
      },
      async presignGet(pathname, ttlMs) {
        return `${base}/storage-get/${pathname}?ttl=${ttlMs}`;
      },
      async presignPut(pathname, options) {
        return `${base}/storage-put/${pathname}?max=${options.maxBytes}`;
      },
      async presignDelete(pathname, ttlMs) {
        return `${base}/storage-delete/${pathname}?ttl=${ttlMs}`;
      },
      async sweepUploads() {
        return 0;
      },
    };
    __setStorageProviderForTests(fakeStorage);

    const uploadsRes = await remoteUploads(
      new Request("http://localhost/api/remote/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "xml", name: "export.rar", size: 54 * 1024 * 1024 }),
      }),
    );
    const uploadsJson = (await uploadsRes.json()) as { ticket?: string; pathname?: string; multipart?: boolean };
    ok(uploadsRes.status === 200 && Boolean(uploadsJson.ticket) && uploadsJson.multipart === true, "proxy: upload ticket issued for large RAR");
    ok(String(uploadsJson.pathname).startsWith("netact/tmp/"), "proxy: ticket pathname is app-scoped", String(uploadsJson.pathname));

    const badKind = await remoteUploads(
      new Request("http://localhost/api/remote/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "template", name: "export.xml", size: 10 }),
      }),
    );
    ok(badKind.status === 400, "proxy: mismatched kind/extension ticket rejected");
    const tooLarge = await remoteUploads(
      new Request("http://localhost/api/remote/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "xml", name: "export.xml", size: 4097 * 1024 * 1024 }),
      }),
    );
    ok(tooLarge.status === 413, "proxy: oversize ticket rejected");

    const templateTicketRes = await remoteUploads(
      new Request("http://localhost/api/remote/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "template", name: "Dump 4G+5G.mdb", size: 120 * 1024 * 1024 }),
      }),
    );
    const templateTicket = (await templateTicketRes.json()) as { ticket: string; pathname: string };
    frontendCapture.payload = null;
    const fillRes = await remoteFill(
      new Request("http://localhost/api/remote/fill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          xml: { pathname: uploadsJson.pathname, name: "export.rar", size: 54 * 1024 * 1024, ticket: uploadsJson.ticket },
          template: { pathname: templateTicket.pathname, name: "Dump 4G+5G.mdb", size: 120 * 1024 * 1024, ticket: templateTicket.ticket },
        }),
      }),
    );
    const fillJson = (await fillRes.json()) as { job?: { id: string; phase: string } };
    const capturedPayload = readFrontendCapture();
    ok(fillRes.status === 202 && fillJson.job?.phase === "queued", "proxy: signed JSON job creation forwarded", `${fillRes.status}`);
    ok(capturedPayload?.xml.name === "export.rar" && capturedPayload?.template.name === "Dump 4G+5G.mdb", "proxy: backend received ticket-declared inputs");
    ok(Boolean(capturedPayload?.result.pathname.startsWith("netact/results/")), "proxy: backend received result pathname");

    const proxyJobId = capturedPayload?.id ?? nextJobId();
    const statusRes = await remoteFillGet(new Request(`http://localhost/api/remote/fill?job=${proxyJobId}`));
    const statusJson = (await statusRes.json()) as { job?: { phase: string; downloadUrl?: string | null } };
    ok(statusRes.status === 200 && statusJson.job?.phase === "done", "proxy: signed status poll forwarded");
    ok(String(statusJson.job?.downloadUrl).includes(capturedPayload?.result.pathname ?? ""), "proxy: done job gets presigned download URL");

    const mismatchedBlob = await remoteBlob(
      new Request("http://localhost/api/remote/blob", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "blob.generate-client-token",
          payload: {
            pathname: String(uploadsJson.pathname).replace("xml-", "template-"),
            clientPayload: uploadsJson.ticket,
            multipart: true,
          },
        }),
      }),
    );
    const mismatchedBody = (await mismatchedBlob.json()) as { error?: string };
    ok(mismatchedBlob.status === 400 && /does not match/.test(mismatchedBody.error ?? ""), "proxy: Blob token exchange rejects pathname mismatch", mismatchedBody.error ?? "");
    __setStorageProviderForTests(null);

    const localGuard = await localFillGet(new Request(`http://localhost/api/fill?job=${"a".repeat(24)}`));
    ok(localGuard.status === 404, "proxy: local /api/fill disabled in remote mode");
  } finally {
    __setStorageProviderForTests(null);
    __setRemoteProcessorForTests(null);
    __resetRemoteJobsForTests();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run()
  .catch((error) => {
    fail += 1;
    console.error("FAIL  remote test harness crashed ->", error instanceof Error ? error.message : String(error));
  })
  .finally(() => {
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
