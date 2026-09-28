import { describe, it, expect } from "vitest";
import { sanitizeCustomerName } from "../../src/services/flutterwave.js";

describe("sanitizeCustomerName", () => {
  it("strips astral-plane emoji but keeps the rest", () => {
    expect(sanitizeCustomerName("Tebasv2 🦇")).toBe("Tebasv2");
    expect(sanitizeCustomerName("Emoji😀Here")).toBe("EmojiHere");
  });

  it("returns undefined when only emoji remain", () => {
    expect(sanitizeCustomerName("🦇")).toBeUndefined();
    expect(sanitizeCustomerName("😀😀")).toBeUndefined();
  });

  it("returns undefined for empty / missing names", () => {
    expect(sanitizeCustomerName(undefined)).toBeUndefined();
    expect(sanitizeCustomerName("")).toBeUndefined();
    expect(sanitizeCustomerName("   ")).toBeUndefined();
  });

  it("preserves accented Latin, CJK, and apostrophes", () => {
    expect(sanitizeCustomerName("Adébáyọ̀")).toBe("Adébáyọ̀");
    expect(sanitizeCustomerName("李雷")).toBe("李雷");
    expect(sanitizeCustomerName("O'Brien")).toBe("O'Brien");
  });

  it("collapses whitespace and trims", () => {
    expect(sanitizeCustomerName("  John   Doe  ")).toBe("John Doe");
    expect(sanitizeCustomerName("Jane 🦇 Doe")).toBe("Jane Doe");
  });
});
