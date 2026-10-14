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
 * Automatic Flutterwave status check for a sell payout that is still sending.
 * Independent of the stuck-payout alert timers above.
 *
 * The sweep waits 15 minutes, then checks at most every 30 minutes, and stops
 * after PAYOUT_STATUS_SYNC_MAX_ATTEMPTS unresolved checks. How many lookups
 * it may make is PAYOUT_SWEEP_*_LIMIT (defaults below). A value outside 1..500
 * is ignored so a blank, zero, or huge setting cannot mean unlimited.
 */
export const PAYOUT_STATUS_SYNC_AFTER_MS = 15 * 60 * 1000;
export const PAYOUT_STATUS_SYNC_INTERVAL_MS = 30 * 60 * 1000;
export const PAYOUT_STATUS_SYNC_MAX_ATTEMPTS = 6;
export const PAYOUT_STATUS_SYNC_BATCH = 2;
export const PAYOUT_STATUS_SYNC_TICK_MS = 5 * 60 * 1000;
/** The sweep lock must outlive one pass so a second worker cannot overlap it. */
export const PAYOUT_STATUS_SWEEP_LOCK_TTL_MS = 5 * 60 * 1000;

export const PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT = 6;
export const PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT = 24;
export const PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT = 50;
/**
 * Fixie's free plan is 500 requests a month. Anything above this is treated
 * as a typo and replaced with the default for that window.
 */
export const PAYOUT_SWEEP_LIMIT_CEILING = 500;

/** Keep a configured sweep limit, or the default when the value cannot be a cap. */
export function effectiveSweepLimit(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > PAYOUT_SWEEP_LIMIT_CEILING) {
    return fallback;
  }
  return parsed;
}

/** An admin retry plan expires if it isn't confirmed within this window. */
export const PAYOUT_RETRY_PLAN_TTL_MS = 5 * 60 * 1000;

export const SUPPORT_COMMANDS = [
  "buy",
  "sell",
  "status",
  "history",
  "help",
  "support",
  "referrals",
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
  "referralfreeze",
  "referralunfreeze",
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
  ACCRUE_REFERRAL: "accrue-referral",
} as const;
