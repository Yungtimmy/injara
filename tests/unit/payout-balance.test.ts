import { beforeEach, describe, expect, it, vi } from "vitest";
import { FLW_PAYOUT_FEE_KOBO } from "../../src/config/constants.js";

const m = vi.hoisted(() => {
  const payoutFindUnique = vi.fn();
  const orderFindUniqueOrThrow = vi.fn();
  const txPayoutUpdateMany = vi.fn();
  const txPayoutFindUnique = vi.fn();
  const txPayoutUpdate = vi.fn();
  const txOrderUpdate = vi.fn();
  const txExecuteRaw = vi.fn();
  const txTreasuryFindUnique = vi.fn();
  const txTreasuryUpdate = vi.fn();
  const txOutboxCreate = vi.fn();
  const postTx = vi.fn();
  const tx = {
    payout: {
      updateMany: txPayoutUpdateMany,
      findUnique: txPayoutFindUnique,
      update: txPayoutUpdate,
    },
    order: { update: txOrderUpdate },
    treasuryState: { findUnique: txTreasuryFindUnique, update: txTreasuryUpdate },
    outboxJob: { create: txOutboxCreate },
    $executeRaw: txExecuteRaw,
  };
  const prisma = {
    payout: { findUnique: payoutFindUnique, update: txPayoutUpdate },
    order: { findUniqueOrThrow: orderFindUniqueOrThrow, update: txOrderUpdate },
    $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
  };
  return {
    payoutFindUnique,
    orderFindUniqueOrThrow,
    txPayoutUpdateMany,
    txPayoutFindUnique,
    txTreasuryFindUnique,
    txTreasuryUpdate,
    txOutboxCreate,
    postTx,
    prisma,
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/ledger.js", () => ({ postTx: m.postTx }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { completePayoutFromWebhook } from "../../src/workers/processors/payout-ngn.js";

const PAYOUT_KOBO = 100_000n;
const ORDER = {
  id: "order_1",
  publicId: "SELL-1",
  ngnAmountKobo: PAYOUT_KOBO + 10_000n + FLW_PAYOUT_FEE_KOBO,
  feeKobo: 10_000n,
  injAmountBase: "1000000",
};

beforeEach(() => {
  vi.clearAllMocks();
  m.payoutFindUnique.mockResolvedValue({
    id: "po_1",
    orderId: ORDER.id,
    status: "PENDING",
    amountKobo: PAYOUT_KOBO,
    flutterwaveId: "99",
    flutterwaveReference: "injara_po_sell_1",
  });
  m.orderFindUniqueOrThrow.mockResolvedValue(ORDER);
  m.txPayoutUpdateMany.mockResolvedValue({ count: 1 });
  m.txPayoutFindUnique.mockResolvedValue({ id: "po_1", amountKobo: PAYOUT_KOBO });
  m.postTx.mockResolvedValue(undefined);
  m.txOutboxCreate.mockResolvedValue({});
});

describe("completePayout saved NGN balance", () => {
  it("decrements the saved balance by the payout plus the transfer fee", async () => {
    const reserved = PAYOUT_KOBO + FLW_PAYOUT_FEE_KOBO;
    m.txTreasuryFindUnique.mockResolvedValue({
      flwAvailableNgnKobo: 500_000n,
      reservedNgnKobo: reserved,
    });

    await completePayoutFromWebhook("injara_po_sell_1", "SUCCESSFUL", "99");

    expect(m.txTreasuryUpdate).toHaveBeenCalledTimes(1);
    expect(m.txTreasuryUpdate.mock.calls[0]![0].data).toEqual({
      reservedNgnKobo: 0n,
      flwAvailableNgnKobo: 500_000n - reserved,
    });
  });

  it("clamps the saved balance at zero", async () => {
    m.txTreasuryFindUnique.mockResolvedValue({
      flwAvailableNgnKobo: 50_000n,
      reservedNgnKobo: PAYOUT_KOBO + FLW_PAYOUT_FEE_KOBO,
    });

    await completePayoutFromWebhook("injara_po_sell_1", "successful", "99");

    expect(m.txTreasuryUpdate.mock.calls[0]![0].data.flwAvailableNgnKobo).toBe(0n);
    expect(m.txTreasuryUpdate.mock.calls[0]![0].data.reservedNgnKobo).toBe(0n);
  });

  it("does not debit again when the payout was already completed", async () => {
    m.txPayoutUpdateMany.mockResolvedValue({ count: 0 });

    await completePayoutFromWebhook("injara_po_sell_1", "successful", "99");

    expect(m.txTreasuryUpdate).not.toHaveBeenCalled();
    expect(m.postTx).not.toHaveBeenCalled();
  });
});
