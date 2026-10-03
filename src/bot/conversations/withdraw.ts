import type { MyContext, MyConversation } from "../bot.js";
import { injBaseToHuman } from "../../domain/money.js";
import {
  quoteWithdraw,
  executeWithdraw,
  WithdrawError,
  WITHDRAW_FEE_BASE,
  MIN_WITHDRAW_BASE,
} from "../../services/withdraw.js";
import { mainMenu } from "../menus.js";
import { prisma } from "../../db/prisma.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ conversation: "withdraw" });

export async function withdrawConversation(
  conversation: MyConversation,
  ctx: MyContext,
): Promise<void> {
  const userId = String(ctx.from?.id);

  const user = await conversation.external(() =>
    prisma.user.findUnique({ where: { telegramId: userId } }),
  );
  if (!user?.injAddress) {
    await ctx.reply("Please /start first to create your wallet.");
    return;
  }

  // Freeze the current balance for display.
  let balanceHuman = "0";
  let availabilityLine: string | null = null;
  try {
    const q = await conversation.external(() => quoteWithdraw(user.id, "0.01"));
    balanceHuman = q.balanceHuman;
    availabilityLine = q.availabilityLine;
  } catch (e) {
    const msg = (e as Error).message ?? "";
    if (msg.includes("paused because of a payment dispute") || msg.includes("still on hold")) {
      await ctx.reply(msg, { reply_markup: mainMenu() });
      return;
    }
    if (msg.includes("Minimum")) {
      // balance < min+fee; the message carries the specifics — surface a
      // friendlier line but continue so the user sees their balance via /start.
      await ctx.reply(
        `Your balance is below the minimum withdrawal (${injBaseToHuman(MIN_WITHDRAW_BASE)} INJ).`,
        { reply_markup: mainMenu() },
      );
      return;
    }
    await ctx.reply("Could not fetch your balance. Please try again.", {
      reply_markup: mainMenu(),
    });
    return;
  }

  await ctx.reply(
    [
      "Withdraw INJ",
      "",
      availabilityLine ?? `Available: ${balanceHuman} INJ`,
      `Network fee: ${injBaseToHuman(WITHDRAW_FEE_BASE)} INJ`,
      "",
      "Enter the amount of INJ to withdraw (e.g. 0.05):",
    ].join("\n"),
  );

  const amountCtx = await conversation.waitFor("message:text");
  const amountText = amountCtx.message.text.trim();
  if (amountText.startsWith("/")) {
    await ctx.reply("Withdrawal cancelled.", { reply_markup: mainMenu() });
    return;
  }

  let quote;
  try {
    quote = await conversation.external(() => quoteWithdraw(user.id, amountText));
  } catch (e) {
    log.warn({ err: e, userId }, "Withdraw quote failed");
    await ctx.reply((e as Error).message, { reply_markup: mainMenu() });
    return;
  }

  await ctx.reply(
    [
      "Enter the destination Injective address (starts with inj1):",
      "",
      "⚠️ Double-check the address — on-chain transfers cannot be reversed.",
    ].join("\n"),
  );

  const addrCtx = await conversation.waitFor("message:text");
  const toAddress = addrCtx.message.text.trim();
  if (toAddress.startsWith("/")) {
    await ctx.reply("Withdrawal cancelled.", { reply_markup: mainMenu() });
    return;
  }

  const confirmMsg = [
    "Confirm Withdrawal",
    "",
    `Amount: ${quote.amountHuman} INJ`,
    `Fee: ${quote.feeHuman} INJ`,
    `Total: ${quote.totalHuman} INJ`,
    "",
    `To: ${toAddress}`,
    "",
    "Send YES to confirm or anything else to cancel.",
  ].join("\n");
  await ctx.reply(confirmMsg);

  const confirmCtx = await conversation.waitFor("message:text");
  const confirmed = confirmCtx.message.text.trim().toUpperCase() === "YES";
  if (!confirmed) {
    await ctx.reply("Withdrawal cancelled.", { reply_markup: mainMenu() });
    return;
  }

  let result;
  try {
    result = await conversation.external(() =>
      executeWithdraw(user.id, toAddress, amountText),
    );
  } catch (e) {
    log.error({ err: e, userId }, "Withdraw failed");
    const we = e as WithdrawError;
    await ctx.reply(
      we.code === "INVALID_ADDRESS"
        ? we.message
        : `Withdraw failed: ${we.message}`,
      { reply_markup: mainMenu() },
    );
    return;
  }

  await ctx.reply(
    [
      "✅ Withdrawal sent!",
      "",
      `Amount: ${result.quote.amountHuman} INJ`,
      `To: ${toAddress}`,
      "",
      `Tx: ${result.txHash}`,
    ].join("\n"),
    { reply_markup: mainMenu() },
  );
}
