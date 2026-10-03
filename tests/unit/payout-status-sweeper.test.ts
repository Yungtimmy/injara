import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PAYOUT_RETRY_SUFFIX_CAP,
  PAYOUT_STATUS_SYNC_AFTER_MS,
  PAYOUT_STATUS_SYNC_BATCH,
  PAYOUT_STATUS_SYNC_INTERVAL_MS,
  PAYOUT_STATUS_SYNC_TICK_MS,
} from "../../src/config/constants.js";

const m = vi.hoisted(() => ({
  lookupTransfersStrict: vi.fn(),
  initiateTransfer: vi.fn(),
  getNgnBalanceKobo: vi.fn(),
  notifyAdmin: vi.fn(),
  completePayoutFromWebhook: vi.fn(),
  prisma: {
    order: { findUnique: vi.fn() },
    payout: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    outboxJob: { findFirst: vi.fn() },
  },
}));

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/flutterwave.js", () => ({
  lookupTransfersStrict: m.lookupTransfersStrict,
  initiateTransfer: m.initiateTransfer,
  getNgnBalanceKobo: m.getNgnBalanceKobo,
}));
vi.mock("../../src/services/notifications.js", () => ({ notifyAdmin: m.notifyAdmin }));
vi.mock("../../src/workers/processors/payout-ngn.js", () => ({
  completePayoutFromWebhook: m.completePayoutFromWebhook,
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { maxPayoutStatusFixieRequestsPerHour, payoutStatusCheckDue } from "../../src/services/flw-poll.js";
import { syncPayoutStatus } from "../../src/services/payout-retry.js";
import { sweepStuckPayoutStatuses } from "../../src/workers/payout-status-sweeper.js";

const NOW = new Date("2026-10-03T15:00:00.000Z");
const PUBLIC_ID = "SELL-20261003-F9CB";
const REFERENCE = "injara_po_sell_20261003_f9cb";

function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000);
}

function candidate(overrides: Record<string, unknown> = {}) {
  const payoutPendingAt = minutesAgo(20);
  return {
    id: "po1",
    orderId: "ord1",
    status: "PENDING",
    flutterwaveId: null as string | null,
    flutterwaveReference: REFERENCE,
    previousReferences: [] as string[],
    retryCount: 0,
    createdAt: payoutPendingAt,
    statusCheckedAt: null as Date | null,
    order: {
      publicId: PUBLIC_ID,
      payoutPendingAt,
      status: "PAYOUT_PROCESSING",
    },
    ...overrides,
  };
}

function found(status: string, id = 99) {
  return {
    result: "found",
    transfers: [{ id, reference: REFERENCE, status }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.notifyAdmin.mockResolvedValue(undefined);
  m.completePayoutFromWebhook.mockResolvedValue("completed");
  m.prisma.payout.update.mockResolvedValue({});
  m.prisma.payout.updateMany.mockResolvedValue({ count: 1 });
  m.prisma.outboxJob.findFirst.mockResolvedValue(null);
  m.prisma.order.findUnique.mockResolvedValue({
    id: "ord1",
    publicId: PUBLIC_ID,
    orderType: "SELL",
    status: "PAYOUT_PROCESSING",
    user: { username: "ada", firstName: "Ada", telegramId: "1" },
  });
  m.prisma.payout.findUnique.mockResolvedValue({
    id: "po1",
    orderId: "ord1",
    status: "PENDING",
    flutterwaveId: null,
    flutterwaveReference: REFERENCE,
    previousReferences: [],
    retryCount: 0,
  });
  m.prisma.payout.findMany.mockResolvedValue([candidate()]);
  m.lookupTransfersStrict.mockResolvedValue(found("successful"));
});

describe("payoutStatusCheckDue", () => {
  it("waits 15 minutes, then allows a check, and backs off for 30 minutes", () => {
    const started = 0;
    expect(
      payoutStatusCheckDue({
        nowMs: PAYOUT_STATUS_SYNC_AFTER_MS - 1,
        inProgressSinceMs: started,
        lastCheckedAtMs: null,
      }),
    ).toBe(false);
    expect(
      payoutStatusCheckDue({
        nowMs: PAYOUT_STATUS_SYNC_AFTER_MS,
        inProgressSinceMs: started,
        lastCheckedAtMs: null,
      }),
    ).toBe(true);

    const checkedAt = PAYOUT_STATUS_SYNC_AFTER_MS;
    expect(
      payoutStatusCheckDue({
        nowMs: checkedAt + PAYOUT_STATUS_SYNC_INTERVAL_MS - 1,
        inProgressSinceMs: started,
        lastCheckedAtMs: checkedAt,
      }),
    ).toBe(false);
    expect(
      payoutStatusCheckDue({
        nowMs: checkedAt + PAYOUT_STATUS_SYNC_INTERVAL_MS,
        inProgressSinceMs: started,
        lastCheckedAtMs: checkedAt,
      }),
    ).toBe(true);
  });

  it("caps this job at 120 Fixie requests an hour", () => {
    expect(PAYOUT_STATUS_SYNC_TICK_MS).toBe(5 * 60 * 1000);
    expect(PAYOUT_STATUS_SYNC_BATCH).toBe(2);
    expect(PAYOUT_RETRY_SUFFIX_CAP).toBe(5);
    expect(maxPayoutStatusFixieRequestsPerHour()).toBe(120);
  });
});

describe("sweepStuckPayoutStatuses", () => {
  it("completes a successful transfer through the Sync path and does not send", async () => {
    const checked = await sweepStuckPayoutStatuses(NOW);

    expect(checked).toBe(1);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith(REFERENCE);
    expect(m.completePayoutFromWebhook).toHaveBeenCalledWith(REFERENCE, "successful", "99");
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
    expect(m.prisma.payout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "po1" }),
        data: { statusCheckedAt: NOW },
      }),
    );
  });

  it("marks a Flutterwave failure the way Sync does and alerts the admin", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("FAILED", 42));
    m.completePayoutFromWebhook.mockResolvedValue("failed");

    await sweepStuckPayoutStatuses(NOW);

    expect(m.completePayoutFromWebhook).toHaveBeenCalledWith(REFERENCE, "failed", "42");
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain(PUBLIC_ID);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("No new transfer was sent");
  });

  it("does not alert when a failure lost the race to a completion", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("failed"));
    m.completePayoutFromWebhook.mockResolvedValue("ignored");

    await sweepStuckPayoutStatuses(NOW);

    expect(m.notifyAdmin).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("leaves a transfer that is still pending", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("NEW"));

    await sweepStuckPayoutStatuses(NOW);

    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
    expect(m.prisma.payout.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { flutterwaveId: "99" } }),
    );
  });

  it("leaves the payout alone when Flutterwave cannot be confirmed", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "error", reason: "HTTP 500" });

    await expect(sweepStuckPayoutStatuses(NOW)).resolves.toBe(1);

    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
  });

  it("does not send when Flutterwave has no transfer", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "none" });

    await sweepStuckPayoutStatuses(NOW);

    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("does not check a payout that has been in progress for under 15 minutes", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({
        createdAt: minutesAgo(10),
        order: {
          publicId: PUBLIC_ID,
          payoutPendingAt: minutesAgo(14),
          status: "PAYOUT_PROCESSING",
        },
      }),
    ]);

    const checked = await sweepStuckPayoutStatuses(NOW);

    expect(checked).toBe(0);
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.prisma.payout.updateMany).not.toHaveBeenCalled();
  });

  it("checks a payout once it has been in progress for 15 minutes", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({
        createdAt: minutesAgo(15),
        order: {
          publicId: PUBLIC_ID,
          payoutPendingAt: minutesAgo(15),
          status: "PAYOUT_PROCESSING",
        },
      }),
    ]);

    await sweepStuckPayoutStatuses(NOW);

    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
  });

  it("does not re-check inside the 30-minute gap, then does once the stored time is old enough", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ statusCheckedAt: minutesAgo(29) }),
    ]);

    await sweepStuckPayoutStatuses(NOW);
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();

    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ statusCheckedAt: minutesAgo(30) }),
    ]);
    await sweepStuckPayoutStatuses(NOW);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
  });

  it("remembers the last check on the row so a later sweep does not look again", async () => {
    let stored: Date | null = null;
    m.prisma.payout.updateMany.mockImplementation(async (args: { data: { statusCheckedAt: Date } }) => {
      stored = args.data.statusCheckedAt;
      return { count: 1 };
    });
    m.prisma.payout.findMany.mockImplementation(async () => [
      candidate({ statusCheckedAt: stored }),
    ]);

    await sweepStuckPayoutStatuses(NOW);
    await sweepStuckPayoutStatuses(new Date(NOW.getTime() + 60_000));

    expect(stored).toEqual(NOW);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
  });

  it("checks at most the batch size", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ id: "po1", orderId: "ord1", order: { publicId: "SELL-1", payoutPendingAt: minutesAgo(40), status: "PAYOUT_PROCESSING" } }),
      candidate({ id: "po2", orderId: "ord2", order: { publicId: "SELL-2", payoutPendingAt: minutesAgo(30), status: "PAYOUT_PENDING" } }),
      candidate({ id: "po3", orderId: "ord3", order: { publicId: "SELL-3", payoutPendingAt: minutesAgo(20), status: "PAYOUT_PROCESSING" } }),
    ]);
    m.prisma.order.findUnique.mockImplementation(async ({ where }: { where: { publicId: string } }) => ({
      id: where.publicId,
      publicId: where.publicId,
      orderType: "SELL",
      status: "PAYOUT_PROCESSING",
      user: { username: null, firstName: null, telegramId: "1" },
    }));
    m.prisma.payout.findUnique.mockImplementation(async ({ where }: { where: { orderId: string } }) => ({
      id: where.orderId,
      orderId: where.orderId,
      status: "PENDING",
      flutterwaveId: null,
      flutterwaveReference: REFERENCE,
      previousReferences: [],
      retryCount: 0,
    }));

    const checked = await sweepStuckPayoutStatuses(NOW);

    expect(checked).toBe(PAYOUT_STATUS_SYNC_BATCH);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(PAYOUT_STATUS_SYNC_BATCH);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("does not call Flutterwave when another worker already claimed the check", async () => {
    m.prisma.payout.updateMany.mockResolvedValue({ count: 0 });

    const checked = await sweepStuckPayoutStatuses(NOW);

    expect(checked).toBe(0);
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
  });

  it("skips payouts that are no longer sending", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({
        order: {
          publicId: PUBLIC_ID,
          payoutPendingAt: minutesAgo(40),
          status: "PAYOUT_FAILED",
        },
      }),
    ]);

    await sweepStuckPayoutStatuses(NOW);

    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
  });

  it("keeps the admin Sync replies", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("successful", 99));
    await expect(syncPayoutStatus(PUBLIC_ID)).resolves.toBe(`Synced: ${PUBLIC_ID} paid (FLW 99).`);

    m.lookupTransfersStrict.mockResolvedValue(found("FAILED", 42));
    m.completePayoutFromWebhook.mockResolvedValue("failed");
    await expect(syncPayoutStatus(PUBLIC_ID)).resolves.toBe(
      "Synced: Flutterwave rejected the transfer (FAILED).",
    );

    m.lookupTransfersStrict.mockResolvedValue(found("PROCESSING", 7));
    await expect(syncPayoutStatus(PUBLIC_ID)).resolves.toBe(
      "Still processing at Flutterwave (transfer 7).",
    );

    m.lookupTransfersStrict.mockResolvedValue({ result: "error", reason: "timeout" });
    await expect(syncPayoutStatus(PUBLIC_ID)).rejects.toThrow(
      "Couldn't confirm with Flutterwave, try later.",
    );
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });
});
