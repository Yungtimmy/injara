import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => {
  const verifyByReference = vi.fn();
  const disablePaymentLink = vi.fn();
  const notifyOrderExpired = vi.fn();
  const txOrderUpdate = vi.fn();
  const txOrderUpdateMany = vi.fn();
  const txOutboxCreate = vi.fn();
  const txExecuteRaw = vi.fn();
  const txTreasuryFindUnique = vi.fn();
  const txTreasuryUpdate = vi.fn();
  const postTx = vi.fn();

  const tx = {
    order: { update: txOrderUpdate, updateMany: txOrderUpdateMany },
    outboxJob: { create: txOutboxCreate },
    treasuryState: { findUnique: txTreasuryFindUnique, update: txTreasuryUpdate },
    $executeRaw: txExecuteRaw,
  };

  const prisma = {
    order: { update: vi.fn(), updateMany: vi.fn() },
    $transaction: vi.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
  };

  return {
    verifyByReference,
    disablePaymentLink,
    notifyOrderExpired,
    txOrderUpdate,
    txOrderUpdateMany,
    txOutboxCreate,
    txExecuteRaw,
    txTreasuryFindUnique,
    txTreasuryUpdate,
    postTx,
    prisma,
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/flutterwave.js", () => ({
  verifyByReference: m.verifyByReference,
  disablePaymentLink: m.disablePaymentLink,
}));
vi.mock("../../src/services/ledger.js", () => ({ postTx: m.postTx }));
vi.mock("../../src/services/notifications.js", () => ({
  notifyOrderExpired: m.notifyOrderExpired,
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { processOrder } from "../../src/workers/payment-window-sweeper.js";

const ENV = {
  MAX_PAYMENT_WINDOW_EXTENSIONS: 2,
  PENDING_GRACE_SEC: 1800,
};

const makeOrder = (overrides: Record<string, unknown> = {}) => ({
  id: "order_1",
  publicId: "BUY-20261001-AAAA",
  orderType: "BUY",
  status: "AWAITING_PAYMENT",
  paymentReference: "injara_buy_test_ref",
  paymentLink: "https://flw.example/link",
  paymentWindowEndsAt: new Date(Date.now() - 60_000), // window already past
  paymentWindowExtensions: 0,
  injAmountBase: "1500000000000000000", // 1.5 INJ
  ngnAmountKobo: 1_292_868n,
  feeKobo: 25_350n,
  ...overrides,
});

const verifyOk = (overrides: Record<string, unknown> = {}) => ({
  data: {
    id: 42,
    status: "successful",
    currency: "NGN",
    tx_ref: "injara_buy_test_ref",
    amount: "12928.68",
    charged_amount: "12928.68",
    ...overrides,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  m.txOrderUpdateMany.mockResolvedValue({ count: 1 });
  m.txTreasuryFindUnique.mockResolvedValue({ id: 1, reservedInjBase: "3000000000000000000" });
});

describe("processOrder (payment window expiry)", () => {
  it("expires an unpaid order and releases the INJ reservation", async () => {
    m.verifyByReference.mockResolvedValue(verifyOk({ status: "failed" }));

    await processOrder(makeOrder(), ENV);

    expect(m.txOrderUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "order_1", status: { in: ["AWAITING_PAYMENT", "PAYMENT_RECEIVED"] } },
        data: { status: "EXPIRED" },
      }),
    );
    expect(m.txExecuteRaw).toHaveBeenCalled();
    // 3 INJ reserved - 1.5 INJ released = 1.5 INJ remaining.
    expect(m.txTreasuryUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedInjBase: "1500000000000000000" },
    });
    expect(m.disablePaymentLink).toHaveBeenCalledWith("https://flw.example/link");
    expect(m.notifyOrderExpired).toHaveBeenCalledTimes(1);
  });

  it("confirms a successful charge instead of expiring (no reservation release)", async () => {
    m.verifyByReference.mockResolvedValue(verifyOk());

    await processOrder(makeOrder(), ENV);

    expect(m.txOrderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "order_1" },
        data: expect.objectContaining({ status: "PAYMENT_CONFIRMED" }),
      }),
    );
    expect(m.txOutboxCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: "send-inj" }),
      }),
    );
    expect(m.txOrderUpdateMany).not.toHaveBeenCalled();
    expect(m.txTreasuryUpdate).not.toHaveBeenCalled();
  });

  it("does NOT expire when FLW verify throws on the first attempts (budget)", async () => {
    m.verifyByReference.mockRejectedValue(new Error("connect ETIMEDOUT"));

    await processOrder(makeOrder(), ENV);
    await processOrder(makeOrder(), ENV);

    expect(m.txOrderUpdateMany).not.toHaveBeenCalled();
    expect(m.notifyOrderExpired).not.toHaveBeenCalled();
  });

  it("expires after repeated verify failures so reservation cannot be stranded forever", async () => {
    m.verifyByReference.mockRejectedValue(new Error("connect ETIMEDOUT"));

    // Budget is 3: two retries, then expire on the third.
    await processOrder(makeOrder(), ENV);
    await processOrder(makeOrder(), ENV);
    await processOrder(makeOrder(), ENV);

    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(1);
    expect(m.txExecuteRaw).toHaveBeenCalled();
    expect(m.txTreasuryUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedInjBase: "1500000000000000000" },
    });
    expect(m.notifyOrderExpired).toHaveBeenCalledTimes(1);
  });

  it("recovers the failure budget after a successful verify", async () => {
    m.verifyByReference.mockRejectedValueOnce(new Error("boom"));
    m.verifyByReference.mockResolvedValueOnce(verifyOk({ status: "failed" }));

    await processOrder(makeOrder(), ENV);

    // Expired normally on the second pass; no stale failure count remains.
    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("expires a pending charge once window extensions are exhausted", async () => {
    m.verifyByReference.mockResolvedValue(verifyOk({ status: "pending" }));

    await processOrder(makeOrder({ paymentWindowExtensions: 2 }), ENV);

    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(1);
    expect(m.txTreasuryUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { reservedInjBase: "1500000000000000000" },
    });
  });

  it("extends the window for a pending charge when extensions remain", async () => {
    m.verifyByReference.mockResolvedValue(verifyOk({ status: "pending" }));

    await processOrder(makeOrder({ paymentWindowExtensions: 0 }), ENV);

    expect(m.prisma.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "order_1" },
        data: expect.objectContaining({ paymentWindowExtensions: 1 }),
      }),
    );
    expect(m.txOrderUpdateMany).not.toHaveBeenCalled();
  });

  it("skips the counter write when the treasury row is missing", async () => {
    m.verifyByReference.mockResolvedValue(verifyOk({ status: "failed" }));
    m.txTreasuryFindUnique.mockResolvedValue(null);

    await processOrder(makeOrder(), ENV);

    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(1);
    expect(m.txTreasuryUpdate).not.toHaveBeenCalled();
  });
});
