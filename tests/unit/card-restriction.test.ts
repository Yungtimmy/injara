import { describe, expect, it } from "vitest";
import { loadEnv } from "../../src/config/env.js";
import {
  countsTowardCardCap,
  decideCardGuard,
  decideCardOffer,
  heldCardInj,
  normalizePaymentType,
} from "../../src/domain/chargeback.js";

const base = {
  DATABASE_URL: "postgresql://localhost:5432/injara",
  TELEGRAM_BOT_TOKEN: "token",
};

describe("new-user card restriction", () => {
  it("keeps card off the default checkout for a user who has not been unlocked", () => {
    const env = loadEnv(base);
    expect(env.CARD_PAYMENTS_ENABLED).toBe(true);
    expect(env.CHARGEBACK_POLL_SEC).toBe(0);
    expect(env.FLW_PAYMENT_OPTIONS_DEFAULT).toBe("banktransfer, ussd");
    expect(env.FLW_PAYMENT_OPTIONS_CARD).toBe("card, banktransfer, ussd");

    const offer = decideCardOffer({
      cardPaymentsEnabled: env.CARD_PAYMENTS_ENABLED,
      userCardEnabled: false,
      frozen: false,
      hasRealEmail: true,
      overCardCap: false,
      defaultOptions: env.FLW_PAYMENT_OPTIONS_DEFAULT,
      cardOptions: env.FLW_PAYMENT_OPTIONS_CARD,
    });

    expect(offer.cardAllowed).toBe(false);
    expect(offer.paymentOptions).toBe("banktransfer, ussd");
    expect(offer.paymentOptions.split(",").map((part) => part.trim())).not.toContain("card");
    expect(offer.paymentOptions.split(",").map((part) => part.trim())).not.toContain("account");
  });

  it("offers card only when the master switch, unlock, email, and cap all allow it", () => {
    const unlocked = decideCardOffer({
      cardPaymentsEnabled: true,
      userCardEnabled: true,
      frozen: false,
      hasRealEmail: true,
      overCardCap: false,
      defaultOptions: "banktransfer, ussd",
      cardOptions: "card, banktransfer, ussd",
    });
    expect(unlocked).toEqual({
      cardAllowed: true,
      paymentOptions: "card, banktransfer, ussd",
    });

    expect(
      decideCardOffer({
        cardPaymentsEnabled: false,
        userCardEnabled: true,
        frozen: false,
        hasRealEmail: true,
        overCardCap: false,
        defaultOptions: "banktransfer, ussd",
        cardOptions: "card, banktransfer, ussd",
      }).cardAllowed,
    ).toBe(false);

    expect(
      decideCardOffer({
        cardPaymentsEnabled: true,
        userCardEnabled: true,
        frozen: true,
        hasRealEmail: true,
        overCardCap: false,
        defaultOptions: "banktransfer, ussd",
        cardOptions: "card, banktransfer, ussd",
      }).cardAllowed,
    ).toBe(false);

    expect(
      decideCardOffer({
        cardPaymentsEnabled: true,
        userCardEnabled: true,
        frozen: false,
        hasRealEmail: false,
        overCardCap: false,
        defaultOptions: "banktransfer, ussd",
        cardOptions: "card, banktransfer, ussd",
      }).cardAllowed,
    ).toBe(false);
  });

  it("allows only bank transfer and USSD, plus card when the checkout was unlocked", () => {
    expect(normalizePaymentType("banktransfer")).toBe("bank_transfer");
    expect(normalizePaymentType("bank_transfer")).toBe("bank_transfer");
    expect(normalizePaymentType("USSD")).toBe("ussd");
    expect(
      decideCardGuard({ cardAllowed: false, paymentType: "bank_transfer" }),
    ).toEqual({ action: "fulfill" });
    expect(decideCardGuard({ cardAllowed: false, paymentType: "ussd" })).toEqual({
      action: "fulfill",
    });
    expect(decideCardGuard({ cardAllowed: false, paymentType: "card" })).toEqual({
      action: "hold",
      reason: "card payment on non-card order",
    });
    expect(decideCardGuard({ cardAllowed: true, paymentType: "card" })).toEqual({
      action: "fulfill",
    });
    expect(decideCardGuard({ cardAllowed: false, paymentType: null })).toEqual({
      action: "hold",
      reason: "payment_type missing",
    });
    expect(decideCardGuard({ cardAllowed: true, paymentType: null })).toEqual({
      action: "hold",
      reason: "payment_type missing",
    });
    for (const paymentType of ["applepay", "googlepay", "mobilemoney", "account"]) {
      expect(decideCardGuard({ cardAllowed: true, paymentType })).toEqual({
        action: "hold",
        reason: `payment method not allowed: ${paymentType}`,
      });
    }
  });

  it("holds card-funded INJ until the window ends, then releases it", () => {
    const completedAt = new Date("2026-10-01T10:00:00.000Z");
    const during = heldCardInj({
      now: new Date("2026-10-02T10:00:00.000Z"),
      cardEnabledAt: new Date("2026-10-01T00:00:00.000Z"),
      completedCardOrders: [{ injAmountBase: "1000", completedAt }],
      holdHours: 72,
      holdHoursTrusted: 24,
      trustedAfterDays: 30,
      trustedAfterOrders: 5,
    });
    expect(during.heldBase).toBe(1000n);

    const after = heldCardInj({
      now: new Date("2026-10-05T10:00:00.000Z"),
      cardEnabledAt: new Date("2026-10-01T00:00:00.000Z"),
      completedCardOrders: [{ injAmountBase: "1000", completedAt }],
      holdHours: 72,
      holdHoursTrusted: 24,
      trustedAfterDays: 30,
      trustedAfterOrders: 5,
    });
    expect(after.heldBase).toBe(0n);

    const off = heldCardInj({
      now: new Date("2026-10-02T10:00:00.000Z"),
      cardEnabledAt: completedAt,
      completedCardOrders: [{ injAmountBase: "1000", completedAt }],
      holdHours: 0,
      holdHoursTrusted: 0,
      trustedAfterDays: 30,
      trustedAfterOrders: 5,
    });
    expect(off.heldBase).toBe(0n);
  });

  it("counts an open card checkout toward the daily cap before it is paid", () => {
    expect(
      countsTowardCardCap({
        paymentType: null,
        cardAllowed: true,
        status: "AWAITING_PAYMENT",
      }),
    ).toBe(true);
    expect(
      countsTowardCardCap({
        paymentType: "card",
        cardAllowed: true,
        status: "COMPLETED",
      }),
    ).toBe(true);
    expect(
      countsTowardCardCap({
        paymentType: "bank_transfer",
        cardAllowed: false,
        status: "COMPLETED",
      }),
    ).toBe(false);
  });
});
