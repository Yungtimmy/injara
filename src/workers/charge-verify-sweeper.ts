import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { isSuccessfulBuyCharge } from "../domain/money.js";
import { chargeVerifyDecision } from "../services/flw-poll.js";
import { confirmBuyCharge } from "./processors/buy-capture.js";

const log = childLogger({ worker: "charge-verify-sweeper" });

/**
 * Safety net for BUY payments whose charge.completed webhook never arrived.
 * The webhook processor (process-flw-charge) is the confirmation path and
 * already re-verifies with Flutterwave. This loop only asks about an order
 * that is still AWAITING_PAYMENT, after a short wait, then on a backoff,
 * and it stops once the payment window has ended. The payment-window
 * sweeper owns the single verify at expiry.
 *
 * Skipped silently when FLW live keys are absent (sandbox dev), or when
 * CHARGE_VERIFY_INTERVAL_SEC is 0.
 */
const lastCheckedAtMs = new Map<string, number>();

export async function runChargeVerifySweeper(): Promise<void> {
  // How often we look at the database. Flutterwave is called only for
  // orders chargeVerifyDecision marks as due.
  const TICK_MS = 60_000;
  const envAtStart = (await import("../config/env.js")).getEnv();
  log.info(
    {
      firstAfterSec: envAtStart.CHARGE_VERIFY_FIRST_SEC,
      intervalSec: envAtStart.CHARGE_VERIFY_INTERVAL_SEC,
    },
    "Charge verify sweeper started",
  );

  while (true) {
    try {
      const { getEnv } = await import("../config/env.js");
      const env = getEnv();
      const flwConfigured = env.FLW_ENV === "live" && !!env.FLW_SECRET_KEY;

      if (flwConfigured && env.CHARGE_VERIFY_INTERVAL_SEC > 0) {
        // Prune against every awaiting order, not the 50-row page. A page
        // miss used to drop the backoff and could also leave finished ids
        // behind only until they rotated out.
        const active = await prisma.order.findMany({
          where: { orderType: "BUY", status: "AWAITING_PAYMENT" },
          select: { id: true },
        });
        const activeIds = new Set(active.map((order) => order.id));
        for (const id of lastCheckedAtMs.keys()) {
          if (!activeIds.has(id)) lastCheckedAtMs.delete(id);
        }

        const orders = await prisma.order.findMany({
          where: { orderType: "BUY", status: "AWAITING_PAYMENT" },
          orderBy: { createdAt: "asc" },
          take: 50,
        });

        const nowMs = Date.now();

        const { verifyByReference } = await import("../services/flutterwave.js");

        for (const order of orders) {
          if (!order.paymentReference) continue;
          const awaitingSince = order.awaitingPaymentAt ?? order.createdAt;
          const decision = chargeVerifyDecision({
            nowMs,
            awaitingSinceMs: awaitingSince.getTime(),
            windowEndsAtMs: order.paymentWindowEndsAt?.getTime() ?? null,
            lastCheckedAtMs: lastCheckedAtMs.get(order.id) ?? null,
            firstAfterSec: env.CHARGE_VERIFY_FIRST_SEC,
            intervalSec: env.CHARGE_VERIFY_INTERVAL_SEC,
          });
          if (decision !== "verify") continue;

          // Record the attempt first so a Flutterwave error backs off
          // instead of retrying on every tick.
          lastCheckedAtMs.set(order.id, nowMs);

          try {
            const verify = await verifyByReference(order.paymentReference);

            if (isSuccessfulBuyCharge(verify, order)) {
              log.info(
                { orderId: order.id, publicId: order.publicId },
                "Sweeper recovered successful charge (webhook likely missed)",
              );
              await confirmBuyCharge(order, String(verify.data.id));
            } else if (verify.data?.status === "successful") {
              // Money moved but the amount doesn't match the order — do not
              // fulfill; surface it for a human.
              log.warn(
                { orderId: order.id, publicId: order.publicId, flwAmount: verify.data.amount },
                "Charge successful but amount/currency mismatch - MANUAL_REVIEW",
              );
              await prisma.order.update({
                where: { id: order.id, status: "AWAITING_PAYMENT" },
                data: {
                  status: "MANUAL_REVIEW",
                  failureReason: "Successful charge but amount/currency mismatch",
                },
              });
            }
            // No charge yet (404/pending/failed) → keep waiting; the
            // payment-window sweeper owns expiry.
          } catch (err) {
            log.warn(
              { err, orderId: order.id, publicId: order.publicId },
              "Charge verify failed for order; will retry after the backoff",
            );
          }
        }
      }
    } catch (err) {
      log.error({ err }, "Charge verify sweeper error");
    }

    await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  }
}
