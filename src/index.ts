import { getEnv } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { prisma } from "./db/prisma.js";
import { connectRedis, disconnectRedis } from "./redis/client.js";
import { warnIfAdminAlertsUnrouted } from "./services/notifications.js";
import { flushLogAndExit, installProcessErrorHandlers } from "./utils/process-errors.js";
import { logFlutterwaveProxy } from "./services/flw-proxy.js";
import { readGitCommit } from "./runtime/commit.js";
import { startMemoryLogger } from "./runtime/memory.js";

const log = logger;

async function main() {
  const env = getEnv();
  const commit = readGitCommit();

  log.info({ role: env.PROCESS_ROLE, commit }, "Starting Injara");
  startMemoryLogger(log, env.PROCESS_ROLE);
  warnIfAdminAlertsUnrouted(log);
  logFlutterwaveProxy(log, env);

  await connectRedis();

  // Load only this role's graph. A static import of both pulled the bot,
  // cosmjs, and every worker into each 512 MB process.
  if (env.PROCESS_ROLE === "app") {
    const { startApp } = await import("./roles/app.js");
    await startApp(env);
  } else {
    const { startWorker } = await import("./roles/worker.js");
    await startWorker(env);
  }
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
