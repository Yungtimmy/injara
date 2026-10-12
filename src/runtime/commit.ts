import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

/** Commit baked at build time, else GIT_COMMIT / SOURCE_COMMIT, else git. */
export function readGitCommit(): string {
  return resolveGitCommit({
    bakedCommit: readBakedCommit(),
    envCommit: process.env.GIT_COMMIT || process.env.SOURCE_COMMIT,
    gitCommit: readGitHead(),
  });
}
