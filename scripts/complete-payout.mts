import { prisma } from "../src/db/prisma.js";
import { completePayoutFromWebhook } from "../src/workers/processors/payout-ngn.js";

// Usage: npx tsx scripts/complete-payout.mts <flwReference> [status] [flwTransferId]
const ref = process.argv[2]!;
const status = process.argv[3] ?? "successful";
const flwId = process.argv[4] ?? null;

await completePayoutFromWebhook(ref, status, flwId);
await prisma.$disconnect();
console.log(`completion path executed for ${ref} (${status})`);
