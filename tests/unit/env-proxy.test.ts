import { describe, expect, it } from "vitest";
import { loadEnv } from "../../src/config/env.js";
import { resolveFlutterwaveProxyUrl } from "../../src/services/flw-proxy.js";

const base = {
  DATABASE_URL: "postgresql://localhost:5432/injara",
  TELEGRAM_BOT_TOKEN: "token",
};

describe("proxy env validation", () => {
  it("stores FLW_PROXY_URL and falls back to FIXIE_URL when the preferred var is blank", () => {
    const preferred = loadEnv({
      ...base,
      FLW_PROXY_URL: "http://user:primary-pass@primary.example:8080",
      FIXIE_URL: "http://user:fixie-pass@fixie.example:3128",
    });
    expect(resolveFlutterwaveProxyUrl(preferred)).toBe(preferred.FLW_PROXY_URL);

    const fallback = loadEnv({
      ...base,
      FLW_PROXY_URL: "   ",
      FIXIE_URL: "http://user:fixie-pass@fixie.example:3128",
    });
    expect(fallback.FLW_PROXY_URL).toBeUndefined();
    expect(resolveFlutterwaveProxyUrl(fallback)).toBe(fallback.FIXIE_URL);
  });

  it("leaves both unset when they are absent and defaults the scope to transfers", () => {
    const env = loadEnv(base);
    expect(env.FLW_PROXY_URL).toBeUndefined();
    expect(env.FIXIE_URL).toBeUndefined();
    expect(resolveFlutterwaveProxyUrl(env)).toBeUndefined();
    expect(env.FLW_PROXY_SCOPE).toBe("transfers");
    expect(env.FLW_NGN_BALANCE_SYNC_SEC).toBe(1800);
    expect(env.CHARGE_VERIFY_FIRST_SEC).toBe(120);
    expect(env.CHARGE_VERIFY_INTERVAL_SEC).toBe(600);
    expect(env.PAYOUT_SWEEP_HOURLY_LIMIT).toBe(6);
    expect(env.PAYOUT_SWEEP_DAILY_LIMIT).toBe(24);
    expect(env.PAYOUT_SWEEP_MONTHLY_LIMIT).toBe(50);
    expect(env.SUPPORT_URL).toBe("https://t.me/injaratg");
  });

  it("defaults a blank SUPPORT_URL and accepts an http(s) override", () => {
    expect(loadEnv({ ...base, SUPPORT_URL: "  " }).SUPPORT_URL).toBe("https://t.me/injaratg");
    expect(loadEnv({ ...base, SUPPORT_URL: "https://t.me/example" }).SUPPORT_URL).toBe(
      "https://t.me/example",
    );
    expect(() => loadEnv({ ...base, SUPPORT_URL: "not a url" })).toThrow();
  });

  it("accepts proxy scope and poll intervals, and treats blanks as the defaults", () => {
    const all = loadEnv({
      ...base,
      FLW_PROXY_SCOPE: " ALL ",
      FLW_NGN_BALANCE_SYNC_SEC: "0",
      CHARGE_VERIFY_FIRST_SEC: "30",
      CHARGE_VERIFY_INTERVAL_SEC: "0",
    });
    expect(all.FLW_PROXY_SCOPE).toBe("all");
    expect(all.FLW_NGN_BALANCE_SYNC_SEC).toBe(0);
    expect(all.CHARGE_VERIFY_FIRST_SEC).toBe(30);
    expect(all.CHARGE_VERIFY_INTERVAL_SEC).toBe(0);

    const blank = loadEnv({
      ...base,
      FLW_PROXY_SCOPE: "   ",
      FLW_NGN_BALANCE_SYNC_SEC: " ",
      CHARGE_VERIFY_INTERVAL_SEC: "",
    });
    expect(blank.FLW_PROXY_SCOPE).toBe("transfers");
    expect(blank.FLW_NGN_BALANCE_SYNC_SEC).toBe(1800);
    expect(blank.CHARGE_VERIFY_INTERVAL_SEC).toBe(600);
  });

  it("keeps a valid sweep limit and falls back when the value cannot be a cap", () => {
    const valid = loadEnv({
      ...base,
      PAYOUT_SWEEP_HOURLY_LIMIT: "12",
      PAYOUT_SWEEP_DAILY_LIMIT: "30",
      PAYOUT_SWEEP_MONTHLY_LIMIT: "500",
    });
    expect(valid.PAYOUT_SWEEP_HOURLY_LIMIT).toBe(12);
    expect(valid.PAYOUT_SWEEP_DAILY_LIMIT).toBe(30);
    expect(valid.PAYOUT_SWEEP_MONTHLY_LIMIT).toBe(500);

    const blanks = loadEnv({
      ...base,
      PAYOUT_SWEEP_HOURLY_LIMIT: "   ",
      PAYOUT_SWEEP_DAILY_LIMIT: "",
      PAYOUT_SWEEP_MONTHLY_LIMIT: " ",
    });
    expect(blanks.PAYOUT_SWEEP_HOURLY_LIMIT).toBe(6);
    expect(blanks.PAYOUT_SWEEP_DAILY_LIMIT).toBe(24);
    expect(blanks.PAYOUT_SWEEP_MONTHLY_LIMIT).toBe(50);

    for (const bad of ["nope", "0", "00", "-3", "6.5", "1e3", "+6", "501", "999999", "100000000000000000000"]) {
      const env = loadEnv({
        ...base,
        PAYOUT_SWEEP_HOURLY_LIMIT: bad,
        PAYOUT_SWEEP_DAILY_LIMIT: bad,
        PAYOUT_SWEEP_MONTHLY_LIMIT: bad,
      });
      expect(env.PAYOUT_SWEEP_HOURLY_LIMIT, bad).toBe(6);
      expect(env.PAYOUT_SWEEP_DAILY_LIMIT, bad).toBe(24);
      expect(env.PAYOUT_SWEEP_MONTHLY_LIMIT, bad).toBe(50);
    }
  });

  it("rejects an unknown proxy scope and a non-integer interval", () => {
    expect(() => loadEnv({ ...base, FLW_PROXY_SCOPE: "balances" })).toThrow(/Invalid environment|invalid/i);
    expect(() => loadEnv({ ...base, FLW_NGN_BALANCE_SYNC_SEC: "30m" })).toThrow();
  });

  it("rejects a non-http proxy URL without echoing the password", () => {
    const secret = "supersecret-proxy-pass";
    let thrown: unknown;
    try {
      loadEnv({
        ...base,
        FLW_PROXY_URL: `ftp://flw-user:${secret}@primary.example:21`,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const blob = JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object));
    expect(blob).not.toContain(secret);
    expect(blob).not.toContain("flw-user");
    expect(blob).toMatch(/http or https/);
  });
});
