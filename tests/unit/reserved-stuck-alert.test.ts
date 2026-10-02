import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => {
  const orderFindMany = vi.fn();
  const alertStateFindUnique = vi.fn();
  const alertStateUpdateMany = vi.fn();
  const env = {
    RESERVED_STUCK_ALERT_MIN: 60,
    RESERVED_STUCK_ALERT_COOLDOWN_SEC: 7_200,
  };
  return {
    orderFindMany,
    alertStateFindUnique,
    alertStateUpdateMany,
    env,
    prisma: {
      order: { findMany: orderFindMany },
      nGNPoolAlertState: {
        findUnique: alertStateFindUnique,
        updateMany: alertStateUpdateMany,
      },
    },
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/config/env.js", () => ({ getEnv: () => m.env }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { checkReservedStuckAlert, findStuckReservations } from "../../src/services/reserved-stuck-alert.js";

const NOW = new Date("2026-10-02T12:00:00Z");

const makeBuyAwaiting = (windowEndedMinAgo: number) => ({
  publicId: "BUY-20261001-AAAA",
  orderType: "BUY",
  status: "AWAITING_PAYMENT",
  injAmountBase: "1500000000000000000",
  ngnAmountKobo: 1_292_868n,
  feeKobo: 25_350n,
  quoteExpiresAt: new Date(NOW.getTime() - 3 * 3600_000),
  paymentWindowEndsAt: new Date(NOW.getTime() - windowEndedMinAgo * 60_000),
  depositWindowEndsAt: null,
});

const makeSellAwaitingDeposit = (windowEndedMinAgo: number) => ({
  publicId: "SELL-20261001-BBBB",
  orderType: "SELL",
  status: "AWAITING_DEPOSIT",
  injAmountBase: "2000000000000000000",
  ngnAmountKobo: 1_000_000n,
  feeKobo: 20_000n,
  quoteExpiresAt: new Date(NOW.getTime() - 4 * 3600_000),
  paymentWindowEndsAt: null,
  depositWindowEndsAt: new Date(NOW.getTime() - windowEndedMinAgo * 60_000),
});

const makeNotify = () => vi.fn(async (_msg: string) => {});

beforeEach(() => {
  vi.clearAllMocks();
  m.env.RESERVED_STUCK_ALERT_MIN = 60;
  m.env.RESERVED_STUCK_ALERT_COOLDOWN_SEC = 7_200;
  m.alertStateUpdateMany.mockResolvedValue({ count: 1 });
});

describe("findStuckReservations", () => {
  it("reports a BUY order whose payment window lapsed over the threshold", async () => {
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(90)]);

    const stuck = await findStuckReservations(60, NOW);

    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.publicId).toBe("BUY-20261001-AAAA");
    expect(stuck[0]!.ageMinutes).toBe(90);
    expect(stuck[0]!.amountHuman).toBe("1.5 INJ");
  });

  it("ignores a BUY order whose window lapsed below the threshold", async () => {
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(30)]);

    const stuck = await findStuckReservations(60, NOW);

    expect(stuck).toHaveLength(0);
  });

  it("uses the deposit window (not the older quote TTL) for an AWAITING_DEPOSIT sell", async () => {
    m.orderFindMany.mockResolvedValue([makeSellAwaitingDeposit(70)]);

    const stuck = await findStuckReservations(60, NOW);

    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.ageMinutes).toBe(70);
    expect(stuck[0]!.amountHuman).toBe("9800.00 NGN");
  });

  it("reports nothing when there are no overdue orders", async () => {
    m.orderFindMany.mockResolvedValue([]);

    const stuck = await findStuckReservations(60, NOW);

    expect(stuck).toHaveLength(0);
  });
});

describe("checkReservedStuckAlert", () => {
  it("fires an admin alert listing the stuck orders", async () => {
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(120)]);
    m.alertStateFindUnique.mockResolvedValue({ id: 1, reservedAlertedAt: null });
    const notify = makeNotify();

    const fired = await checkReservedStuckAlert(notify, NOW);

    expect(fired).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain("Reservations stuck");
    expect(notify.mock.calls[0]![0]).toContain("BUY-20261001-AAAA");
    expect(m.alertStateUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("stays silent while the cooldown window is active", async () => {
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(120)]);
    m.alertStateFindUnique.mockResolvedValue({
      id: 1,
      reservedAlertedAt: new Date(NOW.getTime() - 30 * 60_000), // 30m ago < 2h cooldown
    });
    const notify = makeNotify();

    const fired = await checkReservedStuckAlert(notify, NOW);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("alerts again after the cooldown has elapsed", async () => {
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(120)]);
    m.alertStateFindUnique.mockResolvedValue({
      id: 1,
      reservedAlertedAt: new Date(NOW.getTime() - 3 * 3600_000), // 3h ago > 2h cooldown
    });
    const notify = makeNotify();

    const fired = await checkReservedStuckAlert(notify, NOW);

    expect(fired).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("does not alert when nothing is stuck", async () => {
    m.orderFindMany.mockResolvedValue([]);
    const notify = makeNotify();

    const fired = await checkReservedStuckAlert(notify, NOW);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(m.alertStateUpdateMany).not.toHaveBeenCalled();
  });

  it("is a no-op when alerts are disabled (negative threshold)", async () => {
    m.env.RESERVED_STUCK_ALERT_MIN = -1;
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(120)]);
    const notify = makeNotify();

    const fired = await checkReservedStuckAlert(notify, NOW);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(m.orderFindMany).not.toHaveBeenCalled();
  });

  it("does not alert when another instance won the cooldown CAS", async () => {
    m.orderFindMany.mockResolvedValue([makeBuyAwaiting(120)]);
    m.alertStateFindUnique.mockResolvedValue({ id: 1, reservedAlertedAt: null });
    m.alertStateUpdateMany.mockResolvedValue({ count: 0 });
    const notify = makeNotify();

    const fired = await checkReservedStuckAlert(notify, NOW);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});
