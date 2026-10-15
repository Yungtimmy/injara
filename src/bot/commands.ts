import type { Bot } from "grammy";
import type { MyContext } from "./bot.js";
import { replyRecentOrders, replyHelp, replySupport } from "./callbacks.js";

/**
 * Slash-command aliases for the main-menu buttons. Each command enters the
 * exact same conversation or shared reply path as its menu counterpart, so
 * there is one behavior and two ways to reach it:
 *
 *   /buy      → "buy" conversation (asks INJ amount, quotes, payment link)
 *   /sell     → "sell" conversation (asks INJ amount, quote, deposit memo)
 *   /bank     → "manage-banks" conversation (add/list/delete bank accounts)
 *   /orders   → recent-orders view (same as the ORDERS button)
 *   /help     → help text (same as the HELP button)
 *   /support  → Injara support group (same URL as the SUPPORT button)
 *   /withdraw → "withdraw" conversation
 */
export function registerSlashCommands(bot: Bot<MyContext>): void {
  bot.command("buy", async (ctx) => {
    const { getEnv } = await import("../config/env.js");
    if (!getEnv().BUY_ENABLED) {
      return ctx.reply("Buy is currently disabled.");
    }
    await ctx.conversation.enter("buy");
  });

  bot.command("sell", async (ctx) => {
    const { getEnv } = await import("../config/env.js");
    if (!getEnv().SELL_ENABLED) {
      return ctx.reply("Sell is currently disabled.");
    }
    await ctx.conversation.enter("sell");
  });

  bot.command("bank", async (ctx) => {
    await ctx.conversation.enter("manage-banks");
  });

  bot.command("withdraw", async (ctx) => {
    await ctx.conversation.enter("withdraw");
  });

  bot.command("orders", async (ctx) => {
    await replyRecentOrders(ctx);
  });

  bot.command("help", async (ctx) => {
    await replyHelp(ctx);
  });

  bot.command("support", async (ctx) => {
    await replySupport(ctx);
  });

  bot.command("referrals", async (ctx) => {
    const { replyReferrals } = await import("./referrals.js");
    await replyReferrals(ctx);
  });
}
