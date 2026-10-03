-- Add-only. Records when the worker last asked Flutterwave for a payout's
-- transfer status, so a restart does not check that payout again inside the
-- 30-minute gap. Existing rows stay null (never checked). No backfill.
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "status_checked_at" TIMESTAMP(3);
