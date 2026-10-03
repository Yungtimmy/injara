import { describe, it, expect } from "vitest";
import {
  injHumanToBase,
  injBaseToHuman,
  ngnHumanToKobo,
  koboToNgnString,
  buyPayableKobo,
  sellPayoutKobo,
  sellPayoutFromOrder,
  savedNgnBalanceAfterPayout,
  flwAmountToKobo,
  isSuccessfulBuyCharge,
  parseInjBase,
  addBase,
  subBase,
  cmpBase,
  availableInjBase,
} from "../../src/domain/money.js";

describe("money", () => {
  describe("injHumanToBase", () => {
    it("converts 1 INJ to base units", () => {
      const result = injHumanToBase("1");
      expect(result).toBe("1000000000000000000");
    });

    it("converts 0.5 INJ to base units", () => {
      const result = injHumanToBase("0.5");
      expect(result).toBe("500000000000000000");
    });

    it("converts 1.5 INJ to base units", () => {
      const result = injHumanToBase("1.5");
      expect(result).toBe("1500000000000000000");
    });

    it("rejects negative amounts", () => {
      expect(() => injHumanToBase("-1")).toThrow();
    });

    it("rejects too many decimals", () => {
      expect(() => injHumanToBase("1.123456789")).toThrow();
    });
  });

  describe("injBaseToHuman", () => {
    it("converts base to human", () => {
      expect(injBaseToHuman("1000000000000000000")).toBe("1");
      expect(injBaseToHuman("1500000000000000000")).toBe("1.5");
    });
  });

  describe("addBase", () => {
    it("adds correctly", () => {
      expect(addBase("0", injHumanToBase("1"))).toBe("1000000000000000000");
      expect(
        addBase("1" + "0".repeat(18), injHumanToBase("1")),
      ).toBe("2" + "0".repeat(18));
    });
  });

  describe("subBase", () => {
    it("subtracts correctly", () => {
      expect(
        subBase("2" + "0".repeat(18), injHumanToBase("1")),
      ).toBe("1" + "0".repeat(18));
    });

    it("throws on underflow", () => {
      expect(() => subBase("1", "2")).toThrow("InjBase underflow");
    });
  });

  describe("availableInjBase", () => {
    const gas = injHumanToBase("0.05");

    it("subtracts on-chain, reserved, and gas buffer", () => {
      expect(availableInjBase(injHumanToBase("5"), "0", gas)).toBe(
        injHumanToBase("4.95"),
      );
      expect(availableInjBase(injHumanToBase("1"), injHumanToBase("0.5"), gas)).toBe(
        injHumanToBase("0.45"),
      );
    });

    it("floors at zero instead of throwing on an underfunded treasury", () => {
      expect(availableInjBase("0", "0", gas)).toBe("0");
      expect(availableInjBase(injHumanToBase("1"), injHumanToBase("1"), gas)).toBe("0");
      expect(availableInjBase(injHumanToBase("0.01"), "0", gas)).toBe("0");
    });
  });

  describe("cmpBase", () => {
    it("compares correctly", () => {
      expect(cmpBase("1", "2")).toBe(-1);
      expect(cmpBase("2", "1")).toBe(1);
      expect(cmpBase("1", "1")).toBe(0);
    });
  });

  describe("ngnHumanToKobo", () => {
    it("converts NGN to kobo", () => {
      expect(ngnHumanToKobo("100")).toBe(10000n);
      expect(ngnHumanToKobo("100.50")).toBe(10050n);
    });
  });

  describe("koboToNgnString", () => {
    it("converts kobo to NGN string", () => {
      expect(koboToNgnString(10000n)).toBe("100.00");
      expect(koboToNgnString(10050n)).toBe("100.50");
      expect(koboToNgnString(50n)).toBe("0.50");
      expect(koboToNgnString(5n)).toBe("0.05");
    });
  });

  describe("flwAmountToKobo", () => {
    it("converts FLW amount to kobo", () => {
      expect(flwAmountToKobo("100.50")).toBe(10050n);
      expect(flwAmountToKobo(100.5)).toBe(10050n);
    });
  });

  describe("buyPayableKobo", () => {
    it("calculates buy payable correctly", () => {
      const result = buyPayableKobo("1.5", "3000000", 200);
      expect(result.gross).toBe(450000000n);
      expect(result.fee).toBe(9000000n);
      expect(result.payable).toBe(459000000n);
    });
  });

  describe("isSuccessfulBuyCharge (K20)", () => {
    const order = { paymentReference: "injara_buy_buy_20260920_k7q2", ngnAmountKobo: 1_292_868n };
    const ok = {
      data: {
        status: "successful",
        currency: "NGN",
        tx_ref: order.paymentReference,
        amount: "12928.68",
      },
    };

    it("accepts an exact amount match on the full charge", () => {
      expect(isSuccessfulBuyCharge(ok, order)).toBe(true);
    });

    it("never fulfills from charged_amount alone", () => {
      expect(
        isSuccessfulBuyCharge(
          { data: { ...ok.data, amount: "12000.00", charged_amount: "12928.68" } },
          order,
        ),
      ).toBe(false);
    });

    it("rejects an amount mismatch", () => {
      expect(
        isSuccessfulBuyCharge({ data: { ...ok.data, amount: "12928.67" } }, order),
      ).toBe(false);
    });

    it("rejects wrong status, currency, or tx_ref", () => {
      expect(isSuccessfulBuyCharge({ data: { ...ok.data, status: "failed" } }, order)).toBe(false);
      expect(isSuccessfulBuyCharge({ data: { ...ok.data, currency: "USD" } }, order)).toBe(false);
      expect(isSuccessfulBuyCharge({ data: { ...ok.data, tx_ref: "other" } }, order)).toBe(false);
    });

    it("rejects a missing or empty verification", () => {
      expect(isSuccessfulBuyCharge(null, order)).toBe(false);
      expect(isSuccessfulBuyCharge(undefined, order)).toBe(false);
      expect(isSuccessfulBuyCharge({ data: null }, order)).toBe(false);
    });
  });

  describe("sellPayoutKobo", () => {
    it("calculates sell payout correctly", () => {
      const result = sellPayoutKobo("2", "3000000", 200, 1075n);
      expect(result.gross).toBe(600000000n);
      expect(result.fee).toBe(12000000n);
      expect(result.payout).toBe(587998925n);
    });

    it("throws on non-positive payout", () => {
      expect(() => sellPayoutKobo("0.001", "3000000", 200, 10000000n)).toThrow(
        "payout non-positive",
      );
    });

    it("sellPayoutFromOrder matches sellPayoutKobo for a persisted order", () => {
      // gross 600000000, fee 12000000, flw 1075 -> payout 587998925
      const fromOrder = sellPayoutFromOrder(
        { ngnAmountKobo: 600_000_000n, feeKobo: 12_000_000n },
        1075n,
      );
      const fromQuote = sellPayoutKobo("2", "3000000", 200, 1075n);
      expect(fromOrder).toBe(587_998_925n);
      expect(fromOrder).toBe(fromQuote.payout);
    });
  });

  describe("savedNgnBalanceAfterPayout", () => {
    const fee = 1075n;

    it("subtracts the payout and the transfer fee", () => {
      expect(savedNgnBalanceAfterPayout(500_000n, 100_000n, fee)).toBe(398_925n);
    });

    it("clamps at zero when the saved balance is already below the debit", () => {
      expect(savedNgnBalanceAfterPayout(50_000n, 100_000n, fee)).toBe(0n);
      expect(savedNgnBalanceAfterPayout(0n, 100_000n, fee)).toBe(0n);
      expect(savedNgnBalanceAfterPayout(-5n, 100_000n, fee)).toBe(0n);
    });
  });
});
