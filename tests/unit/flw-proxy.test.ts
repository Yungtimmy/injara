import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const undiciFetch = vi.fn();
  const constructed: string[] = [];
  class ProxyAgent {
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      constructed.push(url);
    }
  }
  const env = {
    FLW_PROXY_URL: undefined as string | undefined,
    FIXIE_URL: undefined as string | undefined,
    FLW_SECRET_KEY: "sk_test",
  };
  return { undiciFetch, constructed, ProxyAgent, env };
});

vi.mock("undici", () => ({
  ProxyAgent: m.ProxyAgent,
  fetch: m.undiciFetch,
}));

vi.mock("../../src/config/env.js", () => ({
  getEnv: () => m.env,
}));

import { createPaymentLink } from "../../src/services/flutterwave.js";
import {
  describeFlutterwaveProxy,
  flwFetch,
  logFlutterwaveProxy,
  probeFlutterwaveProxyEgressIp,
  redactProxyError,
  resetFlutterwaveProxyAgent,
  resolveFlutterwaveProxyUrl,
} from "../../src/services/flw-proxy.js";

const PRIMARY = "http://flw-user:primary-pass@primary.example:8080";
const FIXIE = "http://fixie-user:fixie-pass@fixie.example:3128";

beforeEach(() => {
  m.env.FLW_PROXY_URL = undefined;
  m.env.FIXIE_URL = undefined;
  m.constructed.length = 0;
  m.undiciFetch.mockReset();
  m.undiciFetch.mockResolvedValue(new Response("{}", { status: 200 }));
  resetFlutterwaveProxyAgent();
  vi.restoreAllMocks();
});

describe("resolveFlutterwaveProxyUrl", () => {
  it("prefers FLW_PROXY_URL over FIXIE_URL", () => {
    expect(resolveFlutterwaveProxyUrl({ FLW_PROXY_URL: PRIMARY, FIXIE_URL: FIXIE })).toBe(PRIMARY);
    expect(describeFlutterwaveProxy({ FLW_PROXY_URL: PRIMARY, FIXIE_URL: FIXIE })).toEqual({
      enabled: true,
      host: "primary.example",
    });
  });

  it("falls back to FIXIE_URL and treats blanks as unset", () => {
    expect(resolveFlutterwaveProxyUrl({ FLW_PROXY_URL: "  ", FIXIE_URL: FIXIE })).toBe(FIXIE);
    expect(resolveFlutterwaveProxyUrl({ FIXIE_URL: FIXIE })).toBe(FIXIE);
    expect(describeFlutterwaveProxy({ FIXIE_URL: FIXIE }).host).toBe("fixie.example");
  });

  it("is direct when both are unset", () => {
    expect(resolveFlutterwaveProxyUrl({})).toBeUndefined();
    expect(describeFlutterwaveProxy({})).toEqual({ enabled: false, host: null });
  });
});

describe("flwFetch", () => {
  it("sends Flutterwave requests through FLW_PROXY_URL and not the global fetch", async () => {
    m.env.FLW_PROXY_URL = PRIMARY;
    m.env.FIXIE_URL = FIXIE;
    const globalFetch = vi.spyOn(globalThis, "fetch");

    await flwFetch("https://api.flutterwave.com/v3/balances/NGN", { method: "GET" });

    expect(globalFetch).not.toHaveBeenCalled();
    expect(m.undiciFetch).toHaveBeenCalledTimes(1);
    const [url, init] = m.undiciFetch.mock.calls[0] as [string, { dispatcher: { url: string } }];
    expect(url).toBe("https://api.flutterwave.com/v3/balances/NGN");
    expect(init.dispatcher.url).toBe(PRIMARY);
    expect(m.constructed).toEqual([PRIMARY]);
  });

  it("falls back to FIXIE_URL", async () => {
    m.env.FIXIE_URL = FIXIE;

    await flwFetch("https://api.flutterwave.com/v3/transfers", { method: "POST" });

    const init = m.undiciFetch.mock.calls[0][1] as { dispatcher: { url: string } };
    expect(init.dispatcher.url).toBe(FIXIE);
  });

  it("calls global fetch with no dispatcher when the proxy is unset", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));

    await flwFetch("https://api.flutterwave.com/v3/banks/NG");

    expect(m.undiciFetch).not.toHaveBeenCalled();
    expect(m.constructed).toEqual([]);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const init = globalFetch.mock.calls[0][1] as Record<string, unknown> | undefined;
    expect(init?.dispatcher).toBeUndefined();
  });

  it("refuses to proxy a non-Flutterwave host", async () => {
    m.env.FLW_PROXY_URL = PRIMARY;

    await expect(flwFetch("https://api.coingecko.com/api/v3/ping")).rejects.toThrow(/non-Flutterwave/);

    expect(m.undiciFetch).not.toHaveBeenCalled();
    expect(m.constructed).toEqual([]);
  });

  it("strips proxy credentials from thrown errors", async () => {
    m.env.FLW_PROXY_URL = PRIMARY;
    const cause = new Error(`tunnel failed for ${PRIMARY}`);
    const wrapped = new Error("fetch failed", { cause });
    m.undiciFetch.mockRejectedValue(wrapped);

    const thrown = await flwFetch("https://api.flutterwave.com/v3/transfers").then(
      () => {
        throw new Error("expected rejection");
      },
      (err: unknown) => err,
    );

    const blob = JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object));
    expect(blob).not.toContain("primary-pass");
    expect(blob).not.toContain("flw-user");
    expect(blob).not.toContain(PRIMARY);
    expect(blob).toContain("primary.example");
  });
});

describe("startup log", () => {
  it("logs the proxy host and never the URL", () => {
    const info = vi.fn();
    logFlutterwaveProxy({ info }, { FLW_PROXY_URL: PRIMARY });
    expect(info).toHaveBeenCalledWith({ host: "primary.example" }, "Flutterwave proxy enabled");
    expect(JSON.stringify(info.mock.calls)).not.toContain("primary-pass");
    expect(JSON.stringify(info.mock.calls)).not.toContain("flw-user");

    info.mockClear();
    logFlutterwaveProxy({ info }, {});
    expect(info).toHaveBeenCalledWith({ host: null }, "Flutterwave proxy disabled");
  });
});

describe("probeFlutterwaveProxyEgressIp", () => {
  it("does not open a connection when the proxy is unset", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    await expect(probeFlutterwaveProxyEgressIp()).resolves.toBeNull();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(m.undiciFetch).not.toHaveBeenCalled();
  });

  it("reads the echo IP through the proxy", async () => {
    m.env.FIXIE_URL = FIXIE;
    m.undiciFetch.mockResolvedValue(new Response(JSON.stringify({ ip: "54.195.3.54" }), { status: 200 }));

    await expect(probeFlutterwaveProxyEgressIp()).resolves.toBe("54.195.3.54");

    const [url, init] = m.undiciFetch.mock.calls[0] as [string, { dispatcher: { url: string } }];
    expect(url).toBe("https://api.ipify.org?format=json");
    expect(init.dispatcher.url).toBe(FIXIE);
  });
});

describe("redactProxyError", () => {
  it("removes the password and basic-auth token", () => {
    const basic = Buffer.from("flw-user:primary-pass").toString("base64");
    const err = redactProxyError(new Error(`auth ${basic} via ${PRIMARY} creds flw-user:primary-pass`), PRIMARY);
    expect(err.message).not.toContain("primary-pass");
    expect(err.message).not.toContain("flw-user");
    expect(err.message).not.toContain(basic);
    expect(err.message).toContain("primary.example");
  });
});

describe("Flutterwave call sites", () => {
  it("routes createPaymentLink through the proxy", async () => {
    m.env.FLW_PROXY_URL = PRIMARY;
    m.undiciFetch.mockResolvedValue(
      new Response(JSON.stringify({ status: "success", data: { link: "https://pay.example", id: "9" } }), {
        status: 200,
      }),
    );

    await createPaymentLink({
      txRef: "injara_buy_test",
      amount: "100.00",
      redirectUrl: "https://example.test/return",
      customer: { email: "a@example.test", name: "Ada" },
      customizations: { title: "Buy", description: "INJ" },
    });

    const [url, init] = m.undiciFetch.mock.calls[0] as [string, { dispatcher: { url: string }; headers: Record<string, string> }];
    expect(url).toBe("https://api.flutterwave.com/v3/payments");
    expect(init.dispatcher.url).toBe(PRIMARY);
    expect(init.headers.Authorization).toBe("Bearer sk_test");
  });

  it("keeps the proxy out of every other source file", () => {
    const allow = new Set([
      "src/services/flw-proxy.ts",
      "src/services/flutterwave.ts",
      "src/http/server.ts",
      "src/index.ts",
      "src/config/env.ts",
      "src/utils/logger.ts",
    ]);
    const files = walk("src");
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (!allow.has(file)) {
        expect(text, file).not.toMatch(/flw-proxy|ProxyAgent|FLW_PROXY_URL|FIXIE_URL|setGlobalDispatcher/);
      }
    }

    const flutterwave = readFileSync("src/services/flutterwave.ts", "utf8");
    expect(flutterwave).not.toMatch(/(?<!flw)fetch\s*\(/);
    expect(flutterwave).toContain("flwFetch(");

    const server = readFileSync("src/http/server.ts", "utf8");
    expect(server).not.toMatch(/ProxyAgent|setGlobalDispatcher/);
    expect(server).toContain('fetch("https://api.ipify.org?format=json"');

    const index = readFileSync("src/index.ts", "utf8");
    expect(index).toContain("logFlutterwaveProxy(log, env)");
    expect(index).not.toMatch(/ProxyAgent|HTTP_PROXY|HTTPS_PROXY/);
  });
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}
