import { describe, expect, it } from "vitest";
import { formatSellQuoteMessage, sellTransferFeeKobo } from "../../src/bot/sell-quote-text.js";

describe("sell quote transfer fee", () => {
  it("shows a bank transfer fee so gross minus both fees equals you receive", () => {
    const quote = {
      injAmountBase: "1000000000000000000",
      ngnAmountKobo: 1_021_552n,
      feeKobo: 20_432n,
      payableKobo: 1_000_045n,
      publicId: "SELL-20261003-65B1",
    };
    expect(sellTransferFeeKobo(quote)).toBe(1_075n);
    const text = formatSellQuoteMessage(quote);
    expect(text).toContain("NGN Gross: NGN 10215.52");
    expect(text).toContain("Platform Fee: NGN 204.32");
    expect(text).toContain("Bank Transfer Fee: NGN 10.75");
    expect(text).toContain("You Receive: NGN 10000.45");
    const gross = 1_021_552n;
    const platform = 20_432n;
    const transfer = sellTransferFeeKobo(quote);
    const receive = 1_000_045n;
    expect(gross - platform - transfer).toBe(receive);
  });

  it("hides the transfer fee line when it is zero", () => {
    const text = formatSellQuoteMessage({
      injAmountBase: "1000000000000000000",
      ngnAmountKobo: 100_000n,
      feeKobo: 2_000n,
      payableKobo: 98_000n,
      publicId: "SELL-20261003-0000",
    });
    expect(text).not.toContain("Bank Transfer Fee");
    expect(text).toContain("You Receive: NGN 980.00");
  });
});
