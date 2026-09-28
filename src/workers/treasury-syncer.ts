import { syncTreasuryInj, syncTreasuryNgn } from "../services/treasury.js";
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

    await new Promise((resolve) => setTimeout(resolve, SYNC_INTERVAL));
  }
}
