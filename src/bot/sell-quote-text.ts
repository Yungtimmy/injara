import { injBaseToHuman, koboToNgnString } from "../domain/money.js";

/**
 * Customer sell quote. `payableKobo` is the naira that will hit their bank
 * after the platform fee and the bank-transfer cost are already deducted.
 * Those costs are not listed.
 */
export function formatSellQuoteMessage(quote: {
  injAmountBase: string;
  payableKobo: bigint | string;
  publicId: string;
}): string {
  return [
    "Sell Quote",
    "",
    `INJ Amount: ${injBaseToHuman(quote.injAmountBase)} INJ`,
    "",
    `You Receive: NGN ${koboToNgnString(BigInt(quote.payableKobo))}`,
    "",
    "Quote valid for 3 minutes",
    "",
    `Order ID: ${quote.publicId}`,
  ].join("\n");
}
