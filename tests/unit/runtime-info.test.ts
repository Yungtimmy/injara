import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMIT_ENV_KEYS, commitFromEnvironment, resolveGitCommit } from "../../src/runtime/commit.js";
import { COMMIT_ENV_KEYS as scriptEnvKeys, resolveBuildCommit } from "../../scripts/write-build-info.mjs";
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

describe("commitFromEnvironment", () => {
  it("reads the same names the build script reads", () => {
    expect([...scriptEnvKeys]).toEqual([...COMMIT_ENV_KEYS]);
  });

  it("uses GIT_COMMIT, SOURCE_COMMIT, or a PXXL commit variable", () => {
    expect(commitFromEnvironment({ GIT_COMMIT: " from-git-env " })).toBe("from-git-env");
    expect(commitFromEnvironment({ SOURCE_COMMIT: "source" })).toBe("source");
    expect(commitFromEnvironment({ PXXL_GIT_COMMIT_SHA: "pxxl-sha" })).toBe("pxxl-sha");
    expect(commitFromEnvironment({ PXXL_DEPLOYMENT_COMMIT: "deployed" })).toBe("deployed");
  });

  it("ignores blank, unknown, and commit messages", () => {
    expect(commitFromEnvironment({ GIT_COMMIT: "  ", SOURCE_COMMIT: "unknown" })).toBeUndefined();
    expect(commitFromEnvironment({ PXXL_COMMIT_MESSAGE: "ship it" })).toBeUndefined();
  });
});

describe("resolveBuildCommit", () => {
  it("prefers an env or build-arg commit and does not need git", () => {
    expect(resolveBuildCommit({ GIT_COMMIT: "abc123" })).toBe("abc123");
    expect(resolveBuildCommit({ SOURCE_COMMIT: "def456" })).toBe("def456");
  });

  it("returns unknown when the context has no commit and no git metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "injara-build-info-"));
    const previous = process.cwd();
    process.chdir(dir);
    try {
      expect(resolveBuildCommit({})).toBe("unknown");
    } finally {
      process.chdir(previous);
    }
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
    expect(typeof lines[0]?.heapTotal).toBe("number");
    expect(typeof lines[0]?.external).toBe("number");
    expect(typeof lines[0]?.arrayBuffers).toBe("number");
    expect(typeof lines[0]?.threads).toBe("number");
    expect(typeof lines[0]?.jemalloc).toBe("boolean");
    expect(lines[0]?.rss).toBeGreaterThan(0);
    expect(lines[0]?.heapUsed).toBeGreaterThan(0);
    expect(lines[0]?.threads).toBeGreaterThan(0);
    const sample = memorySample();
    expect(sample.rss).toBeGreaterThan(0);
    expect(sample.heapUsed).toBeGreaterThan(0);
    expect(sample.threads).toBeGreaterThan(0);
    expect(typeof sample.jemalloc).toBe("boolean");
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