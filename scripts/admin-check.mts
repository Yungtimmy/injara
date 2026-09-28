import { prisma } from "../src/db/prisma.js";
import { koboToNgnString } from "../src/domain/money.js";

// Mirrors buildUsersStats() / buildRevenueStats() queries to validate them
// against the live database.
const perUser = await prisma.user.findMany({
  take: 15,
  orderBy: { createdAt: "desc" },
  include: {
    _count: { select: { orders: true, bankAccounts: true } },
    orders: { select: { ngnAmountKobo: true, orderType: true, status: true } },
    riskFlags: { where: { active: true }, take: 3 },
  },
});

console.log("=== per-user ===");
for (const u of perUser) {
  const completed = u.orders.filter((o) => o.status === "COMPLETED");
  const volKobo = completed.reduce((acc, o) => acc + BigInt(o.ngnAmountKobo), 0n);
  console.log(
    `${u.firstName ?? u.username ?? u.telegramId} | TG ${u.telegramId} | wallet ${u.injAddress ? "Y" : "N"} | ` +
      `orders ${u._count.orders} (B${u.orders.filter((o) => o.orderType === "BUY").length}/S${u.orders.filter((o) => o.orderType === "SELL").length}, ${completed.length} done) | ` +
      `vol NGN ${koboToNgnString(volKobo)} | flags ${u.riskFlags.length}`,
  );
}

const completed = await prisma.order.findMany({
  where: { status: "COMPLETED" },
  select: { feeKobo: true, orderType: true, createdAt: true },
});
const totalFees = completed.reduce((acc, o) => acc + BigInt(o.feeKobo), 0n);
console.log("=== revenue ===");
console.log(`completed: ${completed.length}, fees all-time: NGN ${koboToNgnString(totalFees)}`);

const [pendingCount, failedCount, payoutPending, payoutFailed] = await Promise.all([
  prisma.order.count({
    where: {
      status: {
        in: ["QUOTED", "AWAITING_PAYMENT", "AWAITING_DEPOSIT", "DEPOSIT_DETECTED", "DEPOSIT_CONFIRMED", "PAYOUT_PENDING", "PAYOUT_PROCESSING"],
      },
    },
  }),
  prisma.order.count({
    where: { status: { in: ["PAYMENT_FAILED", "SEND_FAILED", "PAYOUT_FAILED", "MANUAL_REVIEW", "DEPOSIT_MISMATCH"] } },
  }),
  prisma.payout.count({ where: { status: { in: ["PENDING", "PROCESSING"] } } }),
  prisma.payout.count({ where: { status: "FAILED" } }),
]);
console.log("=== ops ===");
console.log(`pending: ${pendingCount}, failed: ${failedCount}, payouts pending: ${payoutPending}, payouts failed: ${payoutFailed}`);

await prisma.$disconnect();
