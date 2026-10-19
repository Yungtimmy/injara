import { prisma } from "../../db/prisma.js";
import { wholeNumericToBigInt } from "../../domain/money.js";
import {
  formatRevenueStats,
  tradingVolumeFromAggregates,
  type VolumeAggregateRow,
} from "./revenue-report.js";

/**
 * Admin Revenue screen.
 *
 * Fees are actual FEES_NGN ledger credits (booked when a payment is captured
 * or a payout completes), not fee_kobo summed over COMPLETED orders — a paid
 * order still in flight is already revenue. The sum stays in Postgres.
 *
 * Volume is one grouped aggregate of completed orders (buy and sell, three
 * rolling windows from completed_at) so the screen does not load order rows.
 * Sell naira is derived in `customerVolumeNgnKobo` from the summed gross,
 * platform fee, and completed-order count — the same payout each receipt uses.
 */
export async function buildRevenueStats(now = new Date()): Promise<string> {
  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000);
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000);

  const [feeRows, volumeRows] = await Promise.all([
    prisma.$queryRaw<Array<{ total: string; day: string; week: string }>>`
      SELECT
        COALESCE(SUM(amount_base::numeric), 0)::text AS total,
        COALESCE(SUM(amount_base::numeric) FILTER (WHERE created_at >= ${dayAgo}), 0)::text AS day,
        COALESCE(SUM(amount_base::numeric) FILTER (WHERE created_at >= ${weekAgo}), 0)::text AS week
      FROM ledger_entries
      WHERE account::text = 'FEES_NGN'
        AND direction::text = 'credit'
    `,
    prisma.$queryRaw<VolumeAggregateRow[]>`
      SELECT
        order_type::text AS side,
        COUNT(*)::text AS n_all,
        COUNT(*) FILTER (WHERE completed_at >= ${dayAgo})::text AS n_day,
        COUNT(*) FILTER (WHERE completed_at >= ${weekAgo})::text AS n_week,
        COALESCE(SUM(ngn_amount_kobo), 0)::text AS ngn_all,
        COALESCE(SUM(ngn_amount_kobo) FILTER (WHERE completed_at >= ${dayAgo}), 0)::text AS ngn_day,
        COALESCE(SUM(ngn_amount_kobo) FILTER (WHERE completed_at >= ${weekAgo}), 0)::text AS ngn_week,
        COALESCE(SUM(fee_kobo), 0)::text AS fee_all,
        COALESCE(SUM(fee_kobo) FILTER (WHERE completed_at >= ${dayAgo}), 0)::text AS fee_day,
        COALESCE(SUM(fee_kobo) FILTER (WHERE completed_at >= ${weekAgo}), 0)::text AS fee_week,
        COALESCE(SUM(inj_amount_base::numeric), 0)::text AS inj_all,
        COALESCE(SUM(inj_amount_base::numeric) FILTER (WHERE completed_at >= ${dayAgo}), 0)::text AS inj_day,
        COALESCE(SUM(inj_amount_base::numeric) FILTER (WHERE completed_at >= ${weekAgo}), 0)::text AS inj_week
      FROM orders
      WHERE status::text = 'COMPLETED'
      GROUP BY order_type
    `,
  ]);

  const fee = feeRows[0] ?? { total: "0", day: "0", week: "0" };
  return formatRevenueStats({
    fees: {
      total: wholeNumericToBigInt(fee.total),
      day: wholeNumericToBigInt(fee.day),
      week: wholeNumericToBigInt(fee.week),
    },
    volume: tradingVolumeFromAggregates(volumeRows),
  });
}
