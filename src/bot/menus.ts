import { InlineKeyboard } from "grammy";
import { getEnv } from "../config/env.js";

function addMenuRows(kb: InlineKeyboard): InlineKeyboard {
  return kb
    .text("BUY INJ", "m:buy")
    .text("SELL INJ", "m:sell")
    .row()
    .text("BANK ACCOUNTS", "m:banks")
    .text("ORDERS", "m:status")
    .row()
    .text("WITHDRAW", "m:withdraw")
    .text("HELP", "m:help")
    .row()
    .url("SUPPORT", getEnv().SUPPORT_URL);
}

/** URL button that opens the support group. */
export function supportKeyboard(): InlineKeyboard {
  return new InlineKeyboard().url("SUPPORT", getEnv().SUPPORT_URL);
}

export function mainMenu(): InlineKeyboard {
  return addMenuRows(new InlineKeyboard());
}

/** Main menu plus a one-tap copy-address row on top (for the welcome screen). */
export function welcomeKeyboard(injAddress: string): InlineKeyboard {
  return addMenuRows(new InlineKeyboard().copyText("📋 Copy Address", injAddress).row());
}

export function adminMenu(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Treasury Balance", "a:treasury")
    .text("Pending Orders", "a:pending")
    .row()
    .text("Failed Orders", "a:failed")
    .text("Users", "a:users")
    .row()
    .text("Stuck Payouts", "a:payouts")
    .text("Revenue", "a:revenue")
    .row()
    .text("Referrals", "a:referrals")
    .row()
    .text("Halt Trading", "a:halt")
    .text("Resume Trading", "a:resume");
}

export function quoteConfirmKeyboard(publicId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text("Confirm", `q:ok:${publicId}`)
    .text("Cancel", `q:no:${publicId}`);
}

export function statusKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Refresh", "m:status")
    .row()
    .text("Back", "m:back");
}

export function bankAccountKeyboard(bankIds: string[]): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("Add Bank Account", "add");

  bankIds.forEach((id) => {
    kb.row().text("Delete", `del:${id}`);
  });

  kb.row().text("Back", "m:back");

  return kb;
}
