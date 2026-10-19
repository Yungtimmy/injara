import { describe, expect, it } from "vitest";
import {
  computeReservationTarget,
  nextReservedAmount,
  reservationDrift,
  type ReconcileOrder,
  type ReconcileReferral,
} from "../../src/services/reservation-reconcile.js";

function sell(overrides: Partial<ReconcileOrder> = {}): ReconcileOrder {
  return {
    orderType: "SELL",
    status: "QUOTED",
    ngnAmountKobo: 980_000n,
    feeKobo: 0n,
    injAmountBase: "0",
    ...overrides,
  };
}

function buy(overrides: Partial<ReconcileOrder> = {}): ReconcileOrder {
  return {
    orderType: "BUY",
    status: "AWAITING_PAYMENT",
    ngnAmountKobo: 500_000n,
    feeKobo: 10_000n,
    injAmountBase: "2000000000000000000",
    ...overrides,
  };
}

function target(orders: ReconcileOrder[] = [], referrals: ReconcileReferral[] = []) {
  return computeReservationTarget({ orders, referrals });
}

describe("reservation reconcile", () => {
  it("ignores expired and cancelled sells, which is where stuck naira hides", () => {
    const result = target([
      sell({ status: "EXPIRED", ngnAmountKobo: 8_356_871n }),
      sell({ status: "CANCELLED", ngnAmountKobo: 1_000_000n }),
    ]);
    expect(result.ngnKobo).toBe(0n);
    expect(result.sellCount).toBe(0);
  });

  it("keeps naira for an open sell, a deposit that is not paid out, and a payout in flight", () => {
    for (const status of [
      "QUOTED",
      "AWAITING_DEPOSIT",
      "DEPOSIT_DETECTED",
      "DEPOSIT_CONFIRMED",
      "PAYOUT_PENDING",
      "PAYOUT_PROCESSING",
      "PAYOUT_FAILED",
      "DEPOSIT_MISMATCH",
      "MANUAL_REVIEW",
    ]) {
      const result = target([sell({ status, ngnAmountKobo: 1_000_000n, feeKobo: 40_000n })]);
      expect(result.ngnKobo, status).toBe(960_000n);
      expect(result.sellCount, status).toBe(1);
    }
  });

  it("adds referral transfers that are still sending and ignores ones that settled", () => {
    const result = target(
      [sell({ status: "EXPIRED", ngnAmountKobo: 8_000_000n })],
      [
        { status: "PENDING", reservedKobo: 400_000n },
        { status: "PROCESSING", reservedKobo: 50_000n },
        { status: "SUCCESSFUL", reservedKobo: 9_000_000n },
        { status: "FAILED", reservedKobo: 9_000_000n },
        { status: "REVERSED", reservedKobo: 9_000_000n },
      ],
    );
    expect(result.ngnKobo).toBe(450_000n);
    expect(result.referralCount).toBe(2);
  });

  it("reserves INJ only after a buy is accepted", () => {
    const quoted = target([buy({ status: "QUOTED" })]);
    expect(quoted.injBase).toBe(0n);
    expect(quoted.buyCount).toBe(0);

    for (const status of [
      "AWAITING_PAYMENT",
      "PAYMENT_RECEIVED",
      "PAYMENT_CONFIRMED",
      "TREASURY_SENDING",
      "SEND_FAILED",
      "MANUAL_REVIEW",
    ]) {
      const result = target([buy({ status })]);
      expect(result.injBase, status).toBe(2_000_000_000_000_000_000n);
    }

    const done = target([
      buy({ status: "EXPIRED" }),
      buy({ status: "CANCELLED" }),
      buy({ status: "COMPLETED" }),
    ]);
    expect(done.injBase).toBe(0n);
  });

  it("reports the extra naira on the shared counter", () => {
    const drift = reservationDrift({
      currentNgnKobo: 8_356_871n,
      currentInjBase: 0n,
      orders: [sell({ status: "EXPIRED", ngnAmountKobo: 8_356_871n })],
      referrals: [],
    });
    expect(drift.target.ngnKobo).toBe(0n);
    expect(drift.driftNgnKobo).toBe(8_356_871n);
  });

  it("never sets the counter below what open orders need", () => {
    expect(nextReservedAmount(8_356_871n, 980_000n, true)).toBe(980_000n);
    expect(nextReservedAmount(100n, 980_000n, true)).toBe(980_000n);
    expect(nextReservedAmount(8_356_871n, 0n, true)).toBe(0n);
    expect(nextReservedAmount(5_000n, 1_000n, false)).toBe(5_000n);
    expect(nextReservedAmount(100n, 1_000n, false)).toBe(1_000n);
  });

  it("does not lower INJ when an open buy amount cannot be read", () => {
    const result = target([buy({ injAmountBase: "not-a-number" })]);
    expect(result.injUnreadable).toBe(true);
    expect(result.injBase).toBe(0n);
    expect(nextReservedAmount(5n, result.injBase, !result.injUnreadable)).toBe(5n);
  });
});
