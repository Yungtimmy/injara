import { beforeEach, describe, expect, it, vi } from "vitest";

const flwFetch = vi.hoisted(() => vi.fn());
const error = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/flw-proxy.js", () => ({ flwFetch }));
vi.mock("../../src/config/env.js", () => ({
  getEnv: () => ({ FLW_SECRET_KEY: "sk_test_secret" }),
}));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error, debug: vi.fn() }),
}));

import { resolveAccount } from "../../src/services/flutterwave.js";

const ACCOUNT = "8012345678";

beforeEach(() => {
  flwFetch.mockReset();
  error.mockReset();
});

describe("resolveAccount failure log", () => {
  it("records the bank code and Flutterwave message without the full account number", async () => {
    flwFetch.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          status: "error",
          message: "Unknown Bank Code",
          data: { account_number: ACCOUNT, account_name: "", bank_code: "100033" },
        }),
    });

    await expect(resolveAccount("100033", ACCOUNT)).rejects.toThrow("Unknown Bank Code");

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        bankCode: "100033",
        flwMessage: "Unknown Bank Code",
      }),
      "FLW resolve account failed",
    );
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain(ACCOUNT);
    expect(logged).not.toContain("sk_test_secret");
    expect(logged).toContain("****5678");
  });
});
