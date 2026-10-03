import { describe, expect, it } from "vitest";
import {
  classifyPayoutLastError,
  localRetryEligibility,
  nextPayoutReference,
  parseReleaseCommand,
  referencesEverSent,
  releaseRequiresForce,
} from "../../src/services/payout-retry-rules.js";

const NOW = new Date("2026-10-03T14:00:00Z");

const payout = {
  status: "PENDING",
  flutterwaveId: null as string | null,
  flutterwaveReference: "injara_po_sell_20261003_65b1",
  previousReferences: [] as string[],
  retryCount: 0,
};

const deadJob = {
  id: "job1",
  attempts: 5,
  processedAt: null,
  lockedAt: null,
  lastError:
    'DEAD LETTER after 5 attempts: FLW transfer failed: {"status":"error","message":"This request cannot be processed. Please contact your account administrator"}',
  deadLetteredAt: new Date("2026-10-03T05:13:00Z"),
  runAfter: new Date("2026-10-03T05:13:00Z"),
};

describe("nextPayoutReference", () => {
  it("turns the original reference into _r2 and stops after _r5", () => {
    expect(nextPayoutReference("injara_po_sell_20261003_65b1")).toBe(
      "injara_po_sell_20261003_65b1_r2",
    );
    expect(nextPayoutReference("injara_po_sell_20261003_65b1_r2")).toBe(
      "injara_po_sell_20261003_65b1_r3",
    );
    expect(nextPayoutReference("injara_po_sell_20261003_65b1_r5")).toBeNull();
  });

  it("skips a suffix that was already used", () => {
    expect(
      nextPayoutReference("injara_po_sell_20261003_65b1", [
        "injara_po_sell_20261003_65b1_r2",
      ]),
    ).toBe("injara_po_sell_20261003_65b1_r3");
  });
});

describe("referencesEverSent", () => {
  it("includes earlier references and the current one, once each", () => {
    expect(
      referencesEverSent({
        flutterwaveReference: "ref_r2",
        previousReferences: ["ref", "ref"],
      }),
    ).toEqual(["ref", "ref_r2"]);
  });
});

describe("classifyPayoutLastError", () => {
  it("treats today's IP allow-list refusal as definitive", () => {
    expect(classifyPayoutLastError(deadJob.lastError)).toBe("definitive");
  });

  it("treats timeouts and failed lookups as ambiguous", () => {
    expect(classifyPayoutLastError("The operation was aborted due to timeout")).toBe("ambiguous");
    expect(classifyPayoutLastError("fetch failed")).toBe("ambiguous");
    expect(classifyPayoutLastError("HTTP 503")).toBe("ambiguous");
    expect(classifyPayoutLastError(null)).toBe("ambiguous");
  });

  it("treats 5xx and network failures as ambiguous even when wrapped as a transfer error", () => {
    const body = 'FLW transfer failed: {"status":"error","message":"Internal server error"}';
    expect(classifyPayoutLastError(body)).toBe("ambiguous");
    expect(classifyPayoutLastError(`DEAD LETTER after 5 attempts: ${body}`)).toBe("ambiguous");
    expect(classifyPayoutLastError("socket hang up")).toBe("ambiguous");
    expect(classifyPayoutLastError("HTTP 500")).toBe("ambiguous");
    expect(
      classifyPayoutLastError(
        "Couldn't confirm with Flutterwave whether ref was already sent (HTTP 403). Not sending.",
      ),
    ).toBe("ambiguous");
  });

  it("treats known Flutterwave refusals and client errors as definitive", () => {
    expect(classifyPayoutLastError("insufficient balance")).toBe("definitive");
    expect(classifyPayoutLastError("insufficient funds")).toBe("definitive");
    expect(classifyPayoutLastError("account number is invalid")).toBe("definitive");
    expect(classifyPayoutLastError("FLW transfer failed: HTTP 400")).toBe("definitive");
  });
});

describe("localRetryEligibility", () => {
  it("allows a dead-lettered PENDING payout with no Flutterwave id", () => {
    const decision = localRetryEligibility({
      orderType: "SELL",
      orderStatus: "PAYOUT_PROCESSING",
      payout,
      job: deadJob,
      now: NOW,
    });
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.newReference).toBe("injara_po_sell_20261003_65b1_r2");
    }
  });

  it("refuses when Flutterwave already assigned a transfer id", () => {
    const decision = localRetryEligibility({
      orderType: "SELL",
      orderStatus: "PAYOUT_PROCESSING",
      payout: { ...payout, flutterwaveId: "8821" },
      job: deadJob,
      now: NOW,
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toBe("at_flw");
  });

  it("refuses a payout Flutterwave marked failed", () => {
    const decision = localRetryEligibility({
      orderType: "SELL",
      orderStatus: "PAYOUT_FAILED",
      payout: { ...payout, status: "FAILED" },
      job: deadJob,
      now: NOW,
    });
    expect(decision.ok).toBe(false);
  });

  it("does not offer retry while the job is still auto-retrying or locked", () => {
    expect(
      localRetryEligibility({
        orderType: "SELL",
        orderStatus: "PAYOUT_PROCESSING",
        payout,
        job: { ...deadJob, attempts: 3 },
        now: NOW,
      }).ok,
    ).toBe(false);
    expect(
      localRetryEligibility({
        orderType: "SELL",
        orderStatus: "PAYOUT_PROCESSING",
        payout,
        job: { ...deadJob, lockedAt: NOW },
        now: NOW,
      }).ok,
    ).toBe(false);
  });

  it("holds an ambiguous failure for 30 minutes after dead-letter", () => {
    const ambiguous = {
      ...deadJob,
      lastError: "DEAD LETTER after 5 attempts: The operation was aborted due to timeout",
      deadLetteredAt: new Date(NOW.getTime() - 10 * 60_000),
    };
    expect(
      localRetryEligibility({
        orderType: "SELL",
        orderStatus: "PAYOUT_PROCESSING",
        payout,
        job: ambiguous,
        now: NOW,
      }).ok,
    ).toBe(false);

    const ready = {
      ...ambiguous,
      deadLetteredAt: new Date(NOW.getTime() - 31 * 60_000),
    };
    expect(
      localRetryEligibility({
        orderType: "SELL",
        orderStatus: "PAYOUT_PROCESSING",
        payout,
        job: ready,
        now: NOW,
      }).ok,
    ).toBe(true);
  });

  it("does not skip the 30-minute wait for a Flutterwave 500", () => {
    const serverError = {
      ...deadJob,
      lastError:
        'DEAD LETTER after 5 attempts: FLW transfer failed: {"status":"error","message":"Internal server error"}',
      deadLetteredAt: new Date(NOW.getTime() - 10 * 60_000),
    };
    expect(
      localRetryEligibility({
        orderType: "SELL",
        orderStatus: "PAYOUT_PROCESSING",
        payout,
        job: serverError,
        now: NOW,
      }).ok,
    ).toBe(false);

    expect(
      localRetryEligibility({
        orderType: "SELL",
        orderStatus: "PAYOUT_PROCESSING",
        payout,
        job: { ...serverError, deadLetteredAt: new Date(NOW.getTime() - 31 * 60_000) },
        now: NOW,
      }).ok,
    ).toBe(true);
  });
});

describe("release command parsing", () => {
  it("requires an explicit force confirm for payout statuses", () => {
    expect(releaseRequiresForce("SELL", "PAYOUT_PROCESSING")).toBe(true);
    expect(releaseRequiresForce("SELL", "PAYOUT_PENDING")).toBe(true);
    expect(releaseRequiresForce("SELL", "PAYOUT_FAILED")).toBe(true);
    expect(releaseRequiresForce("SELL", "AWAITING_DEPOSIT")).toBe(false);
    expect(releaseRequiresForce("BUY", "AWAITING_PAYMENT")).toBe(false);
  });

  it("parses confirm, confirm force, and an order id", () => {
    expect(parseReleaseCommand("")).toEqual({ kind: "usage" });
    expect(parseReleaseCommand("confirm")).toEqual({ kind: "confirm", force: false });
    expect(parseReleaseCommand("confirm force")).toEqual({ kind: "confirm", force: true });
    expect(parseReleaseCommand("  CONFIRM   FORCE ")).toEqual({ kind: "confirm", force: true });
    expect(parseReleaseCommand("SELL-20261003-65B1")).toEqual({
      kind: "plan",
      publicId: "SELL-20261003-65B1",
    });
  });
});
