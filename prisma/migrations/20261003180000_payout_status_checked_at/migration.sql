-- Add-only. Nullable or defaulted columns on payouts. No new table, no backfill.
-- Apply this migration BEFORE deploying the code that reads these columns.
-- Existing rows: never checked, zero attempts, not given up.
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "status_checked_at" TIMESTAMP(3);
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "status_check_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "status_check_gave_up_at" TIMESTAMP(3);
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "status_absent_alerted_at" TIMESTAMP(3);
