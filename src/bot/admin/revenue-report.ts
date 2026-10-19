import { FLW_PAYOUT_FEE_KOBO } from "../../config/constants.js";
import { injBaseToHuman, koboToNgnString, sellPayoutFromOrder, wholeNumericToBigInt } from "../../domain/money.js";

export interface VolumeAggregateRow {
  side: string;
  n_all: string;
  n_day: string;
  n_week: string;
  ngn_all: string;
  ngn_day: string;
  ngn_week: string;
  fee_all: string;
  fee_day: string;
  fee_week: string;
  inj_all: string;
  inj_day: string;
  inj_week: string;
}

export interface SideVolume {
  orders: number;
  ngnKobo: bigint;
  injBase: bigint;
}

export interface VolumeReport {
  day: { buy: SideVolume; sell: SideVolume };
  week: { buy: SideVolume; sell: SideVolume };
  all: { buy: SideVolume; sell: SideVolume };
}

type WindowKey = "day" | "week" | "all";

const WINDOW_FIELDS: Record<
  WindowKey,
  { n: keyof VolumeAggregateRow; ngn: keyof VolumeAggregateRow; fee: keyof VolumeAggregateRow; inj: keyof VolumeAggregateRow }
> = {
  day: { n: "n_day", ngn: "ngn_day", fee: "fee_day", inj: "inj_day" },
  week: { n: "n_week", ngn: "ngn_week", fee: "fee_week", inj: "inj_week" },
  all: { n: "n_all", ngn: "ngn_all", fee: "fee_all", inj: "inj_all" },
};

function zeroSide(): SideVolume {
  return { orders: 0, ngnKobo: 0n, injBase: 0n };
}

function asWhole(value: string): bigint {
  return wholeNumericToBigInt(String(value));
}

/**
 * Naira that changed hands with the customer.
 * BUY: sum of `ngn_amount_kobo` (the amount they paid).
 * SELL: sum of gross − platform fee − one bank-transfer cost per order
 * (the amount they received). Linear, so summed columns match per-order payouts.
 */
export function customerVolumeNgnKobo(
  side: "BUY" | "SELL",
  summed: { orders: number; ngnKobo: bigint; feeKobo: bigint },
  flwFeePerSell: bigint = FLW_PAYOUT_FEE_KOBO,
): bigint {
  if (side === "BUY") return summed.ngnKobo;
  return sellPayoutFromOrder(
    { ngnAmountKobo: summed.ngnKobo, feeKobo: summed.feeKobo },
    flwFeePerSell * BigInt(summed.orders),
  );
}

function sideFrom(row: VolumeAggregateRow, window: WindowKey, side: "BUY" | "SELL"): SideVolume {
  const fields = WINDOW_FIELDS[window];
  const orders = Number(asWhole(row[fields.n]));
  const ngnKobo = asWhole(row[fields.ngn]);
  const feeKobo = asWhole(row[fields.fee]);
  return {
    orders,
    ngnKobo: customerVolumeNgnKobo(side, { orders, ngnKobo, feeKobo }),
    injBase: asWhole(row[fields.inj]),
  };
}

/** Turn one grouped SQL row per order side into buy/sell volume for each window. */
export function tradingVolumeFromAggregates(rows: VolumeAggregateRow[]): VolumeReport {
  const report: VolumeReport = {
    day: { buy: zeroSide(), sell: zeroSide() },
    week: { buy: zeroSide(), sell: zeroSide() },
    all: { buy: zeroSide(), sell: zeroSide() },
  };
  for (const row of rows) {
    const key = row.side === "BUY" ? "buy" : row.side === "SELL" ? "sell" : null;
    if (!key) continue;
    const side = key === "buy" ? "BUY" : "SELL";
    report.day[key] = sideFrom(row, "day", side);
    report.week[key] = sideFrom(row, "week", side);
    report.all[key] = sideFrom(row, "all", side);
  }
  return report;
}

function formatSide(label: string, side: SideVolume): string {
  return `  ${label}: NGN ${koboToNgnString(side.ngnKobo)} · ${injBaseToHuman(side.injBase.toString())} INJ`;
}

function formatWindow(title: string, buy: SideVolume, sell: SideVolume): string[] {
  const total: SideVolume = {
    orders: buy.orders + sell.orders,
    ngnKobo: buy.ngnKobo + sell.ngnKobo,
    injBase: buy.injBase + sell.injBase,
  };
  return [title, formatSide("Buy", buy), formatSide("Sell", sell), formatSide("Total", total)];
}

export function formatRevenueStats(input: {
  fees: { day: bigint; week: bigint; total: bigint };
  volume: VolumeReport;
}): string {
  const buys = input.volume.all.buy.orders;
  const sells = input.volume.all.sell.orders;
  return [
    "💰 Revenue (platform fees)",
    "",
    `Fees 24h: NGN ${koboToNgnString(input.fees.day)}`,
    `Fees 7d: NGN ${koboToNgnString(input.fees.week)}`,
    `Fees all-time: NGN ${koboToNgnString(input.fees.total)}`,
    "",
    "Trading volume (completed orders)",
    "Buy NGN is what customers paid. Sell NGN is what customers received.",
    "",
    ...formatWindow("24h", input.volume.day.buy, input.volume.day.sell),
    "",
    ...formatWindow("7d", input.volume.week.buy, input.volume.week.sell),
    "",
    ...formatWindow("All time", input.volume.all.buy, input.volume.all.sell),
    "",
    `Completed orders: ${buys + sells} (B${buys}/S${sells})`,
  ].join("\n");
}
