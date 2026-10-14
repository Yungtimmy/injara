import { describe, expect, it } from "vitest";
import { encrypt } from "../../src/utils/crypto.js";
import { loadEnv } from "../../src/config/env.js";
import {
  addUtcMonths,
  applyCompletedOrderReward,
  canWithdrawReferral,
  commitReward,
  decideReferralBinding,
  isSelfReferral,
  isWithinReferralWindow,
  parseReferralStartPayload,
  referralBalanceKobo,
  referralPayoutFitsTreasury,
  referralRewardKobo,
  userAlreadyStarted,
  voidRewardEntry,
  type AccrualInput,
  type RewardLedgerEntry,
} from "../../src/domain/referrals.js";

const BOUND = new Date("2026-01-15T10:00:00.000Z");
const FEE = 250_000n;

function accrual(overrides: Partial<AccrualInput> = {}): AccrualInput {
  return {
    enabled: true,
    orderId: "order-1",
    orderStatus: "COMPLETED",
    orderType: "BUY",
    feeKobo: FEE,
    referredUserId: "referee",
    referredTelegramId: "200",
    referrerUserId: "referrer",
    referrerTelegramId: "100",
    boundAt: BOUND,
    now: new Date("2026-06-01T00:00:00.000Z"),
    windowMonths: 12,
    rewardBps: 2000,
    referrerFrozen: false,
    referredBankBlinds: [],
    referrerBankBlinds: [],
    ...overrides,
  };
}

describe("referral reward calculation", () => {
  it("pays 20% of the fee in kobo, floored, for both buy and sell", () => {
    expect(referralRewardKobo(250_000n, 2000)).toBe(50_000n);
    expect(referralRewardKobo(100n, 2000)).toBe(20n);
    expect(referralRewardKobo(1n, 2000)).toBe(0n);
    expect(referralRewardKobo(10_000n, 1000)).toBe(1_000n);
    expect(referralRewardKobo(0n, 2000)).toBe(0n);
    expect(referralRewardKobo(-5n, 2000)).toBe(0n);

    for (const orderType of ["BUY", "SELL"] as const) {
      const result = commitReward([], accrual({ orderType }));
      expect(result.outcome).toBe("created");
      expect(result.rewards[0]?.rewardKobo).toBe(50_000n);
      expect(result.rewards[0]?.status).toBe("ACCRUED");
    }
  });

  it("pays nothing on failed, cancelled, refunded, or unfinished trades", () => {
    for (const orderStatus of ["CANCELLED", "EXPIRED", "REFUNDED", "PAYMENT_FAILED", "PAYOUT_FAILED"]) {
      const result = commitReward([], accrual({ orderStatus }));
      expect(result.outcome).toBe("skipped");
      expect(result.reason).toBe("not_completed");
      expect(result.rewards).toHaveLength(0);
    }
  });
});

describe("referral accrual idempotency", () => {
  it("records one row per order and ignores a second completion", () => {
    const first = commitReward([], accrual());
    const second = commitReward(first.rewards, accrual());
    expect(first.outcome).toBe("created");
    expect(second.outcome).toBe("duplicate");
    expect(second.rewards).toHaveLength(1);
    expect(referralBalanceKobo(second.rewards, [])).toBe(50_000n);
  });

  it("does not accrue again after the reward was voided", () => {
    const created = commitReward([], accrual());
    const entry = created.rewards[0];
    expect(entry).toBeDefined();
    const voided = voidRewardEntry(entry ?? null, "order-1", "reversed");
    const again = commitReward([voided], accrual());
    expect(voided.status).toBe("VOIDED");
    expect(again.outcome).toBe("duplicate");
    expect(referralBalanceKobo(again.rewards, [])).toBe(0n);
  });

  it("a chargeback placeholder blocks a later accrual of the same order", () => {
    const blocked = voidRewardEntry(null, "order-1", "chargeback");
    const later = commitReward([blocked], accrual());
    expect(blocked.status).toBe("VOIDED");
    expect(later.outcome).toBe("duplicate");
    expect(referralBalanceKobo(later.rewards, [])).toBe(0n);
  });
});

describe("self-referral block", () => {
  const key = "ab".repeat(32);

  it("blocks the same Telegram id and the same bank-account blind index", () => {
    expect(
      isSelfReferral({
        refereeTelegramId: "100",
        referrerTelegramId: "100",
        refereeBankBlinds: [],
        referrerBankBlinds: [],
      }),
    ).toEqual({ blocked: true, reason: "same_telegram" });

    const shared = encrypt("0123456789", key).blind;
    const other = encrypt("0123456780", key).blind;
    expect(shared).toBe(encrypt("0123456789", key).blind);

    expect(
      isSelfReferral({
        refereeUserId: "referee",
        referrerUserId: "referrer",
        refereeTelegramId: "200",
        referrerTelegramId: "100",
        refereeBankBlinds: [shared],
        referrerBankBlinds: [other, shared],
      }),
    ).toEqual({ blocked: true, reason: "same_bank" });

    expect(
      isSelfReferral({
        refereeUserId: "referee",
        referrerUserId: "referrer",
        refereeTelegramId: "200",
        referrerTelegramId: "100",
        refereeBankBlinds: [shared],
        referrerBankBlinds: [other],
      }).blocked,
    ).toBe(false);
  });

  it("does not pay a completed trade when the payout account matches the referrer", () => {
    const shared = encrypt("0123456789", key).blind;
    const result = commitReward(
      [],
      accrual({
        referredBankBlinds: [shared],
        referrerBankBlinds: [shared],
      }),
    );
    expect(result.outcome).toBe("voided");
    expect(result.rewards[0]?.voidReason).toBe("self_referral");
    expect(referralBalanceKobo(result.rewards, [])).toBe(0n);

    const replay = commitReward(result.rewards, accrual({
      referredBankBlinds: [shared],
      referrerBankBlinds: [shared],
    }));
    expect(replay.outcome).toBe("duplicate");
    expect(replay.rewards).toHaveLength(1);
  });

  it("refuses to bind an existing user, a self link, or a shared bank account", () => {
    expect(
      userAlreadyStarted({
        startedAt: null,
        injAddress: "inj1abc",
        walletId: null,
        referredByUserId: null,
      }),
    ).toBe(true);

    expect(
      decideReferralBinding({
        enabled: true,
        alreadyStarted: true,
        code: "abc12345",
        referrerUserId: "referrer",
        referrerTelegramId: "100",
        refereeUserId: "referee",
        refereeTelegramId: "200",
        refereeBankBlinds: [],
        referrerBankBlinds: [],
      }),
    ).toEqual({ bind: false, reason: "already_started" });

    expect(
      decideReferralBinding({
        enabled: false,
        alreadyStarted: false,
        code: "abc12345",
        referrerUserId: "referrer",
        referrerTelegramId: "100",
        refereeUserId: "referee",
        refereeTelegramId: "200",
        refereeBankBlinds: [],
        referrerBankBlinds: [],
      }).reason,
    ).toBe("disabled");

    expect(
      decideReferralBinding({
        enabled: true,
        alreadyStarted: false,
        code: "abc12345",
        referrerUserId: "referrer",
        referrerTelegramId: "100",
        refereeUserId: "referee",
        refereeTelegramId: "100",
        refereeBankBlinds: [],
        referrerBankBlinds: [],
      }).reason,
    ).toBe("self_referral");

    const shared = encrypt("9999999999", key).blind;
    expect(
      decideReferralBinding({
        enabled: true,
        alreadyStarted: false,
        code: "abc12345",
        referrerUserId: "referrer",
        referrerTelegramId: "100",
        refereeUserId: "referee",
        refereeTelegramId: "200",
        refereeBankBlinds: [shared],
        referrerBankBlinds: [shared],
      }).reason,
    ).toBe("self_referral");

    expect(
      decideReferralBinding({
        enabled: true,
        alreadyStarted: false,
        code: parseReferralStartPayload("ref_abc12345"),
        referrerUserId: "referrer",
        referrerTelegramId: "100",
        refereeUserId: "referee",
        refereeTelegramId: "200",
        refereeBankBlinds: [],
        referrerBankBlinds: [],
      }),
    ).toEqual({ bind: true, reason: "bound" });
  });
});

describe("referral window", () => {
  it("pays inside 12 months and stops at the cutoff", () => {
    const end = addUtcMonths(BOUND, 12);
    expect(end.toISOString()).toBe("2027-01-15T10:00:00.000Z");
    expect(isWithinReferralWindow(BOUND, new Date(end.getTime() - 1), 12)).toBe(true);
    expect(isWithinReferralWindow(BOUND, end, 12)).toBe(false);

    const inside = commitReward([], accrual({ now: new Date("2027-01-15T09:59:59.000Z") }));
    expect(inside.outcome).toBe("created");

    const cutoff = commitReward([], accrual({ now: end }));
    expect(cutoff.outcome).toBe("skipped");
    expect(cutoff.reason).toBe("window_closed");
    expect(referralBalanceKobo(cutoff.rewards, [])).toBe(0n);

    const later = commitReward([], accrual({ now: new Date("2027-02-01T00:00:00.000Z") }));
    expect(later.reason).toBe("window_closed");
  });

  it("uses the configured month count and clamps month-end dates", () => {
    const from = new Date("2026-01-31T08:30:00.000Z");
    expect(addUtcMonths(from, 1).toISOString()).toBe("2026-02-28T08:30:00.000Z");
    expect(isWithinReferralWindow(BOUND, new Date("2026-07-15T10:00:00.000Z"), 6)).toBe(false);
    expect(isWithinReferralWindow(BOUND, new Date("2026-07-15T09:59:59.000Z"), 6)).toBe(true);

    const short = commitReward([], accrual({ windowMonths: 6, now: new Date("2026-08-01T00:00:00.000Z") }));
    expect(short.reason).toBe("window_closed");
  });

  it("does not accrue while the referrer is frozen", () => {
    const result = commitReward([], accrual({ referrerFrozen: true }));
    expect(result.outcome).toBe("skipped");
    expect(result.reason).toBe("frozen");
  });
});

describe("referral withdrawal balance", () => {
  const reward: RewardLedgerEntry = {
    orderId: "order-1",
    referrerId: "referrer",
    referredUserId: "referee",
    orderType: "SELL",
    feeKobo: FEE,
    rewardKobo: 150_000n,
    rewardBps: 2000,
    status: "ACCRUED",
    voidReason: null,
  };

  it("locks in-flight and paid withdrawals and frees failed or reversed ones", () => {
    expect(referralBalanceKobo([reward], [])).toBe(150_000n);
    expect(
      referralBalanceKobo([reward], [{ id: "w", amountKobo: 150_000n, status: "PENDING" }]),
    ).toBe(0n);
    expect(
      referralBalanceKobo([reward], [{ id: "w", amountKobo: 150_000n, status: "SUCCESSFUL" }]),
    ).toBe(0n);
    expect(
      referralBalanceKobo([reward], [{ id: "w", amountKobo: 150_000n, status: "FAILED" }]),
    ).toBe(150_000n);
    expect(
      referralBalanceKobo([reward], [{ id: "w", amountKobo: 150_000n, status: "REVERSED" }]),
    ).toBe(150_000n);
  });

  it("requires ₦1,000, an unfrozen referrer, and enough treasury for the payout plus the transfer fee", () => {
    expect(canWithdrawReferral({ balanceKobo: 99_999n, minKobo: 100_000n, frozen: false })).toEqual({
      ok: false,
      reason: "below_min",
    });
    expect(canWithdrawReferral({ balanceKobo: 100_000n, minKobo: 100_000n, frozen: false }).ok).toBe(true);
    expect(canWithdrawReferral({ balanceKobo: 100_000n, minKobo: 100_000n, frozen: true }).reason).toBe(
      "frozen",
    );
    expect(
      referralPayoutFitsTreasury({
        availableKobo: 101_074n,
        amountKobo: 100_000n,
        flwFeeKobo: 1_075n,
      }),
    ).toBe(false);
    expect(
      referralPayoutFitsTreasury({
        availableKobo: 101_075n,
        amountKobo: 100_000n,
        flwFeeKobo: 1_075n,
      }),
    ).toBe(true);
  });
});

describe("referral env defaults", () => {
  it("keeps referrals off and uses 20% for 12 months unless configured", () => {
    const env = loadEnv({
      DATABASE_URL: "postgresql://localhost:5432/injara",
      TELEGRAM_BOT_TOKEN: "token",
    });
    expect(env.REFERRALS_ENABLED).toBe(false);
    expect(env.REFERRAL_REWARD_BPS).toBe(2000);
    expect(env.REFERRAL_WINDOW_MONTHS).toBe(12);
    expect(env.REFERRAL_MIN_WITHDRAW_KOBO).toBe(100_000);
    expect(env.TELEGRAM_BOT_USERNAME).toBeUndefined();

    const on = loadEnv({
      DATABASE_URL: "postgresql://localhost:5432/injara",
      TELEGRAM_BOT_TOKEN: "token",
      REFERRALS_ENABLED: "true",
      REFERRAL_REWARD_BPS: "1500",
      REFERRAL_WINDOW_MONTHS: "6",
      TELEGRAM_BOT_USERNAME: "  ",
    });
    expect(on.REFERRALS_ENABLED).toBe(true);
    expect(on.REFERRAL_REWARD_BPS).toBe(1500);
    expect(on.REFERRAL_WINDOW_MONTHS).toBe(6);
    expect(on.TELEGRAM_BOT_USERNAME).toBeUndefined();

    const decision = applyCompletedOrderReward([], accrual({ rewardBps: on.REFERRAL_REWARD_BPS, windowMonths: 6, now: new Date("2026-04-01T00:00:00.000Z") }));
    expect(decision.outcome).toBe("created");
    if (decision.outcome === "created") expect(decision.entry.rewardKobo).toBe(37_500n);
  });
});
