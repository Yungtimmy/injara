-- Column for the stuck-reservation admin alert cooldown (shares the
-- ngn_pool_alert_state single row; a separate reservedAt column keeps the
-- two alert cooldowns independent).
ALTER TABLE "ngn_pool_alert_state" ADD COLUMN IF NOT EXISTS "reserved_alerted_at" TIMESTAMP(3);
