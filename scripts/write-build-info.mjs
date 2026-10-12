import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

function commitFromGitDir(gitPath) {
  let gitDir = gitPath;
  if (!existsSync(gitDir)) return undefined;
  if (!existsSync(join(gitDir, "HEAD"))) {
    const pointer = readFileSync(gitDir, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(pointer);
    if (!match) return undefined;
    gitDir = match[1];
  }
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (/^[0-9a-f]{40}$/i.test(head)) return head;
  if (!head.startsWith("ref: ")) return undefined;
  const ref = head.slice("ref: ".length);
  const refFile = join(gitDir, ref);
  if (existsSync(refFile)) {
    const sha = readFileSync(refFile, "utf8").trim();
    return sha || undefined;
  }
  const packed = join(gitDir, "packed-refs");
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

const commit =
  process.env.GIT_COMMIT?.trim() ||
  commitFromGitCommand() ||
  commitFromGitDir(".git") ||
  "unknown";

const payload = `${JSON.stringify({ commit })}\n`;
// Next to the compiled commit module (cwd-independent) and at dist/ for anything else.
mkdirSync("dist/runtime", { recursive: true });
writeFileSync("dist/runtime/build-info.json", payload);
writeFileSync("dist/build-info.json", payload);
console.log(`build-info commit ${commit}`);
