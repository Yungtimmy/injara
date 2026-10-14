import { randomBytes } from "node:crypto";

export const REFERRAL_START_PREFIX = "ref_";

const LOCKED_WITHDRAWAL = new Set(["PENDING", "PROCESSING", "SUCCESSFUL"]);

export type RewardStatus = "ACCRUED" | "VOIDED";

export interface RewardLedgerEntry {
  orderId: string;
  referrerId: string;
  referredUserId: string;
  orderType: "BUY" | "SELL";
  feeKobo: bigint;
  rewardKobo: bigint;
  rewardBps: number;
  status: RewardStatus;
  voidReason: string | null;
}

export interface WithdrawalLedgerEntry {
  id: string;
  amountKobo: bigint;
  status: "PENDING" | "PROCESSING" | "SUCCESSFUL" | "FAILED" | "REVERSED" | "CANCELLED";
}

export interface AccrualInput {
  enabled: boolean;
  orderId: string;
  orderStatus: string;
  orderType: "BUY" | "SELL";
  feeKobo: bigint;
  referredUserId: string;
  referredTelegramId: string;
  referrerUserId: string | null;
  referrerTelegramId: string | null;
  boundAt: Date | null;
  now: Date;
  windowMonths: number;
  rewardBps: number;
  referrerFrozen: boolean;
  referredBankBlinds: readonly string[];
  referrerBankBlinds: readonly string[];
}

export type AccrualOutcome =
  | { outcome: "created"; entry: RewardLedgerEntry }
  | { outcome: "voided"; entry: RewardLedgerEntry }
  | { outcome: "duplicate" }
  | { outcome: "skipped"; reason: string };

export type SelfReferralReason = "same_user" | "same_telegram" | "same_bank";

/** Floor of fee × bps / 10_000. Never rounds up, so the share cannot exceed the fee. */
export function referralRewardKobo(feeKobo: bigint, rewardBps: number): bigint {
  if (feeKobo <= 0n) return 0n;
  if (!Number.isInteger(rewardBps) || rewardBps <= 0) return 0n;
  const bps = rewardBps > 10_000 ? 10_000 : rewardBps;
  return (feeKobo * BigInt(bps)) / 10_000n;
}

/**
 * Calendar months in UTC, clamped to the last day of the destination month
 * so 31 Jan + 1 month is 28 Feb (or 29), not March.
 */
export function addUtcMonths(from: Date, months: number): Date {
  if (!Number.isInteger(months)) {
    throw new Error("referral window months must be an integer");
  }
  const end = new Date(from.getTime());
  const day = end.getUTCDate();
  const hours = end.getUTCHours();
  const minutes = end.getUTCMinutes();
  const seconds = end.getUTCSeconds();
  const ms = end.getUTCMilliseconds();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  end.setUTCHours(hours, minutes, seconds, ms);
  return end;
}

/** True while `now` is strictly before boundAt + windowMonths. */
export function isWithinReferralWindow(boundAt: Date, now: Date, windowMonths: number): boolean {
  if (!Number.isInteger(windowMonths) || windowMonths < 1) return false;
  return now.getTime() < addUtcMonths(boundAt, windowMonths).getTime();
}

/** Telegram `/start` payload. Returns the code without the `ref_` prefix. */
export function parseReferralStartPayload(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const token = raw.trim().split(/\s+/)[0] ?? "";
  const match = /^ref_([a-z0-9]{8,16})$/i.exec(token);
  if (!match?.[1]) return null;
  return match[1].toLowerCase();
}

export function generateReferralCode(): string {
  return randomBytes(5).toString("hex");
}

export function referralDeepLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername}?start=${REFERRAL_START_PREFIX}${code}`;
}

export function generateReferralPublicId(now = new Date()): string {
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  return `REF-${date}-${randomBytes(4).toString("hex")}`;
}

export function referralPayoutReference(publicId: string): string {
  return `injara_ref_${publicId.toLowerCase().replace(/-/g, "_")}`;
}

export function bankBlindsOverlap(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const known = new Set<string>();
  for (const blind of right) {
    if (blind) known.add(blind);
  }
  for (const blind of left) {
    if (blind && known.has(blind)) return true;
  }
  return false;
}

export function isSelfReferral(input: {
  refereeUserId?: string | null;
  referrerUserId?: string | null;
  refereeTelegramId: string;
  referrerTelegramId: string;
  refereeBankBlinds: readonly string[];
  referrerBankBlinds: readonly string[];
}): { blocked: boolean; reason: SelfReferralReason | null } {
  if (
    input.refereeUserId &&
    input.referrerUserId &&
    input.refereeUserId === input.referrerUserId
  ) {
    return { blocked: true, reason: "same_user" };
  }
  if (
    input.refereeTelegramId.length > 0 &&
    input.refereeTelegramId === input.referrerTelegramId
  ) {
    return { blocked: true, reason: "same_telegram" };
  }
  if (bankBlindsOverlap(input.refereeBankBlinds, input.referrerBankBlinds)) {
    return { blocked: true, reason: "same_bank" };
  }
  return { blocked: false, reason: null };
}

/**
 * A user who already has a wallet, or who has already been through /start,
 * cannot be bound. The middleware creates the user row on any message, so
 * "new" means "has not completed a /start and has no wallet", not "row exists".
 */
export function userAlreadyStarted(user: {
  startedAt: Date | null;
  injAddress: string | null;
  walletId: string | null;
  referredByUserId: string | null;
}): boolean {
  return (
    user.startedAt != null ||
    user.injAddress != null ||
    user.walletId != null ||
    user.referredByUserId != null
  );
}

export function decideReferralBinding(input: {
  enabled: boolean;
  alreadyStarted: boolean;
  code: string | null;
  referrerUserId: string | null;
  referrerTelegramId: string | null;
  refereeUserId: string;
  refereeTelegramId: string;
  refereeBankBlinds: readonly string[];
  referrerBankBlinds: readonly string[];
}): { bind: boolean; reason: string } {
  if (input.alreadyStarted) return { bind: false, reason: "already_started" };
  if (!input.enabled) return { bind: false, reason: "disabled" };
  if (!input.code) return { bind: false, reason: "no_code" };
  if (!input.referrerUserId || !input.referrerTelegramId) {
    return { bind: false, reason: "unknown_code" };
  }
  const self = isSelfReferral({
    refereeUserId: input.refereeUserId,
    referrerUserId: input.referrerUserId,
    refereeTelegramId: input.refereeTelegramId,
    referrerTelegramId: input.referrerTelegramId,
    refereeBankBlinds: input.refereeBankBlinds,
    referrerBankBlinds: input.referrerBankBlinds,
  });
  if (self.blocked) return { bind: false, reason: "self_referral" };
  return { bind: true, reason: "bound" };
}

function rewardEntry(
  input: AccrualInput,
  rewardKobo: bigint,
  status: RewardStatus,
  voidReason: string | null,
): RewardLedgerEntry {
  return {
    orderId: input.orderId,
    referrerId: input.referrerUserId ?? "",
    referredUserId: input.referredUserId,
    orderType: input.orderType,
    feeKobo: input.feeKobo,
    rewardKobo,
    rewardBps: input.rewardBps,
    status,
    voidReason,
  };
}

/**
 * Decide the single ledger row for one completed order.
 * An existing row for the order — accrued or voided — is left untouched.
 */
export function applyCompletedOrderReward(
  existing: readonly RewardLedgerEntry[],
  input: AccrualInput,
): AccrualOutcome {
  if (existing.some((entry) => entry.orderId === input.orderId)) {
    return { outcome: "duplicate" };
  }
  if (!input.enabled) return { outcome: "skipped", reason: "disabled" };
  if (input.orderStatus !== "COMPLETED") {
    return { outcome: "skipped", reason: "not_completed" };
  }
  if (!input.referrerUserId || !input.boundAt || !input.referrerTelegramId) {
    return { outcome: "skipped", reason: "unbound" };
  }
  if (input.referrerFrozen) return { outcome: "skipped", reason: "frozen" };
  if (!isWithinReferralWindow(input.boundAt, input.now, input.windowMonths)) {
    return { outcome: "skipped", reason: "window_closed" };
  }

  const self = isSelfReferral({
    refereeUserId: input.referredUserId,
    referrerUserId: input.referrerUserId,
    refereeTelegramId: input.referredTelegramId,
    referrerTelegramId: input.referrerTelegramId,
    refereeBankBlinds: input.referredBankBlinds,
    referrerBankBlinds: input.referrerBankBlinds,
  });
  const rewardKobo = referralRewardKobo(input.feeKobo, input.rewardBps);
  if (self.blocked) {
    if (rewardKobo <= 0n) return { outcome: "skipped", reason: "self_referral" };
    return {
      outcome: "voided",
      entry: rewardEntry(input, rewardKobo, "VOIDED", "self_referral"),
    };
  }
  if (rewardKobo <= 0n) return { outcome: "skipped", reason: "zero_reward" };
  return { outcome: "created", entry: rewardEntry(input, rewardKobo, "ACCRUED", null) };
}

/** Append at most one row per order. A second call with the same order is a no-op. */
export function commitReward(
  existing: readonly RewardLedgerEntry[],
  input: AccrualInput,
): {
  rewards: RewardLedgerEntry[];
  outcome: "created" | "voided" | "duplicate" | "skipped";
  reason?: string;
} {
  const decision = applyCompletedOrderReward(existing, input);
  if (decision.outcome === "created" || decision.outcome === "voided") {
    if (existing.some((entry) => entry.orderId === decision.entry.orderId)) {
      return { rewards: [...existing], outcome: "duplicate" };
    }
    return {
      rewards: [...existing, decision.entry],
      outcome: decision.outcome,
    };
  }
  if (decision.outcome === "duplicate") {
    return { rewards: [...existing], outcome: "duplicate" };
  }
  return { rewards: [...existing], outcome: "skipped", reason: decision.reason };
}

/** Mark a reward void. A missing row becomes a zero placeholder so a later accrual cannot pay it. */
export function voidRewardEntry(
  entry: RewardLedgerEntry | null,
  orderId: string,
  reason: string,
): RewardLedgerEntry {
  if (entry && entry.orderId !== orderId) {
    throw new Error("void order mismatch");
  }
  if (!entry) {
    return {
      orderId,
      referrerId: "",
      referredUserId: "",
      orderType: "BUY",
      feeKobo: 0n,
      rewardKobo: 0n,
      rewardBps: 0,
      status: "VOIDED",
      voidReason: reason,
    };
  }
  if (entry.status === "VOIDED") {
    return { ...entry, voidReason: entry.voidReason ?? reason };
  }
  return { ...entry, status: "VOIDED", voidReason: reason };
}

/** Accrued rewards minus withdrawals that are in flight or already paid. May be negative after a reversal. */
export function referralBalanceKobo(
  rewards: readonly RewardLedgerEntry[],
  withdrawals: readonly WithdrawalLedgerEntry[],
): bigint {
  let accrued = 0n;
  for (const reward of rewards) {
    if (reward.status === "ACCRUED") accrued += reward.rewardKobo;
  }
  let locked = 0n;
  for (const withdrawal of withdrawals) {
    if (LOCKED_WITHDRAWAL.has(withdrawal.status)) locked += withdrawal.amountKobo;
  }
  return accrued - locked;
}

export function canWithdrawReferral(input: {
  balanceKobo: bigint;
  minKobo: bigint;
  frozen: boolean;
}): { ok: boolean; reason: string } {
  if (input.frozen) return { ok: false, reason: "frozen" };
  if (input.balanceKobo < input.minKobo) return { ok: false, reason: "below_min" };
  return { ok: true, reason: "ok" };
}

/** Treasury must cover the naira sent to the user plus the Flutterwave transfer fee. */
export function referralPayoutFitsTreasury(input: {
  availableKobo: bigint;
  amountKobo: bigint;
  flwFeeKobo: bigint;
}): boolean {
  if (input.amountKobo <= 0n || input.flwFeeKobo < 0n) return false;
  return input.availableKobo >= input.amountKobo + input.flwFeeKobo;
}
