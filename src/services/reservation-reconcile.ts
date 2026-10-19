/**
 * What the shared reservation counters should be.
 *
 * Naira and INJ are each one number on the treasury row. Expired and
 * cancelled quotes do not hold that number anymore — the release is a
 * subtraction that can be skipped — so the counter can stay high after every
 * quote is already closed. The safe repair is to add up what open orders
 * still need and set the counter to that sum. Never lower it past that sum.
 *
 * Counted, because the code still treats them as holding funds:
 *   SELL from QUOTED through a payout that has not been paid
 *     (including a payout that is in flight or failed and still owed)
 *   BUY from the moment INJ is reserved at accept until the send finishes
 *   Referral transfers that are still PENDING or PROCESSING
 * Not counted: EXPIRED, CANCELLED, COMPLETED, REFUNDED, a buy that is only
 * quoted (INJ is reserved at accept), and a referral transfer that already
 * settled.
 */

import { BUY_LIVE_STATUSES, SELL_LIVE_STATUSES, sellHoldKobo } from "./stale-reservation.js";

const REFERRAL_HOLD_STATUSES = new Set(["PENDING", "PROCESSING"]);

export interface ReconcileOrder {
  orderType: "BUY" | "SELL";
  status: string;
  ngnAmountKobo: bigint;
  feeKobo: bigint;
  injAmountBase: string;
}

export interface ReconcileReferral {
  status: string;
  reservedKobo: bigint;
}

export interface ReservationTarget {
  ngnKobo: bigint;
  injBase: bigint;
  sellCount: number;
  buyCount: number;
  referralCount: number;
  /** An open buy has an INJ amount we cannot read. Do not lower reserved INJ. */
  injUnreadable: boolean;
}

export interface ReservationDrift {
  currentNgnKobo: bigint;
  currentInjBase: bigint;
  target: ReservationTarget;
  /** Positive: the counter is above what open orders need. */
  driftNgnKobo: bigint;
  driftInjBase: bigint;
}

export function computeReservationTarget(input: {
  orders: ReconcileOrder[];
  referrals: ReconcileReferral[];
}): ReservationTarget {
  let ngnKobo = 0n;
  let injBase = 0n;
  let sellCount = 0;
  let buyCount = 0;
  let injUnreadable = false;

  for (const order of input.orders) {
    if (order.orderType === "SELL" && isSellHold(order.status)) {
      ngnKobo += sellHoldKobo(order);
      sellCount += 1;
      continue;
    }
    if (order.orderType === "BUY" && isBuyHold(order.status)) {
      const inj = injHold(order.injAmountBase);
      if (inj == null) {
        injUnreadable = true;
      } else {
        injBase += inj;
      }
      buyCount += 1;
    }
  }

  let referralCount = 0;
  for (const referral of input.referrals) {
    if (!REFERRAL_HOLD_STATUSES.has(referral.status)) continue;
    if (referral.reservedKobo > 0n) ngnKobo += referral.reservedKobo;
    referralCount += 1;
  }

  return { ngnKobo, injBase, sellCount, buyCount, referralCount, injUnreadable };
}

export function reservationDrift(input: {
  currentNgnKobo: bigint;
  currentInjBase: bigint;
  orders: ReconcileOrder[];
  referrals: ReconcileReferral[];
}): ReservationDrift {
  const target = computeReservationTarget(input);
  return {
    currentNgnKobo: input.currentNgnKobo > 0n ? input.currentNgnKobo : 0n,
    currentInjBase: input.currentInjBase > 0n ? input.currentInjBase : 0n,
    target,
    driftNgnKobo: input.currentNgnKobo - target.ngnKobo,
    driftInjBase: input.currentInjBase - target.injBase,
  };
}

/**
 * The value to write. When the open-order sum is trustworthy this is that
 * sum, whether the counter was too high or too low. When an INJ amount
 * cannot be read, reserved INJ is never lowered.
 */
export function nextReservedAmount(current: bigint, target: bigint, trustworthy: boolean): bigint {
  const floor = target > 0n ? target : 0n;
  const now = current > 0n ? current : 0n;
  if (!trustworthy) return now > floor ? now : floor;
  return floor;
}

function isSellHold(status: string): boolean {
  return (SELL_LIVE_STATUSES as readonly string[]).includes(status);
}

function isBuyHold(status: string): boolean {
  return (BUY_LIVE_STATUSES as readonly string[]).includes(status);
}

function injHold(raw: string): bigint | null {
  if (!/^\d+$/.test(raw)) return null;
  return BigInt(raw);
}
