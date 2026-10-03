-- Admin payout retry: remember every Flutterwave reference we already
-- tried, count retries, and stamp when an outbox job gives up so alerts
-- and the 30-minute ambiguous-failure wait have a clock.
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "previous_references" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "retry_count" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "outbox_jobs" ADD COLUMN IF NOT EXISTS "dead_lettered_at" TIMESTAMP(3);

-- Stuck-payout reminder cooldown. Separate column so it doesn't mask the
-- NGN-pool or reserved-funds alerts that share this single row.
ALTER TABLE "ngn_pool_alert_state" ADD COLUMN IF NOT EXISTS "payout_alerted_at" TIMESTAMP(3);
