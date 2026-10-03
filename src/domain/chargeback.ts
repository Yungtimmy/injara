import { Decimal, injBaseToHuman, koboToNgnString } from "./money.js";

/**
 * Chargeback webhook names Flutterwave actually documents.
 *
 * Verified 3 Oct 2026 against
 * https://developer.flutterwave.com/v3.0/docs/chargebacks
 * Sample events on that page: chargeback.initiated, chargeback.accepted,
 * chargeback.declined, chargeback.lost.
 *
 * The samples do NOT include chargeback.created or chargeback.updated.
 * Those names show up in a third-party AsyncAPI file, which is what the
 * old handler was matching. `won` and `reversed` are statuses in the same
 * doc's status table, but that page has no webhook sample for them.
 *
 * Routing uses the `chargeback.` prefix so a real sample, a legacy name,
 * and an undocumented status event all reach the same processor.
 */
export const DOCUMENTED_CHARGEBACK_WEBHOOK_EVENTS = [
  "chargeback.initiated",
  "chargeback.accepted",
  "chargeback.declined",
  "chargeback.lost",
] as const;

/** Legacy names kept so a mislabeled delivery is not dropped. */
export const LEGACY_CHARGEBACK_WEBHOOK_EVENTS = [
  "chargeback.created",
  "chargeback.updated",
] as const;

const TERMINAL_CHARGEBACK_STATUSES = new Set(["won", "lost", "reversed"]);
const REOPEN_STAGES = new Set(["second", "pre-arbitration"]);

const STATUS_RANK: Record<string, number> = {
  pending: 1,
  initiated: 1,
  accepted: 2,
  declined: 2,
  won: 3,
  lost: 3,
  reversed: 3,
};

/** Statuses that still need a human (or still hold funds) until won/lost/reversed. */
export const OPEN_CHARGEBACK_STATUSES = [
  "initiated",
  "pending",
  "accepted",
  "declined",
] as const;

export const FALLBACK_FLW_EMAIL = "user@injara.app";
export const SUPPORT_HANDLE = "t.me/tebasv2";

export type CardGuardAction =
  | { action: "fulfill" }
  | { action: "hold"; reason: string };

export type ChargebackAdvance = "apply" | "reopen" | "ignore";

export function outboxKindForFlwEvent(
  event: string | undefined,
  status: string | undefined | null,
): string {
  if (event === "charge.completed" && status === "successful") {
    return "process-flw-charge";
  }
  if (event === "charge.completed") {
    return "ignore-flw-charge-attempt";
  }
  if (event === "transfer.completed") {
    return "process-flw-transfer";
  }
  if (typeof event === "string" && event.startsWith("chargeback.")) {
    return "process-flw-chargeback";
  }
  return "ignore-flw-unknown";
}

export function normalizeChargebackStatus(status: string | null | undefined): string {
  return (status ?? "").trim().toLowerCase();
}

export function normalizeStage(stage: string | null | undefined): string | null {
  if (!stage) return null;
  const normalized = stage.trim().toLowerCase().replace(/\s+/g, "-");
  return normalized.length > 0 ? normalized : null;
}

export function isTerminalChargebackStatus(status: string): boolean {
  return TERMINAL_CHARGEBACK_STATUSES.has(normalizeChargebackStatus(status));
}

/** Open dispute: block send-inj and refunds. Won/lost/reversed do not. */
export function chargebackBlocksFulfillment(status: string): boolean {
  return !isTerminalChargebackStatus(status);
}

/**
 * Status only moves forward. A later stage (`second`, `pre-arbitration`)
 * re-opens the dispute even if the previous round already ended.
 */
export function chargebackStatusAdvances(
  current: { status: string; stage: string | null } | null,
  next: { status: string; stage: string | null },
): ChargebackAdvance {
  if (!current) return "apply";
  const nextStage = normalizeStage(next.stage);
  const currentStage = normalizeStage(current.stage);
  if (nextStage && REOPEN_STAGES.has(nextStage) && nextStage !== currentStage) {
    return "reopen";
  }
  const currentStatus = normalizeChargebackStatus(current.status);
  const nextStatus = normalizeChargebackStatus(next.status);
  const currentRank = STATUS_RANK[currentStatus] ?? 0;
  const nextRank = STATUS_RANK[nextStatus] ?? 0;
  if (TERMINAL_CHARGEBACK_STATUSES.has(currentStatus) && nextRank < 3) {
    return "ignore";
  }
  if (nextRank < currentRank) return "ignore";
  return "apply";
}

/**
 * Flutterwave `payment_type` / `payment_options` values are not spelled the
 * same way (`banktransfer` vs `bank_transfer`). Canonical form is what we store.
 */
export function normalizePaymentType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const compact = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!compact) return null;
  if (compact === "banktransfer" || compact === "bank_transfer") return "bank_transfer";
  return compact;
}

export function readPaymentType(...sources: unknown[]): string | null {
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    const value = (source as { payment_type?: unknown }).payment_type;
    const normalized = normalizePaymentType(value);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Methods a checkout may fulfill without a card unlock.
 * Flutterwave's charge webhook and verify body use `bank_transfer` and
 * `ussd` (`payment_options` on the link spells the transfer as
 * `banktransfer`; normalizePaymentType folds that in). Card is `card`.
 * Apple Pay and Google Pay come back as `applepay` and `googlepay`.
 * Mobile money is `mobilemoney`. None of those are bank transfer or USSD.
 */
const FULFILL_WITHOUT_CARD = new Set(["bank_transfer", "ussd"]);

/**
 * Allowlist. Bank transfer and USSD always fulfill. Card fulfills only when
 * this checkout was allowed to take a card. Anything else — Apple Pay,
 * Google Pay, mobile money, direct debit, a missing type — is held.
 */
export function decideCardGuard(args: {
  cardAllowed: boolean;
  paymentType: string | null;
}): CardGuardAction {
  if (!args.paymentType) {
    return { action: "hold", reason: "payment_type missing" };
  }
  if (FULFILL_WITHOUT_CARD.has(args.paymentType)) {
    return { action: "fulfill" };
  }
  if (args.paymentType === "card") {
    if (args.cardAllowed) return { action: "fulfill" };
    return { action: "hold", reason: "card payment on non-card order" };
  }
  return { action: "hold", reason: `payment method not allowed: ${args.paymentType}` };
}

export function hasRealEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== FALLBACK_FLW_EMAIL;
}

export interface CardOfferInput {
  cardPaymentsEnabled: boolean;
  userCardEnabled: boolean;
  frozen: boolean;
  hasRealEmail: boolean;
  overCardCap: boolean;
  defaultOptions: string;
  cardOptions: string;
}

/**
 * New users have `userCardEnabled === false`, so they only see the default
 * list (bank transfer and USSD). Card is added only when the master switch
 * is on, an admin has unlocked the user, they are not frozen, they have a
 * real email, and they are inside the post-unlock card cap.
 */
export function decideCardOffer(input: CardOfferInput): {
  cardAllowed: boolean;
  paymentOptions: string;
} {
  const cardAllowed =
    input.cardPaymentsEnabled &&
    input.userCardEnabled &&
    !input.frozen &&
    input.hasRealEmail &&
    !input.overCardCap;
  return {
    cardAllowed,
    paymentOptions: cardAllowed ? input.cardOptions : input.defaultOptions,
  };
}

/**
 * Paid card buys count toward the daily cap, and so do card checkouts that
 * are still open. Counting only paymentType=card let someone open several
 * card links before any of them was marked paid.
 */
export function countsTowardCardCap(order: {
  paymentType: string | null;
  cardAllowed: boolean;
  status: string;
}): boolean {
  if (order.status === "CANCELLED" || order.status === "EXPIRED") return false;
  if (order.paymentType === "card") return true;
  return (
    order.cardAllowed &&
    !order.paymentType &&
    (order.status === "AWAITING_PAYMENT" || order.status === "PAYMENT_RECEIVED")
  );
}

export function cardDailyCapReached(args: {
  cardEnabledAt: Date | null;
  now: Date;
  windowDays: number;
  todayCardCount: number;
  todayCardKobo: bigint;
  nextPayableKobo: bigint;
  maxCount: number;
  maxKobo: bigint;
}): boolean {
  if (!args.cardEnabledAt) return false;
  const ageMs = args.now.getTime() - args.cardEnabledAt.getTime();
  if (ageMs > args.windowDays * 86_400_000) return false;
  if (args.todayCardCount >= args.maxCount) return true;
  if (args.todayCardKobo + args.nextPayableKobo > args.maxKobo) return true;
  return false;
}

export interface CardHoldOrder {
  injAmountBase: string;
  completedAt: Date;
}

/**
 * Card-funded INJ stays on hold for `holdHours` after completion.
 * The shorter trusted window starts once the user has been unlocked for
 * `trustedAfterDays` or has more than `trustedAfterOrders` completed card buys.
 * A zero hour setting turns that window off.
 */
export function heldCardInj(args: {
  now: Date;
  cardEnabledAt: Date | null;
  completedCardOrders: CardHoldOrder[];
  holdHours: number;
  holdHoursTrusted: number;
  trustedAfterDays: number;
  trustedAfterOrders: number;
}): { heldBase: bigint; unlocksAt: Date | null } {
  const daysSinceUnlock = args.cardEnabledAt
    ? (args.now.getTime() - args.cardEnabledAt.getTime()) / 86_400_000
    : 0;
  const trusted =
    daysSinceUnlock >= args.trustedAfterDays ||
    args.completedCardOrders.length > args.trustedAfterOrders;
  const hours = trusted ? args.holdHoursTrusted : args.holdHours;
  if (hours <= 0) return { heldBase: 0n, unlocksAt: null };

  const windowMs = hours * 3_600_000;
  let heldBase = 0n;
  let unlocksAt: Date | null = null;
  for (const order of args.completedCardOrders) {
    const unlockAt = new Date(order.completedAt.getTime() + windowMs);
    if (unlockAt.getTime() > args.now.getTime()) {
      heldBase += BigInt(order.injAmountBase);
      if (!unlocksAt || unlockAt.getTime() > unlocksAt.getTime()) {
        unlocksAt = unlockAt;
      }
    }
  }
  return { heldBase, unlocksAt };
}

export function formatAvailableLine(args: {
  balanceBase: string;
  heldBase: bigint;
  unlocksAt: Date | null;
}): string {
  const balance = BigInt(args.balanceBase);
  const held = args.heldBase > 0n ? args.heldBase : 0n;
  const available = balance > held ? balance - held : 0n;
  if (held === 0n) {
    return `Available: ${injBaseToHuman(available.toString())} INJ`;
  }
  const when = args.unlocksAt ? formatWat(args.unlocksAt) : "the hold ends";
  return `Available: ${injBaseToHuman(available.toString())} INJ · On hold: ${injBaseToHuman(held.toString())} INJ (unlocks ${when})`;
}

export function formatWat(date: Date): string {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return `${formatted} WAT`;
}

export function formatRemaining(ms: number): string {
  if (ms <= 0) return "overdue";
  const mins = Math.floor(ms / 60_000);
  const hours = Math.floor(mins / 60);
  const minutes = mins % 60;
  if (hours <= 0) return `in ${minutes}m`;
  return `in ${hours}h${minutes}m`;
}

export type DeadlinePageLevel = "30m" | "2h" | "50";

/** Re-page once under half the window, again under 2h, and LAST CALL under 30 min. */
export function deadlinePageLevel(args: {
  now: Date;
  dueAt: Date;
  openedAt: Date;
}): DeadlinePageLevel | null {
  const remaining = args.dueAt.getTime() - args.now.getTime();
  if (remaining <= 30 * 60_000) return "30m";
  if (remaining <= 2 * 3_600_000) return "2h";
  const windowMs = args.dueAt.getTime() - args.openedAt.getTime();
  if (windowMs > 0 && remaining <= windowMs * 0.5) return "50";
  return null;
}

export function chargebackUserOpenedMessage(publicId: string, amountKobo: bigint): string {
  return [
    `⚠️ Payment dispute on order ${publicId} (₦${koboToNgnString(amountKobo)}). Your bank told us you disputed this payment. While we review it, buying, selling and withdrawing are paused on your account.`,
    "• If you didn't mean to dispute it, ask your bank to withdraw the dispute, then message support.",
    "• If your card was used without your permission, tell support.",
    `Support: ${SUPPORT_HANDLE}`,
  ].join("\n");
}

export function freezeUserMessage(publicId: string | null): string {
  const ref = publicId ?? "a recent payment";
  return `Your account is paused because of a payment dispute on ${ref}. Contact support: ${SUPPORT_HANDLE}`;
}

export function chargebackUserOutcomeMessage(
  status: string,
  publicId: string | null,
): string | null {
  const normalized = normalizeChargebackStatus(status);
  const ref = publicId ? ` on ${publicId}` : "";
  if (normalized === "lost") {
    return `Your account remains closed${publicId ? ` after the dispute${ref}` : ""}. Contact support: ${SUPPORT_HANDLE}`;
  }
  if (normalized === "won" || normalized === "reversed") {
    return `The payment dispute${ref} was closed in your favour. Buying, selling and withdrawing stay paused until support restores your account. Support: ${SUPPORT_HANDLE}`;
  }
  return null;
}

export const NO_CARD_PAYMENT_NOTE =
  "Pay by bank transfer or USSD. Card payments become available once your account is verified by our team.";

export function cardEnabledUserMessage(holdHours: number): string {
  const lines = ["✅ Card payments are now enabled on your Injara account."];
  if (holdHours > 0) {
    lines.push(`INJ bought by card can be withdrawn or sold after ${holdHours}h.`);
  }
  return lines.join("\n");
}

export const CARD_REVOKED_USER_MESSAGE =
  "Card payments are no longer available on your account. Bank transfer and USSD still work.";

export function parseChargebackAmountKobo(amount: unknown): bigint | null {
  try {
    if (typeof amount === "bigint") return amount;
    if (typeof amount !== "number" && typeof amount !== "string") return null;
    const raw = typeof amount === "number" ? amount : amount.trim().replace(/,/g, "");
    if (raw === "") return null;
    const kobo = new Decimal(raw).mul(100);
    if (kobo.isNeg() || !kobo.isFinite()) return null;
    return BigInt(kobo.toFixed(0));
  } catch {
    return null;
  }
}

export function publicIdFromFlagDetail(detail: string): string | null {
  const match = /order=([A-Za-z0-9-]+)/.exec(detail);
  return match?.[1] ?? null;
}

/** Pre-send: INJ has not left the treasury reservation yet. */
export function isPreSendBuyStatus(status: string): boolean {
  return status === "PAYMENT_CONFIRMED" || status === "SEND_FAILED" || status === "MANUAL_REVIEW";
}
