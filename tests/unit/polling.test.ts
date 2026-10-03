import { describe, expect, it, vi } from "vitest";
import {
  isFatalTelegramAuthError,
  pollingBackoffMs,
  runTelegramPolling,
  type PollingLog,
} from "../../src/bot/polling.js";

function conflict(code = 409): Error {
  const err = new Error(`Call to 'getUpdates' failed! (${code}: Conflict)`);
  return Object.assign(err, { error_code: code });
}

function logger(): PollingLog & { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("isFatalTelegramAuthError", () => {
  it("treats Telegram 401 as fatal, including when wrapped as a cause", () => {
    expect(isFatalTelegramAuthError(conflict(401))).toBe(true);
    expect(isFatalTelegramAuthError(conflict(409))).toBe(false);
    const wrapped = new Error("polling failed", { cause: conflict(401) });
    expect(isFatalTelegramAuthError(wrapped)).toBe(true);
    expect(isFatalTelegramAuthError(new Error("fetch failed"))).toBe(false);
  });
});

describe("pollingBackoffMs", () => {
  it("backs off exponentially and caps at 60s", () => {
    expect(pollingBackoffMs(1, () => 0)).toBe(1_000);
    expect(pollingBackoffMs(2, () => 0)).toBe(2_000);
    expect(pollingBackoffMs(3, () => 0)).toBe(4_000);
    expect(pollingBackoffMs(7, () => 0)).toBe(60_000);
    expect(pollingBackoffMs(20, () => 0)).toBe(60_000);
  });

  it("adds up to 25% jitter", () => {
    expect(pollingBackoffMs(1, () => 1)).toBe(1_250);
    expect(pollingBackoffMs(3, () => 0.5)).toBe(4_500);
  });
});

describe("runTelegramPolling", () => {
  it("retries a 409 conflict with backoff, then keeps polling once start succeeds", async () => {
    const log = logger();
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const bot = {
      start: vi.fn(async (options?: { onStart?: () => void }) => {
        calls += 1;
        if (calls === 1) throw conflict(409);
        options?.onStart?.();
      }),
    };

    await runTelegramPolling(bot, { log, sleep, backoffMs: (attempt) => attempt * 100 });

    expect(bot.start).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(100);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, retryInMs: 100, errorCode: 409 }),
      "Telegram polling failed; retrying",
    );
    expect(log.info).toHaveBeenCalledWith("Bot started with polling");
    expect(log.error).not.toHaveBeenCalled();
  });

  it("retries a transient network error", async () => {
    const log = logger();
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const bot = {
      start: vi.fn(async (options?: { onStart?: () => void }) => {
        calls += 1;
        if (calls < 3) throw new TypeError("fetch failed");
        options?.onStart?.();
      }),
    };

    await runTelegramPolling(bot, { log, sleep, backoffMs: () => 5 });

    expect(bot.start).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("resets the backoff after polling has started successfully", async () => {
    const log = logger();
    const delays: number[] = [];
    let calls = 0;
    const bot = {
      start: vi.fn(async (options?: { onStart?: () => void }) => {
        calls += 1;
        if (calls === 1) throw conflict(409);
        options?.onStart?.();
        if (calls === 2) throw conflict(409);
      }),
    };

    await runTelegramPolling(bot, {
      log,
      sleep: async (ms) => {
        delays.push(ms);
      },
      backoffMs: (attempt) => attempt * 100,
    });

    expect(delays).toEqual([100, 100]);
  });

  it("does not retry a rejected bot token", async () => {
    const log = logger();
    const sleep = vi.fn(async () => {});
    const bot = {
      start: vi.fn(async () => {
        throw conflict(401);
      }),
    };

    await expect(runTelegramPolling(bot, { log, sleep })).rejects.toMatchObject({ error_code: 401 });

    expect(bot.start).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ error_code: 401 }) }),
      "Telegram bot token rejected (401); not retrying",
    );
  });
});
