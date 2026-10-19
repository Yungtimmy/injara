import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const tx = {
    order: { findMany: vi.fn() },
    referralWithdrawal: { findMany: vi.fn() },
    treasuryState: { findUnique: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
    $executeRaw: vi.fn(),
  };
  return {
    tx,
    orderFindMany: vi.fn(),
    treasuryFindUnique: vi.fn(),
    referralFindMany: vi.fn(),
    transaction: vi.fn(async (cb: (trx: typeof tx) => unknown) => cb(tx)),
    notifyAdmin: vi.fn(async () => {}),
  };
});

vi.mock("../../src/db/prisma.js", () => ({
  prisma: {
    order: { findMany: m.orderFindMany },
    treasuryState: { findUnique: m.treasuryFindUnique },
    referralWithdrawal: { findMany: m.referralFindMany },
    $transaction: m.transaction,
  },
}));
vi.mock("../../src/config/env.js", () => ({
  getEnv: () => ({ RESERVATION_DRIFT_ALERT_COOLDOWN_SEC: 60 }),
}));
vi.mock("../../src/services/notifications.js", () => ({ notifyAdmin: m.notifyAdmin }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  alertReservationDrift,
  applyReservationReconcile,
  previewReservationReconcile,
  resetReservationDriftAlertState,
} from "../../src/services/reservation-reconcile-run.js";

beforeEach(() => {
  vi.clearAllMocks();
  resetReservationDriftAlertState();
  m.treasuryFindUnique.mockResolvedValue({
    id: 1,
    reservedNgnKobo: 8_356_871n,
    reservedInjBase: "0",
  });
  m.orderFindMany.mockResolvedValue([]);
  m.referralFindMany.mockResolvedValue([]);
  m.tx.order.findMany.mockResolvedValue([]);
  m.tx.referralWithdrawal.findMany.mockResolvedValue([]);
  m.tx.treasuryState.findUnique.mockResolvedValue({
    id: 1,
    reservedNgnKobo: 8_356_871n,
    reservedInjBase: "0",
  });
  m.tx.treasuryState.update.mockResolvedValue({});
  m.tx.auditLog.create.mockResolvedValue({ id: "audit-1" });
});

describe("reservation reconcile runner", () => {
  it("shows the stuck naira against a computed need of zero when nothing is open", async () => {
    const drift = await previewReservationReconcile();
    expect(drift.currentNgnKobo).toBe(8_356_871n);
    expect(drift.target.ngnKobo).toBe(0n);
    expect(drift.driftNgnKobo).toBe(8_356_871n);
  });

  it("resets the counter to what an in-flight payout still needs and no lower", async () => {
    m.tx.order.findMany.mockResolvedValue([
      {
        orderType: "SELL",
        status: "PAYOUT_PROCESSING",
        ngnAmountKobo: 980_000n,
        feeKobo: 0n,
        injAmountBase: "0",
      },
    ]);

    const write = await applyReservationReconcile();

    expect(write.afterNgnKobo).toBe(980_000n);
    expect(m.tx.treasuryState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedNgnKobo: 980_000n, reservedInjBase: "0" },
    });
    expect(m.tx.auditLog.create).toHaveBeenCalled();
  });

  it("keeps a referral transfer that is still sending", async () => {
    m.tx.referralWithdrawal.findMany.mockResolvedValue([
      { status: "PROCESSING", reservedKobo: 250_000n },
    ]);

    const write = await applyReservationReconcile();

    expect(write.afterNgnKobo).toBe(250_000n);
  });

  it("alerts on drift and does not write the counter", async () => {
    const now = new Date("2026-10-19T10:00:00.000Z");
    const fired = await alertReservationDrift({ now, notify: m.notifyAdmin });

    expect(fired).toBe(true);
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("NGN 83568.71"));
    expect(m.notifyAdmin).toHaveBeenCalledWith(expect.stringContaining("does not change the counter"));
    expect(m.transaction).not.toHaveBeenCalled();

    m.notifyAdmin.mockClear();
    const again = await alertReservationDrift({
      now: new Date(now.getTime() + 30_000),
      notify: m.notifyAdmin,
    });
    expect(again).toBe(false);
    expect(m.notifyAdmin).not.toHaveBeenCalled();
  });

  it("does not alert when the counter already matches", async () => {
    m.treasuryFindUnique.mockResolvedValue({
      id: 1,
      reservedNgnKobo: 0n,
      reservedInjBase: "0",
    });
    const fired = await alertReservationDrift({ notify: m.notifyAdmin });
    expect(fired).toBe(false);
    expect(m.notifyAdmin).not.toHaveBeenCalled();
  });
});
