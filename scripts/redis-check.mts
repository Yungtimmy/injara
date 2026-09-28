import Redis from "ioredis";

const redis = new Redis(process.env.REDIS_URL!, {
  maxRetriesPerRequest: 1,
  connectTimeout: 10_000,
  tls: process.env.REDIS_URL?.startsWith("rediss://") ? {} : undefined,
});

const pong = await redis.ping();
await redis.set("injara:upstash-test", "ok", "EX", 30);
const v = await redis.get("injara:upstash-test");
console.log("PING:", pong, "| SET/GET:", v);

await redis.quit();
