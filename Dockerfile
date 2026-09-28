FROM node:22-slim
WORKDIR /app

# Deps first for layer caching. prisma/ is needed because postinstall
# runs `prisma generate`. --include=dev guarantees tsc is installed even
# if the builder injects NODE_ENV=production.
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --include=dev --no-audit --no-fund

# Source + compile
COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 3000
# Role (app or worker) is selected by PROCESS_ROLE env var at runtime,
# so the same image serves both services on Pxxl.
CMD ["node", "dist/index.js"]
