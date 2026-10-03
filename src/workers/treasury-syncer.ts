import { syncTreasuryInj, syncTreasuryNgn } from "../services/treasury.js";
import {
  NGN_SYNC_FAILURE_ALERT_COOLDOWN_MS,
  ngnBalanceApiEnabled,
  ngnBalanceSyncDue,
  ngnSyncFailureAlertDue,
} from "../services/flw-poll.js";
import { checkNgnPoolAlert } from "../services/ngn-pool-alert.js";
import { checkReservedStuckAlert } from "../services/reserved-stuck-alert.js";
import { checkStuckPayoutAlert } from "../services/payout-stuck-alert.js";
import { notifyAdmin } from "../services/notifications.js";
import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ worker: "treasury-syncer" });

export async function runTreasurySyncer(): Promise<void> {
  // INJ sync and the local alerts stay on a short loop. The Flutterwave
  // balance read is gated separately so it does not run every pass.
  const LOOP_MS = 60_000;
  let lastNgnSyncAttemptMs: number | null = null;
  let consecutiveNgnSyncFailures = 0;
  let lastNgnSyncFailureAlertMs: number | null = null;

  log.info(
    { ngnBalanceSyncSec: getEnv().FLW_NGN_BALANCE_SYNC_SEC },
    "Treasury syncer started",
  );

  while (true) {
    try {
      await syncTreasuryInj();
      log.debug("Treasury INJ balance synced");
    } catch (err) {
      log.error({ err }, "Treasury INJ sync error");
    }

    // Sync the NGN pool from the FLW balance API unless the env override
    // pins it. FLW live keys required — skip quietly in sandbox to avoid
    // error spam from an endpoint the sandbox may not serve.
    // Record the attempt even when the call fails so an outage cannot
    // tighten the interval back to the loop period.
    const env = getEnv();
    const nowMs = Date.now();
    if (
      ngnBalanceApiEnabled(env) &&
      ngnBalanceSyncDue(lastNgnSyncAttemptMs, nowMs, env.FLW_NGN_BALANCE_SYNC_SEC)
    ) {
      lastNgnSyncAttemptMs = nowMs;
      try {
        await syncTreasuryNgn();
        consecutiveNgnSyncFailures = 0;
        log.debug("Treasury NGN balance synced from FLW");
      } catch (err) {
        consecutiveNgnSyncFailures += 1;
        log.error({ err, consecutiveNgnSyncFailures }, "Treasury NGN sync error");
        if (
          ngnSyncFailureAlertDue({
            consecutiveFailures: consecutiveNgnSyncFailures,
            lastAlertMs: lastNgnSyncFailureAlertMs,
            nowMs,
            cooldownMs: NGN_SYNC_FAILURE_ALERT_COOLDOWN_MS,
          })
        ) {
          lastNgnSyncFailureAlertMs = nowMs;
          try {
            await notifyAdmin(
              [
                "NGN balance sync is failing",
                "",
                `The Flutterwave NGN balance check has failed ${consecutiveNgnSyncFailures} times in a row.`,
                "Sell quotes keep using the saved balance until a sync succeeds, so it may be stale.",
              ].join("\n"),
            );
          } catch (alertErr) {
            log.error({ err: alertErr }, "NGN balance sync alert failed");
          }
        }
      }
    }

    // Low-water alert on the sellable NGN pool (balance minus reservations).
    // Fires a Telegram admin alert at most once per cooldown window; fails
    // quietly so an alert problem never disturbs syncing.
    try {
      await checkNgnPoolAlert(notifyAdmin);
    } catch (err) {
      log.error({ err }, "NGN pool alert check error");
    }

    // Stuck-reservation alert: orders holding INJ/NGN well past their
    // quote/payment/deposit window mean a sweeper or unreserve path failed.
    // Same quiet-failure contract as the pool alert.
    try {
      await checkReservedStuckAlert(notifyAdmin);
    } catch (err) {
      log.error({ err }, "Reserved-stuck alert check error");
    }

    // Payouts that gave up or are still sitting at Flutterwave. The immediate
    // dead-letter alert is separate; this is the 30-minute reminder.
    try {
      await checkStuckPayoutAlert((message, options) => notifyAdmin(message, options));
    } catch (err) {
      log.error({ err }, "Stuck payout alert check error");
    }

    await new Promise((resolve) => setTimeout(resolve, LOOP_MS));
  }
}
