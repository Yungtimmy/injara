import { getEnv } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { heldCardInj } from "../domain/chargeback.js";

export async function cardHoldForUser(
  userId: string,
  now = new Date(),
): Promise<{ heldBase: bigint; unlocksAt: Date | null }> {
  const env = getEnv();
  if (env.CARD_HOLD_HOURS <= 0 && env.CARD_HOLD_HOURS_TRUSTED <= 0) {
    return { heldBase: 0n, unlocksAt: null };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { cardEnabledAt: true },
  });
  const orders = await prisma.order.findMany({
    where: {
      userId,
      orderType: "BUY",
      status: "COMPLETED",
      paymentType: "card",
      completedAt: { not: null },
    },
    select: { injAmountBase: true, completedAt: true },
  });

  return heldCardInj({
    now,
    cardEnabledAt: user?.cardEnabledAt ?? null,
    completedCardOrders: orders.flatMap((order) =>
      order.completedAt
        ? [{ injAmountBase: order.injAmountBase, completedAt: order.completedAt }]
        : [],
    ),
    holdHours: env.CARD_HOLD_HOURS,
    holdHoursTrusted: env.CARD_HOLD_HOURS_TRUSTED,
    trustedAfterDays: env.CARD_HOLD_TRUSTED_AFTER_DAYS,
    trustedAfterOrders: env.CARD_HOLD_TRUSTED_AFTER_ORDERS,
  });
}
