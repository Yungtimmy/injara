import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import pg from "pg";
import { pgPoolConfig } from "./pool.js";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

function createPrismaClient(): PrismaClient {
  const log =
    process.env.NODE_ENV === "production"
      ? (["error", "warn"] as const)
      : (["query", "error", "warn"] as const);
  const { connectionString, max, schema } = pgPoolConfig(process.env.DATABASE_URL ?? "");
  const pool = new pg.Pool({ connectionString, max });
  const adapter = new PrismaPg(pool, {
    ...(schema ? { schema } : {}),
    disposeExternalPool: true,
  });
  return new PrismaClient({ adapter, log: [...log] });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
