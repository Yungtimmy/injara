import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  effectiveSweepLimit,
  PAYOUT_STATUS_SWEEP_LOCK_TTL_MS,
  PAYOUT_STATUS_SYNC_AFTER_MS,
  PAYOUT_STATUS_SYNC_BATCH,
  PAYOUT_STATUS_SYNC_INTERVAL_MS,
  PAYOUT_STATUS_SYNC_MAX_ATTEMPTS,
  PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_LIMIT_CEILING,
  PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
} from "../../src/config/constants.js";
import { InMemorySweepBudget, type SweepLimits } from "../../src/services/payout-sweep-budget.js";

const m = vi.hoisted(() => ({
  lookupTransfersStrict: vi.fn(),
  initiateTransfer: vi.fn(),
  getNgnBalanceKobo: vi.fn(),
  notifyAdmin: vi.fn(),
  completePayoutFromWebhook: vi.fn(),
  refreshTreasuryNgnBestEffort: vi.fn(),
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
vi.mock("../../src/services/treasury.js", () => ({
  refreshTreasuryNgnBestEffort: m.refreshTreasuryNgnBestEffort,
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { payoutStatusCheckDue } from "../../src/services/flw-poll.js";
import { syncPayoutStatus } from "../../src/services/payout-retry.js";
import {
  resolveSweepLimits,
  sweepStuckPayoutStatuses,
} from "../../src/workers/payout-status-sweeper.js";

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
    flutterwaveId: "99" as string | null,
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

const defaultLimits: SweepLimits = {
  hourly: PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
  daily: PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
  monthly: PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
};
let budget: InMemorySweepBudget;

function sweep(now = NOW, limits?: Partial<SweepLimits>) {
  return sweepStuckPayoutStatuses(now, { budget, limits: limits ?? defaultLimits });
}

beforeEach(() => {
  vi.clearAllMocks();
  budget = new InMemorySweepBudget();
  m.notifyAdmin.mockResolvedValue(undefined);
  m.refreshTreasuryNgnBestEffort.mockResolvedValue(undefined);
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

  it("keeps the safe sweep defaults and never reads an invalid cap as unlimited", () => {
    expect(PAYOUT_STATUS_SYNC_BATCH).toBe(2);
    expect(PAYOUT_STATUS_SYNC_MAX_ATTEMPTS).toBe(6);
    expect(PAYOUT_STATUS_SWEEP_LOCK_TTL_MS).toBe(5 * 60 * 1000);
    expect(PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT).toBe(6);
    expect(PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT).toBe(24);
    expect(PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT).toBe(50);
    expect(PAYOUT_SWEEP_LIMIT_CEILING).toBe(500);
    expect(effectiveSweepLimit(0, 6)).toBe(6);
    expect(effectiveSweepLimit(-4, 6)).toBe(6);
    expect(effectiveSweepLimit(1.5, 6)).toBe(6);
    expect(effectiveSweepLimit(Number.POSITIVE_INFINITY, 6)).toBe(6);
    expect(effectiveSweepLimit(501, 6)).toBe(6);
    expect(effectiveSweepLimit(12, 6)).toBe(12);
  });
});

describe("sweepStuckPayoutStatuses", () => {
  it("completes a successful transfer through the Sync path and does not send", async () => {
    const checked = await sweep(NOW);

    expect(checked).toBe(1);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith(REFERENCE);
    expect(m.completePayoutFromWebhook).toHaveBeenCalledWith(REFERENCE, "successful", "99");
    expect(m.refreshTreasuryNgnBestEffort).toHaveBeenCalledTimes(1);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
    expect(m.prisma.payout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "po1" }),
        data: expect.objectContaining({
          statusCheckedAt: NOW,
          statusCheckAttempts: { increment: 1 },
        }),
      }),
    );
  });

  it("marks a Flutterwave failure the way Sync does and alerts the admin", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("FAILED", 42));
    m.completePayoutFromWebhook.mockResolvedValue("failed");

    await sweep(NOW);

    expect(m.completePayoutFromWebhook).toHaveBeenCalledWith(REFERENCE, "failed", "42");
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain(PUBLIC_ID);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("No new transfer was sent");
    expect(m.notifyAdmin.mock.calls[0]![0].toLowerCase()).not.toContain("retry");
    expect(m.refreshTreasuryNgnBestEffort).not.toHaveBeenCalled();
  });

  it("does not alert when a failure lost the race to a completion", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("failed"));
    m.completePayoutFromWebhook.mockResolvedValue("ignored");

    await sweep(NOW);

    expect(m.notifyAdmin).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("leaves a transfer that is still pending", async () => {
    m.lookupTransfersStrict.mockResolvedValue(found("NEW"));

    await sweep(NOW);

    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
    expect(m.refreshTreasuryNgnBestEffort).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
    expect(m.prisma.payout.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { flutterwaveId: "99" } }),
    );
  });

  it("leaves the payout alone when Flutterwave cannot be confirmed", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "error", reason: "HTTP 500" });

    await expect(sweep(NOW)).resolves.toBe(1);

    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).not.toHaveBeenCalled();
  });

  it("does not send when Flutterwave has no transfer, and alerts once when an id was stored", async () => {
    m.lookupTransfersStrict.mockResolvedValue({ result: "none" });
    let absentAlerted = false;
    m.prisma.payout.updateMany.mockImplementation(async (args: { data?: { statusAbsentAlertedAt?: Date } }) => {
      if (args?.data?.statusAbsentAlertedAt) {
        if (absentAlerted) return { count: 0 };
        absentAlerted = true;
      }
      return { count: 1 };
    });

    await sweep(NOW);
    await sweep(new Date(NOW.getTime() + PAYOUT_STATUS_SYNC_INTERVAL_MS));

    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
    expect(m.initiateTransfer).not.toHaveBeenCalled();
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("transfer id 99");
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

    const checked = await sweep(NOW);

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

    await sweep(NOW);

    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
  });

  it("does not re-check inside the 30-minute gap, then does once the stored time is old enough", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ statusCheckedAt: minutesAgo(29) }),
    ]);

    await sweep(NOW);
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();

    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ statusCheckedAt: minutesAgo(30) }),
    ]);
    await sweep(NOW);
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

    await sweep(NOW);
    await sweep(new Date(NOW.getTime() + 60_000));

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

    const checked = await sweep(NOW);

    expect(checked).toBe(PAYOUT_STATUS_SYNC_BATCH);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(PAYOUT_STATUS_SYNC_BATCH);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("does not call Flutterwave when another worker already claimed the check", async () => {
    m.prisma.payout.updateMany.mockResolvedValue({ count: 0 });

    const checked = await sweep(NOW);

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

    await sweep(NOW);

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
    expect(m.refreshTreasuryNgnBestEffort).toHaveBeenCalledTimes(1);
    expect(m.prisma.payout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          statusCheckAttempts: 0,
          statusCheckGaveUpAt: null,
        }),
      }),
    );
  });

  it("skips a payout that never reached Flutterwave", async () => {
    m.prisma.payout.findMany.mockResolvedValue([candidate({ flutterwaveId: null })]);

    await sweep(NOW);

    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.prisma.payout.updateMany).not.toHaveBeenCalled();
  });

  it("stops after 6 unresolved checks, alerts once, and does not call Flutterwave again", async () => {
    let attempts = 5;
    let gaveUp = false;
    m.lookupTransfersStrict.mockResolvedValue(found("NEW"));
    m.prisma.payout.updateMany.mockImplementation(async (args: {
      data?: { statusCheckAttempts?: { increment: number }; statusCheckGaveUpAt?: Date };
    }) => {
      if (args?.data?.statusCheckGaveUpAt) {
        if (gaveUp) return { count: 0 };
        gaveUp = true;
        return { count: 1 };
      }
      if (args?.data?.statusCheckAttempts) attempts += 1;
      return { count: 1 };
    });
    m.prisma.payout.findMany.mockImplementation(async () => [
      candidate({ statusCheckAttempts: attempts, statusCheckGaveUpAt: gaveUp ? NOW : null }),
    ]);

    await sweep(NOW);
    await sweep(new Date(NOW.getTime() + PAYOUT_STATUS_SYNC_INTERVAL_MS));

    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(6);
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("6 automatic checks");
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("tap Sync");
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("alerts a stranded payout that already used 6 checks without another Flutterwave call", async () => {
    let gaveUp = false;
    m.prisma.payout.updateMany.mockImplementation(async (args: { data?: { statusCheckGaveUpAt?: Date } }) => {
      if (!args?.data?.statusCheckGaveUpAt) return { count: 1 };
      if (gaveUp) return { count: 0 };
      gaveUp = true;
      return { count: 1 };
    });
    m.prisma.payout.findMany.mockImplementation(async () => [
      candidate({
        statusCheckAttempts: 6,
        statusCheckGaveUpAt: gaveUp ? NOW : null,
      }),
    ]);

    await sweep(NOW);
    await sweep(new Date(NOW.getTime() + PAYOUT_STATUS_SYNC_INTERVAL_MS));

    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  it("does not auto-check again after the first double payout", async () => {
    const oldRef = `${REFERENCE}_r2`;
    let gaveUp = false;
    m.prisma.payout.findUnique.mockResolvedValue({
      id: "po1",
      orderId: "ord1",
      status: "PENDING",
      flutterwaveId: "99",
      flutterwaveReference: REFERENCE,
      previousReferences: [oldRef],
      retryCount: 1,
    });
    m.prisma.payout.updateMany.mockImplementation(async (args: { data?: { statusCheckGaveUpAt?: Date } }) => {
      if (args?.data?.statusCheckGaveUpAt) gaveUp = true;
      return { count: 1 };
    });
    m.prisma.payout.findMany.mockImplementation(async () => [
      candidate({
        previousReferences: [oldRef],
        retryCount: 1,
        statusCheckGaveUpAt: gaveUp ? NOW : null,
      }),
    ]);
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => ({
      result: "found",
      transfers: [{ id: reference === oldRef ? 1 : 2, reference, status: "successful" }],
    }));

    await sweep(NOW);
    const callsAfterFirst = m.lookupTransfersStrict.mock.calls.length;
    await sweep(new Date(NOW.getTime() + PAYOUT_STATUS_SYNC_INTERVAL_MS));

    expect(callsAfterFirst).toBe(2);
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(2);
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("DOUBLE PAYOUT");
    expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
  });

  it("looks up every reference of a retried payout before completing it", async () => {
    const oldRef = `${REFERENCE}_old`;
    const seen: string[] = [];
    m.prisma.payout.findUnique.mockResolvedValue({
      id: "po1",
      orderId: "ord1",
      status: "PENDING",
      flutterwaveId: "99",
      flutterwaveReference: REFERENCE,
      previousReferences: [oldRef],
      retryCount: 1,
    });
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ previousReferences: [oldRef], retryCount: 1 }),
    ]);
    m.lookupTransfersStrict.mockImplementation(async (reference: string) => {
      seen.push(reference);
      expect(m.completePayoutFromWebhook).not.toHaveBeenCalled();
      if (reference === REFERENCE) return found("successful");
      return { result: "none" };
    });

    await sweep(NOW);

    expect(seen).toEqual([oldRef, REFERENCE]);
    expect(m.completePayoutFromWebhook).toHaveBeenCalledTimes(1);
    expect(budget.count("hour", NOW)).toBe(2);
  });

  it("looks up only the current reference when the payout was not retried", async () => {
    await sweep(NOW);

    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
    expect(m.lookupTransfersStrict).toHaveBeenCalledWith(REFERENCE);
    expect(budget.count("hour", NOW)).toBe(1);
  });

  it("still checks every reference from a manual Sync and does not spend the sweep budget", async () => {
    const oldRef = `${REFERENCE}_old`;
    m.prisma.payout.findUnique.mockResolvedValue({
      id: "po1",
      orderId: "ord1",
      status: "PENDING",
      flutterwaveId: "99",
      flutterwaveReference: REFERENCE,
      previousReferences: [oldRef],
      retryCount: 1,
    });
    m.lookupTransfersStrict.mockResolvedValue({ result: "none" });

    await expect(syncPayoutStatus(PUBLIC_ID)).resolves.toBe("Flutterwave has no transfer for this payout.");

    expect(m.lookupTransfersStrict.mock.calls.map((call) => call[0])).toEqual([oldRef, REFERENCE]);
    expect(budget.count("hour", NOW)).toBe(0);
    expect(m.initiateTransfer).not.toHaveBeenCalled();
  });

  it("skips a check when the shared budget cannot cover it, without using an attempt", async () => {
    await sweep(NOW, { hourly: 1, daily: 24, monthly: 50 });
    m.lookupTransfersStrict.mockClear();
    m.prisma.payout.updateMany.mockClear();

    await sweep(NOW, { hourly: 1, daily: 24, monthly: 50 });

    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.prisma.payout.updateMany).not.toHaveBeenCalled();
  });

  it("does not start a multi-reference check unless the budget covers every lookup", async () => {
    m.prisma.payout.findMany.mockResolvedValue([
      candidate({ previousReferences: [`${REFERENCE}_old`], retryCount: 1 }),
    ]);

    await sweep(NOW, { hourly: 1, daily: 24, monthly: 50 });

    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
    expect(m.prisma.payout.updateMany).not.toHaveBeenCalled();
    expect(budget.count("hour", NOW)).toBe(0);
  });

  it("returns the reservation when another worker already claimed the check", async () => {
    m.prisma.payout.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });

    await sweep(NOW, { hourly: 1, daily: 24, monthly: 50 });
    await sweep(NOW, { hourly: 1, daily: 24, monthly: 50 });

    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
  });

  it("shares one hourly budget across two sweeps and keeps it after the caller returns", async () => {
    const shared = budget;
    await sweep(NOW, { hourly: 1, daily: 24, monthly: 50 });
    const again = new InMemorySweepBudget();
    expect(shared.count("hour", NOW)).toBe(1);
    expect(again.count("hour", NOW)).toBe(0);

    m.lookupTransfersStrict.mockClear();
    await sweepStuckPayoutStatuses(NOW, {
      budget: shared,
      limits: { hourly: 1, daily: 24, monthly: 50 },
    });
    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
  });

  it("stops at the daily cap after the hour rolls over, and at the monthly cap after the day rolls over", async () => {
    const laterHour = new Date("2026-10-03T16:00:00.000Z");
    const nextDay = new Date("2026-10-04T16:00:00.000Z");
    m.prisma.payout.findMany.mockImplementation(async () => [candidate({ statusCheckedAt: null })]);

    await sweep(NOW, { hourly: 10, daily: 1, monthly: 50 });
    await sweep(laterHour, { hourly: 10, daily: 1, monthly: 50 });
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);

    m.lookupTransfersStrict.mockClear();
    budget = new InMemorySweepBudget();
    await sweep(NOW, { hourly: 10, daily: 10, monthly: 1 });
    await sweep(nextDay, { hourly: 10, daily: 10, monthly: 1 });
    expect(m.lookupTransfersStrict).toHaveBeenCalledTimes(1);
  });

  it("treats a zero limit as the default cap, not as unlimited", async () => {
    expect(resolveSweepLimits({ hourly: 0, daily: 0, monthly: 0 })).toEqual(defaultLimits);
    expect(resolveSweepLimits({ hourly: 10_000, daily: -1, monthly: Number.NaN })).toEqual(defaultLimits);
    expect(resolveSweepLimits({ hourly: 12, daily: 30, monthly: 500 })).toEqual({
      hourly: 12,
      daily: 30,
      monthly: 500,
    });

    for (let i = 0; i < PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT; i += 1) {
      await budget.reserve(NOW, 1, defaultLimits);
    }

    await sweep(NOW, { hourly: 0, daily: 0, monthly: 0 });

    expect(m.lookupTransfersStrict).not.toHaveBeenCalled();
  });

  it("sends the 80% budget alert once for the configured daily limit", async () => {
    const limits = { hourly: 100, daily: 5, monthly: 100 };
    const payouts = ["a", "b", "c", "d", "e"].map((id, index) =>
      candidate({
        id,
        orderId: id,
        order: {
          publicId: `SELL-${id}`,
          payoutPendingAt: minutesAgo(40 - index),
          status: "PAYOUT_PROCESSING",
        },
      }),
    );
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
      flutterwaveId: "99",
      flutterwaveReference: REFERENCE,
      previousReferences: [],
      retryCount: 0,
    }));

    m.prisma.payout.findMany.mockResolvedValue(payouts.slice(0, 2));
    await sweep(NOW, limits);
    m.prisma.payout.findMany.mockResolvedValue(payouts.slice(2, 4));
    await sweep(NOW, limits);
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(m.notifyAdmin.mock.calls[0]![0]).toContain("4 of 5");

    m.prisma.payout.findMany.mockResolvedValue(payouts.slice(4));
    await sweep(NOW, limits);
    expect(m.notifyAdmin).toHaveBeenCalledTimes(1);
  });
});
