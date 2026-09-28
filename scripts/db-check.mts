import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const users = await prisma.user.count();
const orders = await prisma.order.count();
const payouts = await prisma.payout.count();
const treasury = await prisma.treasuryState.findUnique({ where: { id: 1 } });

console.log(
  JSON.stringify(
    {
      users,
      orders,
      payouts,
      reservedNgnKobo: treasury?.reservedNgnKobo?.toString() ?? null,
      flwAvailableNgnKobo: treasury?.flwAvailableNgnKobo?.toString() ?? null,
    },
    null,
    2,
  ),
);

await prisma.$disconnect();
