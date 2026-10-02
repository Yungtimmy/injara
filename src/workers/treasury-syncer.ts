import { syncTreasuryInj, syncTreasuryNgn } from "../services/treasury.js";
import { checkNgnPoolAlert } from "../services/ngn-pool-alert.js";
import { checkReservedStuckAlert } from "../services/reserved-stuck-alert.js";
import { notifyAdmin } from "../services/notifications.js";
import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ worker: "treasury-syncer" });

export async function runTreasurySyncer(): Promise<void> {
  const SYNC_INTERVAL = 60_000;

  log.info("Treasury syncer started");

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
    const env = getEnv();
    if (env.FLW_NGN_BALANCE_KOBO === undefined) {
      if (env.FLW_ENV === "live" && env.FLW_SECRET_KEY) {
        try {
          await syncTreasuryNgn();
          log.debug("Treasury NGN balance synced from FLW");
        } catch (err) {
          log.error({ err }, "Treasury NGN sync error");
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

    await new Promise((resolve) => setTimeout(resolve, SYNC_INTERVAL));
  }
}
