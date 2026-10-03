import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { getEnv } from "../config/env.js";
import { listChargebacks, type FlwChargeback } from "../services/flutterwave.js";
import { notifyChargebackAdmin } from "../services/notifications.js";
import { backfillOrdersFromStoredCharges } from "../services/chargebacks.js";
import {
  deadlinePageLevel,
  formatRemaining,
  formatWat,
  OPEN_CHARGEBACK_STATUSES,
} from "../domain/chargeback.js";

const log = childLogger({ worker: "chargeback-sweeper" });

/** Deadline pages read the database only. They do not call Flutterwave. */
export const CHARGEBACK_DEADLINE_CHECK_MS = 15 * 60 * 1000;

/** A turned-on poll is at most daily. One list call, not seven statuses. */
export const CHARGEBACK_POLL_MIN_SEC = 86_400;

/**
 * 0 (and anything that is not a positive number) leaves the poll off.
 * Webhooks are the source of truth. A positive setting cannot run faster
 * than once a day.
 */
export function chargebackPollIntervalSec(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.max(CHARGEBACK_POLL_MIN_SEC, Math.trunc(raw));
}

function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export async function runChargebackSweeper(): Promise<void> {
  log.info("Chargeback sweeper started");
  try {
    const filled = await backfillOrdersFromStoredCharges();
    if (filled > 0) {
      log.info({ filled }, "Backfilled order Flutterwave refs from stored charge webhooks");
    }
  } catch (err) {
    log.error({ err }, "Chargeback reference backfill failed");
  }

  let lastPollAt = 0;
  for (;;) {
    try {
      lastPollAt = await sweepChargebacksOnce(lastPollAt);
    } catch (err) {
      log.error({ err }, "Chargeback sweeper error");
    }
    await new Promise((resolve) => setTimeout(resolve, CHARGEBACK_DEADLINE_CHECK_MS));
  }
}

/**
 * Page open deadlines every call. Ask Flutterwave only when the poll is
 * enabled, the account is live, and the daily window has elapsed.
 * Returns the timestamp of the last poll (unchanged when this call did not poll).
 */
export async function sweepChargebacksOnce(lastPollAt: number, now = Date.now()): Promise<number> {
  const env = getEnv();
  await pageDeadlines();
  const intervalSec = chargebackPollIntervalSec(env.CHARGEBACK_POLL_SEC);
  if (intervalSec === 0) return lastPollAt;
  if (env.FLW_ENV !== "live" || !env.FLW_SECRET_KEY) return lastPollAt;
  if (lastPollAt !== 0 && now - lastPollAt < intervalSec * 1000) return lastPollAt;
  await pollChargebacks();
  return now;
}

async function pollChargebacks(): Promise<void> {
  const to = new Date();
  const from = new Date(to.getTime() - 45 * 86_400_000);
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages && page <= 20) {
    const result = await listChargebacks({
      from: ymd(from),
      to: ymd(to),
      page: String(page),
    });
    totalPages = result.totalPages || 1;
    for (const item of result.data) {
      if (item?.id == null || !item.status) continue;
      await enqueueIfChanged(item);
    }
    page += 1;
  }
}

async function enqueueIfChanged(item: FlwChargeback): Promise<void> {
  const flwId = String(item.id);
  const existing = await prisma.chargebackEvent.findUnique({ where: { flwId } });
  const stage = item.stage?.trim().toLowerCase() ?? null;
  const status = item.status.trim().toLowerCase();
  const changed =
    !existing || existing.status !== status || (existing.stage ?? null) !== stage;
  if (!changed) return;

  const pending = await prisma.outboxJob.findMany({
    where: { kind: "process-flw-chargeback", processedAt: null },
    select: { payload: true },
    take: 100,
  });
  const queued = pending.some((job) => {
    const payload = job.payload as { chargeback?: { id?: unknown } } | null;
    return payload?.chargeback?.id != null && String(payload.chargeback.id) === flwId;
  });
  if (queued) return;

  await prisma.outboxJob.create({
    data: {
      kind: "process-flw-chargeback",
      payload: JSON.parse(JSON.stringify({ source: "poll", chargeback: item })),
    },
  });
}

async function pageDeadlines(): Promise<void> {
  const open = await prisma.chargebackEvent.findMany({
    where: {
      outcome: null,
      respondedAt: null,
      dueAt: { not: null },
      status: { in: [...OPEN_CHARGEBACK_STATUSES] },
    },
  });
  const now = new Date();
  for (const row of open) {
    if (!row.dueAt) continue;
    const level = deadlinePageLevel({
      now,
      dueAt: row.dueAt,
      openedAt: row.flwCreatedAt ?? row.createdAt,
    });
    if (!level) continue;
    const action = `chargeback.page.${level}`;
    const already = await prisma.auditLog.findFirst({
      where: { entityType: "chargeback", entityId: row.id, action },
      select: { id: true },
    });
    if (already) continue;

    const env = getEnv();
    const admins = env.ADMIN_TELEGRAM_IDS.split(",").map((id) => id.trim()).filter(Boolean);
    const prefix = level === "30m" ? "LAST CALL" : level === "2h" ? "Due soon" : "Halfway to the chargeback deadline";
    const tags =
      level === "30m" && admins.length > 0
        ? "\n" + admins.map((id) => `<a href="tg://user?id=${id}">admin ${id}</a>`).join(" ")
        : "";
    await notifyChargebackAdmin(
      [
        `${prefix}: chargeback ${row.flwId}`,
        `DUE: ${formatWat(row.dueAt)} (${formatRemaining(row.dueAt.getTime() - now.getTime())})`,
        `/cb_accept ${row.flwId}`,
        `/cb_decline ${row.flwId} https://proof-link`,
        tags,
      ]
        .filter(Boolean)
        .join("\n"),
      tags ? { parseMode: "HTML" } : undefined,
    );
    await prisma.auditLog.create({
      data: {
        actorType: "system",
        action,
        entityType: "chargeback",
        entityId: row.id,
        after: { flwId: row.flwId, level },
      },
    });
  }
}
