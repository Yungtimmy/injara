import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { injBaseToHuman, koboToNgnString } from "../domain/money.js";
import type { OrderStatus } from "@prisma/client";

const log = childLogger({ service: "reserved-stuck-alert" });

/** Order types + statuses that hold a reservation on the treasury. */
const RESERVATION_HOLDERS: Array<{
  orderType: "BUY" | "SELL";
  statuses: OrderStatus[];
}> = [
  { orderType: "BUY", statuses: ["QUOTED", "AWAITING_PAYMENT", "PAYMENT_RECEIVED"] },
  { orderType: "SELL", statuses: ["QUOTED", "AWAITING_DEPOSIT", "DEPOSIT_DETECTED"] },
];

export interface StuckReservation {
  publicId: string;
  orderType: string;
  status: string;
  amountHuman: string;
  ageMinutes: number;
}

/**
 * Find open orders that have held a treasury reservation for longer than
 * `stuckMinutes` past the point their lifecycle should have ended it:
 *
 *   BUY  QUOTED              → past quote TTL (nothing reserved yet, but
 *                              the quote itself is stale)
 *   BUY  AWAITING_PAYMENT    → past payment window end
 *   BUY  PAYMENT_RECEIVED    → payment seen but never confirmed/reverted
 *   SELL QUOTED              → past quote TTL
 *   SELL AWAITING_DEPOSIT    → past deposit window end
 *   SELL DEPOSIT_DETECTED    → deposit seen but never confirmed/expired
 *
 * A BUY QUOTED order holds no reservation, but its presence means the
 * quote-expiry path silently failed too, so it is still reported.
 */
export async function findStuckReservations(
  stuckMinutes: number,
  now: Date = new Date(),
): Promise<StuckReservation[]> {
  const stuck = await prisma.order.findMany({
    where: {
      OR: [
        {
          orderType: "BUY",
          status: { in: RESERVATION_HOLDERS[0]!.statuses },
          OR: [
            { quoteExpiresAt: { lt: now } },
            { paymentWindowEndsAt: { lt: now } },
          ],
        },
        {
          orderType: "SELL",
          status: { in: RESERVATION_HOLDERS[1]!.statuses },
          OR: [
            { quoteExpiresAt: { lt: now } },
            { depositWindowEndsAt: { lt: now } },
          ],
        },
      ],
    },
    select: {
      publicId: true,
      orderType: true,
      status: true,
      injAmountBase: true,
      ngnAmountKobo: true,
      feeKobo: true,
      quoteExpiresAt: true,
      paymentWindowEndsAt: true,
      depositWindowEndsAt: true,
    },
    take: 20,
    orderBy: { createdAt: "asc" },
  });

  // Age = minutes since the deadline that should have freed THIS order,
  // chosen by status: a quote past TTL, a lapsed payment window, or a lapsed
  // deposit window. A SELL in AWAITING_DEPOSIT always matches the WHERE via
  // its (long-past) quote TTL, but its real deadline is the deposit window —
  // status-based selection keeps an open deposit window from false-positiving.
  const deadlineFor = (o: {
    status: string;
    quoteExpiresAt: Date | null;
    paymentWindowEndsAt: Date | null;
    depositWindowEndsAt: Date | null;
  }): Date | null => {
    if (o.status === "QUOTED") return o.quoteExpiresAt;
    if (o.status === "AWAITING_PAYMENT" || o.status === "PAYMENT_RECEIVED") {
      return o.paymentWindowEndsAt;
    }
    if (o.status === "AWAITING_DEPOSIT" || o.status === "DEPOSIT_DETECTED") {
      return o.depositWindowEndsAt;
    }
    return null;
  };

  const results: StuckReservation[] = [];
  for (const o of stuck) {
    const deadline = deadlineFor(o);
    if (!deadline) continue;
    const ageMinutes = Math.floor((now.getTime() - deadline.getTime()) / 60_000);
    if (ageMinutes < stuckMinutes) continue;

    results.push({
      publicId: o.publicId,
      orderType: o.orderType,
      status: o.status,
      amountHuman:
        o.orderType === "BUY"
          ? `${injBaseToHuman(o.injAmountBase)} INJ`
          : `${koboToNgnString(BigInt(o.ngnAmountKobo) - BigInt(o.feeKobo))} NGN`,
      ageMinutes,
    });
  }
  return results;
}

/**
 * Alert when orders have held treasury reservations well past the point the
 * sweepers should have released them. This is the "funds stuck in reserved
 * INJ" early-warning: a sweeper crash, an FLW outage, or a missed unreserve
 * quietly shrinks sellable/buyable inventory until quotes start failing.
 *
 * Cooldown via the NGNPoolAlertState single row (dedicated
 * reservedAlertedAt column) so state survives restarts and multiple worker
 * instances, and the two alert types never mask each other.
 * Exported for tests; called from the treasury-syncer loop.
 */
export async function checkReservedStuckAlert(
  notify: (message: string) => Promise<void>,
  now: Date = new Date(),
): Promise<boolean> {
  const { getEnv } = await import("../config/env.js");
  const env = getEnv();

  const stuckMinutes = env.RESERVED_STUCK_ALERT_MIN;
  if (stuckMinutes < 0) return false; // alerts disabled

  const cooldownMs = env.RESERVED_STUCK_ALERT_COOLDOWN_SEC * 1000;
  const stuck = await findStuckReservations(stuckMinutes, now);
  if (stuck.length === 0) return false;

  const state = await prisma.nGNPoolAlertState.findUnique({ where: { id: 1 } });
  if (
    state?.reservedAlertedAt &&
    now.getTime() - state.reservedAlertedAt.getTime() < cooldownMs
  ) {
    log.debug(
      { stuckCount: stuck.length, lastAlertedAt: state.reservedAlertedAt },
      "Stuck reservations exist but alert is cooling down",
    );
    return false;
  }

  const updated = await prisma.nGNPoolAlertState.updateMany({
    where: {
      id: 1,
      OR: [
        { reservedAlertedAt: null },
        { reservedAlertedAt: { lt: new Date(now.getTime() - cooldownMs) } },
      ],
    },
    data: { reservedAlertedAt: now },
  });
  if (updated.count === 0) {
    // Another worker instance won the race and alerted already.
    return false;
  }

  const lines = stuck.map(
    (o) => `${o.publicId} | ${o.orderType} ${o.status} | ${o.amountHuman} | stuck ${o.ageMinutes}m`,
  );

  await notify(
    [
      "⏰ Reservations stuck past their window",
      "",
      ...lines,
      "",
      "These orders outlived their quote/payment/deposit window but were",
      "never expired, so their treasury reservation was not released.",
      "Inspect with /admin → Treasury, then /release <order-id> to free",
      "the reservation if the order is genuinely dead.",
    ].join("\n"),
  );
  log.warn({ stuckCount: stuck.length }, "Reserved-stuck alert fired");
  return true;
}
