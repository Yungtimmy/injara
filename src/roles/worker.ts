import { Bot } from "grammy";
import type { Env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { buildServer } from "../http/server.js";
import { notifyAdmin, setBot } from "../services/notifications.js";
import { runOutboxProcessor } from "../workers/outbox-processor.js";
import { runPaymentWindowSweeper } from "../workers/payment-window-sweeper.js";
import { runQuoteSweeper } from "../workers/quote-sweeper.js";
import { runDepositWindowSweeper } from "../workers/deposit-window-sweeper.js";
import { runDepositWatcher } from "../workers/deposit-watcher.js";
import { runTreasurySyncer } from "../workers/treasury-syncer.js";
import { runChargeVerifySweeper } from "../workers/charge-verify-sweeper.js";
import { runPayoutStatusSweeper } from "../workers/payout-status-sweeper.js";
import { runStaleReservationSweeper } from "../workers/stale-reservation-sweeper.js";

const log = logger;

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

export async function startWorker(env: Env): Promise<void> {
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
    ["stale-reservation-sweeper", runStaleReservationSweeper],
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
