/**
 * Reconcile stuck PENDING/PROCESSING payouts against Flutterwave.
 *
 * For each non-terminal payout, asks FLW for the transfer status by our
 * reference. Only a terminal FLW status moves the local row:
 *   - successful → completePayoutFromWebhook (payout SUCCESSFUL, order
 *     COMPLETED, ledger posted, NGN reservation released)
 *   - failed / reversed → payout FAILED, order PAYOUT_FAILED
 * Anything else (NEW/PROCESSING) is left untouched and reported.
 *
 * FLW REST returns lowercase statuses; the script also normalizes uppercase
 * (webhook-style) just in case.
 *
 * Usage:
 *   npx tsx scripts/reconcile-payouts.mts           # dry run (report only)
 *   npx tsx scripts/reconcile-payouts.mts --apply   # actually reconcile
 */
import { prisma } from "../src/db/prisma.js";
import { getTransferByReference } from "../src/services/flutterwave.js";
import { completePayoutFromWebhook } from "../src/workers/processors/payout-ngn.js";
import { koboToNgnString } from "../src/domain/money.js";

const APPLY = process.argv.includes("--apply");

const stuck = await prisma.payout.findMany({
  where: { status: { in: ["PENDING", "PROCESSING"] } },
  orderBy: { createdAt: "asc" },
});

if (stuck.length === 0) {
  console.log("No stuck payouts. Nothing to do.");
  await prisma.$disconnect();
  process.exit(0);
}

console.log(`Found ${stuck.length} stuck payout(s). Mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

let completed = 0;
let failed = 0;
let unresolved = 0;

for (const payout of stuck) {
  const ref = payout.flutterwaveReference;
  const amount = `NGN ${koboToNgnString(payout.amountKobo)}`;
  console.log(`— ${ref} | ${payout.status} | ${amount} | created ${payout.createdAt.toISOString()}`);

  let transfer: { status?: string; id?: number; complete_message?: string } | null = null;
  try {
    transfer = await getTransferByReference(ref);
  } catch (err) {
    console.log(`  FLW lookup failed: ${(err as Error).message}`);
  }

  const status = transfer?.status?.toLowerCase() ?? null;

  if (!status) {
    unresolved++;
    console.log("  → UNRESOLVED: no transfer found at FLW; leaving untouched (investigate manually)");
  } else if (status === "successful") {
    console.log(`  FLW says: successful (id=${transfer?.id ?? "?"})`);
    if (APPLY) {
      await completePayoutFromWebhook(ref, "successful", transfer?.id != null ? String(transfer.id) : null);
      console.log("  → COMPLETED: payout marked SUCCESSFUL, order COMPLETED, ledger + reservation updated");
    } else {
      console.log("  → would complete (rerun with --apply)");
    }
    completed++;
  } else if (status === "failed" || status === "reversed") {
    console.log(`  FLW says: ${status} (id=${transfer?.id ?? "?"} msg=${transfer?.complete_message ?? "-"})`);
    if (APPLY) {
      await completePayoutFromWebhook(ref, status, transfer?.id != null ? String(transfer.id) : null);
      console.log("  → FAILED: payout marked FAILED, order PAYOUT_FAILED");
    } else {
      console.log("  → would mark failed (rerun with --apply)");
    }
    failed++;
  } else {
    unresolved++;
    console.log(`  → still in-flight at FLW (${status}); leaving untouched`);
  }
  console.log("");
}

console.log(
  `Summary: ${completed} completed, ${failed} failed, ${unresolved} unresolved. ` +
    (APPLY ? "" : "DRY RUN — no changes written. Rerun with --apply to reconcile."),
);

await prisma.$disconnect();
