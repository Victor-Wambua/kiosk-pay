import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { DEMO_PINS } from '../worker/demo';
import { hashPin, isWeakPin, PIN_ITERATIONS, verifyPin } from '../worker/lib/pin';
import { lockoutMs } from '../worker/lib/ratelimit';
import { createShop, harness } from './helpers';

describe('PIN hashing', () => {
  it('stores a salted, peppered hash and verifies it', async () => {
    const h = await hashPin('pepper-0123456789', '482913');
    expect(h.hash).not.toContain('482913');
    expect(h.iterations).toBe(PIN_ITERATIONS);
    expect(await verifyPin('pepper-0123456789', '482913', h)).toBe(true);
    expect(await verifyPin('pepper-0123456789', '482914', h)).toBe(false);
    // A different pepper (the secret is not in D1) cannot verify the same hash.
    expect(await verifyPin('other-pepper-0123', '482913', h)).toBe(false);
    const again = await hashPin('pepper-0123456789', '482913');
    expect(again.salt).not.toBe(h.salt);
    expect(again.hash).not.toBe(h.hash);
  });

  it('stays within the Workers runtime PBKDF2 limit', () => {
    expect(PIN_ITERATIONS).toBeLessThanOrEqual(100_000);
  });

  it('refuses easy PINs', () => {
    expect(isWeakPin('111111')).toBe(true);
    expect(isWeakPin('123456')).toBe(true);
    expect(isWeakPin('987654')).toBe(true);
    expect(isWeakPin('482913')).toBe(false);
  });

  it('backs off after repeated failures, capped at an hour', () => {
    expect(lockoutMs(4)).toBe(0);
    expect(lockoutMs(5)).toBe(30_000);
    expect(lockoutMs(6)).toBe(60_000);
    expect(lockoutMs(7)).toBe(120_000);
    expect(lockoutMs(30)).toBe(3_600_000);
  });
});

describe('session bootstrap and demo login', () => {
  it('lists the demo users with their demo PINs only in demo mode', async () => {
    const h = harness();
    const r = await h.client().get('/api/session');
    expect(r.status).toBe(200);
    expect(r.body.data.app.demo).toBe(true);
    expect(r.body.data.shop.name).toBe("Mwangi's Kiosk");
    const owner = r.body.data.login_users.find((u: any) => u.id === 'usr_owner');
    expect(owner.demo_pin).toBe(DEMO_PINS.usr_owner);

    const live = harness({ env: { DEMO_MODE: 'false' } });
    const r2 = await live.client().get('/api/session');
    expect(r2.body.data.app.demo).toBe(false);
    expect(r2.body.data.app.scenarios).toEqual([]);
    for (const u of r2.body.data.login_users) expect(u.demo_pin).toBeUndefined();
  });

  it('demo PINs work only in demo mode, and the first login stores a real hash', async () => {
    const live = harness({ env: { DEMO_MODE: 'false' } });
    const refused = await live.client().login('usr_brian', DEMO_PINS.usr_brian!);
    expect(refused.status).toBe(401);

    const h = harness();
    const c = h.client();
    const ok = await c.login('usr_brian', DEMO_PINS.usr_brian!);
    expect(ok.status).toBe(200);
    const row = await env.DB.prepare('SELECT pin_hash, pin_iterations FROM users WHERE id = ?')
      .bind('usr_brian')
      .first<any>();
    expect(row.pin_hash).toBeTruthy();
    expect(row.pin_hash).not.toContain(DEMO_PINS.usr_brian);
    expect(row.pin_iterations).toBe(PIN_ITERATIONS);
    // Second login goes through the stored hash.
    expect((await h.client('198.51.100.1').login('usr_brian', DEMO_PINS.usr_brian!)).status).toBe(200);
  });

  it('reports a missing secret as not configured without naming values', async () => {
    const h = harness({ env: { SESSION_SECRET: undefined } });
    const r = await h.client().get('/api/session');
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).not.toContain('test-');
    const health = await h.client().get('/api/health');
    expect(health.status).toBe(503);
    expect(health.body.data.configured).toBe(false);
  });
});

describe('login, cookies and lockout', () => {
  it('sets an HttpOnly, Secure, SameSite=Strict session cookie and a readable CSRF cookie', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    const r = await c.login(shop.a1.id, shop.a1.pin);
    expect(r.status).toBe(200);
    expect(r.body.data.user).toEqual({
      id: shop.a1.id,
      name: 'Achieng',
      role: 'attendant',
    });
    const cookies = r.res.headers.getSetCookie();
    const session = cookies.find((x) => x.startsWith('kp_session='))!;
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/Secure/i);
    expect(session).toMatch(/SameSite=Strict/i);
    const csrf = cookies.find((x) => x.startsWith('kp_csrf='))!;
    expect(csrf).not.toMatch(/HttpOnly/i);
    const me = await c.get('/api/session');
    expect(me.body.data.session.user.id).toBe(shop.a1.id);
    expect(me.body.data.session.locked).toBe(false);
  });

  it('rejects a tampered session cookie', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.a1.id, shop.a1.pin);
    const token = c.cookies.get('kp_session')!;
    // Change one character in the middle of the signature. (Changing only the last characters can leave the decoded
    // bytes unchanged, because the final base64 character carries unused bits, which made this test flaky.)
    const at = token.length - 10;
    const flipped = token[at] === 'A' ? 'B' : 'A';
    c.cookies.set('kp_session', `${token.slice(0, at)}${flipped}${token.slice(at + 1)}`);
    expect((await c.get('/api/shop')).status).toBe(401);
    c.cookies.set('kp_session', token);
    expect((await c.get('/api/shop')).status).toBe(200);
  });

  it('locks a user out after five wrong PINs, with back-off, and audits it', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    for (let i = 1; i <= 4; i++) {
      const r = await c.login(shop.a2.id, '000001');
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('wrong_pin');
    }
    const fifth = await c.login(shop.a2.id, '000001');
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe('locked');
    expect(fifth.res.headers.get('Retry-After')).toBe('30');
    // The right PIN does not help while locked.
    expect((await c.login(shop.a2.id, shop.a2.pin)).status).toBe(429);
    h.advance(31_000);
    // One more wrong PIN after the lockout doubles it.
    const sixth = await c.login(shop.a2.id, '000001');
    expect(sixth.status).toBe(429);
    expect(sixth.res.headers.get('Retry-After')).toBe('60');
    h.advance(61_000);
    expect((await c.login(shop.a2.id, shop.a2.pin)).status).toBe(200);
    const row = await env.DB.prepare('SELECT failed_count, locked_until FROM users WHERE id = ?')
      .bind(shop.a2.id)
      .first<any>();
    expect(row).toEqual({ failed_count: 0, locked_until: 0 });
    const audit = await env.DB.prepare('SELECT action FROM audit_log WHERE subject = ? ORDER BY id')
      .bind(shop.a2.id)
      .all<any>();
    const actions = audit.results.map((a) => a.action);
    expect(actions.filter((a) => a === 'login_failed')).toHaveLength(4);
    expect(actions).toContain('login_locked');
    expect(actions.at(-1)).toBe('login');
  });

  it('limits failed attempts per address across users', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client('192.0.2.77');
    const ids = [shop.a1.id, shop.a2.id, shop.owner.id, 'usr_nobody'];
    let last;
    for (let i = 0; i < 20; i++) last = await c.login(ids[i % 4]!, `0${String(10000 + i)}`);
    expect(last!.status).not.toBe(200);
    const blocked = await c.login(shop.a1.id, shop.a1.pin);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('rate_limited');
    // Another address is unaffected (unless that user is locked).
    const other = await h.client('192.0.2.78').login(shop.a1.id, shop.a1.pin);
    expect([200, 429]).toContain(other.status);
    h.advance(15 * 60_000 + 1000);
  });
});

describe('CSRF, origin and roles', () => {
  it('requires the CSRF token on state-changing calls', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.owner.id, shop.owner.pin);
    const noToken = await c.json('PATCH', '/api/shop', { name: 'X Kiosk' }, { 'X-CSRF-Token': '' });
    expect(noToken.status).toBe(403);
    expect(noToken.body.error.code).toBe('csrf');
    const wrong = await c.json('PATCH', '/api/shop', { name: 'X Kiosk' }, { 'X-CSRF-Token': 'not-the-token' });
    expect(wrong.status).toBe(403);
    const ok = await c.json('PATCH', '/api/shop', { name: 'X Kiosk' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.name).toBe('X Kiosk');
  });

  it('refuses cross-site requests', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.owner.id, shop.owner.pin);
    const r = await c.json('PATCH', '/api/shop', { name: 'Y' }, { Origin: 'https://evil.example' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('bad_origin');
  });

  it('keeps owner screens from attendants', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.a1.id, shop.a1.pin);
    expect((await c.get('/api/users')).status).toBe(403);
    expect((await c.get('/api/export.csv?from=2026-11-28&to=2026-11-28')).status).toBe(403);
    expect((await c.get('/api/audit')).status).toBe(403);
    expect((await c.json('PATCH', '/api/shop', { name: 'Mine now' })).status).toBe(403);
    expect((await c.post('/api/users', { name: 'Eve', pin: '482917' })).status).toBe(403);
    expect((await c.post('/api/days/2026-11-28/reopen', { reason: 'because' })).status).toBe(403);
  });

  it("lets the owner manage people; changes end that person's sessions and are audited", async () => {
    const shop = await createShop();
    const h = harness();
    const owner = h.client();
    await owner.login(shop.owner.id, shop.owner.pin);
    const att = h.client('203.0.113.20');
    await att.login(shop.a1.id, shop.a1.pin);
    expect((await att.get('/api/shop')).status).toBe(200);

    const add = await owner.post('/api/users', {
      name: 'Wanjiku',
      pin: '573920',
    });
    expect(add.status).toBe(201);
    expect((await owner.post('/api/users', { name: 'Weak', pin: '123456' })).status).toBe(422);

    const promote = await owner.json('PATCH', `/api/users/${shop.a1.id}`, {
      role: 'owner',
    });
    expect(promote.status).toBe(200);
    expect(promote.body.data.role).toBe('owner');
    expect((await att.get('/api/shop')).status).toBe(401); // session ended by the role change

    const audit = await env.DB.prepare(
      "SELECT action, detail FROM audit_log WHERE subject = ? AND action = 'role_changed'",
    )
      .bind(shop.a1.id)
      .first<any>();
    expect(JSON.parse(audit.detail)).toEqual({
      from: 'attendant',
      to: 'owner',
    });

    // The last active owner cannot be demoted or deactivated.
    await owner.json('PATCH', `/api/users/${shop.a1.id}`, {
      role: 'attendant',
    });
    const lastOwner = await owner.json('PATCH', `/api/users/${shop.owner.id}`, {
      active: false,
    });
    expect(lastOwner.status).toBe(409);
    expect(lastOwner.body.error.code).toBe('last_owner');

    const deactivate = await owner.json('PATCH', `/api/users/${shop.a2.id}`, {
      active: false,
    });
    expect(deactivate.body.data.active).toBe(false);
    expect((await h.client('203.0.113.21').login(shop.a2.id, shop.a2.pin)).status).toBe(401);
  });
});

describe('inactivity lock and sign out', () => {
  it('locks after the idle period, ignores background polls, and unlocks with the PIN', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.a1.id, shop.a1.pin);
    h.advance(170_000);
    expect((await c.get('/api/shop', { 'X-Background': '1' })).status).toBe(200);
    h.advance(20_000); // 190 s since the last real activity
    const locked = await c.get('/api/shop');
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('locked_session');
    const s = await c.get('/api/session');
    expect(s.body.data.session.locked).toBe(true);
    expect(s.body.data.session.shop).toBeNull();
    expect((await c.post('/api/auth/unlock', { pin: '000000' })).status).toBe(401);
    const ok = await c.post('/api/auth/unlock', { pin: shop.a1.pin });
    expect(ok.status).toBe(200);
    expect((await c.get('/api/shop')).status).toBe(200);
  });

  it('ends the session when the lock screen sees five wrong PINs', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.a2.id, shop.a2.pin);
    await c.post('/api/auth/lock');
    for (let i = 0; i < 4; i++) expect((await c.post('/api/auth/unlock', { pin: '000002' })).status).toBe(401);
    expect((await c.post('/api/auth/unlock', { pin: '000002' })).status).toBe(429);
    expect((await c.get('/api/session')).body.data.session).toBeNull();
  });

  it('signs out and revokes the session', async () => {
    const shop = await createShop();
    const h = harness();
    const c = h.client();
    await c.login(shop.a1.id, shop.a1.pin);
    const token = c.cookies.get('kp_session')!;
    expect((await c.post('/api/auth/logout')).status).toBe(200);
    c.cookies.set('kp_session', token); // replaying the old cookie does not work
    expect((await c.get('/api/shop')).status).toBe(401);
  });
});

describe('audit log', () => {
  it('is append-only', async () => {
    await env.DB.prepare("INSERT INTO audit_log (shop_id, at, action) VALUES ('shop_demo', 1, 'test_entry')").run();
    await expect(
      env.DB.prepare("UPDATE audit_log SET action = 'changed' WHERE action = 'test_entry'").run(),
    ).rejects.toThrow(/append-only/);
    await expect(env.DB.prepare("DELETE FROM audit_log WHERE action = 'test_entry'").run()).rejects.toThrow(
      /append-only/,
    );
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'test_entry'").first<any>();
    expect(row.n).toBe(1);
  });

  it('never records PINs', async () => {
    const shop = await createShop();
    const h = harness();
    await h.client().login(shop.a1.id, '000003');
    await h.client().login(shop.a1.id, shop.a1.pin);
    const all = await env.DB.prepare('SELECT detail FROM audit_log WHERE shop_id = ?').bind(shop.shopId).all<any>();
    const text = JSON.stringify(all.results);
    expect(text).not.toContain(shop.a1.pin);
    expect(text).not.toContain('000003');
  });
});

describe('first-run setup', () => {
  it('is refused once a shop exists', async () => {
    const h = harness();
    const r = await h.client().post('/api/setup', {
      setup_token: env.SETUP_TOKEN,
      shop_name: 'New',
      owner_name: 'Me',
      pin: '573920',
    });
    expect(r.status).toBe(409);
  });
});
