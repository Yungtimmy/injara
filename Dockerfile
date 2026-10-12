# Build tools (TypeScript, Prisma CLI) stay in this stage. The runtime
# stage copies the compiled app and a pruned node_modules.
FROM node:22-slim AS build
WORKDIR /app

# Prisma needs a detectable OpenSSL (bookworm ships libssl3 but detection
# can fail, defaulting to a 1.1.x engine that fails at runtime).
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

# --include=dev guarantees tsc is installed even if the builder injects
# NODE_ENV=production. prisma/ is needed because postinstall runs
# `prisma generate`.
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --include=dev --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
# PXXL's build context has no .git directory (the default ignore drops it).
# Do not COPY .git. A commit build-arg or env var is recorded when one is
# set; otherwise the build writes "unknown" and still succeeds.
ARG GIT_COMMIT
ARG SOURCE_COMMIT
ARG SOURCE_VERSION
ARG COMMIT_SHA
ARG PXXL_COMMIT
ARG PXXL_GIT_COMMIT
ARG PXXL_COMMIT_SHA
ARG PXXL_GIT_COMMIT_SHA
ARG PXXL_GIT_SHA
RUN npm run build && node scripts/prune-runtime.mjs

FROM node:22-slim AS runtime
WORKDIR /app
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates libjemalloc2 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
# PXXL kills the container at about 250 MB RSS. The live heap is ~65 MB;
# a 160 MB cap still lets V8 commit enough that RSS crosses that line.
# glibc keeps freed 8 KB slabs, so a payout's buffers never leave RSS.
# jemalloc returns them. The CLI flag wins over an older NODE_OPTIONS.
ENV NODE_OPTIONS=--max-old-space-size=96
ENV LD_PRELOAD=libjemalloc.so.2
ENV MALLOC_CONF=narenas:2,dirty_decay_ms:0,muzzy_decay_ms:0

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma

EXPOSE 3000
# Role (app or worker) is selected by PROCESS_ROLE at runtime, so the same
# image serves both services on PXXL.
CMD ["node", "--max-old-space-size=96", "dist/index.js"]
