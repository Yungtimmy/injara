/**
 * Recompute the treasury reservation counters from live open orders.
 *
 * reservedInjBase / reservedNgnKobo are operational counters incremented and
 * decremented across many code paths (quote, accept, cancel, sweepers,
 * send-inj, payout). Bugs or crashes in any path leak the counter: funds show
 * as "reserved" that no live order actually holds, shrinking sellable/buyable
 * inventory. This script recomputes what the counters SHOULD be — the sum of
 * reservations held by orders currently open — and reports the drift.
 *
 * Dry run by default. With --apply it writes the recomputed values onto the
 * treasury row (single row, CAS-free: workers pause mutations only for the
 * duration of each update — run when trading is quiet, or after /halt).
 *
 * What each side counts:
 *   INJ (BUY):  every order status between reservation and consumption —
 *               AWAITING_PAYMENT .. MANUAL_REVIEW — holds its injAmountBase.
 *               QUOTED is excluded (INJ is only reserved at accept).
 *   NGN (SELL): every order from quote to payout — QUOTED .. MANUAL_REVIEW —
 *               holds ngnAmountKobo - feeKobo (the exact quote-time
 *               reservation: payout + FLW transfer fee).
 *               Referral withdrawals still PENDING or PROCESSING add their
 *               reservedKobo on top. A settled withdrawal holds nothing.
 *
 * COMPLETED / EXPIRED / CANCELLED / REFUNDED orders hold nothing; if the
 * counter disagrees, this script is the source of truth.
 *
 * Usage:
 *   npx tsx scripts/reconcile-reservations.mts           # dry run (report only)
 *   npx tsx scripts/reconcile-reservations.mts --apply   # write corrected values
 */
import { prisma } from "../src/db/prisma.js";
import { injBaseToHuman, koboToNgnString } from "../src/domain/money.js";

const APPLY = process.argv.includes("--apply");

// Keep in sync with the unreserve/consume paths: an order in one of these
// statuses still holds its reservation.
const BUY_RESERVED_STATUSES = [
  "AWAITING_PAYMENT",
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "TREASURY_SENDING",
  "SEND_FAILED",
  "MANUAL_REVIEW",
] as const;

const SELL_RESERVED_STATUSES = [
  "QUOTED",
  "AWAITING_DEPOSIT",
  "DEPOSIT_DETECTED",
  "DEPOSIT_CONFIRMED",
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
  "PAYOUT_FAILED",
  "DEPOSIT_MISMATCH",
  "MANUAL_REVIEW",
] as const;

const treasury = await prisma.treasuryState.findUnique({ where: { id: 1 } });
if (!treasury) {
  console.error("No treasury row found (id=1). Run db:seed first.");
  await prisma.$disconnect();
  process.exit(1);
}

const buyOrders = await prisma.order.findMany({
  where: { orderType: "BUY", status: { in: [...BUY_RESERVED_STATUSES] } },
  select: { publicId: true, status: true, injAmountBase: true },
  orderBy: { createdAt: "asc" },
});

const sellOrders = await prisma.order.findMany({
  where: { orderType: "SELL", status: { in: [...SELL_RESERVED_STATUSES] } },
  select: { publicId: true, status: true, ngnAmountKobo: true, feeKobo: true },
  orderBy: { createdAt: "asc" },
});

const referralHolds = await prisma.referralWithdrawal.findMany({
  where: { status: { in: ["PENDING", "PROCESSING"] } },
  select: { publicId: true, status: true, reservedKobo: true },
  orderBy: { createdAt: "asc" },
});

let expectedInj = 0n;
for (const o of buyOrders) expectedInj += BigInt(o.injAmountBase);

let expectedNgn = 0n;
for (const o of sellOrders) {
  const hold = BigInt(o.ngnAmountKobo) - BigInt(o.feeKobo);
  if (hold > 0n) expectedNgn += hold;
}
for (const referral of referralHolds) {
  if (referral.reservedKobo > 0n) expectedNgn += referral.reservedKobo;
}

const currentInj = BigInt(treasury.reservedInjBase);
const currentNgn = treasury.reservedNgnKobo;

console.log(`Treasury reservation reconcile — mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

console.log(`INJ  current: ${currentInj.toString()} base (${injBaseToHuman(currentInj.toString())} INJ)`);
console.log(`INJ  expected: ${expectedInj.toString()} base (${injBaseToHuman(expectedInj.toString())} INJ) from ${buyOrders.length} open BUY order(s)`);
console.log(`NGN  current: ${currentNgn.toString()} kobo (NGN ${koboToNgnString(currentNgn)})`);
console.log(`NGN  expected: ${expectedNgn.toString()} kobo (NGN ${koboToNgnString(expectedNgn)}) from ${sellOrders.length} open SELL order(s) and ${referralHolds.length} in-flight referral transfer(s)`);

const injDelta = currentInj - expectedInj; // > 0: stuck/leaked reservation
const ngnDelta = currentNgn - expectedNgn;

console.log("");
console.log(`INJ  drift: ${injDelta.toString()} base${injDelta !== 0n ? ` (${injDelta > 0n ? "stuck — counter too high" : "counter too low"} )` : " ✓"}`);
console.log(`NGN  drift: ${ngnDelta.toString()} kobo${ngnDelta !== 0n ? ` (${ngnDelta > 0n ? "stuck — counter too high" : "counter too low"} )` : " ✓"}`);

if (buyOrders.length > 0) {
  console.log("\n— Open BUY orders holding INJ —");
  for (const o of buyOrders) {
    console.log(`  ${o.publicId} | ${o.status} | ${injBaseToHuman(o.injAmountBase)} INJ`);
  }
}
if (sellOrders.length > 0) {
  console.log("\n— Open SELL orders holding NGN —");
  for (const o of sellOrders) {
    console.log(
      `  ${o.publicId} | ${o.status} | NGN ${koboToNgnString(BigInt(o.ngnAmountKobo) - BigInt(o.feeKobo))}`,
    );
  }
}
if (referralHolds.length > 0) {
  console.log("\n— Referral transfers still holding NGN —");
  for (const referral of referralHolds) {
    console.log(
      `  ${referral.publicId} | ${referral.status} | NGN ${koboToNgnString(referral.reservedKobo)}`,
    );
  }
}

if (injDelta === 0n && ngnDelta === 0n) {
  console.log("\nCounters match live orders. Nothing to do.");
  await prisma.$disconnect();
  process.exit(0);
}

if (!APPLY) {
  console.log(
    "\nDRY RUN — no changes written. Rerun with --apply to set the counters to the expected values.",
  );
  await prisma.$disconnect();
  process.exit(0);
}

// The treasury row is mutated under SELECT ... FOR UPDATE elsewhere; the
// two updates below are independent single-row writes. Run at a quiet moment
// (or after /halt) so a concurrent reserve/unreserve cannot interleave
// between them.
const newInj = expectedInj > 0n ? expectedInj.toString() : "0";
const newNgn = expectedNgn > 0n ? expectedNgn : 0n;

await prisma.treasuryState.update({
  where: { id: 1 },
  data: { reservedInjBase: newInj, reservedNgnKobo: newNgn },
});

console.log("");
console.log(`APPLIED: reservedInjBase = ${newInj} base (${injBaseToHuman(newInj)} INJ)`);
console.log(`APPLIED: reservedNgnKobo = ${newNgn.toString()} kobo (NGN ${koboToNgnString(newNgn)})`);
console.log("Note: this repairs the operational reservation counters, not the ledger books.");

await prisma.$disconnect();
