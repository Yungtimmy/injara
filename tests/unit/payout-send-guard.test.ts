import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const orderUpdate = vi.fn();
  const payoutUpdate = vi.fn();
  const lookupTransfersStrict = vi.fn();
  const initiateTransfer = vi.fn();
  const decryptAccountNumber = vi.fn();
  const notifyAdmin = vi.fn();
  return {
    orderUpdate,
    payoutUpdate,
    lookupTransfersStrict,
    initiateTransfer,
    decryptAccountNumber,
    notifyAdmin,
    prisma: {
      order: {
        findUniqueOrThrow: vi.fn(),
        findUnique: vi.fn(),
        update: orderUpdate,
      },
      payout: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        update: payoutUpdate,
      },
      $transaction: vi.fn(),
    },
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/flutterwave.js", () => ({
  lookupTransfersStrict: m.lookupTransfersStrict,
  initiateTransfer: m.initiateTransfer,
}));
vi.mock("../../src/services/treasury.js", () => ({
  refreshTreasuryNgnBestEffort: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/banking.js", () => ({
  decryptAccountNumber: m.decryptAccountNumber,
}));
vi.mock("../../src/services/notifications.js", () => ({
  notifyAdmin: m.notifyAdmin,
}));
vi.mock("../../src/services/ledger.js", () => ({ postTx: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { FLW_PAYOUT_FEE_KOBO } from "../../src/config/constants.js";
import { refreshTreasuryNgnBestEffort } from "../../src/services/treasury.js";
import { completePayoutFromWebhook, processPayoutNgn } from "../../src/workers/processors/payout-ngn.js";

const order = {
  id: "ord1",
  publicId: "SELL-20261003-65B1",
  status: "PAYOUT_PROCESSING",
  orderType: "SELL",
  bankAccountId: "bank1",
  injAmountBase: "1000000000000000000",
  ngnAmountKobo: 1_021_552n,
  feeKobo: 20_432n,
};

const payout = {
  id: "po1",
  orderId: "ord1",
  status: "PENDING",
  flutterwaveId: null,
  flutterwaveReference: "injara_po_sell_20261003_65b1_r2",
  previousReferences: ["injara_po_sell_20261003_65b1"],
  amountKobo: 1_000_045n,
  accountBank: "058",
  retryCount: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.prisma.order.findUniqueOrThrow.mockResolvedValue(order);
  m.prisma.payout.findUnique.mockResolvedValue(payout);
  m.orderUpdate.mockResolvedValue(order);
  m.payoutUpdate.mockResolvedValue(payout);
  m.decryptAccountNumber.mockResolvedValue("0123456789");
  m.notifyAdmin.mockResolvedValue(undefined);
});

describe("processPayoutNgn lookup guard", () => {
  it("does not send when a reference lookup fails", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "error", reason: "HTTP 403" });

    await expect(processPayoutNgn({ payload: { orderId: "ord1" } })).rejects.toThrow(
      /Couldn't confirm with Flutterwave/,
    );

    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.decryptAccountNumber).not.toHaveBeenCalled();
    expect(refreshTreasuryNgnBestEffort).not.toHaveBeenCalled();
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith("injara_po_sell_20261003_65b1");
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith("injara_po_sell_20261003_65b1_r2");
  });

  it("does not send when an earlier reference already has a transfer", async () => {
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => {
      if (reference.endsWith("_r2")) return { result: "none" };
      return {
        result: "found",
        transfers: [{ id: 42, reference, status: "successful" }],
      };
    });

    await processPayoutNgn({ payload: { orderId: "ord1" } });

    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("sends only after every reference comes back empty", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "none" });
    m.initiateTransfer.mockResolvedValue({ id: 99, reference: payout.flutterwaveReference, status: "NEW" });

    await processPayoutNgn({ payload: { orderId: "ord1" } });

    const balanceOrder = vi.mocked(refreshTreasuryNgnBestEffort).mock.invocationCallOrder;
    const lookupOrder = m.lookupTransfersStrict.mock.invocationCallOrder;
    const sendOrder = m.initiateTransfer.mock.invocationCallOrder;
    expect(lookupOrder.length).toBeGreaterThan(0);
    expect(balanceOrder).toHaveLength(1);
    expect(sendOrder).toHaveLength(1);
    expect(Math.max(...lookupOrder)).toBeLessThan(balanceOrder[0]!);
    expect(balanceOrder[0]!).toBeLessThan(sendOrder[0]!);
    expect(m.initiateTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ reference: "injara_po_sell_20261003_65b1_r2" }),
    );
  });

  it("does not treat another reference's transfer as this payout's", async () => {
    m.lookupTransfersStrict.mockResolvedValue({
      result: "found",
      transfers: [{ id: 7, reference: "someone_else", status: "successful" }],
    });
    m.initiateTransfer.mockResolvedValue({ id: 99, reference: payout.flutterwaveReference, status: "NEW" });

    await processPayoutNgn({ payload: { orderId: "ord1" } });

    expect(m.initiateTransfer).toHaveBeenCalled();
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not fail the current attempt when an earlier reference failed", async () => {
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => {
      if (reference.endsWith("_r2")) return { result: "none" };
      return {
        result: "found",
        transfers: [{ id: 42, reference, status: "failed", complete_message: "old attempt" }],
      };
    });

    await processPayoutNgn({ payload: { orderId: "ord1" } });

    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(refreshTreasuryNgnBestEffort).not.toHaveBeenCalled();
    expect(m.payoutUpdate).not.toHaveBeenCalled();
    expect(m.orderUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PAYOUT_FAILED" }) }),
    );
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("left unchanged"));
  });

  it("debits the saved balance once when an earlier reference already paid", async () => {
    expect(FLW_PAYOUT_FEE_KOBO).toBe(1075n);
    const balance = 5_000_000n;
    const reserved = 5_000_000n;
    const tx = {
      payout: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          amountKobo: payout.amountKobo,
          retryCount: payout.retryCount,
          flutterwaveId: "42",
        }),
      },
      order: { update: vi.fn().mockResolvedValue(order) },
      outboxJob: { create: vi.fn().mockResolvedValue({}) },
      $executeRaw: vi.fn(),
      treasuryState: {
        findUnique: vi.fn().mockResolvedValue({
          flwAvailableNgnKobo: balance,
          reservedNgnKobo: reserved,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    m.prisma.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => {
      if (reference.endsWith("_r2")) return { result: "none" };
      return {
        result: "found",
        transfers: [{ id: 42, reference, status: "successful" }],
      };
    });

    await processPayoutNgn({ payload: { orderId: "ord1" } });

    expect(refreshTreasuryNgnBestEffort).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(tx.treasuryState.update).toHaveBeenCalledTimes(1);
    expect(tx.treasuryState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        reservedNgnKobo: reserved - payout.amountKobo - 1075n,
        flwAvailableNgnKobo: balance - payout.amountKobo - 1075n,
      },
    });

    tx.payout.updateMany.mockResolvedValue({ count: 0 });
    await processPayoutNgn({ payload: { orderId: "ord1" } });

    expect(tx.treasuryState.update).toHaveBeenCalledTimes(1);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });
});

describe("completePayoutFromWebhook earlier references", () => {
  it("looks up previous references, not only the current one", async () => {
    m.prisma.payout.findMany.mockResolvedValue([]);

    await completePayoutFromWebhook("injara_po_sell_20261003_65b1", "successful", "42");

    expect(m.prisma.payout.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { flutterwaveReference: "injara_po_sell_20261003_65b1" },
            { previousReferences: { has: "injara_po_sell_20261003_65b1" } },
          ],
        },
      }),
    );
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("completes a late success that matches an earlier reference", async () => {
    const tx = {
      payout: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          amountKobo: payout.amountKobo,
          retryCount: 1,
          flutterwaveId: "42",
        }),
        update: vi.fn().mockResolvedValue({ retryCount: 1, flutterwaveId: "42" }),
      },
      order: { update: vi.fn().mockResolvedValue(order) },
      outboxJob: { create: vi.fn().mockResolvedValue({}) },
      $executeRaw: vi.fn(),
      treasuryState: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    m.prisma.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<void>) => fn(tx));
    m.prisma.payout.findMany.mockResolvedValue([
      { ...payout, flutterwaveId: null, status: "PENDING" },
    ]);
    m.prisma.order.findUniqueOrThrow.mockResolvedValue(order);

    await completePayoutFromWebhook("injara_po_sell_20261003_65b1", "SUCCESSFUL", "42");

    expect(m.prisma.$transaction).toHaveBeenCalled();
    expect(tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "COMPLETED" }) }),
    );
  });

  it("stops when the webhook transfer id differs from the one already stored", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      { ...payout, status: "PENDING", flutterwaveId: "42" },
    ]);

    await completePayoutFromWebhook("injara_po_sell_20261003_65b1", "successful", "99");

    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("POSSIBLE DOUBLE PAYOUT"));
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not fail the current attempt when an earlier reference is reported failed", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      { ...payout, status: "PENDING", flutterwaveId: null },
    ]);

    await completePayoutFromWebhook("injara_po_sell_20261003_65b1", "FAILED", "42");

    expect(m.payoutUpdate).not.toHaveBeenCalled();
    expect(m.orderUpdate).not.toHaveBeenCalled();
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("left unchanged"));
  });

  it("still fails the payout when the current reference is rejected", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      { ...payout, status: "PENDING", flutterwaveId: null },
    ]);
    m.prisma.order.findUniqueOrThrow.mockResolvedValue(order);
    const tx = {
      payout: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      order: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    m.prisma.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<void>) => fn(tx));

    await completePayoutFromWebhook(payout.flutterwaveReference, "failed", "42");

    expect(tx.payout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { in: ["PENDING", "PROCESSING"] } }),
        data: expect.objectContaining({ status: "FAILED" }),
      }),
    );
    expect(tx.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PAYOUT_FAILED" }) }),
    );
  });

  it("does not fail the order when completion already won the payout row", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      { ...payout, status: "PENDING", flutterwaveId: null },
    ]);
    m.prisma.order.findUniqueOrThrow.mockResolvedValue(order);
    const tx = {
      payout: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      order: { updateMany: vi.fn() },
    };
    m.prisma.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<void>) => fn(tx));

    await completePayoutFromWebhook(payout.flutterwaveReference, "failed", "42");

    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });
});
