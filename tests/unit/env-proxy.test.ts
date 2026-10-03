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

  it("leaves both unset when they are absent", () => {
    const env = loadEnv(base);
    expect(env.FLW_PROXY_URL).toBeUndefined();
    expect(env.FIXIE_URL).toBeUndefined();
    expect(resolveFlutterwaveProxyUrl(env)).toBeUndefined();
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
