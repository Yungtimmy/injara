import { alertReservationDrift } from "../services/reservation-reconcile-run.js";
import { sweepStaleReservations } from "../services/stale-reservation-run.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ worker: "stale-reservation-sweeper" });

/**
 * Returns naira (and INJ) still reserved for quotes that have no deposit and
 * no payout after STALE_RESERVATION_RELEASE_MIN. The quote sweeper only sees
 * orders that are still QUOTED, so an expired or cancelled quote whose
 * subtraction was skipped or overwritten stays reserved until this pass.
 */
export async function runStaleReservationSweeper(): Promise<void> {
  const POLL_INTERVAL = 60_000;

  log.info("Stale reservation sweeper started");

  while (true) {
    try {
      await sweepStaleReservations();
    } catch (err) {
      log.error({ err }, "Stale reservation sweeper error");
    }

    try {
      await alertReservationDrift();
    } catch (err) {
      log.error({ err }, "Reservation drift alert failed");
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}
