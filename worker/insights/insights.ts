import { addDays, nairobiDate, nairobiDayBounds, nairobiHour } from '../../shared/time';
import { needsAttention, type SaleStatus } from '../sales/state';

/**
 * Dashboard figures. Definitions (also in the README):
 * - collected / paid: sales whose status is `succeeded` at the gateway ("verified"). Nothing else counts as money.
 * - recorded by hand: sales marked as paid another way. Shown separately, never added to verified totals.
 * - requested: sales that asked for a payment and have an outcome (everything except sales still waiting).
 * - success rate: paid / requested. A sale retried three times is still one sale.
 * - a sale belongs to the Nairobi day (and hour) it was created in, even if it is paid after midnight.
 * - comparisons for today use the earlier day up to the same time of day; for a past day, the whole day.
 */

export interface SaleLite {
  id: string;
  ref: string;
  amount: number;
  status: SaleStatus;
  flags: string;
  created_at: number;
  attendant_id: string;
  attendant_name: string;
  expires_at: number | null;
}

export interface Totals {
  collected_kes: number;
  paid_count: number;
  average_kes: number | null;
  requested_count: number;
  success_rate: { paid: number; requested: number; percent: number | null };
}

export interface DayInsights {
  day: string;
  timezone: 'Africa/Nairobi';
  generated_at: string;
  is_today: boolean;
  scope: 'shop' | 'attendant';
  verified: Totals;
  manual: { count: number; amount_kes: number };
  outcomes: Record<'cancelled' | 'timed_out' | 'failed' | 'needs_review' | 'voided' | 'waiting', number>;
  by_hour: { hour: number; paid_count: number; collected_kes: number }[];
  busiest_hour: number | null;
  slowest_hour: number | null;
  compare: {
    yesterday: CompareBlock;
    last_week: CompareBlock;
  };
  attention: {
    id: string;
    ref: string;
    amount: number;
    status: SaleStatus;
    reasons: string[];
    created_at: string;
    attendant_name: string;
  }[];
  per_attendant?: {
    id: string;
    name: string;
    collected_kes: number;
    paid_count: number;
    requested_count: number;
    manual_count: number;
    manual_kes: number;
    success_percent: number | null;
  }[];
}

export interface CompareBlock {
  day: string;
  until: string | null; // HH:MM for a same-time comparison, null for whole day
  collected_kes: number;
  paid_count: number;
}

const parse = (s: string): string[] => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

export function totals(sales: { amount: number; status: SaleStatus }[]): Totals {
  let collected = 0;
  let paid = 0;
  let requested = 0;
  for (const s of sales) {
    if (s.status === 'requesting' || s.status === 'pending') continue;
    requested++;
    if (s.status === 'succeeded') {
      paid++;
      collected += s.amount;
    }
  }
  return {
    collected_kes: collected,
    paid_count: paid,
    average_kes: paid ? Math.round(collected / paid) : null,
    requested_count: requested,
    success_rate: {
      paid,
      requested,
      percent: requested ? Math.round((paid / requested) * 100) : null,
    },
  };
}

export function byHour(sales: SaleLite[]) {
  const hours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    paid_count: 0,
    collected_kes: 0,
  }));
  for (const s of sales) {
    if (s.status !== 'succeeded') continue;
    const h = hours[nairobiHour(s.created_at)]!;
    h.paid_count++;
    h.collected_kes += s.amount;
  }
  return hours;
}

/**
 * Busiest: the hour with the most paid sales (ties: more money, then earlier).
 * Slowest: among the hours from the first to the last sale of the day, the one with the fewest paid sales (ties:
 * earlier). Hours outside trading are not "slow", so they are not counted. Null when there were no paid sales.
 */
export function busiestAndSlowest(
  sales: SaleLite[],
  hours: ReturnType<typeof byHour>,
): { busiest: number | null; slowest: number | null } {
  const paid = hours.filter((h) => h.paid_count > 0);
  if (paid.length === 0) return { busiest: null, slowest: null };
  const busiest = [...paid].sort(
    (a, b) => b.paid_count - a.paid_count || b.collected_kes - a.collected_kes || a.hour - b.hour,
  )[0]!.hour;
  const allHours = sales.map((s) => nairobiHour(s.created_at));
  const first = Math.min(...allHours);
  const last = Math.max(...allHours);
  let slowest = first;
  for (let h = first; h <= last; h++) if (hours[h]!.paid_count < hours[slowest]!.paid_count) slowest = h;
  return { busiest, slowest: last > first ? slowest : null };
}

async function salesFor(db: D1Database, shopId: string, day: string, attendantId?: string): Promise<SaleLite[]> {
  const rows = await db
    .prepare(
      `SELECT s.id, s.ref, s.amount, s.status, s.flags, s.created_at, s.attendant_id, u.name AS attendant_name, a.expires_at
       FROM sales s JOIN users u ON u.id = s.attendant_id
       LEFT JOIN payment_attempts a ON a.sale_id = s.id AND a.n = s.current_attempt
       WHERE s.shop_id = ? AND s.day = ? ${attendantId ? 'AND s.attendant_id = ?' : ''}
       ORDER BY s.created_at`,
    )
    .bind(...(attendantId ? [shopId, day, attendantId] : [shopId, day]))
    .all<SaleLite>();
  return rows.results;
}

async function compareBlock(
  db: D1Database,
  shopId: string,
  day: string,
  until: number | null,
  attendantId?: string,
): Promise<CompareBlock> {
  const { start, end } = nairobiDayBounds(day);
  const cutoff = until === null ? end : start + until;
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS collected, COUNT(*) AS paid FROM sales
       WHERE shop_id = ? AND day = ? AND status = 'succeeded' AND created_at < ? ${attendantId ? 'AND attendant_id = ?' : ''}`,
    )
    .bind(...(attendantId ? [shopId, day, cutoff, attendantId] : [shopId, day, cutoff]))
    .first<{ collected: number; paid: number }>();
  const hhmm =
    until === null
      ? null
      : `${String(Math.floor(until / 3_600_000)).padStart(2, '0')}:${String(Math.floor((until % 3_600_000) / 60_000)).padStart(2, '0')}`;
  return {
    day,
    until: hhmm,
    collected_kes: row?.collected ?? 0,
    paid_count: row?.paid ?? 0,
  };
}

export async function dayInsights(
  db: D1Database,
  shopId: string,
  day: string,
  now: number,
  opts: {
    attendantId?: string;
    perAttendant?: boolean;
    attentionFor?: string;
  } = {},
): Promise<DayInsights> {
  const sales = await salesFor(db, shopId, day, opts.attendantId);
  const isToday = day === nairobiDate(now);
  const sinceMidnight = isToday ? now - nairobiDayBounds(day).start : null;
  const hours = byHour(sales);
  const { busiest, slowest } = busiestAndSlowest(sales, hours);
  const outcomes = {
    cancelled: 0,
    timed_out: 0,
    failed: 0,
    needs_review: 0,
    voided: 0,
    waiting: 0,
  };
  let manualCount = 0;
  let manualKes = 0;
  for (const s of sales) {
    if (s.status === 'manual') {
      manualCount++;
      manualKes += s.amount;
    } else if (s.status === 'requesting' || s.status === 'pending') outcomes.waiting++;
    else if (s.status in outcomes) outcomes[s.status as keyof typeof outcomes]++;
  }
  const attention = sales
    .filter((s) => !opts.attentionFor || s.attendant_id === opts.attentionFor)
    .map((s) => ({
      s,
      reasons: needsAttention({ status: s.status, flags: parse(s.flags), created_at: s.created_at }, s.expires_at, now),
    }))
    .filter((x) => x.reasons.length > 0)
    .map(({ s, reasons }) => ({
      id: s.id,
      ref: s.ref,
      amount: s.amount,
      status: s.status,
      reasons,
      created_at: new Date(s.created_at).toISOString(),
      attendant_name: s.attendant_name,
    }));
  const result: DayInsights = {
    day,
    timezone: 'Africa/Nairobi',
    generated_at: new Date(now).toISOString(),
    is_today: isToday,
    scope: opts.attendantId ? 'attendant' : 'shop',
    verified: totals(sales),
    manual: { count: manualCount, amount_kes: manualKes },
    outcomes,
    by_hour: hours,
    busiest_hour: busiest,
    slowest_hour: slowest,
    compare: {
      yesterday: await compareBlock(db, shopId, addDays(day, -1), sinceMidnight, opts.attendantId),
      last_week: await compareBlock(db, shopId, addDays(day, -7), sinceMidnight, opts.attendantId),
    },
    attention,
  };
  if (opts.perAttendant) {
    const users = await db
      .prepare('SELECT id, name FROM users WHERE shop_id = ? ORDER BY role DESC, name')
      .bind(shopId)
      .all<{ id: string; name: string }>();
    result.per_attendant = users.results
      .map((u) => {
        const mine = sales.filter((s) => s.attendant_id === u.id);
        const t = totals(mine);
        const manual = mine.filter((s) => s.status === 'manual');
        return {
          id: u.id,
          name: u.name,
          collected_kes: t.collected_kes,
          paid_count: t.paid_count,
          requested_count: t.requested_count,
          manual_count: manual.length,
          manual_kes: manual.reduce((a, s) => a + s.amount, 0),
          success_percent: t.success_rate.percent,
        };
      })
      .filter((u) => u.requested_count > 0 || u.manual_count > 0 || sales.some((s) => s.attendant_id === u.id));
  }
  return result;
}

export async function weekInsights(db: D1Database, shopId: string, endDay: string, attendantId?: string) {
  const startDay = addDays(endDay, -6);
  const rows = await db
    .prepare(
      `SELECT day,
         SUM(CASE WHEN status = 'succeeded' THEN amount ELSE 0 END) AS collected,
         SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS paid,
         SUM(CASE WHEN status NOT IN ('requesting', 'pending') THEN 1 ELSE 0 END) AS requested,
         SUM(CASE WHEN status = 'manual' THEN amount ELSE 0 END) AS manual_kes
       FROM sales WHERE shop_id = ? AND day BETWEEN ? AND ? ${attendantId ? 'AND attendant_id = ?' : ''}
       GROUP BY day`,
    )
    .bind(...(attendantId ? [shopId, startDay, endDay, attendantId] : [shopId, startDay, endDay]))
    .all<{
      day: string;
      collected: number;
      paid: number;
      requested: number;
      manual_kes: number;
    }>();
  const byDay = new Map(rows.results.map((r) => [r.day, r]));
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = addDays(startDay, i);
    const r = byDay.get(day);
    return {
      day,
      collected_kes: r?.collected ?? 0,
      paid_count: r?.paid ?? 0,
      requested_count: r?.requested ?? 0,
      manual_kes: r?.manual_kes ?? 0,
    };
  });
  return {
    from: startDay,
    to: endDay,
    timezone: 'Africa/Nairobi' as const,
    days,
    collected_kes: days.reduce((a, d) => a + d.collected_kes, 0),
    paid_count: days.reduce((a, d) => a + d.paid_count, 0),
  };
}
