import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const processPayoutNgn = vi.fn();
  const alertDeadLetteredJob = vi.fn();
  return {
    processPayoutNgn,
    alertDeadLetteredJob,
    outboxUpdate: vi.fn(),
    prisma: {
      outboxJob: { update: vi.fn(), findUnique: vi.fn() },
      order: { findUnique: vi.fn() },
      payout: { findUnique: vi.fn() },
      nGNPoolAlertState: { upsert: vi.fn() },
    },
    notifyAdmin: vi.fn(),
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/notifications.js", () => ({
  notifyBuyComplete: vi.fn(),
  notifySellComplete: vi.fn(),
  notifyAdmin: m.notifyAdmin,
}));
vi.mock("../../src/workers/processors/payout-ngn.js", () => ({
  processPayoutNgn: m.processPayoutNgn,
  completePayoutFromWebhook: vi.fn(),
}));
vi.mock("../../src/workers/processors/flw-charge.js", () => ({ processFlwCharge: vi.fn() }));
vi.mock("../../src/workers/processors/send-inj.js", () => ({ processSendInj: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { processOutboxJob } from "../../src/workers/outbox-processor.js";

beforeEach(() => {
  vi.clearAllMocks();
  m.prisma.outboxJob.update.mockResolvedValue({});
  m.notifyAdmin.mockResolvedValue(undefined);
  m.prisma.nGNPoolAlertState.upsert.mockResolvedValue({});
});

describe("payout dead-letter", () => {
  it("stamps deadLetteredAt and alerts with a Retry button", async () => {
    m.processPayoutNgn.mockRejectedValue(
      new Error("This request cannot be processed. Please contact your account administrator"),
    );
    m.prisma.order.findUnique.mockResolvedValue({
      id: "ord1",
      publicId: "SELL-20261003-65B1",
      orderType: "SELL",
      status: "PAYOUT_PROCESSING",
      ngnAmountKobo: 1_021_552n,
      feeKobo: 20_432n,
      injAmountBase: "1000000000000000000",
      user: { username: "chioma", firstName: "Chioma", telegramId: "555" },
    });
    m.prisma.payout.findUnique.mockResolvedValue({
      status: "PENDING",
      flutterwaveId: null,
      flutterwaveReference: "injara_po_sell_20261003_65b1",
      previousReferences: [],
      retryCount: 0,
      amountKobo: 1_000_045n,
    });
    m.prisma.outboxJob.findUnique.mockResolvedValue({
      id: "job1",
      attempts: 5,
      processedAt: null,
      lockedAt: null,
      lastError: "DEAD LETTER after 5 attempts: contact your account administrator",
      deadLetteredAt: new Date("2026-10-03T05:13:00Z"),
      runAfter: new Date("2026-10-03T05:13:00Z"),
    });

    const { alertDeadLetteredJob } = await import("../../src/services/dead-letter-alert.js");
    await processOutboxJob({
      id: "job1",
      kind: "payout-ngn",
      attempts: 4,
      payload: { orderId: "ord1" },
    });

    expect(m.prisma.outboxJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          attempts: 5,
          deadLetteredAt: expect.any(Date),
          lockedAt: null,
        }),
      }),
    );

    await alertDeadLetteredJob(
      { id: "job1", kind: "payout-ngn", payload: { orderId: "ord1" } },
      "This request cannot be processed. Please contact your account administrator",
    );

    expect(m.notifyAdmin).toHaveBeenCalledWith(
      expect.stringContaining("SELL-20261003-65B1"),
      expect.objectContaining({
        reply_markup: {
          inline_keyboard: expect.arrayContaining([
            [expect.objectContaining({ callback_data: "a:retry:SELL-20261003-65B1" })],
          ]),
        },
      }),
    );
  });
});
