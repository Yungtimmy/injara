import type { Env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { buildServer } from "../http/server.js";
import { flutterwaveWebhook } from "../http/routes/webhooks/flutterwave.js";
import { paymentsCallback } from "../http/routes/payments-callback.js";
import { telegramRoute } from "../http/routes/telegram.js";
import { createBot } from "../bot/bot.js";
import { runTelegramPolling } from "../bot/polling.js";
import { notifyAdmin, setBot } from "../services/notifications.js";

const log = logger;

export async function startApp(env: Env): Promise<void> {
  const app = await buildServer();

  await app.register(flutterwaveWebhook);
  await app.register(paymentsCallback);

  const bot = createBot() as any;
  setBot(bot);
  await notifyAdmin("✅ injara started, alerts OK").catch((err: unknown) => {
    log.warn({ err }, "Startup alert failed");
  });

  // Middleware failures must be logged and swallowed. grammY's default
  // handler prints to console, stops polling, and rethrows — which kills
  // the process when the start() promise is rejected.
  bot.catch((err: unknown) => {
    log.error({ err }, "Telegram update handler failed");
  });

  await app.register((instance) => telegramRoute(instance, bot));

  const port = parseInt(process.env.PORT ?? "3000", 10);
  await app.listen({ port, host: "0.0.0.0" });

  log.info({ port }, "HTTP server started");

  // Best-effort: publish the slash-command menu so Telegram autocompletes
  // /buy /sell /bank /orders /help /support in the client UI.
  const commands = [
    { command: "start", description: "Open Injara" },
    { command: "buy", description: "Buy INJ" },
    { command: "sell", description: "Sell INJ" },
    { command: "bank", description: "Manage bank accounts" },
    { command: "orders", description: "Recent orders" },
    { command: "help", description: "How Injara works" },
    { command: "support", description: "Injara support group" },
    { command: "cancel", description: "Cancel your open order" },
  ];
  if (env.REFERRALS_ENABLED) {
    commands.splice(7, 0, { command: "referrals", description: "Referral link and balance" });
  }
  await bot.api
    .setMyCommands(commands)
    .catch((err: unknown) => log.warn({ err }, "setMyCommands failed (non-fatal)"));

  if (env.TELEGRAM_MODE === "polling") {
    // Holds the process open. 409/transient failures retry inside
    // runTelegramPolling; a rejected token throws and main() exits.
    await runTelegramPolling(bot, { log });
  } else {
    const webhookUrl = `${env.PUBLIC_BASE_URL}/telegram/webhook`;
    await bot.api.setWebhook(webhookUrl, {
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    });
    log.info({ webhookUrl }, "Bot webhook set");
  }
}
