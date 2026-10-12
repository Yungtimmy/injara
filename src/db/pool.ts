/**
 * Cap Prisma's pool. The default is `num_cpus * 2 + 1`, and a container
 * often sees the host's CPU count, so a 512 MB service can open dozens of
 * connections inside the native query engine (outside the V8 heap).
 * Eight worker loops share this pool; extra queries wait instead of
 * opening another connection. A URL that already sets connection_limit
 * (Supabase pooler, for example) is left alone.
 */
export const PRISMA_CONNECTION_LIMIT = 5;

export function withPrismaConnectionLimit(
  databaseUrl: string,
  limit: number = PRISMA_CONNECTION_LIMIT,
): string {
  if (!databaseUrl) return databaseUrl;
  if (/(?:^|[?&])connection_limit=/.test(databaseUrl)) return databaseUrl;
  const hash = databaseUrl.indexOf("#");
  const withoutHash = hash === -1 ? databaseUrl : databaseUrl.slice(0, hash);
  const fragment = hash === -1 ? "" : databaseUrl.slice(hash);
  const join = withoutHash.includes("?") ? "&" : "?";
  return `${withoutHash}${join}connection_limit=${limit}${fragment}`;
}
