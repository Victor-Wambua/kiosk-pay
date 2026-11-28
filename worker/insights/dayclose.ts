import { nairobiDate } from '../../shared/time';
import { auditStmt } from '../lib/audit';
import { ApiError } from '../lib/http';
import type { Auth } from '../types';
import { dayInsights } from './insights';

export interface CloseRow {
  id: number;
  shop_id: string;
  day: string;
  closed_by: string;
  closed_at: number;
  summary: string;
  reopened_by: string | null;
  reopened_at: number | null;
}

export async function activeClose(db: D1Database, shopId: string, day: string): Promise<CloseRow | null> {
  return db
    .prepare('SELECT * FROM day_closes WHERE shop_id = ? AND day = ? AND reopened_at IS NULL ORDER BY id DESC LIMIT 1')
    .bind(shopId, day)
    .first<CloseRow>();
}

export interface FrozenSummary {
  day: string;
  verified: {
    collected_kes: number;
    paid_count: number;
    requested_count: number;
    success_percent: number | null;
  };
  manual: { count: number; amount_kes: number };
  outcomes: Record<string, number>;
  attention_count: number;
  per_attendant: {
    id: string;
    name: string;
    collected_kes: number;
    paid_count: number;
    manual_kes: number;
  }[];
}

async function summarise(db: D1Database, shopId: string, day: string, now: number): Promise<FrozenSummary> {
  const ins = await dayInsights(db, shopId, day, now, { perAttendant: true });
  return {
    day,
    verified: {
      collected_kes: ins.verified.collected_kes,
      paid_count: ins.verified.paid_count,
      requested_count: ins.verified.requested_count,
      success_percent: ins.verified.success_rate.percent,
    },
    manual: ins.manual,
    outcomes: ins.outcomes,
    attention_count: ins.attention.length,
    per_attendant: (ins.per_attendant ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      collected_kes: a.collected_kes,
      paid_count: a.paid_count,
      manual_kes: a.manual_kes,
    })),
  };
}

/** Closes a day: freezes its summary. Refused while any sale of that day is still waiting for the customer. */
export async function closeDay(
  db: D1Database,
  auth: Auth,
  day: string,
  now: number,
  ipHash: string,
): Promise<CloseRow> {
  if (day > nairobiDate(now))
    throw new ApiError(422, 'validation_error', 'You cannot close a day that has not started.', 'day');
  if (await activeClose(db, auth.shop.id, day))
    throw new ApiError(409, 'already_closed', 'This day is already closed.');
  const waiting = await db
    .prepare("SELECT COUNT(*) AS n FROM sales WHERE shop_id = ? AND day = ? AND status IN ('requesting', 'pending')")
    .bind(auth.shop.id, day)
    .first<{ n: number }>();
  if ((waiting?.n ?? 0) > 0) {
    throw new ApiError(
      409,
      'sales_waiting',
      `${waiting!.n} ${waiting!.n === 1 ? 'sale is' : 'sales are'} still waiting for the customer. Close the day when they finish.`,
    );
  }
  const summary = await summarise(db, auth.shop.id, day, now);
  const res = await db.batch([
    db
      .prepare(
        `INSERT INTO day_closes (shop_id, day, closed_by, closed_at, summary)
         SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM day_closes WHERE shop_id = ? AND day = ? AND reopened_at IS NULL)`,
      )
      .bind(auth.shop.id, day, auth.user.id, now, JSON.stringify(summary), auth.shop.id, day),
    auditStmt(db, now, {
      shopId: auth.shop.id,
      actorId: auth.user.id,
      action: 'day_closed',
      subject: day,
      detail: {
        collected_kes: summary.verified.collected_kes,
        manual_kes: summary.manual.amount_kes,
      },
      ipHash,
    }),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) throw new ApiError(409, 'already_closed', 'This day is already closed.');
  return (await activeClose(db, auth.shop.id, day))!;
}

/** Owner only (checked by the route). The frozen summary stays as it was; the row is marked reopened. */
export async function reopenDay(
  db: D1Database,
  auth: Auth,
  day: string,
  reason: string,
  now: number,
  ipHash: string,
): Promise<void> {
  const close = await activeClose(db, auth.shop.id, day);
  if (!close) throw new ApiError(409, 'not_closed', 'This day is not closed.');
  const res = await db.batch([
    db
      .prepare('UPDATE day_closes SET reopened_by = ?, reopened_at = ? WHERE id = ? AND reopened_at IS NULL')
      .bind(auth.user.id, now, close.id),
    auditStmt(db, now, {
      shopId: auth.shop.id,
      actorId: auth.user.id,
      action: 'day_reopened',
      subject: day,
      detail: { close_id: close.id, reason },
      ipHash,
    }),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) throw new ApiError(409, 'not_closed', 'This day is not closed.');
}

export async function closeView(db: D1Database, shopId: string, day: string, now: number) {
  const close = await activeClose(db, shopId, day);
  const history = await db
    .prepare(
      `SELECT c.id, c.closed_at, c.reopened_at, u1.name AS closed_by_name, u2.name AS reopened_by_name
       FROM day_closes c JOIN users u1 ON u1.id = c.closed_by LEFT JOIN users u2 ON u2.id = c.reopened_by
       WHERE c.shop_id = ? AND c.day = ? ORDER BY c.id`,
    )
    .bind(shopId, day)
    .all<{
      id: number;
      closed_at: number;
      reopened_at: number | null;
      closed_by_name: string;
      reopened_by_name: string | null;
    }>();
  if (!close) return { day, closed: false as const, history: history.results };
  const summary = JSON.parse(close.summary) as FrozenSummary;
  // Late gateway answers can still change a closed day's sales. Say so instead of hiding it.
  const live = await summarise(db, shopId, day, now);
  const changed =
    live.verified.collected_kes !== summary.verified.collected_kes ||
    live.verified.paid_count !== summary.verified.paid_count ||
    live.manual.amount_kes !== summary.manual.amount_kes;
  const closedBy = history.results.find((h) => h.id === close.id)?.closed_by_name ?? '';
  return {
    day,
    closed: true as const,
    closed_at: new Date(close.closed_at).toISOString(),
    closed_by_name: closedBy,
    summary,
    changed_since_close: changed
      ? {
          collected_kes: live.verified.collected_kes,
          paid_count: live.verified.paid_count,
          manual_kes: live.manual.amount_kes,
        }
      : null,
    history: history.results,
  };
}
