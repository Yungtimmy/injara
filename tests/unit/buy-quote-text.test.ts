import { describe, expect, it } from "vitest";
import { koboToNgnString } from "../../src/domain/money.js";
import { formatBuyQuoteMessage } from "../../src/bot/buy-quote-text.js";

const FEE_LANGUAGE = /fee|gas|%|gross|subtotal|platform|price/i;

describe("buy quote message", () => {
  it("shows the INJ received and the full amount paid, with the fee already inside", () => {
    const gross = 1_267_518n;
    const fee = 25_350n;
    const payable = gross + fee;
    expect(payable).toBe(1_292_868n);

    const text = formatBuyQuoteMessage({
      injAmountBase: "1500000000000000000",
      payableKobo: payable,
      publicId: "BUY-20261019-AB12",
    });

    expect(text).toBe(
      [
        "Buy Quote",
        "",
        "INJ Amount: 1.5 INJ",
        "",
        "You Pay: NGN 12928.68",
        "",
        "Quote valid for 3 minutes",
        "",
        "Order ID: BUY-20261019-AB12",
      ].join("\n"),
    );
    expect(text).toContain(`You Pay: NGN ${koboToNgnString(payable)}`);
    expect(text).not.toMatch(FEE_LANGUAGE);
    expect(text).not.toContain("12675.18");
    expect(text).not.toContain("253.50");
  });
});
