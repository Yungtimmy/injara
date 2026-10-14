-- Referral balances. Additive: new columns on users, two new tables.
-- Apply this migration BEFORE deploying the code that reads these columns.
-- Existing users stay unbound (referred_by_user_id stays null). A later
-- /start cannot attach them, because a wallet already means they have started.

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referral_code" TEXT;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referred_by_user_id" TEXT;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referred_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referral_frozen_at" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "users_referral_code_key" ON "users"("referral_code");
CREATE INDEX IF NOT EXISTS "users_referred_by_user_id_idx" ON "users"("referred_by_user_id");

DO $$ BEGIN
  ALTER TABLE "users"
    ADD CONSTRAINT "users_referred_by_user_id_fkey"
    FOREIGN KEY ("referred_by_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ReferralRewardStatus" AS ENUM ('ACCRUED', 'VOIDED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ReferralWithdrawalStatus" AS ENUM ('PENDING', 'PROCESSING', 'SUCCESSFUL', 'FAILED', 'REVERSED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "referral_rewards" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "referrer_id" TEXT NOT NULL,
    "referred_user_id" TEXT NOT NULL,
    "order_type" "OrderType" NOT NULL,
    "fee_kobo" BIGINT NOT NULL,
    "reward_kobo" BIGINT NOT NULL,
    "reward_bps" INTEGER NOT NULL,
    "status" "ReferralRewardStatus" NOT NULL DEFAULT 'ACCRUED',
    "void_reason" TEXT,
    "voided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_rewards_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "referral_rewards_order_id_key" ON "referral_rewards"("order_id");
CREATE INDEX IF NOT EXISTS "referral_rewards_referrer_id_status_idx" ON "referral_rewards"("referrer_id", "status");

DO $$ BEGIN
  ALTER TABLE "referral_rewards"
    ADD CONSTRAINT "referral_rewards_order_id_fkey"
    FOREIGN KEY ("order_id") REFERENCES "orders"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "referral_rewards"
    ADD CONSTRAINT "referral_rewards_referrer_id_fkey"
    FOREIGN KEY ("referrer_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "referral_rewards"
    ADD CONSTRAINT "referral_rewards_referred_user_id_fkey"
    FOREIGN KEY ("referred_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "referral_withdrawals" (
    "id" TEXT NOT NULL,
    "public_id" TEXT NOT NULL,
    "referrer_id" TEXT NOT NULL,
    "bank_account_id" TEXT NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "flw_fee_kobo" BIGINT NOT NULL,
    "reserved_kobo" BIGINT NOT NULL,
    "status" "ReferralWithdrawalStatus" NOT NULL,
    "flutterwave_reference" TEXT NOT NULL,
    "flutterwave_id" TEXT,
    "failure_reason" TEXT,
    "status_checked_at" TIMESTAMP(3),
    "status_check_attempts" INTEGER NOT NULL DEFAULT 0,
    "status_check_gave_up_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "referral_withdrawals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "referral_withdrawals_public_id_key" ON "referral_withdrawals"("public_id");
CREATE UNIQUE INDEX IF NOT EXISTS "referral_withdrawals_flutterwave_reference_key" ON "referral_withdrawals"("flutterwave_reference");
CREATE INDEX IF NOT EXISTS "referral_withdrawals_referrer_id_status_idx" ON "referral_withdrawals"("referrer_id", "status");
CREATE INDEX IF NOT EXISTS "referral_withdrawals_status_created_at_idx" ON "referral_withdrawals"("status", "created_at");

DO $$ BEGIN
  ALTER TABLE "referral_withdrawals"
    ADD CONSTRAINT "referral_withdrawals_referrer_id_fkey"
    FOREIGN KEY ("referrer_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "referral_withdrawals"
    ADD CONSTRAINT "referral_withdrawals_bank_account_id_fkey"
    FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
