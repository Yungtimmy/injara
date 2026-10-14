import { prisma } from "../db/prisma.js";
import { koboToNgnString, injBaseToHuman } from "../domain/money.js";
import { notifyAdmin, type AdminAlertOptions } from "./notifications.js";
import {
  canRequeueWithoutPayout,
  classifyPayoutLastError,
  localRetryEligibility,
  orderIdFromJobPayload,
  type RetryJobView,
} from "./payout-retry-rules.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "dead-letter-alert" });

function customerLabel(user: {
  username: string | null;
  firstName: string | null;
  telegramId: string;
} | null): string {
  if (!user) return "unknown";
  if (user.username) return `@${user.username}`;
  if (user.firstName) return user.firstName;
  return user.telegramId;
}

function payoutKeyboard(publicId: string, retry: boolean, requeue: boolean): AdminAlertOptions {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (retry) {
    rows.push([{ text: "🔁 Retry payout", callback_data: `a:retry:${publicId}` }]);
  } else if (requeue) {
    rows.push([{ text: "🔁 Requeue job", callback_data: `a:requeue:${publicId}` }]);
  }
  rows.push([{ text: "Stuck Payouts", callback_data: "a:payouts" }]);
  return { reply_markup: { inline_keyboard: rows } };
}

async function rememberPayoutAlert(now: Date): Promise<void> {
  await prisma.nGNPoolAlertState.upsert({
    where: { id: 1 },
    create: { id: 1, payoutAlertedAt: now },
    update: { payoutAlertedAt: now },
  });
}

/**
 * Dead-letter notification. Payout jobs name the order, the amount, and the
 * error, and include a Retry button when the payout is eligible. The generic
 * "job id + kind" message remains for everything else.
 */
export async function alertDeadLetteredJob(
  job: { id: string; kind: string; payload: unknown },
  errorMessage: string,
): Promise<void> {
  if (job.kind === "payout-ngn") {
    await alertPayout(job, errorMessage);
    return;
  }
  if (job.kind === "send-inj") {
    await alertSend(job, errorMessage);
    return;
  }
  await notifyAdmin(
    `Outbox job dead-lettered\nKind: ${job.kind}\nJob: ${job.id}\nError: ${errorMessage}`,
  );
}

function referralWithdrawalIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const value = (payload as { referralWithdrawalId?: unknown }).referralWithdrawalId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function alertPayout(
  job: { id: string; kind: string; payload: unknown },
  errorMessage: string,
): Promise<void> {
  const referralWithdrawalId = referralWithdrawalIdFromPayload(job.payload);
  const orderId = orderIdFromJobPayload(job.payload);
  if (referralWithdrawalId && !orderId) {
    const withdrawal = await prisma.referralWithdrawal.findUnique({
      where: { id: referralWithdrawalId },
      include: { referrer: { select: { username: true, firstName: true, telegramId: true } } },
    });
    const amount = withdrawal ? koboToNgnString(withdrawal.amountKobo) : "unknown";
    const who = customerLabel(withdrawal?.referrer ?? null);
    const name = withdrawal?.publicId ?? referralWithdrawalId;
    await notifyAdmin(
      `🚨 Referral withdrawal gave up: ${name} · NGN ${amount} · ${who} · error: ${errorMessage}. No new transfer was sent.`,
    );
    await rememberPayoutAlert(new Date()).catch((err) => {
      log.error({ err, jobId: job.id }, "Failed to stamp payout alert cooldown");
    });
    return;
  }

  const order = orderId
    ? await prisma.order.findUnique({ where: { id: orderId }, include: { user: true } })
    : null;
  const payout = orderId ? await prisma.payout.findUnique({ where: { orderId } }) : null;
  const stored = await prisma.outboxJob.findUnique({ where: { id: job.id } });
  const jobView: RetryJobView = {
    id: job.id,
    attempts: stored?.attempts ?? 5,
    processedAt: stored?.processedAt ?? null,
    lockedAt: stored?.lockedAt ?? null,
    lastError: stored?.lastError ?? errorMessage,
    deadLetteredAt: stored?.deadLetteredAt ?? new Date(),
    runAfter: stored?.runAfter ?? new Date(),
  };
  const errorClass = classifyPayoutLastError(jobView.lastError);
  const local = order
    ? localRetryEligibility({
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
        job: jobView,
      })
    : null;
  const requeue = order
    ? canRequeueWithoutPayout({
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
        job: jobView,
      })
    : false;

  const amount = payout
    ? koboToNgnString(payout.amountKobo)
    : order
      ? koboToNgnString(BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo))
      : "unknown";
  const classLabel = errorClass === "definitive" ? "definitive refusal" : "ambiguous";
  const who = customerLabel(order?.user ?? null);
  const name = order?.publicId ?? orderId ?? job.id;

  await notifyAdmin(
    `🚨 Payout gave up: ${name} · NGN ${amount} · ${who} · error: ${errorMessage} · class: ${classLabel}`,
    order ? payoutKeyboard(order.publicId, local?.ok === true, requeue) : undefined,
  );

  await rememberPayoutAlert(new Date()).catch((err) => {
    log.error({ err, jobId: job.id }, "Failed to stamp payout alert cooldown");
  });
}

async function alertSend(
  job: { id: string; payload: unknown },
  errorMessage: string,
): Promise<void> {
  const orderId = orderIdFromJobPayload(job.payload);
  const order = orderId
    ? await prisma.order.findUnique({ where: { id: orderId }, include: { user: true } })
    : null;
  if (!order) {
    await notifyAdmin(
      `Outbox job dead-lettered\nKind: send-inj\nJob: ${job.id}\nError: ${errorMessage}`,
    );
    return;
  }
  await notifyAdmin(
    `🚨 INJ send gave up: ${order.publicId} · ${injBaseToHuman(order.injAmountBase)} INJ · ${customerLabel(order.user)} · error: ${errorMessage}`,
  );
}
