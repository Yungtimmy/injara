/**
 * Drop build tooling from node_modules after `tsc` and `prisma generate`.
 *
 * `npm prune --omit=dev` keeps TypeScript and the Prisma CLI because they are
 * optional peer dependencies of production packages (viem, @prisma/client).
 * Those trees are what made the PXXL artifact ~800 MB. The query engine the
 * app actually loads lives in node_modules/.prisma and is kept.
 *
 * Do not run this in a checkout you still want to typecheck or test.
 */
import { rmSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));
const lock = require("./package-lock.json");

let removed = 0;
const paths = Object.entries(lock.packages)
  .filter(([name, meta]) => name.startsWith("node_modules/") && (meta.dev || meta.devOptional))
  .map(([name]) => name)
  .sort((a, b) => b.length - a.length);

for (const rel of paths) {
  const abs = join(root, rel);
  if (!abs.startsWith(join(root, "node_modules"))) continue;
  if (!existsSync(abs)) continue;
  rmSync(abs, { recursive: true, force: true });
  removed += 1;
}

// The client engine loads query_compiler_bg.wasm from the generated client.
// The copies under @prisma/client/runtime are every other database, plus the
// old native library engine. None of those are mapped at runtime.
const runtimeDir = join(root, "node_modules/@prisma/client/runtime");
if (existsSync(runtimeDir)) {
  for (const name of readdirSync(runtimeDir)) {
    const drop =
      name.endsWith(".map") ||
      name.startsWith("query_engine_bg.") ||
      name.startsWith("query_compiler_bg.");
    if (!drop) continue;
    rmSync(join(runtimeDir, name), { recursive: true, force: true });
    removed += 1;
  }
}

const engine = join(root, "node_modules/.prisma/client");
if (existsSync(engine)) {
  for (const name of readdirSync(engine)) {
    if (!name.startsWith("libquery_engine")) continue;
    rmSync(join(engine, name), { force: true });
    removed += 1;
  }
}
const compiler = join(engine, "query_compiler_bg.wasm");
if (!existsSync(compiler)) {
  console.error("prune-runtime: query_compiler_bg.wasm is missing from node_modules/.prisma/client");
  process.exit(1);
}

function dirSize(path) {
  if (!existsSync(path)) return 0;
  const info = statSync(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of readdirSync(path)) {
    total += dirSize(join(path, name));
  }
  return total;
}

const mb = (dirSize(join(root, "node_modules")) / (1024 * 1024)).toFixed(0);
console.log(`prune-runtime: removed ${removed} paths; node_modules is ${mb} MB; query compiler wasm kept`);
