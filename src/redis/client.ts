import { createRequire } from "module";
import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "redis" });

const require = createRequire(import.meta.url);

type RedisInstance = any;

let _redis: RedisInstance | null = null;

/**
 * Normalize the REDIS_URL for PaaS env editors: trim whitespace, strip
 * wrapping quotes, and decide on TLS. Managed Redis providers like Upstash
 * reject plain (non-TLS) connections — the socket opens and is immediately
 * closed, which surfaces as "Connection is closed" at boot. If the host is
 * a known TLS-required provider, upgrade redis:// to TLS automatically so
 * a scheme typo can't crash the process.
 */
function buildRedisConnection(raw: string): { url: string; tls: boolean } {
  const url = raw.trim().replace(/^["']+|["']+$/g, "");

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(
      `REDIS_URL is not a valid URL (starts with: "${url.slice(0, 20)}...")`,
    );
  }

  const host = parsed.hostname;
  const isLocal = ["localhost", "127.0.0.1", "::1"].includes(host);
  const tlsRequiredProvider = host.endsWith("upstash.io");
  const tls = parsed.protocol === "rediss:" || (!isLocal && tlsRequiredProvider);

  if (tlsRequiredProvider && parsed.protocol === "redis:") {
    log.warn(
      "REDIS_URL uses redis:// against a TLS-required host — upgrading to TLS",
    );
  }

  return { url, tls };
}

export function getRedis(): RedisInstance {
  if (!_redis) {
    const env = getEnv();
    const { url, tls } = buildRedisConnection(env.REDIS_URL);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const IORedis = require("ioredis");
    _redis = new IORedis(url, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: true,
      connectTimeout: 10_000,
      tls: tls ? {} : undefined,
    });
    _redis.on("error", (err: Error) => {
      console.error("Redis connection error:", err.message);
    });
  }
  return _redis;
}

export async function connectRedis(): Promise<void> {
  const redis = getRedis();
  await redis.connect();
}

export async function disconnectRedis(): Promise<void> {
  if (_redis) {
    await _redis.quit();
    _redis = null;
  }
}
