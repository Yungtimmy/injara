import { describe, expect, it } from "vitest";
import {
  NGN_SYNC_FAILURE_ALERT_COOLDOWN_MS,
  NGN_SYNC_FAILURES_BEFORE_ALERT,
  chargeVerifyDecision,
  ngnBalanceApiEnabled,
  ngnBalanceSyncDue,
  ngnSyncFailureAlertDue,
} from "../../src/services/flw-poll.js";

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const TICK_MS = 60_000;

function balancePollsInMonth(intervalSec: number): number {
  let last: number | null = null;
  let count = 0;
  for (let t = 0; t < MONTH_MS; t += TICK_MS) {
    if (ngnBalanceSyncDue(last, t, intervalSec)) {
      count += 1;
      last = t;
    }
  }
  return count;
}

describe("ngnBalanceSyncDue", () => {
  it("syncs immediately, then only after the interval", () => {
    expect(ngnBalanceSyncDue(null, 0, 1800)).toBe(true);
    expect(ngnBalanceSyncDue(1_000, 1_000 + 1799_000, 1800)).toBe(false);
    expect(ngnBalanceSyncDue(1_000, 1_000 + 1800_000, 1800)).toBe(true);
  });

  it("stays off when the interval is zero or negative", () => {
    expect(ngnBalanceSyncDue(null, 0, 0)).toBe(false);
    expect(ngnBalanceSyncDue(null, 60_000, -1)).toBe(false);
  });

  it("counts 43,200 polls a month at 60s and 1,440 at the 30-minute default", () => {
    expect(balancePollsInMonth(60)).toBe(43_200);
    expect(balancePollsInMonth(1800)).toBe(1_440);
  });
});

describe("ngnBalanceApiEnabled", () => {
  it("requires live keys and an unpinned balance", () => {
    expect(ngnBalanceApiEnabled({ FLW_ENV: "live", FLW_SECRET_KEY: "sk" })).toBe(true);
    expect(
      ngnBalanceApiEnabled({ FLW_ENV: "live", FLW_SECRET_KEY: "sk", FLW_NGN_BALANCE_KOBO: 0 }),
    ).toBe(false);
    expect(ngnBalanceApiEnabled({ FLW_ENV: "sandbox", FLW_SECRET_KEY: "sk" })).toBe(false);
    expect(ngnBalanceApiEnabled({ FLW_ENV: "live", FLW_SECRET_KEY: "" })).toBe(false);
  });
});

describe("chargeVerifyDecision", () => {
  const windowMs = 45 * 60 * 1000;
  const firstAfterSec = 120;
  const intervalSec = 600;

  function pollsWhileOpen(openForMs: number): number {
    let last: number | null = null;
    let count = 0;
    for (let t = 0; t < openForMs && t < windowMs; t += TICK_MS) {
      const decision = chargeVerifyDecision({
        nowMs: t,
        awaitingSinceMs: 0,
        windowEndsAtMs: windowMs,
        lastCheckedAtMs: last,
        firstAfterSec,
        intervalSec,
      });
      if (decision === "verify") {
        count += 1;
        last = t;
      }
    }
    return count;
  }

  it("waits, then backs off, and stops at the payment window", () => {
    expect(
      chargeVerifyDecision({
        nowMs: 60_000,
        awaitingSinceMs: 0,
        windowEndsAtMs: windowMs,
        lastCheckedAtMs: null,
        firstAfterSec,
        intervalSec,
      }),
    ).toBe("too-early");

    expect(
      chargeVerifyDecision({
        nowMs: 120_000,
        awaitingSinceMs: 0,
        windowEndsAtMs: windowMs,
        lastCheckedAtMs: null,
        firstAfterSec,
        intervalSec,
      }),
    ).toBe("verify");

    expect(
      chargeVerifyDecision({
        nowMs: 120_000 + 599_000,
        awaitingSinceMs: 0,
        windowEndsAtMs: windowMs,
        lastCheckedAtMs: 120_000,
        firstAfterSec,
        intervalSec,
      }),
    ).toBe("backoff");

    expect(
      chargeVerifyDecision({
        nowMs: windowMs,
        awaitingSinceMs: 0,
        windowEndsAtMs: windowMs,
        lastCheckedAtMs: null,
        firstAfterSec,
        intervalSec,
      }),
    ).toBe("window-closed");

    expect(
      chargeVerifyDecision({
        nowMs: 10 * 60 * 1000,
        awaitingSinceMs: 0,
        windowEndsAtMs: null,
        lastCheckedAtMs: null,
        firstAfterSec,
        intervalSec,
      }),
    ).toBe("window-closed");
  });

  it("is one check for a 10-minute wait and five across the full 45-minute window", () => {
    expect(pollsWhileOpen(10 * 60 * 1000)).toBe(1);
    expect(pollsWhileOpen(windowMs)).toBe(5);
  });

  it("does nothing when the interval is disabled", () => {
    expect(
      chargeVerifyDecision({
        nowMs: 10 * 60 * 1000,
        awaitingSinceMs: 0,
        windowEndsAtMs: windowMs,
        lastCheckedAtMs: null,
        firstAfterSec,
        intervalSec: 0,
      }),
    ).toBe("disabled");
  });
});

describe("ngnSyncFailureAlertDue", () => {
  const cooldownMs = NGN_SYNC_FAILURE_ALERT_COOLDOWN_MS;

  it("alerts on the third consecutive failure, then respects the cooldown", () => {
    expect(NGN_SYNC_FAILURES_BEFORE_ALERT).toBe(3);
    expect(
      ngnSyncFailureAlertDue({
        consecutiveFailures: 2,
        lastAlertMs: null,
        nowMs: 1_000,
        cooldownMs,
      }),
    ).toBe(false);
    expect(
      ngnSyncFailureAlertDue({
        consecutiveFailures: 3,
        lastAlertMs: null,
        nowMs: 1_000,
        cooldownMs,
      }),
    ).toBe(true);
    expect(
      ngnSyncFailureAlertDue({
        consecutiveFailures: 4,
        lastAlertMs: 1_000,
        nowMs: 1_000 + cooldownMs - 1,
        cooldownMs,
      }),
    ).toBe(false);
    expect(
      ngnSyncFailureAlertDue({
        consecutiveFailures: 4,
        lastAlertMs: 1_000,
        nowMs: 1_000 + cooldownMs,
        cooldownMs,
      }),
    ).toBe(true);
  });
});
