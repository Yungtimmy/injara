import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { getEnv } from "../config/env.js";
import { listChargebacks, type FlwChargeback } from "../services/flutterwave.js";
import { notifyChargebackAdmin } from "../services/notifications.js";
import {
  deadlinePageLevel,
  formatRemaining,
  formatWat,
  OPEN_CHARGEBACK_STATUSES,
} from "../domain/chargeback.js";

const log = childLogger({ worker: "chargeback-sweeper" });

/**
 * Statuses the v3 list endpoint documents, plus `pending` and `reversed`
 * from the status table. `won` / `reversed` have no webhook sample, so the
 * poller is how those outcomes arrive if Flutterwave never sends an event.
 */
const POLL_STATUSES = [
  "initiated",
  "pending",
  "accepted",
  "declined",
  "won",
  "lost",
  "reversed",
] as const;

function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export async function runChargebackSweeper(): Promise<void> {
  log.info("Chargeback sweeper started");

  for (;;) {
    const env = getEnv();
    const waitMs = Math.max(60, env.CHARGEBACK_POLL_SEC) * 1000;
    try {
      if (env.FLW_ENV === "live" && env.FLW_SECRET_KEY) {
        await pollChargebacks();
        await pageDeadlines();
      }
    } catch (err) {
      log.error({ err }, "Chargeback sweeper error");
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

async function pollChargebacks(): Promise<void> {
  const to = new Date();
  const from = new Date(to.getTime() - 45 * 86_400_000);
  for (const status of POLL_STATUSES) {
    try {
      let page = 1;
      let totalPages = 1;
      while (page <= totalPages && page <= 20) {
        const result = await listChargebacks({
          status,
          from: ymd(from),
          to: ymd(to),
          page: String(page),
        });
        totalPages = result.totalPages || 1;
        for (const item of result.data) {
          await enqueueIfChanged(item);
        }
        page += 1;
      }
    } catch (err) {
      log.warn({ err, status }, "Chargeback status poll failed; continuing");
    }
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
        `/cb_decline ${row.flwId} <proof-url>`,
        tags,
      ]
        .filter(Boolean)
        .join("\n"),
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
