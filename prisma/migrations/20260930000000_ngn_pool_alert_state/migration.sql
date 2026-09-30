-- Single-row state for the low NGN pool admin alert.
CREATE TABLE IF NOT EXISTS "ngn_pool_alert_state" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "last_alerted_at" TIMESTAMP(3),
    CONSTRAINT "ngn_pool_alert_state_pkey" PRIMARY KEY ("id")
);
