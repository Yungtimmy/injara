/**
 * Cap the Postgres pool. The Rust query engine used `connection_limit`
 * (default `num_cpus * 2 + 1`). The pg driver does not understand that
 * parameter, so it is read here and applied as `Pool.max`. A URL that
 * already sets connection_limit is left at that size.
 */
export const PRISMA_CONNECTION_LIMIT = 5;

const PRISMA_ONLY_PARAMS = [
  "connection_limit",
  "pool_timeout",
  "socket_timeout",
  "pgbouncer",
  "statement_cache_size",
  "schema",
] as const;

export type PgPoolConfig = {
  connectionString: string;
  max: number;
  schema: string | undefined;
};

export function pgPoolConfig(
  databaseUrl: string,
  defaultLimit: number = PRISMA_CONNECTION_LIMIT,
): PgPoolConfig {
  if (!databaseUrl) return { connectionString: databaseUrl, max: defaultLimit, schema: undefined };
  const hash = databaseUrl.indexOf("#");
  const fragment = hash === -1 ? "" : databaseUrl.slice(hash);
  const withoutHash = hash === -1 ? databaseUrl : databaseUrl.slice(0, hash);
  const url = new URL(withoutHash);
  const explicit = url.searchParams.get("connection_limit");
  const schema = url.searchParams.get("schema") ?? undefined;
  let max = defaultLimit;
  if (explicit && /^\d+$/.test(explicit) && Number(explicit) > 0) max = Number(explicit);
  for (const key of PRISMA_ONLY_PARAMS) url.searchParams.delete(key);
  return { connectionString: `${url.toString()}${fragment}`, max, schema };
}
