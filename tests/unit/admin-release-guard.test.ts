import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  orderFindUnique: vi.fn(),
  payoutFindUnique: vi.fn(),
  lookupTransfersStrict: vi.fn(),
}));

vi.mock("../../src/db/prisma.js", () => ({
  prisma: {
    order: { findUnique: m.orderFindUnique },
    payout: { findUnique: m.payoutFindUnique },
  },
}));
vi.mock("../../src/services/flutterwave.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/flutterwave.js")>();
  return { ...actual, lookupTransfersStrict: m.lookupTransfersStrict };
});
vi.mock("../../src/services/ledger.js", () => ({ postTx: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { planRelease } from "../../src/services/admin-release.js";

function sellOrder(status: string) {
  return {
    id: "ord1",
    publicId: "SELL-20261003-65B1",
    orderType: "SELL",
    status,
    injAmountBase: "1000000000000000000",
    ngnAmountKobo: 1_021_552n,
    feeKobo: 20_432n,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.lookupTransfersStrict.mockResolvedValue({ result: "none" });
  m.payoutFindUnique.mockResolvedValue({
    id: "po1",
    flutterwaveId: null,
    flutterwaveReference: "injara_po_sell_20261003_65b1",
    previousReferences: ["injara_po_sell_20261003_65b1_old"],
    amountKobo: 1_000_045n,
  });
});

describe("planRelease payout guard", () => {
  it("requires force for a payout in progress and points at retry", async () => {
    m.orderFindUnique.mockResolvedValue(sellOrder("PAYOUT_PROCESSING"));

    const plan = await planRelease("SELL-20261003-65B1");

    expect(plan.requiresForce).toBe(true);
    expect(plan.warnings.join(" ")).toContain("CANCELS");
    expect(plan.warnings.join(" ")).toContain("Retry payout");
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith("injara_po_sell_20261003_65b1_old");
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith("injara_po_sell_20261003_65b1");
  });

  it("refuses release when Flutterwave already has a transfer id", async () => {
    m.orderFindUnique.mockResolvedValue(sellOrder("PAYOUT_PROCESSING"));
    m.payoutFindUnique.mockResolvedValue({
      id: "po1",
      flutterwaveId: "8821",
      flutterwaveReference: "injara_po_sell_20261003_65b1",
      previousReferences: [],
      amountKobo: 1_000_045n,
    });

    await expect(planRelease("SELL-20261003-65B1")).rejects.toThrow(/already has Flutterwave transfer 8821/);
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
  });

  it("refuses release when a strict lookup finds a transfer", async () => {
    m.orderFindUnique.mockResolvedValue(sellOrder("PAYOUT_PENDING"));
    m.lookupTransfersStrict.mockResolvedValue({
      result: "found",
      transfers: [{ id: 3, reference: "injara_po_sell_20261003_65b1", status: "NEW" }],
    });

    await expect(planRelease("SELL-20261003-65B1")).rejects.toThrow(/already has a transfer/);
  });

  it("refuses release when the lookup fails", async () => {
    m.orderFindUnique.mockResolvedValue(sellOrder("PAYOUT_FAILED"));
    m.lookupTransfersStrict.mockResolvedValue({ result: "error", reason: "timeout" });

    await expect(planRelease("SELL-20261003-65B1")).rejects.toThrow(
      /Couldn't confirm with Flutterwave/,
    );
  });

  it("does not force a sell that is still waiting for the deposit", async () => {
    m.orderFindUnique.mockResolvedValue(sellOrder("AWAITING_DEPOSIT"));

    const plan = await planRelease("SELL-20261003-65B1");

    expect(plan.requiresForce).toBe(false);
    expect(plan.warnings.join(" ")).not.toContain("CANCELS");
    expect(m.payoutFindUnique).not.toHaveBeenCalled();
  });
});
