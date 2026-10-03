import { beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<string | null>>());
const describeProxy = vi.hoisted(() =>
  vi.fn(() => ({ enabled: false as boolean, host: null as string | null })),
);

vi.mock("../../src/config/env.js", () => ({
  getEnv: () => ({ OPS_TOKEN: "ops-secret" }),
}));

vi.mock("../../src/services/flw-proxy.js", () => ({
  describeFlutterwaveProxy: describeProxy,
  probeFlutterwaveProxyEgressIp: probe,
}));

import { buildServer } from "../../src/http/server.js";

beforeEach(() => {
  probe.mockReset();
  describeProxy.mockReset();
  vi.restoreAllMocks();
});

describe("GET /ops/egress-ip", () => {
  it("rejects a missing ops token before any egress lookup", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const app = await buildServer();

    const res = await app.inject({ method: "GET", url: "/ops/egress-ip" });

    expect(res.statusCode).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    await app.close();
  });

  it("reports the direct IP and the Flutterwave proxy IP separately", async () => {
    describeProxy.mockReturnValue({ enabled: true, host: "primary.example", scope: "transfers" });
    probe.mockResolvedValue("54.195.3.54");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ip: "203.0.113.8" }), { status: 200 }),
    );
    const app = await buildServer();

    const res = await app.inject({
      method: "GET",
      url: "/ops/egress-ip",
      headers: { "x-ops-token": "ops-secret" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      egressIp: "203.0.113.8",
      requestIp: expect.any(String),
      flutterwaveProxy: {
        enabled: true,
        host: "primary.example",
        scope: "transfers",
        egressIp: "54.195.3.54",
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as Record<string, unknown> | undefined;
    expect(init?.dispatcher).toBeUndefined();
    expect(String(fetchSpy.mock.calls[0][0])).toContain("api.ipify.org");
    expect(probe).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("does not probe the proxy when it is disabled", async () => {
    describeProxy.mockReturnValue({ enabled: false, host: null, scope: "transfers" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ip: "203.0.113.8" }), { status: 200 }),
    );
    const app = await buildServer();

    const res = await app.inject({
      method: "GET",
      url: "/ops/egress-ip",
      headers: { "x-ops-token": "ops-secret" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().flutterwaveProxy).toEqual({
      enabled: false,
      host: null,
      scope: "transfers",
      egressIp: null,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
