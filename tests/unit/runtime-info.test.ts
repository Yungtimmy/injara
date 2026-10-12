import { describe, expect, it } from "vitest";
import { resolveGitCommit } from "../../src/runtime/commit.js";
import { memorySample, startMemoryLogger } from "../../src/runtime/memory.js";
import { wholeNumericToBigInt } from "../../src/domain/money.js";

describe("resolveGitCommit", () => {
  it("prefers the commit baked into the build", () => {
    expect(
      resolveGitCommit({
        bakedCommit: "abc123",
        envCommit: "from-env",
        gitCommit: "from-git",
      }),
    ).toBe("abc123");
  });

  it("skips an unknown bake and uses the environment", () => {
    expect(resolveGitCommit({ bakedCommit: "unknown", envCommit: " from-env " })).toBe("from-env");
  });

  it("falls through to git, then unknown", () => {
    expect(resolveGitCommit({ gitCommit: "from-git" })).toBe("from-git");
    expect(resolveGitCommit({})).toBe("unknown");
  });
});

describe("startMemoryLogger", () => {
  it("logs rss and heapUsed and does not hold the process open", () => {
    const lines: Array<Record<string, unknown>> = [];
    const timer = startMemoryLogger(
      {
        info: (obj) => {
          lines.push(obj);
        },
      },
      "app",
      60_000,
    );
    clearInterval(timer);
    expect(timer.hasRef()).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "app" });
    expect(typeof lines[0]?.rss).toBe("number");
    expect(typeof lines[0]?.heapUsed).toBe("number");
    expect(lines[0]?.rss).toBeGreaterThan(0);
    expect(lines[0]?.heapUsed).toBeGreaterThan(0);
    const sample = memorySample();
    expect(sample.rss).toBeGreaterThan(0);
    expect(sample.heapUsed).toBeGreaterThan(0);
  });
});

describe("wholeNumericToBigInt", () => {
  it("accepts integer numeric text from Postgres", () => {
    expect(wholeNumericToBigInt("123")).toBe(123n);
    expect(wholeNumericToBigInt("123.000")).toBe(123n);
    expect(wholeNumericToBigInt(" 0 ")).toBe(0n);
  });

  it("rejects a fractional amount", () => {
    expect(() => wholeNumericToBigInt("1.5")).toThrow(/whole number/);
    expect(() => wholeNumericToBigInt("nope")).toThrow(/Invalid numeric/);
  });
});