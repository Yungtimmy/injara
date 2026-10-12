import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Keep this list aligned with COMMIT_ENV_KEYS in scripts/write-build-info.mjs. */
export const COMMIT_ENV_KEYS = [
  "GIT_COMMIT",
  "SOURCE_COMMIT",
  "SOURCE_VERSION",
  "COMMIT_SHA",
  "PXXL_COMMIT",
  "PXXL_GIT_COMMIT",
  "PXXL_COMMIT_SHA",
  "PXXL_GIT_COMMIT_SHA",
  "PXXL_GIT_SHA",
] as const;

export function commitFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const key of COMMIT_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value && value !== "unknown") return value;
  }
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith("PXXL_") || !key.includes("COMMIT") || key.includes("MESSAGE")) continue;
    const value = raw?.trim();
    if (value && value !== "unknown") return value;
  }
  return undefined;
}

export function resolveGitCommit(sources: {
  bakedCommit?: string | undefined;
  envCommit?: string | undefined;
  gitCommit?: string | undefined;
}): string {
  for (const value of [sources.bakedCommit, sources.envCommit, sources.gitCommit]) {
    const trimmed = value?.trim();
    if (trimmed && trimmed !== "unknown") return trimmed;
  }
  return "unknown";
}

function readBakedCommit(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "build-info.json"),
    join(process.cwd(), "dist", "build-info.json"),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { commit?: unknown };
      if (typeof parsed.commit === "string") return parsed.commit;
    } catch {
      // The next candidate, then git, then "unknown".
    }
  }
  return undefined;
}

function readGitHead(): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

/** Commit baked at build time, else a commit env var, else git, else "unknown". */
export function readGitCommit(): string {
  return resolveGitCommit({
    bakedCommit: readBakedCommit(),
    envCommit: commitFromEnvironment(),
    gitCommit: readGitHead(),
  });
}
