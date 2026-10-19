import type { MyContext } from "./bot.js";
import { prisma } from "../db/prisma.js";
import { injBaseToHuman, koboToNgnString, sellPayoutFromOrder, wholeNumericToBigInt } from "../domain/money.js";
import { FLW_PAYOUT_FEE_KOBO } from "../config/constants.js";
import { mainMenu, supportKeyboard } from "./menus.js";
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
  } else if (data.startsWith("r:")) {
    const { handleReferralCallback } = await import("./referrals.js");
    await handleReferralCallback(ctx, data);
  } else if (data.startsWith("a:")) {
    await handleAdminCallback(ctx, data.slice(2));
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

  const lines = orders.map((o) => {
    const inj = injBaseToHuman(o.injAmountBase);
    // NGN that changed hands for the user: BUY = amount charged,
    // SELL = payout received (net of platform + FLW fees).
    const ngn =
      o.orderType === "BUY"
        ? koboToNgnString(o.ngnAmountKobo)
        : koboToNgnString(sellPayoutFromOrder(o, FLW_PAYOUT_FEE_KOBO));
    return `${o.publicId} | ${o.orderType} | ${o.status} | ${inj} INJ | NGN ${ngn}`;
  });

  await ctx.reply(
    `Recent Orders\n\n${lines.join("\n")}`,
    { reply_markup: mainMenu() },
  );
}

/** Help text, shared by the HELP menu button and the /help command. */
export async function replyHelp(ctx: MyContext): Promise<void> {
  const { getEnv } = await import("../config/env.js");
  const helpText = [
    "Injara Help",
    "",
    "Buy INJ:",
    "1. Click 'Buy INJ' or send /buy",
    "2. Enter amount of INJ you want",
    "3. Confirm the quote (locked for 3 minutes)",
    "4. Pay via Flutterwave (card, bank transfer, USSD)",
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
    "/support - Injara support group",
    "/cancel - cancel your open order",
    ...(getEnv().REFERRALS_ENABLED ? ["/referrals - your link, earnings, and withdrawal"] : []),
    "",
    "Important:",
    "- No-KYC limit: NGN 100,000 per order/day",
    "- Lifetime limit: NGN 500,000",
    "- Payment window: 45 minutes",
    "- Deposit window: 15 minutes",
    "",
    `Support: ${getEnv().SUPPORT_URL}`,
  ].join("\n");

  await ctx.reply(helpText, { reply_markup: mainMenu() });
}

/** /support replies with the same group URL the SUPPORT button opens. */
export async function replySupport(ctx: MyContext): Promise<void> {
  const { getEnv } = await import("../config/env.js");
  const url = getEnv().SUPPORT_URL;
  await ctx.reply(`Open the Injara support group:\n${url}`, {
    reply_markup: supportKeyboard(),
  });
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

  if (action === "referrals" || action.startsWith("rfreeze:") || action.startsWith("runfreeze:")) {
    const { handleReferralAdminCallback } = await import("./referrals.js");
    await handleReferralAdminCallback(ctx, action);
    return;
  }

  if (
    action === "stale" ||
    action === "staleok" ||
    action === "staleyes" ||
    action === "staleno" ||
    action === "recon" ||
    action === "reconyes" ||
    action === "reconno"
  ) {
    const { handleReservationAdminCallback } = await import("./admin/reservations.js");
    await handleReservationAdminCallback(ctx, action);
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

      const { InlineKeyboard } = await import("grammy");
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
        {
          reply_markup: new InlineKeyboard()
            .text("Stale reservations", "a:stale")
            .row()
            .text("Reconcile reservations", "a:recon"),
        },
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
    default:
      await ctx.reply(`Admin action: ${action}`);
  }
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

  // Per-user counts come from groupBy so a busy user does not pull every
  // order row into the bot process.
  const perUser = await prisma.user.findMany({
    take: 15,
    orderBy: { createdAt: "desc" },
    include: {
      _count: { select: { orders: true, bankAccounts: true } },
      riskFlags: { where: { active: true }, take: 3 },
    },
  });
  const userIds = perUser.map((user) => user.id);
  const grouped = userIds.length
    ? await prisma.order.groupBy({
        by: ["userId", "orderType", "status"],
        where: { userId: { in: userIds } },
        _count: { _all: true },
        _sum: { ngnAmountKobo: true },
      })
    : [];

  const lines = perUser.map((u) => {
    const rows = grouped.filter((row) => row.userId === u.id);
    const completed = rows.filter((row) => row.status === "COMPLETED");
    const volKobo = completed.reduce(
      (acc, row) => acc + (row._sum.ngnAmountKobo ?? 0n),
      0n,
    );
    const buys = rows
      .filter((row) => row.orderType === "BUY")
      .reduce((count, row) => count + row._count._all, 0);
    const sells = rows
      .filter((row) => row.orderType === "SELL")
      .reduce((count, row) => count + row._count._all, 0);
    const completedCount = completed.reduce((count, row) => count + row._count._all, 0);
    const flag = u.riskFlags.length > 0 ? " ⚠️" : "";
    const banned = u.isBanned ? " 🚫" : "";
    return (
      `${u.firstName ?? u.username ?? u.telegramId}${flag}${banned}\n` +
      `  TG: ${u.telegramId} | wallet: ${u.injAddress ? "✓" : "✗"} | banks: ${u._count.bankAccounts}\n` +
      `  orders: ${u._count.orders} (B${buys}/S${sells}, ${completedCount} done) | vol: NGN ${koboToNgnString(volKobo)}`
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
  // stuck in PENDING/SENDING is still real revenue. The sum stays in
  // Postgres so the admin screen does not load every fee row.
  const now = Date.now();
  const dayAgo = new Date(now - 24 * 3600 * 1000);
  const weekAgo = new Date(now - 7 * 24 * 3600 * 1000);
  const rows = await prisma.$queryRaw<Array<{ total: string; day: string; week: string }>>`
    SELECT
      COALESCE(SUM(amount_base::numeric), 0)::text AS total,
      COALESCE(SUM(amount_base::numeric) FILTER (WHERE created_at >= ${dayAgo}), 0)::text AS day,
      COALESCE(SUM(amount_base::numeric) FILTER (WHERE created_at >= ${weekAgo}), 0)::text AS week
    FROM ledger_entries
    WHERE account::text = 'FEES_NGN'
      AND direction::text = 'credit'
  `;
  const row = rows[0] ?? { total: "0", day: "0", week: "0" };
  const totalFees = wholeNumericToBigInt(row.total);
  const fees24h = wholeNumericToBigInt(row.day);
  const fees7d = wholeNumericToBigInt(row.week);

  const completed = await prisma.order.count({ where: { status: "COMPLETED" } });
  const buys = await prisma.order.count({ where: { status: "COMPLETED", orderType: "BUY" } });
  const sells = completed - buys;

  return [
    "💰 Revenue (platform fees)",
    "",
    `Fees 24h: NGN ${koboToNgnString(fees24h)}`,
    `Fees 7d: NGN ${koboToNgnString(fees7d)}`,
    `Fees all-time: NGN ${koboToNgnString(totalFees)}`,
    "",
    `Completed orders: ${completed} (B${buys}/S${sells})`,
  ].join("\n");
}
