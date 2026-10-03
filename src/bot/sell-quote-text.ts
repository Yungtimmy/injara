import { injBaseToHuman, koboToNgnString } from "../domain/money.js";

/**
 * Bank transfer fee implied by the quote: gross − platform fee − you receive.
 * Hidden when it is zero so a quote with no transfer fee stays as it was.
 */
export function sellTransferFeeKobo(quote: {
  ngnAmountKobo: bigint | string;
  feeKobo: bigint | string;
  payableKobo: bigint | string;
}): bigint {
  return BigInt(quote.ngnAmountKobo) - BigInt(quote.feeKobo) - BigInt(quote.payableKobo);
}

export function formatSellQuoteMessage(quote: {
  injAmountBase: string;
  ngnAmountKobo: bigint | string;
  feeKobo: bigint | string;
  payableKobo: bigint | string;
  publicId: string;
}): string {
  const transferFee = sellTransferFeeKobo(quote);
  const lines = [
    "Sell Quote",
    "",
    `INJ Amount: ${injBaseToHuman(quote.injAmountBase)} INJ`,
    "",
    `NGN Gross: NGN ${koboToNgnString(BigInt(quote.ngnAmountKobo))}`,
    `Platform Fee: NGN ${koboToNgnString(BigInt(quote.feeKobo))}`,
  ];
  if (transferFee !== 0n) {
    lines.push(`Bank Transfer Fee: NGN ${koboToNgnString(transferFee)}`);
  }
  lines.push(
    `You Receive: NGN ${koboToNgnString(BigInt(quote.payableKobo))}`,
    "",
    "Quote valid for 3 minutes",
    "",
    `Order ID: ${quote.publicId}`,
  );
  return lines.join("\n");
}
