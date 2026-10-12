/** A few minutes: often enough to see a climb, quiet enough for PXXL logs. */
export const MEMORY_LOG_INTERVAL_MS = 3 * 60 * 1000;

type MemoryLog = {
  info: (obj: Record<string, unknown>, msg: string) => void;
};

export function memorySample(): { rss: number; heapUsed: number } {
  const { rss, heapUsed } = process.memoryUsage();
  return { rss, heapUsed };
}

/**
 * Logs rss and heapUsed immediately and then on an interval. The timer is
 * unref'd so it cannot keep a shutting-down process alive.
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
