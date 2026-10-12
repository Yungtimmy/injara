import { Decimal } from "decimal.js";

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_EVEN });

export { Decimal };
export const INJ_DECIMALS = 18;
export const INJ_DENOM = "inj";
export const KOBO_PER_NGN = 100n;

export type InjBase = string;
export type NgnKobo = bigint;

export function injHumanToBase(human: string): InjBase {
  const d = new Decimal(human);
  if (d.isNeg()) throw new Error("INJ amount cannot be negative");
  if (d.decimalPlaces() > 8) throw new Error("INJ amount has too many decimal places");
  const factor = new Decimal(10).pow(INJ_DECIMALS);
  const base = d.mul(factor);
  if (!base.isInteger()) throw new Error("INJ base conversion resulted in non-integer");
  return base.toFixed();
}

export function injBaseToHuman(base: InjBase, dp = 6): string {
  const factor = new Decimal(10).pow(INJ_DECIMALS);
  const human = new Decimal(base).div(factor);
  return human.toFixed(dp).replace(/\.?0+$/, "");
}

export function ngnHumanToKobo(human: string): NgnKobo {
  const d = new Decimal(human);
  if (d.isNeg()) throw new Error("NGN amount cannot be negative");
  if (d.decimalPlaces() > 2) throw new Error("NGN amount has too many decimal places");
  const kobo = d.mul(100);
  if (!kobo.isInteger()) throw new Error("NGN kobo conversion resulted in non-integer");
  return BigInt(kobo.toFixed());
}

export function koboToNgnString(kobo: NgnKobo): string {
  const s = kobo.toString();
  const len = s.length;
  if (len <= 2) {
    return "0." + s.padStart(2, "0");
  }
  return s.slice(0, len - 2) + "." + s.slice(len - 2);
}

export function priceToDecimal(raw: string | Decimal): Decimal {
  if (typeof raw === "number") throw new Error("IEEE-754 forbidden for money");
  return new Decimal(raw);
}

export function buyPayableKobo(
  injHuman: string,
  injNgn: string,
  feeBps: number,
): { gross: NgnKobo; fee: NgnKobo; payable: NgnKobo } {
  const grossDec = new Decimal(injHuman).mul(injNgn).mul(100);
  const gross = BigInt(grossDec.toFixed(0, Decimal.ROUND_CEIL));
  const fee = (gross * BigInt(feeBps) + 9999n) / 10000n;
  return { gross, fee, payable: gross + fee };
}

export function sellPayoutKobo(
  injHuman: string,
  injNgn: string,
  feeBps: number,
  flwFee: NgnKobo,
): { gross: NgnKobo; fee: NgnKobo; payout: NgnKobo } {
  const grossDec = new Decimal(injHuman).mul(injNgn).mul(100);
  const gross = BigInt(grossDec.toFixed(0, Decimal.ROUND_FLOOR));
  const fee = (gross * BigInt(feeBps) + 9999n) / 10000n;
  const payout = gross - fee - flwFee;
  if (payout <= 0n) throw new Error("payout non-positive");
  return { gross, fee, payout };
}

/**
 * NGN a SELL order pays the user: gross (ngnAmountKobo) minus the platform fee
 * and the Flutterwave transfer fee. Mirrors `sellPayoutKobo` for callers that
 * only have a persisted order row. For SELL, ngnAmountKobo is the gross value.
 */
export function sellPayoutFromOrder(
  order: { ngnAmountKobo: bigint | string; feeKobo: bigint | string },
  flwFeeKobo: NgnKobo,
): NgnKobo {
  return BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo) - flwFeeKobo;
}

/**
 * Saved Flutterwave wallet after a successful payout. The debit is the amount
 * sent to the user plus the transfer fee Flutterwave keeps. Never negative:
 * a stale cache can already be below the debit, and the next balance sync
 * replaces this figure.
 */
export function savedNgnBalanceAfterPayout(
  currentKobo: bigint,
  payoutKobo: bigint,
  flwFeeKobo: bigint,
): bigint {
  const current = currentKobo > 0n ? currentKobo : 0n;
  const debit = payoutKobo + flwFeeKobo;
  if (debit <= 0n) return current;
  return current > debit ? current - debit : 0n;
}

export function flwAmountToKobo(amount: string | number): NgnKobo {
  const s = typeof amount === "number" ? new Decimal(amount).toFixed(2) : amount;
  return ngnHumanToKobo(s);
}

/**
 * Authoritative check that a FLW verification result is a successful,
 * exact-amount NGN charge for the given BUY order (design K20).
 *
 * For a BUY order `order.ngnAmountKobo` is the total NGN charged to the
 * customer (gross + platform fee) and is the same value passed to Flutterwave
 * as `amount`.
 *
 * Only `data.amount` — the requested amount — is compared. `charged_amount` is
 * deliberately NOT consulted: it can include fees paid by the customer and must
 * never gate fulfillment. The tx_ref must match exactly.
 */
export function isSuccessfulBuyCharge(
  verify: {
    data?: {
      status?: string;
      currency?: string;
      tx_ref?: string;
      amount?: string | number;
      charged_amount?: string | number;
    } | null;
  } | null | undefined,
  order: { paymentReference: string | null; ngnAmountKobo: bigint | string },
): boolean {
  const d = verify?.data;
  if (!d) return false;
  if (d.status !== "successful") return false;
  if (d.currency !== "NGN") return false;
  if (d.tx_ref !== order.paymentReference) return false;
  if (d.amount === undefined || d.amount === null) return false;

  return flwAmountToKobo(d.amount) === BigInt(order.ngnAmountKobo);
}

export function parseInjBase(s: string): bigint {
  if (!/^\d+$/.test(s)) throw new Error(`invalid InjBase: ${s}`);
  return BigInt(s);
}

export function addBase(a: InjBase, b: InjBase): InjBase {
  return (parseInjBase(a) + parseInjBase(b)).toString();
}

export function subBase(a: InjBase, b: InjBase): InjBase {
  const n = parseInjBase(a) - parseInjBase(b);
  if (n < 0n) throw new Error("InjBase underflow");
  return n.toString();
}

export function cmpBase(a: InjBase, b: InjBase): number {
  const d = parseInjBase(a) - parseInjBase(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

/**
 * Spendable treasury INJ: on-chain minus reserved minus the gas buffer, floored
 * at zero. Unlike a raw `subBase` chain this never throws, so a fresh or
 * underfunded treasury reports 0 available instead of crashing the caller.
 */
export function availableInjBase(
  onchainBase: InjBase,
  reservedBase: InjBase,
  gasBufferBase: InjBase,
): InjBase {
  const available =
    parseInjBase(onchainBase) -
    parseInjBase(reservedBase) -
    parseInjBase(gasBufferBase);
  return available > 0n ? available.toString() : "0";
}

export function mulBase(a: InjBase, b: InjBase): InjBase {
  return (parseInjBase(a) * parseInjBase(b)).toString();
}

export function divBase(a: InjBase, b: InjBase): InjBase {
  const divisor = parseInjBase(b);
  if (divisor === 0n) throw new Error("division by zero");
  return (parseInjBase(a) / divisor).toString();
}

/**
 * Postgres `numeric` text ("123" or "123.000") to an integer bigint.
 * A non-zero fraction is rejected so a rounded sum cannot look exact.
 */
export function wholeNumericToBigInt(value: string): bigint {
  const trimmed = value.trim();
  const match = /^([+-]?\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) throw new Error("Invalid numeric amount");
  const fraction = match[2];
  if (fraction && /[^0]/.test(fraction)) {
    throw new Error("Numeric amount is not a whole number");
  }
  return BigInt(match[1]!);
}
