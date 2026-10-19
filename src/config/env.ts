import { z } from "zod";
import {
  effectiveSweepLimit,
  PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT,
  PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT,
} from "./constants.js";

const DEFAULT_SUPPORT_URL = "https://t.me/injaratg";

function blankToUndefined(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim();
  return raw === "" ? undefined : raw;
}

/** http(s) proxy URL. Error text never echoes the value (it contains the password). */
function optionalProxyUrl(name: string) {
  return z.preprocess(
    blankToUndefined,
    z
      .string()
      .optional()
      .superRefine((value, ctx) => {
        if (value === undefined) return;
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          ctx.addIssue({ code: "custom", message: `${name} must be an http(s) URL` });
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          ctx.addIssue({ code: "custom", message: `${name} must use http or https` });
        }
        if (!parsed.hostname) {
          ctx.addIssue({ code: "custom", message: `${name} must include a host` });
        }
      }),
  );
}

/** Blank is the default. A present value must be an integer (0 is kept). */
function intEnv(defaultValue: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null) return defaultValue;
    const raw = String(value).trim();
    return raw === "" ? defaultValue : raw;
  }, z.coerce.number().int());
}

/** Blank uses the default. A present value must be an integer inside [min, max]. */
function boundedIntEnv(defaultValue: number, min: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null) return defaultValue;
    const raw = String(value).trim();
    return raw === "" ? defaultValue : raw;
  }, z.coerce.number().int().min(min).max(max));
}

/**
 * Sweep Fixie cap. Blank, non-numeric, zero, negative, and absurdly large
 * values fall back to the default. They never mean "no limit".
 */
function sweepLimitEnv(defaultValue: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null) return defaultValue;
    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) return defaultValue;
    return effectiveSweepLimit(Number(raw), defaultValue);
  }, z.number().int());
}

const envSchema = z.object({
  PROCESS_ROLE: z.enum(["app", "worker"]).default("app"),
  WORKER_SEND_ENABLED: z.string().default("false").transform((v) => v === "true"),

  DATABASE_URL: z.string(),
  REDIS_URL: z.string().default("redis://localhost:6379"),

  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_MODE: z.enum(["polling", "webhook"]).default("polling"),
  TELEGRAM_WEBHOOK_SECRET: z.string().default(""),
  PUBLIC_BASE_URL: z.string().default("http://localhost:3000"),
  ALLOWED_TELEGRAM_IDS: z.string().default(""),
  // The allowlist is INERT unless this is explicitly true. Public launch
  // default: anyone can use the bot. Set ENABLE_TELEGRAM_ALLOWLIST=true to
  // re-enable private-beta gating via ALLOWED_TELEGRAM_IDS.
  ENABLE_TELEGRAM_ALLOWLIST: z.string().default("false").transform((v) => v === "true"),
  ADMIN_TELEGRAM_IDS: z.string().default(""),
  ADMIN_ALERT_CHAT_ID: z.string().default(""),
  // Support button and /support. Blank uses the Injara group.
  SUPPORT_URL: z.preprocess((value) => {
    if (value === undefined || value === null) return DEFAULT_SUPPORT_URL;
    const raw = String(value).trim();
    return raw === "" ? DEFAULT_SUPPORT_URL : raw;
  }, z.string().superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "SUPPORT_URL must be an http(s) URL" });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({ code: "custom", message: "SUPPORT_URL must use http or https" });
    }
    if (!parsed.hostname) {
      ctx.addIssue({ code: "custom", message: "SUPPORT_URL must include a host" });
    }
  })),

  ADMIN_TOTP_SECRET: z.string().default(""),
  OPS_TOKEN: z.string().default(""),
  REQUIRE_ADMIN_2FA: z.string().default("false").transform((v) => v === "true"),

  FLW_PUBLIC_KEY: z.string().default(""),
  FLW_SECRET_KEY: z.string().default(""),
  FLW_SECRET_HASH: z.string().default(""),
  FLW_ENV: z.enum(["sandbox", "live"]).default("sandbox"),
  // Optional HTTP proxy for Flutterwave calls that need the IP allow-list.
  // FLW_PROXY_URL wins over FIXIE_URL (Fixie's default variable name).
  // Format: http://user:pass@host:port
  FLW_PROXY_URL: optionalProxyUrl("FLW_PROXY_URL"),
  FIXIE_URL: optionalProxyUrl("FIXIE_URL"),
  // transfers (default): proxy payouts/transfers, refunds, and the other
  // balance-debiting products Flutterwave documents (bills, virtual cards, BVN).
  // Balance reads, charge verification, and payment links go direct.
  // all: send every Flutterwave call through the proxy.
  FLW_PROXY_SCOPE: z.preprocess((value) => {
    if (value === undefined || value === null) return "transfers";
    const raw = String(value).trim().toLowerCase();
    return raw === "" ? "transfers" : raw;
  }, z.enum(["transfers", "all"])),

  COINGECKO_API_KEY: z.string().default(""),
  COINGECKO_BASE_URL: z
    .string()
    .default("https://api.coingecko.com/api/v3"),
  COINGECKO_PLAN: z.enum(["demo", "pro"]).default("demo"),

  INJECTIVE_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  TREASURY_PRIVATE_KEY: z.string().default(""),
  TREASURY_INJ_ADDRESS: z.string().default(""),
  WALLET_MASTER_MNEMONIC: z.string().default(""),

  PII_ENCRYPTION_KEY: z.string().default(""),
  PII_BLIND_INDEX_KEY: z.string().default(""),

  BUY_FEE_BPS: z.coerce.number().int().default(200),
  SELL_FEE_BPS: z.coerce.number().int().default(200),
  // Floor on what a seller receives (gross − platform fee − FLW fee), in
  // kobo. ₦1,000 default keeps tiny orders from wasting FLW transfer fees.
  MIN_SELL_NGN_KOBO: z.coerce.number().int().default(100_000),
  QUOTE_TTL_SEC: z.coerce.number().int().default(180),
  PAYMENT_WINDOW_SEC: z.coerce.number().int().default(2700),
  PENDING_GRACE_SEC: z.coerce.number().int().default(1800),
  MAX_PAYMENT_WINDOW_EXTENSIONS: z.coerce.number().int().default(2),
  DEPOSIT_WINDOW_SEC: z.coerce.number().int().default(900),
  UNKNOWN_POLL_SEC: z.coerce.number().int().default(60),
  PRICE_MAX_AGE_SEC: z.coerce.number().int().default(120),
  CONFIRMATION_DEPTH: z.coerce.number().int().default(2),
  DAILY_USER_NGN_KOBO: z.coerce.number().int().default(10_000_000),
  MAX_PAYABLE_KOBO: z.coerce.number().int().default(10_000_000),
  LIFETIME_USER_NGN_KOBO: z.coerce.number().int().default(50_000_000),
  // Optional ops override for the NGN inventory pool. An EMPTY value in .env
  // must be treated as unset — z.coerce would otherwise turn "" into 0 and
  // silently pin the sellable NGN pool to zero. Blank-ish or non-numeric
  // values (e.g. placeholders left in a PaaS env editor) are also treated as
  // unset so a stray variable can never crash the process at boot.
  FLW_NGN_BALANCE_KOBO: z
    .preprocess((v) => {
      if (v === undefined || v === null) return undefined;
      const s = String(v).trim();
      if (s === "" || !/^\d+$/.test(s)) return undefined;
      return s;
    }, z.coerce.number().int().optional()),
  // Background NGN balance poll, in seconds. Blank uses 1800 (30 min).
  // 0 disables the timer. A payout still refreshes once, just before it sends.
  FLW_NGN_BALANCE_SYNC_SEC: intEnv(1800),
  // Unpaid-buy safety net. Webhooks confirm charges; this poll only covers
  // orders still awaiting payment. First check after FIRST seconds, then
  // every INTERVAL seconds, stopping when the payment window ends.
  // INTERVAL 0 disables the poll. The expiry sweeper still verifies once.
  CHARGE_VERIFY_FIRST_SEC: intEnv(120),
  CHARGE_VERIFY_INTERVAL_SEC: intEnv(600),
  // Automatic stuck-payout sweep. Counts Flutterwave transfer lookups only.
  // Blank, non-numeric, zero, negative, or a value above 500 uses the default.
  // 0 does not disable the cap and does not mean unlimited.
  PAYOUT_SWEEP_HOURLY_LIMIT: sweepLimitEnv(PAYOUT_SWEEP_HOURLY_LIMIT_DEFAULT),
  PAYOUT_SWEEP_DAILY_LIMIT: sweepLimitEnv(PAYOUT_SWEEP_DAILY_LIMIT_DEFAULT),
  PAYOUT_SWEEP_MONTHLY_LIMIT: sweepLimitEnv(PAYOUT_SWEEP_MONTHLY_LIMIT_DEFAULT),

  // Alert (Telegram admin) when the sellable NGN pool (FLW balance minus
  // reservations) drops below this many kobo. SELL payouts drain the pool;
  // BUY payments refill it. Set negative to disable. Default: ₦250,000.
  NGN_POOL_ALERT_KOBO: z.coerce.number().int().default(25_000_000),
  // Minimum seconds between repeated low-pool alerts so a stuck pool doesn't
  // spam the admin chat. Default 6h.
  NGN_POOL_ALERT_COOLDOWN_SEC: z.coerce.number().int().default(21_600),
  // Alert (Telegram admin) when an order holds a treasury reservation longer
  // than this many minutes past its quote/payment/deposit window — the
  // "funds stuck in reserved INJ/NGN" early warning. Set negative to disable.
  // Default 60 min.
  RESERVED_STUCK_ALERT_MIN: z.coerce.number().int().default(60),
  // Minimum seconds between repeated stuck-reservation alerts. Default 2h.
  RESERVED_STUCK_ALERT_COOLDOWN_SEC: z.coerce.number().int().default(7_200),
  // Minutes after a sell quote (or an unpaid buy) before a reservation with
  // no deposit and no payout is returned to the available pool. The quote and
  // deposit sweepers still release on their own clocks; this is the backstop
  // for quotes that already expired or were cancelled without giving the
  // naira back. Negative disables the backstop. Default 30.
  STALE_RESERVATION_RELEASE_MIN: intEnv(30),
  // Seconds between admin alerts when the shared reservation counter does not
  // match what open orders still need. The alert does not change the counter.
  // Negative disables it. Default 2h.
  RESERVATION_DRIFT_ALERT_COOLDOWN_SEC: intEnv(7_200),

  MAINTENANCE_MODE: z.string().default("false").transform((v) => v === "true"),
  BUY_ENABLED: z.string().default("true").transform((v) => v === "true"),
  SELL_ENABLED: z.string().default("true").transform((v) => v === "true"),
  DEPOSIT_MODE: z.enum(["memo", "hd"]).default("memo"),

  // Referral rewards. Off until the migration has been applied and ops opts in.
  // Blank is the default. "true" is the only value that turns the feature on.
  REFERRALS_ENABLED: z.string().default("false").transform((v) => v === "true"),
  // Share of Injara's fee (fee_kobo) credited to the referrer. 2000 = 20%.
  REFERRAL_REWARD_BPS: boundedIntEnv(2000, 0, 10_000),
  // How long after binding a referred user's completed trades still pay.
  REFERRAL_WINDOW_MONTHS: boundedIntEnv(12, 1, 120),
  // Minimum withdrawable reward balance. 100000 kobo = ₦1,000.
  REFERRAL_MIN_WITHDRAW_KOBO: boundedIntEnv(100_000, 1, 1_000_000_000),
  // Optional. When empty, /referrals asks Telegram for the bot username once.
  TELEGRAM_BOT_USERNAME: z.preprocess(
    blankToUndefined,
    z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]{4,31}$/, "TELEGRAM_BOT_USERNAME must be a Telegram username")
      .optional(),
  ),
});

export type Env = z.infer<typeof envSchema>;

let _env: Env | null = null;

function proxySecrets(source: NodeJS.ProcessEnv): string[] {
  return [source.FLW_PROXY_URL, source.FIXIE_URL].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function publicEnvError(err: z.ZodError, secrets: string[]): Error {
  let text = err.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "env";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
  for (const secret of secrets) {
    text = text.split(secret).join("[redacted]");
  }
  text = text.replace(/\/\/[^\s/@]+:[^\s/@]+@/g, "//[redacted]@");
  return new Error(`Invalid environment: ${text}`);
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (parsed.success) return parsed.data;
  const secrets = proxySecrets(source);
  const blob = `${parsed.error.message}\n${JSON.stringify(parsed.error.issues)}`;
  if (secrets.some((secret) => blob.includes(secret))) {
    throw publicEnvError(parsed.error, secrets);
  }
  throw parsed.error;
}

export function getEnv(): Env {
  if (!_env) {
    _env = loadEnv(process.env);
  }
  return _env;
}

export function getEnvUnsafe(): Env {
  return _env!;
}

/**
 * Runtime override for the maintenance (trading-halt) flag. The env schema
 * value is cached at boot, so admin halt/resume must mutate the cached env —
 * writing process.env has no effect once parsing has happened.
 */
let maintenanceOverride: boolean | null = null;

export function setMaintenanceMode(enabled: boolean): void {
  maintenanceOverride = enabled;
  if (_env) {
    _env = { ..._env, MAINTENANCE_MODE: enabled };
  }
}

export function getMaintenanceOverride(): boolean | null {
  return maintenanceOverride;
}
