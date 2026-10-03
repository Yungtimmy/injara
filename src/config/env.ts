import { z } from "zod";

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

  // D1: card is off for new users. This master switch turns card off for
  // everyone (unlocked flags stay on the user). Checkout lists below only
  // apply when the Flutterwave dashboard "Enable Dashboard Payment Options"
  // setting is OFF.
  CARD_PAYMENTS_ENABLED: z.string().default("true").transform((v) => v === "true"),
  FLW_PAYMENT_OPTIONS_DEFAULT: z.string().default("banktransfer, ussd"),
  FLW_PAYMENT_OPTIONS_CARD: z.string().default("card, banktransfer, ussd"),
  // Optional chargeback safety poll. 0 (the default) is off: webhooks are
  // the source of truth. A positive value is clamped to at least one day
  // so it cannot burn the Fixie proxy quota. Live Flutterwave only.
  CHARGEBACK_POLL_SEC: z.coerce.number().int().default(0),
  // Suggested unlock criteria (admin still decides). Volume is kobo.
  CARD_TRUST_MIN_ORDERS: z.coerce.number().int().default(3),
  CARD_TRUST_MIN_VOLUME_KOBO: z.coerce.number().int().default(3_000_000),
  CARD_TRUST_MIN_AGE_DAYS: z.coerce.number().int().default(14),
  CARD_TRUST_MIN_SINCE_FIRST_DAYS: z.coerce.number().int().default(7),
  // Card-funded INJ hold. 0 turns that window off. The shorter window
  // starts after CARD_HOLD_TRUSTED_AFTER_DAYS or more than
  // CARD_HOLD_TRUSTED_AFTER_ORDERS completed card buys.
  CARD_HOLD_HOURS: z.coerce.number().int().default(72),
  CARD_HOLD_HOURS_TRUSTED: z.coerce.number().int().default(24),
  CARD_HOLD_TRUSTED_AFTER_DAYS: z.coerce.number().int().default(30),
  CARD_HOLD_TRUSTED_AFTER_ORDERS: z.coerce.number().int().default(5),
  // Lower card cap for the first NEW_CARD_USER_WINDOW_DAYS after unlock.
  NEW_CARD_USER_DAILY_KOBO: z.coerce.number().int().default(2_000_000),
  NEW_CARD_USER_DAILY_COUNT: z.coerce.number().int().default(3),
  NEW_CARD_USER_WINDOW_DAYS: z.coerce.number().int().default(30),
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
