import { prisma } from "../db/prisma.js";
import { PAYOUT_STUCK_AFTER_MS, PAYOUT_STUCK_COOLDOWN_MS } from "../config/constants.js";
import { koboToNgnString } from "../domain/money.js";
import type { AdminAlertOptions } from "./notifications.js";
import {
  formatStuckAge,
  localRetryEligibility,
  orderIdFromJobPayload,
} from "./payout-retry-rules.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "payout-stuck-alert" });

const STUCK_STATUSES = ["PAYOUT_PENDING", "PAYOUT_PROCESSING", "PAYOUT_FAILED"] as const;

/**
 * Re-alert while a sell payout is still unresolved. Fires for payouts that
 * have been in a payout status for more than 15 minutes, then at most once
 * every 30 minutes, until the order leaves those statuses.
 */
export async function checkStuckPayoutAlert(
  notify: (message: string, options?: AdminAlertOptions) => Promise<void>,
  now: Date = new Date(),
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - PAYOUT_STUCK_AFTER_MS);
  const orders = await prisma.order.findMany({
    where: {
      orderType: "SELL",
      status: { in: [...STUCK_STATUSES] },
      OR: [
        { payoutPendingAt: { lt: cutoff } },
        { payoutPendingAt: null, updatedAt: { lt: cutoff } },
      ],
    },
    include: { user: true },
    orderBy: { createdAt: "asc" },
    take: 15,
  });
  if (orders.length === 0) return false;

  const state = await prisma.nGNPoolAlertState.findUnique({ where: { id: 1 } });
  if (
    state?.payoutAlertedAt &&
    now.getTime() - state.payoutAlertedAt.getTime() < PAYOUT_STUCK_COOLDOWN_MS
  ) {
    log.debug({ count: orders.length }, "Stuck payouts exist but alert is cooling down");
    return false;
  }

  if (!state) {
    try {
      await prisma.nGNPoolAlertState.create({ data: { id: 1, payoutAlertedAt: now } });
    } catch {
      return false;
    }
  } else {
    const updated = await prisma.nGNPoolAlertState.updateMany({
      where: {
        id: 1,
        OR: [
          { payoutAlertedAt: null },
          { payoutAlertedAt: { lt: new Date(now.getTime() - PAYOUT_STUCK_COOLDOWN_MS) } },
        ],
      },
      data: { payoutAlertedAt: now },
    });
    if (updated.count === 0) return false;
  }

  const orderIds = orders.map((order) => order.id);
  const [payouts, jobs] = await Promise.all([
    prisma.payout.findMany({ where: { orderId: { in: orderIds } } }),
    prisma.outboxJob.findMany({
      where: {
        kind: "payout-ngn",
        OR: orderIds.map((id) => ({ payload: { path: ["orderId"], equals: id } })),
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const payoutByOrder = new Map(payouts.map((payout) => [payout.orderId, payout]));
  const jobByOrder = new Map<string, (typeof jobs)[number]>();
  for (const job of jobs) {
    const orderId = orderIdFromJobPayload(job.payload);
    if (orderId && !jobByOrder.has(orderId)) jobByOrder.set(orderId, job);
  }

  const lines: string[] = ["🚨 Payout still stuck", ""];
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  for (const order of orders) {
    const payout = payoutByOrder.get(order.id) ?? null;
    const since = order.payoutPendingAt ?? order.updatedAt;
    const amount = payout
      ? koboToNgnString(payout.amountKobo)
      : koboToNgnString(BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo));
    const who = order.user.username ? `@${order.user.username}` : order.user.telegramId;
    lines.push(
      `${order.publicId} | ${order.status} | NGN ${amount} | ${who} | stuck ${formatStuckAge(since, now)}`,
    );
    const job = jobByOrder.get(order.id) ?? null;
    const local = localRetryEligibility({
      orderType: order.orderType,
      orderStatus: order.status,
      payout: payout
        ? {
            status: payout.status,
            flutterwaveId: payout.flutterwaveId,
            flutterwaveReference: payout.flutterwaveReference,
            previousReferences: payout.previousReferences ?? [],
            retryCount: payout.retryCount,
          }
        : null,
      job: job
        ? {
            id: job.id,
            attempts: job.attempts,
            processedAt: job.processedAt,
            lockedAt: job.lockedAt,
            lastError: job.lastError,
            deadLetteredAt: job.deadLetteredAt,
            runAfter: job.runAfter,
          }
        : null,
      now,
    });
    if (local.ok && keyboard.length < 8) {
      keyboard.push([{ text: `🔁 Retry ${order.publicId}`, callback_data: `a:retry:${order.publicId}` }]);
    }
  }
  lines.push("", "Open Admin → Stuck Payouts to retry or sync.");
  keyboard.push([{ text: "Stuck Payouts", callback_data: "a:payouts" }]);

  await notify(lines.join("\n"), { reply_markup: { inline_keyboard: keyboard } });
  log.warn({ count: orders.length }, "Stuck payout alert fired");
  return true;
}
