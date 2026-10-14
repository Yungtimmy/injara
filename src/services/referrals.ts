import { getEnv } from "../config/env.js";
import { FLW_PAYOUT_FEE_KOBO, OUTBOX_KIND } from "../config/constants.js";
import { prisma } from "../db/prisma.js";
import { koboToNgnString } from "../domain/money.js";
import {
  applyCompletedOrderReward,
  canWithdrawReferral,
  decideReferralBinding,
  generateReferralCode,
  generateReferralPublicId,
  parseReferralStartPayload,
  referralDeepLink,
  referralPayoutFitsTreasury,
  referralPayoutReference,
  userAlreadyStarted,
  voidRewardEntry,
  type RewardLedgerEntry,
} from "../domain/referrals.js";
import type { Prisma } from "@prisma/client";
import { ngnAvailable } from "./treasury.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "referrals" });

const P2002 = "P2002";

export class ReferralWithdrawalError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ReferralWithdrawalError";
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === P2002;
}

function isMissingTable(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: string }).code;
  if (code === "P2021") return true;
  const message = err instanceof Error ? err.message : "";
  return message.includes("referral_rewards") || message.includes("referral_withdrawals");
}

export function referralTablesMissing(err: unknown): boolean {
  return isMissingTable(err);
}

interface RewardRow {
  orderId: string;
  referrerId: string;
  referredUserId: string;
  orderType: "BUY" | "SELL";
  feeKobo: bigint;
  rewardKobo: bigint;
  rewardBps: number;
  status: "ACCRUED" | "VOIDED";
  voidReason: string | null;
}

function toLedgerEntry(row: RewardRow): RewardLedgerEntry {
  return {
    orderId: row.orderId,
    referrerId: row.referrerId,
    referredUserId: row.referredUserId,
    orderType: row.orderType,
    feeKobo: row.feeKobo,
    rewardKobo: row.rewardKobo,
    rewardBps: row.rewardBps,
    status: row.status,
    voidReason: row.voidReason,
  };
}

/**
 * First /start only. Sets startedAt even when nothing is bound, so a later
 * /start (or turning the feature on) cannot attach an existing user.
 */
export async function recordFirstStart(userId: string, startPayload: string | undefined): Promise<void> {
  const env = getEnv();
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user) return;

    if (userAlreadyStarted(user)) {
      if (!user.startedAt) {
        await tx.user.update({ where: { id: userId }, data: { startedAt: now } });
      }
      return;
    }

    const code = env.REFERRALS_ENABLED ? parseReferralStartPayload(startPayload) : null;
    const referrer = code
      ? await tx.user.findUnique({
          where: { referralCode: code },
          select: { id: true, telegramId: true },
        })
      : null;

    let refereeBlinds: string[] = [];
    let referrerBlinds: string[] = [];
    if (referrer && referrer.id !== user.id) {
      const accounts = await tx.bankAccount.findMany({
        where: { userId: { in: [user.id, referrer.id] } },
        select: { userId: true, accountNumberBlind: true },
      });
      for (const account of accounts) {
        if (account.userId === user.id) refereeBlinds.push(account.accountNumberBlind);
        else referrerBlinds.push(account.accountNumberBlind);
      }
    }

    const decision = decideReferralBinding({
      enabled: env.REFERRALS_ENABLED,
      alreadyStarted: false,
      code,
      referrerUserId: referrer?.id ?? null,
      referrerTelegramId: referrer?.telegramId ?? null,
      refereeUserId: user.id,
      refereeTelegramId: user.telegramId,
      refereeBankBlinds: refereeBlinds,
      referrerBankBlinds: referrerBlinds,
    });

    await tx.user.update({
      where: { id: userId },
      data: {
        startedAt: now,
        ...(decision.bind && referrer
          ? { referredByUserId: referrer.id, referredAt: now }
          : {}),
      },
    });

    if (decision.bind && referrer) {
      log.info({ userId, referrerId: referrer.id }, "Referral bound on first start");
    }
  });
}

export async function ensureReferralCode(userId: string): Promise<string> {
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: { referralCode: true },
  });
  if (existing?.referralCode) return existing.referralCode;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateReferralCode();
    const updated = await prisma.user.updateMany({
      where: { id: userId, referralCode: null },
      data: { referralCode: code },
    });
    if (updated.count === 1) return code;
    const again = await prisma.user.findUnique({
      where: { id: userId },
      select: { referralCode: true },
    });
    if (again?.referralCode) return again.referralCode;
  }
  throw new Error("Could not allocate a referral code");
}

export interface ReferralSummary {
  code: string;
  link: string | null;
  referredCount: number;
  earnedKobo: bigint;
  balanceKobo: bigint;
  inFlightKobo: bigint;
  frozen: boolean;
  minWithdrawKobo: bigint;
  canWithdraw: boolean;
}

export async function getReferralSummary(
  userId: string,
  botUsername: string | null,
): Promise<ReferralSummary> {
  const env = getEnv();
  const code = await ensureReferralCode(userId);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { referralFrozenAt: true },
  });

  const [referredCount, accrued, locked] = await Promise.all([
    prisma.user.count({ where: { referredByUserId: userId } }),
    prisma.referralReward.aggregate({
      where: { referrerId: userId, status: "ACCRUED" },
      _sum: { rewardKobo: true },
    }),
    prisma.referralWithdrawal.aggregate({
      where: { referrerId: userId, status: { in: ["PENDING", "PROCESSING", "SUCCESSFUL"] } },
      _sum: { amountKobo: true },
    }),
  ]);

  const earnedKobo = accrued._sum.rewardKobo ?? 0n;
  const lockedKobo = locked._sum.amountKobo ?? 0n;
  const inFlight = await prisma.referralWithdrawal.aggregate({
    where: { referrerId: userId, status: { in: ["PENDING", "PROCESSING"] } },
    _sum: { amountKobo: true },
  });
  // Same figure as referralBalanceKobo: accrued rewards minus in-flight and paid withdrawals.
  const balanceKobo = earnedKobo - lockedKobo;
  const frozen = user?.referralFrozenAt != null;
  const minWithdrawKobo = BigInt(env.REFERRAL_MIN_WITHDRAW_KOBO);
  const withdraw = canWithdrawReferral({
    balanceKobo,
    minKobo: minWithdrawKobo,
    frozen,
  });

  return {
    code,
    link: botUsername ? referralDeepLink(botUsername, code) : null,
    referredCount,
    earnedKobo,
    balanceKobo,
    inFlightKobo: inFlight._sum.amountKobo ?? 0n,
    frozen,
    minWithdrawKobo,
    canWithdraw: withdraw.ok,
  };
}

async function bankBlindsFor(userIds: string[]): Promise<Map<string, string[]>> {
  const accounts = await prisma.bankAccount.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, accountNumberBlind: true },
  });
  const byUser = new Map<string, string[]>();
  for (const account of accounts) {
    const list = byUser.get(account.userId) ?? [];
    list.push(account.accountNumberBlind);
    byUser.set(account.userId, list);
  }
  return byUser;
}

/** Idempotent. One reward row per order. Safe to run again after a crash. */
export async function accrueReferralForOrder(orderId: string, now = new Date()): Promise<void> {
  const env = getEnv();
  if (!env.REFERRALS_ENABLED) return;

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      orderType: true,
      feeKobo: true,
      userId: true,
      user: {
        select: {
          id: true,
          telegramId: true,
          referredByUserId: true,
          referredAt: true,
          referrer: { select: { id: true, telegramId: true, referralFrozenAt: true } },
        },
      },
    },
  });
  if (!order) return;

  if (order.status !== "COMPLETED") {
    if (order.status === "REFUNDED" || order.status === "CANCELLED") {
      await voidReferralReward(order.id, order.status.toLowerCase());
    }
    return;
  }

  const existing = await prisma.referralReward.findUnique({ where: { orderId } });
  const referrer = order.user.referrer;
  let referredBlinds: string[] = [];
  let referrerBlinds: string[] = [];
  if (referrer) {
    const blinds = await bankBlindsFor([order.userId, referrer.id]);
    referredBlinds = blinds.get(order.userId) ?? [];
    referrerBlinds = blinds.get(referrer.id) ?? [];
  }

  const decision = applyCompletedOrderReward(existing ? [toLedgerEntry(existing)] : [], {
    enabled: true,
    orderId: order.id,
    orderStatus: order.status,
    orderType: order.orderType,
    feeKobo: order.feeKobo,
    referredUserId: order.userId,
    referredTelegramId: order.user.telegramId,
    referrerUserId: referrer?.id ?? order.user.referredByUserId,
    referrerTelegramId: referrer?.telegramId ?? null,
    boundAt: order.user.referredAt,
    now,
    windowMonths: env.REFERRAL_WINDOW_MONTHS,
    rewardBps: env.REFERRAL_REWARD_BPS,
    referrerFrozen: referrer?.referralFrozenAt != null,
    referredBankBlinds: referredBlinds,
    referrerBankBlinds: referrerBlinds,
  });

  if (decision.outcome === "duplicate" || decision.outcome === "skipped") {
    log.info({ orderId, outcome: decision.outcome, reason: "reason" in decision ? decision.reason : undefined }, "Referral accrual skipped");
    return;
  }

  const entry = decision.entry;
  if (!entry.referrerId) return;

  try {
    await prisma.referralReward.create({
      data: {
        orderId: entry.orderId,
        referrerId: entry.referrerId,
        referredUserId: entry.referredUserId,
        orderType: entry.orderType,
        feeKobo: entry.feeKobo,
        rewardKobo: entry.rewardKobo,
        rewardBps: entry.rewardBps,
        status: entry.status,
        voidReason: entry.voidReason,
        voidedAt: entry.status === "VOIDED" ? now : null,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    if (decision.outcome === "voided") {
      await prisma.referralReward.updateMany({
        where: { orderId, status: "ACCRUED" },
        data: { status: "VOIDED", voidReason: entry.voidReason, voidedAt: now },
      });
    }
    log.info({ orderId }, "Referral accrual already recorded");
    return;
  }

  if (entry.status === "ACCRUED") {
    log.info(
      { orderId, referrerId: entry.referrerId, rewardKobo: entry.rewardKobo.toString() },
      "Referral reward accrued",
    );
  }
}

/**
 * Reverse or block the reward for an order. A missing row is inserted as
 * VOIDED so a later accrual of the same order cannot pay it.
 */
export async function voidReferralReward(orderId: string, reason: string): Promise<void> {
  if (!getEnv().REFERRALS_ENABLED) return;

  const existing = await prisma.referralReward.findUnique({ where: { orderId } });
  const voided = voidRewardEntry(existing ? toLedgerEntry(existing) : null, orderId, reason);
  if (existing?.status === "VOIDED") return;

  if (existing) {
    await prisma.referralReward.update({
      where: { id: existing.id },
      data: { status: "VOIDED", voidReason: reason, voidedAt: new Date() },
    });
    log.info({ orderId, reason, rewardKobo: existing.rewardKobo.toString() }, "Referral reward voided");
    return;
  }

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderType: true,
      feeKobo: true,
      userId: true,
      user: { select: { referredByUserId: true } },
    },
  });
  if (!order?.user.referredByUserId) return;

  try {
    await prisma.referralReward.create({
      data: {
        orderId,
        referrerId: order.user.referredByUserId,
        referredUserId: order.userId,
        orderType: order.orderType,
        feeKobo: order.feeKobo,
        rewardKobo: voided.rewardKobo,
        rewardBps: 0,
        status: "VOIDED",
        voidReason: reason,
        voidedAt: new Date(),
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    await prisma.referralReward.updateMany({
      where: { orderId, status: "ACCRUED" },
      data: { status: "VOIDED", voidReason: reason, voidedAt: new Date() },
    });
  }
  log.info({ orderId, reason }, "Referral reward blocked");
}

export async function voidReferralFromChargeback(webhookEventId: string | null): Promise<void> {
  if (!getEnv().REFERRALS_ENABLED || !webhookEventId) return;
  const event = await prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
  if (!event) return;

  let orderId = event.orderId;
  if (!orderId && event.txRef) {
    const order = await prisma.order.findFirst({
      where: { paymentReference: event.txRef },
      select: { id: true },
    });
    orderId = order?.id ?? null;
  }
  if (!orderId) {
    log.info({ webhookEventId }, "Chargeback had no order; referral reward left unchanged");
    return;
  }
  await voidReferralReward(orderId, "chargeback");
}

export async function requestReferralWithdrawal(
  userId: string,
  bankAccountId: string,
): Promise<{ publicId: string; amountKobo: bigint }> {
  const env = getEnv();
  if (!env.REFERRALS_ENABLED) {
    throw new ReferralWithdrawalError("Referrals are turned off.", "DISABLED");
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new ReferralWithdrawalError("Account not found.", "NO_USER");
  if (user.isBanned) throw new ReferralWithdrawalError("Your account is suspended.", "BANNED");
  if (user.referralFrozenAt) {
    throw new ReferralWithdrawalError("Referral withdrawals are frozen.", "FROZEN");
  }

  const preview = await balanceFor(userId);
  const minKobo = BigInt(env.REFERRAL_MIN_WITHDRAW_KOBO);
  const gate = canWithdrawReferral({
    balanceKobo: preview.balanceKobo,
    minKobo,
    frozen: false,
  });
  if (!gate.ok) {
    throw new ReferralWithdrawalError(
      `Withdrawals open at NGN ${koboToNgnString(minKobo)}.`,
      "BELOW_MIN",
    );
  }

  const flwFeeKobo = FLW_PAYOUT_FEE_KOBO;
  const available = await ngnAvailable();
  if (
    !referralPayoutFitsTreasury({
      availableKobo: available > 0n ? available : 0n,
      amountKobo: preview.balanceKobo,
      flwFeeKobo,
    })
  ) {
    throw new ReferralWithdrawalError(
      "Payouts are temporarily unavailable. Try again shortly.",
      "INSUFFICIENT_TREASURY",
    );
  }

  const { getTreasury } = await import("./treasury.js");
  await getTreasury();

  const created = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const fresh = await tx.user.findUnique({ where: { id: userId } });
    if (!fresh || fresh.referralFrozenAt) {
      throw new ReferralWithdrawalError("Referral withdrawals are frozen.", "FROZEN");
    }

    const open = await tx.referralWithdrawal.count({
      where: { referrerId: userId, status: { in: ["PENDING", "PROCESSING"] } },
    });
    if (open > 0) {
      throw new ReferralWithdrawalError("A withdrawal is already in progress.", "IN_FLIGHT");
    }

    const bank = await tx.bankAccount.findFirst({
      where: { id: bankAccountId, userId },
      select: { id: true },
    });
    if (!bank) {
      throw new ReferralWithdrawalError("Choose one of your saved bank accounts.", "NO_BANK");
    }

    const amounts = await lockedBalance(tx, userId);
    const allowed = canWithdrawReferral({
      balanceKobo: amounts.balanceKobo,
      minKobo,
      frozen: false,
    });
    if (!allowed.ok) {
      throw new ReferralWithdrawalError(
        `Withdrawals open at NGN ${koboToNgnString(minKobo)}.`,
        "BELOW_MIN",
      );
    }

    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    const flw = treasury ? BigInt(treasury.flwAvailableNgnKobo) : 0n;
    const reserved = treasury ? BigInt(treasury.reservedNgnKobo) : 0n;
    const fromBook = flw > reserved ? flw - reserved : 0n;
    // Same figure sell quotes use: the ops override when it is set, otherwise
    // Flutterwave balance minus what is already reserved.
    const spendable = env.FLW_NGN_BALANCE_KOBO !== undefined
      ? BigInt(env.FLW_NGN_BALANCE_KOBO)
      : fromBook;
    if (
      !referralPayoutFitsTreasury({
        availableKobo: spendable > 0n ? spendable : 0n,
        amountKobo: amounts.balanceKobo,
        flwFeeKobo,
      })
    ) {
      throw new ReferralWithdrawalError(
        "Payouts are temporarily unavailable. Try again shortly.",
        "INSUFFICIENT_TREASURY",
      );
    }

    const reservedKobo = amounts.balanceKobo + flwFeeKobo;
    await tx.treasuryState.update({
      where: { id: 1 },
      data: { reservedNgnKobo: { increment: reservedKobo } },
    });

    const publicId = generateReferralPublicId();
    const reference = referralPayoutReference(publicId);
    const withdrawal = await tx.referralWithdrawal.create({
      data: {
        publicId,
        referrerId: userId,
        bankAccountId,
        amountKobo: amounts.balanceKobo,
        flwFeeKobo,
        reservedKobo,
        status: "PENDING",
        flutterwaveReference: reference,
      },
    });
    await tx.outboxJob.create({
      data: {
        kind: OUTBOX_KIND.PAYOUT_NGN,
        payload: { referralWithdrawalId: withdrawal.id },
      },
    });
    return { publicId, amountKobo: amounts.balanceKobo };
  });

  log.info(
    { userId, publicId: created.publicId, amountKobo: created.amountKobo.toString() },
    "Referral withdrawal queued",
  );
  return created;
}

async function balanceFor(userId: string): Promise<{ balanceKobo: bigint }> {
  const [accrued, locked] = await Promise.all([
    prisma.referralReward.aggregate({
      where: { referrerId: userId, status: "ACCRUED" },
      _sum: { rewardKobo: true },
    }),
    prisma.referralWithdrawal.aggregate({
      where: { referrerId: userId, status: { in: ["PENDING", "PROCESSING", "SUCCESSFUL"] } },
      _sum: { amountKobo: true },
    }),
  ]);
  return {
    balanceKobo: (accrued._sum.rewardKobo ?? 0n) - (locked._sum.amountKobo ?? 0n),
  };
}

async function lockedBalance(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<{ balanceKobo: bigint }> {
  const [accrued, locked] = await Promise.all([
    tx.referralReward.aggregate({
      where: { referrerId: userId, status: "ACCRUED" },
      _sum: { rewardKobo: true },
    }),
    tx.referralWithdrawal.aggregate({
      where: { referrerId: userId, status: { in: ["PENDING", "PROCESSING", "SUCCESSFUL"] } },
      _sum: { amountKobo: true },
    }),
  ]);
  return {
    balanceKobo: (accrued._sum.rewardKobo ?? 0n) - (locked._sum.amountKobo ?? 0n),
  };
}

export async function setReferrerFrozen(
  telegramId: string,
  frozen: boolean,
  actorTelegramId: string,
): Promise<{ ok: true; telegramId: string; frozen: boolean } | { ok: false; message: string }> {
  const user = await prisma.user.findUnique({ where: { telegramId } });
  if (!user) return { ok: false, message: "No user with that Telegram id." };

  const now = new Date();
  await prisma.user.update({
    where: { id: user.id },
    data: { referralFrozenAt: frozen ? now : null },
  });
  await prisma.auditLog.create({
    data: {
      actorType: "admin",
      action: frozen ? "referral.freeze" : "referral.unfreeze",
      entityType: "user",
      entityId: user.id,
      after: { telegramId, frozen, actorTelegramId },
    },
  });
  log.info({ telegramId, frozen, actorTelegramId }, "Referrer freeze updated");
  return { ok: true, telegramId, frozen };
}

export interface ReferralAdminTotals {
  enabled: boolean;
  rewardBps: number;
  windowMonths: number;
  referredUsers: number;
  accruedCount: number;
  accruedKobo: bigint;
  voidedCount: number;
  voidedKobo: bigint;
  paidKobo: bigint;
  inFlightKobo: bigint;
  frozenReferrers: number;
  top: Array<{
    id: string;
    telegramId: string;
    label: string;
    referred: number;
    frozen: boolean;
  }>;
}

export async function referralAdminTotals(): Promise<ReferralAdminTotals> {
  const env = getEnv();
  const [referredUsers, accrued, voided, paid, inFlight, frozenReferrers, groups] =
    await Promise.all([
      prisma.user.count({ where: { referredByUserId: { not: null } } }),
      prisma.referralReward.aggregate({
        where: { status: "ACCRUED" },
        _sum: { rewardKobo: true },
        _count: true,
      }),
      prisma.referralReward.aggregate({
        where: { status: "VOIDED" },
        _sum: { rewardKobo: true },
        _count: true,
      }),
      prisma.referralWithdrawal.aggregate({
        where: { status: "SUCCESSFUL" },
        _sum: { amountKobo: true },
      }),
      prisma.referralWithdrawal.aggregate({
        where: { status: { in: ["PENDING", "PROCESSING"] } },
        _sum: { amountKobo: true },
      }),
      prisma.user.count({ where: { referralFrozenAt: { not: null } } }),
      prisma.$queryRaw<Array<{ referred_by_user_id: string; referred: string }>>`
        SELECT referred_by_user_id, COUNT(*)::text AS referred
        FROM users
        WHERE referred_by_user_id IS NOT NULL
        GROUP BY referred_by_user_id
        ORDER BY COUNT(*) DESC
        LIMIT 8
      `,
    ]);

  const ids = groups.map((group) => group.referred_by_user_id);
  const users = ids.length
    ? await prisma.user.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          telegramId: true,
          username: true,
          firstName: true,
          referralFrozenAt: true,
        },
      })
    : [];
  const byId = new Map(users.map((user) => [user.id, user]));

  return {
    enabled: env.REFERRALS_ENABLED,
    rewardBps: env.REFERRAL_REWARD_BPS,
    windowMonths: env.REFERRAL_WINDOW_MONTHS,
    referredUsers,
    accruedCount: accrued._count,
    accruedKobo: accrued._sum.rewardKobo ?? 0n,
    voidedCount: voided._count,
    voidedKobo: voided._sum.rewardKobo ?? 0n,
    paidKobo: paid._sum.amountKobo ?? 0n,
    inFlightKobo: inFlight._sum.amountKobo ?? 0n,
    frozenReferrers,
    top: groups.map((group) => {
      const user = byId.get(group.referred_by_user_id);
      const label = user?.username
        ? `@${user.username}`
        : user?.firstName ?? user?.telegramId ?? group.referred_by_user_id;
      return {
        id: group.referred_by_user_id,
        telegramId: user?.telegramId ?? "",
        label,
        referred: Number(group.referred),
        frozen: user?.referralFrozenAt != null,
      };
    }),
  };
}

