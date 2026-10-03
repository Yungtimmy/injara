import { beforeEach, describe, expect, it, vi } from "vitest";

const flwFetch = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/flw-proxy.js", () => ({ flwFetch }));
vi.mock("../../src/config/env.js", () => ({
  getEnv: () => ({ FLW_SECRET_KEY: "sk_test" }),
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { lookupTransfersStrict } from "../../src/services/flutterwave.js";
import { interpretTransferLookups } from "../../src/services/payout-lookup.js";

function httpResponse(status: number, body: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

beforeEach(() => {
  flwFetch.mockReset();
});

describe("lookupTransfersStrict", () => {
  it("counts an empty success list as no transfer", async () => {
    flwFetch.mockResolvedValue(httpResponse(200, JSON.stringify({ status: "success", data: [] })));
    await expect(lookupTransfersStrict("injara_po_sell_20261003_65b1")).resolves.toEqual({
      result: "none",
    });
  });

  it("returns the transfer when Flutterwave lists one", async () => {
    flwFetch.mockResolvedValue(
      httpResponse(200, JSON.stringify({
        status: "success",
        data: [{ id: 42, reference: "ref", status: "successful" }],
      })),
    );
    const lookup = await lookupTransfersStrict("ref");
    expect(lookup.result).toBe("found");
    if (lookup.result === "found") expect(lookup.transfers[0]?.id).toBe(42);
  });

  it("treats HTTP errors, bad JSON, error bodies, and thrown requests as unknown", async () => {
    flwFetch.mockResolvedValueOnce(httpResponse(403, JSON.stringify({ status: "error", message: "blocked" })));
    await expect(lookupTransfersStrict("ref")).resolves.toMatchObject({ result: "error" });

    flwFetch.mockResolvedValueOnce(httpResponse(200, "<html>bad gateway</html>"));
    await expect(lookupTransfersStrict("ref")).resolves.toEqual({ result: "error", reason: "non-JSON" });

    flwFetch.mockResolvedValueOnce(httpResponse(200, JSON.stringify({ status: "error", message: "nope" })));
    await expect(lookupTransfersStrict("ref")).resolves.toMatchObject({ result: "error", reason: "nope" });

    flwFetch.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    await expect(lookupTransfersStrict("ref")).resolves.toMatchObject({
      result: "error",
      reason: expect.stringContaining("timeout"),
    });
  });

  it("keeps only transfers whose reference matches the one we asked about", async () => {
    const base = "injara_po_sell_20261003_65b1";
    flwFetch.mockResolvedValueOnce(
      httpResponse(200, JSON.stringify({
        status: "success",
        data: [
          { id: 1, reference: base, status: "failed" },
          { id: 2, reference: `${base}_r2`, status: "successful" },
          { id: 3, reference: "someone_else", status: "successful" },
        ],
      })),
    );
    await expect(lookupTransfersStrict(base)).resolves.toEqual({
      result: "found",
      transfers: [{ id: 1, reference: base, status: "failed" }],
    });

    flwFetch.mockResolvedValueOnce(
      httpResponse(200, JSON.stringify({
        status: "success",
        data: [{ id: 2, reference: `${base}_r2`, status: "successful" }],
      })),
    );
    await expect(lookupTransfersStrict(base)).resolves.toEqual({ result: "none" });
  });

  it("treats a multi-page transfer list as unknown", async () => {
    flwFetch.mockResolvedValueOnce(
      httpResponse(200, JSON.stringify({
        status: "success",
        meta: { page_info: { total: 20, current_page: 1, total_pages: 2 } },
        data: [],
      })),
    );
    await expect(lookupTransfersStrict("ref")).resolves.toEqual({
      result: "error",
      reason: "transfer list has 2 pages",
    });

    flwFetch.mockResolvedValueOnce(
      httpResponse(200, JSON.stringify({
        status: "success",
        meta: { page_info: { total: 5, current_page: 1, total_pages: 1 } },
        data: [{ id: 1, reference: "other", status: "successful" }],
      })),
    );
    await expect(lookupTransfersStrict("ref")).resolves.toEqual({
      result: "error",
      reason: "transfer list total 5 exceeds 1 returned rows",
    });
  });

  it("treats a row with a missing or empty reference as unknown", async () => {
    flwFetch.mockResolvedValueOnce(
      httpResponse(200, JSON.stringify({
        status: "success",
        meta: { page_info: { total: 1, current_page: 1, total_pages: 1 } },
        data: [{ id: 1, status: "successful" }],
      })),
    );
    await expect(lookupTransfersStrict("ref")).resolves.toEqual({
      result: "error",
      reason: "transfer row missing reference",
    });

    flwFetch.mockResolvedValueOnce(
      httpResponse(200, JSON.stringify({
        status: "success",
        meta: { page_info: { total: 2, current_page: 1, total_pages: 1 } },
        data: [
          { id: 1, reference: "ref", status: "successful" },
          { id: 2, reference: "  ", status: "successful" },
        ],
      })),
    );
    await expect(lookupTransfersStrict("ref")).resolves.toEqual({
      result: "error",
      reason: "transfer row missing reference",
    });
  });

  it("accepts a single complete page whose rows all have references", async () => {
    flwFetch.mockResolvedValue(
      httpResponse(200, JSON.stringify({
        status: "success",
        meta: { page_info: { total: 1, current_page: 1, total_pages: 1 } },
        data: [{ id: 42, reference: "ref", status: "successful" }],
      })),
    );
    const lookup = await lookupTransfersStrict("ref");
    expect(lookup).toEqual({
      result: "found",
      transfers: [{ id: 42, reference: "ref", status: "successful" }],
    });
  });
});

describe("interpretTransferLookups", () => {
  it("stops on the first failed lookup instead of treating it as nothing found", () => {
    const decision = interpretTransferLookups([
      { reference: "old", lookup: { result: "error", reason: "timeout" } },
      { reference: "current", lookup: { result: "none" } },
    ]);
    expect(decision).toEqual({ action: "unknown", reference: "old", reason: "timeout" });
  });

  it("refuses to send when any earlier reference already has a transfer", () => {
    const decision = interpretTransferLookups([
      {
        reference: "old",
        lookup: { result: "found", transfers: [{ id: 7, reference: "old", status: "successful" }] },
      },
      { reference: "current", lookup: { result: "none" } },
    ]);
    expect(decision.action).toBe("existing");
  });

  it("flags two transfers as a possible double payout", () => {
    const decision = interpretTransferLookups([
      {
        reference: "old",
        lookup: { result: "found", transfers: [{ id: 7, reference: "old", status: "successful" }] },
      },
      {
        reference: "current",
        lookup: { result: "found", transfers: [{ id: 8, reference: "current", status: "NEW" }] },
      },
    ]);
    expect(decision.action).toBe("double");
  });

  it("sends only when every reference comes back empty", () => {
    expect(
      interpretTransferLookups([
        { reference: "old", lookup: { result: "none" } },
        { reference: "current", lookup: { result: "none" } },
      ]).action,
    ).toBe("send");
  });

  it("ignores a transfer whose own reference is not one this payout owns", () => {
    const base = "injara_po_sell_20261003_65b1";
    const decision = interpretTransferLookups(
      [
        {
          reference: base,
          lookup: {
            result: "found",
            transfers: [
              { id: 2, reference: `${base}_r2`, status: "successful" },
              { id: 3, reference: "someone_else", status: "successful" },
            ],
          },
        },
        { reference: `${base}_r2`, lookup: { result: "none" } },
      ],
      [base, `${base}_r2`],
    );
    expect(decision.action).toBe("send");
  });
});
