import os from "node:os";

export interface CpuTimes {
  busy: number;
  total: number;
}

export interface CpuUsage {
  usagePercent: number;
  perCorePercent: number[];
  sampleWindowMs: number;
}

interface CpuSample {
  at: number;
  cores: CpuTimes[];
}

/** A baseline younger than this is too short to mean anything; wait until it is this old. */
export const MIN_WINDOW_MS = 300;
/** A baseline older than this averages over a stale window; take a fresh one instead. */
export const MAX_WINDOW_MS = 10_000;

export function readCoreTimes(): CpuTimes[] {
  return os.cpus().map(({ times }) => {
    const busy = times.user + times.nice + times.sys + times.irq;
    return { busy, total: busy + times.idle };
  });
}

function percent(busy: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (busy / total) * 100)) * 10) / 10;
}

export function computeUsage(previous: CpuSample, next: CpuSample): CpuUsage {
  let busy = 0;
  let total = 0;
  const perCorePercent = next.cores.map((core, index) => {
    const before = previous.cores[index] ?? { busy: 0, total: 0 };
    const coreBusy = core.busy - before.busy;
    const coreTotal = core.total - before.total;
    busy += coreBusy;
    total += coreTotal;
    return percent(coreBusy, coreTotal);
  });
  return {
    usagePercent: percent(busy, total),
    perCorePercent,
    sampleWindowMs: next.at - previous.at,
  };
}

/**
 * CPU usage needs two samples. The sampler keeps the previous call's sample as the baseline, so a
 * client polling every few seconds gets the average since its last poll without any background
 * timer. With no fresh baseline (first call, or the last one older than `MAX_WINDOW_MS`) the call
 * waits `MIN_WINDOW_MS` for a second sample.
 */
export class CpuSampler {
  private baseline: CpuSample | null = null;

  constructor(
    private readonly dependencies: {
      readCores: () => CpuTimes[];
      now: () => number;
      sleep: (ms: number) => Promise<void>;
    } = {
      readCores: readCoreTimes,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  ) {}

  async sample(): Promise<CpuUsage> {
    const { readCores, now, sleep } = this.dependencies;
    let baseline = this.baseline;
    if (!baseline || now() - baseline.at > MAX_WINDOW_MS) {
      baseline = { at: now(), cores: readCores() };
    }
    const age = now() - baseline.at;
    if (age < MIN_WINDOW_MS) await sleep(MIN_WINDOW_MS - age);
    const next: CpuSample = { at: now(), cores: readCores() };
    this.baseline = next;
    return computeUsage(baseline, next);
  }
}
