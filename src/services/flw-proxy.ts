import { ProxyAgent, fetch as undiciFetch } from "undici";
import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "flutterwave-proxy" });

const FLUTTERWAVE_HOST = "api.flutterwave.com";
const IP_ECHO_URL = "https://api.ipify.org?format=json";

export type FlutterwaveProxyScope = "transfers" | "all";

export type FlutterwaveProxyEnv = {
  FLW_PROXY_URL?: string | undefined;
  FIXIE_URL?: string | undefined;
  FLW_PROXY_SCOPE?: string | undefined;
};

export type FlutterwaveProxyStatus =
  | { enabled: false; host: null; scope: FlutterwaveProxyScope }
  | { enabled: true; host: string; scope: FlutterwaveProxyScope };

/**
 * `proxy: "required"` forces the whitelisted proxy whenever one is
 * configured, even when FLW_PROXY_SCOPE is `transfers` and the path is
 * not on the allow-list. Dispute accept and decline use this: PUT
 * /v3/chargebacks/{id} moves money and is not a transfer or a refund.
 * The field is stripped before undici.
 */
export type FlwFetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  proxy?: "required";
};

type FetchInit = Omit<FlwFetchInit, "proxy">;

export type FlwHttpResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

let cachedAgent: { url: string; agent: ProxyAgent } | undefined;

/** Drop the cached agent. Tests use this; production keeps one agent per URL. */
export function resetFlutterwaveProxyAgent(): void {
  cachedAgent = undefined;
}

function nonempty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** FLW_PROXY_URL wins. FIXIE_URL is Fixie's default variable. Blank means unset. */
export function resolveFlutterwaveProxyUrl(env: FlutterwaveProxyEnv): string | undefined {
  return nonempty(env.FLW_PROXY_URL) ?? nonempty(env.FIXIE_URL);
}

/**
 * `transfers` (default) proxies only calls Flutterwave documents as
 * IP-allowlisted. `all` proxies every Flutterwave call. Anything else,
 * including a blank, stays on `transfers` so a bad value cannot put the
 * balance poll back on the proxy.
 */
export function resolveFlutterwaveProxyScope(env: FlutterwaveProxyEnv): FlutterwaveProxyScope {
  const raw = env.FLW_PROXY_SCOPE?.trim().toLowerCase();
  if (raw === "all") return "all";
  return "transfers";
}

/**
 * Flutterwave's IP allow-list (Help Center "Are there any security
 * implications for IP whitelisting?", the whitelist dashboard, and the
 * v12 security note) covers:
 * - making transfers (bank, mobile-money, wallet)
 * - bill payments
 * - issuing virtual cards
 * - BVN (named on the dashboard)
 * - any transaction that impacts the account balance
 *
 * Refunds debit the wallet, so they stay on the proxy. GET /transfers is
 * included because the dashboard applies the list to transfer API requests,
 * not only the create call.
 *
 * Not on that list: balance reads (GET /balances), charge verification
 * (GET /transactions/.../verify and verify_by_reference), and payment-link
 * creation (POST /payments). Those go direct unless scope is `all`.
 */
export function flutterwavePathNeedsWhitelistedIp(pathname: string): boolean {
  const path = pathname.toLowerCase();
  return (
    path.includes("/transfers") ||
    path.includes("/refund") ||
    path.includes("/bills") ||
    path.includes("/virtual-cards") ||
    path.includes("/bvn")
  );
}

export function describeFlutterwaveProxy(env: FlutterwaveProxyEnv): FlutterwaveProxyStatus {
  const scope = resolveFlutterwaveProxyScope(env);
  const proxyUrl = resolveFlutterwaveProxyUrl(env);
  if (!proxyUrl) return { enabled: false, host: null, scope };
  return { enabled: true, host: new URL(proxyUrl).hostname, scope };
}

export function logFlutterwaveProxy(
  logger: { info: (obj: object, msg: string) => void },
  env: FlutterwaveProxyEnv,
): void {
  const status = describeFlutterwaveProxy(env);
  if (status.enabled) {
    logger.info({ host: status.host, scope: status.scope }, "Flutterwave proxy enabled");
    return;
  }
  logger.info({ host: null }, "Flutterwave proxy disabled");
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function redactSecrets(text: string, proxyUrl: string | undefined): string {
  let out = text;
  if (proxyUrl) {
    let host = "proxy";
    let port = "";
    let user = "";
    let pass = "";
    try {
      const parsed = new URL(proxyUrl);
      host = parsed.hostname || host;
      port = parsed.port ? `:${parsed.port}` : "";
      user = safeDecode(parsed.username);
      pass = safeDecode(parsed.password);
    } catch {
      host = "proxy";
    }
    out = out.split(proxyUrl).join(`http://[redacted]@${host}${port}`);
    if (user && pass) {
      out = out.split(`${user}:${pass}`).join("[redacted]");
      const basic = Buffer.from(`${user}:${pass}`).toString("base64");
      if (basic.length >= 8) out = out.split(basic).join("[redacted]");
    }
    if (user.length >= 4) {
      out = out.split(`${user}@`).join("[redacted]@");
      out = out.split(`${user}:`).join("[redacted]:");
    }
    if (pass.length >= 4) out = out.split(pass).join("[redacted]");
  }
  return out.replace(/\/\/[^\s/@]+:[^\s/@]+@/g, "//[redacted]@");
}

export function redactProxyError(err: unknown, proxyUrl: string | undefined, seen = new Set<unknown>()): Error {
  if (err && typeof err === "object") {
    if (seen.has(err)) return new Error("Circular error");
    seen.add(err);
  }
  if (!(err instanceof Error)) {
    return new Error(redactSecrets(String(err), proxyUrl));
  }
  const clean = new Error(redactSecrets(err.message, proxyUrl));
  clean.name = err.name;
  if (typeof err.stack === "string") {
    clean.stack = redactSecrets(err.stack, proxyUrl);
  }
  if (err instanceof AggregateError) {
    clean.cause = err.errors.map((item) => redactProxyError(item, proxyUrl, seen));
    return clean;
  }
  if (err.cause !== undefined) {
    clean.cause = redactProxyError(err.cause, proxyUrl, seen);
  }
  return clean;
}

function proxyAgent(url: string): ProxyAgent {
  if (cachedAgent?.url === url) return cachedAgent.agent;
  const agent = new ProxyAgent(url);
  cachedAgent = { url, agent };
  return agent;
}

function assertFlutterwaveHost(url: string): void {
  const host = new URL(url).hostname;
  if (host !== FLUTTERWAVE_HOST) {
    throw new Error(`Refusing to send non-Flutterwave request through the Flutterwave proxy (${host})`);
  }
}

async function fetchUsingProxy(
  url: string,
  init: FetchInit | undefined,
  proxyUrl: string | undefined,
): Promise<FlwHttpResponse> {
  try {
    if (!proxyUrl) {
      return await fetch(url, init);
    }
    // Per-request dispatcher. Do not call setGlobalDispatcher or set HTTP(S)_PROXY.
    // ProxyAgent tunnels HTTPS with CONNECT.
    return await undiciFetch(url, {
      ...init,
      dispatcher: proxyAgent(proxyUrl),
    });
  } catch (err) {
    throw redactProxyError(err, proxyUrl);
  }
}

/**
 * Flutterwave API calls only. With scope `transfers` (the default) the
 * proxy is used for allow-listed paths and for any call marked
 * `proxy: "required"`. Scope `all` proxies every call. Direct when no
 * proxy is configured.
 */
export async function flwFetch(url: string, init?: FlwFetchInit): Promise<FlwHttpResponse> {
  assertFlutterwaveHost(url);
  const { proxy: proxyMode, ...httpInit } = init ?? {};
  const env = getEnv();
  const proxyUrl = resolveFlutterwaveProxyUrl(env);
  const scope = resolveFlutterwaveProxyScope(env);
  const useProxy =
    !!proxyUrl &&
    (scope === "all" ||
      proxyMode === "required" ||
      flutterwavePathNeedsWhitelistedIp(new URL(url).pathname));
  if (proxyMode === "required" && !proxyUrl) {
    log.warn({ url }, "Flutterwave call requires the whitelisted proxy but none is configured");
  }
  return fetchUsingProxy(url, httpInit, useProxy ? proxyUrl : undefined);
}

/**
 * One IP-echo request through the Flutterwave proxy. Returns null when the
 * proxy is unset or the probe fails. Never throws the proxy URL.
 */
export async function probeFlutterwaveProxyEgressIp(): Promise<string | null> {
  const env = getEnv();
  const proxyUrl = resolveFlutterwaveProxyUrl(env);
  if (!proxyUrl) return null;
  try {
    const response = await fetchUsingProxy(IP_ECHO_URL, { signal: AbortSignal.timeout(8_000) }, proxyUrl);
    const body = (await response.json()) as { ip?: string };
    return body.ip ?? null;
  } catch (err) {
    log.warn({ err: redactProxyError(err, proxyUrl) }, "Flutterwave proxy egress probe failed");
    return null;
  }
}
