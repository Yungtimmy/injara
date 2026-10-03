import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => {
  const webhookFindUniqueOrThrow = vi.fn();
  const webhookUpdate = vi.fn();
  const orderFindFirst = vi.fn();
  const orderUpdate = vi.fn();
  const txOrderUpdate = vi.fn();
  const outboxCreate = vi.fn();
  const verifyByReference = vi.fn();

  const txOrderUpdateMany = vi.fn();
  const tx = {
    order: { update: txOrderUpdate, updateMany: txOrderUpdateMany },
    outboxJob: { create: outboxCreate },
    webhookEvent: { update: webhookUpdate },
  };

  const webhookFindFirst = vi.fn();
  const prisma = {
    webhookEvent: {
      findUniqueOrThrow: webhookFindUniqueOrThrow,
      update: webhookUpdate,
      findFirst: webhookFindFirst,
    },
    order: { findFirst: orderFindFirst, update: orderUpdate },
    $transaction: vi.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
  };

  return {
    webhookFindUniqueOrThrow,
    webhookUpdate,
    orderFindFirst,
    orderUpdate,
    txOrderUpdate,
    txOrderUpdateMany,
    outboxCreate,
    verifyByReference,
    webhookFindFirst,
    prisma,
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/flutterwave.js", () => ({
  verifyByReference: m.verifyByReference,
}));
vi.mock("../../src/services/ledger.js", () => ({ postTx: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { processFlwCharge } from "../../src/workers/processors/flw-charge.js";

const TX_REF = "injara_buy_buy_20260920_k7q2";
// 1.5 INJ example from the design: gross 1_267_518 + fee 25_350 = 1_292_868.
const CHARGE_KOBO = 1_292_868n;

const makeOrder = (overrides: Record<string, unknown> = {}) => ({
  id: "order_1",
  publicId: "BUY-20260920-K7Q2",
  status: "AWAITING_PAYMENT",
  paymentReference: TX_REF,
  ngnAmountKobo: CHARGE_KOBO,
  feeKobo: 25_350n,
  ...overrides,
});

const makeWebhookEvent = (overrides: Record<string, unknown> = {}) => ({
  id: "wh_1",
  processedAt: null,
  payload: {
    event: "charge.completed",
    data: { id: 42, status: "successful", tx_ref: TX_REF, amount: "12928.68" },
  },
  ...overrides,
});

const makeVerify = (overrides: Record<string, unknown> = {}) => ({
  data: {
    id: 42,
    status: "successful",
    currency: "NGN",
    tx_ref: TX_REF,
    amount: "12928.68",
    charged_amount: "12928.68",
    payment_type: "bank_transfer",
    ...overrides,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("processFlwCharge routing", () => {
  it("ignores a webhook body that was already processed (duplicate delivery)", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(
      makeWebhookEvent({ processedAt: new Date() }),
    );

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.orderFindFirst).not.toHaveBeenCalled();
    expect(m.orderUpdate).not.toHaveBeenCalled();
    expect(m.txOrderUpdate).not.toHaveBeenCalled();
    expect(m.outboxCreate).not.toHaveBeenCalled();
  });

  it("routes a successful-but-mismatched charge to MANUAL_REVIEW without sending", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder());
    // `amount` (requested) does not match the order charge, even though
    // `charged_amount` happens to line up. K20: never fulfill on charged_amount.
    m.verifyByReference.mockResolvedValue(
      makeVerify({ amount: "12000.00", charged_amount: "12928.68" }),
    );

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.orderUpdate).toHaveBeenCalledTimes(1);
    expect(m.orderUpdate.mock.calls[0]![0].data.status).toBe("MANUAL_REVIEW");
    expect(m.txOrderUpdate).not.toHaveBeenCalled();
    expect(m.outboxCreate).not.toHaveBeenCalled();
    expect(m.webhookUpdate).toHaveBeenCalled();
  });

  it("confirms an exact charge and enqueues exactly one send-inj job", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder());
    m.verifyByReference.mockResolvedValue(makeVerify());
    // CAS claim inside confirmBuyCharge must succeed for the capture to run.
    m.txOrderUpdateMany.mockResolvedValue({ count: 1 });

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.txOrderUpdateMany).toHaveBeenCalledTimes(1);
    expect(m.txOrderUpdateMany.mock.calls[0]![0].data.status).toBe("PAYMENT_CONFIRMED");
    expect(m.outboxCreate).toHaveBeenCalledTimes(1);
    expect(m.outboxCreate.mock.calls[0]![0].data.kind).toBe("send-inj");
    expect(m.orderUpdate).not.toHaveBeenCalled();
  });

  it("skips capture when another path already confirmed the order (idempotent)", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder());
    m.verifyByReference.mockResolvedValue(makeVerify());
    // CAS loses: the sweeper confirmed the payment a moment earlier.
    m.txOrderUpdateMany.mockResolvedValue({ count: 0 });

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.outboxCreate).not.toHaveBeenCalled();
  });

  it("holds a card charge on an order that was not allowed to take card", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder({ cardAllowed: false }));
    m.verifyByReference.mockResolvedValue(makeVerify({ payment_type: "card" }));
    m.txOrderUpdateMany.mockResolvedValue({ count: 1 });

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.txOrderUpdateMany.mock.calls[0]![0].data.status).toBe("MANUAL_REVIEW");
    expect(m.txOrderUpdateMany.mock.calls[0]![0].data.failureReason).toBe(
      "card payment on non-card order",
    );
    expect(m.outboxCreate).not.toHaveBeenCalled();
  });

  it("fails closed when neither verify nor the webhook names the payment method", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder({ cardAllowed: false }));
    m.verifyByReference.mockResolvedValue(makeVerify({ payment_type: undefined }));
    m.webhookFindFirst.mockResolvedValue(null);
    m.txOrderUpdateMany.mockResolvedValue({ count: 1 });

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.txOrderUpdateMany.mock.calls[0]![0].data.failureReason).toBe("payment_type missing");
    expect(m.outboxCreate).not.toHaveBeenCalled();
  });

  it("does not re-send when the order is already past PAYMENT_CONFIRMED", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder({ status: "PAYMENT_CONFIRMED" }));
    m.verifyByReference.mockResolvedValue(makeVerify());

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.txOrderUpdate).not.toHaveBeenCalled();
    expect(m.outboxCreate).not.toHaveBeenCalled();
  });

  it("treats a non-successful attempt as a non-event", async () => {
    m.webhookFindUniqueOrThrow.mockResolvedValue(makeWebhookEvent());
    m.orderFindFirst.mockResolvedValue(makeOrder());
    m.verifyByReference.mockResolvedValue(makeVerify({ status: "failed" }));

    await processFlwCharge({ webhookEventId: "wh_1" });

    expect(m.orderUpdate).not.toHaveBeenCalled();
    expect(m.txOrderUpdate).not.toHaveBeenCalled();
    expect(m.outboxCreate).not.toHaveBeenCalled();
    expect(m.webhookUpdate).toHaveBeenCalled();
  });
});
