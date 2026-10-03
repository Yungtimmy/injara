export const MIN_INJ = "0.1";
export const MAX_INJ = "50";
export const INJ_DECIMALS = 18;
export const INJ_DENOM = "inj";

export const DUST_THRESHOLD_INJ_BASE =
  "1000000000000000"; // 0.001 INJ in base units

export const FLW_PAYOUT_FEE_KOBO = 1075n; // ₦10.75 fallback

/** Outbox poller stops claiming a job once attempts reach this. */
export const OUTBOX_MAX_ATTEMPTS = 5;

/**
 * Highest admin-retry suffix. The original reference has none; the first
 * retry is `_r2` (today's manual fix). `_r5` is the last one we'll mint.
 */
export const PAYOUT_RETRY_SUFFIX_CAP = 5;

/** Ambiguous Flutterwave failures must sit this long after dead-letter before an admin retry. */
export const PAYOUT_AMBIGUOUS_WAIT_MS = 30 * 60 * 1000;

/** Re-alert admins about payouts stuck longer than this. */
export const PAYOUT_STUCK_AFTER_MS = 15 * 60 * 1000;

/** Cooldown between stuck-payout reminder alerts. */
export const PAYOUT_STUCK_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Automatic Flutterwave status check for a payout that is still sending.
 * Independent of the stuck-payout alert timers above.
 *
 * A sweep runs every 5 minutes and checks at most 2 payouts. Each check
 * looks up at most PAYOUT_RETRY_SUFFIX_CAP references (the original transfer
 * plus `_r2`…`_r5`). Ceiling: (60/5) * 2 * 5 = 120 Fixie requests per hour.
 */
export const PAYOUT_STATUS_SYNC_AFTER_MS = 15 * 60 * 1000;
export const PAYOUT_STATUS_SYNC_INTERVAL_MS = 30 * 60 * 1000;
export const PAYOUT_STATUS_SYNC_BATCH = 2;
export const PAYOUT_STATUS_SYNC_TICK_MS = 5 * 60 * 1000;

/** An admin retry plan expires if it isn't confirmed within this window. */
export const PAYOUT_RETRY_PLAN_TTL_MS = 5 * 60 * 1000;

export const SUPPORT_COMMANDS = [
  "buy",
  "sell",
  "status",
  "history",
  "help",
  "support",
] as const;

export const ADMIN_COMMANDS = [
  "treasury",
  "pending",
  "failed",
  "users",
  "revenue",
  "unmatched",
  "halt",
  "resume",
  "refund",
  "retry-send",
  "retry-payout",
  "match",
] as const;

export const ORDER_TYPE = {
  BUY: "BUY",
  SELL: "SELL",
} as const;

export const ORDER_STATUS = {
  QUOTED: "QUOTED",
  AWAITING_PAYMENT: "AWAITING_PAYMENT",
  PAYMENT_RECEIVED: "PAYMENT_RECEIVED",
  PAYMENT_CONFIRMED: "PAYMENT_CONFIRMED",
  TREASURY_SENDING: "TREASURY_SENDING",
  AWAITING_DEPOSIT: "AWAITING_DEPOSIT",
  DEPOSIT_DETECTED: "DEPOSIT_DETECTED",
  DEPOSIT_CONFIRMED: "DEPOSIT_CONFIRMED",
  PAYOUT_PENDING: "PAYOUT_PENDING",
  PAYOUT_PROCESSING: "PAYOUT_PROCESSING",
  COMPLETED: "COMPLETED",
  EXPIRED: "EXPIRED",
  CANCELLED: "CANCELLED",
  PAYMENT_FAILED: "PAYMENT_FAILED",
  SEND_FAILED: "SEND_FAILED",
  DEPOSIT_MISMATCH: "DEPOSIT_MISMATCH",
  PAYOUT_FAILED: "PAYOUT_FAILED",
  MANUAL_REVIEW: "MANUAL_REVIEW",
  REFUNDED: "REFUNDED",
} as const;

export const OUTBOX_KIND = {
  PROCESS_FLW_CHARGE: "process-flw-charge",
  IGNORE_FLW_CHARGE_ATTEMPT: "ignore-flw-charge-attempt",
  PROCESS_FLW_TRANSFER: "process-flw-transfer",
  PROCESS_FLW_CHARGEBACK: "process-flw-chargeback",
  IGNORE_FLW_UNKNOWN: "ignore-flw-unknown",
  SEND_INJ: "send-inj",
  PAYOUT_NGN: "payout-ngn",
} as const;
