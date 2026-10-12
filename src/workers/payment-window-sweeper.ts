import { prisma } from "../db/prisma.js";
import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";
import { postTx } from "../services/ledger.js";
import { isSuccessfulBuyCharge } from "../domain/money.js";

const log = childLogger({ worker: "payment-window-sweeper" });

/**
 * Verify-failure budget per order (module-level, reset when the loop re-reads
 * orders). A payment-window expiry MUST eventually take effect even when the
 * Flutterwave verify call keeps throwing — otherwise an FLW outage strands the
 * order (and its INJ reservation) in AWAITING_PAYMENT forever and the treasury
 * leaks reserved inventory. After this many failed verifies past the window,
 * the order is expired with a conservative "no payment seen" assumption.
 *
 * The order-machine allows EXPIRED -> MANUAL_REVIEW, so a charge FLW quietly
 * completed during the outage can still be remediated by an operator (or the
 * late-payment path in the webhook processor) without touching the ledger by
 * hand. A successful/expiring charge is rarer than a guaranteed deadlock.
 */
const VERIFY_FAILURE_BUDGET = 3;
const verifyFailures = new Map<string, number>();

export async function runPaymentWindowSweeper(): Promise<void> {
  const POLL_INTERVAL = 15_000;

  log.info("Payment window sweeper started");

  while (true) {
    try {
      const env = getEnv();
      // Ids only: the failure map must forget orders that left this status,
      // including ones that are not in the due batch below.
      const active = await prisma.order.findMany({
        where: {
          orderType: "BUY",
          status: { in: ["AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
          paymentWindowEndsAt: { not: null },
        },
        select: { id: true },
      });
      const activeIds = new Set(active.map((order) => order.id));
      for (const id of verifyFailures.keys()) {
        if (!activeIds.has(id)) verifyFailures.delete(id);
      }

      // Only windows that have already ended, and only a batch. Loading every
      // open buy (with its user row) on each tick grows with the open book.
      // The oldest windows go first; the rest are picked up on the next tick.
      const orders = await prisma.order.findMany({
        where: {
          orderType: "BUY",
          status: { in: ["AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
          paymentWindowEndsAt: { lte: new Date() },
        },
        // notifyOrderExpired reads order.user.telegramId. Without this include
        // Prisma omits the relation and the expiry message throws.
        include: { user: true },
        orderBy: { paymentWindowEndsAt: "asc" },
        take: 40,
      });

      for (const order of orders) {
        await processOrder(order, env);
      }
    } catch (err) {
      log.error({ err }, "Payment window sweeper error");
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

export async function processOrder(order: any, env: any): Promise<void> {
  const now = new Date();
  const windowEnd = order.paymentWindowEndsAt;

  if (!windowEnd) return;

  if (now < windowEnd) {
    return;
  }

  const { verifyByReference } = await import("../services/flutterwave.js");

  let verifyResult: Awaited<ReturnType<typeof verifyByReference>>;
  try {
    verifyResult = await verifyByReference(order.paymentReference);
  } catch (err) {
    // FLW unreachable/5xx: do NOT expire on the first failure — the charge may
    // have succeeded and a false expiry is worse than a short delay. But after
    // the budget is exhausted, expire anyway so the INJ reservation is
    // released and the order stops blocking the one-open-order rule.
    const failures = (verifyFailures.get(order.id) ?? 0) + 1;
    verifyFailures.set(order.id, failures);

    if (failures < VERIFY_FAILURE_BUDGET) {
      log.warn(
        { err, orderId: order.id, failures },
        "FLW verify failed for expired payment window; will retry",
      );
      return;
    }

    // Last real verify attempt already spent: expire based on what we know
    // locally (paymentWindowEndsAt long past, no confirmed charge).
    log.warn(
      { err, orderId: order.id },
      "FLW verify kept failing past the payment window; expiring with local evidence",
    );
    verifyFailures.delete(order.id);
    await expireOrder(order);
    return;
  }

  verifyFailures.delete(order.id);

  if (isSuccessfulBuyCharge(verifyResult, order)) {
    log.info({ orderId: order.id }, "Sweeper found successful charge");

    await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: order.id },
        data: {
          status: "PAYMENT_CONFIRMED",
          flwTransactionId: String(verifyResult.data.id),
          paymentConfirmedAt: new Date(),
        },
      });

      // Same NGN capture postings the webhook processor makes, so the books
      // record the inflow + fee revenue even when the webhook was missed.
      // ngnAmountKobo is the full charge; the gross INJ value goes to clearing.
      const grossKobo = BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo);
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
          amountBase: order.feeKobo.toString(),
          direction: "debit",
        },
        {
          account: "FEES_NGN",
          asset: "NGN",
          amountBase: order.feeKobo.toString(),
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
    });
  } else if (verifyResult.data?.status === "pending" || verifyResult.data?.status === "processing") {
    const extensions = order.paymentWindowExtensions ?? 0;
    if (extensions < (env.MAX_PAYMENT_WINDOW_EXTENSIONS ?? 2)) {
      const newEnd = new Date(windowEnd.getTime() + (env.PENDING_GRACE_SEC ?? 1800) * 1000);
      await prisma.order.update({
        where: { id: order.id },
        data: {
          paymentWindowEndsAt: newEnd,
          paymentWindowExtensions: extensions + 1,
        },
      });
      log.info(
        { orderId: order.id, extensions: extensions + 1 },
        "Extended payment window for pending status",
      );
    } else {
      log.warn(
        { orderId: order.id },
        "Payment window extensions exhausted, expiring order",
      );
      await expireOrder(order);
    }
  } else {
    log.info(
      { orderId: order.id, status: verifyResult.data?.status },
      "Order payment window expired without successful charge",
    );
    await expireOrder(order);
  }
}

async function expireOrder(order: any): Promise<void> {
  const { disablePaymentLink } = await import("../services/flutterwave.js");

  const expired = await prisma.$transaction(async (tx) => {
    // CAS on status: only expire if the order is still awaiting payment.
    // Prevents racing a webhook that just confirmed the payment.
    const claimed = await tx.order.updateMany({
      where: {
        id: order.id,
        status: { in: ["AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
      },
      data: { status: "EXPIRED" },
    });
    if (claimed.count === 0) return false;

    const bookTxId = `buy_unreserve:${order.id}`;
    await postTx(tx, bookTxId, order.id, [
      {
        account: "TREASURY_INJ",
        asset: "INJ",
        amountBase: order.injAmountBase,
        direction: "debit",
      },
      {
        account: "TREASURY_INJ_RESERVED",
        asset: "INJ",
        amountBase: order.injAmountBase,
        direction: "credit",
      },
    ], "unreserve");

    // Serialize with acceptBuyQuote's row lock, then decrement atomically.
    // Clamp at zero so a stale reservation can never drive the counter negative.
    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (treasury) {
      const currentReserved = BigInt(treasury.reservedInjBase);
      const amount = BigInt(order.injAmountBase);
      if (currentReserved < amount) {
        log.warn(
          { orderId: order.id, reserved: currentReserved.toString(), amount: amount.toString() },
          "reservedInjBase below expected value during unreserve; clamping to zero",
        );
      }
      const newReserved = currentReserved > amount ? currentReserved - amount : 0n;
      await tx.treasuryState.update({
        where: { id: 1 },
        data: { reservedInjBase: newReserved.toString() },
      });
    }

    return true;
  });

  if (!expired) {
    log.info(
      { orderId: order.id, status: order.status },
      "Order no longer awaiting payment; skipping expiry",
    );
    return;
  }

  if (order.paymentLink) {
    await disablePaymentLink(order.paymentLink);
  }

  // The expiry transaction has already committed. A missing user or a
  // Telegram failure must not throw back into the sweeper loop (that used
  // to abort the rest of the batch) and must not roll anything back.
  try {
    await sendExpiryNotification(order);
  } catch (err) {
    log.error({ err, orderId: order.id }, "Failed to send order-expiry notification");
  }

  log.info({ orderId: order.id, publicId: order.publicId }, "Order expired");
}

async function sendExpiryNotification(order: {
  id: string;
  publicId: string;
  user?: { telegramId?: string | null } | null;
}): Promise<void> {
  let notice: {
    id: string;
    publicId: string;
    user?: { telegramId?: string | null } | null;
  } = order;
  if (!order.user?.telegramId) {
    const full = await prisma.order.findUnique({
      where: { id: order.id },
      include: { user: true },
    });
    if (!full?.user?.telegramId) {
      log.warn(
        { orderId: order.id, publicId: order.publicId },
        "Order expired but user is missing; skipping expiry notification",
      );
      return;
    }
    notice = full;
  }

  const { notifyOrderExpired } = await import("../services/notifications.js");
  await notifyOrderExpired(notice);
}
