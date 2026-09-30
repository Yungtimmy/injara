import { prisma } from "../../db/prisma.js";
import { postTx } from "../../services/ledger.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ processor: "buy-capture" });

/**
 * Idempotently confirm a BUY payment: transition the order to
 * PAYMENT_CONFIRMED, book the NGN capture in the ledger (gross INJ value into
 * user clearing, platform fee into FEES_NGN revenue) and enqueue the INJ send.
 *
 * The status CAS (order must still be in a pre-confirmation state) plus the
 * ledger's unique idempotency key make double invocation a no-op, so the FLW
 * webhook processor, the payment-window sweeper and the charge-verify sweeper
 * can all call this concurrently — exactly one wins, fees are booked once.
 * Returns true when this call performed the confirmation.
 */
export async function confirmBuyCharge(
  order: { id: string; publicId: string; ngnAmountKobo: bigint | string; feeKobo: bigint | string },
  flwTransactionId: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.order.updateMany({
      where: {
        id: order.id,
        status: { in: ["QUOTED", "AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
      },
      data: {
        status: "PAYMENT_CONFIRMED",
        flwTransactionId,
        paymentConfirmedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      log.info(
        { orderId: order.id, publicId: order.publicId },
        "Order already confirmed elsewhere; capture skipped",
      );
      return false;
    }

    // ngnAmountKobo is the full charge (gross + fee); split it so the gross
    // INJ value lands in clearing and the platform fee is booked as revenue.
    const feeKobo = BigInt(order.feeKobo);
    const grossKobo = BigInt(order.ngnAmountKobo) - feeKobo;
    const bookTxId = `buy_ngn_captured:${order.id}`;
    await postTx(tx, bookTxId, order.id, [
      {
        account: "TREASURY_NGN_FLW",
        asset: "NGN",
        amountBase: grossKobo.toString(),
        direction: "debit",
      },
      {
        account: "USER_CLEARING_NGN",
        asset: "NGN",
        amountBase: grossKobo.toString(),
        direction: "credit",
      },
      {
        account: "TREASURY_NGN_FLW",
        asset: "NGN",
        amountBase: feeKobo.toString(),
        direction: "debit",
      },
      {
        account: "FEES_NGN",
        asset: "NGN",
        amountBase: feeKobo.toString(),
        direction: "credit",
      },
    ], "ngn_capture");

    await tx.outboxJob.create({
      data: {
        kind: "send-inj",
        payload: {
          orderId: order.id,
          idempotencyKey: `send:${order.id}`,
        },
      },
    });

    return true;
  });
}
