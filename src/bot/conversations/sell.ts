import type { MyContext, MyConversation } from "../bot.js";
import { injBaseToHuman, injHumanToBase } from "../../domain/money.js";
import { formatSellQuoteMessage } from "../sell-quote-text.js";
import { createSellQuote, friendlyOrderError } from "../../services/orders.js";
import { quoteConfirmKeyboard, mainMenu } from "../menus.js";
import { prisma } from "../../db/prisma.js";
import { childLogger } from "../../utils/logger.js";
import { getBankBalance } from "../../services/injective.js";

const log = childLogger({ conversation: "sell" });

export async function sellConversation(
  conversation: MyConversation,
  ctx: MyContext,
): Promise<void> {
  const userId = String(ctx.from?.id);

  const user = await conversation.external(() =>
    prisma.user.findUnique({ where: { telegramId: userId } }),
  );

  if (!user) {
    await ctx.reply("Please /start first.");
    return;
  }

  if (!user.injAddress) {
    await ctx.reply("Wallet not set. Please /start to generate your wallet.");
    return;
  }

  // Show the user's live balance before asking for an amount — highlighted,
  // since this is what they're selling from.
  let userInjBalanceBase = "0";
  try {
    userInjBalanceBase = await getBankBalance(user.injAddress);
  } catch {
    log.warn({ address: user.injAddress }, "Failed to fetch INJ balance");
  }

  const { getEnv } = await import("../../config/env.js");
  const minPayoutNgn = getEnv().MIN_SELL_NGN_KOBO / 100;
  const minInjHint = minPayoutNgn > 0 && userInjBalanceBase !== "0"
    ? ` (min payout NGN ${minPayoutNgn.toLocaleString()})`
    : "";

  let holdLine = "";
  try {
    const { cardHoldForUser } = await import("../../services/card-hold.js");
    const { formatAvailableLine } = await import("../../domain/chargeback.js");
    const hold = await conversation.external(() => cardHoldForUser(user.id));
    if (hold.heldBase > 0n) {
      holdLine = formatAvailableLine({
        balanceBase: userInjBalanceBase,
        heldBase: hold.heldBase,
        unlocksAt: hold.unlocksAt,
      });
    }
  } catch {
    log.warn({ userId: user.id }, "Card hold lookup failed");
  }

  await ctx.reply(
    [
      `<b>BALANCE: ${injBaseToHuman(userInjBalanceBase)} INJ</b>`,
      ...(holdLine ? [holdLine] : []),
      "",
      `Enter the amount of INJ you want to sell (e.g., 2):${minInjHint}`,
    ].join("\n"),
    { parse_mode: "HTML" },
  );

  const amountCtx = await conversation.waitFor("message:text");
  const injAmount = amountCtx.message.text.trim();

  // /back returns to the welcome screen; any other command cancels.
  if (injAmount.startsWith("/")) {
    if (injAmount === "/back") {
      const { sendWelcome } = await import("../welcome.js");
      await sendWelcome(ctx);
    } else {
      await ctx.reply("Sell cancelled.", { reply_markup: mainMenu() });
    }
    return;
  }

  if (!/^\d+(\.\d{1,8})?$/.test(injAmount)) {
    await ctx.reply("Invalid amount. Please enter a numeric value.", {
      reply_markup: mainMenu(),
    });
    return;
  }

  const injAmountBase = injHumanToBase(injAmount);
  if (BigInt(injAmountBase) > BigInt(userInjBalanceBase)) {
    const userBalHuman = injBaseToHuman(userInjBalanceBase);
    await ctx.reply(
      `Insufficient INJ balance. You want to sell ${injAmount} INJ but have ${userBalHuman} INJ.`,
      { reply_markup: mainMenu() },
    );
    return;
  }

  let quote;
  try {
    const accounts = await conversation.external(() =>
      prisma.bankAccount.findMany({ where: { userId: user.id }, orderBy: { createdAt: "desc" } }),
    );
    if (accounts.length === 0) {
      await ctx.reply("No bank account added. Go to 'Bank Accounts' to add one.", { reply_markup: mainMenu() });
      return;
    }
    quote = await conversation.external(() =>
      createSellQuote(user!.id, injAmount, accounts[0].id),
    );
  } catch (err) {
    log.error({ err, userId }, "Failed to create sell quote");
    await ctx.reply(friendlyOrderError(err), { reply_markup: mainMenu() });
    return;
  }

  const quoteMsg = formatSellQuoteMessage(quote);

  await ctx.reply(quoteMsg, {
    reply_markup: quoteConfirmKeyboard(quote.publicId),
  });
}
