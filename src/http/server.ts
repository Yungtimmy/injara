import Fastify from "fastify";
import { prisma } from "../db/prisma.js";
import { getRedis } from "../redis/client.js";
import { getEnv } from "../config/env.js";
import { describeFlutterwaveProxy, probeFlutterwaveProxyEgressIp } from "../services/flw-proxy.js";

export async function buildServer() {
  const app = Fastify({
    logger: process.env.NODE_ENV !== "production",
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  // Ops helper: reports the server's outbound IP (for FLW IP whitelisting)
  // and the request's observed source IP. Admin-token gated.
  app.get("/ops/egress-ip", async (req, reply) => {
    const env = getEnv();
    const token = String(req.headers["x-ops-token"] ?? "");
    if (!env.OPS_TOKEN || token !== env.OPS_TOKEN) {
      reply.code(401);
      return { error: "unauthorized" };
    }
    let egress: string | null = null;
    try {
      // Direct egress. Do not pass a proxy dispatcher here — only Flutterwave
      // traffic (and the labelled probe below) may use the static-IP proxy.
      const res = await fetch("https://api.ipify.org?format=json", {
        signal: AbortSignal.timeout(8000),
      });
      egress = ((await res.json()) as { ip?: string }).ip ?? null;
    } catch {
      egress = null;
    }
    const proxy = describeFlutterwaveProxy(env);
    const flwProxyEgressIp = proxy.enabled ? await probeFlutterwaveProxyEgressIp() : null;
    return {
      egressIp: egress,
      requestIp: req.ip,
      flutterwaveProxy: {
        enabled: proxy.enabled,
        host: proxy.host,
        scope: proxy.scope,
        egressIp: flwProxyEgressIp,
      },
    };
  });

  app.get("/readyz", async (_req, reply) => {
    try {
      const env = getEnv();
      if (env.FLW_ENV === "live") {
        const chat = env.ADMIN_ALERT_CHAT_ID.trim();
        const admins = env.ADMIN_TELEGRAM_IDS.split(",").map((id) => id.trim()).filter(Boolean);
        if (!chat && admins.length === 0) {
          reply.code(503);
          return { status: "not ready", error: "admin alerts have no destination" };
        }
      }
      await prisma.$queryRaw`SELECT 1`;
      const redis = getRedis();
      const pong = await redis.ping();
      if (pong !== "PONG") throw new Error("Redis not ready");
      return { status: "ready" };
    } catch (err) {
      reply.code(503);
      return { status: "not ready", error: (err as Error).message };
    }
  });

  return app;
}
