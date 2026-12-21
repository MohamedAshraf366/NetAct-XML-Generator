/**
 * Structured per-stage timing logs. One JSON line per phase so hosting logs
 * (Altare/Render/Railway) can be grepped and compared across runs. Never log
 * file contents, file names, or secrets here — only phase, sizes and counts.
 */
export type TimingFields = {
  bytes?: number;
  count?: number;
  [key: string]: number | string | boolean | undefined;
};

export function logTiming(phase: string, startedAt: number, fields: TimingFields = {}): void {
  const ms = Math.max(0, Math.round(performance.now() - startedAt));
  const out: Record<string, number | string | boolean> = { timing: phase, ms };
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) out[k] = v;
  }
  if (typeof fields.bytes === "number" && fields.bytes > 0 && ms > 0) {
    out.mbps = Math.round(((fields.bytes / 1048576) / (ms / 1000)) * 100) / 100;
  }
  console.log(JSON.stringify(out));
}

export const nowMs = (): number => performance.now();
