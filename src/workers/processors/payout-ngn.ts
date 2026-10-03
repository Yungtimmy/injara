import { prisma } from "../../db/prisma.js";
import { initiateTransfer, getTransferByReference } from "../../services/flutterwave.js";
import { refreshTreasuryNgnBestEffort } from "../../services/treasury.js";
import { decryptAccountNumber } from "../../services/banking.js";
import { koboToNgnString, savedNgnBalanceAfterPayout, sellPayoutFromOrder } from "../../domain/money.js";
import { FLW_PAYOUT_FEE_KOBO } from "../../config/constants.js";
import { postTx } from "../../services/ledger.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ processor: "payout-ngn" });

export async function processPayoutNgn(job: any): Promise<void> {
  const { orderId } = job.payload;

  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { user: true },
  });

  // PAYOUT_PROCESSING means a previous attempt got as far as setting the
  // status but the transfer initiation itself failed (e.g. FLW transfers
  // temporarily disabled). The payout row already exists in that case, so
  // retrying is safe and required — otherwise the stuck order can never
  // resume because the job gets marked processed without doing anything.
  const payoutReadyStatuses = [
    "DEPOSIT_CONFIRMED",
    "PAYOUT_PENDING",
    "PAYOUT_PROCESSING",
  ];
  if (!payoutReadyStatuses.includes(order.status)) {
    log.info({ orderId, status: order.status }, "Order not ready for payout");
    return;
  }

  let payout = await prisma.payout.findUnique({ where: { orderId } });
  if (!payout) {
    const reference = `injara_po_${order.publicId.toLowerCase().replace(/-/g, "_")}`;

    const bankAccount = await prisma.bankAccount.findUniqueOrThrow({
      where: { id: order.bankAccountId! },
    });

    payout = await prisma.payout.create({
      data: {
        orderId,
        flutterwaveReference: reference,
        status: "PENDING",
        // The user receives gross - platform fee - FLW transfer fee.
        amountKobo: sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO),
        accountBank: bankAccount.bankCode,
        accountNumberCipher: bankAccount.accountNumberCipher,
        accountNumberIv: bankAccount.accountNumberIv,
        accountNumberTag: bankAccount.accountNumberTag,
        accountNameCipher: bankAccount.accountNameCipher,
        resolvedName: bankAccount.resolvedName,
        keyVersion: 1,
      },
    });

    await prisma.order.update({
      where: { id: orderId },
      data: { status: "PAYOUT_PENDING", payoutPendingAt: new Date() },
    });
  }

  if (payout.status === "SUCCESSFUL") {
    return;
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: "PAYOUT_PROCESSING" },
  });

  try {
    const existingTransfer = await getTransferByReference(payout.flutterwaveReference);
    if (existingTransfer) {
      // FLW returns lowercase statuses ("successful"/"failed") over REST while
      // the transfer.created webhook uses uppercase — compare case-insensitively
      // or a completed transfer is never recognized and the payout stays
      // PENDING forever (even though the user's money already left FLW).
      const tStatus = existingTransfer.status?.toLowerCase();
      if (tStatus === "successful") {
        await completePayout(order, payout.id);
        return;
      }
      if (tStatus === "failed") {
        await prisma.payout.update({
          where: { id: payout.id },
          data: { status: "FAILED" },
        });
        await prisma.order.update({
          where: { id: orderId },
          data: { status: "PAYOUT_FAILED" },
        });
        return;
      }
    }
  } catch {
    // Transfer not found, proceed to create
  }

  const accountNumber = await decryptAccountNumber(order.bankAccountId!);
  const amountStr = koboToNgnString(payout.amountKobo);

  // The background balance poll is infrequent. Refresh once here so the
  // cached pool matches the wallet we are about to debit. Never throws.
  await refreshTreasuryNgnBestEffort();

  const transfer = await initiateTransfer({
    bankCode: payout.accountBank,
    accountNumber,
    amount: amountStr,
    narration: `Injara ${order.publicId}`,
    reference: payout.flutterwaveReference,
  });

  await prisma.payout.update({
    where: { id: payout.id },
    data: { flutterwaveId: String(transfer.id) },
  });

  // Case-insensitive: FLW REST returns lowercase here too.
  if (transfer.status?.toLowerCase() === "successful") {
    await completePayout(order, payout.id);
  } else if (transfer.status?.toLowerCase() === "failed") {
    await prisma.payout.update({
      where: { id: payout.id },
      data: { status: "FAILED" },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "PAYOUT_FAILED" },
    });
  }
}

// Webhook-driven completion path: called by the outbox processor when FLW
// sends a transfer.completed webhook. Only terminal statuses reach this —
// intermediate ones (NEW/PROCESSING) are ignored upstream; the payout retry
// path re-checks FLW by reference so missed webhooks are still recovered.
export async function completePayoutFromWebhook(
  transferReference: string,
  status: string,
  flwTransferId: string | null,
): Promise<void> {
  const payout = await prisma.payout.findUnique({
    where: { flutterwaveReference: transferReference },
  });
  if (!payout) {
    log.info(
      { transferReference, status },
      "Transfer webhook for unknown payout reference; ignoring",
    );
    return;
  }

  if (payout.status === "SUCCESSFUL") {
    log.info({ payoutId: payout.id }, "Payout already successful; ignoring webhook");
    return;
  }

  if (flwTransferId && payout.flutterwaveId !== flwTransferId) {
    await prisma.payout.update({
      where: { id: payout.id },
      data: { flutterwaveId: flwTransferId },
    });
  }

  const order = await prisma.order.findUniqueOrThrow({
    where: { id: payout.orderId },
  });

  // Webhooks send "SUCCESSFUL"; the REST lookup sends "successful".
  // Anything else that reached this function is a terminal failure.
  const normalized = status.toLowerCase();
  if (normalized === "successful") {
    await completePayout(order, payout.id);
    return;
  }

  // failed / reversed
  await prisma.$transaction(async (tx) => {
    await tx.payout.update({
      where: { id: payout.id },
      data: { status: "FAILED", completeMessage: `FLW webhook: ${status}` },
    });
    await tx.order.update({
      where: { id: order.id },
      data: { status: "PAYOUT_FAILED" },
    });
  });
  log.warn(
    { payoutId: payout.id, orderId: order.id, status },
    "Payout failed per FLW transfer webhook",
  );
}

async function completePayout(order: any, payoutId: string): Promise<void> {
  // Prisma's default 5s interactive-transaction timeout is too tight here:
  // three ledger posting groups (each with balance assertions) plus the
  // treasury row lock routinely exceed it on a pooled Postgres (Supabase),
  // aborting with P2028 and rolling the whole completion back — which is how
  // payouts end up stuck in PENDING even after FLW has sent the money.
  let completed = false;
  await prisma.$transaction(async (tx) => {
    // One winner. A webhook and the worker can both observe a non-successful
    // payout and call this; the second must not debit the saved balance again.
    const claimed = await tx.payout.updateMany({
      where: { id: payoutId, status: { not: "SUCCESSFUL" } },
      data: { status: "SUCCESSFUL" },
    });
    if (claimed.count === 0) {
      log.info({ orderId: order.id, payoutId }, "Payout already completed; skipping");
      return;
    }
    completed = true;

    const payoutRow = await tx.payout.findUnique({ where: { id: payoutId } });
    // amountKobo is what Flutterwave was asked to send. The transfer fee
    // stays in the wallet debit even though the user does not receive it.
    const trackedPayoutKobo = payoutRow
      ? BigInt(payoutRow.amountKobo)
      : sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);

    await tx.order.update({
      where: { id: order.id },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
      },
    });

    const bookTxId = `sell_payout:${order.id}`;
    // What the user actually receives: gross - platform fee - FLW fee.
    const payoutKobo = sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);
    // The quote-time reservation was payout + FLW fee (= gross - platform fee),
    // so releasing the full reservation undoes it exactly.
    const reservedReleaseKobo = payoutKobo + FLW_PAYOUT_FEE_KOBO;
    await postTx(tx, bookTxId, order.id, [
      {
        account: "USER_CLEARING_INJ",
        asset: "INJ",
        amountBase: order.injAmountBase,
        direction: "debit",
      },
      {
        account: "TREASURY_INJ",
        asset: "INJ",
        amountBase: order.injAmountBase,
        direction: "credit",
      },
    ], "sell_inj_consumed");

    // NGN leaves inventory: payout to the user (= gross - fee, exactly what
    // was reserved at quote time, including FLW's own transfer fee).
    await postTx(tx, bookTxId, order.id, [
      {
        account: "EXTERNAL_USER_NGN",
        asset: "NGN",
        amountBase: payoutKobo.toString(),
        direction: "debit",
      },
      {
        account: "TREASURY_NGN_FLW",
        asset: "NGN",
        amountBase: payoutKobo.toString(),
        direction: "credit",
      },
    ], "payout");

    // Platform fee recognized as revenue (it never left inventory).
    await postTx(tx, bookTxId, order.id, [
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
    ], "payout_fee");

    // Release the NGN reservation made at quote time (payout + FLW fee = gross - fee).
    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (treasury) {
      const reserved = BigInt(treasury.reservedNgnKobo);
      const newReserved =
        reserved > reservedReleaseKobo ? reserved - reservedReleaseKobo : 0n;
      if (reserved < reservedReleaseKobo) {
        log.warn(
          {
            orderId: order.id,
            reserved: reserved.toString(),
            release: reservedReleaseKobo.toString(),
          },
          "reservedNgnKobo below expected value at payout; clamping to zero",
        );
      }
      const balance = BigInt(treasury.flwAvailableNgnKobo);
      const walletDebitKobo = trackedPayoutKobo + FLW_PAYOUT_FEE_KOBO;
      const newBalance = savedNgnBalanceAfterPayout(
        balance,
        trackedPayoutKobo,
        FLW_PAYOUT_FEE_KOBO,
      );
      if (balance < walletDebitKobo) {
        log.warn(
          {
            orderId: order.id,
            balance: balance.toString(),
            debit: walletDebitKobo.toString(),
          },
          "flwAvailableNgnKobo below payout debit; clamping to zero",
        );
      }
      await tx.treasuryState.update({
        where: { id: 1 },
        data: { reservedNgnKobo: newReserved, flwAvailableNgnKobo: newBalance },
      });
    }

    await tx.outboxJob.create({
      data: {
        kind: "notify-sell-complete",
        payload: { orderId: order.id },
      },
    });
  }, { timeout: 30_000, maxWait: 10_000 });

  if (!completed) return;

  log.info(
    { orderId: order.id, publicId: order.publicId },
    "Payout completed",
  );
}
