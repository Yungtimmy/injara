import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ worker: "quote-sweeper" });

/**
 * Expires QUOTED orders whose quote TTL lapsed.
 *
 * A SELL order reserves the NGN payout at quote time (createSellQuote
 * increments reservedNgnKobo), so expiring the order without releasing that
 * reservation leaks inventory: the sellable NGN pool never recovers and new
 * sell quotes eventually fail with "Insufficient NGN in treasury". BUY orders
 * reserve nothing at quote time (the INJ reservation happens at accept), so
 * they only need the status flip.
 *
 * Only orders still QUOTED are selected. Once a quote is EXPIRED or CANCELLED
 * the release is a subtraction on the shared treasury counter, not a balance
 * stored on the quote. If that subtraction was skipped (the old bulk expire)
 * or overwritten by a concurrent cancel, this sweeper will not visit the
 * quote again. The stale-reservation sweeper returns those holds.
 */
export async function runQuoteSweeper(): Promise<void> {
  const POLL_INTERVAL = 15_000;

  log.info("Quote sweeper started");

  while (true) {
    try {
      await sweepExpiredQuotes();
    } catch (err) {
      log.error({ err }, "Quote sweeper error");
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

/** One pass: expire every overdue QUOTED order and release SELL reservations. */
export async function sweepExpiredQuotes(): Promise<number> {
  const orders = await prisma.order.findMany({
    where: {
      status: "QUOTED",
      quoteExpiresAt: { lte: new Date() },
    },
    take: 50,
    select: {
      id: true,
      publicId: true,
      orderType: true,
      ngnAmountKobo: true,
      feeKobo: true,
    },
  });

  let expired = 0;
  for (const order of orders) {
    if (await expireQuote(order)) expired++;
  }

  if (expired > 0) {
    log.info({ count: expired }, "Expired stale quotes");
  }
  return expired;
}

async function expireQuote(order: {
  id: string;
  publicId: string;
  orderType: string;
  ngnAmountKobo: bigint;
  feeKobo: bigint;
}): Promise<boolean> {
  const expired = await prisma.$transaction(async (tx) => {
    // CAS: only expire if still QUOTED. A user accepting the quote right now
    // races this; whoever wins, the state stays consistent.
    const claimed = await tx.order.updateMany({
      where: { id: order.id, status: "QUOTED" },
      data: { status: "EXPIRED" },
    });
    if (claimed.count === 0) return false;

    // Release the NGN reserved at quote time for SELL orders. The quote-time
    // reservation is payout + FLW fee = gross - platform fee (ngnAmountKobo
    // is the gross for a SELL order) — the same amount cancelOrder and the
    // deposit-window sweeper release. BUY orders reserve nothing here.
    if (order.orderType === "SELL") {
      const releaseKobo = BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo);

      // Same lock ordering as the deposit-window sweeper: claim the order,
      // then lock the treasury row before touching the counter.
      await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
      const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
      if (treasury) {
        const reserved = BigInt(treasury.reservedNgnKobo);
        if (reserved < releaseKobo) {
          log.warn(
            { orderId: order.id, reserved: reserved.toString(), release: releaseKobo.toString() },
            "reservedNgnKobo below expected value at quote expiry; clamping to zero",
          );
        }
        const newReserved = reserved > releaseKobo ? reserved - releaseKobo : 0n;
        await tx.treasuryState.update({
          where: { id: 1 },
          data: { reservedNgnKobo: newReserved },
        });
      }
    }

    return true;
  });

  if (expired) {
    log.info(
      { orderId: order.id, publicId: order.publicId },
      "Quote expired" + (order.orderType === "SELL" ? ", NGN reservation released" : ""),
    );
  }
  return expired;
}
