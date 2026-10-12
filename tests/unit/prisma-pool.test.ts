import { describe, expect, it } from "vitest";
import { withPrismaConnectionLimit } from "../../src/db/pool.js";

describe("withPrismaConnectionLimit", () => {
  it("appends a cap when the url has no query", () => {
    expect(withPrismaConnectionLimit("postgresql://injara:injara@localhost:5432/injara")).toBe(
      "postgresql://injara:injara@localhost:5432/injara?connection_limit=5",
    );
  });

  it("appends with an ampersand when a query is already present", () => {
    expect(
      withPrismaConnectionLimit("postgresql://localhost/injara?schema=public"),
    ).toBe("postgresql://localhost/injara?schema=public&connection_limit=5");
  });

  it("keeps an explicit connection_limit", () => {
    const url = "postgresql://localhost/injara?connection_limit=1&schema=public";
    expect(withPrismaConnectionLimit(url)).toBe(url);
  });

  it("leaves an empty url empty", () => {
    expect(withPrismaConnectionLimit("")).toBe("");
  });
});
