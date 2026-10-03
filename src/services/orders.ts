import { randomUUID } from "node:crypto";
import { OrderStatus } from "@prisma/client";
import {
  generatePublicId,
  generatePaymentReference,
  generateDepositMemo,
} from "../domain/ids.js";
import {
  injHumanToBase,
  injBaseToHuman,
  buyPayableKobo,
  sellPayoutKobo,
  koboToNgnString,
  addBase,
  sellPayoutFromOrder,
  type NgnKobo,
} from "../domain/money.js";
import { getSpot } from "./pricing.js";
import {
  canBuyInj,
  ngnAvailable,
  NgnInventoryUnknownError,
} from "./treasury.js";
import { postTx } from "./ledger.js";
import { createPaymentLink, verifyByReference } from "./flutterwave.js";
import { getEnv } from "../config/env.js";
import { FLW_PAYOUT_FEE_KOBO, MIN_INJ, MAX_INJ } from "../config/constants.js";
import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "orders" });

export class OrderError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = "OrderError";
  }
}

/** Statuses that count as an "open" order for the one-open-order-per-user rule.
 *  Keep in sync with the partial unique indexes orders_one_open_{buy,sell}_per_user. */
const OPEN_BUY_STATUSES: OrderStatus[] = [
  "QUOTED",
  "AWAITING_PAYMENT",
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "TREASURY_SENDING",
  "SEND_FAILED",
  "MANUAL_REVIEW",
];
const OPEN_SELL_STATUSES: OrderStatus[] = [
  "QUOTED",
  "AWAITING_DEPOSIT",
  "DEPOSIT_DETECTED",
  "DEPOSIT_CONFIRMED",
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
  "PAYOUT_FAILED",
  "DEPOSIT_MISMATCH",
  "MANUAL_REVIEW",
];

const P2002 = "P2002"; // Prisma unique-constraint violation

/**
 * Pre-check the one-open-order-per-user rule so the user gets a friendly
 * message instead of a raw Prisma P2002 dump from the partial unique indexes
 * (which only surface AFTER the insert). The index still guards races; this
 * just makes the common case readable.
 */
export async function assertNoOpenOrder(
  tx: {
    order: {
      findFirst: (args: any) => Promise<any>;
    };
  },
  userId: string,
  orderType: "BUY" | "SELL",
): Promise<void> {
  const existing = await tx.order.findFirst({
    where: {
      userId,
      orderType,
      status: {
        in: orderType === "BUY" ? OPEN_BUY_STATUSES : OPEN_SELL_STATUSES,
      },
    },
    orderBy: { createdAt: "desc" },
    select: { publicId: true },
  });
  if (existing) {
    throw new OrderError(
      `You already have an open ${orderType.toLowerCase()} order (${existing.publicId}). Complete, cancel, or let it expire before starting a new one.`,
      "OPEN_ORDER",
    );
  }
}

/** Human-readable copy for known order errors; falls back to the raw message. */
const FRIENDLY_ORDER_ERRORS: Record<string, string> = {
  OPEN_ORDER:
    "You already have an open order. Finish it, send /cancel to cancel it, or let it expire before starting a new one.",
  INSUFFICIENT_TREASURY:
    "We don't have enough INJ in inventory right now. Please try a smaller amount or check back soon.",
  INSUFFICIENT_NGN:
    "We don't have enough NGN inventory right now. Please try a smaller amount or check back soon.",
  NGN_UNKNOWN:
    "Our NGN balance is temporarily unavailable. Please try again in a minute.",
  PRICE_FEED:
    "We couldn't get a live INJ price right now. Please try again in a minute.",
  EXCEEDS_MAX: "That amount is above the per-order limit.",
  BELOW_MIN: `Minimum order is ${MIN_INJ} INJ.`,
  BELOW_MIN_PAYOUT: `That sell is below the minimum payout. Please enter a larger INJ amount.`,
  ABOVE_MAX: `Maximum order is ${MAX_INJ} INJ.`,
  DAILY_LIMIT: "You've reached your daily NGN limit.",
  LIFETIME_LIMIT: "You've reached your lifetime NGN limit.",
  FROZEN:
    "Your account is paused because of a payment dispute. Contact support: t.me/tebasv2",
  CARD_HOLD: "Some of your INJ is still on hold from a card purchase.",
  BUY_DISABLED: "Buying is temporarily disabled. Please check back soon.",
  SELL_DISABLED: "Selling is temporarily disabled. Please check back soon.",
  QUOTE_EXPIRED: "That quote expired. Please start a new order.",
};

/**
 * Known OrderError messages → code. grammY conversations run errors escaped
 * from `conversation.external()` through structuredClone, which preserves
 * `message` but DROPS custom props like `code` and class identity, so on the
 * bot-side we can only recognize an error by its message. Keep this in sync
 * with every OrderError thrown in this file.
 */
const ORDER_ERROR_MESSAGES: Array<{ match: string; code: keyof typeof FRIENDLY_ORDER_ERRORS }> = [
  { match: "already have an open", code: "OPEN_ORDER" },
  { match: "Insufficient treasury", code: "INSUFFICIENT_TREASURY" },
  { match: "Insufficient NGN in treasury", code: "INSUFFICIENT_NGN" },
  { match: "NGN inventory unknown", code: "NGN_UNKNOWN" },
  { match: "INJ price feed unavailable", code: "PRICE_FEED" },
  { match: "exceeds maximum payout", code: "EXCEEDS_MAX" },
  { match: "exceeds maximum payable", code: "EXCEEDS_MAX" },
  { match: "Minimum order is", code: "BELOW_MIN" },
  { match: "Minimum sell payout is", code: "BELOW_MIN_PAYOUT" },
  { match: "Maximum order is", code: "ABOVE_MAX" },
  { match: "Daily NGN limit exceeded", code: "DAILY_LIMIT" },
  { match: "Lifetime NGN limit exceeded", code: "LIFETIME_LIMIT" },
  { match: "paused because of a payment dispute", code: "FROZEN" },
  { match: "still on hold", code: "CARD_HOLD" },
  { match: "card hold", code: "CARD_HOLD" },
  { match: "Buy is currently disabled", code: "BUY_DISABLED" },
  { match: "Sell is currently disabled", code: "SELL_DISABLED" },
  { match: "Quote has expired", code: "QUOTE_EXPIRED" },
];

/**
 * Enforce the per-order minimum (and MAX_INJ cap) in base units, so every
 * entry point (bot conversations, admin commands, future APIs) gets the same
 * validation and the same friendly error mapping.
 */
function assertAmountBounds(injHuman: string): void {
  const amountBase = BigInt(injHumanToBase(injHuman));
  const minBase = BigInt(injHumanToBase(MIN_INJ));
  if (amountBase < minBase) {
    throw new OrderError(
      `Minimum order is ${MIN_INJ} INJ`,
      "BELOW_MIN",
    );
  }
  const maxBase = BigInt(injHumanToBase(MAX_INJ));
  if (amountBase > maxBase) {
    throw new OrderError(
      `Maximum order is ${MAX_INJ} INJ`,
      "ABOVE_MAX",
    );
  }
}

export function friendlyOrderError(err: unknown): string {
  // NOTE: grammY conversations re-throw errors escaped from
  // `conversation.external()` as RECONSTRUCTED plain Error objects — the
  // OrderError class identity is lost, so we can't rely on instanceof.
  // Match on the machine-readable code first, then on known messages.
  const code = (err as { code?: string } | null)?.code;
  if (code === "FROZEN") {
    return (err as Error).message;
  }
  if (code && FRIENDLY_ORDER_ERRORS[code]) {
    return FRIENDLY_ORDER_ERRORS[code]!;
  }
  if (err instanceof OrderError) {
    return FRIENDLY_ORDER_ERRORS[err.code] ?? err.message;
  }
  // structuredClone (see ORDER_ERROR_MESSAGES) preserves `message` but drops
  // `code`, so fall back to matching on message text.
  const msg = (err as Error | null)?.message ?? "";
  for (const { match, code: mappedCode } of ORDER_ERROR_MESSAGES) {
    if (msg.includes(match)) {
      if (mappedCode === "FROZEN" || mappedCode === "CARD_HOLD") return msg;
      return FRIENDLY_ORDER_ERRORS[mappedCode]!;
    }
  }
  return "Something went wrong. Please try again.";
}

/** The user's most recent order that still counts as open (either type). */
export async function findLatestOpenOrder(userId: string) {
  return prisma.order.findFirst({
    where: {
      userId,
      OR: [
        { orderType: "BUY", status: { in: OPEN_BUY_STATUSES } },
        { orderType: "SELL", status: { in: OPEN_SELL_STATUSES } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * User-initiated cancellation. Releases whatever the order still holds:
 * BUY AWAITING_PAYMENT → INJ reservation + FLW link; SELL QUOTED/AWAITING_DEPOSIT
 * → NGN reservation. Terminal/in-flight processing orders cannot be cancelled.
 */
export async function cancelOrder(
  orderId: string,
  userId: string,
): Promise<{ cancelled: boolean; message: string }> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.userId !== userId) {
    throw new OrderError("Order not found", "NOT_FOUND");
  }

  if (["CANCELLED", "EXPIRED", "COMPLETED", "REFUNDED"].includes(order.status)) {
    return { cancelled: false, message: "That order is already closed." };
  }

  if (order.orderType === "BUY") {
    if (order.status === "QUOTED") {
      const claimed = await prisma.order.updateMany({
        where: { id: order.id, status: "QUOTED" },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new OrderError("Order state changed, try again.", "INVALID_STATUS");
      }
      return { cancelled: true, message: "Order cancelled. Nothing was reserved." };
    }

    if (order.status === "AWAITING_PAYMENT") {
      await prisma.$transaction(async (tx) => {
        // Same lock ordering as the payment-window sweeper.
        await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;

        const claimed = await tx.order.updateMany({
          where: { id: order.id, status: "AWAITING_PAYMENT" },
          data: { status: "CANCELLED", cancelledAt: new Date() },
        });
        if (claimed.count === 0) {
          throw new OrderError(
            "Payment was already detected for this order — it can no longer be cancelled.",
            "INVALID_STATUS",
          );
        }

        await postTx(
          tx,
          `buy_unreserve:${order.id}:cancel`,
          order.id,
          [
            { account: "TREASURY_INJ", asset: "INJ", amountBase: order.injAmountBase, direction: "debit" },
            { account: "TREASURY_INJ_RESERVED", asset: "INJ", amountBase: order.injAmountBase, direction: "credit" },
          ],
          "unreserve",
        );

        const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
        if (treasury) {
          const current = BigInt(treasury.reservedInjBase);
          const amount = BigInt(order.injAmountBase);
          await tx.treasuryState.update({
            where: { id: 1 },
            data: { reservedInjBase: (current > amount ? current - amount : 0n).toString() },
          });
        }
      });

      // Best-effort: kill the checkout link so it can't be paid after cancel.
      if (order.paymentLink) {
        const { disablePaymentLink } = await import("./flutterwave.js");
        await disablePaymentLink(order.paymentLink).catch(() => {});
      }
      return {
        cancelled: true,
        message: "Order cancelled and your reserved INJ was released.",
      };
    }

    throw new OrderError(
      "This order is already being processed and can no longer be cancelled.",
      "INVALID_STATUS",
    );
  }

  // SELL
  if (order.status === "QUOTED" || order.status === "AWAITING_DEPOSIT") {
    const payout = sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);
    const release = payout + FLW_PAYOUT_FEE_KOBO;
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({
        where: { id: order.id, status: { in: ["QUOTED", "AWAITING_DEPOSIT"] } },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new OrderError("Order state changed, try again.", "INVALID_STATUS");
      }
      const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
      if (treasury) {
        const current = treasury.reservedNgnKobo;
        await tx.treasuryState.update({
          where: { id: 1 },
          data: { reservedNgnKobo: current > release ? current - release : 0n },
        });
      }
    });
    return {
      cancelled: true,
      message:
        order.status === "AWAITING_DEPOSIT"
          ? "Order cancelled and NGN released. If you already sent the INJ deposit, contact support."
          : "Order cancelled and NGN released.",
    };
  }

  throw new OrderError(
    "This order can no longer be cancelled.",
    "INVALID_STATUS",
  );
}

export interface OrderView {
  orderId: string;
  publicId: string;
  orderType: "BUY" | "SELL";
  status: string;
  injAmountBase: string;
  /** Mirrors the stored `order.ngnAmountKobo`: BUY = total charged (gross + fee); SELL = gross INJ value. */
  ngnAmountKobo: string;
  feeKobo: string;
  /** Effective customer-facing total: BUY = ngnAmountKobo; SELL = ngnAmountKobo - feeKobo. */
  payableKobo: string;
  quoteExpiresAt: Date;
  paymentLink?: string;
  depositMemo?: string;
  treasuryAddress?: string;
  /** BUY only. False means the checkout will not offer card. */
  cardOffered?: boolean;
}

export async function createBuyQuote(
  userId: string,
  injHuman: string,
): Promise<OrderView> {
  const env = getEnv();
  if (!env.BUY_ENABLED) throw new OrderError("Buy is currently disabled", "BUY_DISABLED");

  // Validate the amount BEFORE touching the price feed (mirrors createSellQuote).
  const injAmountBase = injHumanToBase(injHuman);
  assertAmountBounds(injHuman);

  let snapshot;
  try {
    snapshot = await getSpot();
  } catch (err) {
    log.error({ err }, "Price feed unavailable for buy quote");
    throw new OrderError("INJ price feed unavailable", "PRICE_FEED");
  }

  const { ok, available } = await canBuyInj(injAmountBase);
  if (!ok) {
    throw new OrderError(
      `Insufficient treasury INJ. Available: ${available}`,
      "INSUFFICIENT_TREASURY",
    );
  }

  const { gross, fee, payable } = buyPayableKobo(
    injHuman,
    snapshot.injNgn,
    env.BUY_FEE_BPS,
  );

  if (payable > BigInt(env.MAX_PAYABLE_KOBO)) {
    throw new OrderError(
      `Order exceeds maximum payable amount of NGN ${koboToNgnString(BigInt(env.MAX_PAYABLE_KOBO))}`,
      "EXCEEDS_MAX",
    );
  }

  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const { freezeBlock } = await import("./risk.js");
  const frozenMessage = await freezeBlock(userId);
  if (frozenMessage) throw new OrderError(frozenMessage, "FROZEN");

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const dailyTotal = await prisma.order.aggregate({
    where: {
      userId,
      createdAt: { gte: today },
      orderType: "BUY",
      status: { notIn: ["CANCELLED", "EXPIRED"] },
    },
    _sum: { ngnAmountKobo: true },
  });

  const dailySum = (dailyTotal._sum.ngnAmountKobo ?? 0n) + payable;
  if (dailySum > BigInt(env.DAILY_USER_NGN_KOBO)) {
    throw new OrderError("Daily NGN limit exceeded", "DAILY_LIMIT");
  }

  const lifetimeTotal = await prisma.order.aggregate({
    where: {
      userId,
      orderType: "BUY",
      status: { notIn: ["CANCELLED", "EXPIRED"] },
    },
    _sum: { ngnAmountKobo: true },
  });
  const lifetimeSum = (lifetimeTotal._sum.ngnAmountKobo ?? 0n) + payable;
  if (lifetimeSum > BigInt(env.LIFETIME_USER_NGN_KOBO)) {
    throw new OrderError("Lifetime NGN limit exceeded", "LIFETIME_LIMIT");
  }

  const { resolveCardOffer } = await import("./card-access.js");
  const cardOffer = await resolveCardOffer(user, payable);

  const publicId = generatePublicId("BUY");
  const quoteExpiresAt = new Date(Date.now() + env.QUOTE_TTL_SEC * 1000);

  const order = await prisma.$transaction(async (tx) => {
    await assertNoOpenOrder(tx, userId, "BUY");

    const o = await tx.order.create({
      data: {
        publicId,
        orderType: "BUY",
        userId,
        status: "QUOTED",
        injAmountBase,
        // K20: for a BUY order ngnAmountKobo is the full customer charge
        // (gross + fee) — the exact amount sent to Flutterwave.
        ngnAmountKobo: payable,
        feeKobo: fee,
        injAddress: user.injAddress ?? "",
        quoteExpiresAt,
      },
    });

    await tx.quoteSnapshot.create({
      data: {
        orderId: o.id,
        source: "coingecko",
        injNgn: snapshot.injNgn,
        injUsd: snapshot.injUsd,
        priceUpdatedAt: snapshot.priceUpdatedAt,
        feeBps: env.BUY_FEE_BPS,
        injAmountBase,
        grossKobo: gross,
        feeKobo: fee,
        flwPayoutFeeKobo: 0n,
        payableOrPayoutKobo: payable,
        rawPayload: snapshot.rawPayload as any,
      },
    });

    return o;
  }).catch((err: any) => {
    // Backstop for the race the partial unique index guards: two concurrent
    // quotes pass the pre-check, one insert wins, the loser gets P2002.
    if (err?.code === P2002) {
      throw new OrderError(
        "You already have an open buy order. Complete, cancel, or let it expire before starting a new one.",
        "OPEN_ORDER",
      );
    }
    throw err;
  });

  return {
    orderId: order.id,
    publicId,
    orderType: "BUY",
    status: "QUOTED",
    injAmountBase,
    ngnAmountKobo: payable.toString(),
    feeKobo: fee.toString(),
    payableKobo: payable.toString(),
    quoteExpiresAt,
    cardOffered: cardOffer.cardAllowed,
  };
}

export async function acceptBuyQuote(orderId: string): Promise<{
  paymentLink: string;
  paymentWindowEndsAt: Date;
}> {
  const env = getEnv();

  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { user: true, quoteSnapshot: true },
  });

  if (order.status !== "QUOTED") {
    throw new OrderError("Order is not in QUOTED status", "INVALID_STATUS");
  }

  if (new Date() > order.quoteExpiresAt) {
    throw new OrderError("Quote has expired", "QUOTE_EXPIRED");
  }

  const { resolveCardOffer } = await import("./card-access.js");
  const { freezeBlock } = await import("./risk.js");
  const frozenMessage = await freezeBlock(order.userId);
  if (frozenMessage) throw new OrderError(frozenMessage, "FROZEN");
  const cardOffer = await resolveCardOffer(order.user, order.ngnAmountKobo);

  const paymentReference = generatePaymentReference(order.publicId);
  const injAmountBase = order.injAmountBase;
  // ngnAmountKobo already includes the platform fee for a BUY order.
  const payable = order.ngnAmountKobo;
  const paymentWindowEndsAt = new Date(
    Date.now() + env.PAYMENT_WINDOW_SEC * 1000,
  );

  await prisma.$transaction(async (tx) => {
    // Serialize concurrent accepts: lock the treasury row, re-read, re-check.
    // Prevents the lost-update race where two accepts read the same
    // reservedInjBase and one increment is silently dropped.
    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;

    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (!treasury) throw new Error("Treasury not found");

    const reserved = BigInt(treasury.reservedInjBase);
    const onchain = BigInt(treasury.onchainInjBase);
    const gasBuffer = BigInt(treasury.gasBufferInjBase);
    const available = onchain - reserved - gasBuffer;

    if (available < BigInt(injAmountBase)) {
      throw new OrderError("Insufficient treasury INJ", "INSUFFICIENT_TREASURY");
    }

    // CAS on order status: only transition QUOTED -> AWAITING_PAYMENT once,
    // so a double-tap cannot reserve INJ twice for the same order.
    const claimed = await tx.order.updateMany({
      where: { id: orderId, status: "QUOTED" },
      data: {
        status: "AWAITING_PAYMENT",
        paymentReference,
        paymentWindowEndsAt,
        awaitingPaymentAt: new Date(),
        cardAllowed: cardOffer.cardAllowed,
      },
    });
    if (claimed.count === 0) {
      throw new OrderError("Order is not in QUOTED status", "INVALID_STATUS");
    }

    // reserved_inj_base is a text column (INJ base units overflow BIGINT),
    // so the new value is computed in Node and written as a decimal string.
    // Prisma `increment` cannot be used on a String column.
    await tx.treasuryState.update({
      where: { id: 1 },
      data: { reservedInjBase: addBase(treasury.reservedInjBase, injAmountBase) },
    });

    // `{event}:{orderId}:{seq}` — a rollback to QUOTED lets the same order be
    // reserved again, so the book-tx id must be unique per cycle (ledger
    // idempotency_key is UNIQUE and would otherwise collide on the retry).
    const bookTxId = `buy_reserve:${order.id}:${randomUUID()}`;
    await postTx(tx, bookTxId, order.id, [
      {
        account: "TREASURY_INJ_RESERVED",
        asset: "INJ",
        amountBase: injAmountBase,
        direction: "debit",
      },
      {
        account: "TREASURY_INJ",
        asset: "INJ",
        amountBase: injAmountBase,
        direction: "credit",
      },
    ], "reserve");
  });

  const amountStr = koboToNgnString(payable);

  let flwResult: Awaited<ReturnType<typeof createPaymentLink>>;
  try {
    flwResult = await createPaymentLink({
      txRef: paymentReference,
      amount: amountStr,
      redirectUrl: `${env.PUBLIC_BASE_URL}/payments/callback`,
      paymentOptions: cardOffer.paymentOptions,
      customer: {
        email: cardOffer.cardAllowed
          ? order.user.email!
          : (order.user.email ?? "user@injara.app"),
        name: order.user.firstName ?? order.user.username ?? "User",
      },
      customizations: {
        title: "Injara",
        description: `Buy ${injBaseToHuman(injAmountBase)} INJ - ${order.publicId}`,
      },
      meta: { order_public_id: order.publicId },
      sessionDuration: 45,
    });
  } catch (err) {
    // K35: the INJ reservation was committed before this fallible network call.
    // Without compensation a provider outage strands treasury inventory in
    // AWAITING_PAYMENT for the full 45-minute payment window.
    log.error(
      { err, orderId, publicId: order.publicId },
      "FLW payment link creation failed; running buy-confirm compensation",
    );

    await bestEffortVerifyFlwReference(paymentReference);

    const { reverted, revertedTo } = await compensateFailedBuyLink(order);
    if (!reverted) {
      // A webhook or sweeper already advanced the order out of AWAITING_PAYMENT.
      // Do not unreserve here — that actor owns the reservation now.
      throw new OrderError(
        "Payment provider is unavailable, but this order is already being processed. Check your order status.",
        "FLW_LINK_FAILED",
      );
    }

    throw new OrderError(
      revertedTo === "QUOTED"
        ? "Payment provider is unavailable. Your INJ reservation was released — please confirm the quote again."
        : "Payment provider is unavailable and the quote has expired. No INJ remains reserved.",
      "FLW_LINK_FAILED",
    );
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { paymentLink: flwResult.link },
  });

  return { paymentLink: flwResult.link, paymentWindowEndsAt };
}

/**
 * Release an INJ reservation taken by a failed buy-confirm and roll the order
 * back to QUOTED when the quote lock is still valid, otherwise CANCELLED.
 * The status CAS guarantees a concurrently-confirmed payment is never
 * double-unreserved, and the unreserve posting + counter decrement commit
 * atomically so the ledger and `reserved_inj_base` stay in step.
 */
async function compensateFailedBuyLink(order: {
  id: string;
  injAmountBase: string;
  quoteExpiresAt: Date;
}): Promise<{ reverted: boolean; revertedTo: "QUOTED" | "CANCELLED" | null }> {
  const revertTo: "QUOTED" | "CANCELLED" =
    new Date() < order.quoteExpiresAt ? "QUOTED" : "CANCELLED";

  return prisma.$transaction(async (tx) => {
    // Same lock ordering as acceptBuyQuote and payment-window-sweeper so the
    // reservation counter is never mutated concurrently.
    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;

    const claimed = await tx.order.updateMany({
      where: { id: order.id, status: "AWAITING_PAYMENT" },
      data: {
        status: revertTo,
        paymentReference: null,
        paymentWindowEndsAt: null,
        awaitingPaymentAt: null,
        cardAllowed: false,
      },
    });

    if (claimed.count === 0) {
      return { reverted: false as const, revertedTo: null };
    }

    const bookTxId = `buy_unreserve:${order.id}:${randomUUID()}`;
    await postTx(
      tx,
      bookTxId,
      order.id,
      [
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
      ],
      "unreserve",
    );

    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (treasury) {
      const currentReserved = BigInt(treasury.reservedInjBase);
      const amount = BigInt(order.injAmountBase);
      if (currentReserved < amount) {
        log.warn(
          {
            orderId: order.id,
            reserved: currentReserved.toString(),
            amount: amount.toString(),
          },
          "reservedInjBase below expected value during compensation; clamping to zero",
        );
      }
      const newReserved = currentReserved > amount ? currentReserved - amount : 0n;
      await tx.treasuryState.update({
        where: { id: 1 },
        data: { reservedInjBase: newReserved.toString() },
      });
    }

    return { reverted: true as const, revertedTo: revertTo };
  });
}

/**
 * K35 best-effort: a create-link request that timed out may still have reached
 * Flutterwave, so verify the tx_ref for observability before releasing. A
 * verification failure must never block compensation.
 */
async function bestEffortVerifyFlwReference(txRef: string): Promise<void> {
  try {
    const verify = await verifyByReference(txRef);
    log.info(
      { txRef, status: verify?.data?.status },
      "FLW verify-by-reference after payment-link failure",
    );
  } catch (err) {
    log.warn({ err, txRef }, "FLW verify-by-reference failed during compensation");
  }
}

export async function createSellQuote(
  userId: string,
  injHuman: string,
  bankAccountId: string,
): Promise<OrderView> {
  const env = getEnv();
  if (!env.SELL_ENABLED) throw new OrderError("Sell is currently disabled", "SELL_DISABLED");

  // Validate the amount BEFORE touching the price feed, so user-input errors
  // (BELOW_MIN / ABOVE_MAX) still surface even when the feed is down.
  const injAmountBase = injHumanToBase(injHuman);
  assertAmountBounds(injHuman);

  // Redis/CoinGecko failures here used to escape as unmapped errors and show
  // the user a generic "something went wrong" for ANY amount.
  let snapshot;
  try {
    snapshot = await getSpot();
  } catch (err) {
    log.error({ err }, "Price feed unavailable for sell quote");
    throw new OrderError("INJ price feed unavailable", "PRICE_FEED");
  }

  let availableNgn: NgnKobo;
  try {
    availableNgn = await ngnAvailable();
  } catch (err) {
    if (err instanceof NgnInventoryUnknownError) {
      throw new OrderError("NGN inventory unknown - try later", "NGN_UNKNOWN");
    }
    throw err;
  }

  const { gross, fee, payout } = sellPayoutKobo(
    injHuman,
    snapshot.injNgn,
    env.SELL_FEE_BPS,
    FLW_PAYOUT_FEE_KOBO,
  );

  // NGN-denominated minimum: what the seller receives (net of platform and
  // FLW fees) must clear MIN_SELL_NGN_KOBO, so the bound holds no matter
  // where the INJ price trades. Env-tunable while testing.
  if (payout < BigInt(env.MIN_SELL_NGN_KOBO)) {
    throw new OrderError(
      `Minimum sell payout is NGN ${koboToNgnString(BigInt(env.MIN_SELL_NGN_KOBO))}`,
      "BELOW_MIN_PAYOUT",
    );
  }

  if (payout + FLW_PAYOUT_FEE_KOBO > availableNgn) {
    throw new OrderError("Insufficient NGN in treasury", "INSUFFICIENT_NGN");
  }

  if (payout > BigInt(env.MAX_PAYABLE_KOBO)) {
    throw new OrderError("Order exceeds maximum payout", "EXCEEDS_MAX");
  }

  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const { freezeBlock } = await import("./risk.js");
  const frozenMessage = await freezeBlock(userId);
  if (frozenMessage) throw new OrderError(frozenMessage, "FROZEN");

  const { cardHoldForUser } = await import("./card-hold.js");
  const hold = await cardHoldForUser(userId);
  if (hold.heldBase > 0n && user.injAddress) {
    const { getBankBalance } = await import("./injective.js");
    const { formatAvailableLine } = await import("../domain/chargeback.js");
    let balanceBase = "0";
    try {
      balanceBase = await getBankBalance(user.injAddress);
    } catch {
      throw new OrderError(
        "Could not check the card hold on your INJ. Try again shortly.",
        "CARD_HOLD",
      );
    }
    const available = BigInt(balanceBase) > hold.heldBase ? BigInt(balanceBase) - hold.heldBase : 0n;
    if (available < BigInt(injAmountBase)) {
      throw new OrderError(
        `That sell uses INJ that is still on hold. ${formatAvailableLine({
          balanceBase,
          heldBase: hold.heldBase,
          unlocksAt: hold.unlocksAt,
        })}`,
        "CARD_HOLD",
      );
    }
  }

  const publicId = generatePublicId("SELL");
  const depositMemo = generateDepositMemo(publicId);
  const quoteExpiresAt = new Date(Date.now() + env.QUOTE_TTL_SEC * 1000);

  const order = await prisma.$transaction(async (tx) => {
    await assertNoOpenOrder(tx, userId, "SELL");

    await tx.treasuryState.update({
      where: { id: 1 },
      data: {
        reservedNgnKobo: {
          increment: payout + FLW_PAYOUT_FEE_KOBO,
        },
      },
    });

    const o = await tx.order.create({
      data: {
        publicId,
        orderType: "SELL",
        userId,
        status: "QUOTED",
        injAmountBase,
        ngnAmountKobo: gross,
        feeKobo: fee,
        injAddress: user.injAddress ?? "",
        bankAccountId,
        quoteExpiresAt,
      },
    });

    await tx.quoteSnapshot.create({
      data: {
        orderId: o.id,
        source: "coingecko",
        injNgn: snapshot.injNgn,
        injUsd: snapshot.injUsd,
        priceUpdatedAt: snapshot.priceUpdatedAt,
        feeBps: env.SELL_FEE_BPS,
        injAmountBase,
        grossKobo: gross,
        feeKobo: fee,
        flwPayoutFeeKobo: FLW_PAYOUT_FEE_KOBO,
        payableOrPayoutKobo: payout,
        rawPayload: snapshot.rawPayload as any,
      },
    });

    return o;
  }).catch((err: any) => {
    // The transaction rolled back, so the NGN reservation above was undone;
    // map the unique-index race to a friendly error.
    if (err?.code === P2002) {
      throw new OrderError(
        "You already have an open sell order. Complete, cancel, or let it expire before starting a new one.",
        "OPEN_ORDER",
      );
    }
    throw err;
  });

  return {
    orderId: order.id,
    publicId,
    orderType: "SELL",
    status: "QUOTED",
    injAmountBase,
    ngnAmountKobo: gross.toString(),
    feeKobo: fee.toString(),
    payableKobo: payout.toString(),
    quoteExpiresAt,
    depositMemo,
    treasuryAddress: env.TREASURY_INJ_ADDRESS,
  };
}

export async function acceptSellQuote(orderId: string): Promise<{
  memo: string;
  treasuryAddress: string;
}> {
  const env = getEnv();
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
  });

  if (order.status !== "QUOTED") {
    throw new OrderError("Order is not in QUOTED status", "INVALID_STATUS");
  }
  if (new Date() > order.quoteExpiresAt) {
    throw new OrderError("Quote has expired", "QUOTE_EXPIRED");
  }

  const depositMemo = generateDepositMemo(order.publicId);
  const depositWindowEndsAt = new Date(
    Date.now() + env.DEPOSIT_WINDOW_SEC * 1000,
  );

  await prisma.order.update({
    where: { id: orderId },
    data: {
      status: "AWAITING_DEPOSIT",
      depositMemo,
      depositWindowEndsAt,
      awaitingDepositAt: new Date(),
    },
  });

  return { memo: depositMemo, treasuryAddress: env.TREASURY_INJ_ADDRESS };
}

export async function getOrder(
  publicId: string,
): Promise<OrderView | null> {
  const order = await prisma.order.findUnique({
    where: { publicId },
  });
  if (!order) return null;

  const payable =
    order.orderType === "BUY"
      ? order.ngnAmountKobo
      : sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);

  return {
    orderId: order.id,
    publicId: order.publicId,
    orderType: order.orderType,
    status: order.status,
    injAmountBase: order.injAmountBase,
    ngnAmountKobo: order.ngnAmountKobo.toString(),
    feeKobo: order.feeKobo.toString(),
    payableKobo: payable.toString(),
    quoteExpiresAt: order.quoteExpiresAt,
    paymentLink: order.paymentLink ?? undefined,
    depositMemo: order.depositMemo ?? undefined,
  };
}

export async function getUserOrders(
  userId: string,
  limit = 10,
): Promise<OrderView[]> {
  const orders = await prisma.order.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });

  return orders.map((o) => ({
    orderId: o.id,
    publicId: o.publicId,
    orderType: o.orderType,
    status: o.status,
    injAmountBase: o.injAmountBase,
    ngnAmountKobo: o.ngnAmountKobo.toString(),
    feeKobo: o.feeKobo.toString(),
    payableKobo:
      o.orderType === "BUY"
        ? o.ngnAmountKobo.toString()
        : sellPayoutFromOrder(o, FLW_PAYOUT_FEE_KOBO).toString(),
    quoteExpiresAt: o.quoteExpiresAt,
    paymentLink: o.paymentLink ?? undefined,
    depositMemo: o.depositMemo ?? undefined,
  }));
}
