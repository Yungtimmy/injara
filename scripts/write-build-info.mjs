import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Keep this list aligned with COMMIT_ENV_KEYS in src/runtime/commit.ts.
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
];

function usable(value) {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "unknown") return undefined;
  return trimmed;
}

export function commitFromEnv(env = process.env) {
  for (const key of COMMIT_ENV_KEYS) {
    const value = usable(env[key]);
    if (value) return value;
  }
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith("PXXL_") || !key.includes("COMMIT") || key.includes("MESSAGE")) continue;
    const value = usable(raw);
    if (value) return value;
  }
  return undefined;
}

function commitFromGitDir(gitPath) {
  let gitDir = gitPath;
  if (!existsSync(gitDir)) return undefined;
  if (!existsSync(`${gitDir}/HEAD`)) {
    const pointer = readFileSync(gitDir, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(pointer);
    if (!match) return undefined;
    gitDir = match[1];
  }
  const head = readFileSync(`${gitDir}/HEAD`, "utf8").trim();
  if (/^[0-9a-f]{7,64}$/i.test(head)) return head;
  if (!head.startsWith("ref: ")) return undefined;
  const ref = head.slice("ref: ".length);
  const refFile = `${gitDir}/${ref}`;
  if (existsSync(refFile)) {
    return usable(readFileSync(refFile, "utf8"));
  }
  const packed = `${gitDir}/packed-refs`;
  if (!existsSync(packed)) return undefined;
  for (const line of readFileSync(packed, "utf8").split("\n")) {
    if (line.startsWith("#") || line.startsWith("^") || !line.trim()) continue;
    const [sha, name] = line.split(" ");
    if (name === ref && sha) return sha;
  }
  return undefined;
}

function commitFromGitCommand() {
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

/** Env or build-arg, then git when a checkout is present, else "unknown". Never throws. */
export function resolveBuildCommit(env = process.env) {
  try {
    return commitFromEnv(env) || commitFromGitCommand() || commitFromGitDir(".git") || "unknown";
  } catch {
    return "unknown";
  }
}

function writeBuildInfo() {
  const commit = resolveBuildCommit();
  const payload = `${JSON.stringify({ commit })}\n`;
  const roots = [resolve("dist/runtime"), resolve("dist")];
  mkdirSync(roots[0], { recursive: true });
  writeFileSync(`${roots[0]}/build-info.json`, payload);
  writeFileSync(`${roots[1]}/build-info.json`, payload);
  console.log(`build-info commit ${commit}`);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  writeBuildInfo();
}
