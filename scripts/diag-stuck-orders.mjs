import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function safe(label, fn) {
  try {
    await fn();
  } catch (e) {
    console.log(`\n=== ${label} ===\nQUERY FAILED: ${String(e?.message ?? e).slice(0, 200)}`);
  }
}

await safe('Recent BUY orders (48h)', async () => {
  const buys = await prisma.order.findMany({
    where: { orderType: 'BUY', createdAt: { gte: new Date(Date.now() - 48 * 3600e3) } },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });
  console.log('=== Recent BUY orders (48h) ===');
  for (const o of buys) {
    console.log(`${o.publicId} | ${o.status} | inj=${o.injAmountBase} | ngnKobo=${o.ngnAmountKobo} | feeKobo=${o.feeKobo} | ref=${o.paymentReference} | flwTx=${o.flwTransactionId ?? '-'} | created=${o.createdAt.toISOString()}`);
  }
  if (buys.length === 0) console.log('(none)');
});

await safe('Webhook events (48h)', async () => {
  const events = await prisma.webhookEvent.findMany({
    where: { createdAt: { gte: new Date(Date.now() - 48 * 3600e3) } },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  console.log('\n=== Webhook events (48h) ===');
  for (const e of events) {
    console.log(`${e.event} | status=${e.status ?? '-'} | processed=${e.processedAt ? 'yes' : 'NO'} | err=${e.processError ?? '-'} | txRef=${e.txRef ?? '-'} | at=${e.createdAt.toISOString()}`);
  }
  if (events.length === 0) console.log('(none)');
});

await safe('Unprocessed / dead outbox jobs', async () => {
  const jobs = await prisma.outboxJob.findMany({
    where: { OR: [{ processedAt: null }, { lastError: { contains: 'DEAD LETTER' } }] },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  console.log('\n=== Unprocessed / dead outbox jobs ===');
  for (const j of jobs) {
    console.log(`${j.kind} | attempts=${j.attempts} | processed=${j.processedAt ? 'yes' : 'NO'} | lastError=${(j.lastError ?? '-').slice(0, 160)} | created=${j.createdAt.toISOString()}`);
  }
  if (jobs.length === 0) console.log('(none)');
});

await safe('Treasury', async () => {
  const t = await prisma.treasuryState.findUnique({ where: { id: 1 } });
  console.log('\n=== Treasury ===');
  if (!t) return console.log('(missing)');
  console.log(`onchainInj=${t.onchainInjBase} reservedInj=${t.reservedInjBase} gas=${t.gasBufferInjBase}`);
  console.log(`flwNgnKobo=${t.flwAvailableNgnKobo} reservedNgnKobo=${t.reservedNgnKobo} lastSynced=${t.lastSyncedAt.toISOString()}`);
});

await safe('FEES_NGN ledger', async () => {
  const feeEntries = await prisma.ledgerEntry.findMany({
    where: { account: 'FEES_NGN', direction: 'credit' },
    select: { amountBase: true, createdAt: true },
  });
  let total = 0n, d24 = 0n, d7 = 0n;
  const now = Date.now();
  for (const f of feeEntries) {
    const amt = BigInt(f.amountBase);
    total += amt;
    if (now - f.createdAt.getTime() <= 24 * 3600e3) d24 += amt;
    if (now - f.createdAt.getTime() <= 7 * 24 * 3600e3) d7 += amt;
  }
  console.log('\n=== FEES_NGN ledger (credit) ===');
  console.log(`entries=${feeEntries.length} allTimeKobo=${total} 24hKobo=${d24} 7dKobo=${d7}`);
});

await safe('Recent payouts', async () => {
  const payouts = await prisma.payout.findMany({ orderBy: { createdAt: 'desc' }, take: 5, select: { orderId: true, status: true, amountKobo: true, flutterwaveReference: true, createdAt: true } });
  console.log('\n=== Recent payouts ===');
  for (const p of payouts) console.log(`${p.flutterwaveReference} | ${p.status} | amountKobo=${p.amountKobo} | at=${p.createdAt.toISOString()}`);
  if (payouts.length === 0) console.log('(none)');
});

await prisma.$disconnect().catch(() => {});
