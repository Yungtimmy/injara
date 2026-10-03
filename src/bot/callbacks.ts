import type { MyContext } from "./bot.js";
import { prisma } from "../db/prisma.js";
import { injBaseToHuman, koboToNgnString, sellPayoutFromOrder } from "../domain/money.js";
import { FLW_PAYOUT_FEE_KOBO } from "../config/constants.js";
import { mainMenu } from "./menus.js";
import { isAdmin } from "./admin/utils.js";
import { friendlyOrderError } from "../services/orders.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ module: "callbacks" });

export async function handleCallbacks(ctx: MyContext): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;

  await ctx.answerCallbackQuery();

  if (data.startsWith("m:")) {
    await handleMenuCallback(ctx, data.slice(2));
  } else if (data.startsWith("q:")) {
    await handleQuoteCallback(ctx, data.slice(2));
  } else if (data.startsWith("a:")) {
    await handleAdminCallback(ctx, data.slice(2));
  } else if (data.startsWith("cb:") || data.startsWith("cd:")) {
    await handleDisputeCallback(ctx, data);
  }
}

async function handleMenuCallback(ctx: MyContext, action: string): Promise<void> {
  const env = (await import("../config/env.js")).getEnv();

  switch (action) {
    case "buy": {
      if (!env.BUY_ENABLED) {
        await ctx.reply("Buy is currently disabled.");
        return;
      }
      await ctx.conversation.enter("buy");
      break;
    }
    case "sell": {
      if (!env.SELL_ENABLED) {
        await ctx.reply("Sell is currently disabled.");
        return;
      }
      await ctx.conversation.enter("sell");
      break;
    }
    case "withdraw": {
      await ctx.conversation.enter("withdraw");
      break;
    }
    case "status": {
      await replyRecentOrders(ctx);
      break;
    }
    case "help": {
      await replyHelp(ctx);
      break;
    }
    case "banks": {
      await ctx.conversation.enter("manage-banks");
      break;
    }
    case "back": {
      // Back returns to the welcome screen (same as /start) with live balance.
      const { sendWelcome } = await import("./welcome.js");
      await sendWelcome(ctx);
      break;
    }
  }
}

async function handleQuoteCallback(ctx: MyContext, action: string): Promise<void> {
  const [type, publicId] = action.split(":");
  if (!type || !publicId) return;

  if (type === "ok") {
    await handleQuoteAccept(ctx, publicId);
  } else if (type === "no") {
    // The quote button cancels the ORDER (releasing reservations), not just
    // the conversation. Quote-Cancel for one that no longer exists is a no-op.
    try {
      const order = await prisma.order.findUnique({ where: { publicId } });
      if (order && order.status === "QUOTED") {
        const { cancelOrder } = await import("../services/orders.js");
        const result = await cancelOrder(order.id, order.userId);
        await ctx.reply(result.message, { reply_markup: mainMenu() });
      } else {
        await ctx.reply("Quote cancelled.", { reply_markup: mainMenu() });
      }
    } catch (err) {
      log.error({ err, publicId }, "Failed to cancel quote");
      await ctx.reply("Quote cancelled.", { reply_markup: mainMenu() });
    }
  }
}

async function handleQuoteAccept(ctx: MyContext, publicId: string): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { publicId },
    });

    if (!order) {
      await ctx.reply("Order not found.");
      return;
    }

    if (order.orderType === "SELL") {
      const { acceptSellQuote } = await import("../services/orders.js");
      const { memo, treasuryAddress } = await acceptSellQuote(order.id);

      // Custodial auto-pull: the bot transfers the INJ from the user's
      // derived wallet to the treasury with the order memo, so the user
      // doesn't have to send anything manually. The deposit watcher then
      // detects the memo-tagged transfer and triggers the NGN payout.
      const { pullSellDeposit } = await import("../services/withdraw.js");
      try {
        const { txHash } = await pullSellDeposit(
          order.userId,
          treasuryAddress,
          memo,
          order.injAmountBase,
        );
        await ctx.reply(
          [
            "✅ Sell order confirmed!",
            "",
            `Transferred ${injBaseToHuman(order.injAmountBase)} INJ to Injara treasury.`,
            `Payout of NGN ${koboToNgnString(sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO))}`,
            `will be sent to your bank account shortly.`,
            "",
            `Tx: ${txHash}`,
          ].join("\n"),
          { reply_markup: mainMenu() },
        );
      } catch (pullErr) {
        log.error({ err: pullErr, publicId }, "Auto-pull failed after sell confirm");
        // Order is now AWAITING_DEPOSIT — fall back to manual deposit with memo.
        await ctx.reply(
          [
            "Quote accepted, but the automatic transfer failed.",
            "",
            `Please send ${injBaseToHuman(order.injAmountBase)} INJ to:`,
            `${treasuryAddress}`,
            "",
            `With memo (exact): ${memo}`,
            "",
            `Error: ${(pullErr as Error).message}`,
          ].join("\n"),
          { reply_markup: mainMenu() },
        );
      }
      return;
    }

    if (order.orderType === "BUY") {
      const { acceptBuyQuote } = await import("../services/orders.js");
      const result = await acceptBuyQuote(order.id);
      await ctx.reply(
        [
          "Quote accepted!",
          "",
          "Click below to pay:",
          "Payment window: 45 minutes",
          "",
          `Amount: NGN ${koboToNgnString(order.ngnAmountKobo)}`,
        ].join("\n"),
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Pay Now", url: result.paymentLink }],
            ],
          },
        },
      );
    }
  } catch (err) {
    log.error({ err, publicId }, "Failed to accept quote");
    await ctx.reply(friendlyOrderError(err), {
      reply_markup: mainMenu(),
    });
  }
}

/**
 * Recent-orders view, shared by the ORDERS menu button and the /orders
 * command so the two never drift.
 */
export async function replyRecentOrders(ctx: MyContext): Promise<void> {
  const userId = String(ctx.from?.id);
  const user = await prisma.user.findUnique({
    where: { telegramId: userId },
  });
  if (!user) {
    await ctx.reply("Please /start first.");
    return;
  }

  const orders = await prisma.order.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 5,
  });

  if (orders.length === 0) {
    await ctx.reply("No orders found.", { reply_markup: mainMenu() });
    return;
  }

  const disputed = new Set(
    (
      await prisma.chargebackEvent.findMany({
        where: {
          orderId: { in: orders.map((o) => o.id) },
          status: { in: ["initiated", "pending", "accepted", "declined"] },
          outcome: null,
        },
        select: { orderId: true },
      })
    )
      .map((row) => row.orderId)
      .filter((id): id is string => !!id),
  );

  const lines = orders.map((o) => {
    const inj = injBaseToHuman(o.injAmountBase);
    const status =
      o.status === "COMPLETED" && disputed.has(o.id) ? "COMPLETED (disputed)" : o.status;
    // NGN that changed hands for the user: BUY = amount charged,
    // SELL = payout received (net of platform + FLW fees).
    const ngn =
      o.orderType === "BUY"
        ? koboToNgnString(o.ngnAmountKobo)
        : koboToNgnString(sellPayoutFromOrder(o, FLW_PAYOUT_FEE_KOBO));
    return `${o.publicId} | ${o.orderType} | ${status} | ${inj} INJ | NGN ${ngn}`;
  });

  await ctx.reply(
    `Recent Orders\n\n${lines.join("\n")}`,
    { reply_markup: mainMenu() },
  );
}

/** Help text, shared by the HELP menu button and the /help command. */
export async function replyHelp(ctx: MyContext): Promise<void> {
  const helpText = [
    "Injara Help",
    "",
    "Buy INJ:",
    "1. Click 'Buy INJ' or send /buy",
    "2. Enter amount of INJ you want",
    "3. Confirm the quote (locked for 3 minutes)",
    "4. Pay via Flutterwave (bank transfer or USSD). Card is available only after our team verifies your account.",
    "5. INJ is sent to your Injective address automatically",
    "",
    "Sell INJ:",
    "1. Click 'Sell INJ' or send /sell",
    "2. Enter amount of INJ to sell",
    "3. Confirm the quote",
    "4. Send INJ to the treasury address with the memo",
    "5. NGN is sent to your bank account",
    "",
    "Commands:",
    "/buy - buy INJ",
    "/sell - sell INJ",
    "/bank - manage bank accounts",
    "/orders - recent orders",
    "/help - this message",
    "/cancel - cancel your open order",
    "",
    "Important:",
    "- No-KYC limit: NGN 100,000 per order/day",
    "- Lifetime limit: NGN 500,000",
    "- Payment window: 45 minutes",
    "- Deposit window: 15 minutes",
    "",
    "For support, click 'Support' and describe your issue.",
  ].join("\n");

  await ctx.reply(helpText, { reply_markup: mainMenu() });
}

const OPEN_PENDING_STATUSES = [
  "QUOTED",
  "AWAITING_PAYMENT",
  "AWAITING_DEPOSIT",
  "DEPOSIT_DETECTED",
  "DEPOSIT_CONFIRMED",
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
] as const;

/** Compact age like "3h12m" / "2d4h" / "45m" for admin order lists. */
function formatAge(from: Date): string {
  const mins = Math.max(0, Math.floor((Date.now() - from.getTime()) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h${mins % 60}m`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

async function handleAdminCallback(ctx: MyContext, action: string): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }

  if (
    action === "payouts" ||
    action === "retryno" ||
    action.startsWith("retry:") ||
    action.startsWith("retryok:") ||
    action.startsWith("pd:") ||
    action.startsWith("sync:") ||
    action.startsWith("requeue:")
  ) {
    const { handlePayoutAdminCallback } = await import("./admin/payouts.js");
    await handlePayoutAdminCallback(ctx, action);
    return;
  }

  switch (action) {
    case "treasury": {
      const { getTreasury, availableInj } = await import("../services/treasury.js");
      const treasury = await getTreasury();
      const available = availableInj(treasury);

      const failedPayouts = await prisma.payout.count({ where: { status: "FAILED" } });
      const pendingPayouts = await prisma.payout.count({
        where: { status: { in: ["PENDING", "PROCESSING"] } },
      });

      await ctx.reply(
        [
          "🏦 Treasury Balance",
          "",
          `On-chain INJ: ${injBaseToHuman(treasury.onchainInjBase)} INJ`,
          `Reserved INJ: ${injBaseToHuman(treasury.reservedInjBase)} INJ`,
          `Available INJ: ${injBaseToHuman(available)} INJ`,
          `Gas Buffer: ${injBaseToHuman(treasury.gasBufferInjBase)} INJ`,
          "",
          `FLW NGN: NGN ${koboToNgnString(treasury.flwAvailableNgnKobo)}`,
          `Reserved NGN: NGN ${koboToNgnString(treasury.reservedNgnKobo)}`,
          "",
          `Payouts pending: ${pendingPayouts} | failed: ${failedPayouts}`,
          `Last synced: ${treasury.lastSyncedAt.toISOString()}`,
        ].join("\n"),
      );
      break;
    }
    case "pending": {
      const pending = await prisma.order.findMany({
        where: { status: { in: [...OPEN_PENDING_STATUSES] } },
        orderBy: { createdAt: "asc" },
        take: 20,
      });

      if (pending.length === 0) {
        await ctx.reply("No pending orders.");
        return;
      }

      const lines = pending.map((o) => {
        const inj = injBaseToHuman(o.injAmountBase);
        // Per-side NGN convention: BUY = total the customer pays (incl. fee),
        // SELL = gross INJ value (fee deducted from their payout).
        const ngn = koboToNgnString(BigInt(o.ngnAmountKobo));
        const fee = koboToNgnString(BigInt(o.feeKobo));
        const age = formatAge(o.createdAt);
        return `${o.publicId} | ${o.orderType} | ${o.status} | ${inj} INJ | NGN ${ngn} | fee NGN ${fee} | ${age}`;
      });

      await ctx.reply(
        `Pending Orders (${pending.length})\n\n${lines.join("\n")}`,
      );
      break;
    }
    case "failed": {
      const failed = await prisma.order.findMany({
        where: {
          status: { in: ["PAYMENT_FAILED", "SEND_FAILED", "PAYOUT_FAILED", "MANUAL_REVIEW", "DEPOSIT_MISMATCH"] },
        },
        orderBy: { createdAt: "desc" },
        take: 20,
      });

      if (failed.length === 0) {
        await ctx.reply("No failed orders. 🎉");
        return;
      }

      const lines = failed.map(
        (o) => `${o.publicId} | ${o.orderType} | ${o.status} | ${o.createdAt.toISOString().slice(0, 16).replace("T", " ")}`,
      );

      await ctx.reply(
        `Failed Orders (${failed.length})\n\n${lines.join("\n")}`,
      );
      break;
    }
    case "users": {
      await ctx.reply(await buildUsersStats());
      break;
    }
    case "revenue": {
      await ctx.reply(await buildRevenueStats());
      break;
    }
    case "halt": {
      const { setMaintenanceMode } = await import("../config/env.js");
      setMaintenanceMode(true);
      await ctx.reply("⛔ Trading halted. All non-admin users will be blocked.");
      break;
    }
    case "resume": {
      const { setMaintenanceMode } = await import("../config/env.js");
      setMaintenanceMode(false);
      await ctx.reply("✅ Trading resumed.");
      break;
    }
    case "cb": {
      const { listOpenChargebacks, formatChargebackListLine } = await import("../services/chargebacks.js");
      const rows = await listOpenChargebacks();
      if (rows.length === 0) {
        await ctx.reply("No open chargebacks.\n\n/cb_add <flwId> pulls one from Flutterwave.");
        return;
      }
      await ctx.reply(
        ["Open chargebacks (soonest deadline first)", "", ...rows.map(formatChargebackListLine)].join("\n"),
      );
      break;
    }
    case "card": {
      const view = await buildCardAccessView();
      await ctx.reply(view.text, view.keyboard ? { reply_markup: view.keyboard } : undefined);
      break;
    }
    default:
      await ctx.reply(`Admin action: ${action}`);
  }
}

async function handleDisputeCallback(ctx: MyContext, data: string): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }
  const { stageCardAction, stageChargebackAction } = await import("./admin/dispute-commands.js");
  const { getEnv } = await import("../config/env.js");
  const confirmHint = getEnv().REQUIRE_ADMIN_2FA
    ? "confirm <authenticator code>"
    : "confirm";

  if (data.startsWith("cd:")) {
    const [, mode, userId] = data.split(":");
    if (!userId || (mode !== "on" && mode !== "off")) return;
    const { trustSnapshot } = await import("../services/card-access.js");
    const snapshot = await trustSnapshot(userId);
    stageCardAction(ctx.from.id, {
      userId,
      enabled: mode === "on",
      reason: mode === "on" ? "Enabled from the Card Access menu" : "Disabled from the Card Access menu",
      snapshot,
    });
    await ctx.reply(`Plan: turn card ${mode} for that user.\nSend /card ${confirmHint} to apply.`);
    return;
  }

  const [, action, chargebackId] = data.split(":");
  if (!chargebackId) return;
  const row = await prisma.chargebackEvent.findUnique({ where: { id: chargebackId } });
  if (!row) {
    await ctx.reply("That chargeback is no longer on file.");
    return;
  }
  if (action === "ev") {
    const { buildChargebackAlert } = await import("../services/chargebacks.js");
    await ctx.reply(await buildChargebackAlert(row.id));
    return;
  }
  if (action === "acc") {
    stageChargebackAction(ctx.from.id, { flwId: row.flwId, action: "accept" });
    await ctx.reply(`Plan: accept chargeback ${row.flwId}.\nSend /cb_accept ${confirmHint} to apply.`);
    return;
  }
  if (action === "unf") {
    stageChargebackAction(ctx.from.id, { flwId: row.flwId, action: "unfreeze" });
    await ctx.reply(`Plan: unfreeze the user on ${row.flwId}. Card stays off.\nSend /cb_unfreeze ${confirmHint} to apply.`);
    return;
  }
  await ctx.reply(`Decline with a proof link:\n/cb_decline ${row.flwId} https://...`);
}

async function buildCardAccessView(): Promise<{
  text: string;
  keyboard?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
}> {
  const { listCardCandidates, listCardEnabled } = await import("../services/card-access.js");
  const [candidates, enabled] = await Promise.all([
    listCardCandidates(15),
    listCardEnabled(15),
  ]);
  const lines = ["Card access", ""];
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  if (candidates.length === 0) {
    lines.push("Candidates: none match the suggested criteria right now.");
  } else {
    lines.push("Candidates (suggested criteria, you still decide):");
    for (const user of candidates) {
      const name = user.username ? `@${user.username}` : user.telegramId;
      lines.push(
        `  ${name} | ${user.snapshot.completedBankOrUssd} bank/USSD | ${user.snapshot.accountAgeDays}d`,
      );
      keyboard.push([{ text: `Enable ${name}`, callback_data: `cd:on:${user.id}` }]);
    }
  }
  lines.push("");
  if (enabled.length === 0) {
    lines.push("Enabled: none.");
  } else {
    lines.push("Enabled:");
    for (const user of enabled) {
      const name = user.username ? `@${user.username}` : user.telegramId;
      lines.push(`  ${name}`);
      keyboard.push([{ text: `Disable ${name}`, callback_data: `cd:off:${user.id}` }]);
    }
  }
  lines.push("", "Or: /card <telegram id or @username> on|off <reason>");
  return {
    text: lines.join("\n"),
    keyboard: keyboard.length > 0 ? { inline_keyboard: keyboard } : undefined,
  };
}

async function buildUsersStats(): Promise<string> {
  const [totalUsers, bannedUsers, usersWithWallets, totalOrders, activeFlags] =
    await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { isBanned: true } }),
      prisma.user.count({ where: { injAddress: { not: null } } }),
      prisma.order.count(),
      prisma.riskFlag.count({ where: { active: true } }),
    ]);

  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const [newToday, newWeek] = await Promise.all([
    prisma.user.count({ where: { createdAt: { gte: dayAgo } } }),
    prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
  ]);

  // Deep per-user stats: order counts and NGN volume per user.
  const perUser = await prisma.user.findMany({
    take: 15,
    orderBy: { createdAt: "desc" },
    include: {
      _count: { select: { orders: true, bankAccounts: true } },
      orders: { select: { ngnAmountKobo: true, orderType: true, status: true } },
      riskFlags: { where: { active: true }, take: 3 },
    },
  });

  const lines = perUser.map((u) => {
    const completed = u.orders.filter((o) => o.status === "COMPLETED");
    const volKobo = completed.reduce(
      (acc, o) => acc + BigInt(o.ngnAmountKobo),
      0n,
    );
    const buys = u.orders.filter((o) => o.orderType === "BUY").length;
    const sells = u.orders.filter((o) => o.orderType === "SELL").length;
    const flag = u.riskFlags.length > 0 ? " ⚠️" : "";
    const banned = u.isBanned ? " 🚫" : "";
    return (
      `${u.firstName ?? u.username ?? u.telegramId}${flag}${banned}\n` +
      `  TG: ${u.telegramId} | wallet: ${u.injAddress ? "✓" : "✗"} | banks: ${u._count.bankAccounts}\n` +
      `  orders: ${u._count.orders} (B${buys}/S${sells}, ${completed.length} done) | vol: NGN ${koboToNgnString(volKobo)}`
    );
  });

  return [
    "👥 Users",
    "",
    `Total: ${totalUsers} (banned: ${bannedUsers})`,
    `With wallets: ${usersWithWallets}`,
    `New: ${newToday} today / ${newWeek} this week`,
    `Orders placed all-time: ${totalOrders}`,
    `Active risk flags: ${activeFlags}`,
    "",
    "— Recent users (up to 15) —",
    ...(lines.length > 0 ? lines : ["None yet."]),
  ].join("\n");
}

async function buildRevenueStats(): Promise<string> {
  // Revenue = actual FEES_NGN ledger postings (booked at payment capture /
  // payout time), NOT feeKobo summed over COMPLETED orders — a paid order
  // stuck in PENDING/SENDING is still real revenue.
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: "FEES_NGN", direction: "credit" },
    select: { amountBase: true, createdAt: true },
  });

  const now = Date.now();
  let totalFees = 0n;
  let fees24h = 0n;
  let fees7d = 0n;
  for (const e of entries) {
    const amt = BigInt(e.amountBase);
    totalFees += amt;
    const ageMs = now - e.createdAt.getTime();
    if (ageMs <= 24 * 3600 * 1000) fees24h += amt;
    if (ageMs <= 7 * 24 * 3600 * 1000) fees7d += amt;
  }

  const completed = await prisma.order.count({ where: { status: "COMPLETED" } });
  const buys = await prisma.order.count({ where: { status: "COMPLETED", orderType: "BUY" } });
  const sells = completed - buys;

  const lossEntries = await prisma.ledgerEntry.findMany({
    where: {
      account: { in: ["CHARGEBACK_LOSS_NGN", "CHARGEBACK_FEES_NGN"] },
      direction: "debit",
    },
    select: { amountBase: true, createdAt: true, account: true },
  });
  let lossAll = 0n;
  let loss7d = 0n;
  for (const entry of lossEntries) {
    const amt = BigInt(entry.amountBase);
    lossAll += amt;
    if (now - entry.createdAt.getTime() <= 7 * 24 * 3600 * 1000) loss7d += amt;
  }
  const netAll = totalFees > lossAll ? totalFees - lossAll : 0n;

  return [
    "💰 Revenue (platform fees)",
    "",
    `Fees 24h: NGN ${koboToNgnString(fees24h)}`,
    `Fees 7d: NGN ${koboToNgnString(fees7d)}`,
    `Fees all-time: NGN ${koboToNgnString(totalFees)}`,
    `Chargeback losses 7d: NGN ${koboToNgnString(loss7d)}`,
    `Chargeback losses all-time: NGN ${koboToNgnString(lossAll)}`,
    `Net fees (fees − chargeback losses): NGN ${koboToNgnString(netAll)}`,
    "",
    `Completed orders: ${completed} (B${buys}/S${sells})`,
  ].join("\n");
}
