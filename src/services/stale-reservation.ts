/**
 * Which treasury reservations are safe to give back.
 *
 * Naira is reserved as one number on the treasury row when a sell quote is
 * created. The quote sweeper only looks at orders still marked QUOTED, and
 * cancel/expiry subtract that number without storing "this quote still holds
 * X". After a quote is expired or cancelled — or after two of those
 * subtractions overwrite each other — the sweeper never visits that quote
 * again and the naira stays reserved.
 *
 * This planner is the safety rule for giving it back. It never touches an
 * order that has a deposit, a payout row, or a status that means a payout is
 * underway or still owed.
 */

export type ReservationAsset = "NGN" | "INJ";

/** Sell statuses that still account for reserved naira. */
export const SELL_LIVE_STATUSES = [
  "QUOTED",
  "AWAITING_DEPOSIT",
  "DEPOSIT_DETECTED",
  "DEPOSIT_CONFIRMED",
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
  "PAYOUT_FAILED",
  "DEPOSIT_MISMATCH",
  "MANUAL_REVIEW",
] as const;

/** Buy statuses that still account for reserved INJ. */
export const BUY_LIVE_STATUSES = [
  "AWAITING_PAYMENT",
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "TREASURY_SENDING",
  "SEND_FAILED",
  "MANUAL_REVIEW",
] as const;

/** A payout is in flight. Releasing would cancel money already on the way. */
const MID_PAYOUT_STATUSES = new Set(["PAYOUT_PENDING", "PAYOUT_PROCESSING"]);

/**
 * The customer already sent INJ, or a payout exists / failed and is still owed.
 * The reservation stays until that payout is settled or an operator forces it.
 */
const SELL_OWED_STATUSES = new Set([
  "DEPOSIT_CONFIRMED",
  "DEPOSIT_MISMATCH",
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
  "PAYOUT_FAILED",
  "MANUAL_REVIEW",
  "COMPLETED",
  "REFUNDED",
]);

/** Payment captured or INJ already being sent. Not a stale quote. */
const BUY_OWED_STATUSES = new Set([
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "TREASURY_SENDING",
  "SEND_FAILED",
  "MANUAL_REVIEW",
  "COMPLETED",
  "REFUNDED",
]);

const OPEN_SELL_STALE = new Set(["QUOTED", "AWAITING_DEPOSIT", "DEPOSIT_DETECTED"]);
const TERMINAL = new Set(["EXPIRED", "CANCELLED"]);
const REFERRAL_HOLD_STATUSES = new Set(["PENDING", "PROCESSING"]);

export interface ReservationOrder {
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
}

export interface PayoutSnap {
  orderId: string;
  status: string;
}

export interface ReferralHoldSnap {
  status: string;
  reservedKobo: bigint;
}

export interface StaleRelease {
  orderId: string;
  publicId: string;
  asset: ReservationAsset;
  /** Kobo for NGN, base units for INJ. */
  amount: bigint;
  status: string;
  /** `open` is still in a pre-deposit/pre-payment status. `terminal` already expired or was cancelled. */
  kind: "open" | "terminal";
  ageMinutes: number;
}

export interface StalePlan {
  releases: StaleRelease[];
  /** Reserved naira that no live hold explains and no safe order can take. */
  unexplainedNgnKobo: bigint;
  unexplainedInjBase: bigint;
  /** Naira spoken for by referral transfers that are still in flight. */
  referralHoldKobo: bigint;
}

/** Quote-time sell reservation: gross − platform fee (= payout + Flutterwave fee). */
export function sellHoldKobo(order: { ngnAmountKobo: bigint; feeKobo: bigint }): bigint {
  const hold = order.ngnAmountKobo - order.feeKobo;
  return hold > 0n ? hold : 0n;
}

export function planStaleReservationReleases(input: {
  now: Date;
  timeoutMinutes: number;
  reservedNgnKobo: bigint;
  reservedInjBase: bigint;
  orders: ReservationOrder[];
  payouts: PayoutSnap[];
  referralHolds: ReferralHoldSnap[];
  releasedOrderIds?: ReadonlySet<string>;
}): StalePlan {
  const released = input.releasedOrderIds ?? new Set<string>();
  const payoutByOrder = new Map(input.payouts.map((payout) => [payout.orderId, payout]));
  const referralHoldKobo = input.referralHolds.reduce(
    (sum, hold) =>
      REFERRAL_HOLD_STATUSES.has(hold.status) ? sum + (hold.reservedKobo > 0n ? hold.reservedKobo : 0n) : sum,
    0n,
  );

  const liveNgn = input.orders.reduce((sum, order) => {
    if (order.orderType !== "SELL" || !SELL_LIVE_STATUSES.includes(order.status as (typeof SELL_LIVE_STATUSES)[number])) {
      return sum;
    }
    return sum + sellHoldKobo(order);
  }, 0n);
  let injUnreadable = false;
  const liveInj = input.orders.reduce((sum, order) => {
    if (order.orderType !== "BUY" || !BUY_LIVE_STATUSES.includes(order.status as (typeof BUY_LIVE_STATUSES)[number])) {
      return sum;
    }
    const inj = parseInjBase(order.injAmountBase);
    if (inj == null) {
      injUnreadable = true;
      return sum;
    }
    return sum + inj;
  }, 0n);

  let unexplainedNgn = leftover(input.reservedNgnKobo, liveNgn + referralHoldKobo);
  // An unreadable open buy means we do not know the floor. Do not give INJ back.
  let unexplainedInj = injUnreadable ? 0n : leftover(input.reservedInjBase, liveInj);

  const open: StaleRelease[] = [];
  const terminal: StaleRelease[] = [];

  for (const order of input.orders) {
    const decided = decideRelease({
      now: input.now,
      timeoutMinutes: input.timeoutMinutes,
      order,
      payout: payoutByOrder.get(order.id) ?? null,
      alreadyReleased: released.has(order.id),
      unexplainedNgnKobo: unexplainedNgn,
      unexplainedInjBase: unexplainedInj,
    });
    if (!decided) continue;
    if (decided.kind === "open") open.push(decided);
    else terminal.push(decided);
  }

  // Oldest terminal quote first. Whole holds are taken while they fit. The
  // next one may be partial so the unexplained remainder is actually returned
  // instead of being left behind because no single quote matches it.
  terminal.sort((a, b) => b.ageMinutes - a.ageMinutes || a.publicId.localeCompare(b.publicId));

  const fitted: StaleRelease[] = [];
  for (const item of terminal) {
    const room = item.asset === "NGN" ? unexplainedNgn : unexplainedInj;
    if (room <= 0n) continue;
    const amount = item.amount > room ? room : item.amount;
    fitted.push({ ...item, amount });
    if (item.asset === "NGN") unexplainedNgn -= amount;
    else unexplainedInj -= amount;
  }

  return {
    releases: [...open, ...fitted],
    unexplainedNgnKobo: unexplainedNgn,
    unexplainedInjBase: unexplainedInj,
    referralHoldKobo,
  };
}

/**
 * Re-check one order at the moment of release. Terminal sells and buys are
 * capped by the unexplained remainder so a quote the sweeper already returned
 * cannot be subtracted a second time.
 */
export function decideRelease(input: {
  now: Date;
  timeoutMinutes: number;
  order: ReservationOrder;
  payout: { status: string } | null;
  alreadyReleased: boolean;
  unexplainedNgnKobo: bigint;
  unexplainedInjBase: bigint;
}): StaleRelease | null {
  if (input.timeoutMinutes < 0) return null;
  if (input.alreadyReleased) return null;
  if (!oldEnough(input.order, input.now, input.timeoutMinutes)) return null;

  if (input.order.orderType === "SELL") {
    return decideSell(input);
  }
  if (input.order.orderType === "BUY") {
    return decideBuy(input);
  }
  return null;
}

function decideSell(input: {
  now: Date;
  order: ReservationOrder;
  payout: { status: string } | null;
  unexplainedNgnKobo: bigint;
}): StaleRelease | null {
  const { order, payout } = input;
  if (payout) return null;
  if (MID_PAYOUT_STATUSES.has(order.status) || SELL_OWED_STATUSES.has(order.status)) return null;
  if (hasInjDeposit(order) !== 0n) return null;

  const amount = sellHoldKobo(order);
  if (amount <= 0n) return null;

  const ageMinutes = ageOf(order, input.now);
  if (OPEN_SELL_STALE.has(order.status)) {
    if (!sellWindowClosed(order, input.now)) return null;
    return { orderId: order.id, publicId: order.publicId, asset: "NGN", amount, status: order.status, kind: "open", ageMinutes };
  }

  if (!TERMINAL.has(order.status)) return null;
  if (input.unexplainedNgnKobo <= 0n) return null;
  return { orderId: order.id, publicId: order.publicId, asset: "NGN", amount, status: order.status, kind: "terminal", ageMinutes };
}

function decideBuy(input: {
  now: Date;
  order: ReservationOrder;
  unexplainedInjBase: bigint;
}): StaleRelease | null {
  const { order } = input;
  if (order.flwTransactionId) return null;
  if (BUY_OWED_STATUSES.has(order.status)) return null;

  const amount = injHoldBase(order);
  if (amount <= 0n) return null;
  const ageMinutes = ageOf(order, input.now);

  if (order.status === "AWAITING_PAYMENT") {
    if (!buyWindowClosed(order, input.now)) return null;
    return { orderId: order.id, publicId: order.publicId, asset: "INJ", amount, status: order.status, kind: "open", ageMinutes };
  }

  // A buy quote never reserves INJ. Only a payment window means the accept
  // path took a reservation that a later expire/cancel may have dropped.
  if (!TERMINAL.has(order.status) || !order.paymentWindowEndsAt) return null;
  if (input.unexplainedInjBase <= 0n) return null;
  return { orderId: order.id, publicId: order.publicId, asset: "INJ", amount, status: order.status, kind: "terminal", ageMinutes };
}

function sellWindowClosed(order: ReservationOrder, now: Date): boolean {
  if (order.status === "QUOTED") return !!order.quoteExpiresAt && order.quoteExpiresAt <= now;
  if (order.status === "AWAITING_DEPOSIT" || order.status === "DEPOSIT_DETECTED") {
    return !order.depositWindowEndsAt || order.depositWindowEndsAt <= now;
  }
  return false;
}

function buyWindowClosed(order: ReservationOrder, now: Date): boolean {
  return !order.paymentWindowEndsAt || order.paymentWindowEndsAt <= now;
}

/** 0 when there is no deposit, null when the field is unreadable (do not release). */
function hasInjDeposit(order: ReservationOrder): bigint | null {
  if (order.depositInjBase == null || order.depositInjBase === "") return 0n;
  if (!/^\d+$/.test(order.depositInjBase)) return null;
  return BigInt(order.depositInjBase);
}

function injHoldBase(order: ReservationOrder): bigint {
  return parseInjBase(order.injAmountBase) ?? 0n;
}

function parseInjBase(raw: string): bigint | null {
  if (!/^\d+$/.test(raw)) return null;
  return BigInt(raw);
}

function oldEnough(order: ReservationOrder, now: Date, timeoutMinutes: number): boolean {
  return now.getTime() - order.quotedAt.getTime() >= timeoutMinutes * 60_000;
}

function ageOf(order: ReservationOrder, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - order.quotedAt.getTime()) / 60_000));
}

function leftover(reserved: bigint, live: bigint): bigint {
  if (reserved <= 0n) return 0n;
  return reserved > live ? reserved - live : 0n;
}
