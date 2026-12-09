"use client";

import { upload as blobUpload } from "@vercel/blob/client";
import { useEffect, useRef, useState } from "react";
import DropZone, { sizeLabel } from "./DropZone";

const CHUNK = 8 * 1024 * 1024;

type Phase = "queued" | "download" | "prepare" | "fill" | "zip" | "upload" | "done" | "error" | "cancelled";

type JobView = {
  id: string;
  remote?: boolean;
  phase: Phase;
  queuePosition: number | null;
  xmlName: string;
  templateName: string;
  bytes: number;
  totalBytes: number;
  objects: number;
  rows: number;
  elapsedSeconds: number;
  etaSeconds: number | null;
  downloadBytes?: number;
  downloadTotalBytes?: number;
  uploadBytes?: number;
  uploadTotalBytes?: number;
  retryable?: boolean;
  error: string | null;
  downloadUrl: string | null;
  zipName: string | null;
  result: {
    objects: number;
    rows: number;
    errors: number;
    sizeMB: number;
    seconds: number;
    exportTime: string | null;
    errorSamples: string[];
    errorTables: [string, number][];
    unknownLists: [string, number][];
  } | null;
};

type UploadRef = { pathname: string; name: string; size: number; ticket: string };

const newId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).replace(/-/g, "");

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  let msg = text.trim().slice(0, 300);
  try {
    msg = String((JSON.parse(text) as { error?: unknown }).error ?? msg);
  } catch {
    /* plain-text proxy error */
  }
  return msg || `Request failed (${res.status}).`;
}

/** Legacy local mode: small chunks through /api/upload, then an in-process fill job. */
async function uploadChunks(file: File, label: string, onProgress: (s: string) => void): Promise<string> {
  const id = newId();
  let sent = 0;
  while (sent < file.size) {
    const end = Math.min(sent + CHUNK, file.size);
    onProgress(`Uploading ${label} — ${Math.round((sent / file.size) * 100)}%`);
    const fd = new FormData();
    fd.append("id", id);
    fd.append("chunk", file.slice(sent, end), file.name);
    let res: Response;
    try {
      res = await fetch("/api/upload", { method: "POST", body: fd });
    } catch {
      throw new Error(`The upload of ${file.name} was interrupted. Check the connection and try again.`);
    }
    if (!res.ok) throw new Error(`Uploading ${file.name} failed: ${await errorText(res)}`);
    sent = end;
  }
  onProgress(`Uploaded ${label}`);
  return `${id}|${file.name}`;
}

/**
 * Remote mode: the browser uploads straight to private Vercel Blob storage. The server only
 * issues a short-lived ticket and later a presigned download URL, so the file never passes
 * through a Vercel Function (which is what caused FUNCTION_PAYLOAD_TOO_LARGE).
 */
async function uploadToBlob(
  file: File,
  kind: "xml" | "template",
  label: string,
  onProgress: (s: string) => void,
): Promise<UploadRef> {
  const initRes = await fetch("/api/remote/uploads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, name: file.name, size: file.size }),
  });
  if (!initRes.ok) throw new Error(`Could not authorize the upload: ${await errorText(initRes)}`);
  const init = (await initRes.json()) as {
    ticket: string;
    pathname: string;
    uploadUrl?: string;
    multipart?: boolean;
  };

  try {
    const blob = await blobUpload(init.pathname, file, {
      access: "private",
      handleUploadUrl: init.uploadUrl ?? "/api/remote/blob",
      clientPayload: init.ticket,
      multipart: Boolean(init.multipart),
      onUploadProgress: (event) => onProgress(`Uploading ${label} — ${Math.round(event.percentage)}%`),
    });
    onProgress(`Uploaded ${label}`);
    return { pathname: blob.pathname, name: file.name, size: file.size, ticket: init.ticket };
  } catch (error) {
    throw new Error(`Uploading ${file.name} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const fmt = (n: number) => n.toLocaleString("en-US");
const duration = (s: number | null) => {
  if (s === null || !Number.isFinite(s)) return "";
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return m > 0 ? `${m} min ${r} s` : `${r} s`;
};

type ProcMode = "auto" | "local" | "cloud";

const ENGINE_TOKEN_KEY = "netact-engine-token";
const engineBaseUrl = () => (process.env.NEXT_PUBLIC_LOCAL_ENGINE_URL || "http://127.0.0.1:3717").replace(/\/+$/, "");

/**
 * Local Rust engine panel: connection status, one-time token pairing (the
 * token is printed by `netact-engine token` on the user's own machine and
 * kept only in this tab's sessionStorage), and a scan smoke test that sends
 * the chosen file straight to 127.0.0.1 - never through Vercel.
 *
 * Dump creation (`/fill`) is not yet supported by the Rust engine, so this
 * panel never changes how dumps are created; Automatic/Cloud keep the
 * existing pipeline exactly as before.
 */
function LocalEnginePanel() {
  const [conn, setConn] = useState<"checking" | "offline" | "online">("checking");
  const [version, setVersion] = useState("");
  const [fillSupported, setFillSupported] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [paired, setPaired] = useState(false);
  const [scanFile, setScanFile] = useState<File | null>(null);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<{ scanned: number; matched: number; url: string } | null>(null);
  const [scanJobId, setScanJobId] = useState<string | null>(null);
  const stopPolling = useRef(false);

  const probe = async () => {
    setConn("checking");
    try {
      const base = engineBaseUrl();
      const healthRes = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (!healthRes.ok) throw new Error("unhealthy");
      const health = (await healthRes.json()) as { version?: string };
      const capsRes = await fetch(`${base}/capabilities`, { signal: AbortSignal.timeout(2000) });
      const caps = capsRes.ok
        ? ((await capsRes.json()) as { operations?: { fill?: { supported?: boolean } } })
        : null;
      setVersion(String(health.version ?? ""));
      setFillSupported(Boolean(caps?.operations?.fill?.supported));
      setConn("online");
    } catch {
      setConn("offline");
    }
  };

  useEffect(() => {
    try {
      const saved = window.sessionStorage.getItem(ENGINE_TOKEN_KEY);
      if (saved) {
        setTokenInput(saved);
        setPaired(true);
      }
    } catch {
      /* storage unavailable - pairing simply does not persist */
    }
    void probe();
    return () => {
      stopPolling.current = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pair = () => {
    const value = tokenInput.trim();
    if (!value) return;
    try {
      window.sessionStorage.setItem(ENGINE_TOKEN_KEY, value);
    } catch {
      /* still keep it in component state for this tab */
    }
    setPaired(true);
  };

  const token = () => {
    try {
      return window.sessionStorage.getItem(ENGINE_TOKEN_KEY) || tokenInput.trim();
    } catch {
      return tokenInput.trim();
    }
  };

  async function runScan() {
    if (!scanFile) return;
    setScanError(null);
    setScanResult(null);
    const presented = token();
    if (!presented) {
      setScanError("Pair the engine first: run `netact-engine token` on this computer and paste the token above.");
      return;
    }
    stopPolling.current = false;
    try {
      const form = new FormData();
      form.append("operation", "scan");
      form.append("file", scanFile, scanFile.name);
      setScanStatus("Uploading to the local engine…");
      const created = await fetch(`${engineBaseUrl()}/jobs`, {
        method: "POST",
        headers: { "x-netact-engine-token": presented },
        body: form,
      });
      if (!created.ok) throw new Error(await errorText(created));
      const { id } = (await created.json()) as { id: string };
      setScanJobId(id);
      for (;;) {
        if (stopPolling.current) return;
        const res = await fetch(`${engineBaseUrl()}/jobs/${id}`, {
          headers: { "x-netact-engine-token": presented },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(await errorText(res));
        const job = (await res.json()) as {
          state: string;
          stage?: string;
          progressPercent?: number | null;
          scanned?: number;
          matchedObjects?: number;
          error?: string | null;
        };
        if (job.state === "done") {
          const resultRes = await fetch(`${engineBaseUrl()}/jobs/${id}/result`, {
            headers: { "x-netact-engine-token": presented },
          });
          if (!resultRes.ok) throw new Error(await errorText(resultRes));
          const blob = await resultRes.blob();
          setScanResult({
            scanned: job.scanned ?? 0,
            matched: job.matchedObjects ?? 0,
            url: URL.createObjectURL(blob),
          });
          setScanStatus("Scan finished locally.");
          setScanJobId(null);
          return;
        }
        if (job.state === "failed" || job.state === "cancelled") {
          setScanStatus(null);
          setScanJobId(null);
          setScanError(job.error || `Scan ${job.state}.`);
          return;
        }
        setScanStatus(
          `Scan ${job.state}${job.stage ? ` (${job.stage})` : ""}${
            typeof job.progressPercent === "number" ? ` — ${Math.round(job.progressPercent)}%` : "…"
          }`,
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (e) {
      setScanStatus(null);
      setScanJobId(null);
      setScanError(e instanceof Error ? e.message : String(e));
    }
  }

  async function cancelScan() {
    if (!scanJobId) return;
    const presented = token();
    if (!presented) return;
    stopPolling.current = true;
    try {
      await fetch(`${engineBaseUrl()}/jobs/${scanJobId}/cancel`, {
        method: "POST",
        headers: { "x-netact-engine-token": presented },
      });
    } catch {
      /* the poll loop will surface the final state */
    }
    setScanStatus("Cancelling…");
    setScanJobId(null);
  }

  return (
    <div className="space-y-3 rounded-2xl border border-slate-200 bg-white/70 px-4 py-4 dark:border-white/10 dark:bg-white/5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">Local Rust engine</p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {conn === "checking" && "Checking http://127.0.0.1…"}
          {conn === "offline" && "Not detected on this computer"}
          {conn === "online" && `Connected${version ? ` (v${version})` : ""} — scan supported${fillSupported ? ", fill supported" : ", fill not yet supported"}`}
        </p>
      </div>
      {conn === "offline" && (
        <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          Start the engine on this computer (see <code>local-engine/README.md</code>), then reconnect. Without it,
          Automatic and Cloud processing below work exactly as before.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          value={tokenInput}
          onChange={(e) => {
            setTokenInput(e.target.value);
            setPaired(false);
          }}
          placeholder="Pairing token (from `netact-engine token`)"
          className="min-w-56 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm dark:border-white/10 dark:bg-white/5"
          autoComplete="off"
        />
        <button type="button" className="btn-ghost" onClick={pair} disabled={!tokenInput.trim()}>
          {paired ? "Paired ✓" : "Pair"}
        </button>
        <button type="button" className="btn-ghost" onClick={() => void probe()}>
          Reconnect
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="file"
          accept=".xml,.gz,.rar"
          className="text-sm text-slate-600 dark:text-slate-300"
          onChange={(e) => setScanFile(e.target.files?.[0] ?? null)}
        />
        <button type="button" className="btn-ghost" onClick={runScan} disabled={conn !== "online" || !scanFile || Boolean(scanJobId)}>
          Scan locally
        </button>
        {scanJobId && (
          <button type="button" className="btn-ghost" onClick={cancelScan}>
            Cancel scan
          </button>
        )}
      </div>
      {scanStatus && <p className="text-sm text-brand-700 dark:text-brand-300">{scanStatus}</p>}
      {scanError && <p className="text-sm text-red-700 dark:text-red-300">{scanError}</p>}
      {scanResult && (
        <p className="text-sm text-emerald-700 dark:text-emerald-300">
          Scanned {scanResult.scanned.toLocaleString("en-US")} tags, kept {scanResult.matched.toLocaleString("en-US")}{" "}
          objects.{" "}
          <a className="font-medium underline" href={scanResult.url} download="netact-scan-result.json">
            Download scan result JSON
          </a>
        </p>
      )}
      <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
        The scan runs entirely on this computer: the file goes from your browser to the local engine at 127.0.0.1 —
        nothing is uploaded to Vercel. Dump creation still uses the existing pipeline below until the Rust fill
        writer is verified.
      </p>
    </div>
  );
}

export default function Filler({ remote = false }: { remote?: boolean }) {
  const [xml, setXml] = useState<File[]>([]);
  const [template, setTemplate] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<JobView | null>(null);
  const [mode, setMode] = useState<ProcMode>("auto");

  useEffect(() => {
    if (!job || job.phase === "done" || job.phase === "error" || job.phase === "cancelled") return;
    const endpoint = job.remote ? `/api/remote/fill?job=${job.id}` : `/api/fill?job=${job.id}`;
    const t = setInterval(async () => {
      try {
        const res = await fetch(endpoint, { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as { job: JobView };
        setJob(json.job);
      } catch {
        /* transient - keep polling */
      }
    }, 2000);
    return () => clearInterval(t);
  }, [job]);

  async function run() {
    if (xml.length === 0 || template.length === 0) return;
    setBusy(true);
    setError(null);
    setJob(null);
    try {
      let res: Response;
      if (remote) {
        const xmlRef = await uploadToBlob(xml[0], "xml", xml[0].name, setProgress);
        const templateRef = await uploadToBlob(template[0], "template", template[0].name, setProgress);
        setProgress("Starting the dump job…");
        res = await fetch("/api/remote/fill", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ xml: xmlRef, template: templateRef }),
        });
      } else {
        const xmlRef = await uploadChunks(xml[0], xml[0].name, setProgress);
        const templateRef = await uploadChunks(template[0], template[0].name, setProgress);
        setProgress("Starting the dump job…");
        const fd = new FormData();
        fd.append("xmlRef", xmlRef);
        fd.append("templateRef", templateRef);
        res = await fetch("/api/fill", { method: "POST", body: fd });
      }

      const text = await res.text();
      let json: { job?: JobView; error?: string } = {};
      try {
        json = JSON.parse(text) as typeof json;
      } catch {
        /* proxy error */
      }
      if (!res.ok || !json.job) throw new Error(json.error ?? (text.trim().slice(0, 300) || "Could not start the dump job."));
      setJob(json.job);
      setProgress(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProgress(null);
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!job) return;
    const endpoint = job.remote ? `/api/remote/fill?job=${job.id}` : `/api/fill?job=${job.id}`;
    try {
      const res = await fetch(endpoint, { method: "DELETE" });
      if (!res.ok) throw new Error(await errorText(res));
      const next = await fetch(job.remote ? `/api/remote/fill?job=${job.id}` : `/api/fill?job=${job.id}`, { cache: "no-store" });
      if (next.ok) setJob(((await next.json()) as { job: JobView }).job);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function refreshDownload() {
    if (!job) return;
    try {
      const res = await fetch(`/api/remote/fill?job=${job.id}`, { cache: "no-store" });
      if (!res.ok) throw new Error(await errorText(res));
      const fresh = ((await res.json()) as { job: JobView }).job;
      setJob(fresh);
      if (fresh.downloadUrl) window.location.href = fresh.downloadUrl;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function retry() {
    if (!job) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/remote/fill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retry: job.id }),
      });
      const text = await res.text();
      let json: { job?: JobView; error?: string } = {};
      try {
        json = JSON.parse(text) as typeof json;
      } catch {
        /* proxy error */
      }
      if (!res.ok || !json.job) throw new Error(json.error ?? (text.trim().slice(0, 300) || "Could not retry the job."));
      setJob(json.job);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const active = job !== null && ["queued", "download", "prepare", "fill", "zip", "upload"].includes(job.phase);
  const pct =
    job?.phase === "download" && (job.downloadTotalBytes ?? 0) > 0
      ? Math.min(100, Math.round(((job.downloadBytes ?? 0) / (job.downloadTotalBytes ?? 1)) * 100))
      : job?.phase === "upload" && (job.uploadTotalBytes ?? 0) > 0
        ? Math.min(100, Math.round(((job.uploadBytes ?? 0) / (job.uploadTotalBytes ?? 1)) * 100))
        : job && job.totalBytes > 0
          ? Math.min(100, Math.round((job.bytes / job.totalBytes) * 100))
          : null;
  const phase =
    job?.phase === "queued"
      ? `Waiting in queue${job.queuePosition ? ` (position ${job.queuePosition})` : ""}`
      : job?.phase === "download"
        ? `Downloading the inputs on the processing server${pct !== null ? ` — ${pct}%` : "…"}`
        : job?.phase === "prepare"
          ? "Preparing the template…"
          : job?.phase === "fill"
            ? `Creating the dump${pct !== null ? ` — ${pct}%` : "…"}`
            : job?.phase === "zip"
              ? "Packaging the result…"
              : job?.phase === "upload"
                ? `Uploading the result to private storage${pct !== null ? ` — ${pct}%` : "…"}`
                : job?.phase === "done"
                  ? "Done"
                  : job?.phase === "cancelled"
                    ? "Cancelled"
                    : null;
  const canCancel =
    job && (job.phase === "queued" || job.phase === "download" || (job.remote === true && job.phase === "upload"));

  return (
    <div className="space-y-5">
      <section className="surface animate-fade-up space-y-4 p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Processing:</span>
          {(
            [
              ["auto", "Automatic"],
              ["local", "Local Rust Engine"],
              ["cloud", "Cloud / JavaScript"],
            ] as [ProcMode, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={mode === id}
              className={mode === id ? "btn-primary !px-3 !py-1.5 text-xs" : "btn-ghost !px-3 !py-1.5 text-xs"}
              onClick={() => setMode(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {mode !== "cloud" && <LocalEnginePanel />}
        {mode === "local" && (
          <p className="rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
            Local Rust mode: the engine currently provides the streaming XML scan above. The MDB dump writer is
            not implemented in Rust yet, so dump creation stays on the existing pipeline — switch to Automatic or
            Cloud / JavaScript to create a dump.
          </p>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <DropZone
            label="1. RAML XML export"
            hint="XML, XML.gz or a RAR containing it (the whole export)"
            accept=".xml,.rar,.gz"
            files={xml}
            onChange={setXml}
          />
          <DropZone
            label="2. NetAct dump template"
            hint="Dump 4G+5G.mdb / .accdb — rows are created in place"
            accept=".mdb,.accdb"
            files={template}
            onChange={setTemplate}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {xml.length > 0 && template.length > 0
              ? `${sizeLabel(xml[0].size)} + ${sizeLabel(template[0].size)}. ${
                  remote
                    ? "Both files upload directly to private cloud storage; a separate server creates the dump and uploads the ZIP."
                    : "The export is streamed; the created dump is returned as a ZIP."
                }`
              : remote
                ? "Upload both files. Large uploads go straight to private cloud storage, then a separate server creates the dump."
                : "Upload both files. Large exports are sent in chunks and the dump is created in the background."}
          </p>
          <div className="flex items-center gap-2">
            {canCancel && (
              <button type="button" className="btn-ghost" onClick={cancel}>
                Cancel
              </button>
            )}
            <button
              className="btn-primary"
              disabled={busy || active || mode === "local" || xml.length === 0 || template.length === 0}
              onClick={run}
            >
              {busy ? "Uploading…" : mode === "local" ? "Fill not supported locally yet" : active ? "Creating dump…" : "Create dump"}
            </button>
          </div>
        </div>

        {progress && (
          <p className="animate-fade-up rounded-2xl border border-brand-500/30 bg-brand-500/10 px-4 py-3 text-sm text-brand-700 dark:text-brand-300">
            {progress}
          </p>
        )}
        {error && (
          <p className="animate-fade-up whitespace-pre-line rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">
            {error}
          </p>
        )}

        {job && (
          <div className="animate-fade-up space-y-3 rounded-2xl border border-slate-200 bg-white/70 px-4 py-4 dark:border-white/10 dark:bg-white/5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">{phase}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {job.rows > 0 && `${fmt(job.rows)} rows · `}
                {job.objects > 0 && `${fmt(job.objects)} objects`}
                {job.elapsedSeconds > 0 && ` · ${duration(job.elapsedSeconds)}`}
              </p>
            </div>
            {(job.phase === "fill" || job.phase === "download" || job.phase === "upload") && (
              <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-white/10">
                <div
                  className={`h-full rounded-full bg-gradient-to-r from-brand-600 to-violet-500 transition-all ${pct === null ? "animate-pulse w-1/3" : ""}`}
                  style={pct === null ? undefined : { width: `${Math.max(2, pct)}%` }}
                />
              </div>
            )}
            {job.phase === "done" && job.result && (
              <div className="space-y-2 text-sm text-slate-700 dark:text-slate-300">
                <p>
                  Created {fmt(job.result.rows)} rows from {fmt(job.result.objects)} objects in{" "}
                  {duration(job.result.seconds)}. Dump size {job.result.sizeMB} MB.
                  {job.result.exportTime ? ` Export time ${job.result.exportTime}.` : ""}
                </p>
                <p className={job.result.errors > 0 ? "text-amber-700 dark:text-amber-300" : "text-emerald-700 dark:text-emerald-300"}>
                  {job.result.errors === 0
                    ? "All rows were written without errors."
                    : `${fmt(job.result.errors)} values/rows were skipped (usually parameters that this template does not import).`}
                </p>
                {job.result.errorTables.length > 0 && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Most affected tables: {job.result.errorTables.slice(0, 5).map(([t, n]) => `${t} (${n})`).join(", ")}
                  </p>
                )}
                {job.downloadUrl &&
                  (job.remote ? (
                    <button type="button" className="btn-primary mt-1 inline-flex" onClick={refreshDownload}>
                      Download {job.zipName ?? "the ZIP"}
                    </button>
                  ) : (
                    <a className="btn-primary mt-1 inline-flex" href={job.downloadUrl} rel="noreferrer">
                      Download {job.zipName ?? "the ZIP"}
                    </a>
                  ))}
              </div>
            )}
            {job.phase === "error" && (
              <div className="space-y-2">
                <p className="whitespace-pre-line text-sm text-red-700 dark:text-red-300">{job.error}</p>
                {job.remote && job.retryable && (
                  <button type="button" className="btn-ghost !px-3 !py-1.5 text-xs" onClick={retry} disabled={busy}>
                    Retry this job
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <details className="rounded-2xl border border-slate-200 bg-white/50 px-4 py-3 text-xs text-slate-600 dark:border-white/10 dark:bg-white/[0.02] dark:text-slate-400">
          <summary className="cursor-pointer select-none font-medium">How it works</summary>
          <p className="mt-2 leading-relaxed">
            Every <code>managedObject</code> from the RAML export is matched to the template&apos;s{" "}
            <code>IMPORT_CLASS_FILTER</code> rules. Parameters go into <code>A_&lt;class&gt;</code> tables, nested
            lists become child rows (with <code>listId</code>) or flattened block rows, and the export timestamp is
            written to <code>last_modified</code> / <code>last_actual_import</code>. The result is a ZIP containing the
            ready <code>.mdb</code>.{" "}
            {remote
              ? "The processing server keeps the job in memory: a backend restart drops queued or finished jobs, and the downloaded files are swept automatically."
              : "The job runs in the background on the server; you can leave this page and come back with the job id, but a server restart cancels it."}
          </p>
        </details>
      </section>
    </div>
  );
}
