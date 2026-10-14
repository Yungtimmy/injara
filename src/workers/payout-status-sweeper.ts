import { prisma } from "../db/prisma.js";
import {
  effectiveSweepLimit,
  PAYOUT_STATUS_SWEEP_LOCK_TTL_MS,
  PAYOUT_STATUS_SYNC_AFTER_MS,
  PAYOUT_STATUS_SYNC_BATCH,
  PAYOUT_STATUS_SYNC_INTERVAL_MS,
  PAYOUT_STATUS_SYNC_MAX_ATTEMPTS,
  PAYOUT_STATUS_SYNC_TICK_MS,
  PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
} from "../config/constants.js";
import { getEnv } from "../config/env.js";
import { payoutStatusCheckDue } from "../services/flw-poll.js";
import {
  type PayoutSyncResult,
  syncPayoutWithFlutterwave,
} from "../services/payout-retry.js";
import { referencesEverSent } from "../services/payout-retry-rules.js";
import {
  type ReserveResult,
  type SweepBudget,
  type SweepLimits,
  redisSweepBudget,
  sweepBudgetAlertDue,
} from "../services/payout-sweep-budget.js";
import { notifyAdmin } from "../services/notifications.js";
import { RedisLock } from "../redis/locks.js";
import { RedisKeys } from "../redis/keys.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ worker: "payout-status-sweeper" });

const IN_PROGRESS_ORDER = ["PAYOUT_PENDING", "PAYOUT_PROCESSING"] as const;
const IN_PROGRESS_PAYOUT = ["PENDING", "PROCESSING"] as const;

export interface SweepDeps {
  budget?: SweepBudget;
  /** Partial values are filled from the defaults. Invalid numbers cannot mean unlimited. */
  limits?: Partial<SweepLimits>;
}

type SweepRow = {
  id: string;
  status: string;
  flutterwaveId: string | null;
  flutterwaveReference: string;
  previousReferences?: string[] | null;
  retryCount?: number | null;
  createdAt: Date;
  statusCheckedAt: Date | null;
  statusCheckAttempts?: number | null;
  statusCheckGaveUpAt?: Date | null;
  statusAbsentAlertedAt?: Date | null;
  order: {
    publicId: string;
    payoutPendingAt: Date | null;
    status: string;
  };
};

export function resolveSweepLimits(input?: Partial<SweepLimits>): SweepLimits {
  const fromEnv = input ? null : limitsFromEnv();
  return {
    hourly: effectiveSweepLimit(
      input && "hourly" in input ? input.hourly : fromEnv?.hourly,
      PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
    ),
    daily: effectiveSweepLimit(
      input && "daily" in input ? input.daily : fromEnv?.daily,
      PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
    ),
    monthly: effectiveSweepLimit(
      input && "monthly" in input ? input.monthly : fromEnv?.monthly,
      PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
    ),
  };
}

function limitsFromEnv(): SweepLimits {
  const env = getEnv();
  return {
    hourly: env.PAYOUT_SWEEP_HOURLY_LIMIT,
    daily: env.PAYOUT_SWEEP_DAILY_LIMIT,
    monthly: env.PAYOUT_SWEEP_MONTHLY_LIMIT,
  };
}

function inProgressSince(row: SweepRow): Date {
  return row.order.payoutPendingAt ?? row.createdAt;
}

function stillSending(row: SweepRow): boolean {
  return (
    (IN_PROGRESS_PAYOUT as readonly string[]).includes(row.status) &&
    (IN_PROGRESS_ORDER as readonly string[]).includes(row.order.status) &&
    row.flutterwaveId != null &&
    row.statusCheckGaveUpAt == null
  );
}

function plannedReferences(row: SweepRow): string[] {
  const refs = referencesEverSent({
    flutterwaveReference: row.flutterwaveReference,
    previousReferences: row.previousReferences,
  });
  const retried = refs.length > 1 || (row.retryCount ?? 0) > 0;
  return retried ? refs : [row.flutterwaveReference].filter((ref) => ref.length > 0);
}

/**
 * Ask Flutterwave about sell payouts that already reached it and are still
 * sending, then run the same read-only Sync path the admin button uses.
 * This never creates a transfer.
 */
export async function sweepStuckPayoutStatuses(now = new Date(), deps?: SweepDeps): Promise<number> {
  const limits = resolveSweepLimits(deps?.limits);
  const budget = deps?.budget ?? redisSweepBudget();
  const stuckBefore = new Date(now.getTime() - PAYOUT_STATUS_SYNC_AFTER_MS);
  const checkedBefore = new Date(now.getTime() - PAYOUT_STATUS_SYNC_INTERVAL_MS);

  await alertStranded(now);

  const rows = (await prisma.payout.findMany({
    where: {
      status: { in: [...IN_PROGRESS_PAYOUT] },
      flutterwaveId: { not: null },
      statusCheckGaveUpAt: null,
      statusCheckAttempts: { lt: PAYOUT_STATUS_SYNC_MAX_ATTEMPTS },
      order: {
        orderType: "SELL",
        status: { in: [...IN_PROGRESS_ORDER] },
      },
      AND: [
        {
          OR: [{ statusCheckedAt: null }, { statusCheckedAt: { lte: checkedBefore } }],
        },
        {
          OR: [
            { order: { payoutPendingAt: { lte: stuckBefore } } },
            {
              AND: [{ order: { payoutPendingAt: null } }, { createdAt: { lte: stuckBefore } }],
            },
          ],
        },
      ],
    },
    include: {
      order: { select: { publicId: true, payoutPendingAt: true, status: true } },
    },
    orderBy: { createdAt: "asc" },
    take: 20,
  })) as SweepRow[];

  const due = rows
    .filter((row) => stillSending(row))
    .filter((row) => (row.statusCheckAttempts ?? 0) < PAYOUT_STATUS_SYNC_MAX_ATTEMPTS)
    .filter((row) =>
      payoutStatusCheckDue({
        nowMs: now.getTime(),
        inProgressSinceMs: inProgressSince(row).getTime(),
        lastCheckedAtMs: row.statusCheckedAt?.getTime() ?? null,
      }),
    )
    .slice(0, PAYOUT_STATUS_SYNC_BATCH);

  let checked = 0;
  for (const row of due) {
    const planned = plannedReferences(row);
    if (planned.length === 0) continue;

    let reserved: ReserveResult;
    try {
      reserved = await budget.reserve(now, planned.length, limits);
    } catch (err) {
      log.error({ err, publicId: row.order.publicId }, "Payout sweep budget check failed");
      continue;
    }
    if (!reserved.ok) {
      log.info(
        { publicId: row.order.publicId, lookups: planned.length },
        "Payout sweep skipped; Fixie budget spent",
      );
      continue;
    }

    let claimed = false;
    try {
      const claim = await prisma.payout.updateMany({
        where: {
          id: row.id,
          status: { in: [...IN_PROGRESS_PAYOUT] },
          flutterwaveId: { not: null },
          statusCheckGaveUpAt: null,
          statusCheckAttempts: { lt: PAYOUT_STATUS_SYNC_MAX_ATTEMPTS },
          OR: [{ statusCheckedAt: null }, { statusCheckedAt: { lte: checkedBefore } }],
        },
        data: {
          statusCheckedAt: now,
          statusCheckAttempts: { increment: 1 },
        },
      });
      if (claim.count !== 1) {
        await budget.refund(now, planned.length);
        log.info(
          { payoutId: row.id, publicId: row.order.publicId },
          "Payout status check already claimed",
        );
        continue;
      }
      claimed = true;
      checked += 1;

      const result = await syncPayoutWithFlutterwave(row.order.publicId, {
        onlyReferences: planned,
      });
      log.info({ publicId: row.order.publicId, kind: result.kind }, "Payout status check finished");
      await applySweepResult(row, result, now);
    } catch (err) {
      if (!claimed) {
        await budget.refund(now, planned.length).catch((refundErr) => {
          log.warn({ err: refundErr, publicId: row.order.publicId }, "Failed to refund sweep budget");
        });
      }
      log.error({ err, publicId: row.order.publicId }, "Payout status check failed");
    } finally {
      if (claimed && reserved.ok) {
        await maybeAlertBudget(budget, now, reserved, limits).catch((err) => {
          log.error({ err }, "Failed to alert on sweep budget");
        });
      }
    }
  }

  return checked;
}

async function alertStranded(now: Date): Promise<void> {
  const rows = (await prisma.payout.findMany({
    where: {
      status: { in: [...IN_PROGRESS_PAYOUT] },
      flutterwaveId: { not: null },
      statusCheckGaveUpAt: null,
      statusCheckAttempts: { gte: PAYOUT_STATUS_SYNC_MAX_ATTEMPTS },
      order: {
        orderType: "SELL",
        status: { in: [...IN_PROGRESS_ORDER] },
      },
    },
    include: {
      order: { select: { publicId: true, payoutPendingAt: true, status: true } },
    },
    take: 10,
  })) as SweepRow[];

  for (const row of rows) {
    if (!stillSending(row) || (row.statusCheckAttempts ?? 0) < PAYOUT_STATUS_SYNC_MAX_ATTEMPTS) {
      continue;
    }
    await alertGiveUp(row, now);
  }
}

async function applySweepResult(row: SweepRow, result: PayoutSyncResult, now: Date): Promise<void> {
  const publicId = row.order.publicId;
  const attemptsAfter = (row.statusCheckAttempts ?? 0) + 1;
  const resolved =
    result.kind === "paid" ||
    result.kind === "double" ||
    (result.kind === "rejected" && result.applied);

  if (result.kind === "rejected" && result.applied) {
    await notifyAdmin(
      [
        `🚨 Flutterwave rejected the payout for ${publicId} (${result.status ?? "failed"}).`,
        "The order is marked PAYOUT_FAILED. The naira reservation was left in place.",
        "No new transfer was sent. Open Stuck Payouts and tap Sync, or /release if you are returning the INJ.",
      ].join("\n"),
    ).catch((err) => {
      log.error({ err, publicId }, "Failed to alert on rejected payout");
    });
  }

  if (result.kind === "double") {
    await markGaveUp(row.id, now);
  }

  if (result.kind === "absent" && row.flutterwaveId) {
    await alertAbsentOnce(row, now);
  }

  if (!resolved && attemptsAfter >= PAYOUT_STATUS_SYNC_MAX_ATTEMPTS) {
    await alertGiveUp(row, now);
  }
}

async function markGaveUp(payoutId: string, now: Date): Promise<boolean> {
  const marked = await prisma.payout.updateMany({
    where: { id: payoutId, statusCheckGaveUpAt: null },
    data: { statusCheckGaveUpAt: now },
  });
  return marked.count === 1;
}

async function alertGiveUp(row: SweepRow, now: Date): Promise<void> {
  const marked = await markGaveUp(row.id, now);
  if (!marked) return;
  await notifyAdmin(
    [
      `${row.order.publicId} is still unconfirmed after ${PAYOUT_STATUS_SYNC_MAX_ATTEMPTS} automatic checks.`,
      "Open Stuck Payouts and tap Sync. No further automatic checks will run, and no new transfer was sent.",
    ].join("\n"),
  ).catch((err) => {
    log.error({ err, publicId: row.order.publicId }, "Failed to alert that automatic checks stopped");
  });
}

async function alertAbsentOnce(row: SweepRow, now: Date): Promise<void> {
  const marked = await prisma.payout.updateMany({
    where: { id: row.id, statusAbsentAlertedAt: null },
    data: { statusAbsentAlertedAt: now },
  });
  if (marked.count !== 1) return;
  await notifyAdmin(
    [
      `Flutterwave has no transfer for ${row.order.publicId} even though we stored transfer id ${row.flutterwaveId}.`,
      "Open Stuck Payouts and tap Sync. No new transfer was sent.",
    ].join("\n"),
  ).catch((err) => {
    log.error({ err, publicId: row.order.publicId }, "Failed to alert on a missing transfer");
  });
}

async function maybeAlertBudget(
  budget: SweepBudget,
  now: Date,
  reserved: Extract<ReserveResult, { ok: true }>,
  limits: SweepLimits,
): Promise<void> {
  const parts: string[] = [];
  if (sweepBudgetAlertDue(reserved.dayCount, limits.daily) && (await budget.claimAlert("day", now))) {
    parts.push(`daily limit (${reserved.dayCount} of ${limits.daily}, PAYOUT_SWEEP_DAILY_LIMIT)`);
  }
  if (
    sweepBudgetAlertDue(reserved.monthCount, limits.monthly) &&
    (await budget.claimAlert("month", now))
  ) {
    parts.push(`monthly limit (${reserved.monthCount} of ${limits.monthly}, PAYOUT_SWEEP_MONTHLY_LIMIT)`);
  }
  if (parts.length === 0) return;
  await notifyAdmin(
    [
      `The automatic payout check has reached 80% of its Fixie budget: ${parts.join(" and ")}.`,
      "Lookups stop once the limit is reached. No new transfer was sent.",
    ].join("\n"),
  );
}

export async function runPayoutStatusSweeper(): Promise<void> {
  const limits = resolveSweepLimits();
  log.info(
    {
      afterMs: PAYOUT_STATUS_SYNC_AFTER_MS,
      intervalMs: PAYOUT_STATUS_SYNC_INTERVAL_MS,
      maxAttempts: PAYOUT_STATUS_SYNC_MAX_ATTEMPTS,
      batch: PAYOUT_STATUS_SYNC_BATCH,
      tickMs: PAYOUT_STATUS_SYNC_TICK_MS,
      hourlyLimit: limits.hourly,
      dailyLimit: limits.daily,
      monthlyLimit: limits.monthly,
    },
    "Payout status sweeper started",
  );

  for (;;) {
    try {
      const env = getEnv();
      const flwConfigured = env.FLW_ENV === "live" && !!env.FLW_SECRET_KEY;
      if (flwConfigured) {
        const lock = new RedisLock(RedisKeys.payoutStatusSweep(), PAYOUT_STATUS_SWEEP_LOCK_TTL_MS);
        const acquired = await lock.acquire();
        if (!acquired) {
          log.debug("Payout status sweep already running");
        } else {
          try {
            await sweepStuckPayoutStatuses();
            if (env.REFERRALS_ENABLED) {
              const { sweepReferralWithdrawalStatuses } = await import("./processors/referral-payout.js");
              await sweepReferralWithdrawalStatuses();
            }
          } finally {
            await lock.release().catch((err) => {
              log.warn({ err }, "Failed to release payout status sweep lock");
            });
          }
        }
      }
    } catch (err) {
      log.error({ err }, "Payout status sweeper error");
    }

    await new Promise((resolve) => setTimeout(resolve, PAYOUT_STATUS_SYNC_TICK_MS));
  }
}
