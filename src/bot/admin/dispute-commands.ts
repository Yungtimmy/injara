import type { Bot } from "grammy";
import type { MyContext } from "../bot.js";
import { prisma } from "../../db/prisma.js";
import { isAdmin } from "./utils.js";
import { verifyTOTP } from "../../utils/totp.js";
import { getEnv } from "../../config/env.js";
import {
  acceptChargeback,
  declineChargeback,
  linkChargeback,
  processFlwChargeback,
  unfreezeChargebackUser,
  ChargebackError,
} from "../../services/chargebacks.js";
import {
  findUserByTelegramOrUsername,
  formatTrustCard,
  setCardAccess,
  trustSnapshot,
  CardAccessError,
} from "../../services/card-access.js";
import { notifyUserText } from "../../services/notifications.js";

interface PendingCard {
  userId: string;
  enabled: boolean;
  reason: string;
  snapshot: unknown;
}

interface PendingChargeback {
  flwId: string;
  action: "accept" | "decline" | "unfreeze";
  proofUrl?: string;
}

const pendingCards = new Map<number, PendingCard>();
const pendingChargebacks = new Map<number, PendingChargeback>();

function totpOk(token: string | undefined): string | null {
  const env = getEnv();
  if (!env.REQUIRE_ADMIN_2FA) return null;
  if (!env.ADMIN_TOTP_SECRET) return "Admin 2FA is on but ADMIN_TOTP_SECRET is empty.";
  if (!token || !verifyTOTP(token.replace(/\s/g, ""), env.ADMIN_TOTP_SECRET)) {
    return "That authenticator code is missing or wrong.";
  }
  return null;
}

async function adminUserId(telegramId: number): Promise<string> {
  const user = await prisma.user.findUnique({ where: { telegramId: String(telegramId) } });
  if (!user) throw new Error("Admin user row missing. Send /start once in this chat.");
  return user.id;
}

export function registerDisputeCommands(bot: Bot<MyContext>): void {
  bot.command("card", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("Not authorized.");
    const parts = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    const head = (parts[0] ?? "").toLowerCase();

    if (head === "confirm") {
      const pending = pendingCards.get(ctx.from.id);
      if (!pending) return ctx.reply("Nothing pending. Run /card <user> on|off first.");
      const totpError = totpOk(parts[1]);
      if (totpError) return ctx.reply(totpError);
      pendingCards.delete(ctx.from.id);
      try {
        const adminId = await adminUserId(ctx.from.id);
        const result = await setCardAccess({
          userId: pending.userId,
          enabled: pending.enabled,
          adminUserId: adminId,
          actorType: "admin",
          reason: pending.reason,
          criteriaSnapshot: pending.snapshot,
        });
        await ctx.reply(
          result.changed
            ? `Card ${pending.enabled ? "enabled" : "disabled"} for that user.`
            : "Card access was already in that state.",
        );
      } catch (err) {
        await ctx.reply(err instanceof CardAccessError ? err.message : "Could not update card access.");
      }
      return;
    }

    if (parts.length === 0) {
      return ctx.reply(
        [
          "Usage: /card <telegram-id or @username>",
          "/card <user> on <reason>",
          "/card <user> off <reason>",
          "Then /card confirm, plus your authenticator code when 2FA is on.",
        ].join("\n"),
      );
    }

    const user = await findUserByTelegramOrUsername(parts[0]!);
    if (!user) return ctx.reply("No user with that Telegram id or username.");

    const mode = (parts[1] ?? "").toLowerCase();
    if (mode === "on" || mode === "off") {
      const reason = parts.slice(2).join(" ").trim();
      if (reason.length < 3) {
        return ctx.reply("Add a short reason: /card <user> on trusted after 3 bank buys");
      }
      const snapshot = await trustSnapshot(user.id);
      pendingCards.set(ctx.from.id, {
        userId: user.id,
        enabled: mode === "on",
        reason,
        snapshot,
      });
      const env = getEnv();
      await ctx.reply(
        [
          formatTrustCard(user, snapshot),
          "",
          `Plan: turn card ${mode}.`,
          env.REQUIRE_ADMIN_2FA
            ? "Send /card confirm <authenticator code> to apply."
            : "Send /card confirm to apply.",
        ].join("\n"),
      );
      return;
    }

    const snapshot = await trustSnapshot(user.id);
    await ctx.reply(
      [
        formatTrustCard(user, snapshot),
        "",
        `Enable: /card ${user.telegramId} on <reason>`,
        `Disable: /card ${user.telegramId} off <reason>`,
      ].join("\n"),
    );
  });

  bot.command("cb_add", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("Not authorized.");
    const flwId = (ctx.match ?? "").trim();
    if (!flwId) return ctx.reply("Usage: /cb_add <flutterwave chargeback id>");
    try {
      await processFlwChargeback({ payload: { source: "poll", chargeback: { id: flwId } } });
      await ctx.reply(`Fetched chargeback ${flwId}. Check Chargebacks in /admin.`);
    } catch (err) {
      await ctx.reply(`Could not fetch that chargeback: ${(err as Error).message}`);
    }
  });

  bot.command("cb_link", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("Not authorized.");
    const [flwId, publicId] = (ctx.match ?? "").trim().split(/\s+/);
    if (!flwId || !publicId) return ctx.reply("Usage: /cb_link <flwId> <order-id>");
    try {
      const adminId = await adminUserId(ctx.from.id);
      await linkChargeback(flwId, publicId, adminId);
      await ctx.reply(`Linked chargeback ${flwId} to ${publicId}.`);
    } catch (err) {
      await ctx.reply(err instanceof ChargebackError ? err.message : "Could not link that chargeback.");
    }
  });

  bot.command("cb_accept", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("Not authorized.");
    await planOrRunChargeback(ctx, "accept");
  });

  bot.command("cb_decline", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("Not authorized.");
    await planOrRunChargeback(ctx, "decline");
  });

  bot.command("cb_unfreeze", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("Not authorized.");
    await planOrRunChargeback(ctx, "unfreeze");
  });
}

async function planOrRunChargeback(
  ctx: MyContext,
  action: PendingChargeback["action"],
): Promise<void> {
  if (!ctx.from) return;
  const rawMatch = typeof ctx.match === "string" ? ctx.match : "";
  const parts = rawMatch.trim().split(/\s+/).filter(Boolean);
  if ((parts[0] ?? "").toLowerCase() === "confirm") {
    const pending = pendingChargebacks.get(ctx.from.id);
    if (!pending || pending.action !== action) {
      await ctx.reply(`Nothing pending. Run /cb_${action === "unfreeze" ? "unfreeze" : action} first.`);
      return;
    }
    const totpError = totpOk(parts[1]);
    if (totpError) {
      await ctx.reply(totpError);
      return;
    }
    pendingChargebacks.delete(ctx.from.id);
    try {
      const adminId = await adminUserId(ctx.from.id);
      if (pending.action === "accept") {
        await acceptChargeback(
          pending.flwId,
          adminId,
          "Accepted from Injara admin. Value was not kept.",
        );
        await ctx.reply(`Accepted chargeback ${pending.flwId}.`);
      } else if (pending.action === "decline") {
        await declineChargeback(
          pending.flwId,
          adminId,
          pending.proofUrl ?? "",
          "Declined from Injara admin. Proof attached.",
        );
        await ctx.reply(`Declined chargeback ${pending.flwId}.`);
      } else {
        const result = await unfreezeChargebackUser(pending.flwId, adminId);
        if (result.telegramId) {
          await notifyUserText(
            result.telegramId,
            "Dispute review updated. Your account is active again. Card payments stay off until an admin enables them.",
          );
        }
        await ctx.reply(`Unfroze the user on chargeback ${pending.flwId}. Card stays off.`);
      }
    } catch (err) {
      const message = err instanceof ChargebackError ? err.message : (err as Error).message;
      await ctx.reply(message || "Chargeback action failed.");
    }
    return;
  }

  const flwId = parts[0];
  if (!flwId) {
    await ctx.reply(
      action === "decline"
        ? "Usage: /cb_decline <flwId> <https proof url>"
        : `Usage: /cb_${action === "unfreeze" ? "unfreeze" : action} <flwId>`,
    );
    return;
  }
  const proofUrl = action === "decline" ? parts[1] : undefined;
  if (action === "decline" && !proofUrl) {
    await ctx.reply("Decline needs a proof URL: /cb_decline <flwId> https://...");
    return;
  }
  pendingChargebacks.set(ctx.from.id, { flwId, action, proofUrl });
  const env = getEnv();
  await ctx.reply(
    [
      `Plan: ${action} chargeback ${flwId}.`,
      action === "accept"
        ? "This tells Flutterwave to refund the customer from the held funds. It does not send a second refund."
        : "",
      env.REQUIRE_ADMIN_2FA
        ? `/cb_${action === "unfreeze" ? "unfreeze" : action} confirm <authenticator code>`
        : `/cb_${action === "unfreeze" ? "unfreeze" : action} confirm`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

/** Button confirmations from the chargeback alert reuse the same pending slot. */
export function stageChargebackAction(
  adminTelegramId: number,
  plan: PendingChargeback,
): void {
  pendingChargebacks.set(adminTelegramId, plan);
}

export function stageCardAction(adminTelegramId: number, plan: PendingCard): void {
  pendingCards.set(adminTelegramId, plan);
}
