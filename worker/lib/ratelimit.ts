/** Sliding-window counters in D1. Small numbers per bucket; old rows are pruned by the cron job. */
export function hitStmt(db: D1Database, bucket: string, at: number): D1PreparedStatement {
  return db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').bind(bucket, at);
}

export async function countSince(
  db: D1Database,
  bucket: string,
  since: number,
): Promise<{ count: number; oldest: number | null }> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n, MIN(at) AS oldest FROM rate_events WHERE bucket = ? AND at >= ?')
    .bind(bucket, since)
    .first<{ n: number; oldest: number | null }>();
  return { count: row?.n ?? 0, oldest: row?.oldest ?? null };
}

export const LIMITS = {
  /** Failed logins per address before refusing further tries for the window. */
  loginFailuresPerAddress: { max: 20, windowMs: 15 * 60_000 },
  /** Sale creations per attendant. */
  salesPerUser: { max: 30, windowMs: 10 * 60_000 },
  /** Payment requests per customer number (the gateway's default is 5 per 10 minutes). */
  salesPerPhone: { max: 5, windowMs: 10 * 60_000 },
  /** Consecutive wrong PINs before a user is locked out. */
  userFailuresBeforeLock: 5,
};

/** Back-off after a lockout: 30 s, then doubling with each further failure, capped at one hour. */
export function lockoutMs(failedCount: number): number {
  if (failedCount < LIMITS.userFailuresBeforeLock) return 0;
  const steps = failedCount - LIMITS.userFailuresBeforeLock;
  return Math.min(30_000 * 2 ** steps, 60 * 60_000);
}
