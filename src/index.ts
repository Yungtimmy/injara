import { Bot } from "grammy";
import { getEnv } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { prisma } from "./db/prisma.js";
import { connectRedis, disconnectRedis } from "./redis/client.js";
import { buildServer } from "./http/server.js";
import { flutterwaveWebhook } from "./http/routes/webhooks/flutterwave.js";
import { paymentsCallback } from "./http/routes/payments-callback.js";
import { telegramRoute } from "./http/routes/telegram.js";
import { createBot } from "./bot/bot.js";
import { runTelegramPolling } from "./bot/polling.js";
import { notifyAdmin, setBot, warnIfAdminAlertsUnrouted } from "./services/notifications.js";
import { flushLogAndExit, installProcessErrorHandlers } from "./utils/process-errors.js";
import { logFlutterwaveProxy } from "./services/flw-proxy.js";
import { runOutboxProcessor } from "./workers/outbox-processor.js";
import { runPaymentWindowSweeper } from "./workers/payment-window-sweeper.js";
import { runQuoteSweeper } from "./workers/quote-sweeper.js";
import { runDepositWindowSweeper } from "./workers/deposit-window-sweeper.js";
import { runDepositWatcher } from "./workers/deposit-watcher.js";
import { runTreasurySyncer } from "./workers/treasury-syncer.js";
import { runChargeVerifySweeper } from "./workers/charge-verify-sweeper.js";
import { runPayoutStatusSweeper } from "./workers/payout-status-sweeper.js";

const log = logger;

async function main() {
  const env = getEnv();

  log.info({ role: env.PROCESS_ROLE }, "Starting Injara");
  warnIfAdminAlertsUnrouted(log);
  logFlutterwaveProxy(log, env);

  await connectRedis();

  if (env.PROCESS_ROLE === "app") {
    await startApp(env);
  } else {
    await startWorker(env);
  }
}

async function startApp(env: ReturnType<typeof getEnv>) {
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
  // /buy /sell /bank /orders /help in the client UI.
  await bot.api
    .setMyCommands([
      { command: "start", description: "Open Injara" },
      { command: "buy", description: "Buy INJ" },
      { command: "sell", description: "Sell INJ" },
      { command: "bank", description: "Manage bank accounts" },
      { command: "orders", description: "Recent orders" },
      { command: "help", description: "How Injara works" },
      { command: "cancel", description: "Cancel your open order" },
    ])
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

/**
 * Restart supervisor: a worker loop that throws (even before entering its
 * internal try/catch) must not take down the whole container. Restart it
 * with a short delay; all loops are idempotent by design.
 */
async function superviseWorker(name: string, fn: () => Promise<void>): Promise<void> {
  for (;;) {
    try {
      await fn();
      log.warn({ worker: name }, "worker loop exited cleanly; restarting in 5s");
    } catch (err) {
      log.error({ err, worker: name }, "worker loop crashed; restarting in 5s");
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

async function startWorker(env: ReturnType<typeof getEnv>) {
  log.info("Starting worker processes");

  // Platform health probe: PaaS platforms (PXXL included) consider a
  // deployment failed unless the container listens on the configured HTTP
  // port, even for pure background workers. Serve /healthz + /readyz from
  // buildServer() WITHOUT registering the bot/webhook routes — the worker
  // never polls Telegram and must never receive updates.
  const healthApp = await buildServer();
  const port = parseInt(process.env.PORT ?? "3000", 10);
  await healthApp.listen({ port, host: "0.0.0.0" });
  log.info({ port }, "Worker health server started");

  // The worker posts Telegram notifications (order complete, expiry, admin
  // alerts). Give the notifier a bot API client WITHOUT starting polling —
  // only the app process polls. Without this, every notify* call is a no-op.
  const notifierBot = new Bot(env.TELEGRAM_BOT_TOKEN);
  setBot(notifierBot);
  await notifyAdmin("✅ injaraworker started, alerts OK").catch((err: unknown) => {
    log.warn({ err }, "Startup alert failed");
  });

  const processors: Array<[string, () => Promise<void>]> = [
    ["outbox-processor", runOutboxProcessor],
    ["payment-window-sweeper", runPaymentWindowSweeper],
    ["quote-sweeper", runQuoteSweeper],
    ["deposit-window-sweeper", runDepositWindowSweeper],
    ["treasury-syncer", runTreasurySyncer],
    ["charge-verify-sweeper", runChargeVerifySweeper],
    ["payout-status-sweeper", runPayoutStatusSweeper],
  ];

  if (env.DEPOSIT_MODE === "memo") {
    processors.push(["deposit-watcher", runDepositWatcher]);
  }

  await Promise.all(processors.map(([name, fn]) => superviseWorker(name, fn)));
}

installProcessErrorHandlers(process, log);

process.on("SIGTERM", async () => {
  log.info("SIGTERM received, shutting down");
  await prisma.$disconnect();
  await disconnectRedis();
  process.exit(0);
});

process.on("SIGINT", async () => {
  log.info("SIGINT received, shutting down");
  await prisma.$disconnect();
  await disconnectRedis();
  process.exit(0);
});

main().catch((err) => {
  log.error({ err }, "Fatal error");
  flushLogAndExit(log, (code) => process.exit(code), 1);
});
