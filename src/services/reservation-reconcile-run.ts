import { prisma } from "../db/prisma.js";
import { getEnv } from "../config/env.js";
import { injBaseToHuman, koboToNgnString } from "../domain/money.js";
import { notifyAdmin } from "./notifications.js";
import { childLogger } from "../utils/logger.js";
import { BUY_LIVE_STATUSES, SELL_LIVE_STATUSES } from "./stale-reservation.js";
import {
  nextReservedAmount,
  reservationDrift,
  type ReconcileOrder,
  type ReservationDrift,
} from "./reservation-reconcile.js";

const log = childLogger({ service: "reservation-reconcile" });

const ORDER_SELECT = {
  orderType: true,
  status: true,
  ngnAmountKobo: true,
  feeKobo: true,
  injAmountBase: true,
} as const;

let lastDriftAlertAtMs: number | null = null;

/** Test hook. The cooldown lives in this process so a restart can alert again. */
export function resetReservationDriftAlertState(): void {
  lastDriftAlertAtMs = null;
}

async function loadDrift(): Promise<ReservationDrift> {
  const [treasury, orders, referrals] = await Promise.all([
    prisma.treasuryState.findUnique({ where: { id: 1 } }),
    prisma.order.findMany({
      where: {
        OR: [
          { orderType: "SELL", status: { in: [...SELL_LIVE_STATUSES] } },
          { orderType: "BUY", status: { in: [...BUY_LIVE_STATUSES] } },
        ],
      },
      select: ORDER_SELECT,
    }),
    prisma.referralWithdrawal.findMany({
      where: { status: { in: ["PENDING", "PROCESSING"] } },
      select: { status: true, reservedKobo: true },
    }),
  ]);

  const currentInj = treasury?.reservedInjBase && /^\d+$/.test(treasury.reservedInjBase)
    ? BigInt(treasury.reservedInjBase)
    : 0n;

  return reservationDrift({
    currentNgnKobo: treasury?.reservedNgnKobo ?? 0n,
    currentInjBase: currentInj,
    orders: orders as ReconcileOrder[],
    referrals,
  });
}

export async function previewReservationReconcile(): Promise<ReservationDrift> {
  return loadDrift();
}

export interface ReconcileWrite {
  beforeNgnKobo: bigint;
  afterNgnKobo: bigint;
  beforeInjBase: bigint;
  afterInjBase: bigint;
  changed: boolean;
}

/**
 * Set the shared counters to what open orders and in-flight referral
 * transfers need. Recomputed inside the treasury lock so a quote that
 * reserved while the admin was reading the preview is included. Never
 * writes a number below that need.
 */
export async function applyReservationReconcile(): Promise<ReconcileWrite> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (!treasury) throw new Error("Treasury row missing during reservation reconcile");

    const [orders, referrals] = await Promise.all([
      tx.order.findMany({
        where: {
          OR: [
            { orderType: "SELL", status: { in: [...SELL_LIVE_STATUSES] } },
            { orderType: "BUY", status: { in: [...BUY_LIVE_STATUSES] } },
          ],
        },
        select: ORDER_SELECT,
      }),
      tx.referralWithdrawal.findMany({
        where: { status: { in: ["PENDING", "PROCESSING"] } },
        select: { status: true, reservedKobo: true },
      }),
    ]);

    const currentInj = /^\d+$/.test(treasury.reservedInjBase) ? BigInt(treasury.reservedInjBase) : 0n;
    const drift = reservationDrift({
      currentNgnKobo: treasury.reservedNgnKobo,
      currentInjBase: currentInj,
      orders: orders as ReconcileOrder[],
      referrals,
    });
    const afterNgn = nextReservedAmount(drift.currentNgnKobo, drift.target.ngnKobo, true);
    const afterInj = nextReservedAmount(drift.currentInjBase, drift.target.injBase, !drift.target.injUnreadable);

    const changed = afterNgn !== treasury.reservedNgnKobo || afterInj.toString() !== treasury.reservedInjBase;
    if (changed) {
      await tx.treasuryState.update({
        where: { id: 1 },
        data: {
          reservedNgnKobo: afterNgn,
          reservedInjBase: afterInj.toString(),
        },
      });
      await tx.auditLog.create({
        data: {
          actorType: "admin",
          action: "reservation_reconciled",
          entityType: "treasury",
          entityId: "1",
          before: {
            reservedNgnKobo: treasury.reservedNgnKobo.toString(),
            reservedInjBase: treasury.reservedInjBase,
          },
          after: {
            reservedNgnKobo: afterNgn.toString(),
            reservedInjBase: afterInj.toString(),
            sellCount: drift.target.sellCount,
            buyCount: drift.target.buyCount,
            referralCount: drift.target.referralCount,
          },
        },
      });
    }

    return {
      beforeNgnKobo: treasury.reservedNgnKobo,
      afterNgnKobo: afterNgn,
      beforeInjBase: currentInj,
      afterInjBase: afterInj,
      changed,
    };
  });
}

export function formatReconcilePreview(drift: ReservationDrift): string {
  const lines = [
    "Reservation reconcile",
    "",
    "This adds up what is still genuinely reserved: open sell quotes, sells waiting on a deposit or a payout, buys whose INJ is still held, and referral transfers that are still sending. Expired and cancelled quotes are not included.",
    "",
    `Reserved NGN now: NGN ${koboToNgnString(drift.currentNgnKobo)}`,
    `Should be reserved: NGN ${koboToNgnString(drift.target.ngnKobo)}`,
    `Difference: ${formatSignedNgn(drift.driftNgnKobo)}`,
    "",
    `Reserved INJ now: ${injBaseToHuman(drift.currentInjBase.toString())} INJ`,
    `Should be reserved: ${injBaseToHuman(drift.target.injBase.toString())} INJ`,
    `Difference: ${formatSignedInj(drift.driftInjBase)}`,
    "",
    `Open sells holding naira: ${drift.target.sellCount}`,
    `Open buys holding INJ: ${drift.target.buyCount}`,
    `Referral transfers in flight: ${drift.target.referralCount}`,
  ];
  if (drift.target.injUnreadable) {
    lines.push("", "An open buy has an unreadable INJ amount. Reserved INJ will not be lowered.");
  }
  return lines.join("\n");
}

export function formatReconcileResult(write: ReconcileWrite): string {
  if (!write.changed) {
    return "Reserved counters already match open orders. Nothing was changed.";
  }
  return [
    "Reserved counters updated.",
    "",
    `NGN ${koboToNgnString(write.beforeNgnKobo)} → NGN ${koboToNgnString(write.afterNgnKobo)}`,
    `${injBaseToHuman(write.beforeInjBase.toString())} INJ → ${injBaseToHuman(write.afterInjBase.toString())} INJ`,
    "",
    "Open orders and referral transfers that are still in flight were left reserved.",
  ].join("\n");
}

/**
 * Tell the admin when the shared counter does not match open orders.
 * Does not write the counter.
 */
export async function alertReservationDrift(options?: {
  now?: Date;
  notify?: (message: string) => Promise<void>;
}): Promise<boolean> {
  const cooldownSec = getEnv().RESERVATION_DRIFT_ALERT_COOLDOWN_SEC;
  if (cooldownSec < 0) return false;

  const now = options?.now ?? new Date();
  const drift = await loadDrift();
  if (drift.driftNgnKobo === 0n && drift.driftInjBase === 0n) return false;

  if (
    lastDriftAlertAtMs != null &&
    now.getTime() - lastDriftAlertAtMs < cooldownSec * 1000
  ) {
    return false;
  }

  const notify = options?.notify ?? notifyAdmin;
  await notify(formatDriftAlert(drift));
  lastDriftAlertAtMs = now.getTime();
  log.warn(
    {
      driftNgnKobo: drift.driftNgnKobo.toString(),
      driftInjBase: drift.driftInjBase.toString(),
    },
    "Reservation counter does not match open orders",
  );
  return true;
}

function formatDriftAlert(drift: ReservationDrift): string {
  return [
    "Reserved treasury does not match open orders",
    "",
    `NGN now NGN ${koboToNgnString(drift.currentNgnKobo)}, open orders need NGN ${koboToNgnString(drift.target.ngnKobo)} (${formatSignedNgn(drift.driftNgnKobo)})`,
    `INJ now ${injBaseToHuman(drift.currentInjBase.toString())} INJ, open orders need ${injBaseToHuman(drift.target.injBase.toString())} INJ (${formatSignedInj(drift.driftInjBase)})`,
    "",
    "This alert does not change the counter. An admin can reset it from Treasury → Reconcile reservations.",
  ].join("\n");
}

function formatSignedNgn(drift: bigint): string {
  if (drift === 0n) return "none";
  const amount = `NGN ${koboToNgnString(drift > 0n ? drift : -drift)}`;
  return drift > 0n ? `${amount} too much` : `${amount} too little`;
}

function formatSignedInj(drift: bigint): string {
  if (drift === 0n) return "none";
  const amount = `${injBaseToHuman((drift > 0n ? drift : -drift).toString())} INJ`;
  return drift > 0n ? `${amount} too much` : `${amount} too little`;
}
