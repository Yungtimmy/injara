import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { isSuccessfulBuyCharge } from "../domain/money.js";
import { confirmBuyCharge } from "./processors/buy-capture.js";

const log = childLogger({ worker: "charge-verify-sweeper" });

/**
 * Safety net for BUY payments whose charge.completed webhook never arrived
 * (or arrived before the payment link was accepted, when there was no tx_ref
 * to correlate yet). Polls every open AWAITING_PAYMENT order and asks
 * Flutterwave directly: if the charge is successful and exact, run the same
 * idempotent confirmation the webhook processor uses, so the user gets their
 * INJ and the platform fee is booked even without a webhook.
 *
 * Skipped silently when FLW live keys are absent (sandbox dev).
 */
export async function runChargeVerifySweeper(): Promise<void> {
  const POLL_INTERVAL = 60_000;

  log.info("Charge verify sweeper started");

  while (true) {
    try {
      const { getEnv } = await import("../config/env.js");
      const env = getEnv();
      const flwConfigured = env.FLW_ENV === "live" && !!env.FLW_SECRET_KEY;

      if (flwConfigured) {
        const orders = await prisma.order.findMany({
          where: { orderType: "BUY", status: "AWAITING_PAYMENT" },
          orderBy: { createdAt: "asc" },
          take: 50,
        });

        const { verifyByReference } = await import("../services/flutterwave.js");

        for (const order of orders) {
          if (!order.paymentReference) continue;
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
              "Charge verify failed for order; will retry next pass",
            );
          }
        }
      }
    } catch (err) {
      log.error({ err }, "Charge verify sweeper error");
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}
