import {
  OUTBOX_MAX_ATTEMPTS,
  PAYOUT_AMBIGUOUS_WAIT_MS,
  PAYOUT_RETRY_SUFFIX_CAP,
} from "../config/constants.js";

export type PayoutErrorClass = "definitive" | "ambiguous";

export interface RetryJobView {
  id: string;
  attempts: number;
  processedAt: Date | null;
  lockedAt: Date | null;
  lastError: string | null;
  deadLetteredAt: Date | null;
  runAfter: Date;
}

export interface RetryPayoutView {
  status: string;
  flutterwaveId: string | null;
  flutterwaveReference: string;
  previousReferences: string[];
  retryCount: number;
}

export type LocalRetryDecision =
  | {
      ok: true;
      newReference: string;
      errorClass: PayoutErrorClass;
    }
  | {
      ok: false;
      reason:
        | "not_sell"
        | "order_status"
        | "no_payout"
        | "at_flw"
        | "flw_failed"
        | "payout_state"
        | "cap"
        | "locked"
        | "auto_retrying"
        | "ambiguous_wait";
      display: string;
    };

export function orderIdFromJobPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const value = (payload as { orderId?: unknown }).orderId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Current reference plus every reference already sent, oldest first, de-duplicated. */
export function referencesEverSent(payout: {
  flutterwaveReference: string;
  previousReferences?: string[] | null;
}): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const ref of [...(payout.previousReferences ?? []), payout.flutterwaveReference]) {
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs;
}

/**
 * Next admin-retry reference. Original `injara_po_sell_...` becomes
 * `..._r2`. Further retries increment the suffix, skipping any reference
 * already used. Returns null once the suffix would pass `_r5`.
 */
export function nextPayoutReference(
  current: string,
  previous: string[] = [],
): string | null {
  const match = current.match(/^(.*)_r(\d+)$/);
  const base = match?.[1] ?? current;
  let n = match ? Number(match[2]) + 1 : 2;
  if (!Number.isInteger(n) || n < 2) return null;
  const taken = new Set([current, ...previous]);
  while (taken.has(`${base}_r${n}`)) n += 1;
  if (n > PAYOUT_RETRY_SUFFIX_CAP) return null;
  return `${base}_r${n}`;
}

function isTransientPayoutError(msg: string): boolean {
  if (msg.includes("couldn't confirm") || msg.includes("could not confirm") || msg.includes("not sending")) {
    return true;
  }
  return (
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("abort") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("fetch failed") ||
    msg.includes("socket") ||
    msg.includes("network") ||
    msg.includes("non-json") ||
    msg.includes("unexpected token") ||
    msg.includes("internal server error") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("gateway timeout") ||
    /\b5\d\d\b/.test(msg) ||
    /\b408\b/.test(msg) ||
    /\b429\b/.test(msg)
  );
}

/** Application refusals where Flutterwave answered and did not create a transfer. */
function isDefinitivePayoutRefusal(msg: string): boolean {
  if (
    msg.includes("contact your account administrator") ||
    msg.includes("insufficient balance") ||
    msg.includes("insufficient funds") ||
    msg.includes("invalid account") ||
    msg.includes("account number is invalid")
  ) {
    return true;
  }
  // A transfer request rejected with a client status. 408/429 are transient
  // and already handled above. A lookup we could not finish is also above.
  return /\bhttp\s+4\d\d\b/.test(msg);
}

/**
 * Definitive: a known Flutterwave refusal, so no transfer was created
 * (today's "contact your account administrator", insufficient balance, invalid account).
 * Ambiguous: timeout, network, 5xx, non-JSON, or anything else we don't recognise.
 * A bare `status: error` or `FLW transfer failed` is not enough — a 500 uses those too.
 */
export function classifyPayoutLastError(lastError: string | null | undefined): PayoutErrorClass {
  const msg = (lastError ?? "").toLowerCase();
  if (!msg) return "ambiguous";
  if (isTransientPayoutError(msg)) return "ambiguous";
  if (isDefinitivePayoutRefusal(msg)) return "definitive";
  return "ambiguous";
}

export function formatWat(date: Date): string {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return `${formatted} WAT`;
}

export function formatStuckAge(from: Date, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h${String(mins % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

/**
 * Local eligibility for the Retry button. Does not talk to Flutterwave.
 * A button is offered only when the payout is still PENDING with no
 * transfer id, the job is not live, and we can still mint a fresh reference.
 */
export function localRetryEligibility(args: {
  orderType: string;
  orderStatus: string;
  payout: RetryPayoutView | null;
  job: RetryJobView | null;
  now?: Date;
}): LocalRetryDecision {
  if (args.orderType !== "SELL") {
    return { ok: false, reason: "not_sell", display: "Not a sell order" };
  }
  if (args.orderStatus !== "PAYOUT_PENDING" && args.orderStatus !== "PAYOUT_PROCESSING") {
    return { ok: false, reason: "order_status", display: `Order is ${args.orderStatus}` };
  }
  if (!args.payout) {
    return { ok: false, reason: "no_payout", display: "Never reached Flutterwave" };
  }
  if (args.payout.flutterwaveId && args.payout.status === "PENDING") {
    return { ok: false, reason: "at_flw", display: "At Flutterwave, waiting" };
  }
  if (args.payout.status === "FAILED") {
    return { ok: false, reason: "flw_failed", display: "Flutterwave rejected" };
  }
  if (args.payout.status !== "PENDING" || args.payout.flutterwaveId) {
    return {
      ok: false,
      reason: "payout_state",
      display: `Payout ${args.payout.status}`,
    };
  }
  if (args.payout.retryCount >= PAYOUT_RETRY_SUFFIX_CAP) {
    return { ok: false, reason: "cap", display: "Escalate: contact Flutterwave support" };
  }
  const newReference = nextPayoutReference(
    args.payout.flutterwaveReference,
    args.payout.previousReferences,
  );
  if (!newReference) {
    return { ok: false, reason: "cap", display: "Escalate: contact Flutterwave support" };
  }

  const job = args.job;
  if (job?.lockedAt) {
    return { ok: false, reason: "locked", display: "In progress" };
  }
  if (job && !job.processedAt && job.attempts < OUTBOX_MAX_ATTEMPTS) {
    return {
      ok: false,
      reason: "auto_retrying",
      display: `Auto-retrying (${job.attempts}/${OUTBOX_MAX_ATTEMPTS}), next try ${formatWat(job.runAfter)}`,
    };
  }

  const errorClass = classifyPayoutLastError(job?.lastError);
  if (errorClass === "ambiguous") {
    const now = args.now ?? new Date();
    const deadAt = job?.deadLetteredAt;
    if (!deadAt || now.getTime() - deadAt.getTime() < PAYOUT_AMBIGUOUS_WAIT_MS) {
      return {
        ok: false,
        reason: "ambiguous_wait",
        display: deadAt
          ? `Ambiguous failure: wait until ${formatWat(new Date(deadAt.getTime() + PAYOUT_AMBIGUOUS_WAIT_MS))} before retrying`
          : "Ambiguous failure and the give-up time is unknown. Retry stays blocked.",
      };
    }
  }

  return { ok: true, newReference, errorClass };
}

export function canRequeueWithoutPayout(args: {
  orderType: string;
  orderStatus: string;
  payout: RetryPayoutView | null;
  job: RetryJobView | null;
}): boolean {
  if (args.orderType !== "SELL") return false;
  if (args.payout) return false;
  if (args.orderStatus !== "PAYOUT_PENDING" && args.orderStatus !== "PAYOUT_PROCESSING" && args.orderStatus !== "DEPOSIT_CONFIRMED") {
    return false;
  }
  const job = args.job;
  if (!job || job.lockedAt) return false;
  return job.processedAt == null && job.attempts >= OUTBOX_MAX_ATTEMPTS;
}

/** Statuses where /release cancels money the customer is already owed. */
export const SELL_RELEASE_FORCE_STATUSES = [
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
  "PAYOUT_FAILED",
] as const;

export function releaseRequiresForce(orderType: string, status: string): boolean {
  return (
    orderType === "SELL" &&
    (SELL_RELEASE_FORCE_STATUSES as readonly string[]).includes(status)
  );
}

export function parseReleaseCommand(
  arg: string,
):
  | { kind: "usage" }
  | { kind: "confirm"; force: boolean }
  | { kind: "plan"; publicId: string } {
  const trimmed = arg.trim();
  if (!trimmed) return { kind: "usage" };
  const lower = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (lower === "confirm" || lower === "confirm force") {
    return { kind: "confirm", force: lower.includes("force") };
  }
  return { kind: "plan", publicId: trimmed };
}

export function sellPayoutReleaseWarning(amountHuman: string): string {
  return [
    `⛔ This customer has already sent INJ and is owed NGN ${amountHuman}.`,
    "Releasing CANCELS their payout and they lose their INJ.",
    "Use Admin → Stuck Payouts → Retry payout instead.",
    "Only release if you are refunding their INJ.",
  ].join(" ");
}
