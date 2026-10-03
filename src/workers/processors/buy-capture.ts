import { prisma } from "../../db/prisma.js";
import { postTx } from "../../services/ledger.js";
import { childLogger } from "../../utils/logger.js";
import { decideCardGuard, readPaymentType } from "../../domain/chargeback.js";
import { notifyAdminReachable } from "../../services/notifications.js";

const log = childLogger({ processor: "buy-capture" });

export interface BuyCaptureInput {
  flwTransactionId: string;
  paymentType?: string | null;
  flwRef?: string | null;
  paymentMeta?: unknown;
  /** charge.completed `data`, used when verify omits payment_type. */
  webhookData?: unknown;
}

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
  order: {
    id: string;
    publicId: string;
    ngnAmountKobo: bigint | string;
    feeKobo: bigint | string;
    cardAllowed?: boolean | null;
    paymentReference?: string | null;
  },
  capture: BuyCaptureInput,
): Promise<"confirmed" | "held" | "skipped"> {
  // payment_type comes from data we already have: the verify response the
  // webhook (or the charge sweeper) just fetched, then the stored
  // charge.completed row. Neither step calls Flutterwave again. If both
  // omit the field we hold the buy. A second verify would spend a Fixie
  // request and would not fill a field the first response left out.
  let paymentType = readPaymentType(
    { payment_type: capture.paymentType },
    capture.paymentMeta,
    capture.webhookData,
  );
  if (!paymentType && order.paymentReference) {
    const hook = await prisma.webhookEvent.findFirst({
      where: { txRef: order.paymentReference, event: "charge.completed" },
      orderBy: { createdAt: "desc" },
    });
    paymentType = readPaymentType(hook?.payload && (hook.payload as { data?: unknown }).data);
  }

  const guard = decideCardGuard({
    cardAllowed: order.cardAllowed === true,
    paymentType,
  });

  const result = await prisma.$transaction(async (tx) => {
    const paymentFields = {
      flwTransactionId: capture.flwTransactionId,
      flwRef: capture.flwRef ?? undefined,
      paymentType: paymentType ?? undefined,
      paymentMeta: (capture.paymentMeta ?? undefined) as never,
    };

    if (guard.action === "hold") {
      const claimed = await tx.order.updateMany({
        where: {
          id: order.id,
          status: { in: ["QUOTED", "AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
        },
        data: {
          status: "MANUAL_REVIEW",
          failureReason: guard.reason,
          ...paymentFields,
        },
      });
      if (claimed.count === 0) {
        log.info(
          { orderId: order.id, publicId: order.publicId },
          "Order already confirmed elsewhere; card guard skipped",
        );
        return "skipped" as const;
      }
      await bookNgnCapture(tx, order);
      return "held" as const;
    }

    const claimed = await tx.order.updateMany({
      where: {
        id: order.id,
        status: { in: ["QUOTED", "AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
      },
      data: {
        status: "PAYMENT_CONFIRMED",
        paymentConfirmedAt: new Date(),
        ...paymentFields,
      },
    });
    if (claimed.count === 0) {
      log.info(
        { orderId: order.id, publicId: order.publicId },
        "Order already confirmed elsewhere; capture skipped",
      );
      return "skipped" as const;
    }

    await bookNgnCapture(tx, order);

    await tx.outboxJob.create({
      data: {
        kind: "send-inj",
        payload: {
          orderId: order.id,
          idempotencyKey: `send:${order.id}`,
        },
      },
    });

    return "confirmed" as const;
  });

  if (result === "held") {
    const reason = guard.action === "hold" ? guard.reason : "held";
    log.warn(
      { orderId: order.id, publicId: order.publicId, reason },
      "Card guard held the buy; NGN booked, INJ not sent",
    );
    await notifyAdminReachable(
      [
        `Card guard: ${order.publicId}`,
        `Reason: ${reason}`,
        "NGN was captured. INJ was not sent.",
        "Refund the charge, or unlock card and retry the send after you mean to.",
      ].join("\n"),
    ).catch(() => {});
  }

  return result;
}

async function bookNgnCapture(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  order: { id: string; ngnAmountKobo: bigint | string; feeKobo: bigint | string },
): Promise<void> {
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
}
