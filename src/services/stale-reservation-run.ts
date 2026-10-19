import { prisma } from "../db/prisma.js";
import type { PrismaTransactionClient } from "../db/tx.js";
import { getEnv } from "../config/env.js";
import { injBaseToHuman, koboToNgnString } from "../domain/money.js";
import { postTx } from "./ledger.js";
import { notifyAdmin } from "./notifications.js";
import { childLogger } from "../utils/logger.js";
import {
  BUY_LIVE_STATUSES,
  SELL_LIVE_STATUSES,
  decideRelease,
  planStaleReservationReleases,
  sellHoldKobo,
  type ReservationOrder,
  type StalePlan,
  type StaleRelease,
} from "./stale-reservation.js";

const log = childLogger({ service: "stale-reservation" });

export const RESERVATION_RELEASED_ACTION = "reservation_released";

const ORDER_SELECT = {
  id: true,
  publicId: true,
  orderType: true,
  status: true,
  ngnAmountKobo: true,
  feeKobo: true,
  injAmountBase: true,
  depositInjBase: true,
  quoteExpiresAt: true,
  depositWindowEndsAt: true,
  paymentWindowEndsAt: true,
  quotedAt: true,
  flwTransactionId: true,
  paymentLink: true,
} as const;

type OrderRow = {
  id: string;
  publicId: string;
  orderType: "BUY" | "SELL";
  status: string;
  ngnAmountKobo: bigint;
  feeKobo: bigint;
  injAmountBase: string;
  depositInjBase: string | null;
  quoteExpiresAt: Date | null;
  depositWindowEndsAt: Date | null;
  paymentWindowEndsAt: Date | null;
  quotedAt: Date;
  flwTransactionId: string | null;
  paymentLink: string | null;
};

function emptyPlan(): StalePlan {
  return {
    releases: [],
    unexplainedNgnKobo: 0n,
    unexplainedInjBase: 0n,
    referralHoldKobo: 0n,
  };
}

function toReservationOrder(order: OrderRow): ReservationOrder {
  return {
    id: order.id,
    publicId: order.publicId,
    orderType: order.orderType,
    status: order.status,
    ngnAmountKobo: order.ngnAmountKobo,
    feeKobo: order.feeKobo,
    injAmountBase: order.injAmountBase,
    depositInjBase: order.depositInjBase,
    quoteExpiresAt: order.quoteExpiresAt,
    depositWindowEndsAt: order.depositWindowEndsAt,
    paymentWindowEndsAt: order.paymentWindowEndsAt,
    quotedAt: order.quotedAt,
    flwTransactionId: order.flwTransactionId,
  };
}

/** How many terminal quotes to read per pass while covering unexplained drift. */
const TERMINAL_PAGE = 100;
/** Stop scanning so a huge history cannot stall the worker. */
const TERMINAL_SCAN_CAP = 2_000;

async function buildPlan(now: Date, timeoutMinutes: number): Promise<StalePlan> {
  const cutoff = new Date(now.getTime() - timeoutMinutes * 60_000);
  const [treasury, holding, referralHolds] = await Promise.all([
    prisma.treasuryState.findUnique({ where: { id: 1 } }),
    prisma.order.findMany({
      where: {
        OR: [
          { orderType: "SELL", status: { in: [...SELL_LIVE_STATUSES] } },
          { orderType: "BUY", status: { in: [...BUY_LIVE_STATUSES] } },
        ],
      },
      select: ORDER_SELECT,
      take: 500,
    }),
    prisma.referralWithdrawal.findMany({
      where: { status: { in: ["PENDING", "PROCESSING"] } },
      select: { status: true, reservedKobo: true },
    }),
  ]);

  const reservedNgnKobo = treasury?.reservedNgnKobo ?? 0n;
  const reservedInjBase = BigInt(
    treasury?.reservedInjBase && /^\d+$/.test(treasury.reservedInjBase) ? treasury.reservedInjBase : "0",
  );

  // Live holds explain part of the counter. What is left is the budget for
  // expired/cancelled quotes. Open quotes are inside that live sum, so they
  // do not reduce it.
  const preliminary = planStaleReservationReleases({
    now,
    timeoutMinutes,
    reservedNgnKobo,
    reservedInjBase,
    orders: holding.map(toReservationOrder),
    payouts: [],
    referralHolds,
  });

  if (holding.length === 500) {
    log.warn("Live reservation scan hit 500 orders; the release is still capped to the real drift");
  }

  const [terminalSells, terminalBuys] = await Promise.all([
    pageTerminalOrders({
      orderType: "SELL",
      cutoff,
      budget: preliminary.unexplainedNgnKobo,
    }),
    pageTerminalOrders({
      orderType: "BUY",
      cutoff,
      budget: preliminary.unexplainedInjBase,
    }),
  ]);

  const orders = dedupeOrders([...holding, ...terminalSells, ...terminalBuys]);
  const ids = orders.map((order) => order.id);
  const payouts = ids.length === 0
    ? []
    : await prisma.payout.findMany({
        where: { orderId: { in: ids } },
        select: { orderId: true, status: true },
      });
  const marks = ids.length === 0
    ? []
    : await prisma.auditLog.findMany({
        where: {
          action: RESERVATION_RELEASED_ACTION,
          entityType: "order",
          entityId: { in: ids },
        },
        select: { entityId: true },
      });

  return planStaleReservationReleases({
    now,
    timeoutMinutes,
    reservedNgnKobo,
    reservedInjBase,
    orders: orders.map(toReservationOrder),
    payouts,
    referralHolds,
    releasedOrderIds: new Set(marks.map((mark) => mark.entityId)),
  });
}

/**
 * Oldest expired/cancelled quotes first, skipping ones that already have a
 * payout, a deposit, or a release mark. A single page of the oldest quotes
 * is not enough: those were often released correctly, and the naira that is
 * still stuck belongs to a later quote. Keep reading until their holds cover
 * the unexplained amount.
 */
async function pageTerminalOrders(input: {
  orderType: "BUY" | "SELL";
  cutoff: Date;
  budget: bigint;
}): Promise<OrderRow[]> {
  if (input.budget <= 0n) return [];

  const collected: OrderRow[] = [];
  const seen = new Set<string>();
  let covered = 0n;
  let skip = 0;

  while (skip < TERMINAL_SCAN_CAP && covered < input.budget) {
    const rows = await prisma.order.findMany({
      where: {
        orderType: input.orderType,
        status: { in: ["EXPIRED", "CANCELLED"] },
        quotedAt: { lte: input.cutoff },
        ...(input.orderType === "BUY" ? { paymentWindowEndsAt: { not: null } } : {}),
      },
      select: ORDER_SELECT,
      orderBy: [{ quotedAt: "asc" }, { id: "asc" }],
      skip,
      take: TERMINAL_PAGE,
    });
    if (rows.length === 0) break;

    const fresh: OrderRow[] = [];
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      fresh.push(row);
    }
    skip += rows.length;
    if (fresh.length === 0) break;

    const ids = fresh.map((row) => row.id);
    const [payouts, marks] = await Promise.all([
      prisma.payout.findMany({
        where: { orderId: { in: ids } },
        select: { orderId: true },
      }),
      prisma.auditLog.findMany({
        where: {
          action: RESERVATION_RELEASED_ACTION,
          entityType: "order",
          entityId: { in: ids },
        },
        select: { entityId: true },
      }),
    ]);
    const blocked = new Set<string>([
      ...payouts.map((payout) => payout.orderId),
      ...marks.map((mark) => mark.entityId),
    ]);

    for (const row of fresh) {
      if (blocked.has(row.id)) continue;
      if (input.orderType === "SELL" ? sellHasDeposit(row) : row.flwTransactionId != null) continue;
      const hold = input.orderType === "SELL" ? sellHoldKobo(row) : injHoldBase(row);
      if (hold <= 0n) continue;
      collected.push(row);
      covered += hold;
      if (covered >= input.budget) break;
    }

    if (rows.length < TERMINAL_PAGE) break;
  }

  if (covered < input.budget && skip >= TERMINAL_SCAN_CAP) {
    log.warn(
      {
        orderType: input.orderType,
        scanned: skip,
        budget: input.budget.toString(),
        covered: covered.toString(),
      },
      "Stopped scanning terminal quotes before the unexplained reservation was covered",
    );
  }

  return collected;
}

function sellHasDeposit(order: OrderRow): boolean {
  if (order.depositInjBase == null || order.depositInjBase === "" || order.depositInjBase === "0") {
    return false;
  }
  if (!/^\d+$/.test(order.depositInjBase)) return true;
  return BigInt(order.depositInjBase) > 0n;
}

function injHoldBase(order: OrderRow): bigint {
  return /^\d+$/.test(order.injAmountBase) ? BigInt(order.injAmountBase) : 0n;
}

export async function previewStaleReservations(now = new Date()): Promise<{
  plan: StalePlan;
  timeoutMinutes: number;
}> {
  const timeoutMinutes = getEnv().STALE_RESERVATION_RELEASE_MIN;
  if (timeoutMinutes < 0) return { plan: emptyPlan(), timeoutMinutes };
  return { plan: await buildPlan(now, timeoutMinutes), timeoutMinutes };
}

export async function sweepStaleReservations(options?: {
  now?: Date;
  notify?: (message: string) => Promise<void>;
}): Promise<StalePlan> {
  const timeoutMinutes = getEnv().STALE_RESERVATION_RELEASE_MIN;
  const now = options?.now ?? new Date();
  if (timeoutMinutes < 0) return emptyPlan();

  const plan = await buildPlan(now, timeoutMinutes);
  const released: StaleRelease[] = [];
  for (const item of plan.releases) {
    try {
      const done = await releaseOne(item, now, timeoutMinutes);
      if (done) released.push(done.release);
      if (done?.paymentLink) {
        const { disablePaymentLink } = await import("./flutterwave.js");
        await disablePaymentLink(done.paymentLink).catch((err) => {
          log.warn({ err, publicId: done.release.publicId }, "Failed to disable payment link after stale release");
        });
      }
    } catch (err) {
      log.error({ err, publicId: item.publicId }, "Stale reservation release failed");
    }
  }

  if (released.length > 0) {
    for (const item of released) {
      log.info(
        {
          publicId: item.publicId,
          orderId: item.orderId,
          asset: item.asset,
          amount: item.amount.toString(),
          status: item.status,
        },
        "Released stale reservation",
      );
    }
    const notify = options?.notify ?? notifyAdmin;
    await notify(formatReleased(released)).catch((err) => {
      log.error({ err }, "Stale reservation alert failed");
    });
  } else if (plan.unexplainedNgnKobo > 0n || plan.unexplainedInjBase > 0n) {
    log.warn(
      {
        unexplainedNgnKobo: plan.unexplainedNgnKobo.toString(),
        unexplainedInjBase: plan.unexplainedInjBase.toString(),
      },
      "Reserved funds are not explained by a quote that is safe to release",
    );
  }

  return { ...plan, releases: released };
}

function formatReleased(releases: StaleRelease[]): string {
  const lines = releases.map((item) => `${item.publicId} | ${item.status} | ${formatAmount(item)}`);
  return [
    "Released stale treasury reservations",
    "",
    ...lines,
    "",
    "These orders had no deposit and no payout. Orders mid-payout were left alone.",
  ].join("\n");
}

export function formatAmount(item: Pick<StaleRelease, "asset" | "amount">): string {
  return item.asset === "NGN"
    ? `NGN ${koboToNgnString(item.amount)}`
    : `${injBaseToHuman(item.amount.toString())} INJ`;
}

async function releaseOne(
  item: StaleRelease,
  now: Date,
  timeoutMinutes: number,
): Promise<{ release: StaleRelease; paymentLink: string | null } | null> {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: item.orderId } });
    if (!order) return null;

    const payout = await tx.payout.findUnique({
      where: { orderId: order.id },
      select: { status: true },
    });
    const marked = await tx.auditLog.findFirst({
      where: {
        action: RESERVATION_RELEASED_ACTION,
        entityType: "order",
        entityId: order.id,
      },
      select: { id: true },
    });

    let unexplainedNgn = 0n;
    let unexplainedInj = 0n;
    if (item.kind === "terminal") {
      await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
      const drift = await readUnexplained(tx);
      unexplainedNgn = drift.ngn;
      unexplainedInj = drift.inj;
    }

    const decision = decideRelease({
      now,
      timeoutMinutes,
      order: toReservationOrder(order),
      payout,
      alreadyReleased: marked != null,
      unexplainedNgnKobo: unexplainedNgn,
      unexplainedInjBase: unexplainedInj,
    });
    if (!decision || decision.asset !== item.asset) return null;

    let amount = decision.amount;
    if (decision.kind === "terminal") {
      const room = decision.asset === "NGN" ? unexplainedNgn : unexplainedInj;
      if (room <= 0n) return null;
      if (amount > room) amount = room;
    }
    if (amount <= 0n) return null;

    if (decision.kind === "open") {
      const claimed = await tx.order.updateMany({
        where: { id: order.id, status: order.status },
        data: {
          status: "EXPIRED",
          failureReason: `Stale reservation released (was ${order.status})`,
        },
      });
      if (claimed.count === 0) return null;
      await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    }

    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (!treasury) {
      throw new Error("Treasury row missing during stale release");
    }

    const releasedAmount = decision.asset === "NGN"
      ? await decrementNgn(tx, treasury.reservedNgnKobo, amount)
      : await decrementInj(tx, treasury.reservedInjBase, amount);
    if (releasedAmount <= 0n) return null;

    if (decision.asset === "INJ" && decision.kind === "open") {
      await postTx(
        tx,
        `buy_unreserve:${order.id}:stale`,
        order.id,
        [
          { account: "TREASURY_INJ", asset: "INJ", amountBase: releasedAmount.toString(), direction: "debit" },
          { account: "TREASURY_INJ_RESERVED", asset: "INJ", amountBase: releasedAmount.toString(), direction: "credit" },
        ],
        "unreserve",
      );
    }

    await tx.auditLog.create({
      data: {
        actorType: "worker",
        action: RESERVATION_RELEASED_ACTION,
        entityType: "order",
        entityId: order.id,
        after: {
          asset: decision.asset,
          amount: releasedAmount.toString(),
          publicId: order.publicId,
          fromStatus: order.status,
        },
      },
    });

    return {
      release: { ...decision, amount: releasedAmount },
      paymentLink: order.paymentLink,
    };
  });
}

async function decrementNgn(
  tx: PrismaTransactionClient,
  current: bigint,
  amount: bigint,
): Promise<bigint> {
  const released = amount > current ? (current > 0n ? current : 0n) : amount;
  if (released <= 0n) return 0n;
  await tx.treasuryState.update({
    where: { id: 1 },
    data: { reservedNgnKobo: current - released },
  });
  return released;
}

async function decrementInj(
  tx: PrismaTransactionClient,
  currentRaw: string,
  amount: bigint,
): Promise<bigint> {
  const current = /^\d+$/.test(currentRaw) ? BigInt(currentRaw) : 0n;
  const released = amount > current ? current : amount;
  if (released <= 0n) return 0n;
  await tx.treasuryState.update({
    where: { id: 1 },
    data: { reservedInjBase: (current - released).toString() },
  });
  return released;
}

async function readUnexplained(tx: PrismaTransactionClient): Promise<{ ngn: bigint; inj: bigint }> {
  const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
  const live = await tx.order.findMany({
    where: {
      OR: [
        { orderType: "SELL", status: { in: [...SELL_LIVE_STATUSES] } },
        { orderType: "BUY", status: { in: [...BUY_LIVE_STATUSES] } },
      ],
    },
    select: {
      orderType: true,
      status: true,
      ngnAmountKobo: true,
      feeKobo: true,
      injAmountBase: true,
    },
  });
  const referrals = await tx.referralWithdrawal.findMany({
    where: { status: { in: ["PENDING", "PROCESSING"] } },
    select: { reservedKobo: true },
  });

  let liveNgn = 0n;
  let liveInj = 0n;
  let injUnreadable = false;
  for (const order of live) {
    if (order.orderType === "SELL") {
      liveNgn += sellHoldKobo(order);
      continue;
    }
    if (!/^\d+$/.test(order.injAmountBase)) {
      injUnreadable = true;
      continue;
    }
    liveInj += BigInt(order.injAmountBase);
  }
  for (const referral of referrals) {
    if (referral.reservedKobo > 0n) liveNgn += referral.reservedKobo;
  }

  const reservedNgn = treasury?.reservedNgnKobo ?? 0n;
  const reservedInj = treasury && /^\d+$/.test(treasury.reservedInjBase) ? BigInt(treasury.reservedInjBase) : 0n;
  return {
    ngn: reservedNgn > liveNgn ? reservedNgn - liveNgn : 0n,
    // Same rule as reconcile: an unreadable open buy is not a license to lower INJ.
    inj: injUnreadable ? 0n : reservedInj > liveInj ? reservedInj - liveInj : 0n,
  };
}

function dedupeOrders(orders: OrderRow[]): OrderRow[] {
  const seen = new Set<string>();
  const unique: OrderRow[] = [];
  for (const order of orders) {
    if (seen.has(order.id)) continue;
    seen.add(order.id);
    unique.push(order);
  }
  return unique;
}
