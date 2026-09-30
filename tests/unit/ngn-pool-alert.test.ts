import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => {
  const treasuryFindUnique = vi.fn();
  const alertStateFindUnique = vi.fn();
  const alertStateUpdateMany = vi.fn();
  // The service reads config lazily via getEnv(); a mutable mock lets each
  // test control the threshold without fighting the env cache.
  const env = {
    NGN_POOL_ALERT_KOBO: 100_000, // NGN 1,000 threshold
    NGN_POOL_ALERT_COOLDOWN_SEC: 3_600,
  };
  return {
    treasuryFindUnique,
    alertStateFindUnique,
    alertStateUpdateMany,
    env,
    prisma: {
      treasuryState: { findUnique: treasuryFindUnique },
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

import { checkNgnPoolAlert } from "../../src/services/ngn-pool-alert.js";

const treasury = (flwKobo: bigint, reservedKobo: bigint) => ({
  id: 1,
  flwAvailableNgnKobo: flwKobo,
  reservedNgnKobo: reservedKobo,
});

const makeNotify = () => vi.fn(async (_msg: string) => {});

beforeEach(() => {
  vi.clearAllMocks();
  m.alertStateUpdateMany.mockResolvedValue({ count: 1 });
  m.env.NGN_POOL_ALERT_KOBO = 100_000;
  m.env.NGN_POOL_ALERT_COOLDOWN_SEC = 3_600;
});

describe("checkNgnPoolAlert", () => {
  it("does not alert while the pool is above the threshold", async () => {
    m.treasuryFindUnique.mockResolvedValue(treasury(500_000n, 100_000n)); // 4,000 available
    m.alertStateFindUnique.mockResolvedValue({ id: 1, lastAlertedAt: null });
    const notify = makeNotify();

    const fired = await checkNgnPoolAlert(notify);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(m.alertStateUpdateMany).not.toHaveBeenCalled();
  });

  it("alerts when available (balance minus reservations) drops below the threshold", async () => {
    m.treasuryFindUnique.mockResolvedValue(treasury(150_000n, 120_000n)); // 300 kobo available
    m.alertStateFindUnique.mockResolvedValue({ id: 1, lastAlertedAt: null });
    const notify = makeNotify();

    const fired = await checkNgnPoolAlert(notify);

    expect(fired).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain("NGN pool low");
    expect(notify.mock.calls[0]![0]).toContain("NGN 300.00");
    expect(m.alertStateUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("stays silent while the cooldown window is active", async () => {
    m.treasuryFindUnique.mockResolvedValue(treasury(50_000n, 0n));
    m.alertStateFindUnique.mockResolvedValue({
      id: 1,
      lastAlertedAt: new Date(Date.now() - 10 * 60 * 1000), // 10 min ago < 1h cooldown
    });
    const notify = makeNotify();

    const fired = await checkNgnPoolAlert(notify);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(m.alertStateUpdateMany).not.toHaveBeenCalled();
  });

  it("alerts again after the cooldown has elapsed", async () => {
    m.treasuryFindUnique.mockResolvedValue(treasury(50_000n, 0n));
    m.alertStateFindUnique.mockResolvedValue({
      id: 1,
      lastAlertedAt: new Date(Date.now() - 2 * 3600 * 1000), // 2h ago > 1h cooldown
    });
    const notify = makeNotify();

    const fired = await checkNgnPoolAlert(notify);

    expect(fired).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when alerts are disabled (negative threshold)", async () => {
    m.env.NGN_POOL_ALERT_KOBO = -1;
    m.treasuryFindUnique.mockResolvedValue(treasury(0n, 0n));
    const notify = makeNotify();

    const fired = await checkNgnPoolAlert(notify);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(m.treasuryFindUnique).not.toHaveBeenCalled();
  });

  it("does not alert when the treasury row is missing", async () => {
    m.treasuryFindUnique.mockResolvedValue(null);
    const notify = makeNotify();

    const fired = await checkNgnPoolAlert(notify);

    expect(fired).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});
