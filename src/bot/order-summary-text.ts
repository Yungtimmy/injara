import { FLW_PAYOUT_FEE_KOBO } from "../config/constants.js";
import { injBaseToHuman, koboToNgnString, sellPayoutFromOrder } from "../domain/money.js";

/**
 * One line in the customer's recent-orders list.
 * BUY naira is what they paid. SELL naira is what they received.
 */
export function formatRecentOrderLine(order: {
  publicId: string;
  orderType: string;
  status: string;
  injAmountBase: string;
  ngnAmountKobo: bigint | string;
  feeKobo: bigint | string;
}): string {
  const inj = injBaseToHuman(order.injAmountBase);
  const ngnKobo =
    order.orderType === "BUY"
      ? BigInt(order.ngnAmountKobo)
      : sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO);
  return `${order.publicId} | ${order.orderType} | ${order.status} | ${inj} INJ | NGN ${koboToNgnString(ngnKobo)}`;
}
