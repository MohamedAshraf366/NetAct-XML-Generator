import { spawn, type ChildProcess } from "node:child_process";
import type { ScanConfig } from "./scanConfig";

/**
 * Child-process plumbing for the Rust scanner: bounded execution, a health probe with TTL, a
 * circuit breaker and a deadline-aware semaphore. All of it is defensive - any doubt about the
 * child means "use the JavaScript scanner instead".
 */

const MAX_STDERR = 8 * 1024;
const KILL_GRACE_MS = 5_000;

export type SpawnImpl = typeof spawn;

let spawnImpl: SpawnImpl = spawn;

/** Test seam: lets the fault-injection suite simulate missing binaries, hangs and bad output. */
export function __setSpawnForTests(fn: SpawnImpl | null): void {
  spawnImpl = fn ?? spawn;
}

export type ProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  timedOut: boolean;
  spawnError?: NodeJS.ErrnoException;
};

/** Environment for the child: enough to run, nothing that leaks configuration or secrets. */
function childEnv(): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const key of [
    "PATH",
    "Path",
    "SystemRoot",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "LANG",
    "LC_ALL",
  ]) {
    const v = process.env[key];
    if (v !== undefined) out[key] = v;
  }
  return out as NodeJS.ProcessEnv;
}

/**
 * Runs the binary with a hard timeout. On timeout the child is killed and `close` is awaited for a
 * bounded grace period, so a wedged process can never hold the request open indefinitely.
 */
export function runProcess(
  bin: string,
  args: string[],
  opts: { timeoutMs: number; cwd?: string },
): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(bin, args, {
        cwd: opts.cwd,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: childEnv(),
        // Never a shell: the binary path/args are data, not a command line.
        shell: false,
      });
    } catch (e) {
      resolve({ code: null, signal: null, stderr: "", timedOut: false, spawnError: e as NodeJS.ErrnoException });
      return;
    }

    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (r: ProcessResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(r);
    };

    child.stderr?.on("data", (c: Buffer | string) => {
      if (stderr.length >= MAX_STDERR) return;
      const s = typeof c === "string" ? c : c.toString("latin1");
      stderr += s.slice(0, MAX_STDERR - stderr.length);
    });
    child.on("error", (e) =>
      finish({ code: null, signal: null, stderr, timedOut, spawnError: e as NodeJS.ErrnoException }),
    );
    child.on("close", (code, signal) => finish({ code, signal, stderr, timedOut }));

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      // A process that ignores SIGKILL (or a wedged pipe) must not keep us waiting forever.
      graceTimer = setTimeout(
        () => finish({ code: null, signal: "SIGKILL", stderr, timedOut: true }),
        KILL_GRACE_MS,
      );
    }, Math.max(1, opts.timeoutMs));
    // Deliberately ref'd: the caller is awaiting this promise, so these timers must keep the
    // event loop alive until they fire or are cleared on close. They are bounded (timeout +
    // kill grace) and always cleared in `finish`.
  });
}

export type HealthResult = { ok: true } | { ok: false; reason: "bin_missing" | "health_failed" };

/** Simple counting semaphore where every waiter has an absolute deadline. */
export class DeadlineSemaphore {
  private active = 0;
  private waiters: { resolve: (release: (() => void) | null) => void; timer: NodeJS.Timeout }[] = [];

  constructor(public readonly limit: number) {}

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  private releaseFn(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(this.releaseFn());
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }

  /** Resolves with a release function, or null when the deadline passes first. */
  acquire(deadline: number): Promise<(() => void) | null> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.releaseFn());
    }
    const wait = deadline - Date.now();
    if (wait <= 0) return Promise.resolve(null);

    return new Promise((resolve) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i !== -1) this.waiters.splice(i, 1);
          resolve(null);
        }, wait),
      };
      // Ref'd on purpose (see runProcess): an awaiting caller must not lose the event loop.
      this.waiters.push(waiter);
    });
  }
}

/** Consecutive-failure breaker; a cooled-down open breaker lets one half-open attempt through. */
export class CircuitBreaker {
  private failures = 0;
  private open = false;
  private openedAt = 0;

  constructor(
    private readonly threshold = 3,
    private cooldownMs = 60_000,
  ) {}

  setCooldown(ms: number): void {
    this.cooldownMs = ms;
  }

  allow(now = Date.now()): boolean {
    if (!this.open) return true;
    if (now - this.openedAt >= this.cooldownMs) {
      // Half-open: allow a single attempt; success closes it, failure re-opens it.
      this.open = false;
      this.failures = this.threshold - 1;
      return true;
    }
    return false;
  }

  success(): void {
    this.failures = 0;
    this.open = false;
  }

  failure(now = Date.now()): void {
    this.failures++;
    if (this.failures >= this.threshold) {
      this.open = true;
      this.openedAt = now;
    }
  }

  get isOpen(): boolean {
    return this.open;
  }

  reset(): void {
    this.failures = 0;
    this.open = false;
    this.openedAt = 0;
  }
}

export class ScanRuntime {
  readonly sem: DeadlineSemaphore;
  readonly breaker: CircuitBreaker;
  private health: { ok: boolean; checkedAt: number; reason?: "bin_missing" | "health_failed" } = {
    ok: false,
    checkedAt: 0,
  };
  private probing: Promise<HealthResult> | null = null;

  constructor(private readonly cfg: ScanConfig) {
    this.sem = new DeadlineSemaphore(cfg.concurrency);
    this.breaker = new CircuitBreaker(3, cfg.healthTtlMs);
  }

  private probe(): Promise<HealthResult> {
    if (this.probing) return this.probing;
    this.probing = (async (): Promise<HealthResult> => {
      const r = await runProcess(this.cfg.binPath, ["--version"], {
        timeoutMs: 5_000,
      });
      if (r.spawnError?.code === "ENOENT" || r.spawnError?.code === "EACCES") {
        return { ok: false, reason: "bin_missing" };
      }
      const ok = r.code === 0 && !r.timedOut && !r.spawnError;
      return ok ? { ok: true } : { ok: false, reason: "health_failed" };
    })().finally(() => {
      this.probing = null;
    });
    return this.probing;
  }

  /** Health probe (cached for the TTL) plus the breaker check. */
  async ready(now = Date.now()): Promise<HealthResult | { ok: false; reason: "breaker_open" }> {
    if (!this.breaker.allow(now)) return { ok: false, reason: "breaker_open" };

    if (this.cfg.healthTtlMs > 0 && now - this.health.checkedAt < this.cfg.healthTtlMs) {
      return this.health.ok ? { ok: true } : { ok: false, reason: this.health.reason ?? "health_failed" };
    }

    const result = await this.probe();
    this.health = result.ok
      ? { ok: true, checkedAt: now }
      : { ok: false, checkedAt: now, reason: result.reason };
    return result;
  }

  noteSuccess(): void {
    this.breaker.success();
  }

  noteFailure(now = Date.now()): void {
    this.breaker.failure(now);
  }

  resetForTests(): void {
    this.health = { ok: false, checkedAt: 0 };
    this.breaker.reset();
  }
}

let cached: ScanRuntime | null = null;
let cachedKey = "";

export function getRuntime(cfg: ScanConfig): ScanRuntime {
  const key = `${cfg.binPath}|${cfg.concurrency}|${cfg.timeoutMs}|${cfg.healthTtlMs}`;
  if (!cached || key !== cachedKey) {
    cached = new ScanRuntime(cfg);
    cachedKey = key;
  }
  return cached;
}

export function __resetRuntimeForTests(): void {
  cached = null;
  cachedKey = "";
}
