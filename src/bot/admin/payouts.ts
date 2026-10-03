import { InlineKeyboard } from "grammy";
import type { MyContext } from "../bot.js";
import { isAdmin } from "./utils.js";
import { PayoutActionError } from "../../services/payout-retry.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ module: "admin-payouts" });

function splitAction(action: string): { name: string; arg: string } {
  const index = action.indexOf(":");
  if (index === -1) return { name: action, arg: "" };
  return { name: action.slice(0, index), arg: action.slice(index + 1) };
}

function actionError(err: unknown): string {
  if (err instanceof PayoutActionError) return err.message;
  log.error({ err }, "Payout admin action failed");
  return (err as Error)?.message || "Something went wrong.";
}

function keyboardFrom(buttons: Array<{ text: string; callback_data: string }>): InlineKeyboard {
  const kb = new InlineKeyboard();
  buttons.forEach((button, index) => {
    if (index > 0) kb.row();
    kb.text(button.text, button.callback_data);
  });
  return kb;
}

export async function handlePayoutAdminCallback(ctx: MyContext, action: string): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }

  const { name, arg } = splitAction(action);
  const adminId = ctx.from.id;

  try {
    if (name === "payouts") {
      const { renderStuckPayouts } = await import("../../services/payout-retry.js");
      const view = await renderStuckPayouts();
      await ctx.reply(view.text, {
        reply_markup: view.buttons.length > 0 ? keyboardFrom(view.buttons) : undefined,
      });
      return;
    }

    if (name === "retryno") {
      const { clearPendingRetryPlan } = await import("../../services/payout-retry.js");
      clearPendingRetryPlan(adminId);
      await ctx.reply("Retry cancelled.");
      return;
    }

    if (name === "pd" && arg) {
      const { renderPayoutDetails } = await import("../../services/payout-retry.js");
      await ctx.reply(await renderPayoutDetails(arg));
      return;
    }

    if (name === "retry" && arg) {
      const { planPayoutRetry } = await import("../../services/payout-retry.js");
      const { getEnv } = await import("../../config/env.js");
      const plan = await planPayoutRetry(arg, { stageFor: adminId });
      const kb = new InlineKeyboard();
      if (plan.eligible && !getEnv().REQUIRE_ADMIN_2FA) {
        kb.text("✅ Confirm retry", `a:retryok:${plan.publicId}`).text("Cancel", "a:retryno");
      } else if (plan.suggestSync) {
        kb.text("🔄 Sync status", `a:sync:${plan.publicId}`);
      } else if (plan.suggestRequeue) {
        kb.text("🔁 Requeue job", `a:requeue:${plan.publicId}`);
      } else {
        kb.text("Stuck Payouts", "a:payouts");
      }
      await ctx.reply(plan.message, { reply_markup: kb });
      return;
    }

    if (name === "retryok" && arg) {
      const { executePayoutRetry } = await import("../../services/payout-retry.js");
      const { getEnv } = await import("../../config/env.js");
      if (getEnv().REQUIRE_ADMIN_2FA) {
        await ctx.reply("Send /retrypayout followed by the 6-digit code.");
        return;
      }
      const result = await executePayoutRetry({ publicId: arg, adminTelegramId: adminId });
      await ctx.reply(`✅ Retry queued for ${result.publicId} as ${result.newReference}.`);
      return;
    }

    if (name === "sync" && arg) {
      const { syncPayoutStatus } = await import("../../services/payout-retry.js");
      await ctx.reply(await syncPayoutStatus(arg));
      return;
    }

    if (name === "requeue" && arg) {
      const { requeuePayoutJob, stageRetryPlan } = await import("../../services/payout-retry.js");
      const { getEnv } = await import("../../config/env.js");
      if (getEnv().REQUIRE_ADMIN_2FA) {
        stageRetryPlan(adminId, arg, Date.now(), "requeue");
        await ctx.reply("Send /retrypayout and the 6-digit code to requeue this job. The plan expires in 5 minutes.");
        return;
      }
      await requeuePayoutJob({ publicId: arg, adminTelegramId: adminId });
      await ctx.reply(`✅ Requeued the payout job for ${arg}.`);
      return;
    }

    await ctx.reply("Unknown payout action.");
  } catch (err) {
    await ctx.reply(actionError(err));
  }
}

export async function handleRetryPayoutCommand(ctx: MyContext): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }

  const arg = String(ctx.match ?? "").trim();
  const code = arg.match(/^\d{6}$/)?.[0];

  try {
    if (code) {
      const { peekRetryPlan, executePayoutRetry, requeuePayoutJob, consumeRetryPlan } = await import(
        "../../services/payout-retry.js"
      );
      const pending = peekRetryPlan(ctx.from.id);
      if (!pending) {
        await ctx.reply("Nothing waiting for a code. Open Stuck Payouts and tap Retry first.");
        return;
      }
      if (pending.action === "requeue") {
        await requeuePayoutJob({
          publicId: pending.publicId,
          adminTelegramId: ctx.from.id,
          totpCode: code,
        });
        consumeRetryPlan(ctx.from.id, pending.publicId, Date.now(), "requeue");
        await ctx.reply(`✅ Requeued the payout job for ${pending.publicId}.`);
        return;
      }
      const result = await executePayoutRetry({
        publicId: pending.publicId,
        adminTelegramId: ctx.from.id,
        totpCode: code,
      });
      await ctx.reply(`✅ Retry queued for ${result.publicId} as ${result.newReference}.`);
      return;
    }

    if (!arg) {
      await ctx.reply("Usage: /retrypayout <order-id> or, after a plan is shown, /retrypayout <6-digit code>.");
      return;
    }

    const { planPayoutRetry } = await import("../../services/payout-retry.js");
    const plan = await planPayoutRetry(arg, { stageFor: ctx.from.id });
    await ctx.reply(plan.message);
  } catch (err) {
    await ctx.reply(actionError(err));
  }
}
