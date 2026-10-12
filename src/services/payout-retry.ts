import { prisma } from "../db/prisma.js";
import { getEnv } from "../config/env.js";
import { PAYOUT_RETRY_PLAN_TTL_MS, PAYOUT_STUCK_AFTER_MS } from "../config/constants.js";
import { koboToNgnString } from "../domain/money.js";
import { getNgnBalanceKobo, lookupTransfersStrict } from "./flutterwave.js";
import { notifyAdmin } from "./notifications.js";
import { refreshTreasuryNgnBestEffort } from "./treasury.js";
import { verifyTOTP } from "../utils/totp.js";
import { childLogger } from "../utils/logger.js";
import {
  canRequeueWithoutPayout,
  classifyPayoutLastError,
  formatStuckAge,
  formatWat,
  localRetryEligibility,
  referencesEverSent,
  type PayoutErrorClass,
  type RetryJobView,
  type RetryPayoutView,
} from "./payout-retry-rules.js";
import { interpretTransferLookups } from "./payout-lookup.js";
import { completePayoutFromWebhook } from "../workers/processors/payout-ngn.js";

const log = childLogger({ service: "payout-retry" });

export class PayoutActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayoutActionError";
  }
}

export interface RetryPlan {
  publicId: string;
  eligible: boolean;
  blockedReason: string | null;
  message: string;
  suggestSync: boolean;
  suggestRequeue: boolean;
  newReference: string | null;
  oldReference: string | null;
  payoutId: string | null;
  orderId: string | null;
  jobId: string | null;
  jobProcessed: boolean;
  jobAttempts: number;
  jobLastError: string | null;
  errorClass: PayoutErrorClass | null;
  lookups: Array<{ ref: string; result: "none" | "found" | "error" }>;
}

interface PendingRetry {
  publicId: string;
  createdAt: number;
  action: "retry" | "requeue";
}

const pendingRetries = new Map<number, PendingRetry>();

function pruneExpiredPendingRetries(now: number): void {
  for (const [adminTelegramId, pending] of pendingRetries) {
    if (now - pending.createdAt > PAYOUT_RETRY_PLAN_TTL_MS) {
      pendingRetries.delete(adminTelegramId);
    }
  }
}

export function stageRetryPlan(
  adminTelegramId: number,
  publicId: string,
  now = Date.now(),
  action: "retry" | "requeue" = "retry",
): void {
  pruneExpiredPendingRetries(now);
  pendingRetries.set(adminTelegramId, { publicId, createdAt: now, action });
}

export function peekRetryPlan(
  adminTelegramId: number,
  now = Date.now(),
): { publicId: string; action: "retry" | "requeue" } | null {
  const pending = pendingRetries.get(adminTelegramId);
  if (!pending) return null;
  if (now - pending.createdAt > PAYOUT_RETRY_PLAN_TTL_MS) {
    pendingRetries.delete(adminTelegramId);
    return null;
  }
  return { publicId: pending.publicId, action: pending.action };
}

export function consumeRetryPlan(
  adminTelegramId: number,
  publicId: string,
  now = Date.now(),
  action: "retry" | "requeue" = "retry",
): boolean {
  const pending = pendingRetries.get(adminTelegramId);
  if (!pending || pending.publicId !== publicId || pending.action !== action) return false;
  pendingRetries.delete(adminTelegramId);
  return now - pending.createdAt <= PAYOUT_RETRY_PLAN_TTL_MS;
}

export function clearPendingRetryPlan(adminTelegramId: number): void {
  pendingRetries.delete(adminTelegramId);
}

export function clearPendingRetryPlans(): void {
  pendingRetries.clear();
}

function customerLabel(user: {
  username: string | null;
  firstName: string | null;
  telegramId: string;
}): string {
  if (user.username) return `@${user.username}`;
  if (user.firstName) return user.firstName;
  return user.telegramId;
}

function ngn(kobo: bigint): string {
  return `NGN ${koboToNgnString(kobo)}`;
}

function shortError(lastError: string | null): string {
  if (!lastError) return "none";
  return lastError.replace(/^DEAD LETTER after \d+ attempts:\s*/i, "").slice(0, 300);
}

function toJobView(job: {
  id: string;
  attempts: number;
  processedAt: Date | null;
  lockedAt: Date | null;
  lastError: string | null;
  deadLetteredAt: Date | null;
  runAfter: Date;
} | null): RetryJobView | null {
  if (!job) return null;
  return {
    id: job.id,
    attempts: job.attempts,
    processedAt: job.processedAt,
    lockedAt: job.lockedAt,
    lastError: job.lastError,
    deadLetteredAt: job.deadLetteredAt,
    runAfter: job.runAfter,
  };
}

function toPayoutView(payout: {
  status: string;
  flutterwaveId: string | null;
  flutterwaveReference: string;
  previousReferences: string[];
  retryCount: number;
} | null): RetryPayoutView | null {
  if (!payout) return null;
  return {
    status: payout.status,
    flutterwaveId: payout.flutterwaveId,
    flutterwaveReference: payout.flutterwaveReference,
    previousReferences: payout.previousReferences ?? [],
    retryCount: payout.retryCount,
  };
}

async function loadOrder(publicId: string) {
  const order = await prisma.order.findUnique({
    where: { publicId },
    include: { user: true },
  });
  if (!order) throw new PayoutActionError("Order not found");
  const payout = await prisma.payout.findUnique({ where: { orderId: order.id } });
  const job = await prisma.outboxJob.findFirst({
    where: {
      kind: "payout-ngn",
      payload: { path: ["orderId"], equals: order.id },
    },
    orderBy: { createdAt: "desc" },
  });
  return { order, payout, job };
}

function emptyPlan(publicId: string, message: string, extra: Partial<RetryPlan> = {}): RetryPlan {
  return {
    publicId,
    eligible: false,
    blockedReason: message,
    message,
    suggestSync: false,
    suggestRequeue: false,
    newReference: null,
    oldReference: null,
    payoutId: null,
    orderId: null,
    jobId: null,
    jobProcessed: false,
    jobAttempts: 0,
    jobLastError: null,
    errorClass: null,
    lookups: [],
    ...extra,
  };
}

function totpSatisfied(code: string | undefined): boolean {
  const env = getEnv();
  if (!env.REQUIRE_ADMIN_2FA) return false;
  const secret = env.ADMIN_TOTP_SECRET;
  if (!code || !secret || !verifyTOTP(code, secret)) {
    throw new PayoutActionError(
      "Two-factor code required. Send /retrypayout followed by the 6-digit code.",
    );
  }
  return true;
}

export async function planPayoutRetry(
  publicId: string,
  opts?: { now?: Date; stageFor?: number },
): Promise<RetryPlan> {
  const now = opts?.now ?? new Date();
  const { order, payout, job } = await loadOrder(publicId);
  const jobView = toJobView(job);
  const payoutView = toPayoutView(payout);
  const local = localRetryEligibility({
    orderType: order.orderType,
    orderStatus: order.status,
    payout: payoutView,
    job: jobView,
    now,
  });

  const base = {
    orderId: order.id,
    payoutId: payout?.id ?? null,
    oldReference: payout?.flutterwaveReference ?? null,
    jobId: job?.id ?? null,
    jobProcessed: job?.processedAt != null,
    jobAttempts: job?.attempts ?? 0,
    jobLastError: job?.lastError ?? null,
    errorClass: job ? classifyPayoutLastError(job.lastError) : null,
  };

  if (!local.ok) {
    const suggestRequeue = canRequeueWithoutPayout({
      orderType: order.orderType,
      orderStatus: order.status,
      payout: payoutView,
      job: jobView,
    });
    const suggestSync = local.reason === "at_flw";
    const plan = emptyPlan(order.publicId, local.display, {
      ...base,
      suggestSync,
      suggestRequeue,
    });
    plan.message = [
      `Retry payout: ${order.publicId}`,
      local.display,
      suggestSync ? "Use Sync status. Retry will not send again." : "",
      suggestRequeue ? "The payout never reached Flutterwave. Requeue the job instead." : "",
    ].filter(Boolean).join("\n");
    return plan;
  }

  const refs = referencesEverSent(payout!);
  const lookups: RetryPlan["lookups"] = [];
  const raw: Array<{ reference: string; lookup: Awaited<ReturnType<typeof lookupTransfersStrict>> }> = [];
  for (const ref of refs) {
    const lookup = await lookupTransfersStrict(ref);
    lookups.push({
      ref,
      result: lookup.result === "found" ? "found" : lookup.result,
    });
    raw.push({ reference: ref, lookup });
  }
  const decision = interpretTransferLookups(raw, refs);

  if (decision.action === "unknown") {
    return emptyPlan(order.publicId, "Couldn't confirm with Flutterwave, try later.", {
      ...base,
      errorClass: local.errorClass,
      lookups,
    });
  }
  if (decision.action === "double") {
    const summary = decision.found.map((item) => item.reference).join(", ");
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE PAYOUT ${order.publicId}: transfers under ${summary}. Retry refused.`,
    );
    return emptyPlan(
      order.publicId,
      `⚠️ POSSIBLE DOUBLE PAYOUT. Transfers exist under ${summary}. Retry refused.`,
      { ...base, suggestSync: true, errorClass: local.errorClass, lookups },
    );
  }
  if (decision.action === "existing") {
    return emptyPlan(
      order.publicId,
      `Flutterwave already has a transfer under ${decision.found.reference} (${decision.found.transfer.status}). Not resending.`,
      { ...base, suggestSync: true, errorClass: local.errorClass, lookups },
    );
  }

  let balanceKobo: bigint;
  try {
    balanceKobo = await getNgnBalanceKobo();
  } catch (err) {
    log.warn({ err, publicId }, "Flutterwave balance lookup failed during retry plan");
    return emptyPlan(order.publicId, "Couldn't read the Flutterwave NGN balance. Try later.", {
      ...base,
      errorClass: local.errorClass,
      lookups,
    });
  }
  if (balanceKobo < payout!.amountKobo) {
    return emptyPlan(
      order.publicId,
      `Flutterwave NGN balance ${ngn(balanceKobo)} is below the payout ${ngn(payout!.amountKobo)}. Top up before retrying.`,
      { ...base, errorClass: local.errorClass, lookups },
    );
  }

  const ambiguous = local.errorClass === "ambiguous";
  const lines = [
    `Retry payout: ${order.publicId}`,
    `Customer: ${customerLabel(order.user)} · Bank ${payout!.accountBank} · ${payout!.resolvedName}`,
    `Amount: ${ngn(payout!.amountKobo)} (unchanged)`,
    `Flutterwave check: no transfer under ${refs.join(", ")} ✅`,
    ambiguous
      ? "Last error type: ambiguous ⚠️ A transfer might have been created. 30 minutes have passed since the job gave up, and a second check found nothing."
      : "Last error type: definitive refusal ✅",
    `FLW NGN balance: ${ngn(balanceKobo)} ✅`,
    `New reference: ${local.newReference}`,
  ];
  if (getEnv().REQUIRE_ADMIN_2FA) {
    lines.push("", "Send /retrypayout and the 6-digit code to confirm. This plan expires in 5 minutes.");
  } else {
    lines.push("", "Confirm to queue the retry. This plan expires in 5 minutes.");
  }

  if (opts?.stageFor != null) {
    stageRetryPlan(opts.stageFor, order.publicId, now.getTime());
  }

  return {
    ...emptyPlan(order.publicId, "", base),
    eligible: true,
    blockedReason: null,
    message: lines.join("\n"),
    newReference: local.newReference,
    errorClass: local.errorClass,
    lookups,
  };
}

export async function executePayoutRetry(args: {
  publicId: string;
  adminTelegramId: number;
  totpCode?: string;
  now?: Date;
}): Promise<{ publicId: string; newReference: string; auditId: string }> {
  const now = args.now ?? new Date();
  const totpUsed = totpSatisfied(args.totpCode);
  if (!consumeRetryPlan(args.adminTelegramId, args.publicId, now.getTime())) {
    throw new PayoutActionError("Retry plan expired. Open Stuck Payouts and try again.");
  }

  const plan = await planPayoutRetry(args.publicId, { now });
  if (!plan.eligible || !plan.newReference || !plan.payoutId || !plan.oldReference || !plan.orderId) {
    throw new PayoutActionError(plan.blockedReason ?? "Retry is not allowed");
  }

  const admin = await prisma.user.findUnique({
    where: { telegramId: String(args.adminTelegramId) },
  });

  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.payout.updateMany({
      where: {
        id: plan.payoutId!,
        status: "PENDING",
        flutterwaveId: null,
        flutterwaveReference: plan.oldReference!,
      },
      data: {
        flutterwaveReference: plan.newReference!,
        previousReferences: { push: plan.oldReference! },
        retryCount: { increment: 1 },
        statusCheckAttempts: 0,
        statusCheckGaveUpAt: null,
        statusAbsentAlertedAt: null,
        statusCheckedAt: now,
      },
    });
    if (claimed.count !== 1) {
      throw new PayoutActionError("State changed, re-open the list");
    }

    const audit = await tx.auditLog.create({
      data: {
        actorUserId: admin?.id ?? null,
        actorType: "admin",
        action: "payout.retry",
        entityType: "payout",
        entityId: plan.payoutId!,
        before: {
          reference: plan.oldReference,
          status: "PENDING",
          flutterwaveId: null,
          jobId: plan.jobId,
          jobAttempts: plan.jobAttempts,
          jobLastError: plan.jobLastError,
        },
        after: {
          reference: plan.newReference,
          lookups: plan.lookups,
          errorClass: plan.errorClass,
          adminTelegramId: String(args.adminTelegramId),
          totp: totpUsed,
        },
      },
    });

    if (plan.jobId && !plan.jobProcessed) {
      const reset = await tx.outboxJob.updateMany({
        where: { id: plan.jobId, processedAt: null, lockedAt: null },
        data: {
          attempts: 0,
          runAfter: now,
          lockedAt: null,
          lockedBy: null,
          deadLetteredAt: null,
          lastError: `admin retry ${audit.id}; was: ${(plan.jobLastError ?? "").slice(0, 400)}`,
        },
      });
      if (reset.count !== 1) {
        throw new PayoutActionError("State changed, re-open the list");
      }
    } else {
      const suffix = plan.newReference!.match(/_r(\d+)$/)?.[1] ?? "2";
      await tx.outboxJob.create({
        data: {
          kind: "payout-ngn",
          payload: {
            orderId: plan.orderId,
            idempotencyKey: `payout:${plan.orderId}:r${suffix}`,
          },
          runAfter: now,
        },
      });
    }

    const orderClaimed = await tx.order.updateMany({
      where: {
        id: plan.orderId!,
        status: { in: ["PAYOUT_PENDING", "PAYOUT_PROCESSING"] },
      },
      data: { failureReason: null, status: "PAYOUT_PROCESSING" },
    });
    if (orderClaimed.count !== 1) {
      throw new PayoutActionError("State changed, re-open the list");
    }

    return { auditId: audit.id };
  });

  const who = admin?.username ? `@${admin.username}` : String(args.adminTelegramId);
  await notifyAdmin(`🔁 Retry queued by ${who}: ${plan.publicId}, ref ${plan.newReference}`).catch((err) => {
    log.error({ err, publicId: plan.publicId }, "Failed to announce payout retry");
  });

  return { publicId: plan.publicId, newReference: plan.newReference, auditId: result.auditId };
}

export async function requeuePayoutJob(args: {
  publicId: string;
  adminTelegramId: number;
  totpCode?: string;
  now?: Date;
}): Promise<void> {
  totpSatisfied(args.totpCode);
  const now = args.now ?? new Date();
  const { order, payout, job } = await loadOrder(args.publicId);
  const allowed = canRequeueWithoutPayout({
    orderType: order.orderType,
    orderStatus: order.status,
    payout: toPayoutView(payout),
    job: toJobView(job),
  });
  if (!allowed || !job) {
    throw new PayoutActionError("This job cannot be requeued.");
  }

  const admin = await prisma.user.findUnique({
    where: { telegramId: String(args.adminTelegramId) },
  });

  await prisma.$transaction(async (tx) => {
    const reset = await tx.outboxJob.updateMany({
      where: { id: job.id, processedAt: null, lockedAt: null },
      data: {
        attempts: 0,
        runAfter: now,
        lockedAt: null,
        lockedBy: null,
        deadLetteredAt: null,
        lastError: `admin requeue; was: ${(job.lastError ?? "").slice(0, 400)}`,
      },
    });
    if (reset.count !== 1) {
      throw new PayoutActionError("State changed, re-open the list");
    }
    await tx.auditLog.create({
      data: {
        actorUserId: admin?.id ?? null,
        actorType: "admin",
        action: "payout.requeue",
        entityType: "order",
        entityId: order.id,
        before: { jobId: job.id, jobAttempts: job.attempts, jobLastError: job.lastError },
        after: { adminTelegramId: String(args.adminTelegramId) },
      },
    });
    await tx.order.updateMany({
      where: { id: order.id },
      data: { failureReason: null },
    });
  });

  const who = admin?.username ? `@${admin.username}` : String(args.adminTelegramId);
  await notifyAdmin(`🔁 Payout job requeued by ${who}: ${order.publicId}`).catch(() => {});
}

export type PayoutSyncResult =
  | { kind: "missing" }
  | { kind: "unknown" }
  | { kind: "incomplete" }
  | { kind: "double" }
  | { kind: "absent" }
  | { kind: "paid"; publicId: string; transferId: string | null }
  | {
      kind: "rejected";
      status: string | undefined;
      onCurrentReference: boolean;
      reference: string;
      currentReference: string;
      /** True only when this call moved the payout to FAILED. */
      applied: boolean;
    }
  | {
      kind: "pending";
      status: string | undefined;
      onCurrentReference: boolean;
      reference: string;
      currentReference: string;
      transferId: string | null;
    };

/**
 * Read Flutterwave and apply the same terminal outcome as Admin → Sync.
 * Never creates a transfer. The admin button formats the result; the worker
 * sweep acts on it.
 *
 * Admin Sync looks up every reference. The sweep may pass `onlyReferences`
 * for a payout that has never been retried. If the fresh payout has a
 * reference that was not looked up, this returns `incomplete` and does not
 * complete or fail the order.
 */
export async function syncPayoutWithFlutterwave(
  publicId: string,
  options?: { onlyReferences?: string[] },
): Promise<PayoutSyncResult> {
  const { order, payout } = await loadOrder(publicId);
  if (!payout) return { kind: "missing" };

  const required = referencesEverSent(payout);
  const planned = options?.onlyReferences?.length ? options.onlyReferences : required;
  const missing = required.filter((reference) => !planned.includes(reference));
  const raw: Array<{ reference: string; lookup: Awaited<ReturnType<typeof lookupTransfersStrict>> }> = [];
  for (const ref of planned) {
    raw.push({ reference: ref, lookup: await lookupTransfersStrict(ref) });
  }
  if (missing.length > 0) return { kind: "incomplete" };
  const decision = interpretTransferLookups(raw, required);
  if (decision.action === "unknown") return { kind: "unknown" };
  if (decision.action === "double") {
    await notifyAdmin(
      `⚠️ POSSIBLE DOUBLE PAYOUT ${order.publicId}: ${decision.found.map((item) => item.reference).join(", ")}. Sync stopped.`,
    );
    return { kind: "double" };
  }
  if (decision.action === "send") return { kind: "absent" };

  const { transfer, reference } = decision.found;
  const transferId = transfer.id != null ? String(transfer.id) : null;
  const terminal = (transfer.status ?? "").toLowerCase();
  const onCurrentReference = reference === payout.flutterwaveReference;

  if (terminal === "successful") {
    await completePayoutFromWebhook(reference, terminal, transferId);
    // Balance reads go direct when FLW_PROXY_SCOPE is transfers (the default):
    // /balances is not an allow-listed path. This replaces the local subtraction
    // with Flutterwave's figure. A failure here does not undo the completion.
    await refreshTreasuryNgnBestEffort().catch((err) => {
      log.warn({ err, publicId: order.publicId }, "Post-payout NGN balance refresh failed");
    });
    return { kind: "paid", publicId: order.publicId, transferId };
  }

  if (terminal === "failed" || terminal === "reversed") {
    const applied = await completePayoutFromWebhook(reference, terminal, transferId);
    return {
      kind: "rejected",
      status: transfer.status,
      onCurrentReference,
      reference,
      currentReference: payout.flutterwaveReference,
      applied: applied === "failed",
    };
  }

  // Only the transfer on the reference this attempt is using may be recorded.
  if (onCurrentReference && transferId && payout.flutterwaveId !== transferId) {
    await prisma.payout.update({
      where: { id: payout.id },
      data: { flutterwaveId: transferId },
    });
  }
  return {
    kind: "pending",
    status: transfer.status,
    onCurrentReference,
    reference,
    currentReference: payout.flutterwaveReference,
    transferId,
  };
}

async function resetAutomaticStatusChecks(publicId: string): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { publicId },
    select: { id: true },
  });
  if (!order) return;
  await prisma.payout.updateMany({
    where: { orderId: order.id },
    data: {
      statusCheckAttempts: 0,
      statusCheckGaveUpAt: null,
      statusAbsentAlertedAt: null,
      statusCheckedAt: new Date(),
    },
  });
}

export async function syncPayoutStatus(publicId: string): Promise<string> {
  try {
    const result = await syncPayoutWithFlutterwave(publicId);
    return formatPayoutSync(result);
  } finally {
    await resetAutomaticStatusChecks(publicId).catch((err) => {
      log.warn({ err, publicId }, "Could not reset automatic payout checks");
    });
  }
}

function formatPayoutSync(result: PayoutSyncResult): string {
  if (result.kind === "missing") throw new PayoutActionError("No payout to sync.");
  if (result.kind === "unknown" || result.kind === "incomplete") {
    throw new PayoutActionError("Couldn't confirm with Flutterwave, try later.");
  }
  if (result.kind === "double") {
    return "⚠️ POSSIBLE DOUBLE PAYOUT. Sync stopped. Check Flutterwave before doing anything else.";
  }
  if (result.kind === "absent") return "Flutterwave has no transfer for this payout.";
  if (result.kind === "paid") {
    return `Synced: ${result.publicId} paid (FLW ${result.transferId ?? "unknown"}).`;
  }
  if (result.kind === "rejected") {
    if (!result.onCurrentReference) {
      return `Earlier reference ${result.reference} was ${result.status}. Current attempt ${result.currentReference} was left unchanged.`;
    }
    return `Synced: Flutterwave rejected the transfer (${result.status}).`;
  }
  if (!result.onCurrentReference) {
    return `Earlier reference ${result.reference} is ${result.status || "pending"}. Current attempt ${result.currentReference} was left unchanged.`;
  }
  return `Still processing at Flutterwave${result.transferId ? ` (transfer ${result.transferId})` : ""}.`;
}

const STUCK_STATUSES = ["DEPOSIT_CONFIRMED", "PAYOUT_PENDING", "PAYOUT_PROCESSING", "PAYOUT_FAILED"] as const;

export async function renderStuckPayouts(now = new Date()): Promise<{
  text: string;
  buttons: Array<{ text: string; callback_data: string }>;
}> {
  const orders = await prisma.order.findMany({
    where: { orderType: "SELL", status: { in: [...STUCK_STATUSES] } },
    include: { user: true },
    orderBy: { createdAt: "asc" },
    take: 40,
  });
  const aged = orders
    .map((order) => {
      const since = order.payoutPendingAt ?? order.depositDetectedAt ?? order.updatedAt;
      return { order, since };
    })
    .filter((row) => now.getTime() - row.since.getTime() >= PAYOUT_STUCK_AFTER_MS)
    .sort((a, b) => a.since.getTime() - b.since.getTime())
    .slice(0, 15);

  if (aged.length === 0) {
    return { text: "Stuck Payouts (0)\n\nNone.", buttons: [] };
  }

  const orderIds = aged.map((row) => row.order.id);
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
    const orderId = (job.payload as { orderId?: string } | null)?.orderId;
    if (orderId && !jobByOrder.has(orderId)) jobByOrder.set(orderId, job);
  }

  const blocks: string[] = [`Stuck Payouts (${aged.length})`, ""];
  const buttons: Array<{ text: string; callback_data: string }> = [];

  for (const { order, since } of aged) {
    const payout = payoutByOrder.get(order.id) ?? null;
    const job = jobByOrder.get(order.id) ?? null;
    const amount = payout ? payout.amountKobo : BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo);
    const local = localRetryEligibility({
      orderType: order.orderType,
      orderStatus: order.status,
      payout: toPayoutView(payout),
      job: toJobView(job),
      now,
    });
    const requeue = canRequeueWithoutPayout({
      orderType: order.orderType,
      orderStatus: order.status,
      payout: toPayoutView(payout),
      job: toJobView(job),
    });

    let stateLine: string;
    if (!payout) {
      stateLine = requeue ? "Never reached Flutterwave · job gave up" : "Never reached Flutterwave";
    } else if (payout.status === "FAILED" || order.status === "PAYOUT_FAILED") {
      stateLine = `Flutterwave rejected: ${payout.completeMessage ?? shortError(job?.lastError ?? null)}`;
    } else if (!local.ok) {
      stateLine = `Payout ${payout.status} · ${local.display}`;
    } else {
      const gaveUp = job?.deadLetteredAt ? ` at ${formatWat(job.deadLetteredAt)}` : "";
      stateLine = `Payout PENDING · no FLW transfer · job gave up (${job?.attempts ?? 0}/5)${gaveUp}`;
    }

    blocks.push(
      `${order.publicId} | ${ngn(amount)} | stuck ${formatStuckAge(since, now)}`,
      stateLine,
      `Last error: ${shortError(job?.lastError ?? null)}`,
      "",
    );

    if (local.ok) {
      buttons.push({ text: `🔁 Retry ${order.publicId}`, callback_data: `a:retry:${order.publicId}` });
    } else if (local.reason === "at_flw" || payout?.flutterwaveId) {
      buttons.push({ text: `🔄 Sync ${order.publicId}`, callback_data: `a:sync:${order.publicId}` });
    } else if (requeue) {
      buttons.push({ text: `🔁 Requeue ${order.publicId}`, callback_data: `a:requeue:${order.publicId}` });
    }
    buttons.push({ text: `ℹ️ ${order.publicId}`, callback_data: `a:pd:${order.publicId}` });
  }

  return { text: blocks.join("\n").trimEnd(), buttons };
}

export async function renderPayoutDetails(publicId: string, now = new Date()): Promise<string> {
  const { order, payout, job } = await loadOrder(publicId);
  const local = localRetryEligibility({
    orderType: order.orderType,
    orderStatus: order.status,
    payout: toPayoutView(payout),
    job: toJobView(job),
    now,
  });
  const lines = [
    order.publicId,
    `Order: ${order.status}`,
    `Customer: ${customerLabel(order.user)}`,
    payout
      ? `Payout: ${payout.status} · ${ngn(payout.amountKobo)} · FLW id ${payout.flutterwaveId ?? "none"}`
      : "Payout: none",
    payout ? `Reference: ${payout.flutterwaveReference}` : "",
    payout && payout.previousReferences.length > 0
      ? `Earlier references: ${payout.previousReferences.join(", ")}`
      : "",
    payout ? `Retries: ${payout.retryCount}` : "",
    job
      ? `Job: attempts ${job.attempts}, locked ${job.lockedAt ? "yes" : "no"}, processed ${job.processedAt ? "yes" : "no"}`
      : "Job: none",
    `Last error: ${shortError(job?.lastError ?? null)}`,
    local.ok ? "Retry is available." : local.display,
  ];
  return lines.filter(Boolean).join("\n");
}
