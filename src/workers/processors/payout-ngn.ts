import { prisma } from "../../db/prisma.js";
import { initiateTransfer, lookupTransfersStrict } from "../../services/flutterwave.js";
import { refreshTreasuryNgnBestEffort } from "../../services/treasury.js";
import { decryptAccountNumber } from "../../services/banking.js";
import { koboToNgnString, savedNgnBalanceAfterPayout, sellPayoutFromOrder } from "../../domain/money.js";
import { FLW_PAYOUT_FEE_KOBO } from "../../config/constants.js";
import { postTx } from "../../services/ledger.js";
import { notifyAdmin } from "../../services/notifications.js";
import { referencesEverSent } from "../../services/payout-retry-rules.js";
import { interpretTransferLookups, transferTerminalStatus } from "../../services/payout-lookup.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ processor: "payout-ngn" });

function referralsEnabled(): boolean {
  return process.env.REFERRALS_ENABLED === "true";
}

export async function processPayoutNgn(job: any): Promise<void> {
  const referralWithdrawalId = job.payload?.referralWithdrawalId;
  if (typeof referralWithdrawalId === "string" && referralWithdrawalId && !job.payload?.orderId) {
    const { processReferralWithdrawalPayout } = await import("./referral-payout.js");
    await processReferralWithdrawalPayout(referralWithdrawalId);
    return;
  }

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

  const refs = referencesEverSent(payout);
  const lookups: Array<{ reference: string; lookup: Awaited<ReturnType<typeof lookupTransfersStrict>> }> = [];
  for (const reference of refs) {
    lookups.push({ reference, lookup: await lookupTransfersStrict(reference) });
  }
  const decision = interpretTransferLookups(lookups, refs);

  if (decision.action === "unknown") {
    // A failed lookup is not "nothing found". Sending now could pay twice
    // once an admin retry has moved us onto a fresh reference.
    throw new Error(
      `Couldn't confirm with Flutterwave whether ${decision.reference} was already sent (${decision.reason}). Not sending.`,
    );
  }

  if (decision.action === "double") {
    const summary = decision.found
      .map((item) => `${item.reference}=${item.transfer.id}`)
      .join(", ");
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE PAYOUT ${order.publicId}: more than one Flutterwave transfer (${summary}). Automation stopped.`,
    );
    await prisma.order.update({
      where: { id: orderId },
      data: { failureReason: "POSSIBLE DOUBLE PAYOUT — automation stopped" },
    });
    return;
  }

  if (decision.action === "existing") {
    const { transfer, reference } = decision.found;
    const terminal = transferTerminalStatus(transfer.status);
    const onCurrentReference = reference === payout.flutterwaveReference;

    // An older reference that already paid is this payout. Record that
    // transfer and close the books. A failure or a still-pending transfer
    // on an older reference must not touch the current attempt.
    if (terminal === "successful") {
      if (transfer.id != null && !payout.flutterwaveId) {
        await prisma.payout.update({
          where: { id: payout.id },
          data: { flutterwaveId: String(transfer.id) },
        });
      }
      await completePayout(order, payout.id);
      return;
    }

    if (!onCurrentReference) {
      await notifyAdmin(
        `⚠️ Transfer already exists under earlier reference ${reference} (${transfer.status}) for ${order.publicId}. Current attempt ${payout.flutterwaveReference} was left unchanged. Not sending a new payout.`,
      );
      return;
    }

    if (transfer.id != null && !payout.flutterwaveId) {
      await prisma.payout.update({
        where: { id: payout.id },
        data: { flutterwaveId: String(transfer.id) },
      });
    }

    if (terminal === "failed") {
      await prisma.payout.update({
        where: { id: payout.id },
        data: { status: "FAILED", completeMessage: transfer.complete_message ?? `FLW ${transfer.status}` },
      });
      await prisma.order.update({
        where: { id: orderId },
        data: { status: "PAYOUT_FAILED" },
      });
      return;
    }

    // Pending on the current reference: the id is recorded above. Do not send again.
    return;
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
): Promise<"completed" | "failed" | "ignored"> {
  // Match the current reference and every earlier one. A late confirmation
  // for a reference we already rotated off must not be dropped.
  const matches = await prisma.payout.findMany({
    where: {
      OR: [
        { flutterwaveReference: transferReference },
        { previousReferences: { has: transferReference } },
      ],
    },
    take: 2,
  });
  if (matches.length > 1) {
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE PAYOUT: reference ${transferReference} matched ${matches.length} payouts. Automation stopped.`,
    );
    return "ignored";
  }
  const payout = matches[0];
  if (!payout) {
    if (referralsEnabled()) {
      const { completeReferralWithdrawalFromWebhook } = await import("./referral-payout.js");
      return completeReferralWithdrawalFromWebhook(transferReference, status, flwTransferId);
    }
    log.info(
      { transferReference, status },
      "Transfer webhook for unknown payout reference; ignoring",
    );
    return "ignored";
  }

  if (status.toLowerCase() === "reversed" && referralsEnabled()) {
    const { voidReferralReward } = await import("../../services/referrals.js");
    await voidReferralReward(payout.orderId, "reversed");
  }

  if (payout.status === "SUCCESSFUL") {
    if (flwTransferId && payout.flutterwaveId && flwTransferId !== payout.flutterwaveId) {
      await notifyAdmin(
        `⚠️ POSSIBLE DOUBLE PAYOUT ${payout.orderId}: already paid as FLW ${payout.flutterwaveId}, webhook brought ${flwTransferId} for ${transferReference}. Automation stopped.`,
      );
    } else {
      log.info({ payoutId: payout.id }, "Payout already successful; ignoring webhook");
    }
    return "ignored";
  }

  const onCurrentReference = transferReference === payout.flutterwaveReference;
  // Webhooks send "SUCCESSFUL"; the REST lookup sends "successful".
  const normalized = status.toLowerCase();

  // A late failure of a reference we already rotated off must not fail the
  // attempt that replaced it, and must not stamp that attempt's transfer id.
  // A success on that older reference is still this payout being paid.
  if (normalized !== "successful" && !onCurrentReference) {
    await notifyAdmin(
      `⚠️ Late ${status} for earlier reference ${transferReference} on order ${payout.orderId}. Current attempt ${payout.flutterwaveReference} was left unchanged.`,
    );
    log.warn(
      { payoutId: payout.id, transferReference, current: payout.flutterwaveReference, status },
      "Ignoring non-success for an earlier payout reference",
    );
    return "ignored";
  }

  if (flwTransferId && payout.flutterwaveId && payout.flutterwaveId !== flwTransferId) {
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE PAYOUT ${payout.orderId}: payout already has FLW ${payout.flutterwaveId}, webhook brought ${flwTransferId} for ${transferReference}. Automation stopped.`,
    );
    return "ignored";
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

  if (normalized === "successful") {
    const completed = await completePayout(order, payout.id);
    return completed ? "completed" : "ignored";
  }

  // failed / reversed, and only for the reference this attempt is using.
  // The status guard is the race with a webhook or Sync that already
  // completed this payout: the loser must not flip it back to FAILED.
  const applied = await prisma.$transaction(async (tx) => {
    const failed = await tx.payout.updateMany({
      where: { id: payout.id, status: { in: ["PENDING", "PROCESSING"] } },
      data: { status: "FAILED", completeMessage: `FLW webhook: ${status}` },
    });
    if (failed.count !== 1) return false;
    await tx.order.updateMany({
      where: { id: order.id, status: { notIn: ["COMPLETED", "REFUNDED"] } },
      data: { status: "PAYOUT_FAILED" },
    });
    return true;
  });
  if (!applied) {
    log.info(
      { payoutId: payout.id, orderId: order.id, status },
      "Payout failure skipped; status already moved",
    );
    return "ignored";
  }
  log.warn(
    { payoutId: payout.id, orderId: order.id, status },
    "Payout failed per FLW transfer webhook",
  );
  return "failed";
}

async function completePayout(order: any, payoutId: string): Promise<boolean> {
  // Prisma's default 5s interactive-transaction timeout is too tight here:
  // three ledger posting groups (each with balance assertions) plus the
  // treasury row lock routinely exceed it on a pooled Postgres (Supabase),
  // aborting with P2028 and rolling the whole completion back — which is how
  // payouts end up stuck in PENDING even after FLW has sent the money.
  let completed = false;
  const paid = await prisma.$transaction(async (tx) => {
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

    if (referralsEnabled()) {
      await tx.outboxJob.create({
        data: {
          kind: "accrue-referral",
          payload: { orderId: order.id },
        },
      });
    }
    return {
      retryCount: payoutRow?.retryCount ?? 0,
      flutterwaveId: payoutRow?.flutterwaveId ?? null,
    };
  }, { timeout: 30_000, maxWait: 10_000 });

  if (!completed) return false;

  log.info(
    { orderId: order.id, publicId: order.publicId },
    "Payout completed",
  );

  // Ordinary first-try payouts stay quiet. A retried one confirms in the
  // alert chat so the admin who pressed Retry can see it land.
  if (paid && paid.retryCount > 0) {
    await notifyAdmin(
      `✅ ${order.publicId} paid, FLW transfer ${paid.flutterwaveId ?? "unknown"}`,
    ).catch((err) => {
      log.error({ err, orderId: order.id }, "Failed to send payout-paid admin alert");
    });
  }
  return true;
}
