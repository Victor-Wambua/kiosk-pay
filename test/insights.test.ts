import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../worker/insights/csv';
import { createShop, harness, insertSale, NOON, TODAY } from './helpers';

const at = (iso: string) => Date.parse(iso);

async function ownerAndAttendant() {
  const shop = await createShop();
  const h = harness();
  const owner = h.client('198.51.100.10');
  await owner.login(shop.owner.id, shop.owner.pin);
  const att = h.client('198.51.100.11');
  await att.login(shop.a1.id, shop.a1.pin);
  return { shop, h, owner, att };
}

describe('daily figures', () => {
  it('counts only gateway-verified money, keeps manual entries apart, and explains success rate', async () => {
    const { shop, owner } = await ownerAndAttendant();
    const s = shop.shopId;
    // Today (Nairobi): 08:10, 08:40, 09:15, 11:05, 11:30 ...
    await insertSale(s, shop.a1.id, { amount: 100, status: 'succeeded', at: at('2026-11-28T05:10:00Z'), day: TODAY });
    await insertSale(s, shop.a1.id, { amount: 250, status: 'succeeded', at: at('2026-11-28T05:40:00Z'), day: TODAY });
    await insertSale(s, shop.a2.id, { amount: 75, status: 'succeeded', at: at('2026-11-28T06:15:00Z'), day: TODAY });
    await insertSale(s, shop.a2.id, { amount: 500, status: 'cancelled', at: at('2026-11-28T08:05:00Z'), day: TODAY });
    await insertSale(s, shop.a1.id, {
      amount: 900,
      status: 'needs_review',
      at: at('2026-11-28T08:30:00Z'),
      day: TODAY,
      flags: ['late_success'],
    });
    await insertSale(s, shop.a1.id, {
      amount: 300,
      status: 'manual',
      at: at('2026-11-28T08:40:00Z'),
      day: TODAY,
      manualReason: 'Paid at till',
    });
    await insertSale(s, shop.a2.id, { amount: 60, status: 'timed_out', at: at('2026-11-28T08:45:00Z'), day: TODAY });
    await insertSale(s, shop.a2.id, { amount: 40, status: 'failed', at: at('2026-11-28T08:50:00Z'), day: TODAY });
    await insertSale(s, shop.a1.id, { amount: 999, status: 'pending', at: NOON - 10_000, day: TODAY });

    const r = await owner.get('/api/insights');
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.timezone).toBe('Africa/Nairobi');
    expect(d.is_today).toBe(true);
    expect(d.verified.collected_kes).toBe(425);
    expect(d.verified.paid_count).toBe(3);
    expect(d.verified.average_kes).toBe(142); // 425 / 3 rounded
    expect(d.verified.requested_count).toBe(8); // the waiting sale is not counted yet
    expect(d.verified.success_rate).toEqual({ paid: 3, requested: 8, percent: 38 });
    expect(d.manual).toEqual({ count: 1, amount_kes: 300 });
    expect(d.outcomes).toEqual({ cancelled: 1, timed_out: 1, failed: 1, needs_review: 1, voided: 0, waiting: 1 });
    expect(d.attention.map((a: any) => a.amount)).toEqual([900]);
    expect(d.attention[0].reasons).toEqual(['needs_review', 'late_success']);
    // Hours (Nairobi): 08 has two paid sales, 09 one; trading ran 08-11; 10 had none.
    expect(d.by_hour[8]).toEqual({ hour: 8, paid_count: 2, collected_kes: 350 });
    expect(d.by_hour[9]).toEqual({ hour: 9, paid_count: 1, collected_kes: 75 });
    expect(d.busiest_hour).toBe(8);
    expect(d.slowest_hour).toBe(10);
    // Per attendant for the owner.
    const a1 = d.per_attendant.find((a: any) => a.id === shop.a1.id);
    expect(a1).toMatchObject({
      collected_kes: 350,
      paid_count: 2,
      requested_count: 4,
      manual_count: 1,
      manual_kes: 300,
      success_percent: 50,
    });
    const a2 = d.per_attendant.find((a: any) => a.id === shop.a2.id);
    expect(a2).toMatchObject({ collected_kes: 75, paid_count: 1, requested_count: 4, success_percent: 25 });
  });

  it('puts sales on the Nairobi day they were created in', async () => {
    const { shop, owner } = await ownerAndAttendant();
    // 23:59:59 Nairobi on the 27th, and 00:00:00 Nairobi on the 28th.
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 11,
      status: 'succeeded',
      at: at('2026-11-27T20:59:59Z'),
      day: '2026-11-27',
    });
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 22,
      status: 'succeeded',
      at: at('2026-11-27T21:00:00Z'),
      day: '2026-11-28',
    });
    const d27 = (await owner.get('/api/insights?day=2026-11-27')).body.data;
    const d28 = (await owner.get('/api/insights?day=2026-11-28')).body.data;
    expect(d27.verified.collected_kes).toBe(11);
    expect(d27.by_hour[23].paid_count).toBe(1);
    expect(d28.verified.collected_kes).toBe(22);
    expect(d28.by_hour[0].paid_count).toBe(1);
    expect(d27.is_today).toBe(false);
  });

  it('writes the day from the server clock in Nairobi time', async () => {
    const shop = await createShop();
    const h = harness({ start: at('2026-11-28T21:00:05Z') }); // 00:00:05 on the 29th in Nairobi
    const c = h.client();
    await c.login(shop.a1.id, shop.a1.pin);
    const sale = (await c.post('/api/sales', { client_key: crypto.randomUUID(), phone: '0712000111', amount: 10 })).body
      .data;
    expect(sale.day).toBe('2026-11-29');
  });

  it('compares today with yesterday and last week up to the same time of day', async () => {
    const { shop, owner } = await ownerAndAttendant();
    const s = shop.shopId;
    await insertSale(s, shop.a1.id, { amount: 100, status: 'succeeded', at: at('2026-11-28T06:00:00Z'), day: TODAY });
    // Yesterday: one sale before noon, one after (not counted for "by this time").
    await insertSale(s, shop.a1.id, {
      amount: 70,
      status: 'succeeded',
      at: at('2026-11-27T07:00:00Z'),
      day: '2026-11-27',
    });
    await insertSale(s, shop.a1.id, {
      amount: 500,
      status: 'succeeded',
      at: at('2026-11-27T12:00:00Z'),
      day: '2026-11-27',
    });
    await insertSale(s, shop.a1.id, {
      amount: 40,
      status: 'failed',
      at: at('2026-11-27T07:30:00Z'),
      day: '2026-11-27',
    });
    // Same weekday last week.
    await insertSale(s, shop.a1.id, {
      amount: 130,
      status: 'succeeded',
      at: at('2026-11-21T08:00:00Z'),
      day: '2026-11-21',
    });
    const d = (await owner.get('/api/insights')).body.data;
    expect(d.compare.yesterday).toEqual({ day: '2026-11-27', until: '12:00', collected_kes: 70, paid_count: 1 });
    expect(d.compare.last_week).toEqual({ day: '2026-11-21', until: '12:00', collected_kes: 130, paid_count: 1 });
    // A past day compares whole days.
    const past = (await owner.get('/api/insights?day=2026-11-28')).body.data;
    expect(past.compare.yesterday.until).toBe('12:00'); // still today
    const y = (await owner.get('/api/insights?day=2026-11-27')).body.data;
    expect(y.verified.collected_kes).toBe(570);
    expect(y.compare.yesterday.until).toBeNull();
  });

  it('gives attendants shop figures but no per-attendant table, and only their own attention items', async () => {
    const { shop, att } = await ownerAndAttendant();
    await insertSale(shop.shopId, shop.a2.id, { amount: 900, status: 'needs_review', at: NOON - 60_000, day: TODAY });
    await insertSale(shop.shopId, shop.a1.id, { amount: 200, status: 'succeeded', at: NOON - 60_000, day: TODAY });
    const d = (await att.get('/api/insights')).body.data;
    expect(d.per_attendant).toBeUndefined();
    expect(d.verified.collected_kes).toBe(200);
    expect(d.outcomes.needs_review).toBe(1);
    expect(d.attention).toHaveLength(0);
    const mine = (await att.get('/api/insights?scope=mine')).body.data;
    expect(mine.scope).toBe('attendant');
    expect(mine.verified.collected_kes).toBe(200);
    // An attendant cannot ask for someone else's figures.
    const other = (await att.get(`/api/insights?attendant=${shop.a2.id}`)).body.data;
    expect(other.scope).toBe('shop');
  });

  it('lists stuck sales as needing attention', async () => {
    const { shop, owner } = await ownerAndAttendant();
    await insertSale(shop.shopId, shop.a1.id, { amount: 55, status: 'pending', at: NOON - 10 * 60_000, day: TODAY });
    const d = (await owner.get('/api/insights')).body.data;
    expect(d.attention[0].reasons).toContain('stuck');
  });

  it('shows the last seven days with zeros for quiet days', async () => {
    const { shop, owner } = await ownerAndAttendant();
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 100,
      status: 'succeeded',
      at: at('2026-11-28T06:00:00Z'),
      day: TODAY,
    });
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 300,
      status: 'succeeded',
      at: at('2026-11-23T06:00:00Z'),
      day: '2026-11-23',
    });
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 999,
      status: 'succeeded',
      at: at('2026-11-21T06:00:00Z'),
      day: '2026-11-21',
    }); // 8 days back
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 80,
      status: 'manual',
      at: at('2026-11-23T07:00:00Z'),
      day: '2026-11-23',
    });
    const w = (await owner.get('/api/insights/week')).body.data;
    expect(w.from).toBe('2026-11-22');
    expect(w.to).toBe('2026-11-28');
    expect(w.days).toHaveLength(7);
    expect(w.collected_kes).toBe(400);
    expect(w.days.find((d: any) => d.day === '2026-11-23')).toEqual({
      day: '2026-11-23',
      collected_kes: 300,
      paid_count: 1,
      requested_count: 2,
      manual_kes: 80,
    });
    expect(w.days.find((d: any) => d.day === '2026-11-24').collected_kes).toBe(0);
  });

  it('rejects a malformed day', async () => {
    const { owner } = await ownerAndAttendant();
    expect((await owner.get('/api/insights?day=2026-13-01')).status).toBe(400);
  });
});

describe('end-of-day close', () => {
  it('freezes a summary that later changes cannot edit, and says when live figures differ', async () => {
    const { shop, owner, att } = await ownerAndAttendant();
    const day = '2026-11-27';
    const sid = await insertSale(shop.shopId, shop.a1.id, {
      amount: 120,
      status: 'succeeded',
      at: at('2026-11-27T08:00:00Z'),
      day,
    });
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 60,
      status: 'manual',
      at: at('2026-11-27T09:00:00Z'),
      day,
      manualReason: 'cash',
    });
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 400,
      status: 'timed_out',
      at: at('2026-11-27T10:00:00Z'),
      day,
    });
    const close = await att.post(`/api/days/${day}/close`);
    expect(close.status).toBe(201);
    expect(close.body.data.closed).toBe(true);
    expect(close.body.data.summary.verified.collected_kes).toBe(120);
    expect(close.body.data.summary.manual.amount_kes).toBe(60);
    expect(close.body.data.changed_since_close).toBeNull();
    expect((await att.post(`/api/days/${day}/close`)).status).toBe(409);

    // A late success at the gateway changes the live figure, never the frozen one.
    await env.DB.prepare("UPDATE sales SET status = 'succeeded' WHERE shop_id = ? AND amount = 400")
      .bind(shop.shopId)
      .run();
    const view = (await owner.get(`/api/days/${day}/close`)).body.data;
    expect(view.summary.verified.collected_kes).toBe(120);
    expect(view.changed_since_close).toEqual({ collected_kes: 520, paid_count: 2, manual_kes: 60 });

    // The database refuses edits and deletes of a frozen summary.
    await expect(
      env.DB.prepare("UPDATE day_closes SET summary = '{}' WHERE shop_id = ?").bind(shop.shopId).run(),
    ).rejects.toThrow(/frozen/);
    await expect(env.DB.prepare('DELETE FROM day_closes WHERE shop_id = ?').bind(shop.shopId).run()).rejects.toThrow(
      /cannot be deleted/,
    );
    void sid;
  });

  it('refuses to close while a sale is still waiting', async () => {
    const { shop, att } = await ownerAndAttendant();
    await insertSale(shop.shopId, shop.a1.id, { amount: 10, status: 'pending', at: NOON - 5000, day: TODAY });
    const r = await att.post(`/api/days/${TODAY}/close`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('sales_waiting');
  });

  it('cannot close a future day', async () => {
    const { att } = await ownerAndAttendant();
    expect((await att.post('/api/days/2026-11-29/close')).status).toBe(422);
  });

  it('lets only the owner reopen, with a reason, audited; closing again makes a new summary', async () => {
    const { shop, owner, att } = await ownerAndAttendant();
    const day = '2026-11-26';
    await insertSale(shop.shopId, shop.a1.id, { amount: 90, status: 'succeeded', at: at('2026-11-26T08:00:00Z'), day });
    await att.post(`/api/days/${day}/close`);
    expect((await att.post(`/api/days/${day}/reopen`, { reason: 'mistake' })).status).toBe(403);
    expect((await owner.post(`/api/days/${day}/reopen`, {})).status).toBe(422);
    const reopened = await owner.post(`/api/days/${day}/reopen`, { reason: 'Late till payment' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.closed).toBe(false);
    expect(reopened.body.data.history).toHaveLength(1);
    expect(reopened.body.data.history[0].reopened_by_name).toBe('Owner');
    // Reopening a reopened close again is refused by the database too.
    await expect(
      env.DB.prepare('UPDATE day_closes SET reopened_at = 1, reopened_by = ? WHERE shop_id = ?')
        .bind(shop.owner.id, shop.shopId)
        .run(),
    ).rejects.toThrow(/frozen/);
    const again = await owner.post(`/api/days/${day}/close`);
    expect(again.status).toBe(201);
    expect(again.body.data.history).toHaveLength(2);
    const audit = await env.DB.prepare(
      "SELECT action, detail FROM audit_log WHERE shop_id = ? AND action IN ('day_closed', 'day_reopened') ORDER BY id",
    )
      .bind(shop.shopId)
      .all<any>();
    expect(audit.results.map((a) => a.action)).toEqual(['day_closed', 'day_reopened', 'day_closed']);
    expect(JSON.parse(audit.results[1].detail).reason).toBe('Late till payment');
  });
});

describe('CSV export', () => {
  it('exports masked numbers only, marks what the gateway verified, and defuses formulas', async () => {
    const { shop, owner } = await ownerAndAttendant();
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 150,
      status: 'succeeded',
      at: at('2026-11-28T06:00:00Z'),
      day: TODAY,
      receipt: 'MOCKAB12',
      ref: 'K-0007',
    });
    await insertSale(shop.shopId, shop.a1.id, {
      amount: 80,
      status: 'manual',
      at: at('2026-11-28T07:00:00Z'),
      day: TODAY,
      manualReason: '=HYPERLINK("x")',
      ref: 'K-0008',
    });
    // A real sale through the API too, to check the stored number is masked end to end.
    const res = await owner.raw('GET', `/api/export.csv?from=${TODAY}&to=${TODAY}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toContain('kioskpay-sales-2026-11-28-to-2026-11-28.csv');
    const text = await res.text();
    const lines = text.trim().split('\r\n');
    expect(lines[0]).toBe(
      'date,time_nairobi,ref,attendant,amount_kes,status,verified_by_gateway,receipt,customer_masked,manual_reason',
    );
    expect(lines[1]).toBe('2026-11-28,09:00,K-0007,Achieng,150,succeeded,yes,MOCKAB12,07** *** 111,');
    expect(lines[2]).toContain('manual,no,,07** *** 111,"\'=HYPERLINK(""x"")"');
    expect(text).not.toMatch(/07\d{8}|2547\d{8}/);
  });

  it('masks numbers from real sales and limits the range', async () => {
    const { shop, owner, att } = await ownerAndAttendant();
    await att.post('/api/sales', { client_key: crypto.randomUUID(), phone: '0712987654', amount: 20 });
    const text = await (await owner.raw('GET', `/api/export.csv?from=${TODAY}&to=${TODAY}`)).text();
    expect(text).toContain('07** *** 654');
    expect(text).not.toContain('987654');
    expect((await owner.get('/api/export.csv?from=2026-01-01&to=2026-11-28')).status).toBe(400);
    expect((await owner.get('/api/export.csv?from=2026-11-28&to=2026-11-01')).status).toBe(400);
    void shop;
  });

  it('quotes cells safely', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('+254')).toBe("'+254");
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(null)).toBe('');
    expect(toCsv([])).toBe(
      'date,time_nairobi,ref,attendant,amount_kes,status,verified_by_gateway,receipt,customer_masked,manual_reason\r\n',
    );
  });
});
