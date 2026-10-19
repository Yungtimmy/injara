import { injBaseToHuman } from "../domain/money.js";

/** Opening withdraw prompt. The network cost is not listed. */
export function formatWithdrawPrompt(balanceHuman: string): string {
  return [
    "Withdraw INJ",
    "",
    `Available: ${balanceHuman} INJ`,
    "",
    "Enter the amount of INJ to withdraw (e.g. 0.05):",
  ].join("\n");
}

/**
 * Confirmation of what will arrive at the destination address.
 * That amount is the INJ the user asked to withdraw.
 */
export function formatWithdrawConfirm(amountHuman: string, toAddress: string): string {
  return [
    "Confirm Withdrawal",
    "",
    `Amount: ${amountHuman} INJ`,
    "",
    `To: ${toAddress}`,
    "",
    "Send YES to confirm or anything else to cancel.",
  ].join("\n");
}

/**
 * Balance is short of the full debit (requested amount plus the network cost).
 * The number shown is that full debit, without naming it a fee.
 */
export function insufficientWithdrawMessage(neededBase: string, haveBase: string): string {
  return `Insufficient balance. You need ${injBaseToHuman(neededBase)} INJ but have ${injBaseToHuman(haveBase)} INJ.`;
}

/** Sell auto-pull needs a little extra INJ for the transaction. The reason is not spelled out. */
export function insufficientSellBalanceMessage(balanceBase: string): string {
  return `Insufficient INJ in your wallet to sell. Balance: ${injBaseToHuman(balanceBase)} INJ.`;
}
