import { describe, expect, it } from "vitest";
import { FLW_PAYOUT_FEE_KOBO } from "../../src/config/constants.js";
import { koboToNgnString, sellPayoutFromOrder } from "../../src/domain/money.js";
import { formatBuyCompleteMessage, formatSellCompleteMessage } from "../../src/services/notifications.js";

describe("order receipts", () => {
  it("tells the buyer what they paid and received, with no fee line", () => {
    const text = formatBuyCompleteMessage({
      publicId: "BUY-20261019-AB12",
      injAmountBase: "1500000000000000000",
      ngnAmountKobo: 1_292_868n,
      txHash: "ABC123",
      injAddress: "inj1example",
    });
    expect(text).toContain("INJ Amount: 1.5 INJ");
    expect(text).toContain("NGN Paid: NGN 12928.68");
    expect(text).toContain("Tx Hash: ABC123");
    expect(text).toContain("inj1example");
    expect(text).not.toMatch(/fee|gas/i);
    expect(text).not.toContain("253.50");
  });

  it("omits the transaction line when there is no hash", () => {
    const text = formatBuyCompleteMessage({
      publicId: "BUY-20261019-AB12",
      injAmountBase: "1500000000000000000",
      ngnAmountKobo: 1_292_868n,
      txHash: null,
      injAddress: "inj1example",
    });
    expect(text).not.toContain("Tx Hash");
    expect(text).toContain("NGN Paid: NGN 12928.68");
  });

  it("tells the seller the naira that reached their bank", () => {
    const order = {
      publicId: "SELL-20261003-65B1",
      injAmountBase: "1000000000000000000",
      ngnAmountKobo: 1_021_552n,
      feeKobo: 20_432n,
    };
    const payout = sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);
    const text = formatSellCompleteMessage(order);
    expect(text).toContain("INJ Sold: 1 INJ");
    expect(text).toContain(`NGN Received: NGN ${koboToNgnString(payout)}`);
    expect(payout).toBe(1_000_045n);
    expect(text).not.toMatch(/fee|gas/i);
    expect(text).not.toContain("10215.52");
    expect(text).not.toContain("204.32");
  });
});
