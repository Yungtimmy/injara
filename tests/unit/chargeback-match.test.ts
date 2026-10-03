import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  class ChargebackLookupError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "ChargebackLookupError";
    }
  }
  const fetchChargeback = vi.fn();
  const orderFindFirst = vi.fn();
  const orderFindUnique = vi.fn();
  const orderUpdate = vi.fn();
  const orderUpdateMany = vi.fn();
  const orderFindMany = vi.fn();
  const webhookFindUnique = vi.fn();
  const webhookFindFirst = vi.fn();
  const webhookUpdate = vi.fn();
  const chargebackFindUnique = vi.fn();
  const chargebackUpsert = vi.fn();
  const chargebackFindUniqueOrThrow = vi.fn();
  const auditFindFirst = vi.fn();
  const auditCreate = vi.fn();
  const outboxCreate = vi.fn();
  const riskCreate = vi.fn();
  const userUpdate = vi.fn();
  const ticketCreate = vi.fn();
  const executeRaw = vi.fn();
  return {
    fetchChargeback,
    orderFindFirst,
    orderFindUnique,
    orderUpdate,
    orderUpdateMany,
    orderFindMany,
    webhookFindUnique,
    webhookFindFirst,
    webhookUpdate,
    chargebackFindUnique,
    chargebackUpsert,
    chargebackFindUniqueOrThrow,
    auditFindFirst,
    auditCreate,
    outboxCreate,
    riskCreate,
    userUpdate,
    ticketCreate,
    executeRaw,
    ChargebackLookupError,
  };
});

vi.mock("../../src/services/flutterwave.js", () => ({
  fetchChargeback: m.fetchChargeback,
  ChargebackLookupError: m.ChargebackLookupError,
  respondToChargeback: vi.fn(),
  disablePaymentLink: vi.fn(),
}));
vi.mock("../../src/services/ledger.js", () => ({
  postTxOnce: vi.fn(),
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/db/prisma.js", () => {
  const tx = {
    chargebackEvent: {
      findUnique: m.chargebackFindUnique,
      upsert: m.chargebackUpsert,
      findUniqueOrThrow: m.chargebackFindUniqueOrThrow,
      update: vi.fn(),
    },
    order: {
      findUnique: m.orderFindUnique,
      findFirst: m.orderFindFirst,
      update: m.orderUpdate,
      updateMany: m.orderUpdateMany,
      findMany: m.orderFindMany,
    },
    auditLog: { findFirst: m.auditFindFirst, create: m.auditCreate },
    riskFlag: { create: m.riskCreate },
    user: { update: m.userUpdate },
    supportTicket: { create: m.ticketCreate },
    outboxJob: { create: m.outboxCreate },
    webhookEvent: { update: m.webhookUpdate, findFirst: m.webhookFindFirst },
    $executeRaw: m.executeRaw,
  };
  return {
    prisma: {
      order: { findFirst: m.orderFindFirst, update: m.orderUpdate, findUnique: m.orderFindUnique },
      webhookEvent: {
        findUnique: m.webhookFindUnique,
        findFirst: m.webhookFindFirst,
        update: m.webhookUpdate,
        findMany: vi.fn().mockResolvedValue([]),
      },
      $transaction: async (fn: (trx: typeof tx) => Promise<void>) => fn(tx),
    },
  };
});

import { processFlwChargeback, readStoredCharge } from "../../src/services/chargebacks.js";

const order = {
  id: "order_1",
  publicId: "BUY-OLD",
  userId: "user_1",
  status: "COMPLETED",
  injAmountBase: "1000",
  ngnAmountKobo: 500_000n,
  feeKobo: 0n,
  paymentReference: "tx_old",
  flwRef: null as string | null,
  flwTransactionId: null as string | null,
  paymentType: null as string | null,
};

const chargebackWebhook = {
  id: "wh_cb",
  processedAt: null,
  payload: {
    event: "chargeback.initiated",
    data: {
      id: 55,
      flw_ref: "FLWREF1",
      amount: 5000,
      status: "initiated",
      stage: "new",
      comment: "stolen",
      due_date: "2026-10-10T12:00:00.000Z",
      type: "local",
      created_at: "2026-10-03T12:00:00.000Z",
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  m.orderUpdate.mockResolvedValue(order);
  m.orderUpdateMany.mockResolvedValue({ count: 0 });
  m.orderFindMany.mockResolvedValue([]);
  m.orderFindUnique.mockResolvedValue(order);
  m.chargebackFindUnique.mockResolvedValue(null);
  m.chargebackUpsert.mockResolvedValue({ id: "cb_row" });
  m.auditFindFirst.mockResolvedValue(null);
  m.auditCreate.mockResolvedValue({ id: "audit_1" });
  m.outboxCreate.mockResolvedValue({ id: "job_1" });
  m.riskCreate.mockResolvedValue({ id: "flag_1" });
  m.userUpdate.mockResolvedValue({});
  m.ticketCreate.mockResolvedValue({ id: "ticket_1" });
  m.executeRaw.mockResolvedValue(1);
  m.webhookUpdate.mockResolvedValue({});
});

describe("readStoredCharge", () => {
  it("reads tx_ref and payment_type from a stored charge.completed payload", () => {
    expect(
      readStoredCharge({
        data: { tx_ref: "tx_old", flw_ref: "FLWREF1", id: 42, payment_type: "card" },
      }),
    ).toEqual({
      txRef: "tx_old",
      flwRef: "FLWREF1",
      transactionId: "42",
      paymentType: "card",
    });
  });
});

describe("processFlwChargeback", () => {
  it("matches an old card order from the stored webhook and does not call Flutterwave", async () => {
    m.webhookFindUnique.mockResolvedValue(chargebackWebhook);
    m.webhookFindFirst.mockResolvedValue({
      txRef: "tx_old",
      payload: {
        data: { tx_ref: "tx_old", flw_ref: "FLWREF1", id: 42, payment_type: "card" },
      },
    });
    m.orderFindFirst.mockImplementation(async (args: { where: { flwRef?: string; paymentReference?: string } }) => {
      if (args.where.flwRef) return null;
      if (args.where.paymentReference === "tx_old") return order;
      return null;
    });
    m.chargebackFindUniqueOrThrow.mockResolvedValue({
      id: "cb_row",
      flwId: "55",
      orderId: "order_1",
      userId: "user_1",
      status: "initiated",
      stage: "new",
      outcome: null,
      amountKobo: 500_000n,
    });

    await processFlwChargeback({ webhookEventId: "wh_cb" });

    expect(m.fetchChargeback).not.toHaveBeenCalled();
    expect(m.orderUpdate).toHaveBeenCalledWith({
      where: { id: "order_1" },
      data: { flwRef: "FLWREF1", paymentType: "card", flwTransactionId: "42" },
    });
    expect(m.chargebackUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { flwId: "55" },
        create: expect.objectContaining({ orderId: "order_1", flwId: "55" }),
      }),
    );
    const actions = m.auditCreate.mock.calls.map(
      (call) => (call[0] as { data: { action: string } }).data.action,
    );
    expect(actions).toContain("chargeback.received");
    expect(actions).not.toContain("chargeback.unmatched");
  });

  it("records an unmatched chargeback when the lookup is not an exact order", async () => {
    m.webhookFindUnique.mockResolvedValue(chargebackWebhook);
    m.webhookFindFirst.mockResolvedValue(null);
    m.orderFindFirst.mockResolvedValue(null);
    m.fetchChargeback.mockRejectedValue(new m.ChargebackLookupError("not an exact match"));
    m.chargebackFindUniqueOrThrow.mockResolvedValue({
      id: "cb_row",
      flwId: "55",
      orderId: null,
      userId: null,
      status: "initiated",
      stage: "new",
      outcome: null,
      amountKobo: 500_000n,
    });

    await processFlwChargeback({ webhookEventId: "wh_cb" });

    expect(m.fetchChargeback).toHaveBeenCalledWith({ id: "55", flwRef: "FLWREF1" });
    expect(m.chargebackUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ flwId: "55", orderId: null }),
      }),
    );
    const actions = m.auditCreate.mock.calls.map(
      (call) => (call[0] as { data: { action: string } }).data.action,
    );
    expect(actions).toContain("chargeback.unmatched");
    expect(actions).not.toContain("chargeback.received");
    expect(m.outboxCreate).toHaveBeenCalled();
  });

  it("does not copy tx_ref from a different dispute the list happened to return", async () => {
    m.webhookFindUnique.mockResolvedValue(chargebackWebhook);
    m.webhookFindFirst.mockResolvedValue(null);
    m.orderFindFirst.mockResolvedValue(null);
    m.fetchChargeback.mockResolvedValue({
      id: 1,
      flw_ref: "OTHER",
      tx_ref: "someone_else",
      status: "lost",
      amount: 10,
    });
    m.chargebackFindUniqueOrThrow.mockResolvedValue({
      id: "cb_row",
      flwId: "55",
      orderId: null,
      userId: null,
      status: "initiated",
      stage: "new",
      outcome: null,
      amountKobo: 500_000n,
    });

    await processFlwChargeback({ webhookEventId: "wh_cb" });

    expect(m.chargebackUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ flwId: "55", orderId: null, txRef: null }),
      }),
    );
    const actions = m.auditCreate.mock.calls.map(
      (call) => (call[0] as { data: { action: string } }).data.action,
    );
    expect(actions).toContain("chargeback.unmatched");
  });
});
