import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const tx = {
    payout: {
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    order: { update: vi.fn(), updateMany: vi.fn() },
    treasuryState: { findUnique: vi.fn(), update: vi.fn() },
    outboxJob: { create: vi.fn() },
    $executeRaw: vi.fn(),
  };
  return {
    tx,
    lookupTransfersStrict: vi.fn(),
    initiateTransfer: vi.fn(),
    getNgnBalanceKobo: vi.fn(),
    notifyAdmin: vi.fn(),
    postTx: vi.fn(),
    prisma: {
      order: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
      payout: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
      },
      outboxJob: { findFirst: vi.fn() },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/flutterwave.js", () => ({
  lookupTransfersStrict: m.lookupTransfersStrict,
  initiateTransfer: m.initiateTransfer,
  getNgnBalanceKobo: m.getNgnBalanceKobo,
}));
vi.mock("../../src/services/notifications.js", () => ({ notifyAdmin: m.notifyAdmin }));
vi.mock("../../src/services/ledger.js", () => ({ postTx: m.postTx }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { InMemorySweepBudget } from "../../src/services/payout-sweep-budget.js";
import { syncPayoutStatus } from "../../src/services/payout-retry.js";
import { sweepStuckPayoutStatuses } from "../../src/workers/payout-status-sweeper.js";
import {
  PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
} from "../../src/config/constants.js";
import { completePayoutFromWebhook } from "../../src/workers/processors/payout-ngn.js";

const NOW = new Date("2026-10-03T15:00:00.000Z");
const PUBLIC_ID = "SELL-20261003-F9CB";
const REFERENCE = "injara_po_sell_20261003_f9cb";

const order = {
  id: "ord1",
  publicId: PUBLIC_ID,
  orderType: "SELL",
  status: "PAYOUT_PROCESSING",
  injAmountBase: "9000000000000000000",
  ngnAmountKobo: 1_000_000n,
  feeKobo: 20_000n,
  user: { username: "ada", firstName: "Ada", telegramId: "1" },
};

const payout = {
  id: "po1",
  orderId: "ord1",
  status: "PENDING",
  amountKobo: 900_000n,
  flutterwaveId: "99" as string | null,
  flutterwaveReference: REFERENCE,
  previousReferences: [] as string[],
  retryCount: 0,
  createdAt: new Date(NOW.getTime() - 20 * 60_000),
  statusCheckedAt: null as Date | null,
};

beforeEach(() => {
  vi.clearAllMocks();
  let completions = 0;
  m.tx.payout.updateMany.mockImplementation(async () => {
    completions += 1;
    return { count: completions === 1 ? 1 : 0 };
  });
  m.tx.payout.findUnique.mockResolvedValue({
    amountKobo: payout.amountKobo,
    retryCount: 0,
    flutterwaveId: "99",
  });
  m.tx.order.update.mockResolvedValue(order);
  m.tx.order.updateMany.mockResolvedValue({ count: 1 });
  m.tx.treasuryState.findUnique.mockResolvedValue({
    reservedNgnKobo: 901_075n,
    flwAvailableNgnKobo: 5_000_000n,
  });
  m.tx.treasuryState.update.mockResolvedValue({});
  m.tx.outboxJob.create.mockResolvedValue({});
  m.tx.$executeRaw.mockResolvedValue(1);
  m.postTx.mockResolvedValue(undefined);
  m.notifyAdmin.mockResolvedValue(undefined);
  m.prisma.payout.update.mockResolvedValue({});
  m.prisma.payout.updateMany.mockResolvedValue({ count: 1 });
  m.prisma.outboxJob.findFirst.mockResolvedValue(null);
  m.prisma.order.findUnique.mockResolvedValue(order);
  m.prisma.order.findUniqueOrThrow.mockResolvedValue(order);
  m.prisma.payout.findUnique.mockResolvedValue(payout);
  m.prisma.payout.findMany.mockImplementation(async (args: { where?: { OR?: unknown; status?: unknown } }) => {
    if (args?.where?.OR && !args.where.status) return [payout];
    return [
      {
        ...payout,
        order: {
          publicId: PUBLIC_ID,
          payoutPendingAt: payout.createdAt,
          status: "PAYOUT_PROCESSING",
        },
      },
    ];
  });
  m.lookupTransfersStrict.mockResolvedValue({
    result: "found",
    transfers: [{ id: 99, reference: REFERENCE, status: "successful" }],
  });
  m.prisma.$transaction.mockImplementation(async (fn: (client: typeof m.tx) => Promise<unknown>) => fn(m.tx));
});

describe("payout status sync races the transfer webhook", () => {
  it("books the ledger and releases the reservation once when Sync and the webhook both see success", async () => {
    await Promise.all([
      syncPayoutStatus(PUBLIC_ID),
      completePayoutFromWebhook(REFERENCE, "SUCCESSFUL", "99"),
    ]);

    expect(m.postTx).toHaveBeenCalledTimes(3);
    expect(m.tx.treasuryState.update).toHaveBeenCalledTimes(1);
    expect(m.tx.outboxJob.create).toHaveBeenCalledTimes(1);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.tx.order.update).toHaveBeenCalledTimes(1);
  });

  it("does the same when the worker sweep overlaps the webhook", async () => {
    await Promise.all([
      sweepStuckPayoutStatuses(NOW, {
        budget: new InMemorySweepBudget(),
        limits: {
          hourly: PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
          daily: PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
          monthly: PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
        },
      }),
      completePayoutFromWebhook(REFERENCE, "successful", "99"),
    ]);

    expect(m.postTx).toHaveBeenCalledTimes(3);
    expect(m.tx.treasuryState.update).toHaveBeenCalledTimes(1);
    expect(m.tx.outboxJob.create).toHaveBeenCalledTimes(1);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("does not let a late failure undo a completion that already won", async () => {
    m.lookupTransfersStrict.mockResolvedValue({
      result: "found",
      transfers: [{ id: 99, reference: REFERENCE, status: "failed" }],
    });
    // The success transaction wins the row. The failure update then matches nothing.
    let calls = 0;
    m.tx.payout.updateMany.mockImplementation(async (args: { data?: { status?: string } }) => {
      calls += 1;
      if (args.data?.status === "SUCCESSFUL") return { count: calls === 1 ? 1 : 0 };
      return { count: 0 };
    });

    await completePayoutFromWebhook(REFERENCE, "SUCCESSFUL", "99");
    await syncPayoutStatus(PUBLIC_ID);

    expect(m.postTx).toHaveBeenCalledTimes(3);
    expect(m.tx.treasuryState.update).toHaveBeenCalledTimes(1);
    expect(m.tx.order.updateMany).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });
});
