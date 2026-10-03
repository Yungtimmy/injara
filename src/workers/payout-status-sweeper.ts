import { prisma } from "../db/prisma.js";
import {
  PAYOUT_STATUS_SYNC_AFTER_MS,
  PAYOUT_STATUS_SYNC_BATCH,
  PAYOUT_STATUS_SYNC_INTERVAL_MS,
  PAYOUT_STATUS_SYNC_TICK_MS,
} from "../config/constants.js";
import { getEnv } from "../config/env.js";
import { payoutStatusCheckDue } from "../services/flw-poll.js";
import { syncPayoutWithFlutterwave } from "../services/payout-retry.js";
import { notifyAdmin } from "../services/notifications.js";
import { RedisLock } from "../redis/locks.js";
import { RedisKeys } from "../redis/keys.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ worker: "payout-status-sweeper" });

const IN_PROGRESS_ORDER = ["PAYOUT_PENDING", "PAYOUT_PROCESSING"] as const;
const IN_PROGRESS_PAYOUT = ["PENDING", "PROCESSING"] as const;

/**
 * Ask Flutterwave about sell payouts that are still sending, then run the
 * same read-only Sync path the admin button uses. This never creates a
 * transfer. A payout is left alone until it has been in progress for 15
 * minutes, and the same payout is asked at most once every 30 minutes.
 * The last-checked time is stored on the payout row before the request, so
 * a restart or a second worker cannot reset that gap.
 */
export async function sweepStuckPayoutStatuses(now = new Date()): Promise<number> {
  const stuckBefore = new Date(now.getTime() - PAYOUT_STATUS_SYNC_AFTER_MS);
  const checkedBefore = new Date(now.getTime() - PAYOUT_STATUS_SYNC_INTERVAL_MS);

  const rows = await prisma.payout.findMany({
    where: {
      status: { in: [...IN_PROGRESS_PAYOUT] },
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
    orderBy: [{ statusCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    take: 20,
  });

  const due = rows
    .filter(
      (row) =>
        (IN_PROGRESS_ORDER as readonly string[]).includes(row.order.status) &&
        (IN_PROGRESS_PAYOUT as readonly string[]).includes(row.status) &&
        payoutStatusCheckDue({
          nowMs: now.getTime(),
          inProgressSinceMs: (row.order.payoutPendingAt ?? row.createdAt).getTime(),
          lastCheckedAtMs: row.statusCheckedAt ? row.statusCheckedAt.getTime() : null,
        }),
    )
    .slice(0, PAYOUT_STATUS_SYNC_BATCH);

  let checked = 0;
  for (const row of due) {
    // Claim the slot before the proxy call. The loser of this compare-and-swap
    // does not call Flutterwave, and a crash after the claim still waits out
    // the 30-minute gap.
    const claimed = await prisma.payout.updateMany({
      where: {
        id: row.id,
        status: { in: [...IN_PROGRESS_PAYOUT] },
        OR: [{ statusCheckedAt: null }, { statusCheckedAt: { lte: checkedBefore } }],
      },
      data: { statusCheckedAt: now },
    });
    if (claimed.count !== 1) {
      log.info(
        { payoutId: row.id, publicId: row.order.publicId },
        "Payout status check already claimed",
      );
      continue;
    }

    checked += 1;
    try {
      const result = await syncPayoutWithFlutterwave(row.order.publicId);
      log.info(
        { publicId: row.order.publicId, kind: result.kind },
        "Payout status check finished",
      );
      if (result.kind === "rejected" && result.applied) {
        await notifyAdmin(
          [
            `🚨 Flutterwave rejected the payout for ${row.order.publicId} (${result.status ?? "failed"}).`,
            "The order is marked PAYOUT_FAILED. The naira reservation was left in place.",
            "No new transfer was sent. Open Stuck Payouts to retry or sync.",
          ].join("\n"),
        ).catch((err) => {
          log.error({ err, publicId: row.order.publicId }, "Failed to alert on rejected payout");
        });
      }
    } catch (err) {
      log.error({ err, publicId: row.order.publicId }, "Payout status check failed");
    }
  }

  return checked;
}

export async function runPayoutStatusSweeper(): Promise<void> {
  log.info(
    {
      afterMs: PAYOUT_STATUS_SYNC_AFTER_MS,
      intervalMs: PAYOUT_STATUS_SYNC_INTERVAL_MS,
      batch: PAYOUT_STATUS_SYNC_BATCH,
      tickMs: PAYOUT_STATUS_SYNC_TICK_MS,
    },
    "Payout status sweeper started",
  );

  for (;;) {
    try {
      const env = getEnv();
      const flwConfigured = env.FLW_ENV === "live" && !!env.FLW_SECRET_KEY;
      if (flwConfigured) {
        const lock = new RedisLock(RedisKeys.payoutStatusSweep(), 180_000);
        const acquired = await lock.acquire();
        if (!acquired) {
          log.debug("Payout status sweep already running");
        } else {
          try {
            await sweepStuckPayoutStatuses();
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
