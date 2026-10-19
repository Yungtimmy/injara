import { describe, expect, it } from "vitest";
import { koboToNgnString } from "../../src/domain/money.js";
import { formatSellQuoteMessage } from "../../src/bot/sell-quote-text.js";

const FEE_LANGUAGE = /fee|gas|%|gross|subtotal|platform/i;

describe("sell quote message", () => {
  it("shows only the naira the seller receives, after both costs", () => {
    const quote = {
      injAmountBase: "1000000000000000000",
      ngnAmountKobo: 1_021_552n,
      feeKobo: 20_432n,
      payableKobo: 1_000_045n,
      publicId: "SELL-20261003-65B1",
    };
    const transferFee = quote.ngnAmountKobo - quote.feeKobo - quote.payableKobo;
    expect(transferFee).toBe(1_075n);
    expect(quote.ngnAmountKobo - quote.feeKobo - transferFee).toBe(quote.payableKobo);

    const text = formatSellQuoteMessage(quote);
    expect(text).toBe(
      [
        "Sell Quote",
        "",
        "INJ Amount: 1 INJ",
        "",
        "You Receive: NGN 10000.45",
        "",
        "Quote valid for 3 minutes",
        "",
        "Order ID: SELL-20261003-65B1",
      ].join("\n"),
    );
    expect(text).toContain(`You Receive: NGN ${koboToNgnString(quote.payableKobo)}`);
    expect(text).not.toMatch(FEE_LANGUAGE);
    expect(text).not.toContain("10215.52");
    expect(text).not.toContain("204.32");
    expect(text).not.toContain("10.75");
  });
});
