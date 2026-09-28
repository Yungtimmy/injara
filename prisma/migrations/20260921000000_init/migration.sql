-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "OrderType" AS ENUM ('BUY', 'SELL');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('QUOTED', 'AWAITING_PAYMENT', 'PAYMENT_RECEIVED', 'PAYMENT_CONFIRMED', 'TREASURY_SENDING', 'AWAITING_DEPOSIT', 'DEPOSIT_DETECTED', 'DEPOSIT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_PROCESSING', 'COMPLETED', 'EXPIRED', 'CANCELLED', 'PAYMENT_FAILED', 'SEND_FAILED', 'DEPOSIT_MISMATCH', 'PAYOUT_FAILED', 'MANUAL_REVIEW', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PayoutStatus" AS ENUM ('PENDING', 'PROCESSING', 'SUCCESSFUL', 'FAILED');

-- CreateEnum
CREATE TYPE "LedgerAccount" AS ENUM ('TREASURY_INJ', 'TREASURY_INJ_RESERVED', 'TREASURY_NGN_FLW', 'TREASURY_NGN_RESERVED', 'FEES_NGN', 'FEES_INJ', 'GAS_EXPENSE_INJ', 'SUSPENSE_UNMATCHED_INJ', 'USER_CLEARING_NGN', 'USER_CLEARING_INJ', 'EXTERNAL_USER_INJ', 'EXTERNAL_USER_NGN');

-- CreateEnum
CREATE TYPE "Asset" AS ENUM ('INJ', 'NGN');

-- CreateEnum
CREATE TYPE "LedgerDirection" AS ENUM ('debit', 'credit');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "telegram_id" TEXT NOT NULL,
    "username" TEXT,
    "first_name" TEXT,
    "last_name" TEXT,
    "inj_address" TEXT,
    "wallet_id" TEXT,
    "wallet_index" INTEGER,
    "email" TEXT,
    "is_banned" BOOLEAN NOT NULL DEFAULT false,
    "risk_score" INTEGER NOT NULL DEFAULT 0,
    "kyc_status" TEXT NOT NULL DEFAULT 'none',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL,
    "public_id" TEXT NOT NULL,
    "order_type" "OrderType" NOT NULL,
    "user_id" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL,
    "inj_amount_base" TEXT NOT NULL,
    "ngn_amount_kobo" BIGINT NOT NULL,
    "fee_kobo" BIGINT NOT NULL,
    "inj_address" TEXT NOT NULL,
    "payment_reference" TEXT,
    "payment_link" TEXT,
    "flw_transaction_id" TEXT,
    "refund_reference" TEXT,
    "tx_hash" TEXT,
    "broadcast_tx_hash" TEXT,
    "deposit_memo" TEXT,
    "deposit_inj_base" TEXT NOT NULL DEFAULT '0',
    "bank_account_id" TEXT,
    "failure_reason" TEXT,
    "send_attempts" INTEGER NOT NULL DEFAULT 0,
    "payout_attempts" INTEGER NOT NULL DEFAULT 0,
    "quote_expires_at" TIMESTAMP(3) NOT NULL,
    "payment_window_ends_at" TIMESTAMP(3),
    "payment_window_extensions" INTEGER NOT NULL DEFAULT 0,
    "deposit_window_ends_at" TIMESTAMP(3),
    "quoted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "awaiting_payment_at" TIMESTAMP(3),
    "payment_received_at" TIMESTAMP(3),
    "payment_confirmed_at" TIMESTAMP(3),
    "treasury_sending_at" TIMESTAMP(3),
    "awaiting_deposit_at" TIMESTAMP(3),
    "deposit_detected_at" TIMESTAMP(3),
    "payout_pending_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quote_snapshots" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "inj_ngn" TEXT NOT NULL,
    "inj_usd" TEXT NOT NULL,
    "price_updated_at" TIMESTAMP(3) NOT NULL,
    "fee_bps" INTEGER NOT NULL,
    "inj_amount_base" TEXT NOT NULL,
    "gross_kobo" BIGINT NOT NULL,
    "fee_kobo" BIGINT NOT NULL,
    "flw_payout_fee_kobo" BIGINT NOT NULL DEFAULT 0,
    "payable_or_payout_kobo" BIGINT NOT NULL,
    "raw_payload" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "treasury" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "wallet_address" TEXT NOT NULL,
    "onchain_inj_base" TEXT NOT NULL,
    "reserved_inj_base" TEXT NOT NULL,
    "gas_buffer_inj_base" TEXT NOT NULL,
    "flw_available_ngn_kobo" BIGINT NOT NULL DEFAULT 0,
    "reserved_ngn_kobo" BIGINT NOT NULL DEFAULT 0,
    "last_synced_at" TIMESTAMP(3) NOT NULL,
    "last_updated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "treasury_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payouts" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "flutterwave_reference" TEXT NOT NULL,
    "flutterwave_id" TEXT,
    "status" "PayoutStatus" NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "account_bank" TEXT NOT NULL,
    "account_number_cipher" BYTEA NOT NULL,
    "account_number_iv" BYTEA NOT NULL,
    "account_number_tag" BYTEA NOT NULL,
    "account_name_cipher" BYTEA NOT NULL,
    "resolved_name" TEXT NOT NULL,
    "key_version" INTEGER NOT NULL DEFAULT 1,
    "complete_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_accounts" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "bank_code" TEXT NOT NULL,
    "bank_name" TEXT NOT NULL,
    "account_number_cipher" BYTEA NOT NULL,
    "account_number_iv" BYTEA NOT NULL,
    "account_number_tag" BYTEA NOT NULL,
    "account_number_blind" TEXT NOT NULL,
    "account_name_cipher" BYTEA NOT NULL,
    "resolved_name" TEXT NOT NULL,
    "key_version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" TEXT NOT NULL,
    "book_tx_id" TEXT NOT NULL,
    "order_id" TEXT,
    "account" "LedgerAccount" NOT NULL,
    "asset" "Asset" NOT NULL,
    "amount_base" TEXT NOT NULL,
    "direction" "LedgerDirection" NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "memo" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "flw_id" TEXT,
    "tx_ref" TEXT,
    "status" TEXT,
    "payload" JSONB NOT NULL,
    "signature_valid" BOOLEAN NOT NULL,
    "processed_at" TIMESTAMP(3),
    "process_error" TEXT,
    "order_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chargeback_events" (
    "id" TEXT NOT NULL,
    "flw_id" TEXT NOT NULL,
    "order_id" TEXT,
    "tx_ref" TEXT,
    "status" TEXT NOT NULL,
    "amount_kobo" BIGINT,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chargeback_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "unmatched_deposits" (
    "id" TEXT NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "from_address" TEXT NOT NULL,
    "inj_amount_base" TEXT NOT NULL,
    "memo" TEXT,
    "height" BIGINT NOT NULL,
    "matched_order_id" TEXT,
    "raw" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "unmatched_deposits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "actorType" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "risk_flags" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "risk_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_jobs" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "run_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_at" TIMESTAMP(3),
    "locked_by" TEXT,
    "processed_at" TIMESTAMP(3),
    "last_error" TEXT,
    "webhook_event_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_chain_txs" (
    "tx_hash" TEXT NOT NULL,
    "height" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "order_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_chain_txs_pkey" PRIMARY KEY ("tx_hash")
);

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "order_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chain_cursors" (
    "id" TEXT NOT NULL,
    "last_height" BIGINT NOT NULL,
    "last_tx_hash" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chain_cursors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_telegram_id_key" ON "users"("telegram_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_wallet_id_key" ON "users"("wallet_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_wallet_index_key" ON "users"("wallet_index");

-- CreateIndex
CREATE INDEX "users_inj_address_idx" ON "users"("inj_address");

-- CreateIndex
CREATE UNIQUE INDEX "orders_public_id_key" ON "orders"("public_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_payment_reference_key" ON "orders"("payment_reference");

-- CreateIndex
CREATE UNIQUE INDEX "orders_deposit_memo_key" ON "orders"("deposit_memo");

-- CreateIndex
CREATE INDEX "orders_user_id_created_at_idx" ON "orders"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "orders_status_quote_expires_at_idx" ON "orders"("status", "quote_expires_at");

-- CreateIndex
CREATE INDEX "orders_status_payment_window_ends_at_idx" ON "orders"("status", "payment_window_ends_at");

-- CreateIndex
CREATE INDEX "orders_status_deposit_window_ends_at_idx" ON "orders"("status", "deposit_window_ends_at");

-- CreateIndex
CREATE UNIQUE INDEX "quote_snapshots_order_id_key" ON "quote_snapshots"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_order_id_key" ON "payouts"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_flutterwave_reference_key" ON "payouts"("flutterwave_reference");

-- CreateIndex
CREATE INDEX "bank_accounts_user_id_idx" ON "bank_accounts"("user_id");

-- CreateIndex
CREATE INDEX "bank_accounts_account_number_blind_idx" ON "bank_accounts"("account_number_blind");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entries_idempotency_key_key" ON "ledger_entries"("idempotency_key");

-- CreateIndex
CREATE INDEX "ledger_entries_book_tx_id_idx" ON "ledger_entries"("book_tx_id");

-- CreateIndex
CREATE INDEX "ledger_entries_order_id_idx" ON "ledger_entries"("order_id");

-- CreateIndex
CREATE INDEX "ledger_entries_account_created_at_idx" ON "ledger_entries"("account", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_fingerprint_key" ON "webhook_events"("fingerprint");

-- CreateIndex
CREATE INDEX "webhook_events_tx_ref_idx" ON "webhook_events"("tx_ref");

-- CreateIndex
CREATE INDEX "webhook_events_processed_at_idx" ON "webhook_events"("processed_at");

-- CreateIndex
CREATE UNIQUE INDEX "chargeback_events_flw_id_key" ON "chargeback_events"("flw_id");

-- CreateIndex
CREATE UNIQUE INDEX "unmatched_deposits_tx_hash_key" ON "unmatched_deposits"("tx_hash");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- CreateIndex
CREATE INDEX "risk_flags_user_id_active_idx" ON "risk_flags"("user_id", "active");

-- CreateIndex
CREATE INDEX "outbox_jobs_processed_at_run_after_idx" ON "outbox_jobs"("processed_at", "run_after");

-- CreateIndex
CREATE INDEX "processed_chain_txs_order_id_idx" ON "processed_chain_txs"("order_id");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_bank_account_id_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_snapshots" ADD CONSTRAINT "quote_snapshots_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_accounts" ADD CONSTRAINT "bank_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chargeback_events" ADD CONSTRAINT "chargeback_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_flags" ADD CONSTRAINT "risk_flags_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Raw partial indexes that Prisma cannot express

CREATE UNIQUE INDEX IF NOT EXISTS orders_one_open_buy_per_user
  ON orders (user_id)
  WHERE order_type = 'BUY'
    AND status IN (
      'QUOTED','AWAITING_PAYMENT','PAYMENT_RECEIVED','PAYMENT_CONFIRMED',
      'TREASURY_SENDING','SEND_FAILED','MANUAL_REVIEW'
    );

CREATE UNIQUE INDEX IF NOT EXISTS orders_one_open_sell_per_user
  ON orders (user_id)
  WHERE order_type = 'SELL'
    AND status IN (
      'QUOTED','AWAITING_DEPOSIT','DEPOSIT_DETECTED','DEPOSIT_CONFIRMED',
      'PAYOUT_PENDING','PAYOUT_PROCESSING','PAYOUT_FAILED',
      'DEPOSIT_MISMATCH','MANUAL_REVIEW'
    );

CREATE INDEX IF NOT EXISTS webhook_events_unprocessed
  ON webhook_events (created_at)
  WHERE processed_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS outbox_jobs_webhook_kind
  ON outbox_jobs (kind, webhook_event_id)
  WHERE webhook_event_id IS NOT NULL;
