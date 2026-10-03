/**
 * When the background jobs may call Flutterwave.
 * The timers exist so a missed webhook or a drifting NGN balance is caught
 * without polling every minute (that exhausted the Fixie proxy quota).
 */
import {
  PAYOUT_RETRY_SUFFIX_CAP,
  PAYOUT_STATUS_SYNC_AFTER_MS,
  PAYOUT_STATUS_SYNC_BATCH,
  PAYOUT_STATUS_SYNC_INTERVAL_MS,
  PAYOUT_STATUS_SYNC_TICK_MS,
} from "../config/constants.js";

/** Live balance API, as opposed to the FLW_NGN_BALANCE_KOBO pin. */
export function ngnBalanceApiEnabled(env: {
  FLW_NGN_BALANCE_KOBO?: number | undefined;
  FLW_ENV?: string | undefined;
  FLW_SECRET_KEY?: string | undefined;
}): boolean {
  return env.FLW_NGN_BALANCE_KOBO === undefined && env.FLW_ENV === "live" && !!env.FLW_SECRET_KEY;
}

/**
 * Background NGN balance poll. `intervalSec <= 0` turns the timer off.
 * A payout still refreshes once, immediately before it sends.
 * `lastAttemptMs === null` means "never attempted" and is due immediately.
 */
export function ngnBalanceSyncDue(
  lastAttemptMs: number | null,
  nowMs: number,
  intervalSec: number,
): boolean {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) return false;
  if (lastAttemptMs === null || !Number.isFinite(lastAttemptMs)) return true;
  return nowMs - lastAttemptMs >= intervalSec * 1000;
}

/** Background balance syncs in a row before an admin alert. */
export const NGN_SYNC_FAILURES_BEFORE_ALERT = 3;

/** Minimum gap between those alerts. The failure streak is not reset by the alert. */
export const NGN_SYNC_FAILURE_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * True when the balance sync has failed `threshold` times in a row and the
 * previous alert (if any) is outside the cooldown.
 */
export function ngnSyncFailureAlertDue(input: {
  consecutiveFailures: number;
  lastAlertMs: number | null;
  nowMs: number;
  cooldownMs: number;
  threshold?: number;
}): boolean {
  const threshold = input.threshold ?? NGN_SYNC_FAILURES_BEFORE_ALERT;
  if (!Number.isFinite(input.consecutiveFailures) || input.consecutiveFailures < threshold) {
    return false;
  }
  if (input.lastAlertMs === null) return true;
  return input.nowMs - input.lastAlertMs >= input.cooldownMs;
}

export type ChargeVerifyDecision = "verify" | "disabled" | "window-closed" | "too-early" | "backoff";

/**
 * Safety-net poll for one unpaid buy. Webhooks are the confirmation path;
 * this only runs when a charge is still open.
 * - `intervalSec <= 0` disables the poll (the payment-window sweeper still
 *   verifies once when the window ends).
 * - No window, or `now` past the window: stop. Do not poll abandoned
 *   checkouts forever.
 * - Otherwise wait `firstAfterSec`, then at least `intervalSec` between tries.
 */
export function chargeVerifyDecision(input: {
  nowMs: number;
  awaitingSinceMs: number;
  windowEndsAtMs: number | null;
  lastCheckedAtMs: number | null;
  firstAfterSec: number;
  intervalSec: number;
}): ChargeVerifyDecision {
  if (!Number.isFinite(input.intervalSec) || input.intervalSec <= 0) return "disabled";
  if (input.windowEndsAtMs === null || input.nowMs >= input.windowEndsAtMs) return "window-closed";
  const firstAfterMs = Math.max(0, input.firstAfterSec) * 1000;
  if (input.nowMs - input.awaitingSinceMs < firstAfterMs) return "too-early";
  if (
    input.lastCheckedAtMs !== null &&
    input.nowMs - input.lastCheckedAtMs < input.intervalSec * 1000
  ) {
    return "backoff";
  }
  return "verify";
}

/**
 * True when an in-progress payout is old enough to ask Flutterwave, and the
 * last automatic check (if any) is outside the gap. `lastCheckedAtMs === null`
 * means this payout has never been checked.
 */
export function payoutStatusCheckDue(input: {
  nowMs: number;
  inProgressSinceMs: number;
  lastCheckedAtMs: number | null;
  minAgeMs?: number;
  intervalMs?: number;
}): boolean {
  const minAgeMs = input.minAgeMs ?? PAYOUT_STATUS_SYNC_AFTER_MS;
  const intervalMs = input.intervalMs ?? PAYOUT_STATUS_SYNC_INTERVAL_MS;
  if (input.nowMs - input.inProgressSinceMs < minAgeMs) return false;
  if (input.lastCheckedAtMs !== null && input.nowMs - input.lastCheckedAtMs < intervalMs) {
    return false;
  }
  return true;
}

/**
 * Hard ceiling for this job on one worker. The sweep lock stops a second
 * worker from running at the same time, and each payout is skipped until
 * its stored check time is older than the interval.
 */
export function maxPayoutStatusFixieRequestsPerHour(): number {
  const sweepsPerHour = (60 * 60 * 1000) / PAYOUT_STATUS_SYNC_TICK_MS;
  return sweepsPerHour * PAYOUT_STATUS_SYNC_BATCH * PAYOUT_RETRY_SUFFIX_CAP;
}
