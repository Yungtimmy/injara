import { describe, expect, it } from "vitest";
import {
  formatWithdrawConfirm,
  formatWithdrawPrompt,
  insufficientSellBalanceMessage,
  insufficientWithdrawMessage,
} from "../../src/services/withdraw-copy.js";

describe("withdraw copy", () => {
  it("does not list a network fee before asking for an amount", () => {
    const text = formatWithdrawPrompt("1.2");
    expect(text).toContain("Available: 1.2 INJ");
    expect(text).toContain("Enter the amount of INJ to withdraw");
    expect(text).not.toMatch(/fee|gas/i);
  });

  it("confirms the INJ that will arrive, without a fee or total line", () => {
    const text = formatWithdrawConfirm("0.05", "inj1destination");
    expect(text).toContain("Amount: 0.05 INJ");
    expect(text).toContain("To: inj1destination");
    expect(text).not.toMatch(/fee|gas|total/i);
  });

  it("states the full balance required without calling the difference a fee", () => {
    const text = insufficientWithdrawMessage("15000000000000000", "10000000000000000");
    expect(text).toBe("Insufficient balance. You need 0.015 INJ but have 0.01 INJ.");
    expect(text).not.toMatch(/fee|gas/i);
  });

  it("does not mention gas when a sell cannot cover the transfer", () => {
    const text = insufficientSellBalanceMessage("1000000000000000000");
    expect(text).toBe("Insufficient INJ in your wallet to sell. Balance: 1 INJ.");
    expect(text).not.toMatch(/fee|gas/i);
  });
});
