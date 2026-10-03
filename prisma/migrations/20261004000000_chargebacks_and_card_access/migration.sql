-- Chargebacks, per-user card access, and the ledger accounts that record a Flutterwave lien.
-- Adds enum values first. On PostgreSQL 12+ this can run inside Prisma's migration transaction
-- as long as the new values are not used in the same transaction (they are not).

ALTER TYPE "LedgerAccount" ADD VALUE 'CHARGEBACK_HOLD_NGN';
ALTER TYPE "LedgerAccount" ADD VALUE 'CHARGEBACK_LOSS_NGN';
ALTER TYPE "LedgerAccount" ADD VALUE 'CHARGEBACK_FEES_NGN';

ALTER TABLE "users" ADD COLUMN "card_enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "card_enabled_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "card_enabled_by" TEXT;
ALTER TABLE "users" ADD COLUMN "card_note" TEXT;

ALTER TABLE "orders" ADD COLUMN "flw_ref" TEXT;
ALTER TABLE "orders" ADD COLUMN "payment_type" TEXT;
ALTER TABLE "orders" ADD COLUMN "payment_meta" JSONB;
ALTER TABLE "orders" ADD COLUMN "card_allowed" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "orders_flw_ref_idx" ON "orders"("flw_ref");

ALTER TABLE "chargeback_events" ADD COLUMN "user_id" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "flw_ref" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "flw_transaction_id" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "stage" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "type" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "reason" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "due_at" TIMESTAMP(3);
ALTER TABLE "chargeback_events" ADD COLUMN "flw_created_at" TIMESTAMP(3);
ALTER TABLE "chargeback_events" ADD COLUMN "response_action" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "response_comment" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "proof_url" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "responded_at" TIMESTAMP(3);
ALTER TABLE "chargeback_events" ADD COLUMN "responded_by" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "outcome" TEXT;
ALTER TABLE "chargeback_events" ADD COLUMN "resolved_at" TIMESTAMP(3);
ALTER TABLE "chargeback_events" ADD COLUMN "loss_kobo" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "chargeback_events" ADD COLUMN "recovered_inj_base" TEXT NOT NULL DEFAULT '0';
ALTER TABLE "chargeback_events" ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX "chargeback_events_status_due_at_idx" ON "chargeback_events"("status", "due_at");
CREATE INDEX "chargeback_events_user_id_idx" ON "chargeback_events"("user_id");
CREATE INDEX "chargeback_events_flw_ref_idx" ON "chargeback_events"("flw_ref");

ALTER TABLE "chargeback_events"
  ADD CONSTRAINT "chargeback_events_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
