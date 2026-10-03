import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const flwFetch = vi.fn();
  const env = {
    FLW_SECRET_KEY: "sk_test",
    FLW_ENV: "live",
    CHARGEBACK_POLL_SEC: 0,
    ADMIN_TELEGRAM_IDS: "",
  };
  const chargebackFindMany = vi.fn();
  const chargebackFindUnique = vi.fn();
  const outboxFindMany = vi.fn();
  const outboxCreate = vi.fn();
  const auditFindFirst = vi.fn();
  const auditCreate = vi.fn();
  return {
    flwFetch,
    env,
    chargebackFindMany,
    chargebackFindUnique,
    outboxFindMany,
    outboxCreate,
    auditFindFirst,
    auditCreate,
  };
});

vi.mock("../../src/services/flw-proxy.js", () => ({
  flwFetch: m.flwFetch,
}));
vi.mock("../../src/config/env.js", () => ({
  getEnv: () => m.env,
}));
vi.mock("../../src/db/prisma.js", () => ({
  prisma: {
    chargebackEvent: {
      findMany: m.chargebackFindMany,
      findUnique: m.chargebackFindUnique,
    },
    outboxJob: {
      findMany: m.outboxFindMany,
      create: m.outboxCreate,
    },
    auditLog: {
      findFirst: m.auditFindFirst,
      create: m.auditCreate,
    },
  },
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { fetchChargeback, selectExactChargeback } from "../../src/services/flutterwave.js";
import {
  chargebackPollIntervalSec,
  sweepChargebacksOnce,
} from "../../src/workers/chargeback-sweeper.js";

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.env.FLW_ENV = "live";
  m.env.FLW_SECRET_KEY = "sk_test";
  m.env.CHARGEBACK_POLL_SEC = 0;
  m.chargebackFindMany.mockResolvedValue([]);
  m.chargebackFindUnique.mockResolvedValue(null);
  m.outboxFindMany.mockResolvedValue([]);
  m.outboxCreate.mockResolvedValue({ id: "job_1" });
});

describe("selectExactChargeback", () => {
  const other = { id: 1, flw_ref: "OTHER", status: "lost", amount: 10 };
  const wanted = { id: 99, flw_ref: "FLW-1", status: "initiated", amount: 20 };

  it("does not take the first row when it is a different dispute", () => {
    expect(selectExactChargeback([other], { id: "99", flwRef: "FLW-1" })).toBeNull();
    expect(selectExactChargeback([other, wanted], { id: "99", flwRef: "FLW-1" })).toEqual(wanted);
    expect(selectExactChargeback([wanted, wanted], { id: "99", flwRef: "FLW-1" })).toBeNull();
  });
});

describe("fetchChargeback", () => {
  it("rejects a list that does not contain the requested chargeback", async () => {
    m.flwFetch.mockResolvedValue(
      jsonResponse({
        status: "success",
        data: [{ id: 1, flw_ref: "OTHER", status: "lost", amount: 10 }],
      }),
    );

    await expect(fetchChargeback({ id: "99", flwRef: "FLW-1" })).rejects.toThrow(/exact match/i);
    const urls = m.flwFetch.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("data%5B0%5D") || url.endsWith("data[0]"))).toBe(false);
  });

  it("returns only the row whose id and flw_ref both match", async () => {
    m.flwFetch.mockResolvedValue(
      jsonResponse({
        status: "success",
        data: [
          { id: 1, flw_ref: "OTHER", status: "lost", amount: 10 },
          { id: 99, flw_ref: "FLW-1", status: "initiated", amount: 20 },
        ],
      }),
    );

    const row = await fetchChargeback({ id: "99", flwRef: "FLW-1" });
    expect(row.id).toBe(99);
    expect(row.flw_ref).toBe("FLW-1");
    expect(m.flwFetch).toHaveBeenCalledTimes(1);
  });
});

describe("chargeback poll", () => {
  it("is off at 0 and at least a day when turned on", () => {
    expect(chargebackPollIntervalSec(0)).toBe(0);
    expect(chargebackPollIntervalSec(-5)).toBe(0);
    expect(chargebackPollIntervalSec(900)).toBe(86_400);
    expect(chargebackPollIntervalSec(90_000)).toBe(90_000);
  });

  it("does not call Flutterwave when the poll is off", async () => {
    m.env.CHARGEBACK_POLL_SEC = 0;
    const next = await sweepChargebacksOnce(0, Date.parse("2026-10-03T12:00:00.000Z"));
    expect(next).toBe(0);
    expect(m.flwFetch).not.toHaveBeenCalled();
    expect(m.chargebackFindMany).toHaveBeenCalled();
  });

  it("makes one list call with no status filter, then waits a day", async () => {
    m.env.CHARGEBACK_POLL_SEC = 900;
    m.flwFetch.mockResolvedValue(
      jsonResponse({ status: "success", data: [], meta: { page_info: { total_pages: 1 } } }),
    );
    const now = Date.parse("2026-10-03T12:00:00.000Z");
    const polledAt = await sweepChargebacksOnce(0, now);
    expect(polledAt).toBe(now);
    expect(m.flwFetch).toHaveBeenCalledTimes(1);
    const url = String(m.flwFetch.mock.calls[0]?.[0]);
    expect(url).toContain("/chargebacks?");
    expect(url).not.toContain("status=");
    expect(url).toContain("from=");

    m.flwFetch.mockClear();
    const again = await sweepChargebacksOnce(polledAt, now + 60 * 60 * 1000);
    expect(again).toBe(polledAt);
    expect(m.flwFetch).not.toHaveBeenCalled();
  });
});
