import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const tx = {
    order: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    payout: { findUnique: vi.fn() },
    auditLog: { findFirst: vi.fn(), create: vi.fn() },
    treasuryState: { findUnique: vi.fn(), update: vi.fn() },
    referralWithdrawal: { findMany: vi.fn() },
    $executeRaw: vi.fn(),
  };
  return {
    tx,
    orderFindMany: vi.fn(),
    treasuryFindUnique: vi.fn(),
    referralFindMany: vi.fn(),
    payoutFindMany: vi.fn(),
    auditFindMany: vi.fn(),
    transaction: vi.fn(async (cb: (trx: typeof tx) => unknown) => cb(tx)),
    notifyAdmin: vi.fn(async () => {}),
  };
});

vi.mock("../../src/db/prisma.js", () => ({
  prisma: {
    order: { findMany: m.orderFindMany },
    treasuryState: { findUnique: m.treasuryFindUnique },
    referralWithdrawal: { findMany: m.referralFindMany },
    payout: { findMany: m.payoutFindMany },
    auditLog: { findMany: m.auditFindMany },
    $transaction: m.transaction,
  },
}));
vi.mock("../../src/config/env.js", () => ({
  getEnv: () => ({ STALE_RESERVATION_RELEASE_MIN: 30 }),
}));
vi.mock("../../src/services/notifications.js", () => ({ notifyAdmin: m.notifyAdmin }));
vi.mock("../../src/services/ledger.js", () => ({ postTx: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { sweepStaleReservations } from "../../src/services/stale-reservation-run.js";

const NOW = new Date("2026-10-19T09:23:00.000Z");

function expiredSell() {
  return {
    id: "sell-1",
    publicId: "SELL-20261019-AAAA",
    orderType: "SELL" as const,
    status: "EXPIRED",
    ngnAmountKobo: 980_000n,
    feeKobo: 0n,
    injAmountBase: "1000000000000000000",
    depositInjBase: "0",
    quoteExpiresAt: new Date(NOW.getTime() - 50 * 60_000),
    depositWindowEndsAt: new Date(NOW.getTime() - 40 * 60_000),
    paymentWindowEndsAt: null,
    quotedAt: new Date(NOW.getTime() - 60 * 60_000),
    flwTransactionId: null,
    paymentLink: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.treasuryFindUnique.mockResolvedValue({
    id: 1,
    reservedNgnKobo: 980_000n,
    reservedInjBase: "0",
  });
  m.orderFindMany.mockImplementation(async (args: { where?: { orderType?: string; OR?: unknown } }) => {
    if (args.where?.OR) return [];
    if (args.where?.orderType === "SELL") return [expiredSell()];
    return [];
  });
  m.referralFindMany.mockResolvedValue([]);
  m.payoutFindMany.mockResolvedValue([]);
  m.auditFindMany.mockResolvedValue([]);
  m.tx.order.findMany.mockResolvedValue([]);
  m.tx.referralWithdrawal.findMany.mockResolvedValue([]);
  m.tx.treasuryState.findUnique.mockResolvedValue({
    id: 1,
    reservedNgnKobo: 980_000n,
    reservedInjBase: "0",
  });
  m.tx.payout.findUnique.mockResolvedValue(null);
  m.tx.auditLog.findFirst.mockResolvedValue(null);
  m.tx.auditLog.create.mockResolvedValue({ id: "audit-1" });
  m.tx.order.updateMany.mockResolvedValue({ count: 1 });
});

describe("sweepStaleReservations", () => {
  it("releases an expired sell and records the order reference and amount", async () => {
    m.tx.order.findUnique.mockResolvedValue(expiredSell());

    const result = await sweepStaleReservations({ now: NOW, notify: m.notifyAdmin });

    expect(result.releases).toEqual([
      expect.objectContaining({
        publicId: "SELL-20261019-AAAA",
        asset: "NGN",
        amount: 980_000n,
      }),
    ]);
    expect(m.tx.treasuryState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedNgnKobo: 0n },
    });
    expect(m.tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entityId: "sell-1",
          after: expect.objectContaining({
            publicId: "SELL-20261019-AAAA",
            amount: "980000",
            asset: "NGN",
          }),
        }),
      }),
    );
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("SELL-20261019-AAAA"));
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("NGN 9800.00"));
  });

  it("does not touch an order that moved into a payout before the release", async () => {
    m.tx.order.findUnique.mockResolvedValue({ ...expiredSell(), status: "PAYOUT_PROCESSING" });

    const result = await sweepStaleReservations({ now: NOW, notify: m.notifyAdmin });

    expect(result.releases).toEqual([]);
    expect(m.tx.treasuryState.update).not.toHaveBeenCalled();
    expect(m.tx.auditLog.create).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
  });

  it("does not release an order that already has a payout row", async () => {
    m.tx.order.findUnique.mockResolvedValue(expiredSell());
    m.tx.payout.findUnique.mockResolvedValue({ status: "PENDING" });

    const result = await sweepStaleReservations({ now: NOW, notify: m.notifyAdmin });

    expect(result.releases).toEqual([]);
    expect(m.tx.treasuryState.update).not.toHaveBeenCalled();
  });

  it("walks past expired quotes that were already given back and frees the later one", async () => {
    const alreadyReleased = Array.from({ length: 100 }, (_, index) => ({
      ...expiredSell(),
      id: `old-${index}`,
      publicId: `SELL-OLD-${index}`,
      quotedAt: new Date(NOW.getTime() - (400 - index) * 60_000),
      ngnAmountKobo: 1_000n,
    }));
    const leaked = {
      ...expiredSell(),
      id: "leaked",
      publicId: "SELL-LEAKED",
      quotedAt: new Date(NOW.getTime() - 45 * 60_000),
      ngnAmountKobo: 980_000n,
    };
    const rows = [...alreadyReleased, leaked];

    m.orderFindMany.mockImplementation(async (args: {
      where?: { orderType?: string; OR?: unknown };
      skip?: number;
      take?: number;
    }) => {
      if (args.where?.OR) return [];
      if (args.where?.orderType !== "SELL") return [];
      const skip = args.skip ?? 0;
      const take = args.take ?? rows.length;
      return rows.slice(skip, skip + take);
    });
    m.auditFindMany.mockImplementation(async (args: { where?: { entityId?: { in?: string[] } } }) => {
      const ids = args.where?.entityId?.in ?? [];
      return ids.filter((id) => id.startsWith("old-")).map((entityId) => ({ entityId }));
    });
    m.tx.order.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
      return rows.find((row) => row.id === args.where.id) ?? null;
    });

    const result = await sweepStaleReservations({ now: NOW, notify: m.notifyAdmin });

    expect(result.releases).toEqual([
      expect.objectContaining({ publicId: "SELL-LEAKED", amount: 980_000n, asset: "NGN" }),
    ]);
    expect(m.tx.treasuryState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedNgnKobo: 0n },
    });
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("SELL-LEAKED"));
  });
});
