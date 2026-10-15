import { Context, SessionFlavor, session } from "grammy";
import {
  type Conversation,
  type ConversationFlavor,
  conversations,
  createConversation,
} from "@grammyjs/conversations";
import { RedisAdapter } from "@grammyjs/storage-redis";
import { limit } from "@grammyjs/ratelimiter";
import { Bot } from "grammy";
import { getEnv } from "../config/env.js";
import { getRedis } from "../redis/client.js";
import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { buyConversation } from "./conversations/buy.js";
import { sellConversation } from "./conversations/sell.js";
import { collectEmailConversation } from "./conversations/collect-email.js";
import { manageBanksConversation } from "./conversations/manage-banks.js";
import { withdrawConversation } from "./conversations/withdraw.js";
import { mainMenu, adminMenu } from "./menus.js";
import { handleCallbacks } from "./callbacks.js";
import { registerSlashCommands } from "./commands.js";
import { isAdmin } from "./admin/utils.js";
import { assignWalletToUser } from "../services/wallet.js";

const log = childLogger({ module: "bot" });

/**
 * Pending /release plans per admin id (two-step confirm). In-memory by
 * design: a restart just means the admin re-runs /release, and the execute
 * path re-vets the order anyway (planRelease + CAS) so a stale plan cannot
 * release the wrong thing.
 */
const pendingReleases = new Map<number, { publicId: string; fromStatus: string }>();

export type SessionData = Record<string, never>;
export type BaseContext = Context & SessionFlavor<SessionData>;
export type MyContext = BaseContext & ConversationFlavor<BaseContext>;
export type MyConversation = Conversation<BaseContext>;

export function createBot(): Bot<MyContext> {
  const env = getEnv();
  const bot = new Bot<MyContext>(env.TELEGRAM_BOT_TOKEN);

  const redis = getRedis();
  const storage = new RedisAdapter({
    instance: redis,
  });

  bot.use(
    session({
      storage,
      initial: (): SessionData => ({}),
    }),
  );

  bot.use(
    limit({
      timeFrame: 60_000,
      limit: 20,
      keyGenerator: (ctx) => String(ctx.from?.id ?? 0),
    }),
  );

  bot.use(async (ctx, next) => {
    if (!ctx.from) return;

    const user = await prisma.user.upsert({
      where: { telegramId: String(ctx.from.id) },
      create: {
        telegramId: String(ctx.from.id),
        username: ctx.from.username,
        firstName: ctx.from.first_name,
        lastName: ctx.from.last_name,
      },
      update: {
        username: ctx.from.username,
        firstName: ctx.from.first_name,
        lastName: ctx.from.last_name,
      },
    });

    if (user.isBanned) {
      return ctx.reply("Your account has been suspended. Contact support.");
    }

    const env = getEnv();
    if (env.MAINTENANCE_MODE && !isAdmin(ctx.from.id)) {
      return ctx.reply("System is under maintenance. Please try again later.");
    }

    // Private-beta gate is INERT unless explicitly enabled (public launch
    // default). ALLOWED_TELEGRAM_IDS alone does nothing anymore.
    if (
      env.ENABLE_TELEGRAM_ALLOWLIST &&
      env.ALLOWED_TELEGRAM_IDS &&
      !env.ALLOWED_TELEGRAM_IDS.split(",").includes(String(ctx.from.id))
    ) {
      return ctx.reply("You are not in the allowed list. This is a private beta.");
    }

    return next();
  });

  bot.use(conversations() as any);
  bot.use(createConversation(buyConversation as any, "buy") as any);
  bot.use(createConversation(sellConversation as any, "sell") as any);
  bot.use(createConversation(collectEmailConversation as any, "collect-email") as any);
  bot.use(createConversation(manageBanksConversation as any, "manage-banks") as any);
  bot.use(createConversation(withdrawConversation as any, "withdraw") as any);

  bot.command("start", async (ctx) => {
    log.info("Received /start from %s", ctx.from?.id);
    try {
      const userId = String(ctx.from?.id);

      const user = await prisma.user.findUnique({ where: { telegramId: userId } });
      if (!user) {
        await ctx.reply("Something went wrong. Please try again.");
        return;
      }

      try {
        const { recordFirstStart } = await import("../services/referrals.js");
        const payload = typeof ctx.match === "string" ? ctx.match : "";
        await recordFirstStart(user.id, payload);
      } catch (err) {
        log.error({ err }, "Failed to record referral start");
      }

      try {
        await assignWalletToUser(user.id);
      } catch (err) {
        log.error({ err }, "Failed to generate wallet");
        await ctx.reply("Failed to generate wallet. Please contact support.", {
          reply_markup: mainMenu(),
        });
        return;
      }

      const { sendWelcome } = await import("./welcome.js");
      await sendWelcome(ctx);
      log.info("Replied to /start from %s", ctx.from?.id);
    } catch (err) {
      log.error({ err }, "Failed to reply to /start");
    }
  });

  bot.command("cancel", async (ctx) => {
    await ctx.conversation.exit("buy");
    await ctx.conversation.exit("sell");
    await ctx.conversation.exit("collect-email");

    if (!ctx.from) return;
    const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) } });
    if (!user) {
      await ctx.reply("Cancelled.", { reply_markup: mainMenu() });
      return;
    }

    try {
      const { findLatestOpenOrder, cancelOrder } = await import("../services/orders.js");
      const open = await findLatestOpenOrder(user.id);
      if (!open) {
        await ctx.reply("You have no open order to cancel.", { reply_markup: mainMenu() });
        return;
      }
      const result = await cancelOrder(open.id, user.id);
      await ctx.reply(
        `${result.message}\n\nOrder: ${open.publicId}`,
        { reply_markup: mainMenu() },
      );
    } catch (err) {
      const { friendlyOrderError } = await import("../services/orders.js");
      log.error({ err }, "/cancel failed");
      await ctx.reply(friendlyOrderError(err), { reply_markup: mainMenu() });
    }
  });

  // /back (and the menu Back button) return to the welcome screen.
  bot.command("back", async (ctx) => {
    const { sendWelcome } = await import("./welcome.js");
    await sendWelcome(ctx);
  });

  // Admin: /release <publicId> — vet and release a stuck reservation.
  // Two-step: the first call shows the plan (order, held amount, warnings),
  // /release confirm executes it. Orders already in a payout status need
  // /release confirm force, because releasing cancels the NGN the customer
  // is owed. One-open-slot at a time so concurrent releases can't cross wires.
  bot.command("release", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      return ctx.reply("Not authorized.");
    }

    const { parseReleaseCommand } = await import("../services/payout-retry-rules.js");
    const parsed = parseReleaseCommand(String(ctx.match ?? ""));
    const pending = pendingReleases.get(ctx.from.id);

    if (parsed.kind === "confirm") {
      if (!pending) {
        return ctx.reply("Nothing pending. Run /release <order-id> first.");
      }
      try {
        const { planRelease, executeRelease } = await import("../services/admin-release.js");
        const plan = await planRelease(pending.publicId);
        if (plan.requiresForce && !parsed.force) {
          return ctx.reply(
            [
              "⛔ Refused. This payout is underway. Releasing CANCELS it and the customer loses their INJ.",
              "Use Admin → Stuck Payouts → Retry payout instead.",
              "Only if you are refunding their INJ: /release confirm force",
            ].join("\n"),
          );
        }
        pendingReleases.delete(ctx.from.id);
        const result = await executeRelease(plan);
        const parts: string[] = [];
        if (result.releasedInjBase > 0n) {
          const { injBaseToHuman } = await import("../domain/money.js");
          parts.push(`${injBaseToHuman(result.releasedInjBase.toString())} INJ`);
        }
        if (result.releasedNgnKobo > 0n) {
          const { koboToNgnString } = await import("../domain/money.js");
          parts.push(`NGN ${koboToNgnString(result.releasedNgnKobo)}`);
        }
        await ctx.reply(
          [
            `✅ Released ${parts.join(" + ")} back to available treasury.`,
            `Order ${pending.publicId}: ${pending.fromStatus} → ${result.status}.`,
          ].join("\n"),
        );
      } catch (err) {
        pendingReleases.delete(ctx.from.id);
        const { friendlyOrderError } = await import("../services/orders.js");
        await ctx.reply(friendlyOrderError(err));
      }
      return;
    }

    if (parsed.kind === "usage") {
      return ctx.reply(
        [
          "Usage: /release <order-id>",
          "",
          "Vets a stuck order and shows what it holds. Follow with",
          "/release confirm to move the reservation back to available.",
          "Payouts already underway need /release confirm force, and only",
          "when you are refunding the customer's INJ. Prefer Stuck Payouts →",
          "Retry payout.",
          "",
          "Tip: /reservations lists orders currently holding funds.",
        ].join("\n"),
      );
    }

    try {
      const { planRelease } = await import("../services/admin-release.js");
      const plan = await planRelease(parsed.publicId);
      pendingReleases.set(ctx.from.id, {
        publicId: plan.order.publicId,
        fromStatus: plan.order.status,
      });

      const lines = [
        `Order: ${plan.order.publicId} (${plan.order.orderType}, ${plan.order.status})`,
        `Holds: ${plan.heldHuman}`,
        `Will move: ${plan.order.status} → ${plan.targetStatus}, reservation → available`,
      ];
      if (plan.warnings.length > 0) {
        lines.push("", "⚠️ Warnings:", ...plan.warnings.map((w) => `• ${w}`));
      }
      lines.push(
        "",
        plan.requiresForce
          ? "Send /release confirm force to execute. Plain /release confirm will be refused."
          : "Send /release confirm to execute.",
      );
      await ctx.reply(lines.join("\n"));
    } catch (err) {
      const { friendlyOrderError } = await import("../services/orders.js");
      await ctx.reply(friendlyOrderError(err));
    }
  });

  bot.command("retrypayout", async (ctx) => {
    const { handleRetryPayoutCommand } = await import("./admin/payouts.js");
    await handleRetryPayoutCommand(ctx);
  });

  bot.command("testalert", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      return ctx.reply("Not authorized.");
    }
    const { notifyAdmin } = await import("../services/notifications.js");
    await notifyAdmin(`Test alert from /testalert by ${ctx.from.id}`);
    await ctx.reply(
      "Test alert sent. If ADMIN_ALERT_CHAT_ID is unset, it goes to each admin in ADMIN_TELEGRAM_IDS.",
    );
  });

  // Admin: /reservations — list open orders currently holding treasury funds.
  bot.command("reservations", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      return ctx.reply("Not authorized.");
    }

    const { BUY_RESERVED, SELL_RESERVED } = await import("../services/admin-release.js");
    const [buyHolders, sellHolders] = await Promise.all([
      prisma.order.findMany({
        where: { orderType: "BUY", status: { in: [...BUY_RESERVED] } },
        select: { publicId: true, status: true, injAmountBase: true, paymentWindowEndsAt: true },
        orderBy: { createdAt: "asc" },
        take: 15,
      }),
      prisma.order.findMany({
        where: { orderType: "SELL", status: { in: [...SELL_RESERVED] } },
        select: { publicId: true, status: true, ngnAmountKobo: true, feeKobo: true },
        orderBy: { createdAt: "asc" },
        take: 15,
      }),
    ]);

    const { injBaseToHuman, koboToNgnString } = await import("../domain/money.js");
    const lines: string[] = ["Reserved Treasury", ""];

    if (buyHolders.length === 0 && sellHolders.length === 0) {
      lines.push("No open orders hold reservations.");
    } else {
      if (buyHolders.length > 0) {
        lines.push(`INJ (${buyHolders.length}):`);
        for (const o of buyHolders) {
          lines.push(`  ${o.publicId} | ${o.status} | ${injBaseToHuman(o.injAmountBase)} INJ`);
        }
      }
      if (sellHolders.length > 0) {
        lines.push(`NGN (${sellHolders.length}):`);
        for (const o of sellHolders) {
          lines.push(
            `  ${o.publicId} | ${o.status} | NGN ${koboToNgnString(BigInt(o.ngnAmountKobo) - BigInt(o.feeKobo))}`,
          );
        }
      }
      lines.push("", "Release a dead order with /release <order-id>.");
    }

    await ctx.reply(lines.join("\n"));
  });

  bot.command("admin", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      return ctx.reply("Not authorized.");
    }
    await ctx.reply("Admin Panel", { reply_markup: adminMenu() });
  });

  bot.command("referralfreeze", async (ctx) => {
    const { applyFreeze } = await import("./referrals.js");
    await applyFreeze(ctx, String(ctx.match ?? ""), true);
  });

  bot.command("referralunfreeze", async (ctx) => {
    const { applyFreeze } = await import("./referrals.js");
    await applyFreeze(ctx, String(ctx.match ?? ""), false);
  });

  // /buy /sell /bank /orders /help /support /withdraw — same flows as the menu buttons.
  registerSlashCommands(bot);

  bot.on("callback_query:data", handleCallbacks);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bot.catch((err: any) => {
    log.error({ err }, "Bot error");
  });

  return bot;
}
