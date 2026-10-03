import { prisma } from "../db/prisma.js";
import type { PrismaTransactionClient } from "../db/tx.js";
import { childLogger } from "../utils/logger.js";
import { postTxOnce } from "./ledger.js";
import {
  ChargebackLookupError,
  fetchChargeback,
  respondToChargeback,
  type FlwChargeback,
} from "./flutterwave.js";
import {
  chargebackStatusAdvances,
  chargebackUserOpenedMessage,
  chargebackUserOutcomeMessage,
  formatRemaining,
  formatWat,
  isPreSendBuyStatus,
  normalizeChargebackStatus,
  normalizePaymentType,
  normalizeStage,
  OPEN_CHARGEBACK_STATUSES,
  parseChargebackAmountKobo,
} from "../domain/chargeback.js";
import { injBaseToHuman, koboToNgnString } from "../domain/money.js";

const log = childLogger({ service: "chargebacks" });

const PRE_SEND_PARK = ["PAYMENT_CONFIRMED", "SEND_FAILED"] as const;

export class ChargebackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChargebackError";
  }
}

interface ChargebackJob {
  webhookEventId?: string | null;
  payload?: {
    source?: string;
    chargeback?: { id?: number | string; flw_ref?: string };
    webhookEventId?: string;
  };
}

export async function orderHasOpenChargeback(orderId: string): Promise<boolean> {
  const row = await prisma.chargebackEvent.findFirst({
    where: {
      orderId,
      status: { in: [...OPEN_CHARGEBACK_STATUSES] },
    },
    select: { id: true },
  });
  return row !== null;
}

export async function refundBlockedReason(orderId: string): Promise<string | null> {
  const open = await orderHasOpenChargeback(orderId);
  if (!open) return null;
  return "A chargeback is open on this order. Accepting the chargeback is the refund. Refunding as well can pay the customer twice.";
}

/**
 * Idempotent processor for webhook deliveries and poller jobs.
 * Matches the order from data we already stored before calling Flutterwave.
 * A lookup that is not an exact id/flw_ref hit is recorded unmatched.
 */
export async function processFlwChargeback(job: ChargebackJob): Promise<void> {
  const webhookEventId = job.webhookEventId ?? job.payload?.webhookEventId ?? null;
  let webhook: { id: string; payload: unknown; processedAt: Date | null } | null = null;
  if (webhookEventId) {
    webhook = await prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
    if (webhook?.processedAt) return;
  }

  const fromPoll =
    job.payload?.source === "poll" ? chargebackRecord(job.payload.chargeback) : null;
  const fromHook = chargebackRecord(webhook?.payload);
  let remote = fromPoll ?? fromHook;
  let lookedUp = false;

  if (!remote) {
    const hint = hintFrom(job.payload?.chargeback ?? webhook?.payload);
    if (!hint.id && !hint.flwRef) {
      if (webhook) {
        await prisma.webhookEvent.update({
          where: { id: webhook.id },
          data: { processedAt: new Date(), processError: "chargeback payload missing id" },
        });
      }
      log.warn({ webhookEventId }, "Chargeback job without id or flw_ref");
      return;
    }
    // /cb_add only has an id. One exact lookup, then stop if Flutterwave
    // does not return that dispute.
    lookedUp = true;
    remote = await fetchChargeback(hint);
  }

  remote = await attachStoredCharge(remote);
  if (!lookedUp && !remote.tx_ref && remote.transaction_id == null) {
    const preview = await matchOrder(remote);
    if (!preview) {
      const hint = {
        id: remote.id != null ? String(remote.id) : undefined,
        flwRef: remote.flw_ref ? String(remote.flw_ref) : undefined,
      };
      if (hint.id || hint.flwRef) {
        try {
          const fetched = await fetchChargeback(hint);
          const idOk = !hint.id || String(fetched.id) === hint.id;
          const refOk = !hint.flwRef || fetched.flw_ref === hint.flwRef;
          if (!idOk || !refOk) {
            log.warn(
              { flwId: hint.id, flwRef: hint.flwRef, got: fetched.id },
              "Chargeback lookup returned a different dispute; leaving this one unmatched",
            );
          } else {
            remote = await attachStoredCharge({
              ...remote,
              ...fetched,
              id: hint.id ?? fetched.id,
              flw_ref: remote.flw_ref ?? fetched.flw_ref,
            });
          }
        } catch (err) {
          if (!(err instanceof ChargebackLookupError)) throw err;
          log.warn(
            { err, flwId: hint.id, flwRef: hint.flwRef },
            "Chargeback lookup was not an exact match; recording it unmatched",
          );
        }
      }
    }
  }

  await applyRemoteChargeback(remote, webhook?.id ?? null);
}

export async function applyRemoteChargeback(
  remote: FlwChargeback,
  webhookEventId: string | null,
): Promise<void> {
  const flwId = String(remote.id);
  const status = normalizeChargebackStatus(remote.status);
  const stage = normalizeStage(remote.stage);
  const amountKobo = parseChargebackAmountKobo(remote.amount);
  const order = await matchOrder(remote);

  const linksToDisable: string[] = [];
  const notifies: NotifyPlan[] = [];

  await prisma.$transaction(async (tx) => {
    notifies.length = 0;
    linksToDisable.length = 0;
    const existing = await tx.chargebackEvent.findUnique({ where: { flwId } });
    const advance = chargebackStatusAdvances(
      existing ? { status: existing.status, stage: existing.stage } : null,
      { status, stage },
    );
    const statusToStore = advance === "ignore" && existing ? existing.status : status;

    await tx.chargebackEvent.upsert({
      where: { flwId },
      create: chargebackWrite(remote, {
        flwId,
        status: statusToStore,
        stage,
        amountKobo,
        orderId: order?.id ?? null,
        userId: order?.userId ?? null,
      }),
      update: chargebackUpdate(remote, {
        status: statusToStore,
        stage: advance === "reopen" ? stage : (stage ?? existing?.stage ?? null),
        amountKobo,
        orderId: existing?.orderId ?? order?.id ?? null,
        userId: existing?.userId ?? order?.userId ?? null,
        clearResponse: advance === "reopen",
      }),
    });

    // Serialize webhook + poller on this chargeback before any ledger write.
    await tx.$executeRaw`SELECT id FROM chargeback_events WHERE flw_id = ${flwId} FOR UPDATE`;
    const locked = await tx.chargebackEvent.findUniqueOrThrow({ where: { flwId } });

    const linkedOrder = locked.orderId
      ? await tx.order.findUnique({ where: { id: locked.orderId } })
      : order;

    if (advance === "reopen") {
      await tx.auditLog.create({
        data: {
          actorType: "system",
          action: "chargeback.reopened",
          entityType: "chargeback",
          entityId: locked.id,
          after: { flwId, stage, dueAt: remote.due_date ?? null },
        },
      });
      notifies.push({ chargebackId: locked.id, kind: "reopened" });
    }

    const alreadyReceived = await tx.auditLog.findFirst({
      where: {
        entityType: "chargeback",
        entityId: locked.id,
        action: "chargeback.received",
      },
      select: { id: true },
    });

    if (!alreadyReceived && linkedOrder) {
      const parked = await firstSight(tx, locked, linkedOrder, amountKobo);
      linksToDisable.push(...parked.links);
      notifies.push({ chargebackId: locked.id, kind: "opened" });
    } else if (!alreadyReceived && !linkedOrder) {
      await tx.auditLog.create({
        data: {
          actorType: "system",
          action: "chargeback.unmatched",
          entityType: "chargeback",
          entityId: locked.id,
          after: { flwId, unmatched: true, amountKobo: amountKobo?.toString() ?? null },
        },
      });
      notifies.push({ chargebackId: locked.id, kind: "unmatched" });
    }

    const fresh = await tx.chargebackEvent.findUniqueOrThrow({ where: { flwId } });
    if (!fresh.outcome && isOutcomeStatus(statusToStore)) {
      const booked = await bookOutcome(tx, fresh, linkedOrder, statusToStore, amountKobo);
      if (booked) {
        notifies.push({
          chargebackId: fresh.id,
          kind: statusToStore === "won" || statusToStore === "reversed" ? "won" : "lost",
        });
      }
    }

    if (webhookEventId) {
      await tx.webhookEvent.update({
        where: { id: webhookEventId },
        data: {
          processedAt: new Date(),
          orderId: linkedOrder?.id ?? null,
          processError: null,
        },
      });
    }

    for (const plan of notifies) {
      await tx.outboxJob.create({
        data: {
          kind: "notify-chargeback",
          payload: plan,
        },
      });
    }
  });

  const { disablePaymentLink } = await import("./flutterwave.js");
  for (const link of linksToDisable) {
    await disablePaymentLink(link);
  }

  log.info({ flwId, status, orderId: order?.id ?? null }, "Chargeback applied");
}

type NotifyPlan = {
  chargebackId: string;
  kind: "opened" | "reopened" | "unmatched" | "won" | "lost";
};

async function matchOrder(remote: FlwChargeback) {
  const txRef = remote.tx_ref ? String(remote.tx_ref) : null;
  const flwTxn = remote.transaction_id != null ? String(remote.transaction_id) : null;
  const flwRef = remote.flw_ref ? String(remote.flw_ref) : null;
  if (txRef) {
    const byRef = await prisma.order.findFirst({ where: { paymentReference: txRef } });
    if (byRef) return byRef;
  }
  if (flwTxn) {
    const byTxn = await prisma.order.findFirst({ where: { flwTransactionId: flwTxn } });
    if (byTxn) return byTxn;
  }
  if (flwRef) {
    const byFlw = await prisma.order.findFirst({ where: { flwRef: flwRef } });
    if (byFlw) return byFlw;
  }
  return null;
}

interface StoredCharge {
  txRef: string | null;
  flwRef: string | null;
  transactionId: string | null;
  paymentType: string | null;
}

/** Pull tx_ref / flw_ref / payment_type out of a stored charge.completed body. */
export function readStoredCharge(payload: unknown): StoredCharge | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== "object") return null;
  const body = data as {
    tx_ref?: unknown;
    flw_ref?: unknown;
    id?: unknown;
    payment_type?: unknown;
  };
  const flwRef = typeof body.flw_ref === "string" && body.flw_ref ? body.flw_ref : null;
  const txRef = typeof body.tx_ref === "string" && body.tx_ref ? body.tx_ref : null;
  if (!flwRef && !txRef) return null;
  return {
    txRef,
    flwRef,
    transactionId: body.id != null ? String(body.id) : null,
    paymentType: normalizePaymentType(body.payment_type),
  };
}

function chargebackRecord(payload: unknown): FlwChargeback | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as { data?: unknown };
  const data = (body.data && typeof body.data === "object" ? body.data : body) as Record<
    string,
    unknown
  >;
  if (data.id == null || typeof data.status !== "string" || !data.status) return null;
  return {
    id: data.id as number | string,
    amount: (data.amount as number | string | undefined) ?? 0,
    status: data.status,
    flw_ref: typeof data.flw_ref === "string" ? data.flw_ref : undefined,
    stage: typeof data.stage === "string" ? data.stage : undefined,
    comment: typeof data.comment === "string" ? data.comment : undefined,
    due_date: typeof data.due_date === "string" ? data.due_date : undefined,
    type: typeof data.type === "string" ? data.type : undefined,
    created_at: typeof data.created_at === "string" ? data.created_at : undefined,
    transaction_id: data.transaction_id as number | string | undefined,
    tx_ref: typeof data.tx_ref === "string" ? data.tx_ref : undefined,
  };
}

/**
 * Orders opened before flw_ref was stored can still be matched from the
 * charge.completed webhook we already saved. No Flutterwave call.
 */
async function findStoredChargeByFlwRef(flwRef: string): Promise<StoredCharge | null> {
  const hook = await prisma.webhookEvent.findFirst({
    where: {
      event: "charge.completed",
      payload: { path: ["data", "flw_ref"], equals: flwRef },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!hook) return null;
  const stored = readStoredCharge(hook.payload);
  if (!stored) return null;
  return { ...stored, txRef: stored.txRef ?? hook.txRef };
}

async function backfillOrderPayment(
  txRef: string,
  fields: { flwRef?: string | null; paymentType?: string | null; transactionId?: string | null },
): Promise<boolean> {
  const order = await prisma.order.findFirst({ where: { paymentReference: txRef } });
  if (!order) return false;
  const data: { flwRef?: string; paymentType?: string; flwTransactionId?: string } = {};
  if (!order.flwRef && fields.flwRef) data.flwRef = fields.flwRef;
  if (!order.paymentType && fields.paymentType) data.paymentType = fields.paymentType;
  if (!order.flwTransactionId && fields.transactionId) data.flwTransactionId = fields.transactionId;
  if (Object.keys(data).length === 0) return false;
  await prisma.order.update({ where: { id: order.id }, data });
  return true;
}

async function attachStoredCharge(remote: FlwChargeback): Promise<FlwChargeback> {
  let next = remote;
  if (next.flw_ref && !next.tx_ref && next.transaction_id == null) {
    const byRef = await prisma.order.findFirst({ where: { flwRef: String(next.flw_ref) } });
    if (byRef?.paymentReference) {
      next = {
        ...next,
        tx_ref: byRef.paymentReference,
        transaction_id: byRef.flwTransactionId ?? undefined,
      };
    } else {
      const stored = await findStoredChargeByFlwRef(String(next.flw_ref));
      if (stored?.txRef) {
        next = {
          ...next,
          tx_ref: stored.txRef,
          transaction_id: next.transaction_id ?? stored.transactionId ?? undefined,
          flw_ref: next.flw_ref ?? stored.flwRef ?? undefined,
        };
        await backfillOrderPayment(stored.txRef, {
          flwRef: next.flw_ref,
          paymentType: stored.paymentType,
          transactionId: stored.transactionId,
        });
      }
    }
  } else if (next.tx_ref) {
    await backfillOrderPayment(String(next.tx_ref), {
      flwRef: next.flw_ref,
      transactionId: next.transaction_id != null ? String(next.transaction_id) : null,
    });
  }
  return next;
}

/**
 * One-off fill of orders.flw_ref and payment_type from charge.completed
 * payloads already in webhook_events. Database only.
 */
export async function backfillOrdersFromStoredCharges(): Promise<number> {
  const hooks = await prisma.webhookEvent.findMany({
    where: { event: "charge.completed", txRef: { not: null } },
    select: { txRef: true, payload: true },
  });
  let updated = 0;
  for (const hook of hooks) {
    const stored = readStoredCharge(hook.payload);
    const txRef = stored?.txRef ?? hook.txRef;
    if (!txRef) continue;
    const wrote = await backfillOrderPayment(txRef, {
      flwRef: stored?.flwRef,
      paymentType: stored?.paymentType,
      transactionId: stored?.transactionId,
    });
    if (wrote) updated += 1;
  }
  return updated;
}

function chargebackWrite(
  remote: FlwChargeback,
  fields: {
    flwId: string;
    status: string;
    stage: string | null;
    amountKobo: bigint | null;
    orderId: string | null;
    userId: string | null;
  },
) {
  return {
    flwId: fields.flwId,
    status: fields.status,
    stage: fields.stage,
    amountKobo: fields.amountKobo,
    orderId: fields.orderId,
    userId: fields.userId,
    txRef: remote.tx_ref ? String(remote.tx_ref) : null,
    flwRef: remote.flw_ref ? String(remote.flw_ref) : null,
    flwTransactionId: remote.transaction_id != null ? String(remote.transaction_id) : null,
    type: remote.type ? String(remote.type).toLowerCase() : null,
    reason: remote.comment ? String(remote.comment) : null,
    dueAt: parseDate(remote.due_date),
    flwCreatedAt: parseDate(remote.created_at),
    payload: remote as never,
  };
}

function chargebackUpdate(
  remote: FlwChargeback,
  fields: {
    status: string;
    stage: string | null;
    amountKobo: bigint | null;
    orderId: string | null;
    userId: string | null;
    clearResponse: boolean;
  },
) {
  return {
    status: fields.status,
    stage: fields.stage,
    amountKobo: fields.amountKobo,
    orderId: fields.orderId,
    userId: fields.userId,
    txRef: remote.tx_ref ? String(remote.tx_ref) : undefined,
    flwRef: remote.flw_ref ? String(remote.flw_ref) : undefined,
    flwTransactionId:
      remote.transaction_id != null ? String(remote.transaction_id) : undefined,
    type: remote.type ? String(remote.type).toLowerCase() : undefined,
    reason: remote.comment ? String(remote.comment) : undefined,
    dueAt: parseDate(remote.due_date) ?? undefined,
    flwCreatedAt: parseDate(remote.created_at) ?? undefined,
    payload: remote as never,
    ...(fields.clearResponse
      ? { responseAction: null, respondedAt: null, responseComment: null }
      : {}),
  };
}

async function firstSight(
  tx: PrismaTransactionClient,
  row: { id: string; flwId: string; amountKobo: bigint | null },
  order: {
    id: string;
    publicId: string;
    userId: string;
    status: string;
    injAmountBase: string;
    ngnAmountKobo: bigint;
    feeKobo: bigint;
  },
  amountKobo: bigint | null,
): Promise<{ links: string[] }> {
  const kobo = amountKobo ?? row.amountKobo ?? 0n;
  const detail = `cb=${row.flwId} order=${order.publicId} ngn=${koboToNgnString(kobo)}`;

  await tx.riskFlag.create({
    data: {
      userId: order.userId,
      type: "CHARGEBACK",
      detail,
      active: true,
    },
  });
  await tx.user.update({
    where: { id: order.userId },
    data: {
      riskScore: { increment: 100 },
      cardEnabled: false,
      cardEnabledAt: null,
      cardEnabledBy: null,
      cardNote: `revoked: chargeback ${row.flwId}`,
    },
  });
  await tx.auditLog.create({
    data: {
      actorType: "system",
      action: "user.card_disable",
      entityType: "user",
      entityId: order.userId,
      after: { cardEnabled: false, reason: `chargeback ${row.flwId}` },
    },
  });

  if (kobo > 0n) {
    await bookHold(tx, row.flwId, order.id, kobo);
  }

  if (order.status === "PAYMENT_CONFIRMED" || order.status === "SEND_FAILED") {
    await tx.order.updateMany({
      where: { id: order.id, status: { in: [...PRE_SEND_PARK] } },
      data: { status: "MANUAL_REVIEW", failureReason: `chargeback ${row.flwId}` },
    });
  }

  await tx.auditLog.create({
    data: {
      actorType: "system",
      action: "chargeback.received",
      entityType: "chargeback",
      entityId: row.id,
      after: {
        flwId: row.flwId,
        orderId: order.id,
        publicId: order.publicId,
        amountKobo: kobo.toString(),
      },
    },
  });
  await tx.supportTicket.create({
    data: {
      userId: order.userId,
      orderId: order.id,
      message: `Chargeback ${row.flwId} opened`,
      status: "open",
    },
  });

  const openLinks = await tx.order.findMany({
    where: {
      userId: order.userId,
      status: "AWAITING_PAYMENT",
      cardAllowed: true,
      paymentLink: { not: null },
    },
    select: { paymentLink: true },
  });

  return {
    links: openLinks.flatMap((item) => (item.paymentLink ? [item.paymentLink] : [])),
  };
}

async function bookHold(
  tx: PrismaTransactionClient,
  flwId: string,
  orderId: string,
  amountKobo: bigint,
): Promise<void> {
  await postTxOnce(tx, `cb_hold:${flwId}`, orderId, [
    {
      account: "CHARGEBACK_HOLD_NGN",
      asset: "NGN",
      amountBase: amountKobo.toString(),
      direction: "debit",
    },
    {
      account: "TREASURY_NGN_FLW",
      asset: "NGN",
      amountBase: amountKobo.toString(),
      direction: "credit",
    },
  ], "hold");
}

function isOutcomeStatus(status: string): boolean {
  return (
    status === "won" ||
    status === "lost" ||
    status === "reversed" ||
    status === "accepted"
  );
}

async function bookOutcome(
  tx: PrismaTransactionClient,
  row: {
    id: string;
    flwId: string;
    orderId: string | null;
    outcome: string | null;
    amountKobo: bigint | null;
  },
  order: {
    id: string;
    status: string;
    injAmountBase: string;
    ngnAmountKobo: bigint;
    feeKobo: bigint;
    publicId: string;
  } | null,
  status: string,
  amountKobo: bigint | null,
): Promise<boolean> {
  if (row.outcome) return false;
  if (!order || !row.orderId) return false;
  const kobo = amountKobo ?? row.amountKobo;
  if (kobo == null || kobo <= 0n) return false;

  await bookHold(tx, row.flwId, order.id, kobo);

  if (status === "won" || status === "reversed") {
    await postTxOnce(tx, `cb_release:${row.flwId}`, order.id, [
      {
        account: "TREASURY_NGN_FLW",
        asset: "NGN",
        amountBase: kobo.toString(),
        direction: "debit",
      },
      {
        account: "CHARGEBACK_HOLD_NGN",
        asset: "NGN",
        amountBase: kobo.toString(),
        direction: "credit",
      },
    ], "release");
    await tx.chargebackEvent.update({
      where: { id: row.id },
      data: { outcome: status, resolvedAt: new Date(), lossKobo: 0n },
    });
    return true;
  }

  if (status === "accepted" || status === "lost") {
    if (isPreSendBuyStatus(order.status)) {
      await bookPreSendRefund(tx, row.flwId, order, kobo);
      await tx.order.updateMany({
        where: { id: order.id, status: "MANUAL_REVIEW" },
        data: { status: "REFUNDED", refundReference: `cb:${row.flwId}` },
      });
      await tx.chargebackEvent.update({
        where: { id: row.id },
        data: { outcome: status, resolvedAt: new Date(), lossKobo: 0n },
      });
    } else {
      await postTxOnce(tx, `cb_loss:${row.flwId}`, order.id, [
        {
          account: "CHARGEBACK_LOSS_NGN",
          asset: "NGN",
          amountBase: kobo.toString(),
          direction: "debit",
        },
        {
          account: "CHARGEBACK_HOLD_NGN",
          asset: "NGN",
          amountBase: kobo.toString(),
          direction: "credit",
        },
      ], "loss");
      await tx.chargebackEvent.update({
        where: { id: row.id },
        data: { outcome: status, resolvedAt: new Date(), lossKobo: kobo },
      });
    }
    return true;
  }
  return false;
}

async function bookPreSendRefund(
  tx: PrismaTransactionClient,
  flwId: string,
  order: { id: string; injAmountBase: string; ngnAmountKobo: bigint; feeKobo: bigint },
  chargebackKobo: bigint,
): Promise<void> {
  const fee = BigInt(order.feeKobo);
  const gross = BigInt(order.ngnAmountKobo) - fee;
  const payable = gross + fee;
  if (payable === chargebackKobo && fee >= 0n && gross >= 0n) {
    await postTxOnce(tx, `cb_refund:${flwId}`, order.id, [
      {
        account: "USER_CLEARING_NGN",
        asset: "NGN",
        amountBase: gross.toString(),
        direction: "debit",
      },
      {
        account: "FEES_NGN",
        asset: "NGN",
        amountBase: fee.toString(),
        direction: "debit",
      },
      {
        account: "CHARGEBACK_HOLD_NGN",
        asset: "NGN",
        amountBase: chargebackKobo.toString(),
        direction: "credit",
      },
    ], "refund");
  } else {
    await postTxOnce(tx, `cb_refund:${flwId}`, order.id, [
      {
        account: "USER_CLEARING_NGN",
        asset: "NGN",
        amountBase: chargebackKobo.toString(),
        direction: "debit",
      },
      {
        account: "CHARGEBACK_HOLD_NGN",
        asset: "NGN",
        amountBase: chargebackKobo.toString(),
        direction: "credit",
      },
    ], "refund");
  }

  await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
  await postTxOnce(tx, `cb_unreserve:${order.id}`, order.id, [
    {
      account: "TREASURY_INJ",
      asset: "INJ",
      amountBase: order.injAmountBase,
      direction: "debit",
    },
    {
      account: "TREASURY_INJ_RESERVED",
      asset: "INJ",
      amountBase: order.injAmountBase,
      direction: "credit",
    },
  ], "unreserve");
  const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
  if (treasury) {
    const current = BigInt(treasury.reservedInjBase);
    const amount = BigInt(order.injAmountBase);
    await tx.treasuryState.update({
      where: { id: 1 },
      data: { reservedInjBase: (current > amount ? current - amount : 0n).toString() },
    });
  }
}

function hintFrom(payload: unknown): { id?: string; flwRef?: string } {
  const body = payload as {
    data?: { id?: number | string; flw_ref?: string };
    id?: number | string;
    flw_ref?: string;
  } | null;
  const data = body?.data ?? body;
  const id = data?.id != null ? String(data.id) : undefined;
  const flwRef = data?.flw_ref ? String(data.flw_ref) : undefined;
  return { id, flwRef };
}

function parseDate(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function linkChargeback(
  flwId: string,
  publicId: string,
  adminUserId: string,
): Promise<void> {
  const order = await prisma.order.findUnique({ where: { publicId } });
  if (!order) throw new ChargebackError(`Order ${publicId} not found.`);
  const row = await prisma.chargebackEvent.findUnique({ where: { flwId } });
  if (!row) throw new ChargebackError(`Chargeback ${flwId} is not in Injara yet. Use /cb_add first.`);
  if (row.orderId && row.orderId !== order.id) {
    throw new ChargebackError("This chargeback is already linked to a different order.");
  }

  await prisma.chargebackEvent.update({
    where: { id: row.id },
    data: { orderId: order.id, userId: order.userId, txRef: row.txRef ?? order.paymentReference },
  });
  await prisma.auditLog.create({
    data: {
      actorUserId: adminUserId,
      actorType: "admin",
      action: "chargeback.link",
      entityType: "chargeback",
      entityId: row.id,
      after: { flwId, publicId, orderId: order.id },
    },
  });

  let remote: FlwChargeback;
  try {
    remote = row.flwRef
      ? await fetchChargeback({ flwRef: row.flwRef, id: flwId })
      : await fetchChargeback({ id: flwId });
  } catch (err) {
    if (!(err instanceof ChargebackLookupError)) throw err;
    remote = chargebackRecord(row.payload) ?? {
      id: flwId,
      amount: row.amountKobo != null ? Number(row.amountKobo) / 100 : 0,
      status: row.status,
      flw_ref: row.flwRef ?? undefined,
      tx_ref: row.txRef ?? order.paymentReference ?? undefined,
      stage: row.stage ?? undefined,
    };
  }
  remote = await attachStoredCharge({
    ...remote,
    id: flwId,
    tx_ref: remote.tx_ref ?? order.paymentReference ?? undefined,
  });
  await applyRemoteChargeback(remote, null);
}

export async function acceptChargeback(
  flwId: string,
  adminUserId: string,
  comment: string,
): Promise<void> {
  const row = await prisma.chargebackEvent.findUnique({
    where: { flwId },
    include: { order: true },
  });
  if (!row) throw new ChargebackError(`Chargeback ${flwId} not found.`);
  if (row.order?.status === "REFUNDED") {
    throw new ChargebackError(
      "This order was already refunded. Decline the chargeback and attach proof of the refund. Accepting it can pay the customer twice.",
    );
  }
  const returned = await respondToChargeback(flwId, { action: "accept", comment });
  await prisma.chargebackEvent.update({
    where: { id: row.id },
    data: {
      responseAction: "accept",
      responseComment: comment,
      respondedAt: new Date(),
      respondedBy: adminUserId,
    },
  });
  await prisma.auditLog.create({
    data: {
      actorUserId: adminUserId,
      actorType: "admin",
      action: "chargeback.accept",
      entityType: "chargeback",
      entityId: row.id,
      after: { flwId, comment },
    },
  });
  if (String(returned.id) !== flwId) {
    throw new ChargebackError(
      "Flutterwave accepted the dispute but returned a different chargeback. It was not booked.",
    );
  }
  await applyRemoteChargeback(await attachStoredCharge(returned), null);
}

export async function declineChargeback(
  flwId: string,
  adminUserId: string,
  proofUrl: string,
  comment: string,
): Promise<void> {
  if (!/^https?:\/\//i.test(proofUrl)) {
    throw new ChargebackError("Decline needs an https proof link (one PDF or image under 8 MB).");
  }
  const row = await prisma.chargebackEvent.findUnique({ where: { flwId } });
  if (!row) throw new ChargebackError(`Chargeback ${flwId} not found.`);
  const returned = await respondToChargeback(flwId, {
    action: "decline",
    comment,
    prooflink: proofUrl,
  });
  await prisma.chargebackEvent.update({
    where: { id: row.id },
    data: {
      responseAction: "decline",
      responseComment: comment,
      proofUrl,
      respondedAt: new Date(),
      respondedBy: adminUserId,
    },
  });
  await prisma.auditLog.create({
    data: {
      actorUserId: adminUserId,
      actorType: "admin",
      action: "chargeback.decline",
      entityType: "chargeback",
      entityId: row.id,
      after: { flwId, proofUrl, comment },
    },
  });
  if (String(returned.id) !== flwId) {
    throw new ChargebackError(
      "Flutterwave declined the dispute but returned a different chargeback. It was not booked.",
    );
  }
  await applyRemoteChargeback(await attachStoredCharge(returned), null);
}

export async function unfreezeChargebackUser(
  flwId: string,
  adminUserId: string,
): Promise<{ telegramId: string | null }> {
  const row = await prisma.chargebackEvent.findUnique({
    where: { flwId },
    include: { user: true },
  });
  if (!row?.userId) throw new ChargebackError("Chargeback has no user to unfreeze. Link it first.");
  await prisma.$transaction(async (tx) => {
    await tx.riskFlag.updateMany({
      where: {
        userId: row.userId!,
        type: "CHARGEBACK",
        active: true,
        detail: { contains: `cb=${flwId}` },
      },
      data: { active: false },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: adminUserId,
        actorType: "admin",
        action: "user.unfreeze",
        entityType: "user",
        entityId: row.userId!,
        after: { flwId, cardEnabled: false },
      },
    });
  });
  return { telegramId: row.user?.telegramId ?? null };
}

export async function listOpenChargebacks() {
  return prisma.chargebackEvent.findMany({
    where: { status: { in: [...OPEN_CHARGEBACK_STATUSES] }, outcome: null },
    orderBy: { dueAt: "asc" },
    take: 20,
    include: {
      order: { select: { publicId: true, status: true, orderType: true } },
      user: { select: { telegramId: true, username: true } },
    },
  });
}

export function formatChargebackListLine(row: {
  flwId: string;
  status: string;
  stage: string | null;
  amountKobo: bigint | null;
  dueAt: Date | null;
  order: { publicId: string } | null;
}): string {
  const amount = row.amountKobo != null ? `₦${koboToNgnString(row.amountKobo)}` : "₦?";
  const due = row.dueAt
    ? `${formatWat(row.dueAt)} (${formatRemaining(row.dueAt.getTime() - Date.now())})`
    : "no due date";
  return `${row.flwId} | ${row.status}${row.stage ? "/" + row.stage : ""} | ${amount} | ${row.order?.publicId ?? "unmatched"} | ${due}`;
}

export async function buildChargebackAlert(chargebackId: string): Promise<string> {
  const row = await prisma.chargebackEvent.findUnique({
    where: { id: chargebackId },
    include: {
      order: true,
      user: true,
    },
  });
  if (!row) return `Chargeback ${chargebackId} disappeared before the alert was sent.`;

  const amount = row.amountKobo != null ? `₦${koboToNgnString(row.amountKobo)}` : "₦?";
  const due = row.dueAt
    ? `${formatWat(row.dueAt)} (${formatRemaining(row.dueAt.getTime() - Date.now())})`
    : "no due date on file";
  const lines = [
    `🚨 Chargeback ${row.flwId} (stage: ${row.stage ?? "?"}, ${row.type ?? "?"}) — ${amount}`,
    `Reason: ${row.reason ?? "not given"}`,
    `DUE: ${due}`,
  ];

  if (!row.order || !row.user) {
    lines.push("Unmatched chargeback. No ledger entry until you link it.");
    lines.push(`Link: /cb_link ${row.flwId} <order-id>`);
    return lines.join("\n");
  }

  const [orderCount, cardCount, withdrawals, sells] = await Promise.all([
    prisma.order.count({ where: { userId: row.userId! } }),
    prisma.order.count({ where: { userId: row.userId!, paymentType: "card", status: "COMPLETED" } }),
    prisma.auditLog.count({
      where: {
        actorUserId: row.userId!,
        action: "withdraw",
        createdAt: { gte: row.order.completedAt ?? row.order.createdAt },
      },
    }),
    prisma.order.count({
      where: {
        userId: row.userId!,
        orderType: "SELL",
        status: "COMPLETED",
        completedAt: { gte: row.order.completedAt ?? row.order.createdAt },
      },
    }),
  ]);
  const ageDays = Math.max(
    0,
    Math.floor((Date.now() - row.user.createdAt.getTime()) / 86_400_000),
  );
  const meta = row.order.paymentMeta as {
    card?: { first_6digits?: string; last_4digits?: string };
  } | null;
  const card =
    meta?.card?.first_6digits && meta.card.last_4digits
      ? `${meta.card.first_6digits}******${meta.card.last_4digits}`
      : (row.order.paymentType ?? "unknown method");

  lines.push(
    `Order ${row.order.publicId} | ${row.order.orderType} | ${row.order.status} | ${injBaseToHuman(row.order.injAmountBase)} INJ | ${card}`,
    `User: ${row.user.username ? "@" + row.user.username : row.user.telegramId} (tg ${row.user.telegramId}) | age ${ageDays}d | orders ${orderCount} (${cardCount} card) | risk ${row.user.riskScore}`,
  );
  if (row.order.txHash) {
    lines.push(`INJ delivered: tx ${row.order.txHash} → custodial ${row.order.injAddress}`);
  }
  lines.push(`Since order: ${withdrawals} withdrawals, ${sells} sells`);
  if (row.order.ngnAmountKobo !== row.amountKobo && row.amountKobo != null) {
    lines.push(
      `Amount differs from the order (order ₦${koboToNgnString(row.order.ngnAmountKobo)}, chargeback ₦${koboToNgnString(row.amountKobo)}). Ledger uses the chargeback amount.`,
    );
  }
  if (row.type && row.type !== "local") {
    lines.push("International dispute: Flutterwave lists a fee (about $38). It is not booked automatically.");
  }
  lines.push("Auto-actions: user frozen, card revoked, hold booked when the order matched.");
  lines.push(
    `/cb_accept ${row.flwId}`,
    `/cb_decline ${row.flwId} <proof-url>`,
    `/cb_unfreeze ${row.flwId}`,
  );
  return lines.join("\n");
}

export async function dispatchChargebackNotification(plan: NotifyPlan): Promise<void> {
  const { notifyChargebackAdmin, notifyUserText } = await import("./notifications.js");
  const row = await prisma.chargebackEvent.findUnique({
    where: { id: plan.chargebackId },
    include: { user: true, order: true },
  });
  const alert = await buildChargebackAlert(plan.chargebackId);
  const keyboard = row
    ? {
        inline_keyboard: [
          [
            { text: "Accept", callback_data: `cb:acc:${row.id}` },
            { text: "Unfreeze", callback_data: `cb:unf:${row.id}` },
          ],
          [{ text: "Evidence", callback_data: `cb:ev:${row.id}` }],
        ],
      }
    : undefined;
  await notifyChargebackAdmin(alert, { replyMarkup: keyboard });

  if (!row?.user) return;
  if (plan.kind === "opened") {
    const publicId = row.order?.publicId ?? "your order";
    const amount = row.amountKobo ?? 0n;
    await notifyUserText(row.user.telegramId, chargebackUserOpenedMessage(publicId, amount));
    return;
  }
  if (plan.kind === "won" || plan.kind === "lost") {
    const text = chargebackUserOutcomeMessage(row.status, row.order?.publicId ?? null);
    if (text) await notifyUserText(row.user.telegramId, text);
  }
}

