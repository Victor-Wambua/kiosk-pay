import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runCron } from '../worker/cron';
import { createShop, harness, key, type Client, type Harness } from './helpers';

const PHONE = '0712000111';

async function attendant(h: Harness, opts: { max?: number; confirmAbove?: number } = {}) {
  const shop = await createShop(opts);
  const c = h.client(`203.0.113.${Math.floor(Math.random() * 200) + 1}`);
  await c.login(shop.a1.id, shop.a1.pin);
  return { shop, c };
}

async function sell(c: Client, body: Record<string, unknown> = {}) {
  return c.post('/api/sales', {
    client_key: key(),
    phone: PHONE,
    amount: 150,
    ...body,
  });
}

async function poll(c: Client, id: string) {
  return (await c.get(`/api/sales/${id}`, { 'X-Background': '1' })).body.data;
}

describe('the sale flow against the gateway stub', () => {
  it('goes waiting -> confirming -> paid, and only shows a receipt once the gateway says succeeded', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const r = await sell(c);
    expect(r.status).toBe(201);
    const sale = r.body.data;
    expect(sale.status).toBe('pending');
    expect(sale.ref).toBe('K-0001');
    expect(sale.phone_masked).toBe('07** *** 111');
    expect(sale.receipt).toBeNull();
    expect(sale.expires_at).toBeTruthy();

    h.advance(3500); // callback arrived at the gateway, still being verified
    let s = await poll(c, sale.id);
    expect(s.status).toBe('pending');
    expect(s.confirming).toBe(true);
    expect(s.receipt).toBeNull();
    expect(s.actions.manual).toBe(false);
    expect((await c.post(`/api/sales/${sale.id}/manual`, { reason: 'cash', ack_pending: true })).status).toBe(409);

    h.advance(2000);
    s = await poll(c, sale.id);
    expect(s.status).toBe('succeeded');
    expect(s.confirming).toBe(false);
    expect(s.receipt).toMatch(/^MOCK/);
    expect(h.stub.pushes()).toBe(1);
  });

  it('keeps saying confirming for 30 s or more after the callback while the gateway verifies (longer than the roughly 20 s seen in the sandbox)', async () => {
    // The gateway holds a verified-pending success; here the stub holds it for 35 s after the callback.
    const slow = harness({ stub: { confirmMs: 35_000 } });
    const { c: c2 } = await attendant(slow);
    const s0 = (await sell(c2)).body.data;
    slow.advance(3500);
    for (let t = 0; t < 34; t += 2) {
      const s = await poll(c2, s0.id);
      expect(s.status).toBe('pending');
      expect(s.confirming).toBe(true);
      expect(s.receipt).toBeNull();
      slow.advance(2000);
    }
    slow.advance(2000);
    expect((await poll(c2, s0.id)).status).toBe('succeeded');
  });

  const outcomes: [string, string, string | null][] = [
    ['insufficient_funds', 'failed', 'mpesa_failed'],
    ['wrong_pin', 'failed', 'mpesa_failed'],
    ['cancelled_by_user', 'cancelled', null],
    ['callback_then_query_disagree', 'needs_review', null],
  ];
  for (const [scenario, status, reason] of outcomes) {
    it(`maps ${scenario} to ${status}`, async () => {
      const h = harness();
      const { c } = await attendant(h);
      const sale = (await sell(c, { scenario })).body.data;
      h.advance(3500);
      const s = await poll(c, sale.id);
      expect(s.status).toBe(status);
      expect(s.reason).toBe(reason);
      expect(s.receipt).toBeNull();
      if (status === 'needs_review') {
        expect(s.flags).toContain('callback_query_mismatch');
        expect(s.attention).toContain('needs_review');
        expect(s.actions).toEqual({ retry: false, void: false, manual: false });
      }
      if (status === 'failed') expect(s.result_desc).toContain('illustrative');
    });
  }

  it('maps a timeout, then a late success to needs review (never Paid)', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { scenario: 'late_success' })).body.data;
    h.advance(91_000);
    let s = await poll(c, sale.id);
    expect(s.status).toBe('timed_out');
    expect(s.retry_needs_warning).toBe(true);
    h.advance(16_000);
    s = await poll(c, sale.id);
    expect(s.status).toBe('needs_review');
    expect(s.flags).toContain('late_success');
    expect(s.receipt).toBeNull();
  });

  it('maps timeout_no_callback to timed_out after the deadline', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { scenario: 'timeout_no_callback' })).body.data;
    h.advance(60_000);
    expect((await poll(c, sale.id)).status).toBe('pending');
    h.advance(31_000);
    const s = await poll(c, sale.id);
    expect(s.status).toBe('timed_out');
    expect(s.actions.retry).toBe(true);
  });

  it('maps an immediate failure and an unknown push outcome from the create call', async () => {
    const h = harness({ stub: { defaultScenario: 'push_failed' } });
    const { c } = await attendant(h);
    expect((await sell(c)).body.data.status).toBe('failed');
    const h2 = harness({ stub: { defaultScenario: 'push_unknown' } });
    const { c: c2 } = await attendant(h2);
    const s = (await sell(c2)).body.data;
    expect(s.status).toBe('needs_review');
    expect(s.flags).toContain('push_outcome_unknown');
  });
});

describe('no double charge', () => {
  it('returns the same sale for a repeated client key (double tap or reload) and sends one prompt', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const k = key();
    const first = await c.post('/api/sales', {
      client_key: k,
      phone: PHONE,
      amount: 150,
    });
    const second = await c.post('/api/sales', {
      client_key: k,
      phone: PHONE,
      amount: 150,
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    expect(h.stub.pushes()).toBe(1);
  });

  it('survives five simultaneous taps', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const k = key();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => c.post('/api/sales', { client_key: k, phone: PHONE, amount: 150 })),
    );
    const ids = new Set(results.filter((r) => r.status < 300).map((r) => r.body.data.id));
    expect(ids.size).toBe(1);
    expect(h.stub.pushes()).toBe(1);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM sales WHERE client_key = ?').bind(k).first<any>();
    expect(n.n).toBe(1);
  });

  it('refuses the same client key with a different amount', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const k = key();
    await c.post('/api/sales', { client_key: k, phone: PHONE, amount: 150 });
    const r = await c.post('/api/sales', {
      client_key: k,
      phone: PHONE,
      amount: 1500,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('idempotency_conflict');
    expect(h.stub.pushes()).toBe(1);
  });

  it('re-sends with the same Idempotency-Key when the gateway answer was lost, so the prompt is not sent twice', async () => {
    const h = harness();
    const { c } = await attendant(h);
    h.stub.failNextCreates(1, 'after'); // created at the gateway, answer lost
    const sale = (await sell(c)).body.data;
    expect(sale.status).toBe('requesting');
    expect(h.stub.pushes()).toBe(1);
    h.advance(1500);
    const s = await poll(c, sale.id);
    expect(s.status).toBe('pending');
    expect(h.stub.pushes()).toBe(1);
  });

  it('creates the payment on the re-send when the first request never arrived', async () => {
    const h = harness();
    const { c } = await attendant(h);
    h.stub.failNextCreates(1, 'before');
    const sale = (await sell(c)).body.data;
    expect(sale.status).toBe('requesting');
    expect(h.stub.pushes()).toBe(0);
    h.advance(1500);
    expect((await poll(c, sale.id)).status).toBe('pending');
    expect(h.stub.pushes()).toBe(1);
  });

  it('retries with a new request for the same customer and amount, once per retry key', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { scenario: 'cancelled_by_user' })).body.data;
    h.advance(3500);
    expect((await poll(c, sale.id)).status).toBe('cancelled');
    const rk = key();
    const [r1, r2] = await Promise.all([
      c.post(`/api/sales/${sale.id}/retry`, { retry_key: rk }),
      c.post(`/api/sales/${sale.id}/retry`, { retry_key: rk }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(h.stub.pushes()).toBe(2);
    const retried = r1.body.data;
    expect(retried.attempt).toBe(2);
    expect(retried.amount).toBe(150);
    expect(h.stub.payments().map((p) => p.reference)).toEqual(['K-0001', 'K-0001-2']);
    // The retry keeps the demo scenario of the first request.
    expect(h.stub.scenarioOf('K-0001-2')).toBe('cancelled_by_user');
    // Retrying while the new request is waiting is refused.
    const again = await c.post(`/api/sales/${sale.id}/retry`, {
      retry_key: key(),
    });
    expect([200, 409]).toContain(again.status);
    expect(h.stub.pushes()).toBe(2);
  });

  it('refuses to retry a paid sale or one that needs review', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const paid = (await sell(c)).body.data;
    h.advance(6000);
    await poll(c, paid.id);
    const r = await c.post(`/api/sales/${paid.id}/retry`, { retry_key: key() });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/already paid/);
    const review = (
      await sell(c, {
        scenario: 'callback_then_query_disagree',
        phone: '0722000222',
      })
    ).body.data;
    h.advance(3500);
    await poll(c, review.id);
    expect((await c.post(`/api/sales/${review.id}/retry`, { retry_key: key() })).status).toBe(409);
  });

  it('flags a late answer on an earlier request after a retry', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { scenario: 'late_success' })).body.data;
    h.advance(91_000);
    expect((await poll(c, sale.id)).status).toBe('timed_out');
    const retried = (await c.post(`/api/sales/${sale.id}/retry`, { retry_key: key() })).body.data;
    expect(retried.status).toBe('pending');
    h.advance(61_000); // the cron job looks at timed-out requests again after a minute
    await runCron(h.env, {
      gateway: () => h.stub.client,
      now: () => h.clock.now,
    });
    const s = await poll(c, sale.id);
    expect(s.flags).toContain('earlier_request_needs_review');
    expect(s.attention).toContain('earlier_request_needs_review');
  });
});

describe('cancel and recorded by hand', () => {
  it('lets a gateway success win after the attendant cancelled, and flags it', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c)).body.data;
    const v = await c.post(`/api/sales/${sale.id}/void`, {});
    expect(v.body.data.status).toBe('voided');
    h.advance(6000);
    await runCron(h.env, {
      gateway: () => h.stub.client,
      now: () => h.clock.now,
    });
    const s = await poll(c, sale.id);
    expect(s.status).toBe('succeeded');
    expect(s.flags).toContain('paid_after_void');
    expect(s.attention).toContain('paid_after_void');
  });

  it('records a sale paid another way only with a reason, and an extra check while a prompt may be open', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { scenario: 'timeout_no_callback' })).body.data;
    expect((await c.post(`/api/sales/${sale.id}/manual`, {})).status).toBe(422);
    const noAck = await c.post(`/api/sales/${sale.id}/manual`, {
      reason: 'Paid at the till',
    });
    expect(noAck.status).toBe(422);
    expect(noAck.body.error.code).toBe('ack_required');
    const ok = await c.post(`/api/sales/${sale.id}/manual`, {
      reason: 'Paid at the till',
      ack_pending: true,
    });
    expect(ok.body.data.status).toBe('manual');
    expect(ok.body.data.manual_reason).toBe('Paid at the till');
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE subject = ? AND action = 'sale_manual'")
      .bind(sale.id)
      .first<any>();
    expect(JSON.parse(audit.detail).reason).toBe('Paid at the till');
  });
});

describe('limits and validation', () => {
  it('validates the number and the amount, and needs a confirm step for large amounts', async () => {
    const h = harness();
    const { c } = await attendant(h, { max: 20000, confirmAbove: 5000 });
    expect((await sell(c, { phone: '0812000111' })).body.error.field).toBe('phone');
    expect((await sell(c, { amount: 0 })).status).toBe(422);
    expect((await sell(c, { amount: 12.5 })).status).toBe(422);
    const tooBig = await sell(c, { amount: 20001 });
    expect(tooBig.status).toBe(422);
    expect(tooBig.body.error.message).toContain('20,000');
    const big = await sell(c, { amount: 6000 });
    expect(big.body.error.code).toBe('confirm_required');
    expect((await sell(c, { amount: 6000, confirmed_large: true })).status).toBe(201);
  });

  it('rate limits payment requests per customer number', async () => {
    const h = harness();
    const { shop, c } = await attendant(h);
    const phone = '0799000555';
    for (let i = 0; i < 5; i++) expect((await sell(c, { phone })).status).toBe(201);
    const r = await sell(c, { phone });
    expect(r.status).toBe(429);
    expect(r.res.headers.get('Retry-After')).toBeTruthy();
    h.advance(10 * 60_000 + 1000);
    await c.post('/api/auth/unlock', { pin: shop.a1.pin }); // idle lock after ten minutes
    expect((await sell(c, { phone })).status).toBe(201);
  });

  it('only accepts scenarios in demo mode with the mock gateway', async () => {
    const h = harness({ env: { DEMO_MODE: 'false' } });
    const { c } = await attendant(h);
    const r = await sell(c, { scenario: 'success' });
    expect(r.status).toBe(422);
    expect(r.body.error.field).toBe('scenario');
    const sbx = harness({
      env: { GATEWAY_URL: 'https://gateway-sbx.victorwambua004.workers.dev' },
    });
    const { c: c2 } = await attendant(sbx);
    expect((await sell(c2, { scenario: 'success' })).status).toBe(422);
    const s = await c2.get('/api/session');
    expect(s.body.data.app.gateway_kind).toBe('sandbox');
  });

  it('keeps attendants to their own sales; the owner sees all', async () => {
    const h = harness();
    const { shop, c } = await attendant(h);
    const sale = (await sell(c)).body.data;
    const other = h.client('203.0.113.250');
    await other.login(shop.a2.id, shop.a2.pin);
    expect((await other.get(`/api/sales/${sale.id}`)).status).toBe(404);
    expect((await other.get('/api/sales')).body.data).toHaveLength(0);
    const owner = h.client('203.0.113.251');
    await owner.login(shop.owner.id, shop.owner.pin);
    expect((await owner.get(`/api/sales/${sale.id}`)).status).toBe(200);
    expect((await owner.get('/api/sales')).body.data).toHaveLength(1);
  });

  it('recovers the waiting sale after a reload', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c)).body.data;
    const active = await c.get('/api/sales/active');
    expect(active.body.data.id).toBe(sale.id);
    h.advance(6000);
    await poll(c, sale.id);
    expect((await c.get('/api/sales/active')).body.data).toBeNull();
  });

  it('refuses new sales once the day is closed', async () => {
    const h = harness();
    const { shop, c } = await attendant(h);
    const owner = h.client('203.0.113.252');
    await owner.login(shop.owner.id, shop.owner.pin);
    expect((await owner.post('/api/days/2026-11-28/close')).status).toBe(201);
    const r = await sell(c);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('day_closed');
  });
});

describe('privacy', () => {
  it('never stores the full number on a sale and drops the encrypted copy once final', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { phone: '0712345678' })).body.data;
    let row = await env.DB.prepare('SELECT * FROM sales WHERE id = ?').bind(sale.id).first<any>();
    const text = JSON.stringify(row);
    expect(text).not.toContain('712345678');
    expect(row.phone_enc).toMatch(/^v1\./);
    h.advance(6000);
    await poll(c, sale.id);
    row = await env.DB.prepare('SELECT phone_enc, status FROM sales WHERE id = ?').bind(sale.id).first<any>();
    expect(row.status).toBe('succeeded');
    expect(row.phone_enc).toBeNull();
    const audit = await env.DB.prepare('SELECT detail FROM audit_log WHERE subject = ?').bind(sale.id).all<any>();
    expect(JSON.stringify(audit.results)).not.toContain('712345678');
  });

  it('saves a customer only with consent, encrypted, shows only a masked copy, and deletes on request', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const noConsent = await sell(c, {
      phone: '0711222333',
      save_customer: true,
    });
    expect(noConsent.status).toBe(422);
    expect(noConsent.body.error.code).toBe('consent_required');
    expect(h.stub.pushes()).toBe(0);
    expect(
      (
        await sell(c, {
          phone: '0711222333',
          save_customer: true,
          customer_consent: true,
        })
      ).status,
    ).toBe(201);
    const list = (await c.get('/api/customers')).body.data;
    expect(list).toHaveLength(1);
    expect(list[0].phone_masked).toBe('07** *** 333');
    expect(JSON.stringify(list)).not.toContain('1222');
    const stored = await env.DB.prepare('SELECT phone_enc FROM saved_customers WHERE id = ?')
      .bind(list[0].id)
      .first<any>();
    expect(stored.phone_enc).not.toContain('0711222333');

    // One tap reuse sends the right number to the gateway without the app ever seeing it.
    h.advance(6000);
    const reuse = await c.post('/api/sales', {
      client_key: key(),
      customer_id: list[0].id,
      amount: 80,
    });
    expect(reuse.status).toBe(201);
    expect(h.stub.payments().at(-1)!.phone_masked).toBe('2547****333');

    expect((await c.json('DELETE', `/api/customers/${list[0].id}`)).status).toBe(200);
    expect((await c.get('/api/customers')).body.data).toHaveLength(0);
    expect(
      (
        await c.post('/api/sales', {
          client_key: key(),
          customer_id: list[0].id,
          amount: 80,
        })
      ).status,
    ).toBe(422);
  });

  it('forgets a number at the point of sale', async () => {
    const h = harness();
    const { c } = await attendant(h);
    await sell(c, {
      phone: '0733444555',
      save_customer: true,
      customer_consent: true,
    });
    const r = await c.post('/api/customers/forget', { phone: '0733 444 555' });
    expect(r.body.data.deleted).toBe(true);
    expect((await c.get('/api/customers')).body.data).toHaveLength(0);
    const audit = await env.DB.prepare(
      "SELECT detail FROM audit_log WHERE action = 'customer_forgotten' ORDER BY id DESC LIMIT 1",
    ).first<any>();
    expect(audit.detail).not.toContain('444');
  });
});

describe('cron', () => {
  it('settles a sale the attendant walked away from', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c)).body.data;
    h.advance(30_000);
    const out = await runCron(h.env, {
      gateway: () => h.stub.client,
      now: () => h.clock.now,
    });
    expect(out.checked).toBeGreaterThanOrEqual(1);
    const row = await env.DB.prepare('SELECT status FROM sales WHERE id = ?').bind(sale.id).first<any>();
    expect(row.status).toBe('succeeded');
  });
});
