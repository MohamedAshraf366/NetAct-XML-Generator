import os from "node:os";
import path from "node:path";

/**
 * Configuration for the optional Rust XML scanner.
 *
 * Everything is env-driven and the default is `off`: deploying this code changes nothing until an
 * operator opts in. Thresholds are platform-specific because process start-up is far cheaper on
 * Linux than on Windows (see poc/REPORT.md).
 *
 *   RUST_SCAN_MODE              off | shadow | auto          (default off; "enforce" is rejected)
 *   RUST_SCAN_BIN               explicit binary path
 *   RUST_SCAN_MIN_MB_WINDOWS    default 20
 *   RUST_SCAN_MIN_MB_LINUX      default 2
 *   RUST_SCAN_MIN_MB            optional cross-platform override
 *   RUST_SCAN_CONCURRENCY       default max(1, min(2, cpus / 2))
 *   RUST_SCAN_TIMEOUT_MS        default 120000
 *   RUST_SCAN_MAX_OUTPUT_MB     default 256
 *   RUST_SCAN_HEALTH_TTL_MS     default 60000
 *   RUST_SCAN_LOG               0/false/off disables the structured log line
 */

export type ScanMode = "off" | "shadow" | "auto";

export type ScanConfig = {
  mode: ScanMode;
  binPath: string;
  /** Effective size threshold in bytes. */
  minBytes: number;
  concurrency: number;
  timeoutMs: number;
  maxOutputBytes: number;
  healthTtlMs: number;
  log: boolean;
};

export type ScanConfigResult = { config: ScanConfig; warnings: string[] };

const MB = 1024 * 1024;

export function defaultBinPath(cwd = process.cwd(), platform = process.platform, arch = process.arch): string {
  const exe = platform === "win32" ? "rust-scan.exe" : "rust-scan";
  return path.join(cwd, "bin", "rust-scan", `${platform}-${arch}`, exe);
}

export function builtInThresholdMb(platform = process.platform): number {
  return platform === "win32" ? 20 : 2;
}

function parseMode(raw: string | undefined, warnings: string[]): ScanMode {
  const v = (raw ?? "off").trim().toLowerCase();
  if (v === "off" || v === "shadow" || v === "auto") return v;
  if (v === "enforce") {
    warnings.push('RUST_SCAN_MODE="enforce" is not supported in v1; using "off".');
  } else {
    warnings.push(`RUST_SCAN_MODE="${raw}" is invalid; using "off".`);
  }
  return "off";
}

/** Parses a non-negative number, recording a warning and returning the fallback when invalid. */
function number(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  warnings: string[],
  opts: { min?: number; integer?: boolean; allowZero?: boolean } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  const min = opts.min ?? 0;
  const ok =
    Number.isFinite(n) &&
    n >= min &&
    (opts.allowZero !== false || n > 0) &&
    (!opts.integer || Number.isInteger(n));
  if (!ok) {
    warnings.push(`${name}="${raw}" is invalid; using the default ${fallback}.`);
    return fallback;
  }
  return n;
}

export function loadScanConfig(env: Record<string, string | undefined> = process.env): ScanConfigResult {
  const warnings: string[] = [];

  const mode = parseMode(env.RUST_SCAN_MODE, warnings);

  // Threshold precedence: platform-specific -> cross-platform override -> built-in default.
  const platformVar = process.platform === "win32" ? "RUST_SCAN_MIN_MB_WINDOWS" : "RUST_SCAN_MIN_MB_LINUX";
  const defaultMb = builtInThresholdMb();
  const platformMb =
    env[platformVar] !== undefined && env[platformVar]!.trim() !== ""
      ? number(env, platformVar, defaultMb, warnings, { allowZero: true })
      : env.RUST_SCAN_MIN_MB !== undefined && env.RUST_SCAN_MIN_MB.trim() !== ""
        ? number(env, "RUST_SCAN_MIN_MB", defaultMb, warnings, { allowZero: true })
        : defaultMb;

  const cpus = typeof os.cpus === "function" ? os.cpus().length : 1;
  const defaultConcurrency = Math.max(1, Math.min(2, Math.floor(cpus / 2)));

  const logRaw = (env.RUST_SCAN_LOG ?? "").trim().toLowerCase();
  const log = !(logRaw === "0" || logRaw === "false" || logRaw === "off" || logRaw === "no");

  const config: ScanConfig = {
    mode,
    binPath: env.RUST_SCAN_BIN?.trim() || defaultBinPath(),
    minBytes: Math.round(platformMb * MB),
    concurrency: number(env, "RUST_SCAN_CONCURRENCY", defaultConcurrency, warnings, { min: 1, integer: true }),
    timeoutMs: number(env, "RUST_SCAN_TIMEOUT_MS", 120_000, warnings, { min: 1, integer: true }),
    maxOutputBytes: Math.round(number(env, "RUST_SCAN_MAX_OUTPUT_MB", 256, warnings, { min: 1 }) * MB),
    healthTtlMs: number(env, "RUST_SCAN_HEALTH_TTL_MS", 60_000, warnings, { min: 0, integer: true }),
    log,
  };

  return { config, warnings };
}
