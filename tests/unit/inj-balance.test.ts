import { describe, expect, it } from "vitest";
import { injAmountFromBankRest } from "../../src/services/injective.js";

describe("injAmountFromBankRest", () => {
  it("reads the LCD base-unit amount", () => {
    expect(
      injAmountFromBankRest({ balance: { denom: "inj", amount: "2623502030436426524099" } }),
    ).toBe("2623502030436426524099");
    expect(injAmountFromBankRest({ balance: { denom: "inj", amount: "0" } })).toBe("0");
  });

  it("rejects a body that would otherwise be stored as zero", () => {
    expect(() => injAmountFromBankRest({})).toThrow(/missing amount/);
    expect(() => injAmountFromBankRest({ balance: { amount: 1 } })).toThrow(/missing amount/);
    expect(() => injAmountFromBankRest({ balance: { amount: "1.5" } })).toThrow(/missing amount/);
    expect(() => injAmountFromBankRest(null)).toThrow(/missing amount/);
  });
});
