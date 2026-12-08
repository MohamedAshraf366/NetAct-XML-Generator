import type { RemoteLimits } from "./config";

/**
 * Pathnames and file types for the remote flow. Everything here is pure so both the Vercel
 * routes and the backend can enforce the same rules, and the tests can exercise them directly.
 */

export type InputKind = "xml" | "template";

const XML_EXTENSIONS = [".xml", ".rar", ".gz"];
const TEMPLATE_EXTENSIONS = [".mdb", ".accdb"];

/** Lower-cased extension including the leading dot, e.g. `.xml.gz` -> `.gz`. */
export function extensionOf(name: string): string {
  const base = name.toLowerCase().split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot);
}

/** `export.xml.gz` is a gzip that contains XML, so it is an XML input. */
export function inputKindOf(name: string): InputKind | null {
  const ext = extensionOf(name);
  if (XML_EXTENSIONS.includes(ext)) return "xml";
  if (TEMPLATE_EXTENSIONS.includes(ext)) return "template";
  return null;
}

export function limitFor(kind: InputKind, limits: RemoteLimits): number {
  return kind === "xml" ? limits.maxXmlBytes : limits.maxTemplateBytes;
}

export function isPlainFileName(name: string): boolean {
  if (!name || name.length > 200) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  if (name === "." || name === "..") return false;
  return inputKindOf(name) !== null;
}

/** A Blob-safe, stable file name: ASCII letters/digits/dot/dash/underscore only. */
export function safeFileName(name: string): string {
  const plain = (name.split(/[\\/]/).pop() ?? "").trim();
  const ext = extensionOf(plain);
  const stem = ext ? plain.slice(0, -ext.length) : plain;
  let safeStem = stem.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|_+$/g, "");
  if (!safeStem) safeStem = "netact";
  if (safeStem.length > 100) safeStem = safeStem.slice(0, 100);
  const safeExt = ext.replace(/[^a-z0-9.]/g, "");
  return `${safeStem}${safeExt}`;
}

/** Mirrors the local fill job naming so the produced archive keeps the same name. */
export function baseName(name: string): string {
  const cleaned = safeFileName(name)
    .replace(/\.(xml|mdb|accdb)(\.(gz|zip|rar))?$/i, "")
    .replace(/\.(gz|zip|rar)$/i, "")
    .trim();
  return cleaned || "netact";
}

export function uploadPathname(uploadId: string, kind: InputKind, name: string): string {
  return `netact/tmp/${uploadId}/${kind}-${safeFileName(name)}`;
}

export function resultPathname(jobId: string, xmlName: string): string {
  return `netact/results/${jobId}/${baseName(xmlName)}.zip`;
}

export const UPLOAD_ID_RE = /^[0-9a-f]{16}$/;
export const JOB_ID_RE = /^[0-9a-f]{24}$/;

export function isUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

export function isJobId(id: string): boolean {
  return JOB_ID_RE.test(id);
}

/** Only accept pathnames this application created, never arbitrary store paths. */
export function isOurInputPathname(pathname: string): boolean {
  return /^netact\/tmp\/[0-9a-f]{16}\/(xml|template)-[A-Za-z0-9._-]+$/.test(pathname);
}

export function isOurResultPathname(pathname: string): boolean {
  return /^netact\/results\/[0-9a-f]{24}\/[A-Za-z0-9._-]+\.zip$/.test(pathname);
}
