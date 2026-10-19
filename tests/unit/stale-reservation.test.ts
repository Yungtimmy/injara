import { describe, expect, it } from "vitest";
import {
  planStaleReservationReleases,
  type PayoutSnap,
  type ReferralHoldSnap,
  type ReservationOrder,
} from "../../src/services/stale-reservation.js";

const NOW = new Date("2026-10-19T09:23:00.000Z");
const TIMEOUT = 30;

function ago(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000);
}

function ahead(minutes: number): Date {
  return new Date(NOW.getTime() + minutes * 60_000);
}

function sell(overrides: Partial<ReservationOrder> = {}): ReservationOrder {
  return {
    id: "sell-1",
    publicId: "SELL-1",
    orderType: "SELL",
    status: "EXPIRED",
    ngnAmountKobo: 980_000n,
    feeKobo: 0n,
    injAmountBase: "1000000000000000000",
    depositInjBase: "0",
    quoteExpiresAt: ago(50),
    depositWindowEndsAt: ago(40),
    paymentWindowEndsAt: null,
    quotedAt: ago(60),
    flwTransactionId: null,
    ...overrides,
  };
}

function buy(overrides: Partial<ReservationOrder> = {}): ReservationOrder {
  return {
    id: "buy-1",
    publicId: "BUY-1",
    orderType: "BUY",
    status: "AWAITING_PAYMENT",
    ngnAmountKobo: 500_000n,
    feeKobo: 10_000n,
    injAmountBase: "2000000000000000000",
    depositInjBase: "0",
    quoteExpiresAt: ago(50),
    depositWindowEndsAt: null,
    paymentWindowEndsAt: ago(10),
    quotedAt: ago(60),
    flwTransactionId: null,
    ...overrides,
  };
}

function plan(args: {
  orders?: ReservationOrder[];
  payouts?: PayoutSnap[];
  referralHolds?: ReferralHoldSnap[];
  reservedNgnKobo?: bigint;
  reservedInjBase?: bigint;
  releasedOrderIds?: string[];
  timeoutMinutes?: number;
}) {
  return planStaleReservationReleases({
    now: NOW,
    timeoutMinutes: args.timeoutMinutes ?? TIMEOUT,
    reservedNgnKobo: args.reservedNgnKobo ?? 0n,
    reservedInjBase: args.reservedInjBase ?? 0n,
    orders: args.orders ?? [],
    payouts: args.payouts ?? [],
    referralHolds: args.referralHolds ?? [],
    releasedOrderIds: new Set(args.releasedOrderIds ?? []),
  });
}

describe("stale reservation safety rules", () => {
  it("releases an expired sell quote with no deposit and no payout, up to the unexplained naira", () => {
    const result = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell()],
    });

    expect(result.releases).toEqual([
      expect.objectContaining({
        publicId: "SELL-1",
        asset: "NGN",
        amount: 980_000n,
        kind: "terminal",
      }),
    ]);
    expect(result.unexplainedNgnKobo).toBe(0n);
  });

  it("does not release a quote that is still inside its window or younger than the timeout", () => {
    const liveQuote = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell({ status: "QUOTED", quoteExpiresAt: ahead(2), quotedAt: ago(60) })],
    });
    expect(liveQuote.releases).toEqual([]);

    const tooYoung = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell({ quotedAt: ago(10), quoteExpiresAt: ago(5) })],
    });
    expect(tooYoung.releases).toEqual([]);
  });

  it("releases a sell quote that is still QUOTED after the timeout once the quote itself has expired", () => {
    const result = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell({ status: "QUOTED", quoteExpiresAt: ago(40) })],
    });

    expect(result.releases).toEqual([
      expect.objectContaining({ publicId: "SELL-1", kind: "open", amount: 980_000n, asset: "NGN" }),
    ]);
  });

  it("releases an awaiting-deposit sell with no deposit once the window is closed or missing", () => {
    const closed = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell({ status: "AWAITING_DEPOSIT", depositWindowEndsAt: ago(5) })],
    });
    const missingWindow = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell({ id: "sell-2", publicId: "SELL-2", status: "AWAITING_DEPOSIT", depositWindowEndsAt: null })],
    });

    expect(closed.releases.map((item) => item.kind)).toEqual(["open"]);
    expect(missingWindow.releases.map((item) => item.publicId)).toEqual(["SELL-2"]);
  });

  it("does not release a sell that is still inside the deposit window", () => {
    const result = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell({ status: "AWAITING_DEPOSIT", depositWindowEndsAt: ahead(10) })],
    });
    expect(result.releases).toEqual([]);
  });

  it("never releases a sell that has a deposit", () => {
    const detected = plan({
      reservedNgnKobo: 5_000_000n,
      orders: [
        sell({ status: "DEPOSIT_DETECTED", depositInjBase: "1" }),
        sell({ id: "sell-2", publicId: "SELL-2", status: "DEPOSIT_CONFIRMED", depositInjBase: "1" }),
        sell({ id: "sell-3", publicId: "SELL-3", status: "EXPIRED", depositInjBase: "500" }),
      ],
    });
    expect(detected.releases).toEqual([]);
  });

  it("never releases an order that is mid-payout or still owed a payout", () => {
    for (const status of ["PAYOUT_PENDING", "PAYOUT_PROCESSING", "PAYOUT_FAILED", "MANUAL_REVIEW"]) {
      const result = plan({
        reservedNgnKobo: 5_000_000n,
        orders: [sell({ status })],
      });
      expect(result.releases, status).toEqual([]);
    }
  });

  it("never releases when a payout row exists, even if the order looks expired", () => {
    for (const status of ["PENDING", "PROCESSING", "SUCCESSFUL", "FAILED"]) {
      const result = plan({
        reservedNgnKobo: 980_000n,
        orders: [sell()],
        payouts: [{ orderId: "sell-1", status }],
      });
      expect(result.releases, status).toEqual([]);
    }
  });

  it("does not subtract more than the naira that live holds cannot explain", () => {
    const result = plan({
      reservedNgnKobo: 1_500_000n,
      orders: [
        sell({
          id: "live",
          publicId: "SELL-LIVE",
          status: "QUOTED",
          quoteExpiresAt: ahead(2),
          ngnAmountKobo: 980_000n,
        }),
        sell({ id: "old", publicId: "SELL-OLD", ngnAmountKobo: 980_000n }),
      ],
    });

    expect(result.releases).toEqual([
      expect.objectContaining({ publicId: "SELL-OLD", amount: 520_000n, kind: "terminal" }),
    ]);
    expect(result.unexplainedNgnKobo).toBe(0n);
  });

  it("leaves referral transfers that are still in flight reserved", () => {
    const result = plan({
      reservedNgnKobo: 1_000_000n,
      referralHolds: [{ status: "PENDING", reservedKobo: 400_000n }],
      orders: [sell({ ngnAmountKobo: 980_000n })],
    });

    expect(result.referralHoldKobo).toBe(400_000n);
    expect(result.releases[0]?.amount).toBe(600_000n);
  });

  it("skips a quote that was already released", () => {
    const result = plan({
      reservedNgnKobo: 980_000n,
      orders: [sell()],
      releasedOrderIds: ["sell-1"],
    });
    expect(result.releases).toEqual([]);
    expect(result.unexplainedNgnKobo).toBe(980_000n);
  });

  it("returns the oldest expired quotes first and stops once the unexplained naira is gone", () => {
    const result = plan({
      reservedNgnKobo: 50_000n,
      orders: [
        sell({ id: "newer", publicId: "SELL-NEW", quotedAt: ago(40), ngnAmountKobo: 40_000n }),
        sell({ id: "older", publicId: "SELL-OLD", quotedAt: ago(200), ngnAmountKobo: 60_000n }),
      ],
    });

    expect(result.releases.map((item) => [item.publicId, item.amount])).toEqual([
      ["SELL-OLD", 50_000n],
    ]);
  });

  it("uses gross minus the platform fee as the sell hold", () => {
    const result = plan({
      reservedNgnKobo: 960_000n,
      orders: [sell({ ngnAmountKobo: 1_000_000n, feeKobo: 40_000n })],
    });
    expect(result.releases[0]?.amount).toBe(960_000n);
  });

  it("releases a stale unpaid buy and leaves captured or in-flight buys reserved", () => {
    const stale = plan({
      reservedInjBase: 2_000_000_000_000_000_000n,
      orders: [buy()],
    });
    expect(stale.releases).toEqual([
      expect.objectContaining({
        publicId: "BUY-1",
        asset: "INJ",
        kind: "open",
        amount: 2_000_000_000_000_000_000n,
      }),
    ]);

    for (const status of ["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "TREASURY_SENDING", "SEND_FAILED", "MANUAL_REVIEW"]) {
      const blocked = plan({
        reservedInjBase: 9_000_000_000_000_000_000n,
        orders: [buy({ status })],
      });
      expect(blocked.releases, status).toEqual([]);
    }

    const stillOpen = plan({
      reservedInjBase: 2_000_000_000_000_000_000n,
      orders: [buy({ paymentWindowEndsAt: ahead(20) })],
    });
    expect(stillOpen.releases).toEqual([]);

    const paid = plan({
      reservedInjBase: 2_000_000_000_000_000_000n,
      orders: [buy({ flwTransactionId: "flw_1" })],
    });
    expect(paid.releases).toEqual([]);
  });

  it("does not treat an expired buy quote as an INJ hold unless a payment window was opened", () => {
    const quoteOnly = plan({
      reservedInjBase: 5_000_000_000_000_000_000n,
      orders: [buy({ status: "EXPIRED", paymentWindowEndsAt: null })],
    });
    expect(quoteOnly.releases).toEqual([]);

    const accepted = plan({
      reservedInjBase: 2_000_000_000_000_000_000n,
      orders: [buy({ status: "CANCELLED", paymentWindowEndsAt: ago(20) })],
    });
    expect(accepted.releases).toEqual([
      expect.objectContaining({ publicId: "BUY-1", asset: "INJ", kind: "terminal" }),
    ]);
  });

  it("does not give INJ back while an open buy has an unreadable amount", () => {
    const result = plan({
      reservedInjBase: 9_000_000_000_000_000_000n,
      orders: [
        buy({ id: "open", publicId: "BUY-OPEN", injAmountBase: "not-a-number", paymentWindowEndsAt: ahead(20) }),
        buy({ id: "old", publicId: "BUY-OLD", status: "CANCELLED", paymentWindowEndsAt: ago(20) }),
      ],
    });
    expect(result.releases).toEqual([]);
    expect(result.unexplainedInjBase).toBe(0n);
  });

  it("does not let unexplained INJ free naira, or the other way around", () => {
    const result = plan({
      reservedNgnKobo: 980_000n,
      reservedInjBase: 0n,
      orders: [
        sell(),
        buy({ status: "EXPIRED", paymentWindowEndsAt: ago(20) }),
      ],
    });

    expect(result.releases.map((item) => item.asset)).toEqual(["NGN"]);
  });

  it("releases nothing when the backstop is disabled", () => {
    const result = plan({
      timeoutMinutes: -1,
      reservedNgnKobo: 980_000n,
      orders: [sell()],
    });
    expect(result.releases).toEqual([]);
  });
});
