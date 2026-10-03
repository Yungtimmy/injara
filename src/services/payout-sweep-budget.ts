import { RedisKeys } from "../redis/keys.js";
import { getRedis } from "../redis/client.js";

export interface SweepLimits {
  hourly: number;
  daily: number;
  monthly: number;
}

export type ReserveResult =
  | { ok: false }
  | { ok: true; dayCount: number; monthCount: number };

export interface SweepBudget {
  /** Reserve `lookups` against the hour, day, and month windows. All or nothing. */
  reserve(now: Date, lookups: number, limits: SweepLimits): Promise<ReserveResult>;
  /** Give a reservation back when the check was not performed. */
  refund(now: Date, lookups: number): Promise<void>;
  /** True the first time this day or month is allowed to alert. */
  claimAlert(kind: "day" | "month", now: Date): Promise<boolean>;
}

/** True once `count` has reached 80% of a positive limit. */
export function sweepBudgetAlertDue(count: number, limit: number): boolean {
  if (!Number.isSafeInteger(limit) || limit <= 0) return false;
  if (!Number.isSafeInteger(count) || count <= 0) return false;
  return count * 5 >= limit * 4;
}

export function sweepBudgetStamps(now: Date): { hour: string; day: string; month: string } {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  const hour = String(now.getUTCHours()).padStart(2, "0");
  return {
    hour: `${year}-${month}-${day}T${hour}`,
    day: `${year}-${month}-${day}`,
    month: `${year}-${month}`,
  };
}

const HOUR_TTL_SEC = 3 * 60 * 60;
const DAY_TTL_SEC = 3 * 24 * 60 * 60;
const MONTH_TTL_SEC = 40 * 24 * 60 * 60;

/**
 * One script so two workers cannot both pass the cap. Over the cap, nothing
 * is incremented. A key's TTL is set only when it is created.
 */
const RESERVE_LUA = `
local n = tonumber(ARGV[1])
local limits = { tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]) }
local ttls = { tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7]) }
if n == nil or n < 1 then
  return { 0, 0, 0 }
end
for i = 1, 3 do
  local cap = limits[i]
  if cap == nil or cap < 1 then
    return { 0, 0, 0 }
  end
  local cur = tonumber(redis.call('GET', KEYS[i]) or '0')
  if cur + n > cap then
    return { 0, 0, 0 }
  end
end
local counts = {}
for i = 1, 3 do
  local new = tonumber(redis.call('INCRBY', KEYS[i], n))
  if new == n then
    redis.call('EXPIRE', KEYS[i], ttls[i])
  end
  counts[i] = new
end
return { 1, counts[2], counts[3] }
`;

const REFUND_LUA = `
local n = tonumber(ARGV[1])
if n == nil or n < 1 then
  return 0
end
for i = 1, 3 do
  local cur = tonumber(redis.call('GET', KEYS[i]) or '0')
  local nxt = cur - n
  if nxt < 0 then
    nxt = 0
  end
  if redis.call('TTL', KEYS[i]) > 0 then
    redis.call('SET', KEYS[i], nxt, 'KEEPTTL')
  else
    redis.call('SET', KEYS[i], nxt)
  end
end
return 1
`;

type BudgetRedis = {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
};

function windowKeys(now: Date): { hour: string; day: string; month: string } {
  const stamps = sweepBudgetStamps(now);
  return {
    hour: RedisKeys.payoutSweepHour(stamps.hour),
    day: RedisKeys.payoutSweepDay(stamps.day),
    month: RedisKeys.payoutSweepMonth(stamps.month),
  };
}

function asCount(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export class RedisSweepBudget implements SweepBudget {
  constructor(private readonly redis: BudgetRedis) {}

  async reserve(now: Date, lookups: number, limits: SweepLimits): Promise<ReserveResult> {
    const keys = windowKeys(now);
    const raw = (await this.redis.eval(
      RESERVE_LUA,
      3,
      keys.hour,
      keys.day,
      keys.month,
      String(lookups),
      String(limits.hourly),
      String(limits.daily),
      String(limits.monthly),
      String(HOUR_TTL_SEC),
      String(DAY_TTL_SEC),
      String(MONTH_TTL_SEC),
    )) as unknown[];
    if (asCount(raw?.[0]) !== 1) return { ok: false };
    return { ok: true, dayCount: asCount(raw?.[1]), monthCount: asCount(raw?.[2]) };
  }

  async refund(now: Date, lookups: number): Promise<void> {
    const keys = windowKeys(now);
    await this.redis.eval(REFUND_LUA, 3, keys.hour, keys.day, keys.month, String(lookups));
  }

  async claimAlert(kind: "day" | "month", now: Date): Promise<boolean> {
    const stamps = sweepBudgetStamps(now);
    const key =
      kind === "day"
        ? RedisKeys.payoutSweepAlertDay(stamps.day)
        : RedisKeys.payoutSweepAlertMonth(stamps.month);
    const ttl = kind === "day" ? DAY_TTL_SEC : MONTH_TTL_SEC;
    const set = await this.redis.set(key, "1", "EX", ttl, "NX");
    return set === "OK";
  }
}

/**
 * Same rules as the Redis script, held outside the sweeper so a new sweep
 * call does not reset them. Tests use this as the shared store.
 */
export class InMemorySweepBudget implements SweepBudget {
  private readonly counts = new Map<string, number>();
  private readonly alerts = new Set<string>();
  private tail: Promise<void> = Promise.resolve();

  private exclusive<T>(fn: () => T): Promise<T> {
    const run = this.tail.then(() => fn());
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  reserve(now: Date, lookups: number, limits: SweepLimits): Promise<ReserveResult> {
    return this.exclusive(() => {
      if (!Number.isSafeInteger(lookups) || lookups < 1) return { ok: false };
      const caps = [limits.hourly, limits.daily, limits.monthly];
      if (caps.some((cap) => !Number.isSafeInteger(cap) || cap < 1)) return { ok: false };
      const keys = windowKeys(now);
      const ordered = [keys.hour, keys.day, keys.month];
      for (let i = 0; i < ordered.length; i += 1) {
        const current = this.counts.get(ordered[i]!) ?? 0;
        if (current + lookups > caps[i]!) return { ok: false };
      }
      const next = ordered.map((key) => {
        const value = (this.counts.get(key) ?? 0) + lookups;
        this.counts.set(key, value);
        return value;
      });
      return { ok: true, dayCount: next[1]!, monthCount: next[2]! };
    });
  }

  refund(now: Date, lookups: number): Promise<void> {
    return this.exclusive(() => {
      if (!Number.isSafeInteger(lookups) || lookups < 1) return;
      const keys = windowKeys(now);
      for (const key of [keys.hour, keys.day, keys.month]) {
        const current = this.counts.get(key) ?? 0;
        this.counts.set(key, Math.max(0, current - lookups));
      }
    });
  }

  claimAlert(kind: "day" | "month", now: Date): Promise<boolean> {
    return this.exclusive(() => {
      const stamps = sweepBudgetStamps(now);
      const key = kind === "day" ? `d:${stamps.day}` : `m:${stamps.month}`;
      if (this.alerts.has(key)) return false;
      this.alerts.add(key);
      return true;
    });
  }

  count(kind: "hour" | "day" | "month", now: Date): number {
    const keys = windowKeys(now);
    return this.counts.get(keys[kind]) ?? 0;
  }
}

export function redisSweepBudget(): SweepBudget {
  return new RedisSweepBudget(getRedis());
}
