import { InlineKeyboard } from "grammy";
import type { MyContext } from "./bot.js";
import { getEnv } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { koboToNgnString } from "../domain/money.js";
import {
  getReferralSummary,
  referralTablesMissing,
  requestReferralWithdrawal,
  ReferralWithdrawalError,
  setReferrerFrozen,
  referralAdminTotals,
} from "../services/referrals.js";
import { isAdmin } from "./admin/utils.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ module: "referrals" });

function bpsToPercent(bps: number): string {
  return (bps / 100).toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

let cachedBotUsername: string | null = null;

async function botUsername(ctx: MyContext): Promise<string | null> {
  const configured = getEnv().TELEGRAM_BOT_USERNAME;
  if (configured) return configured;
  if (cachedBotUsername) return cachedBotUsername;
  try {
    const me = await ctx.api.getMe();
    if (me.username) cachedBotUsername = me.username;
    return me.username ?? null;
  } catch (err) {
    log.warn({ err }, "Could not read the bot username");
    return null;
  }
}

function withdrawalErrorText(err: unknown): string {
  if (err instanceof ReferralWithdrawalError) return err.message;
  if (referralTablesMissing(err)) {
    return "Referral storage is not ready yet. Apply the referrals migration, then try again.";
  }
  return "Could not withdraw right now. Try again shortly.";
}

export async function replyReferrals(ctx: MyContext): Promise<void> {
  const env = getEnv();
  if (!env.REFERRALS_ENABLED) {
    await ctx.reply("Referrals are turned off.");
    return;
  }
  if (!ctx.from) return;

  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) } });
  if (!user) {
    await ctx.reply("Please /start first.");
    return;
  }

  let summary;
  try {
    summary = await getReferralSummary(user.id, await botUsername(ctx));
  } catch (err) {
    log.error({ err }, "Referral summary failed");
    await ctx.reply(
      referralTablesMissing(err)
        ? "Referral storage is not ready yet. Apply the referrals migration, then try again."
        : "Could not load referrals right now. Try again shortly.",
    );
    return;
  }

  const withdrawable = summary.balanceKobo > 0n ? summary.balanceKobo : 0n;
  const lines = ["Referrals", ""];
  if (summary.link) {
    lines.push(summary.link, "");
  } else {
    lines.push(`Your code: ref_${summary.code}`, "Set TELEGRAM_BOT_USERNAME to show a t.me link.", "");
  }
  lines.push(
    `People referred: ${summary.referredCount}`,
    `Total earned: NGN ${koboToNgnString(summary.earnedKobo)}`,
    `Withdrawable: NGN ${koboToNgnString(withdrawable)}`,
  );
  if (summary.balanceKobo < 0n) {
    lines.push(`Owed back after a reversal: NGN ${koboToNgnString(-summary.balanceKobo)}`);
  }
  if (summary.inFlightKobo > 0n) {
    lines.push(`Withdrawal in progress: NGN ${koboToNgnString(summary.inFlightKobo)}`);
  }
  if (summary.frozen) {
    lines.push("", "Your referral account is frozen. New rewards and withdrawals are paused.");
  } else if (!summary.canWithdraw) {
    lines.push("", `Withdrawals open at NGN ${koboToNgnString(summary.minWithdrawKobo)}.`);
  }

  const keyboard = new InlineKeyboard();
  if (summary.canWithdraw) keyboard.text("Withdraw", "r:wd");

  await ctx.reply(lines.join("\n"), {
    reply_markup: keyboard.inline_keyboard.length > 0 ? keyboard : undefined,
  });
}

export async function handleReferralCallback(ctx: MyContext, data: string): Promise<void> {
  if (!getEnv().REFERRALS_ENABLED) {
    await ctx.reply("Referrals are turned off.");
    return;
  }
  if (!ctx.from) return;

  if (data === "r:no") {
    await ctx.reply("Withdrawal cancelled.");
    return;
  }

  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) } });
  if (!user) {
    await ctx.reply("Please /start first.");
    return;
  }

  if (data === "r:wd") {
    const accounts = await prisma.bankAccount.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      take: 8,
      select: { id: true, bankName: true, resolvedName: true },
    });
    if (accounts.length === 0) {
      await ctx.reply("Add a bank account with /bank before withdrawing.");
      return;
    }
    const keyboard = new InlineKeyboard();
    for (const account of accounts) {
      const label = `${account.bankName} · ${account.resolvedName}`.slice(0, 60);
      keyboard.text(label, `r:bk:${account.id}`).row();
    }
    keyboard.text("Cancel", "r:no");
    await ctx.reply("Withdraw the full balance to which account?", { reply_markup: keyboard });
    return;
  }

  if (data.startsWith("r:bk:")) {
    const bankAccountId = data.slice("r:bk:".length);
    const account = await prisma.bankAccount.findFirst({
      where: { id: bankAccountId, userId: user.id },
      select: { bankName: true, resolvedName: true },
    });
    if (!account) {
      await ctx.reply("That bank account is not on your profile.");
      return;
    }
    const keyboard = new InlineKeyboard()
      .text("Confirm withdrawal", `r:go:${bankAccountId}`)
      .row()
      .text("Cancel", "r:no");
    await ctx.reply(
      `Send the full withdrawable balance to ${account.resolvedName} (${account.bankName})?`,
      { reply_markup: keyboard },
    );
    return;
  }

  if (data.startsWith("r:go:")) {
    const bankAccountId = data.slice("r:go:".length);
    try {
      const result = await requestReferralWithdrawal(user.id, bankAccountId);
      await ctx.reply(
        `Withdrawal queued: ${result.publicId}\nNGN ${koboToNgnString(result.amountKobo)} will be sent to your bank.`,
      );
    } catch (err) {
      log.error({ err }, "Referral withdrawal failed");
      await ctx.reply(withdrawalErrorText(err));
    }
  }
}

function formatAdminTotals(totals: Awaited<ReturnType<typeof referralAdminTotals>>): {
  text: string;
  keyboard: InlineKeyboard;
} {
  const outstanding = totals.accruedKobo - totals.paidKobo - totals.inFlightKobo;
  const lines = [
    "Referrals",
    "",
    `Flag: ${totals.enabled ? "on" : "off"}`,
    `Reward: ${bpsToPercent(totals.rewardBps)}% of the fee for ${totals.windowMonths} months`,
    `Referred users: ${totals.referredUsers}`,
    `Accrued: NGN ${koboToNgnString(totals.accruedKobo)} (${totals.accruedCount})`,
    `Voided: NGN ${koboToNgnString(totals.voidedKobo)} (${totals.voidedCount})`,
    `Paid out: NGN ${koboToNgnString(totals.paidKobo)}`,
    `In flight: NGN ${koboToNgnString(totals.inFlightKobo)}`,
    `Outstanding: NGN ${koboToNgnString(outstanding > 0n ? outstanding : 0n)}`,
    `Frozen referrers: ${totals.frozenReferrers}`,
  ];
  if (outstanding < 0n) {
    lines.push(`Reversed after payout: NGN ${koboToNgnString(-outstanding)}`);
  }
  lines.push("", "Freeze or unfreeze: /referralfreeze <telegram id>", "/referralunfreeze <telegram id>");

  const keyboard = new InlineKeyboard();
  if (totals.top.length === 0) {
    lines.push("", "No referrers yet.");
  } else {
    lines.push("", "Top referrers:");
    for (const row of totals.top) {
      lines.push(
        `${row.label} · ${row.referred} referred${row.frozen ? " · frozen" : ""} · ${row.telegramId}`,
      );
      if (row.telegramId) {
        const action = row.frozen ? "runfreeze" : "rfreeze";
        const label = row.frozen ? `Unfreeze ${row.telegramId}` : `Freeze ${row.telegramId}`;
        keyboard.text(label.slice(0, 60), `a:${action}:${row.telegramId}`).row();
      }
    }
  }
  return { text: lines.join("\n"), keyboard };
}

export async function handleReferralAdminCallback(ctx: MyContext, action: string): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }

  if (action.startsWith("rfreeze:") || action.startsWith("runfreeze:")) {
    const frozen = action.startsWith("rfreeze:");
    const telegramId = action.slice(action.indexOf(":") + 1);
    await applyFreeze(ctx, telegramId, frozen);
    return;
  }

  try {
    const totals = await referralAdminTotals();
    const view = formatAdminTotals(totals);
    await ctx.reply(view.text, {
      reply_markup: view.keyboard.inline_keyboard.length > 0 ? view.keyboard : undefined,
    });
  } catch (err) {
    log.error({ err }, "Referral admin totals failed");
    await ctx.reply(
      referralTablesMissing(err)
        ? "Referral storage is not ready yet. Apply the referrals migration, then try again."
        : "Could not load referral totals.",
    );
  }
}

export async function applyFreeze(ctx: MyContext, rawTelegramId: string, frozen: boolean): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }
  const telegramId = rawTelegramId.trim();
  if (!/^\d{5,20}$/.test(telegramId)) {
    await ctx.reply(
      frozen
        ? "Usage: /referralfreeze <telegram id>"
        : "Usage: /referralunfreeze <telegram id>",
    );
    return;
  }
  try {
    const result = await setReferrerFrozen(telegramId, frozen, String(ctx.from.id));
    if (!result.ok) {
      await ctx.reply(result.message);
      return;
    }
    await ctx.reply(
      result.frozen
        ? `Froze referrer ${result.telegramId}. No new rewards and no withdrawals.`
        : `Unfroze referrer ${result.telegramId}.`,
    );
  } catch (err) {
    log.error({ err, telegramId, frozen }, "Referral freeze failed");
    await ctx.reply(
      referralTablesMissing(err)
        ? "Referral storage is not ready yet. Apply the referrals migration, then try again."
        : "Could not update that referrer.",
    );
  }
}
