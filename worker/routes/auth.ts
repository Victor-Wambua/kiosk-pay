import { Hono } from 'hono';
import { checkPin, clearCookies, loadSession, login, requireAuth } from '../auth';
import { DEMO_PINS } from '../demo';
import { MOCK_SCENARIOS } from '../gateway/types';
import { auditStmt } from '../lib/audit';
import { randomId, timingSafeEqual } from '../lib/crypto';
import { ApiError, readJson, str } from '../lib/http';
import { hashPin, isValidPin, isWeakPin } from '../lib/pin';
import type { AppEnv, ShopRow, UserRow } from '../types';
import { publicShop, publicUser } from '../views';

export function authRoutes() {
  const r = new Hono<AppEnv>();

  /** Everything the app needs on start: settings, the login list, and the current user if signed in. */
  r.get('/session', async (c) => {
    const { cfg } = c.var;
    const db = c.env.DB;
    const shop = await db.prepare('SELECT * FROM shops ORDER BY created_at LIMIT 1').first<ShopRow>();
    const users = shop
      ? (
          await db
            .prepare('SELECT id, name, role FROM users WHERE shop_id = ? AND active = 1 ORDER BY role DESC, name')
            .bind(shop.id)
            .all<Pick<UserRow, 'id' | 'name' | 'role'>>()
        ).results
      : [];
    const state = await loadSession(c);
    return c.json({
      data: {
        app: {
          demo: cfg.demoMode,
          gateway_kind: cfg.gatewayKind,
          idle_lock_seconds: cfg.idleLockMs / 1000,
          needs_setup: !shop,
          setup_available: !shop && cfg.setupToken !== null,
          scenarios: cfg.demoMode && cfg.gatewayKind === 'mock' ? MOCK_SCENARIOS : [],
        },
        shop: shop ? { name: shop.name } : null,
        login_users: users.map((u) => ({
          id: u.id,
          name: u.name,
          role: u.role,
          ...(cfg.demoMode && DEMO_PINS[u.id] ? { demo_pin: DEMO_PINS[u.id] } : {}),
        })),
        session: state
          ? {
              locked: state.locked,
              user: publicUser(state.auth.user),
              shop: state.locked ? null : publicShop(state.auth.shop),
            }
          : null,
      },
    });
  });

  r.post('/setup', async (c) => {
    const { cfg, deps } = c.var;
    const db = c.env.DB;
    const body = await readJson(c.req.raw);
    if (!cfg.setupToken) throw new ApiError(404, 'not_found', 'Setup is not enabled on this deployment.');
    const existing = await db.prepare('SELECT id FROM shops LIMIT 1').first();
    if (existing) throw new ApiError(409, 'already_set_up', 'This deployment already has a shop.');
    const token = str(body, 'setup_token', { max: 200 });
    if (!timingSafeEqual(token, cfg.setupToken)) throw new ApiError(403, 'bad_setup_token', 'The setup code is wrong.');
    const shopName = str(body, 'shop_name', { max: 60 });
    const ownerName = str(body, 'owner_name', { max: 40 });
    const pin = body.pin;
    if (!isValidPin(pin) || isWeakPin(pin))
      throw new ApiError(422, 'validation_error', 'Choose a 6-digit PIN that is not a simple pattern.', 'pin');
    const now = deps.now();
    const h = await hashPin(cfg.pinPepper, pin);
    const shopId = randomId('shop');
    const userId = randomId('usr');
    await db.batch([
      db.prepare('INSERT INTO shops (id, name, created_at) VALUES (?, ?, ?)').bind(shopId, shopName, now),
      db
        .prepare(
          "INSERT INTO users (id, shop_id, name, role, pin_hash, pin_salt, pin_iterations, created_at) VALUES (?, ?, ?, 'owner', ?, ?, ?, ?)",
        )
        .bind(userId, shopId, ownerName, h.hash, h.salt, h.iterations, now),
      auditStmt(db, now, {
        shopId,
        actorId: userId,
        action: 'shop_created',
        subject: shopId,
        ipHash: c.var.ipHash,
      }),
    ]);
    return c.json({ data: { ok: true } }, 201);
  });

  r.post('/auth/login', async (c) => {
    const body = await readJson(c.req.raw);
    const userId = str(body, 'user_id', { max: 64 });
    const { user, csrf } = await login(c, userId, typeof body.pin === 'string' ? body.pin : '');
    const shop = await c.env.DB.prepare('SELECT * FROM shops WHERE id = ?').bind(user.shop_id).first<ShopRow>();
    return c.json({
      data: {
        user: publicUser(user),
        shop: shop ? publicShop(shop) : null,
        csrf,
      },
    });
  });

  r.post('/auth/unlock', requireAuth, async (c) => {
    const body = await readJson(c.req.raw);
    const pin = typeof body.pin === 'string' ? body.pin : '';
    if (!isValidPin(pin)) throw new ApiError(422, 'validation_error', 'PIN must be 6 digits.', 'pin');
    const { auth } = c.var;
    const db = c.env.DB;
    try {
      await checkPin(c, auth.user, pin, 'unlock');
    } catch (e) {
      // A lockout on the lock screen also ends the session: someone else may be trying PINs.
      if (e instanceof ApiError && e.code === 'locked') {
        await db
          .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
          .bind(c.var.deps.now(), auth.sessionId)
          .run();
        clearCookies(c);
      }
      throw e;
    }
    const now = c.var.deps.now();
    await db.batch([
      db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').bind(now, auth.sessionId),
      auditStmt(db, now, {
        shopId: auth.shop.id,
        actorId: auth.user.id,
        action: 'unlock',
        subject: auth.user.id,
        ipHash: c.var.ipHash,
      }),
    ]);
    return c.json({
      data: { user: publicUser(auth.user), shop: publicShop(auth.shop) },
    });
  });

  /** Locks now (the "Lock" button). The next call needs the PIN. */
  r.post('/auth/lock', requireAuth, async (c) => {
    await c.env.DB.prepare('UPDATE sessions SET last_active_at = 0 WHERE id = ?').bind(c.var.auth.sessionId).run();
    return c.json({ data: { locked: true } });
  });

  r.post('/auth/logout', requireAuth, async (c) => {
    const { auth, deps } = c.var;
    const db = c.env.DB;
    const now = deps.now();
    await db.batch([
      db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').bind(now, auth.sessionId),
      auditStmt(db, now, {
        shopId: auth.shop.id,
        actorId: auth.user.id,
        action: 'logout',
        subject: auth.user.id,
        ipHash: c.var.ipHash,
      }),
    ]);
    clearCookies(c);
    return c.json({ data: { ok: true } });
  });

  return r;
}
