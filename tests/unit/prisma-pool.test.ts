import { describe, expect, it } from "vitest";
import { pgPoolConfig } from "../../src/db/pool.js";

describe("pgPoolConfig", () => {
  it("caps the pool at 5 when the url has no query", () => {
    expect(pgPoolConfig("postgresql://injara:injara@localhost:5432/injara")).toEqual({
      connectionString: "postgresql://injara:injara@localhost:5432/injara",
      max: 5,
      schema: undefined,
    });
  });

  it("strips Prisma-only parameters and keeps the schema name", () => {
    expect(pgPoolConfig("postgresql://localhost/injara?schema=public")).toEqual({
      connectionString: "postgresql://localhost/injara",
      max: 5,
      schema: "public",
    });
  });

  it("keeps an explicit connection_limit as the pool size", () => {
    const config = pgPoolConfig("postgresql://localhost/injara?connection_limit=1&schema=public");
    expect(config.max).toBe(1);
    expect(config.schema).toBe("public");
    expect(config.connectionString).not.toContain("connection_limit");
  });

  it("leaves an empty url empty", () => {
    expect(pgPoolConfig("")).toEqual({ connectionString: "", max: 5, schema: undefined });
  });
});