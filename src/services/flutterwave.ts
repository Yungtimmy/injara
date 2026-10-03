import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";
import { flwFetch, type FlwHttpResponse } from "./flw-proxy.js";

const log = childLogger({ service: "flutterwave" });

const FLW_BASE = "https://api.flutterwave.com/v3";

function headers(): Record<string, string> {
  const env = getEnv();
  return {
    Authorization: `Bearer ${env.FLW_SECRET_KEY}`,
    "Content-Type": "application/json",
  };
}

export interface FlwPaymentLink {
  link: string;
  id: string;
}

/**
 * Flutterwave's legacy hosted-pay config store corrupts when a customer name
 * contains an astral-plane character (emoji / any code point above U+FFFF, sent
 * as a UTF-16 surrogate pair). The checkout page then fetches the config and
 * gets `{status:"error"}`, which it renders as "Whoops! This link has expired."
 * — the link looks instantly dead even though it was just created. Strip
 * anything outside the Basic Multilingual Plane (and any lone surrogate) so the
 * name stays a well-formed BMP string. Returns undefined when nothing remains.
 */
export function sanitizeCustomerName(name?: string): string | undefined {
  if (!name) return undefined;
  const cleaned = [...name]
    .filter((ch) => {
      const cp = ch.codePointAt(0)!;
      return cp <= 0xffff && !(cp >= 0xd800 && cp <= 0xdfff);
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export async function createPaymentLink(args: {
  txRef: string;
  amount: string;
  currency?: string;
  redirectUrl: string;
  customer: { email: string; name?: string };
  customizations: { title: string; description: string };
  meta?: Record<string, unknown>;
  sessionDuration?: number;
  /**
   * Comma + space separated Flutterwave list. Required so a caller cannot
   * silently fall back to offering card.
   */
  paymentOptions: string;
}): Promise<FlwPaymentLink> {
  const payload = {
    tx_ref: args.txRef,
    amount: args.amount,
    currency: args.currency ?? "NGN",
    redirect_url: args.redirectUrl,
    payment_options: args.paymentOptions,
    customer: {
      ...args.customer,
      name: sanitizeCustomerName(args.customer.name),
    },
    customizations: args.customizations,
    meta: args.meta ?? {},
    configurations: {
      session_duration: args.sessionDuration ?? 45,
      max_retry_attempt: 5,
    },
  };

  log.info({ txRef: args.txRef, amount: args.amount }, "Creating FLW payment link");

  const response = await flwFetch(`${FLW_BASE}/payments`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });

  const data = (await response.json()) as {
    status: string;
    data: { link: string; id: string };
  };

  if (data.status !== "success" || !data.data?.link) {
    throw new Error(`FLW create payment failed: ${JSON.stringify(data)}`);
  }

  log.info({ txRef: args.txRef, flwId: data.data.id }, "FLW payment link created");
  return { link: data.data.link, id: data.data.id };
}

export interface FlwVerifyResponse {
  status: string;
  data: {
    id: number;
    status: string;
    currency: string;
    amount: string;
    charged_amount: string;
    tx_ref: string;
    flw_ref?: string;
    payment_type?: string;
    customer: { email: string };
    card?: {
      first_6digits?: string;
      last_4digits?: string;
      expiry?: string;
      type?: string;
      issuer?: string;
    };
    ip?: string;
    device_fingerprint?: string;
    processor_response?: string;
  };
}

export async function verifyTransaction(id: number): Promise<FlwVerifyResponse> {
  const response = await flwFetch(`${FLW_BASE}/transactions/${id}/verify`, {
    headers: headers(),
    signal: AbortSignal.timeout(10_000),
  });
  return (await response.json()) as FlwVerifyResponse;
}

export async function verifyByReference(
  txRef: string,
): Promise<FlwVerifyResponse> {
  const response = await flwFetch(
    `${FLW_BASE}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
    {
      headers: headers(),
      signal: AbortSignal.timeout(10_000),
    },
  );
  return (await response.json()) as FlwVerifyResponse;
}

export interface FlwAccountResolve {
  status: string;
  message?: string;
  data: {
    account_number: string;
    account_name: string;
    bank_code: string;
  };
}

export async function resolveAccount(
  bankCode: string,
  accountNumber: string,
): Promise<FlwAccountResolve> {
  const response = await flwFetch(`${FLW_BASE}/accounts/resolve`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode }),
    signal: AbortSignal.timeout(10_000),
  });

  const text = await response.text();
  let data: FlwAccountResolve;
  try {
    data = JSON.parse(text);
  } catch {
    log.error({ status: response.status, body: text.slice(0, 200) }, "FLW resolve account: non-JSON response");
    throw new Error(`FLW API error: ${response.status} - ${text.slice(0, 200)}`);
  }

  if (!response.ok || data.status !== "success") {
    log.error({ status: response.status, data }, "FLW resolve account failed");
    throw new Error(data.message || `FLW resolve failed: ${response.status}`);
  }

  return data;
}

/**
 * Live NGN wallet balance from Flutterwave, in kobo.
 * Current live API returns `available_balance` / `ledger_balance` in the
 * major unit (naira); some docs/versions use `balance`. Uses the AVAILABLE
 * balance (spendable now) since it backs payouts. Multiply by 100 for kobo.
 */
export async function getNgnBalanceKobo(): Promise<bigint> {
  const response = await flwFetch(`${FLW_BASE}/balances/NGN`, {
    headers: headers(),
    signal: AbortSignal.timeout(10_000),
  });

  const text = await response.text();
  let data: {
    status: string;
    message?: string;
    data?: { available_balance?: number | string; ledger_balance?: number | string; balance?: number | string; currency?: string };
  };
  try {
    data = JSON.parse(text);
  } catch {
    log.error({ status: response.status, body: text.slice(0, 200) }, "FLW get balance: non-JSON response");
    throw new Error(`FLW API error: ${response.status} - ${text.slice(0, 200)}`);
  }

  if (!response.ok || data.status !== "success") {
    log.error({ status: response.status, data }, "FLW get balance failed");
    throw new Error(data.message || `FLW get balance failed: ${response.status}`);
  }

  const raw = data.data?.available_balance ?? data.data?.balance;
  if (raw === undefined) {
    log.error({ data: data.data }, "FLW balance response missing balance field");
    throw new Error("FLW balance response missing balance field");
  }

  const balanceNgn = Number(raw);
  if (!Number.isFinite(balanceNgn) || balanceNgn < 0) {
    throw new Error(`FLW returned invalid NGN balance: ${raw}`);
  }
  // FLW reports naira (may carry decimals); floor to whole kobo.
  return BigInt(Math.floor(balanceNgn * 100));
}

export interface FlwBank {
  id: number;
  code: string;
  name: string;
}

export async function listBanksNG(): Promise<FlwBank[]> {
  const response = await flwFetch(`${FLW_BASE}/banks/NG`, {
    headers: headers(),
    signal: AbortSignal.timeout(10_000),
  });

  const text = await response.text();
  let data: { status: string; message?: string; data: FlwBank[] };
  try {
    data = JSON.parse(text);
  } catch {
    log.error({ status: response.status, body: text.slice(0, 200) }, "FLW list banks: non-JSON response");
    throw new Error(`FLW API error: ${response.status} - ${text.slice(0, 200)}`);
  }

  if (!response.ok || data.status !== "success") {
    log.error({ status: response.status, data }, "FLW list banks failed");
    throw new Error(data.message || `FLW list banks failed: ${response.status}`);
  }

  log.debug({ count: data.data?.length, sample: data.data?.slice(0, 3) }, "FLW banks list");
  return data.data ?? [];
}

export interface FlwTransfer {
  id: number;
  reference: string;
  status: string;
  complete_message?: string;
}

export type TransferLookup =
  | { result: "found"; transfers: FlwTransfer[] }
  | { result: "none" }
  | { result: "error"; reason: string };

interface FlwPageInfo {
  total?: unknown;
  current_page?: unknown;
  total_pages?: unknown;
}

interface FlwTransferListBody {
  status?: string;
  message?: string;
  data?: unknown;
  meta?: FlwPageInfo & { page_info?: FlwPageInfo };
  page_info?: FlwPageInfo;
}

function finitePageNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * A definite answer is one complete page. Flutterwave paginates this list,
 * so a later page can hold the transfer we would otherwise call "not sent".
 */
function incompleteTransferListReason(body: FlwTransferListBody, rowCount: number): string | null {
  const nested = body.meta?.page_info;
  const top = body.page_info;
  const totalPages = finitePageNumber(nested?.total_pages ?? top?.total_pages ?? body.meta?.total_pages);
  const currentPage = finitePageNumber(nested?.current_page ?? top?.current_page ?? body.meta?.current_page);
  const total = finitePageNumber(nested?.total ?? top?.total ?? body.meta?.total);

  if (totalPages != null && totalPages > 1) {
    return `transfer list has ${totalPages} pages`;
  }
  if (currentPage != null && currentPage > 1) {
    return `transfer list is page ${currentPage}, not a complete list`;
  }
  if (total != null && total > rowCount) {
    return `transfer list total ${total} exceeds ${rowCount} returned rows`;
  }
  return null;
}

function transferRowReference(row: unknown): string | null {
  if (!row || typeof row !== "object") return null;
  const reference = (row as { reference?: unknown }).reference;
  if (typeof reference !== "string") return null;
  const trimmed = reference.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Strict "was this reference already sent?" check.
 * "No transfer" counts only for HTTP 200 with status "success" and an empty list.
 * Timeouts, non-JSON, non-200, and any other body are errors — callers must
 * not treat those as permission to send money.
 * A list that spans more than one page, or a row with no reference, is also
 * unknown: we cannot tell whether this payout's transfer is in the part we
 * did not see.
 */
export async function lookupTransfersStrict(reference: string): Promise<TransferLookup> {
  let response: FlwHttpResponse;
  try {
    response = await flwFetch(
      `${FLW_BASE}/transfers?reference=${encodeURIComponent(reference)}`,
      {
        headers: headers(),
        signal: AbortSignal.timeout(10_000),
      },
    );
  } catch (err) {
    return { result: "error", reason: (err as Error).message || "request failed" };
  }

  if (!response.ok || response.status !== 200) {
    return { result: "error", reason: `HTTP ${response.status}` };
  }

  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    return { result: "error", reason: (err as Error).message || "empty body" };
  }

  let data: FlwTransferListBody;
  try {
    data = JSON.parse(text) as FlwTransferListBody;
  } catch {
    return { result: "error", reason: "non-JSON" };
  }

  if (data.status !== "success") {
    return { result: "error", reason: data.message || `status ${data.status ?? "missing"}` };
  }
  if (!Array.isArray(data.data)) {
    return { result: "error", reason: "missing data list" };
  }

  const incomplete = incompleteTransferListReason(data, data.data.length);
  if (incomplete) return { result: "error", reason: incomplete };

  const rows: FlwTransfer[] = [];
  for (const row of data.data) {
    const rowReference = transferRowReference(row);
    if (!rowReference) {
      return { result: "error", reason: "transfer row missing reference" };
    }
    const transfer = row as FlwTransfer;
    rows.push({ ...transfer, reference: rowReference });
  }

  // Flutterwave's reference filter is not a guarantee. A prefix or a loose
  // match can return someone else's transfer, or this payout's other
  // reference. Only an exact reference is this lookup's transfer.
  const exact = rows.filter((transfer) => transfer.reference === reference);
  if (exact.length === 0) return { result: "none" };
  return { result: "found", transfers: exact };
}

export async function initiateTransfer(args: {
  bankCode: string;
  accountNumber: string;
  amount: string;
  currency?: string;
  narration: string;
  reference: string;
  debitCurrency?: string;
}): Promise<FlwTransfer> {
  const payload = {
    account_bank: args.bankCode,
    account_number: args.accountNumber,
    amount: args.amount,
    currency: args.currency ?? "NGN",
    narration: args.narration,
    reference: args.reference,
    debit_currency: args.debitCurrency ?? "NGN",
  };

  log.info({ reference: args.reference, amount: args.amount }, "Initiating FLW transfer");

  const response = await flwFetch(`${FLW_BASE}/transfers`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });

  const data = (await response.json()) as {
    status: string;
    message: string;
    data: FlwTransfer;
  };

  if (data.status === "error" && data.message?.includes("Duplicate reference")) {
    const existing = await lookupTransfersStrict(args.reference);
    if (existing.result === "found") return existing.transfers[0]!;
    const detail = existing.result === "error" ? existing.reason : "empty list";
    throw new Error(
      `FLW duplicate reference but transfer lookup was ${existing.result} (${detail}) for ${args.reference}`,
    );
  }

  if (data.status !== "success") {
    throw new Error(`FLW transfer failed: ${JSON.stringify(data)}`);
  }

  return data.data;
}

export async function getTransferById(id: number): Promise<FlwTransfer> {
  const response = await flwFetch(`${FLW_BASE}/transfers/${id}`, {
    headers: headers(),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json()) as {
    status: string;
    data: FlwTransfer;
  };
  return data.data;
}

export async function getTransferByReference(
  reference: string,
): Promise<FlwTransfer> {
  const response = await flwFetch(
    `${FLW_BASE}/transfers?reference=${encodeURIComponent(reference)}`,
    {
      headers: headers(),
      signal: AbortSignal.timeout(10_000),
    },
  );
  const data = (await response.json()) as {
    status: string;
    data: FlwTransfer[];
  };
  return data.data?.[0] as FlwTransfer;
}

export async function refundCharge(flwTransactionId: number): Promise<void> {
  const response = await flwFetch(`${FLW_BASE}/transactions/${flwTransactionId}/refund`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ amount: 0 }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json()) as { status: string };
  if (data.status !== "success") {
    throw new Error(`FLW refund failed: ${JSON.stringify(data)}`);
  }
}

export interface FlwChargeback {
  id: number | string;
  amount: number | string;
  flw_ref?: string;
  status: string;
  stage?: string;
  comment?: string;
  due_date?: string;
  type?: string;
  created_at?: string;
  transaction_id?: number | string;
  tx_ref?: string;
  meta?: unknown;
  account_id?: number;
}

export async function listChargebacks(
  query: Record<string, string>,
): Promise<{ data: FlwChargeback[]; totalPages: number }> {
  const qs = new URLSearchParams(query).toString();
  const response = await flwFetch(`${FLW_BASE}/chargebacks?${qs}`, {
    headers: headers(),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let body: {
    status?: string;
    message?: string;
    data?: FlwChargeback[];
    meta?: { page_info?: { total_pages?: number } };
  };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`FLW chargebacks: non-JSON ${response.status}`);
  }
  if (!response.ok || body.status !== "success") {
    throw new Error(body.message || `FLW chargebacks failed: ${response.status}`);
  }
  const totalPages = body.meta?.page_info?.total_pages ?? 1;
  return { data: body.data ?? [], totalPages };
}

export class ChargebackLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChargebackLookupError";
  }
}

/**
 * One list row that is exactly the chargeback we asked for.
 * Zero hits or more than one hit is not a match. Never the first row.
 */
export function selectExactChargeback(
  rows: FlwChargeback[],
  hint: { id?: string; flwRef?: string },
): FlwChargeback | null {
  const id = hint.id?.trim() || undefined;
  const flwRef = hint.flwRef?.trim() || undefined;
  if (!id && !flwRef) return null;
  const hits = rows.filter((row) => {
    if (id && String(row.id) !== id) return false;
    if (flwRef && row.flw_ref !== flwRef) return false;
    return true;
  });
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * Re-fetch one chargeback. The list endpoint is the documented way to read
 * `tx_ref` and `transaction_id`, which the webhook does not include.
 * The row's id and flw_ref must equal the hint. A list that does not
 * contain that row is a miss, not permission to use another dispute.
 */
export async function fetchChargeback(hint: {
  id?: string;
  flwRef?: string;
}): Promise<FlwChargeback> {
  const id = hint.id?.trim() || undefined;
  const flwRef = hint.flwRef?.trim() || undefined;
  if (!id && !flwRef) {
    throw new ChargebackLookupError("FLW chargeback lookup needs an id or flw_ref");
  }
  if (flwRef) {
    const page = await listChargebacks({ flw_ref: flwRef });
    const hit = selectExactChargeback(page.data, { id, flwRef });
    if (hit) return hit;
  }
  if (id) {
    const page = await listChargebacks({ id });
    const hit = selectExactChargeback(page.data, { id, flwRef });
    if (hit) return hit;
  }
  throw new ChargebackLookupError(
    `FLW chargeback not found as an exact match (id=${id ?? "-"} flw_ref=${flwRef ?? "-"})`,
  );
}

export async function respondToChargeback(
  flwId: string,
  body: { action: "accept" | "decline"; comment: string; prooflink?: string },
): Promise<FlwChargeback> {
  // Accept and decline move money (the accept refunds from the Flutterwave
  // balance). `proxy: "required"` keeps this PUT on the whitelisted proxy
  // after FLW_PROXY_SCOPE=transfers, which would otherwise send
  // /v3/chargebacks direct. See flw-proxy.ts.
  const response = await flwFetch(`${FLW_BASE}/chargebacks/${encodeURIComponent(flwId)}`, {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
    proxy: "required",
  });
  const text = await response.text();
  let data: { status?: string; message?: string; data?: FlwChargeback };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`FLW chargeback response: non-JSON ${response.status}`);
  }
  if (!response.ok || data.status !== "success" || !data.data) {
    throw new Error(data.message || `FLW chargeback ${body.action} failed: ${response.status}`);
  }
  return data.data;
}

export async function disablePaymentLink(link: string): Promise<void> {
  try {
    await flwFetch(`${FLW_BASE}/payments/link/disable`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ link }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    log.warn({ err }, "Failed to disable FLW payment link (non-fatal)");
  }
}
