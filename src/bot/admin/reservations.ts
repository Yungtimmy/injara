import { InlineKeyboard } from "grammy";
import type { MyContext } from "../bot.js";
import { isAdmin } from "./utils.js";
import { injBaseToHuman, koboToNgnString } from "../../domain/money.js";
import {
  applyReservationReconcile,
  formatReconcilePreview,
  formatReconcileResult,
  previewReservationReconcile,
} from "../../services/reservation-reconcile-run.js";
import {
  formatAmount,
  previewStaleReservations,
  sweepStaleReservations,
} from "../../services/stale-reservation-run.js";
import type { StalePlan } from "../../services/stale-reservation.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ module: "admin-reservations" });

function formatPreview(plan: StalePlan, timeoutMinutes: number): string {
  if (timeoutMinutes < 0) {
    return "Stale-reservation release is turned off (STALE_RESERVATION_RELEASE_MIN).";
  }

  const lines = [
    `Stale reservations (no deposit, no payout, older than ${timeoutMinutes} min)`,
    "",
  ];

  if (plan.releases.length === 0) {
    lines.push("Nothing safe to release.");
  } else {
    const shown = plan.releases.slice(0, 30);
    for (const item of shown) {
      lines.push(`${item.publicId} | ${item.status} | ${formatAmount(item)} | ${item.ageMinutes}m`);
    }
    if (plan.releases.length > shown.length) {
      lines.push(`… and ${plan.releases.length - shown.length} more`);
    }
    const ngn = plan.releases
      .filter((item) => item.asset === "NGN")
      .reduce((sum, item) => sum + item.amount, 0n);
    const inj = plan.releases
      .filter((item) => item.asset === "INJ")
      .reduce((sum, item) => sum + item.amount, 0n);
    lines.push("");
    const totals: string[] = [];
    if (ngn > 0n) totals.push(`NGN ${koboToNgnString(ngn)}`);
    if (inj > 0n) totals.push(`${injBaseToHuman(inj.toString())} INJ`);
    lines.push(`Would release: ${totals.join(" + ")}`);
    lines.push("Orders that are mid-payout, or that already have a deposit, are not in this list.");
  }

  if (plan.referralHoldKobo > 0n) {
    lines.push("", `Referral transfers still holding NGN ${koboToNgnString(plan.referralHoldKobo)} (left alone).`);
  }
  if (plan.unexplainedNgnKobo > 0n || plan.unexplainedInjBase > 0n) {
    const bits: string[] = [];
    if (plan.unexplainedNgnKobo > 0n) bits.push(`NGN ${koboToNgnString(plan.unexplainedNgnKobo)}`);
    if (plan.unexplainedInjBase > 0n) bits.push(`${injBaseToHuman(plan.unexplainedInjBase.toString())} INJ`);
    lines.push(
      "",
      `${bits.join(" and ")} is still reserved and is not tied to a quote this button can safely release.`,
    );
  }

  return lines.join("\n");
}

export async function handleReservationAdminCallback(ctx: MyContext, action: string): Promise<void> {
  if (!ctx.from || !isAdmin(ctx.from.id)) {
    await ctx.reply("Not authorized.");
    return;
  }

  try {
    if (action === "staleno") {
      await ctx.reply("Release cancelled. Nothing was moved.");
      return;
    }

    if (action === "stale" || action === "staleok") {
      const { plan, timeoutMinutes } = await previewStaleReservations();
      const text = action === "stale"
        ? formatPreview(plan, timeoutMinutes)
        : [
            "Release these stale reservations now?",
            "Quotes with a deposit or a payout in progress will be skipped.",
            "",
            formatPreview(plan, timeoutMinutes),
          ].join("\n");
      const kb = new InlineKeyboard();
      let hasButtons = false;
      if (plan.releases.length > 0 && timeoutMinutes >= 0) {
        hasButtons = true;
        if (action === "stale") {
          kb.text("Release these", "a:staleok").text("Cancel", "a:staleno");
        } else {
          kb.text("Yes, release", "a:staleyes").text("Cancel", "a:staleno");
        }
      }
      await ctx.reply(text, { reply_markup: hasButtons ? kb : undefined });
      return;
    }

    if (action === "recon" || action === "reconyes" || action === "reconno") {
      await handleReconcile(ctx, action);
      return;
    }

    if (action === "staleyes") {
      const released = await sweepStaleReservations();
      if (released.releases.length === 0) {
        await ctx.reply("Nothing was released. No quote was still safe to free.");
        return;
      }
      const lines = released.releases.map(
        (item) => `${item.publicId} | ${formatAmount(item)}`,
      );
      await ctx.reply(["Released:", "", ...lines].join("\n"));
      return;
    }

    await ctx.reply("Unknown reservation action.");
  } catch (err) {
    log.error({ err, action }, "Stale reservation admin action failed");
    await ctx.reply("Could not update reservations. Try again.");
  }
}

async function handleReconcile(ctx: MyContext, action: string): Promise<void> {
  if (action === "reconno") {
    await ctx.reply("Reconcile cancelled. The reserved counters were not changed.");
    return;
  }

  if (action === "reconyes") {
    const write = await applyReservationReconcile();
    await ctx.reply(formatReconcileResult(write));
    return;
  }

  const drift = await previewReservationReconcile();
  const drifted = drift.driftNgnKobo !== 0n || drift.driftInjBase !== 0n;
  const kb = new InlineKeyboard();
  if (drifted) {
    kb.text("Reset to computed", "a:reconyes").text("Cancel", "a:reconno");
  }
  await ctx.reply(formatReconcilePreview(drift), {
    reply_markup: drifted ? kb : undefined,
  });
}
