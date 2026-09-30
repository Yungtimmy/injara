import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "ngn-pool-alert" });

/**
 * Low-water alert for the sellable NGN pool (FLW balance minus open
 * reservations). SELL payouts drain the pool; when it runs dry, sells start
 * failing with "Insufficient NGN in treasury" — often at night when nobody
 * is watching the admin panel. This fires a Telegram admin alert instead.
 *
 * State is a single row in a small dedicated table, so the cooldown survives
 * worker restarts and works across multiple worker instances without
 * double-alerting (the update is guarded by lastAlertedAt CAS).
 *
 * Exported for tests; called from the treasury-syncer loop.
 */
export async function checkNgnPoolAlert(
  notify: (message: string) => Promise<void>,
  now: Date = new Date(),
): Promise<boolean> {
  const { getEnv } = await import("../config/env.js");
  const env = getEnv();

  const thresholdKobo = env.NGN_POOL_ALERT_KOBO;
  if (thresholdKobo < 0) return false; // alerts disabled

  const treasury = await prisma.treasuryState.findUnique({ where: { id: 1 } });
  if (!treasury) return false;

  const availableKobo = treasury.flwAvailableNgnKobo - treasury.reservedNgnKobo;
  if (availableKobo >= BigInt(thresholdKobo)) {
    return false;
  }

  const cooldownMs = env.NGN_POOL_ALERT_COOLDOWN_SEC * 1000;
  const state = await prisma.nGNPoolAlertState.findUnique({ where: { id: 1 } });

  if (state?.lastAlertedAt && now.getTime() - state.lastAlertedAt.getTime() < cooldownMs) {
    log.debug(
      { availableKobo: availableKobo.toString(), lastAlertedAt: state.lastAlertedAt },
      "NGN pool below threshold but alert is cooling down",
    );
    return false;
  }

  const updated = await prisma.nGNPoolAlertState.updateMany({
    where: {
      id: 1,
      OR: [{ lastAlertedAt: null }, { lastAlertedAt: { lt: new Date(now.getTime() - cooldownMs) } }],
    },
    data: { lastAlertedAt: now },
  });
  if (updated.count === 0) {
    // Another instance won the race and alerted already.
    return false;
  }

  const ngn = Number(availableKobo) / 100;
  await notify(
    [
      "🪙 NGN pool low",
      "",
      `Available: NGN ${ngn.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      `(FLW balance minus open sell reservations)`,
      `Threshold: NGN ${(thresholdKobo / 100).toLocaleString("en-NG")}`,
      "",
      "SELL payouts will start failing once it hits zero.",
      "Top up the Flutterwave NGN wallet to restore sell capacity.",
      "Buys are unaffected (they only consume INJ inventory).",
    ].join("\n"),
  );
  log.warn(
    { availableKobo: availableKobo.toString(), thresholdKobo },
    "NGN pool alert fired",
  );
  return true;
}
