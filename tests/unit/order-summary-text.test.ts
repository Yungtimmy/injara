import { describe, expect, it } from "vitest";
import { FLW_PAYOUT_FEE_KOBO } from "../../src/config/constants.js";
import { koboToNgnString, sellPayoutFromOrder } from "../../src/domain/money.js";
import { formatRecentOrderLine } from "../../src/bot/order-summary-text.js";

describe("recent order line", () => {
  it("shows what a buyer paid, without a fee column", () => {
    const text = formatRecentOrderLine({
      publicId: "BUY-20261019-AB12",
      orderType: "BUY",
      status: "COMPLETED",
      injAmountBase: "1500000000000000000",
      ngnAmountKobo: 1_292_868n,
      feeKobo: 25_350n,
    });
    expect(text).toBe("BUY-20261019-AB12 | BUY | COMPLETED | 1.5 INJ | NGN 12928.68");
    expect(text).not.toMatch(/fee|gas/i);
  });

  it("shows what a seller received, not the gross", () => {
    const order = {
      publicId: "SELL-20261003-65B1",
      orderType: "SELL",
      status: "COMPLETED",
      injAmountBase: "1000000000000000000",
      ngnAmountKobo: 1_021_552n,
      feeKobo: 20_432n,
    };
    const payout = sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);
    const text = formatRecentOrderLine(order);
    expect(text).toContain(`NGN ${koboToNgnString(payout)}`);
    expect(text).not.toContain("10215.52");
    expect(text).not.toMatch(/fee|gas/i);
  });
});
