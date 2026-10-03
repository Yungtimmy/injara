import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const tx = {
    payout: { updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
    outboxJob: { updateMany: vi.fn(), create: vi.fn() },
    order: { updateMany: vi.fn() },
  };
  return {
    tx,
    lookupTransfersStrict: vi.fn(),
    getNgnBalanceKobo: vi.fn(),
    notifyAdmin: vi.fn(),
    env: { REQUIRE_ADMIN_2FA: false, ADMIN_TOTP_SECRET: "" },
    prisma: {
      order: { findUnique: vi.fn(), findMany: vi.fn() },
      payout: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
      outboxJob: { findFirst: vi.fn(), findMany: vi.fn() },
      user: { findUnique: vi.fn() },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/config/env.js", () => ({ getEnv: () => m.env }));
vi.mock("../../src/services/flutterwave.js", () => ({
  lookupTransfersStrict: m.lookupTransfersStrict,
  getNgnBalanceKobo: m.getNgnBalanceKobo,
}));
vi.mock("../../src/services/notifications.js", () => ({ notifyAdmin: m.notifyAdmin }));
vi.mock("../../src/utils/totp.js", () => ({ verifyTOTP: (code: string) => code === "123456" }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/workers/processors/payout-ngn.js", () => ({
  completePayoutFromWebhook: vi.fn(),
}));

import { completePayoutFromWebhook } from "../../src/workers/processors/payout-ngn.js";
import {
  clearPendingRetryPlans,
  executePayoutRetry,
  planPayoutRetry,
  stageRetryPlan,
  syncPayoutStatus,
} from "../../src/services/payout-retry.js";

const NOW = new Date("2026-10-03T14:00:00Z");

const order = {
  id: "ord1",
  publicId: "SELL-20261003-65B1",
  orderType: "SELL",
  status: "PAYOUT_PROCESSING",
  ngnAmountKobo: 1_021_552n,
  feeKobo: 20_432n,
  user: { username: "chioma", firstName: "Chioma", telegramId: "555" },
};

const payout = {
  id: "po1",
  orderId: "ord1",
  status: "PENDING",
  flutterwaveId: null as string | null,
  flutterwaveReference: "injara_po_sell_20261003_65b1",
  previousReferences: [] as string[],
  retryCount: 0,
  amountKobo: 1_000_045n,
  accountBank: "058",
  resolvedName: "CHIOMA A.",
  completeMessage: null as string | null,
};

const job = {
  id: "job1",
  attempts: 5,
  processedAt: null,
  lockedAt: null,
  lastError:
    'DEAD LETTER after 5 attempts: FLW transfer failed: {"status":"error","message":"This request cannot be processed. Please contact your account administrator"}',
  deadLetteredAt: new Date("2026-10-03T05:13:00Z"),
  runAfter: new Date("2026-10-03T05:13:00Z"),
  payload: { orderId: "ord1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  clearPendingRetryPlans();
  m.env.REQUIRE_ADMIN_2FA = false;
  m.prisma.order.findUnique.mockResolvedValue(order);
  m.prisma.payout.findUnique.mockResolvedValue(payout);
  m.prisma.outboxJob.findFirst.mockResolvedValue(job);
  m.prisma.user.findUnique.mockResolvedValue({ id: "admin-user", username: "ops" });
  m.lookupTransfersStrict.mockResolvedValue({ result: "none" });
  m.getNgnBalanceKobo.mockResolvedValue(41_233_000n);
  m.notifyAdmin.mockResolvedValue(undefined);
  m.tx.payout.updateMany.mockResolvedValue({ count: 1 });
  m.prisma.payout.updateMany.mockResolvedValue({ count: 1 });
  m.tx.auditLog.create.mockResolvedValue({ id: "audit1" });
  m.tx.outboxJob.updateMany.mockResolvedValue({ count: 1 });
  m.tx.order.updateMany.mockResolvedValue({ count: 1 });
  m.prisma.$transaction.mockImplementation(async (fn: (client: typeof m.tx) => Promise<unknown>) => fn(m.tx));
});

describe("executePayoutRetry", () => {
  it("mints a fresh reference, resets the dead-lettered job, and writes an audit row", async () => {
    await planPayoutRetry(order.publicId, { now: NOW, stageFor: 42 });
    const result = await executePayoutRetry({
      publicId: order.publicId,
      adminTelegramId: 42,
      now: NOW,
    });

    expect(result.newReference).toBe("injara_po_sell_20261003_65b1_r2");
    expect(m.tx.payout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "po1",
          status: "PENDING",
          flutterwaveId: null,
          flutterwaveReference: "injara_po_sell_20261003_65b1",
        },
        data: expect.objectContaining({
          flutterwaveReference: "injara_po_sell_20261003_65b1_r2",
          retryCount: { increment: 1 },
          statusCheckAttempts: 0,
          statusCheckGaveUpAt: null,
          statusAbsentAlertedAt: null,
          statusCheckedAt: NOW,
        }),
      }),
    );
    expect(m.tx.outboxJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job1", processedAt: null, lockedAt: null },
        data: expect.objectContaining({
          attempts: 0,
          lockedAt: null,
          lockedBy: null,
          deadLetteredAt: null,
          runAfter: NOW,
        }),
      }),
    );
    expect(m.tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorUserId: "admin-user",
          actorType: "admin",
          action: "payout.retry",
          entityType: "payout",
          entityId: "po1",
        }),
      }),
    );
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("_r2"));
  });

  it("refuses to resend when any earlier lookup finds a transfer", async () => {
    m.lookupTransfersStrict.mockResolvedValue({
      result: "found",
      transfers: [{ id: 9, reference: payout.flutterwaveReference, status: "NEW" }],
    });
    stageRetryPlan(42, order.publicId, NOW.getTime());

    await expect(
      executePayoutRetry({ publicId: order.publicId, adminTelegramId: 42, now: NOW }),
    ).rejects.toThrow(/already has a transfer/);
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses to resend when the lookup fails", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "error", reason: "HTTP 403" });
    stageRetryPlan(42, order.publicId, NOW.getTime());

    await expect(
      executePayoutRetry({ publicId: order.publicId, adminTelegramId: 42, now: NOW }),
    ).rejects.toThrow(/Couldn't confirm with Flutterwave/);
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses when the payout already has a Flutterwave id", async () => {
    m.prisma.payout.findUnique.mockResolvedValue({ ...payout, flutterwaveId: "8821" });
    stageRetryPlan(42, order.publicId, NOW.getTime());

    await expect(
      executePayoutRetry({ publicId: order.publicId, adminTelegramId: 42, now: NOW }),
    ).rejects.toThrow(/At Flutterwave/);
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not record an old-reference failure as the current attempt", async () => {
    m.prisma.payout.findUnique.mockResolvedValue({
      ...payout,
      flutterwaveReference: "injara_po_sell_20261003_65b1_r2",
      previousReferences: ["injara_po_sell_20261003_65b1"],
    });
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => {
      if (reference.endsWith("_r2")) return { result: "none" };
      return {
        result: "found",
        transfers: [{ id: 42, reference, status: "FAILED" }],
      };
    });

    const text = await syncPayoutStatus(order.publicId);

    expect(text).toContain("left unchanged");
    expect(text).not.toContain("rejected the transfer");
    expect(completePayoutFromWebhook).toHaveBeenCalledWith(
      "injara_po_sell_20261003_65b1",
      "failed",
      "42",
    );
    expect(m.prisma.payout.update).not.toHaveBeenCalled();
  });

  it("still honours a success on an earlier reference", async () => {
    m.prisma.payout.findUnique.mockResolvedValue({
      ...payout,
      flutterwaveReference: "injara_po_sell_20261003_65b1_r2",
      previousReferences: ["injara_po_sell_20261003_65b1"],
    });
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => {
      if (reference.endsWith("_r2")) return { result: "none" };
      return {
        result: "found",
        transfers: [{ id: 42, reference, status: "successful" }],
      };
    });

    const text = await syncPayoutStatus(order.publicId);

    expect(text).toContain("paid");
    expect(completePayoutFromWebhook).toHaveBeenCalledWith(
      "injara_po_sell_20261003_65b1",
      "successful",
      "42",
    );
  });

  it("aborts when the compare-and-swap loses the race", async () => {
    m.tx.payout.updateMany.mockResolvedValue({ count: 0 });
    stageRetryPlan(42, order.publicId, NOW.getTime());

    await expect(
      executePayoutRetry({ publicId: order.publicId, adminTelegramId: 42, now: NOW }),
    ).rejects.toThrow(/State changed/);
  });
});
