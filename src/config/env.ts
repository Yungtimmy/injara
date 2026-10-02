import { z } from "zod";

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

  ADMIN_TOTP_SECRET: z.string().default(""),
  OPS_TOKEN: z.string().default(""),
  REQUIRE_ADMIN_2FA: z.string().default("false").transform((v) => v === "true"),

  FLW_PUBLIC_KEY: z.string().default(""),
  FLW_SECRET_KEY: z.string().default(""),
  FLW_SECRET_HASH: z.string().default(""),
  FLW_ENV: z.enum(["sandbox", "live"]).default("sandbox"),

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

  MAINTENANCE_MODE: z.string().default("false").transform((v) => v === "true"),
  BUY_ENABLED: z.string().default("true").transform((v) => v === "true"),
  SELL_ENABLED: z.string().default("true").transform((v) => v === "true"),
  DEPOSIT_MODE: z.enum(["memo", "hd"]).default("memo"),
});

export type Env = z.infer<typeof envSchema>;

let _env: Env | null = null;

export function getEnv(): Env {
  if (!_env) {
    _env = envSchema.parse(process.env);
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
