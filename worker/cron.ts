import { loadConfig, type Env } from './env';
import { progressAttempt, type AttemptRow, type SaleCtx, type SaleRow } from './sales/service';
import type { Deps } from './types';

/**
 * Runs every minute. Keeps within the free plan's 50 subrequests per invocation by checking at most 25 open payment
 * requests and 10 recently timed-out ones (a late success can still arrive at the gateway), then prunes old data.
 */
export async function runCron(env: Env, deps: Deps): Promise<{ checked: number }> {
  const cfg = loadConfig(env);
  if (cfg.problems.length > 0) return { checked: 0 };
  const db = env.DB;
  const now = deps.now();
  const ctx: SaleCtx = {
    db,
    cfg,
    gateway: deps.gateway(cfg),
    now: deps.now,
    ipHash: 'cron',
  };
  const open = await db
    .prepare(
      `SELECT * FROM payment_attempts WHERE status IN ('requesting', 'pending') AND last_checked_at < ?
       ORDER BY last_checked_at LIMIT 25`,
    )
    .bind(now - 20_000)
    .all<AttemptRow>();
  const late = await db
    .prepare(
      `SELECT * FROM payment_attempts WHERE status = 'timed_out' AND updated_at > ? AND last_checked_at < ?
       ORDER BY last_checked_at LIMIT 10`,
    )
    .bind(now - 30 * 60_000, now - 60_000)
    .all<AttemptRow>();
  let checked = 0;
  for (const a of [...open.results, ...late.results]) {
    const sale = await db.prepare('SELECT * FROM sales WHERE id = ?').bind(a.sale_id).first<SaleRow>();
    if (!sale) continue;
    await progressAttempt(ctx, sale, a, 20_000);
    checked++;
  }
  await db.batch([
    db.prepare('DELETE FROM rate_events WHERE at < ?').bind(now - 24 * 60 * 60_000),
    db
      .prepare('DELETE FROM sessions WHERE expires_at < ? OR revoked_at < ?')
      .bind(now - 24 * 60 * 60_000, now - 24 * 60 * 60_000),
    // The encrypted number on a sale is only kept for retries: two hours at most.
    db
      .prepare(
        "UPDATE sales SET phone_enc = NULL WHERE phone_enc IS NOT NULL AND status NOT IN ('requesting', 'pending') AND updated_at < ?",
      )
      .bind(now - 2 * 60 * 60_000),
  ]);
  return { checked };
}
