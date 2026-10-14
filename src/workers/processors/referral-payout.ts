import { prisma } from "../../db/prisma.js";
import { getEnv } from "../../config/env.js";
import {
  PAYOUT_STATUS_SYNC_BATCH,
  PAYOUT_STATUS_SYNC_MAX_ATTEMPTS,
} from "../../config/constants.js";
import { koboToNgnString, savedNgnBalanceAfterPayout } from "../../domain/money.js";
import { initiateTransfer, lookupTransfersStrict } from "../../services/flutterwave.js";
import { decryptAccountNumber } from "../../services/banking.js";
import { refreshTreasuryNgnBestEffort } from "../../services/treasury.js";
import { interpretTransferLookups, transferTerminalStatus } from "../../services/payout-lookup.js";
import { payoutStatusCheckDue } from "../../services/flw-poll.js";
import { notifyAdmin, notifyReferralPaid } from "../../services/notifications.js";
import { redisSweepBudget, type SweepBudget } from "../../services/payout-sweep-budget.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ processor: "referral-payout" });

type WithdrawalRow = {
  id: string;
  publicId: string;
  referrerId: string;
  bankAccountId: string;
  amountKobo: bigint;
  flwFeeKobo: bigint;
  reservedKobo: bigint;
  status: string;
  flutterwaveReference: string;
  flutterwaveId: string | null;
  createdAt: Date;
  statusCheckedAt: Date | null;
  statusCheckAttempts: number;
  statusCheckGaveUpAt: Date | null;
  referrer: { telegramId: string };
  bankAccount: { bankCode: string };
};

const TERMINAL = new Set(["SUCCESSFUL", "FAILED", "REVERSED", "CANCELLED"]);

function tellUser(telegramId: string, text: string): Promise<void> {
  return notifyReferralPaid(telegramId, text).catch((err) => {
    log.error({ err, telegramId }, "Referral withdrawal notice failed");
  });
}

async function loadWithdrawal(id: string): Promise<WithdrawalRow | null> {
  return prisma.referralWithdrawal.findUnique({
    where: { id },
    include: {
      referrer: { select: { telegramId: true } },
      bankAccount: { select: { bankCode: true } },
    },
  });
}

/**
 * Sell-payout path for a referral withdrawal: same Flutterwave transfer
 * lookup and initiateTransfer (including the proxy), same outbox kind.
 * The treasury reservation made at request time is released here.
 */
export async function processReferralWithdrawalPayout(withdrawalId: string): Promise<void> {
  const withdrawal = await loadWithdrawal(withdrawalId);
  if (!withdrawal) {
    log.warn({ withdrawalId }, "Referral withdrawal missing");
    return;
  }
  if (TERMINAL.has(withdrawal.status)) return;

  await prisma.referralWithdrawal.updateMany({
    where: { id: withdrawal.id, status: "PENDING" },
    data: { status: "PROCESSING" },
  });

  const reference = withdrawal.flutterwaveReference;
  const lookup = await lookupTransfersStrict(reference);
  const decision = interpretTransferLookups([{ reference, lookup }], [reference]);

  if (decision.action === "unknown") {
    throw new Error(
      `Couldn't confirm with Flutterwave whether ${decision.reference} was already sent (${decision.reason}). Not sending.`,
    );
  }

  if (decision.action === "double") {
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE REFERRAL PAYOUT ${withdrawal.publicId}: more than one Flutterwave transfer. Automation stopped.`,
    );
    return;
  }

  if (decision.action === "existing") {
    const { transfer } = decision.found;
    if (transfer.id != null) {
      await prisma.referralWithdrawal.update({
        where: { id: withdrawal.id },
        data: { flutterwaveId: String(transfer.id) },
      });
    }
    const terminal = transferTerminalStatus(transfer.status);
    if (terminal === "successful") {
      await settleReferralWithdrawal(withdrawal.id, "successful", transfer.id != null ? String(transfer.id) : null);
      return;
    }
    if (terminal === "failed") {
      const reversed = transfer.status?.toLowerCase() === "reversed";
      await settleReferralWithdrawal(
        withdrawal.id,
        reversed ? "reversed" : "failed",
        transfer.id != null ? String(transfer.id) : null,
        transfer.complete_message ?? `FLW ${transfer.status}`,
      );
      return;
    }
    return;
  }

  const accountNumber = await decryptAccountNumber(withdrawal.bankAccountId);
  await refreshTreasuryNgnBestEffort();
  const transfer = await initiateTransfer({
    bankCode: withdrawal.bankAccount.bankCode,
    accountNumber,
    amount: koboToNgnString(withdrawal.amountKobo),
    narration: `Injara ${withdrawal.publicId}`,
    reference,
  });

  await prisma.referralWithdrawal.update({
    where: { id: withdrawal.id },
    data: { flutterwaveId: transfer.id != null ? String(transfer.id) : null },
  });

  const terminal = transferTerminalStatus(transfer.status);
  if (terminal === "successful") {
    await settleReferralWithdrawal(withdrawal.id, "successful", transfer.id != null ? String(transfer.id) : null);
  } else if (terminal === "failed") {
    await settleReferralWithdrawal(
      withdrawal.id,
      transfer.status?.toLowerCase() === "reversed" ? "reversed" : "failed",
      transfer.id != null ? String(transfer.id) : null,
      transfer.complete_message ?? `FLW ${transfer.status}`,
    );
  }
}

export async function completeReferralWithdrawalFromWebhook(
  transferReference: string,
  status: string,
  flwTransferId: string | null,
): Promise<"completed" | "failed" | "ignored"> {
  const withdrawal = await prisma.referralWithdrawal.findUnique({
    where: { flutterwaveReference: transferReference },
    select: { id: true, status: true, publicId: true, flutterwaveId: true },
  });
  if (!withdrawal) {
    log.info({ transferReference, status }, "Transfer webhook is not a referral withdrawal");
    return "ignored";
  }

  const normalized = status.toLowerCase();
  if (flwTransferId && withdrawal.flutterwaveId && withdrawal.flutterwaveId !== flwTransferId) {
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE REFERRAL PAYOUT ${withdrawal.publicId}: already FLW ${withdrawal.flutterwaveId}, webhook brought ${flwTransferId}. Automation stopped.`,
    );
    return "ignored";
  }

  if (normalized === "successful") {
    const applied = await settleReferralWithdrawal(withdrawal.id, "successful", flwTransferId);
    return applied ? "completed" : "ignored";
  }
  if (normalized === "failed" || normalized === "reversed") {
    const applied = await settleReferralWithdrawal(
      withdrawal.id,
      normalized === "reversed" ? "reversed" : "failed",
      flwTransferId,
      `FLW webhook: ${status}`,
    );
    return applied ? "failed" : "ignored";
  }
  return "ignored";
}

async function settleReferralWithdrawal(
  id: string,
  outcome: "successful" | "failed" | "reversed",
  flutterwaveId: string | null,
  failureReason?: string,
): Promise<boolean> {
  const withdrawal = await loadWithdrawal(id);
  if (!withdrawal) return false;

  if (outcome === "reversed" && withdrawal.status === "SUCCESSFUL") {
    const restored = await prisma.$transaction(async (tx) => {
      const claimed = await tx.referralWithdrawal.updateMany({
        where: { id, status: "SUCCESSFUL" },
        data: {
          status: "REVERSED",
          failureReason: failureReason ?? "reversed",
          ...(flutterwaveId ? { flutterwaveId } : {}),
        },
      });
      if (claimed.count !== 1) return false;
      await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
      const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
      if (treasury) {
        const balance = BigInt(treasury.flwAvailableNgnKobo);
        await tx.treasuryState.update({
          where: { id: 1 },
          data: { flwAvailableNgnKobo: balance + withdrawal.amountKobo + withdrawal.flwFeeKobo },
        });
      }
      return true;
    });
    if (restored) {
      await tellUser(
        withdrawal.referrer.telegramId,
        `Referral withdrawal reversed\n\n${withdrawal.publicId}\nNGN ${koboToNgnString(withdrawal.amountKobo)} is back on your referral balance.`,
      );
    }
    return restored;
  }

  const applied = await prisma.$transaction(async (tx) => {
    const data: {
      status: "SUCCESSFUL" | "FAILED" | "REVERSED";
      failureReason?: string;
      completedAt?: Date;
      flutterwaveId?: string;
    } = outcome === "successful"
      ? { status: "SUCCESSFUL", completedAt: new Date() }
      : {
          status: outcome === "reversed" ? "REVERSED" : "FAILED",
          failureReason: failureReason ?? outcome,
        };
    if (flutterwaveId) data.flutterwaveId = flutterwaveId;

    const claimed = await tx.referralWithdrawal.updateMany({
      where: { id, status: { in: ["PENDING", "PROCESSING"] } },
      data,
    });
    if (claimed.count !== 1) return false;

    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (treasury) {
      const reserved = BigInt(treasury.reservedNgnKobo);
      const hold = withdrawal.reservedKobo;
      const nextReserved = reserved > hold ? reserved - hold : 0n;
      if (outcome === "successful") {
        const balance = BigInt(treasury.flwAvailableNgnKobo);
        await tx.treasuryState.update({
          where: { id: 1 },
          data: {
            reservedNgnKobo: nextReserved,
            flwAvailableNgnKobo: savedNgnBalanceAfterPayout(
              balance,
              withdrawal.amountKobo,
              withdrawal.flwFeeKobo,
            ),
          },
        });
      } else {
        await tx.treasuryState.update({
          where: { id: 1 },
          data: { reservedNgnKobo: nextReserved },
        });
      }
    }
    return true;
  });

  if (!applied) return false;

  const ngn = koboToNgnString(withdrawal.amountKobo);
  if (outcome === "successful") {
    await tellUser(
      withdrawal.referrer.telegramId,
      `Referral withdrawal sent\n\n${withdrawal.publicId}\nNGN ${ngn} is on the way to your bank.`,
    );
  } else {
    await tellUser(
      withdrawal.referrer.telegramId,
      `Referral withdrawal failed\n\n${withdrawal.publicId}\nNGN ${ngn} is back on your referral balance.`,
    );
  }
  log.info({ id, publicId: withdrawal.publicId, outcome }, "Referral withdrawal settled");
  return true;
}

/**
 * Missed-webhook check for referral withdrawals that already reached Flutterwave.
 * Uses the same lookup and the same Fixie budget as the sell payout sweep.
 * Never creates a transfer.
 */
export async function sweepReferralWithdrawalStatuses(
  now = new Date(),
  budget: SweepBudget = redisSweepBudget(),
): Promise<number> {
  if (!getEnv().REFERRALS_ENABLED) return 0;

  const env = getEnv();
  const limits = {
    hourly: env.PAYOUT_SWEEP_HOURLY_LIMIT,
    daily: env.PAYOUT_SWEEP_DAILY_LIMIT,
    monthly: env.PAYOUT_SWEEP_MONTHLY_LIMIT,
  };
  const rows = await prisma.referralWithdrawal.findMany({
    where: {
      status: { in: ["PENDING", "PROCESSING"] },
      flutterwaveId: { not: null },
      statusCheckGaveUpAt: null,
      statusCheckAttempts: { lt: PAYOUT_STATUS_SYNC_MAX_ATTEMPTS },
    },
    orderBy: { createdAt: "asc" },
    take: 20,
    select: {
      id: true,
      publicId: true,
      flutterwaveReference: true,
      createdAt: true,
      statusCheckedAt: true,
      statusCheckAttempts: true,
    },
  });

  const due = rows
    .filter((row) =>
      payoutStatusCheckDue({
        nowMs: now.getTime(),
        inProgressSinceMs: row.createdAt.getTime(),
        lastCheckedAtMs: row.statusCheckedAt?.getTime() ?? null,
      }),
    )
    .slice(0, PAYOUT_STATUS_SYNC_BATCH);

  let checked = 0;
  for (const row of due) {
    const reserved = await budget.reserve(now, 1, limits);
    if (!reserved.ok) {
      log.info({ publicId: row.publicId }, "Referral payout sweep skipped; Fixie budget spent");
      break;
    }

    const claim = await prisma.referralWithdrawal.updateMany({
      where: {
        id: row.id,
        status: { in: ["PENDING", "PROCESSING"] },
        statusCheckGaveUpAt: null,
        statusCheckAttempts: { lt: PAYOUT_STATUS_SYNC_MAX_ATTEMPTS },
      },
      data: {
        statusCheckedAt: now,
        statusCheckAttempts: { increment: 1 },
      },
    });
    if (claim.count !== 1) {
      await budget.refund(now, 1);
      continue;
    }
    checked += 1;

    const lookup = await lookupTransfersStrict(row.flutterwaveReference);
    const decision = interpretTransferLookups(
      [{ reference: row.flutterwaveReference, lookup }],
      [row.flutterwaveReference],
    );
    if (decision.action === "unknown") {
      log.warn({ publicId: row.publicId, reason: decision.reason }, "Referral payout status unknown");
      continue;
    }
    if (decision.action === "send") {
      const attempts = row.statusCheckAttempts + 1;
      if (attempts >= PAYOUT_STATUS_SYNC_MAX_ATTEMPTS) {
        await prisma.referralWithdrawal.update({
          where: { id: row.id },
          data: { statusCheckGaveUpAt: now },
        });
        await notifyAdmin(
          `Referral withdrawal ${row.publicId} still has no Flutterwave transfer after ${attempts} checks. No new transfer was sent.`,
        );
      }
      continue;
    }
    if (decision.action === "double") {
      await notifyAdmin(
        `⚠️ POSSIBLE DOUBLE REFERRAL PAYOUT ${row.publicId}: more than one Flutterwave transfer. Automation stopped.`,
      );
      await prisma.referralWithdrawal.update({
        where: { id: row.id },
        data: { statusCheckGaveUpAt: now },
      });
      continue;
    }

    const terminal = transferTerminalStatus(decision.found.transfer.status);
    const flwId = decision.found.transfer.id != null ? String(decision.found.transfer.id) : null;
    if (terminal === "successful") {
      await settleReferralWithdrawal(row.id, "successful", flwId);
    } else if (terminal === "failed") {
      const reversed = decision.found.transfer.status?.toLowerCase() === "reversed";
      await settleReferralWithdrawal(
        row.id,
        reversed ? "reversed" : "failed",
        flwId,
        decision.found.transfer.complete_message ?? `FLW ${decision.found.transfer.status}`,
      );
    }
  }
  return checked;
}
