import {
  del,
  head as blobHead,
  issueSignedToken,
  list,
  presignUrl,
  type HeadBlobResult,
  type IssuedSignedToken,
} from "@vercel/blob";
import { redactUrl } from "./config";

/**
 * Vercel Blob adapter (server-only).
 *
 * The backend never receives the Blob read-write token. Instead Vercel mints short-lived,
 * single-pathname presigned URLs (`issueSignedToken` + `presignUrl`) and hands only those to
 * the backend. The token itself stays in Vercel's environment.
 */

export type BlobHead = {
  pathname: string;
  size: number;
  contentType: string | null;
  uploadedAt: number | null;
};

export type PresignPutOptions = {
  maxBytes: number;
  ttlDays: number;
  validUntilMs?: number;
  contentType?: string;
  allowOverwrite?: boolean;
};

export type StorageProvider = {
  head(pathname: string): Promise<BlobHead | null>;
  presignGet(pathname: string, ttlMs: number): Promise<string>;
  presignPut(pathname: string, options: PresignPutOptions): Promise<string>;
  presignDelete(pathname: string, ttlMs: number): Promise<string>;
  sweepUploads(olderThanMs: number): Promise<number>;
};

const DEFAULT_TOKEN_TTL_MS = 60 * 60_000;
const TOKEN_REUSE_SAFETY_MS = 60_000;

/**
 * `presignUrl` caps the URL expiry at the delegation token expiry, so the token must live at
 * least as long as the longest URL we hand out (up to the result TTL, e.g. 6 h). Tokens are
 * cached per scope and only reused when the cached token still covers the requested expiry.
 */
type CachedToken = { token: IssuedSignedToken; validUntil: number };
const tokenCache = new Map<string, CachedToken>();

function blobToken(): string | undefined {
  return process.env.BLOB_READ_WRITE_TOKEN || undefined;
}

function commandOptions(): { token?: string } {
  const token = blobToken();
  return token ? { token } : {};
}

function cacheKey(pathname: string, operations: string[], maxBytes?: number, contentTypes?: string[]): string {
  return [pathname, operations.join(","), maxBytes ?? "", (contentTypes ?? []).join(",")].join("\u0000");
}

async function signedToken(
  pathname: string,
  operations: Array<"get" | "head" | "put" | "delete">,
  options: { maxBytes?: number; contentTypes?: string[]; validUntilMs?: number } = {},
): Promise<IssuedSignedToken> {
  const key = cacheKey(pathname, operations, options.maxBytes, options.contentTypes);
  const now = Date.now();
  const explicitUntil = Math.trunc(options.validUntilMs ?? 0);
  const requestedUntil = explicitUntil > now ? explicitUntil : now + DEFAULT_TOKEN_TTL_MS;

  const cached = tokenCache.get(key);
  if (cached && cached.validUntil >= requestedUntil && cached.validUntil > now + TOKEN_REUSE_SAFETY_MS) {
    return cached.token;
  }

  const validUntil = requestedUntil;
  const token = await issueSignedToken({
    pathname,
    operations,
    validUntil,
    maximumSizeInBytes: options.maxBytes,
    allowedContentTypes: options.contentTypes,
    ...commandOptions(),
  });
  tokenCache.set(key, { token, validUntil });
  if (tokenCache.size > 512) {
    for (const [k, v] of tokenCache) if (v.validUntil <= now + TOKEN_REUSE_SAFETY_MS) tokenCache.delete(k);
  }
  return token;
}

function toBlobHead(result: HeadBlobResult): BlobHead {
  return {
    pathname: result.pathname,
    size: Number(result.size),
    contentType: result.contentType ?? null,
    uploadedAt: result.uploadedAt ? new Date(result.uploadedAt).getTime() : null,
  };
}

let lastSweep = 0;

export const vercelBlobStorage: StorageProvider = {
  async head(pathname) {
    try {
      return toBlobHead(await blobHead(pathname, commandOptions()));
    } catch {
      return null;
    }
  },

  async presignGet(pathname, ttlMs) {
    const validUntil = Date.now() + Math.max(60_000, ttlMs);
    const token = await signedToken(pathname, ["get"], { validUntilMs: validUntil });
    const { presignedUrl } = await presignUrl(token, {
      operation: "get",
      pathname,
      access: "private",
      validUntil,
      // The result was just written; bypass the edge cache so the backend/user never receives
      // a stale 404 from a previous version of the object.
      useCache: false,
    });
    return presignedUrl;
  },

  async presignPut(pathname, options) {
    const contentTypes = options.contentType ? [options.contentType] : undefined;
    const ttlDays = Math.min(730, Math.max(1, Math.floor(options.ttlDays)));
    const validUntil = Math.min(
      Date.now() + 7 * 24 * 3600_000,
      options.validUntilMs ?? Date.now() + DEFAULT_TOKEN_TTL_MS,
    );
    const token = await signedToken(pathname, ["put"], {
      maxBytes: options.maxBytes,
      contentTypes,
      validUntilMs: validUntil,
    });
    const { presignedUrl } = await presignUrl(token, {
      operation: "put",
      pathname,
      access: "private",
      validUntil,
      maximumSizeInBytes: options.maxBytes,
      allowedContentTypes: contentTypes,
      addRandomSuffix: false,
      // Unique job pathname; overwrite is only needed when a retry re-uploads the same result.
      allowOverwrite: options.allowOverwrite ?? true,
      ttlDays,
    });
    return presignedUrl;
  },

  async presignDelete(pathname, ttlMs) {
    const validUntil = Date.now() + Math.max(60_000, ttlMs);
    const token = await signedToken(pathname, ["delete"], { validUntilMs: validUntil });
    const { presignedUrl } = await presignUrl(token, {
      operation: "delete",
      pathname,
      access: "private",
      validUntil,
    });
    return presignedUrl;
  },

  async sweepUploads(olderThanMs) {
    const now = Date.now();
    if (now - lastSweep < 6 * 3600_000) return 0;
    lastSweep = now;
    const cutoff = now - olderThanMs;
    let cursor: string | undefined;
    let deleted = 0;
    for (let page = 0; page < 10; page += 1) {
      const result = await list({ prefix: "netact/tmp/", limit: 1000, cursor, ...commandOptions() });
      const stale = result.blobs
        .filter((blob) => {
          const at = blob.uploadedAt ? new Date(blob.uploadedAt).getTime() : 0;
          return at > 0 && at < cutoff;
        })
        .map((blob) => blob.url);
      if (stale.length > 0) {
        await del(stale, commandOptions());
        deleted += stale.length;
      }
      cursor = result.cursor;
      if (!result.hasMore || !cursor) break;
    }
    return deleted;
  },
};

let override: StorageProvider | null = null;

/** Test seam: lets the integration tests exercise the routes without a real Blob store. */
export function __setStorageProviderForTests(provider: StorageProvider | null): void {
  override = provider;
}

export function storage(): StorageProvider {
  return override ?? vercelBlobStorage;
}

export function describeStorageError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // SDK errors contain only store metadata, but URLs can carry signed query strings.
  return message.replace(/https?:\/\/[^\s]+/g, (url) => redactUrl(url)).slice(0, 400);
}
