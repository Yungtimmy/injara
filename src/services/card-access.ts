import { getEnv } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import {
  cardDailyCapReached,
  countsTowardCardCap,
  cardEnabledUserMessage,
  CARD_REVOKED_USER_MESSAGE,
  decideCardOffer,
  FALLBACK_FLW_EMAIL,
  hasRealEmail,
} from "../domain/chargeback.js";
import { koboToNgnString } from "../domain/money.js";
import { freezeBlock } from "./risk.js";
import { disablePaymentLink } from "./flutterwave.js";

export class CardAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardAccessError";
  }
}

export async function resolveCardOffer(
  user: {
    id: string;
    cardEnabled: boolean;
    email: string | null;
    cardEnabledAt: Date | null;
  },
  nextPayableKobo: bigint,
): Promise<{ cardAllowed: boolean; paymentOptions: string }> {
  const env = getEnv();
  const frozen = (await freezeBlock(user.id)) !== null;
  let overCardCap = false;
  if (user.cardEnabled && user.cardEnabledAt) {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    const cardOrders = await prisma.order.findMany({
      where: {
        userId: user.id,
        orderType: "BUY",
        createdAt: { gte: start },
        status: { notIn: ["CANCELLED", "EXPIRED"] },
        OR: [
          { paymentType: "card" },
          {
            cardAllowed: true,
            paymentType: null,
            status: { in: ["AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
          },
        ],
      },
      select: { ngnAmountKobo: true, paymentType: true, cardAllowed: true, status: true },
    });
    const capped = cardOrders.filter((order) =>
      countsTowardCardCap({
        paymentType: order.paymentType,
        cardAllowed: order.cardAllowed,
        status: order.status,
      }),
    );
    const todayKobo = capped.reduce((sum, order) => sum + BigInt(order.ngnAmountKobo), 0n);
    overCardCap = cardDailyCapReached({
      cardEnabledAt: user.cardEnabledAt,
      now: new Date(),
      windowDays: env.NEW_CARD_USER_WINDOW_DAYS,
      todayCardCount: capped.length,
      todayCardKobo: todayKobo,
      nextPayableKobo,
      maxCount: env.NEW_CARD_USER_DAILY_COUNT,
      maxKobo: BigInt(env.NEW_CARD_USER_DAILY_KOBO),
    });
  }

  return decideCardOffer({
    cardPaymentsEnabled: env.CARD_PAYMENTS_ENABLED,
    userCardEnabled: user.cardEnabled,
    frozen,
    hasRealEmail: hasRealEmail(user.email),
    overCardCap,
    defaultOptions: env.FLW_PAYMENT_OPTIONS_DEFAULT,
    cardOptions: env.FLW_PAYMENT_OPTIONS_CARD,
  });
}

export interface TrustSnapshot {
  accountAgeDays: number;
  completedBankOrUssd: number;
  completedCard: number;
  volumeKobo: string;
  daysSinceFirstCompleted: number | null;
  activeFlags: number;
  riskScore: number;
  isBanned: boolean;
  chargebacks: number;
  realEmail: boolean;
  recentAnomalies: number;
  meetsSuggestion: boolean;
}

export async function trustSnapshot(userId: string): Promise<TrustSnapshot> {
  const env = getEnv();
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: {
      riskFlags: { where: { active: true } },
      chargebacks: { select: { id: true } },
      orders: {
        where: { orderType: "BUY" },
        select: {
          status: true,
          paymentType: true,
          ngnAmountKobo: true,
          completedAt: true,
          failureReason: true,
          updatedAt: true,
        },
      },
    },
  });

  const completed = user.orders.filter((order) => order.status === "COMPLETED");
  const bankOrUssd = completed.filter(
    (order) => order.paymentType === "bank_transfer" || order.paymentType === "ussd",
  );
  const card = completed.filter((order) => order.paymentType === "card");
  const volume = completed.reduce((sum, order) => sum + BigInt(order.ngnAmountKobo), 0n);
  const firstCompleted = completed
    .map((order) => order.completedAt)
    .filter((value): value is Date => value instanceof Date)
    .sort((a, b) => a.getTime() - b.getTime())[0];
  const now = Date.now();
  const anomalySince = now - 30 * 86_400_000;
  const recentAnomalies = user.orders.filter((order) => {
    if (order.status !== "MANUAL_REVIEW") return false;
    if (order.updatedAt.getTime() < anomalySince) return false;
    const reason = (order.failureReason ?? "").toLowerCase();
    return reason.includes("mismatch") || reason.includes("late payment");
  }).length;

  const ageDays = Math.floor((now - user.createdAt.getTime()) / 86_400_000);
  const sinceFirst = firstCompleted
    ? Math.floor((now - firstCompleted.getTime()) / 86_400_000)
    : null;
  const realEmail = hasRealEmail(user.email);
  const meetsSuggestion =
    bankOrUssd.length >= env.CARD_TRUST_MIN_ORDERS &&
    volume >= BigInt(env.CARD_TRUST_MIN_VOLUME_KOBO) &&
    ageDays >= env.CARD_TRUST_MIN_AGE_DAYS &&
    sinceFirst !== null &&
    sinceFirst >= env.CARD_TRUST_MIN_SINCE_FIRST_DAYS &&
    user.riskFlags.length === 0 &&
    user.riskScore === 0 &&
    !user.isBanned &&
    user.chargebacks.length === 0 &&
    realEmail &&
    recentAnomalies === 0;

  return {
    accountAgeDays: ageDays,
    completedBankOrUssd: bankOrUssd.length,
    completedCard: card.length,
    volumeKobo: volume.toString(),
    daysSinceFirstCompleted: sinceFirst,
    activeFlags: user.riskFlags.length,
    riskScore: user.riskScore,
    isBanned: user.isBanned,
    chargebacks: user.chargebacks.length,
    realEmail,
    recentAnomalies,
    meetsSuggestion,
  };
}

export function formatTrustCard(user: {
  telegramId: string;
  username: string | null;
  email: string | null;
  cardEnabled: boolean;
  cardNote: string | null;
}, snapshot: TrustSnapshot): string {
  return [
    `Card access: ${user.cardEnabled ? "ON" : "off"}`,
    `User: ${user.username ? "@" + user.username : user.telegramId} (tg ${user.telegramId})`,
    `Email: ${user.email && user.email !== FALLBACK_FLW_EMAIL ? user.email : "none"}`,
    `Account age: ${snapshot.accountAgeDays}d`,
    `Completed buys: ${snapshot.completedBankOrUssd} bank/USSD, ${snapshot.completedCard} card`,
    `Volume: NGN ${koboToNgnString(BigInt(snapshot.volumeKobo))}`,
    `Days since first completed buy: ${snapshot.daysSinceFirstCompleted ?? "—"}`,
    `Risk: score ${snapshot.riskScore}, active flags ${snapshot.activeFlags}, chargebacks ${snapshot.chargebacks}`,
    `Banned: ${snapshot.isBanned ? "yes" : "no"}`,
    `Recent payment anomalies: ${snapshot.recentAnomalies}`,
    `Suggested trusted: ${snapshot.meetsSuggestion ? "yes" : "no"} (admin still decides)`,
    user.cardNote ? `Note: ${user.cardNote}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function listCardCandidates(limit = 15): Promise<
  Array<{ id: string; telegramId: string; username: string | null; snapshot: TrustSnapshot }>
> {
  const env = getEnv();
  const oldest = new Date(Date.now() - env.CARD_TRUST_MIN_AGE_DAYS * 86_400_000);
  const users = await prisma.user.findMany({
    where: {
      cardEnabled: false,
      isBanned: false,
      riskScore: 0,
      createdAt: { lte: oldest },
      email: { not: null },
      riskFlags: { none: { active: true } },
      chargebacks: { none: {} },
    },
    orderBy: { createdAt: "asc" },
    take: 80,
  });

  const matches = [];
  for (const user of users) {
    if (!hasRealEmail(user.email)) continue;
    const snapshot = await trustSnapshot(user.id);
    if (!snapshot.meetsSuggestion) continue;
    matches.push({
      id: user.id,
      telegramId: user.telegramId,
      username: user.username,
      snapshot,
    });
    if (matches.length >= limit) break;
  }
  return matches;
}

export async function listCardEnabled(limit = 15) {
  return prisma.user.findMany({
    where: { cardEnabled: true },
    orderBy: { cardEnabledAt: "desc" },
    take: limit,
    select: {
      id: true,
      telegramId: true,
      username: true,
      cardEnabledAt: true,
      cardNote: true,
    },
  });
}

export async function findUserByTelegramOrUsername(raw: string) {
  const token = raw.trim().replace(/^@/, "");
  if (!token) return null;
  if (/^\d+$/.test(token)) {
    return prisma.user.findUnique({ where: { telegramId: token } });
  }
  return prisma.user.findFirst({
    where: { username: { equals: token, mode: "insensitive" } },
  });
}

/**
 * One transaction updates the flag and writes the audit row.
 * System revokes (chargebacks) pass notify=false because the freeze message
 * already tells the user. Admin changes notify after commit.
 */
export async function setCardAccess(args: {
  userId: string;
  enabled: boolean;
  adminUserId: string | null;
  actorType: "admin" | "system";
  reason: string;
  criteriaSnapshot?: unknown;
  notify?: boolean;
}): Promise<{ changed: boolean; telegramId: string | null }> {
  const user = await prisma.user.findUnique({ where: { id: args.userId } });
  if (!user) throw new CardAccessError("User not found.");
  if (args.enabled && !hasRealEmail(user.email)) {
    throw new CardAccessError(
      "This user has no real email. Card checkout would share the user@injara.app fallback. Collect an email first.",
    );
  }
  if (user.cardEnabled === args.enabled) {
    return { changed: false, telegramId: user.telegramId };
  }

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: {
        cardEnabled: args.enabled,
        cardEnabledAt: args.enabled ? new Date() : null,
        cardEnabledBy: args.adminUserId,
        cardNote: args.reason.slice(0, 500),
      },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: args.adminUserId,
        actorType: args.actorType,
        action: args.enabled ? "user.card_enable" : "user.card_disable",
        entityType: "user",
        entityId: user.id,
        before: { cardEnabled: user.cardEnabled },
        after: {
          cardEnabled: args.enabled,
          reason: args.reason,
          criteriaSnapshot: args.criteriaSnapshot ?? null,
        },
      },
    });
  });

  if (!args.enabled) {
    const open = await prisma.order.findMany({
      where: {
        userId: user.id,
        status: "AWAITING_PAYMENT",
        cardAllowed: true,
        paymentLink: { not: null },
      },
      select: { paymentLink: true },
    });
    for (const order of open) {
      if (order.paymentLink) await disablePaymentLink(order.paymentLink);
    }
  }

  if (args.notify !== false) {
    const { notifyUserText } = await import("./notifications.js");
    const env = getEnv();
    const text = args.enabled
      ? cardEnabledUserMessage(env.CARD_HOLD_HOURS)
      : CARD_REVOKED_USER_MESSAGE;
    await notifyUserText(user.telegramId, text);
  }

  return { changed: true, telegramId: user.telegramId };
}
