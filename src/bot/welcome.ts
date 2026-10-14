import type { MyContext } from "./bot.js";
import { prisma } from "../db/prisma.js";
import { injBaseToHuman } from "../domain/money.js";
import { welcomeKeyboard } from "./menus.js";
import { getBankBalance } from "../services/injective.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ module: "welcome" });

/**
 * The canonical welcome message, shared by /start, /back and the Back
 * button: greeting, deposit address, live INJ balance, and the buy/sell CTA.
 */
export async function sendWelcome(ctx: MyContext): Promise<void> {
  const userId = String(ctx.from?.id);
  const user = await prisma.user.findUnique({ where: { telegramId: userId } });

  if (!user?.injAddress) {
    await ctx.reply("Please /start first.");
    return;
  }

  let injBalanceHuman = "0";
  try {
    const injBalanceBase = await getBankBalance(user.injAddress);
    injBalanceHuman = injBaseToHuman(injBalanceBase);
  } catch {
    log.warn({ address: user.injAddress }, "Failed to fetch INJ balance");
  }

  const lines = [
    "Welcome to Injara!",
    "",
    `Address: <code>${user.injAddress}</code>`,
    `INJ Balance: ${injBalanceHuman} INJ`,
    "",
    "You can buy or sell INJ.",
  ];
  const { getEnv } = await import("../config/env.js");
  if (getEnv().REFERRALS_ENABLED) {
    lines.push("", "Invite friends with /referrals.");
  }
  const welcomeMsg = lines.join("\n");

  await ctx.reply(welcomeMsg, {
    parse_mode: "HTML",
    reply_markup: welcomeKeyboard(user.injAddress),
  });
}
