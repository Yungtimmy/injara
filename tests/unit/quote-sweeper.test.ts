import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => {
  const orderFindMany = vi.fn();
  const txOrderUpdateMany = vi.fn();
  const txExecuteRaw = vi.fn();
  const txTreasuryFindUnique = vi.fn();
  const txTreasuryUpdate = vi.fn();

  const tx = {
    order: { updateMany: txOrderUpdateMany },
    treasuryState: { findUnique: txTreasuryFindUnique, update: txTreasuryUpdate },
    $executeRaw: txExecuteRaw,
  };

  const prisma = {
    order: { findMany: orderFindMany },
    $transaction: vi.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
  };

  return {
    orderFindMany,
    txOrderUpdateMany,
    txExecuteRaw,
    txTreasuryFindUnique,
    txTreasuryUpdate,
    prisma,
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { sweepExpiredQuotes } from "../../src/workers/quote-sweeper.js";

const makeOrder = (overrides: Record<string, unknown> = {}) => ({
  id: "order_1",
  publicId: "SELL-20261001-AAAA",
  orderType: "SELL",
  // SELL: ngnAmountKobo = gross, feeKobo = platform fee. Reservation made at
  // quote time = gross - fee (payout + FLW fee).
  ngnAmountKobo: 1_000_000n, // NGN 10,000 gross
  feeKobo: 20_000n, // NGN 200 platform fee
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.txOrderUpdateMany.mockResolvedValue({ count: 1 });
  m.txTreasuryFindUnique.mockResolvedValue({ id: 1, reservedNgnKobo: 5_000_000n });
});

describe("sweepExpiredQuotes", () => {
  it("expires an overdue SELL quote and releases its NGN reservation", async () => {
    m.orderFindMany.mockResolvedValue([makeOrder()]);

    const count = await sweepExpiredQuotes();

    expect(count).toBe(1);
    // Order flipped QUOTED -> EXPIRED via CAS.
    expect(m.txOrderUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "order_1", status: "QUOTED" },
        data: { status: "EXPIRED" },
      }),
    );
    // Treasury row locked, then reservation decremented by gross - fee.
    expect(m.txExecuteRaw).toHaveBeenCalled();
    expect(m.txTreasuryUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedNgnKobo: 5_000_000n - (1_000_000n - 20_000n) },
    });
  });

  it("expires an overdue BUY quote without touching the NGN reservation", async () => {
    m.orderFindMany.mockResolvedValue([
      makeOrder({ id: "order_2", publicId: "BUY-20261001-BBBB", orderType: "BUY" }),
    ]);

    const count = await sweepExpiredQuotes();

    expect(count).toBe(1);
    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(1);
    // BUY reserves nothing at quote time: no treasury lock, no counter write.
    expect(m.txExecuteRaw).not.toHaveBeenCalled();
    expect(m.txTreasuryUpdate).not.toHaveBeenCalled();
  });

  it("does not release NGN when another actor claimed the order first (CAS lost)", async () => {
    m.orderFindMany.mockResolvedValue([makeOrder()]);
    m.txOrderUpdateMany.mockResolvedValue({ count: 0 });

    const count = await sweepExpiredQuotes();

    expect(count).toBe(0);
    expect(m.txExecuteRaw).not.toHaveBeenCalled();
    expect(m.txTreasuryUpdate).not.toHaveBeenCalled();
  });

  it("clamps the reservation at zero when the counter is already below the release amount", async () => {
    m.orderFindMany.mockResolvedValue([makeOrder()]);
    m.txTreasuryFindUnique.mockResolvedValue({ id: 1, reservedNgnKobo: 100n });

    await sweepExpiredQuotes();

    expect(m.txTreasuryUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedNgnKobo: 0n },
    });
  });

  it("skips the counter update when the treasury row is missing", async () => {
    m.orderFindMany.mockResolvedValue([makeOrder()]);
    m.txTreasuryFindUnique.mockResolvedValue(null);

    await sweepExpiredQuotes();

    expect(m.txTreasuryUpdate).not.toHaveBeenCalled();
  });

  it("processes every overdue quote in one pass", async () => {
    m.orderFindMany.mockResolvedValue([
      makeOrder({ id: "a" }),
      makeOrder({ id: "b", orderType: "BUY", publicId: "BUY-1" }),
      makeOrder({ id: "c" }),
    ]);

    const count = await sweepExpiredQuotes();

    expect(count).toBe(3);
    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(3);
    // Two SELL releases, treasury counter written twice.
    expect(m.txTreasuryUpdate).toHaveBeenCalledTimes(2);
  });
});
