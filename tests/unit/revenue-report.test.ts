import { describe, expect, it } from "vitest";
import { FLW_PAYOUT_FEE_KOBO } from "../../src/config/constants.js";
import { sellPayoutFromOrder } from "../../src/domain/money.js";
import {
  customerVolumeNgnKobo,
  formatRevenueStats,
  tradingVolumeFromAggregates,
  type VolumeAggregateRow,
  type VolumeReport,
} from "../../src/bot/admin/revenue-report.js";

function zeroRow(side: "BUY" | "SELL"): VolumeAggregateRow {
  return {
    side,
    n_all: "0",
    n_day: "0",
    n_week: "0",
    ngn_all: "0",
    ngn_day: "0",
    ngn_week: "0",
    fee_all: "0",
    fee_day: "0",
    fee_week: "0",
    inj_all: "0",
    inj_day: "0",
    inj_week: "0",
  };
}

describe("customer trading volume", () => {
  it("counts a buy as the naira the customer paid", () => {
    expect(
      customerVolumeNgnKobo("BUY", { orders: 2, ngnKobo: 1_292_868n, feeKobo: 25_350n }),
    ).toBe(1_292_868n);
  });

  it("counts sells as the sum of what each customer received", () => {
    const first = { ngnAmountKobo: 1_021_552n, feeKobo: 20_432n };
    const second = { ngnAmountKobo: 500_000n, feeKobo: 10_000n };
    const received =
      sellPayoutFromOrder(first, FLW_PAYOUT_FEE_KOBO) +
      sellPayoutFromOrder(second, FLW_PAYOUT_FEE_KOBO);

    expect(
      customerVolumeNgnKobo("SELL", {
        orders: 2,
        ngnKobo: first.ngnAmountKobo + second.ngnAmountKobo,
        feeKobo: first.feeKobo + second.feeKobo,
      }),
    ).toBe(received);
    expect(received).toBe(1_000_045n + (500_000n - 10_000n - FLW_PAYOUT_FEE_KOBO));
  });

  it("splits completed volume by side and window, and keeps the fee totals", () => {
    const buy = zeroRow("BUY");
    buy.n_all = "1";
    buy.n_week = "1";
    buy.n_day = "1";
    buy.ngn_all = "1292868";
    buy.ngn_week = "1292868";
    buy.ngn_day = "1292868";
    buy.fee_all = "25350";
    buy.fee_week = "25350";
    buy.fee_day = "25350";
    buy.inj_all = "1500000000000000000";
    buy.inj_week = "1500000000000000000";
    buy.inj_day = "1500000000000000000";

    const sell = zeroRow("SELL");
    sell.n_all = "1";
    sell.n_week = "1";
    sell.n_day = "0";
    sell.ngn_all = "1021552";
    sell.ngn_week = "1021552";
    sell.fee_all = "20432";
    sell.fee_week = "20432";
    sell.inj_all = "1000000000000000000";
    sell.inj_week = "1000000000000000000";

    const volume = tradingVolumeFromAggregates([buy, sell]);
    expect(volume.day.buy.ngnKobo).toBe(1_292_868n);
    expect(volume.day.buy.injBase).toBe(1_500_000_000_000_000_000n);
    expect(volume.day.sell.ngnKobo).toBe(0n);
    expect(volume.week.sell.ngnKobo).toBe(1_000_045n);
    expect(volume.all.sell.orders).toBe(1);
    expect(volume.all.buy.orders).toBe(1);
    expect(volume.all.buy.ngnKobo).toBe(1_292_868n);

    const text = formatRevenueStats({
      fees: { day: 1_000n, week: 2_000n, total: 3_000n },
      volume,
    });
    expect(text).toContain("Fees 24h: NGN 10.00");
    expect(text).toContain("Fees 7d: NGN 20.00");
    expect(text).toContain("Fees all-time: NGN 30.00");
    expect(text).toContain("24h");
    expect(text).toContain("  Buy: NGN 12928.68 · 1.5 INJ");
    expect(text).toContain("  Sell: NGN 0.00 · 0 INJ");
    expect(text).toContain("7d");
    expect(text).toContain("  Sell: NGN 10000.45 · 1 INJ");
    expect(text).toContain("All time");
    expect(text).toContain("Completed orders: 2 (B1/S1)");
    expect(text).toContain("  Total: NGN 22929.13 · 2.5 INJ");
  });

  it("shows zeros when nothing has completed", () => {
    const empty: VolumeReport = tradingVolumeFromAggregates([]);
    const text = formatRevenueStats({
      fees: { day: 0n, week: 0n, total: 0n },
      volume: empty,
    });
    expect(text).toContain("Fees all-time: NGN 0.00");
    expect(text).toContain("  Total: NGN 0.00 · 0 INJ");
    expect(text).toContain("Completed orders: 0 (B0/S0)");
  });
});
