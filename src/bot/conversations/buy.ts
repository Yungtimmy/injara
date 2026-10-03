import type { MyContext, MyConversation } from "../bot.js";
import { injBaseToHuman, koboToNgnString } from "../../domain/money.js";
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

  const { getSpot } = await import("../../services/pricing.js");
  const price = await getSpot();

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
    ...(quote.cardOffered
      ? []
      : [
          "",
          "Pay by bank transfer or USSD. Card payments become available once your account is verified by our team.",
        ]),
    "",
    `Order ID: ${quote.publicId}`,
  ].join("\n");

  await ctx.reply(quoteMsg, {
    reply_markup: quoteConfirmKeyboard(quote.publicId),
  });
}
