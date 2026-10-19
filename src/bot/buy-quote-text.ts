import { injBaseToHuman, koboToNgnString } from "../domain/money.js";

/**
 * Customer buy quote. The naira figure is the full amount they pay
 * (`payableKobo`, already including the platform fee). The INJ figure is
 * what they receive. Fee lines are not shown.
 */
export function formatBuyQuoteMessage(quote: {
  injAmountBase: string;
  payableKobo: bigint | string;
  publicId: string;
}): string {
  return [
    "Buy Quote",
    "",
    `INJ Amount: ${injBaseToHuman(quote.injAmountBase)} INJ`,
    "",
    `You Pay: NGN ${koboToNgnString(BigInt(quote.payableKobo))}`,
    "",
    "Quote valid for 3 minutes",
    "",
    `Order ID: ${quote.publicId}`,
  ].join("\n");
}
