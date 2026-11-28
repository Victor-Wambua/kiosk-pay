import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runCron } from '../worker/cron';
import { resendBackoffMs, UNREACHABLE_GIVE_UP_MS } from '../worker/sales/service';
import { createShop, harness, key, type Fault, type Harness } from './helpers';

const PHONE = '0712000111';

// A long idle lock, so tests that move the clock by minutes are not interrupted by the inactivity lock.
const mk = () => harness({ faults: true, env: { IDLE_LOCK_SECONDS: '3600' } });

async function attendant(h: Harness) {
  const shop = await createShop();
  const c = h.client(`203.0.113.${Math.floor(Math.random() * 200) + 1}`);
  await c.login(shop.a1.id, shop.a1.pin);
  return { shop, c };
}

const sell = (c: Awaited<ReturnType<typeof attendant>>['c'], body: Record<string, unknown> = {}) =>
  c.post('/api/sales', { client_key: key(), phone: PHONE, amount: 150, ...body });

const poll = async (c: Awaited<ReturnType<typeof attendant>>['c'], id: string) =>
  (await c.get(`/api/sales/${id}`, { 'X-Background': '1' })).body.data;

/**
 * Runs the cron job for this test's sales only. The job looks at every open payment in the database, and sales left
 * open by earlier tests in this file would otherwise be sent through this test's gateway.
 */
async function cron(h: Harness, shopId: string) {
  await env.DB.prepare(
    `UPDATE payment_attempts SET status = 'rejected'
     WHERE status IN ('requesting', 'pending') AND sale_id NOT IN (SELECT id FROM sales WHERE shop_id = ?)`,
  )
    .bind(shopId)
    .run();
  return runCron(h.env, { gateway: () => h.net.client, now: () => h.clock.now });
}

const FAULTS: [string, Fault][] = [
  ['a network failure', 'network'],
  ['a timeout', 'timeout'],
  ['an HTML error page with HTTP 404 (Cloudflare error 1042)', 'html404'],
  ['an HTML error page with HTTP 502', 'html502'],
  ['a JSON 503', 'http503'],
];

describe('the gateway gives no clear answer while the sale is created', () => {
  for (const [label, fault] of FAULTS) {
    it(`treats ${label} as outcome unknown (never paid or failed), then recovers with the same key and one payment`, async () => {
      const h = mk();
      const { c } = await attendant(h);
      h.net.fault = fault;
      const r = await sell(c);
      expect(r.status).toBe(201);
      const sale = r.body.data;
      expect(sale.status).toBe('requesting');
      expect(sale.receipt).toBeNull();
      expect(sale.delivery.unclear_answers).toBe(1);
      expect(sale.delivery.last_try_at).toBeTruthy();
      expect(h.stub.pushes()).toBe(0);

      // Still unclear a few polls later: waiting, not failed.
      h.advance(2500);
      expect((await poll(c, sale.id)).status).toBe('requesting');
      expect(h.net.state.createCalls).toBe(2);

      h.net.fault = 'none';
      h.advance(5000);
      const s = await poll(c, sale.id);
      expect(s.status).toBe('pending');
      expect(s.delivery).toBeNull();
      expect(h.stub.pushes()).toBe(1);
      expect(h.stub.payments()).toHaveLength(1);
      expect(new Set(h.net.state.createKeys).size).toBe(1);
    });
  }

  it('exposes the moment it will stop trying: the gateway window plus a margin after the sale was stored', async () => {
    expect(UNREACHABLE_GIVE_UP_MS).toBe(120_000); // 90 s gateway window + 30 s margin
    const h = mk();
    const { c } = await attendant(h);
    h.net.fault = 'html404';
    const sale = (await sell(c)).body.data;
    expect(Date.parse(sale.delivery.give_up_at) - Date.parse(sale.created_at)).toBe(120_000);
  });

  it('backs off between re-sends: 2 s, 4 s, 8 s, then every 15 s', async () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(resendBackoffMs)).toEqual([0, 2000, 4000, 8000, 15_000, 15_000, 15_000]);
    const h = mk();
    const { c } = await attendant(h);
    h.net.fault = 'network';
    const sale = (await sell(c)).body.data;
    const calls = () => h.net.state.createCalls;
    expect(calls()).toBe(1);
    h.advance(1500);
    await poll(c, sale.id);
    expect(calls()).toBe(1); // too soon after the first failure
    h.advance(600);
    await poll(c, sale.id);
    expect(calls()).toBe(2); // 2.1 s after it
    h.advance(3000);
    await poll(c, sale.id);
    expect(calls()).toBe(2); // the next wait is 4 s
    h.advance(1100);
    await poll(c, sale.id);
    expect(calls()).toBe(3);
    h.advance(7000);
    await poll(c, sale.id);
    expect(calls()).toBe(3); // then 8 s
    h.advance(1100);
    await poll(c, sale.id);
    expect(calls()).toBe(4);
    h.advance(14_000);
    await poll(c, sale.id);
    expect(calls()).toBe(4); // then 15 s
    h.advance(1100);
    await poll(c, sale.id);
    expect(calls()).toBe(5);
  });

  it('creates exactly one gateway payment when the answer is lost and the create is re-sent many times', async () => {
    const h = mk();
    const { c } = await attendant(h);
    h.net.fault = 'lost_after_create'; // the payment is made; the answer never arrives
    const sale = (await sell(c)).body.data;
    expect(sale.status).toBe('requesting');
    expect(h.stub.pushes()).toBe(1);
    for (let i = 0; i < 4; i++) {
      h.advance(16_000);
      expect((await poll(c, sale.id)).status).toBe('requesting');
    }
    expect(h.net.state.createCalls).toBe(5);
    expect(h.stub.pushes()).toBe(1); // every re-send hit the same Idempotency-Key
    expect(new Set(h.net.state.createKeys).size).toBe(1);
    h.net.fault = 'none';
    h.advance(16_000);
    // By now the one payment has finished at the gateway; the re-send simply returns it.
    const s = await poll(c, sale.id);
    expect(s.status).toBe('succeeded');
    expect(h.stub.payments()).toHaveLength(1);
    expect(h.stub.pushes()).toBe(1);
  });

  it('carries on normally after a late recovery: waiting, confirming, then Paid', async () => {
    const h = mk();
    const { c } = await attendant(h);
    h.net.fault = 'html404';
    const sale = (await sell(c)).body.data;
    h.advance(40_000);
    expect((await poll(c, sale.id)).status).toBe('requesting');
    h.net.fault = 'none';
    h.advance(16_000);
    let s = await poll(c, sale.id);
    expect(s.status).toBe('pending');
    expect(s.expires_at).toBeTruthy();
    h.advance(3500); // the callback has arrived at the gateway; it is verifying
    s = await poll(c, sale.id);
    expect(s.status).toBe('pending');
    expect(s.confirming).toBe(true);
    expect(s.receipt).toBeNull();
    h.advance(2500);
    s = await poll(c, sale.id);
    expect(s.status).toBe('succeeded');
    expect(s.receipt).toMatch(/^MOCK/);
    expect(h.stub.pushes()).toBe(1);
  });

  it('moves the sale to needs_review after the window plus margin, with nothing sent afterwards', async () => {
    const h = mk();
    const { c, shop } = await attendant(h);
    h.net.fault = 'html404';
    const sale = (await sell(c)).body.data;
    h.advance(119_000);
    expect((await poll(c, sale.id)).status).toBe('requesting');
    h.advance(1500);
    const s = await poll(c, sale.id);
    expect(s.status).toBe('needs_review');
    expect(s.flags).toContain('gateway_unreachable');
    expect(s.attention).toEqual(expect.arrayContaining(['needs_review', 'gateway_unreachable']));
    expect(s.receipt).toBeNull();
    expect(s.actions).toEqual({ retry: false, void: false, manual: false });
    const row = await env.DB.prepare('SELECT phone_enc FROM sales WHERE id = ?').bind(sale.id).first<any>();
    expect(row.phone_enc).toBeNull();
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE subject = ? AND action = 'sale_status'")
      .bind(sale.id)
      .all<any>();
    expect(audit.results.map((a) => JSON.parse(a.detail).reason)).toContain('gateway_unreachable');

    // Even if the gateway comes back, nothing is re-sent, so no prompt can appear after the attendant was told to check.
    h.net.fault = 'none';
    const calls = h.net.state.calls;
    for (let i = 0; i < 3; i++) {
      h.advance(61_000);
      await poll(c, sale.id);
      await cron(h, shop.shopId);
    }
    expect(h.net.state.calls).toBe(calls);
    expect(h.stub.pushes()).toBe(0);
    expect((await poll(c, sale.id)).status).toBe('needs_review');
  });

  it('re-sends from the cron job too, and gives up there as well', async () => {
    const h = mk();
    const { c, shop } = await attendant(h);
    h.net.fault = 'network';
    const sale = (await sell(c)).body.data;
    // The attendant closes the app. The cron job finds the sale and re-sends with the same key.
    h.advance(61_000);
    await cron(h, shop.shopId);
    expect(h.net.state.createCalls).toBe(2);
    h.net.fault = 'none';
    h.advance(30_000); // 91 s in: still inside the 120 s window
    await cron(h, shop.shopId);
    expect((await poll(c, sale.id)).status).toBe('pending');
    expect(h.stub.pushes()).toBe(1);
    expect(new Set(h.net.state.createKeys).size).toBe(1);

    const h2 = mk();
    const { c: c2, shop: shop2 } = await attendant(h2);
    h2.net.fault = 'timeout';
    const lost = (await sell(c2)).body.data;
    for (let i = 0; i < 3; i++) {
      h2.advance(61_000);
      await cron(h2, shop2.shopId);
    }
    const row = await env.DB.prepare('SELECT status, flags FROM sales WHERE id = ?').bind(lost.id).first<any>();
    expect(row.status).toBe('needs_review');
    expect(JSON.parse(row.flags)).toContain('gateway_unreachable');
  });

  it('"Retry now" re-sends at once with the same key, skipping the back-off', async () => {
    const h = mk();
    const { c } = await attendant(h);
    h.net.fault = 'html404';
    const sale = (await sell(c)).body.data;
    h.advance(500);
    let r = await c.post(`/api/sales/${sale.id}/resend`);
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('requesting');
    expect(r.body.data.delivery.unclear_answers).toBe(2);
    expect(h.net.state.createCalls).toBe(2);
    h.net.fault = 'none';
    h.advance(500);
    r = await c.post(`/api/sales/${sale.id}/resend`);
    expect(r.body.data.status).toBe('pending');
    expect(h.stub.pushes()).toBe(1);
    // Pressing it on a sale the gateway has answered creates nothing.
    r = await c.post(`/api/sales/${sale.id}/resend`);
    expect(r.status).toBe(200);
    expect(h.stub.pushes()).toBe(1);
    expect(new Set(h.net.state.createKeys).size).toBe(1);
  });

  it('keeps a sale that needs review from being re-sent even by "Retry now"', async () => {
    const h = mk();
    const { c } = await attendant(h);
    h.net.fault = 'network';
    const sale = (await sell(c)).body.data;
    h.advance(121_000);
    expect((await poll(c, sale.id)).status).toBe('needs_review');
    h.net.fault = 'none';
    const r = await c.post(`/api/sales/${sale.id}/resend`);
    expect(r.body.data.status).toBe('needs_review');
    expect(h.stub.pushes()).toBe(0);
  });
});

describe('cancelling a sale the gateway has not answered', () => {
  it('stays possible, warns that the request may have reached the gateway, and records it', async () => {
    const h = mk();
    const { c, shop } = await attendant(h);
    h.net.fault = 'html404';
    const sale = (await sell(c)).body.data;
    expect(sale.status).toBe('requesting');
    expect(sale.actions.void).toBe(true);
    expect(sale.void_warning).toBe('request_may_have_reached_gateway');

    const v = await c.post(`/api/sales/${sale.id}/void`, {});
    expect(v.status).toBe(200);
    expect(v.body.data.status).toBe('voided');
    expect(v.body.data.flags).toContain('void_while_unconfirmed');
    expect(v.body.data.attention).toContain('void_while_unconfirmed');
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE subject = ? AND action = 'sale_voided'")
      .bind(sale.id)
      .first<any>();
    expect(JSON.parse(audit.detail)).toMatchObject({ from: 'requesting', gateway_answer_unknown: true });

    // Nothing is re-sent for a cancelled sale: no new prompt after the attendant said it was cancelled.
    h.net.fault = 'none';
    const calls = h.net.state.calls;
    h.advance(61_000);
    await poll(c, sale.id);
    await cron(h, shop.shopId);
    expect(h.net.state.calls).toBe(calls);
    expect(h.stub.pushes()).toBe(0);
  });

  it('has a different warning once a prompt is known to be open, and none when the sale is final', async () => {
    const h = harness();
    const { c } = await attendant(h);
    const sale = (await sell(c, { scenario: 'timeout_no_callback' })).body.data;
    expect(sale.status).toBe('pending');
    expect(sale.void_warning).toBe('prompt_may_be_open');
    const v = await c.post(`/api/sales/${sale.id}/void`, {});
    expect(v.body.data.void_warning).toBeNull();
    expect(v.body.data.flags).not.toContain('void_while_unconfirmed');
  });
});
