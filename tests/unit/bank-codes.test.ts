import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const warn = vi.fn();
  return {
    warn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    resolveAccount: vi.fn(),
    listBanksNG: vi.fn(),
    env: { FLW_ENV: "live" as string },
  };
});

vi.mock("../../src/db/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/config/env.js", () => ({ getEnv: () => m.env }));
vi.mock("../../src/utils/logger.js", () => ({
  childLogger: () => ({ info: m.info, warn: m.warn, error: m.error, debug: m.debug }),
}));
vi.mock("../../src/services/flutterwave.js", () => ({
  resolveAccount: m.resolveAccount,
  listBanksNG: m.listBanksNG,
}));

import { resolveBankAccount, resolveBankCodeCandidates } from "../../src/services/banking.js";

const ACCOUNT = "8012345678";

function loggedText(): string {
  return JSON.stringify([...m.warn.mock.calls, ...m.info.mock.calls, ...m.error.mock.calls, ...m.debug.mock.calls]);
}

beforeEach(() => {
  m.warn.mockReset();
  m.info.mockReset();
  m.error.mockReset();
  m.debug.mockReset();
  m.resolveAccount.mockReset();
  m.listBanksNG.mockReset();
  m.env.FLW_ENV = "live";
  m.listBanksNG.mockResolvedValue([
    { id: 1, code: "100033", name: "PalmPay" },
    { id: 2, code: "999991", name: "PalmPay" },
    { id: 3, code: "044", name: "Access Bank" },
  ]);
});

describe("resolveBankCodeCandidates", () => {
  it("tries PalmPay's NIP code before the list code Flutterwave rejected", () => {
    expect(resolveBankCodeCandidates("PalmPay", "100033")).toEqual(["999991", "100033"]);
    expect(resolveBankCodeCandidates("PALMPAY", "100033")).toEqual(["999991", "100033"]);
    expect(resolveBankCodeCandidates("Palm Pay", "100033")).toEqual(["999991", "100033"]);
    expect(resolveBankCodeCandidates("PalmPay Limited", "100033")).toEqual(["999991", "100033"]);
    expect(resolveBankCodeCandidates("PalmPay MFB", "100033")).toEqual(["999991", "100033"]);
  });

  it("still selects PalmPay candidates when the list name does not match", () => {
    expect(resolveBankCodeCandidates("Mobile Wallet", "100033")).toEqual(["999991", "100033"]);
    expect(resolveBankCodeCandidates(undefined, "100033")).toEqual(["999991", "100033"]);
  });

  it("orders OPay, Moniepoint, and Kuda the same way", () => {
    expect(resolveBankCodeCandidates("OPay", "100004")).toEqual(["999992", "100004"]);
    expect(resolveBankCodeCandidates("OPay Digital Services Limited (OPay)", "999992")).toEqual([
      "999992",
      "100004",
    ]);
    expect(resolveBankCodeCandidates("Paycom", "999992")).toEqual(["999992", "100004"]);
    expect(resolveBankCodeCandidates("Moniepoint Microfinance Bank", "50515")).toEqual(["50515", "090405"]);
    expect(resolveBankCodeCandidates("Moniepoint MFB", "090405")).toEqual(["50515", "090405"]);
    expect(resolveBankCodeCandidates("Kuda Bank", "50211")).toEqual(["50211", "090267"]);
    expect(resolveBankCodeCandidates("Kuda Microfinance Bank", "090267")).toEqual(["50211", "090267"]);
  });

  it("appends a list code that is not one of the known codes", () => {
    expect(resolveBankCodeCandidates("PalmPay", "111222")).toEqual(["999991", "100033", "111222"]);
  });

  it("keeps a single code for ordinary banks", () => {
    expect(resolveBankCodeCandidates("Access Bank", "044")).toEqual(["044"]);
    expect(resolveBankCodeCandidates("GTBank", "058")).toEqual(["058"]);
    expect(resolveBankCodeCandidates("Guaranty Trust Bank", "058")).toEqual(["058"]);
    expect(resolveBankCodeCandidates("Zenith Bank", "999")).toEqual(["057", "999"]);
    expect(resolveBankCodeCandidates(undefined, "058")).toEqual(["058"]);
  });
});

describe("resolveBankAccount", () => {
  it("stores the PalmPay code Flutterwave accepted and does not try the rest", async () => {
    m.resolveAccount.mockResolvedValueOnce({
      status: "success",
      message: "Account details fetched",
      data: { account_number: ACCOUNT, account_name: "Ada Lovelace", bank_code: "999991" },
    });

    const resolved = await resolveBankAccount("100033", ACCOUNT, "PalmPay");

    expect(resolved.bankCode).toBe("999991");
    expect(resolved.accountName).toBe("Ada Lovelace");
    expect(m.resolveAccount).toHaveBeenCalledTimes(1);
    expect(m.resolveAccount).toHaveBeenCalledWith("999991", ACCOUNT);
    expect(loggedText()).not.toContain(ACCOUNT);
  });

  it("tries the next PalmPay code when Flutterwave rejects the first", async () => {
    m.resolveAccount
      .mockRejectedValueOnce(new Error("Unknown Bank Code"))
      .mockResolvedValueOnce({
        status: "success",
        message: "Account details fetched",
        data: { account_number: ACCOUNT, account_name: "Ada Lovelace", bank_code: "100033" },
      });

    const resolved = await resolveBankAccount("100033", ACCOUNT, "PalmPay");

    expect(resolved.bankCode).toBe("100033");
    expect(m.resolveAccount.mock.calls.map((call) => call[0])).toEqual(["999991", "100033"]);
    const failed = m.warn.mock.calls.find((call) => call[1] === "FLW resolve attempt failed");
    expect(failed?.[0]).toMatchObject({ bankCode: "999991", flwMessage: "Unknown Bank Code", bankName: "PalmPay" });
    expect(loggedText()).not.toContain(ACCOUNT);
  });

  it("stops when the code is recognized but the account number is invalid", async () => {
    m.resolveAccount.mockRejectedValueOnce(
      new Error("Sorry, that account number is invalid, please check and try again"),
    );

    await expect(resolveBankAccount("100033", ACCOUNT, "PalmPay")).rejects.toThrow(/invalid/i);
    expect(m.resolveAccount).toHaveBeenCalledTimes(1);
    expect(m.resolveAccount).toHaveBeenCalledWith("999991", ACCOUNT);
  });

  it("logs every rejected code and message when none are accepted", async () => {
    m.resolveAccount.mockRejectedValue(new Error("Unknown Bank Code"));

    await expect(resolveBankAccount("100033", ACCOUNT, "PalmPay Limited")).rejects.toThrow("Unknown Bank Code");
    expect(m.resolveAccount.mock.calls.map((call) => call[0])).toEqual(["999991", "100033"]);

    const failures = m.warn.mock.calls.filter((call) => call[1] === "FLW resolve attempt failed");
    expect(failures.map((call) => call[0])).toEqual([
      { bankCode: "999991", bankName: "PalmPay Limited", flwMessage: "Unknown Bank Code" },
      { bankCode: "100033", bankName: "PalmPay Limited", flwMessage: "Unknown Bank Code" },
    ]);
    expect(loggedText()).not.toContain(ACCOUNT);
  });

  it("does not call Flutterwave in sandbox and keeps the list code", async () => {
    m.env.FLW_ENV = "sandbox";

    const resolved = await resolveBankAccount("100033", ACCOUNT, "PalmPay");

    expect(resolved.bankCode).toBe("100033");
    expect(resolved.accountName).toBe("SANDBOX USER 5678");
    expect(m.resolveAccount).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain(ACCOUNT);
  });

  it("tries the mapped code then the list code for an ordinary bank", async () => {
    m.resolveAccount
      .mockRejectedValueOnce(new Error("Unknown Bank Code"))
      .mockResolvedValueOnce({
        status: "success",
        message: "Account details fetched",
        data: { account_number: ACCOUNT, account_name: "Ada Lovelace", bank_code: "999" },
      });

    const resolved = await resolveBankAccount("999", ACCOUNT, "Zenith Bank");

    expect(resolved.bankCode).toBe("999");
    expect(m.resolveAccount.mock.calls.map((call) => call[0])).toEqual(["057", "999"]);
  });
});
