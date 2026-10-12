import { PrismaClient } from "@prisma/client";
import { withPrismaConnectionLimit } from "./pool.js";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

function createPrismaClient(): PrismaClient {
  const log =
    process.env.NODE_ENV === "production"
      ? (["error", "warn"] as const)
      : (["query", "error", "warn"] as const);
  const url = process.env.DATABASE_URL;
  if (!url) return new PrismaClient({ log: [...log] });
  return new PrismaClient({
    log: [...log],
    datasourceUrl: withPrismaConnectionLimit(url),
  });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
