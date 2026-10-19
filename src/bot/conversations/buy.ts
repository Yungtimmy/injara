import type { MyContext, MyConversation } from "../bot.js";
import { injBaseToHuman } from "../../domain/money.js";
import { formatBuyQuoteMessage } from "../buy-quote-text.js";
import { createBuyQuote, friendlyOrderError } from "../../services/orders.js";
import { getBankBalance } from "../../services/injective.js";
import { quoteConfirmKeyboard, mainMenu } from "../menus.js";
import { prisma } from "../../db/prisma.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ conversation: "buy" });

export async function buyConversation(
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
  // mirroring the SELL flow.
  let userInjBalanceBase = "0";
  try {
    userInjBalanceBase = await getBankBalance(user.injAddress);
  } catch {
    log.warn({ address: user.injAddress }, "Failed to fetch INJ balance");
  }

  await ctx.reply(
    [
      `<b>BALANCE: ${injBaseToHuman(userInjBalanceBase)} INJ</b>`,
      "",
      "Enter the amount of INJ you want to buy (e.g., 1.5):",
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
      await ctx.reply("Buy cancelled.", { reply_markup: mainMenu() });
    }
    return;
  }

  if (!/^\d+(\.\d{1,8})?$/.test(injAmount)) {
    await ctx.reply("Invalid amount. Please enter a numeric value.", {
      reply_markup: mainMenu(),
    });
    return;
  }

  // NB: deliberately NO NGN-pool check on the BUY path. A buy charges the
  // customer NGN and only consumes INJ inventory (enforced in createBuyQuote
  // via canBuyInj); the payment INCREASES the Flutterwave NGN balance, so a
  // low FLW balance is never a reason to block a buy — blocking it would stop
  // the very inflow that refills the pool. The NGN pool gates SELL payouts
  // only (createSellQuote), where money actually leaves the wallet.

  let quote;
  try {
    quote = await conversation.external(() =>
      createBuyQuote(user!.id, injAmount),
    );
  } catch (err) {
    log.error({ err, userId }, "Failed to create buy quote");
    await ctx.reply(friendlyOrderError(err), { reply_markup: mainMenu() });
    return;
  }

  // payableKobo is the full charge (fees already included) and the amount Flutterwave collects.
  const quoteMsg = formatBuyQuoteMessage(quote);

  await ctx.reply(quoteMsg, {
    reply_markup: quoteConfirmKeyboard(quote.publicId),
  });
}
