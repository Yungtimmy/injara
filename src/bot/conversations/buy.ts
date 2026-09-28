import type { MyContext, MyConversation } from "../bot.js";
import { injBaseToHuman, koboToNgnString } from "../../domain/money.js";
import { createBuyQuote, friendlyOrderError } from "../../services/orders.js";
import { getBankBalance } from "../../services/injective.js";
import { quoteConfirmKeyboard, mainMenu } from "../menus.js";
import { prisma } from "../../db/prisma.js";
import { childLogger } from "../../utils/logger.js";
import { getEnv } from "../../config/env.js";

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

  const env = getEnv();
  const { getSpot } = await import("../../services/pricing.js");
  const price = await getSpot();
  const { buyPayableKobo } = await import("../../domain/money.js");
  const { payable } = buyPayableKobo(injAmount, price.injNgn, env.BUY_FEE_BPS);

  // Early sanity check against the NGN pool (synced FLW balance, or the env
  // override when set). Definitive NGN enforcement still happens on the
  // SELL side; here it just catches "pool can't cover this" before quoting.
  let ngnAvailableKobo = 0n;
  try {
    const { ngnAvailable } = await import("../../services/treasury.js");
    ngnAvailableKobo = await ngnAvailable();
  } catch (err) {
    log.warn({ err }, "ngnAvailable failed during buy quote (treasury error)");
  }
  if (ngnAvailableKobo > 0n && payable > ngnAvailableKobo) {
    await ctx.reply(
      `Insufficient NGN balance. You need NGN ${koboToNgnString(payable)} but have NGN ${koboToNgnString(ngnAvailableKobo)}.`,
      { reply_markup: mainMenu() },
    );
    return;
  }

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

  const injHuman = injBaseToHuman(quote.injAmountBase);
  // ngnAmountKobo is the full charge; back out the fee to show the gross subtotal.
  const feeKobo = BigInt(quote.feeKobo);
  const subtotalHuman = koboToNgnString(BigInt(quote.ngnAmountKobo) - feeKobo);
  const feeHuman = koboToNgnString(feeKobo);
  const payableHuman = koboToNgnString(BigInt(quote.payableKobo));

  const quoteMsg = [
    "Buy Quote",
    "",
    `INJ Amount: ${injHuman} INJ`,
    `INJ Price: NGN ${Number(price.injNgn).toLocaleString()}`,
    "",
    `NGN Subtotal: NGN ${subtotalHuman}`,
    `Platform Fee: NGN ${feeHuman}`,
    `Total Payable: NGN ${payableHuman}`,
    "",
    `Quote valid for 3 minutes`,
    "",
    `Order ID: ${quote.publicId}`,
  ].join("\n");

  await ctx.reply(quoteMsg, {
    reply_markup: quoteConfirmKeyboard(quote.publicId),
  });
}
