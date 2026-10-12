import { readFileSync } from "node:fs";

/** A few minutes: often enough to see a climb, quiet enough for PXXL logs. */
export const MEMORY_LOG_INTERVAL_MS = 3 * 60 * 1000;

type MemoryLog = {
  info: (obj: Record<string, unknown>, msg: string) => void;
};

export type MemorySample = {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  threads: number;
  jemalloc: boolean;
};

let jemallocMapped: boolean | undefined;

/** True when libjemalloc is in this process's map. LD_PRELOAD failures are silent. */
export function jemallocIsMapped(): boolean {
  if (jemallocMapped !== undefined) return jemallocMapped;
  try {
    jemallocMapped = readFileSync("/proc/self/maps", "utf8").includes("libjemalloc");
  } catch {
    jemallocMapped = false;
  }
  return jemallocMapped;
}

export function threadCount(): number {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const match = /^Threads:\s+(\d+)/m.exec(status);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

export function memorySample(): MemorySample {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
  return {
    rss,
    heapUsed,
    heapTotal,
    external,
    arrayBuffers,
    threads: threadCount(),
    jemalloc: jemallocIsMapped(),
  };
}

/**
 * Logs rss, heap, threads, and whether jemalloc is mapped, immediately and
 * then on an interval. The timer is unref'd so it cannot keep a shutting-down
 * process alive. The first line is the startup proof: a missing LD_PRELOAD
 * still starts the process.
 */
export function startMemoryLogger(
  log: MemoryLog,
  role: string,
  intervalMs: number = MEMORY_LOG_INTERVAL_MS,
): NodeJS.Timeout {
  const write = () => {
    log.info({ role, ...memorySample() }, "process memory");
  };
  write();
  const timer = setInterval(write, intervalMs);
  timer.unref();
  return timer;
}
