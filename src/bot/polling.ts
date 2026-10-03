/**
 * grammY's `bot.start()` rejects on Telegram 401 (bad token) and 409
 * (another getUpdates is already running). Transient network errors during
 * setup are retried inside grammY, but a 409 during a redeploy — old and new
 * containers overlapping — rejects the promise. The app role used to ignore
 * that promise, so Node treated it as an unhandled rejection and exited.
 */

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;

export interface PollingController {
  start(options?: {
    onStart?: (botInfo: unknown) => void | Promise<void>;
  }): Promise<void>;
}

export interface PollingLog {
  info: (msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export function telegramErrorCode(err: unknown): number | undefined {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { error_code?: unknown }).error_code;
    if (typeof code === "number") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** 401 means the token is wrong or revoked. Retrying cannot succeed. */
export function isFatalTelegramAuthError(err: unknown): boolean {
  return telegramErrorCode(err) === 401;
}

/**
 * Exponential backoff for a 1-based failure count: 1s, 2s, 4s, … capped at
 * 60s, plus up to 25% jitter so two overlapping containers don't retry in lockstep.
 */
export function pollingBackoffMs(attempt: number, random: () => number = Math.random): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const exponent = Math.min(safeAttempt - 1, 6);
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** exponent);
  const jitter = Math.floor(Math.max(0, random()) * base * 0.25);
  return base + jitter;
}

export async function runTelegramPolling(
  bot: PollingController,
  options: {
    log: PollingLog;
    sleep?: (ms: number) => Promise<void>;
    backoffMs?: (attempt: number) => number;
  },
): Promise<void> {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const backoffMs = options.backoffMs ?? ((attempt) => pollingBackoffMs(attempt));
  const log = options.log;
  let attempt = 0;

  for (;;) {
    try {
      await bot.start({
        onStart: () => {
          attempt = 0;
          log.info("Bot started with polling");
        },
      });
      log.info("Telegram polling stopped");
      return;
    } catch (err) {
      if (isFatalTelegramAuthError(err)) {
        log.error({ err }, "Telegram bot token rejected (401); not retrying");
        throw err;
      }
      attempt += 1;
      const retryInMs = backoffMs(attempt);
      log.warn(
        { err, attempt, retryInMs, errorCode: telegramErrorCode(err) },
        "Telegram polling failed; retrying",
      );
      await sleep(retryInMs);
    }
  }
}
