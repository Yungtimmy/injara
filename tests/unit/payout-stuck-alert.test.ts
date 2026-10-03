import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  orderFindMany: vi.fn(),
  payoutFindMany: vi.fn(),
  jobFindMany: vi.fn(),
  alertFindUnique: vi.fn(),
  alertUpdateMany: vi.fn(),
  alertCreate: vi.fn(),
}));

vi.mock("../../src/db/prisma.js", () => ({
  prisma: {
    order: { findMany: m.orderFindMany },
    payout: { findMany: m.payoutFindMany },
    outboxJob: { findMany: m.jobFindMany },
    nGNPoolAlertState: {
      findUnique: m.alertFindUnique,
      updateMany: m.alertUpdateMany,
      create: m.alertCreate,
    },
  },
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { checkStuckPayoutAlert } from "../../src/services/payout-stuck-alert.js";

const NOW = new Date("2026-10-03T14:00:00Z");

const stuckOrder = {
  id: "ord1",
  publicId: "SELL-20261003-65B1",
  orderType: "SELL",
  status: "PAYOUT_PROCESSING",
  ngnAmountKobo: 1_021_552n,
  feeKobo: 20_432n,
  payoutPendingAt: new Date(NOW.getTime() - 2 * 60 * 60_000),
  updatedAt: new Date(NOW.getTime() - 2 * 60 * 60_000),
  user: { username: "chioma", telegramId: "555" },
};

beforeEach(() => {
  vi.clearAllMocks();
  m.orderFindMany.mockResolvedValue([stuckOrder]);
  m.payoutFindMany.mockResolvedValue([
    {
      orderId: "ord1",
      status: "PENDING",
      flutterwaveId: null,
      flutterwaveReference: "injara_po_sell_20261003_65b1",
      previousReferences: [],
      retryCount: 0,
      amountKobo: 1_000_045n,
    },
  ]);
  m.jobFindMany.mockResolvedValue([
    {
      id: "job1",
      attempts: 5,
      processedAt: null,
      lockedAt: null,
      lastError: 'FLW transfer failed: {"status":"error","message":"contact your account administrator"}',
      deadLetteredAt: new Date(NOW.getTime() - 2 * 60 * 60_000),
      runAfter: new Date(NOW.getTime() - 2 * 60 * 60_000),
      payload: { orderId: "ord1" },
    },
  ]);
  m.alertUpdateMany.mockResolvedValue({ count: 1 });
});

describe("checkStuckPayoutAlert", () => {
  it("reminds with a Retry button when the cooldown has passed", async () => {
    m.alertFindUnique.mockResolvedValue({
      id: 1,
      payoutAlertedAt: new Date(NOW.getTime() - 31 * 60_000),
    });
    const notify = vi.fn(async () => {});

    const fired = await checkStuckPayoutAlert(notify, NOW);

    expect(fired).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, options] = notify.mock.calls[0]!;
    expect(message).toContain("SELL-20261003-65B1");
    expect(options?.reply_markup?.inline_keyboard.flat()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callback_data: "a:retry:SELL-20261003-65B1" }),
      ]),
    );
  });

  it("stays quiet during the 30 minute cooldown", async () => {
    m.alertFindUnique.mockResolvedValue({
      id: 1,
      payoutAlertedAt: new Date(NOW.getTime() - 10 * 60_000),
    });
    const notify = vi.fn(async () => {});

    const fired = await checkStuckPayoutAlert(notify, NOW);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(m.alertUpdateMany).not.toHaveBeenCalled();
  });
});
