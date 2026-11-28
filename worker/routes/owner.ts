import { Hono } from 'hono';
import { GATEWAY_MAX_KES } from '../../shared/money';
import { daysBetween, isValidDate } from '../../shared/time';
import { requireOwner } from '../auth';
import { toCsv, type ExportRow } from '../insights/csv';
import { auditStmt } from '../lib/audit';
import { randomId } from '../lib/crypto';
import { ApiError, readJson, str } from '../lib/http';
import { hashPin, isValidPin, isWeakPin } from '../lib/pin';
import type { AppEnv, UserRow } from '../types';
import { publicShop } from '../views';

function pinFrom(body: Record<string, unknown>): string {
  const pin = body.pin;
  if (!isValidPin(pin)) throw new ApiError(422, 'validation_error', 'PIN must be 6 digits.', 'pin');
  if (isWeakPin(pin))
    throw new ApiError(
      422,
      'validation_error',
      'That PIN is too easy to guess. Avoid repeats and runs like 123456.',
      'pin',
    );
  return pin;
}

function intField(body: Record<string, unknown>, name: string, min: number, max: number): number | undefined {
  const v = body[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ApiError(422, 'validation_error', `${name} must be a whole number from ${min} to ${max}.`, name);
  }
  return v;
}

export function ownerRoutes() {
  const r = new Hono<AppEnv>();

  r.get('/shop', (c) => c.json({ data: publicShop(c.var.auth.shop) }));

  r.patch('/shop', requireOwner, async (c) => {
    const { auth, deps } = c.var;
    const db = c.env.DB;
    const body = await readJson(c.req.raw);
    const s = auth.shop;
    const name = body.name !== undefined ? str(body, 'name', { max: 60 }) : s.name;
    const max = intField(body, 'max_sale_kes', 1, GATEWAY_MAX_KES) ?? s.max_sale_kes;
    const confirm = intField(body, 'confirm_above_kes', 1, GATEWAY_MAX_KES) ?? s.confirm_above_kes;
    let kind = s.fallback_kind;
    let number = s.fallback_number;
    let account = s.fallback_account;
    if (body.fallback !== undefined) {
      if (body.fallback === null) {
        kind = null;
        number = null;
        account = null;
      } else {
        const f = body.fallback as Record<string, unknown>;
        if (f.kind !== 'till' && f.kind !== 'paybill')
          throw new ApiError(422, 'validation_error', 'Choose till or paybill.', 'fallback.kind');
        kind = f.kind;
        if (typeof f.number !== 'string' || !/^\d{5,7}$/.test(f.number))
          throw new ApiError(422, 'validation_error', 'The till or paybill number is 5-7 digits.', 'fallback.number');
        number = f.number;
        account =
          kind === 'paybill' && typeof f.account === 'string' && f.account.trim()
            ? f.account.trim().slice(0, 20)
            : null;
      }
    }
    const now = deps.now();
    await db.batch([
      db
        .prepare(
          'UPDATE shops SET name = ?, max_sale_kes = ?, confirm_above_kes = ?, fallback_kind = ?, fallback_number = ?, fallback_account = ? WHERE id = ?',
        )
        .bind(name, max, confirm, kind, number, account, s.id),
      auditStmt(db, now, {
        shopId: s.id,
        actorId: auth.user.id,
        action: 'shop_updated',
        subject: s.id,
        detail: {
          name,
          max_sale_kes: max,
          confirm_above_kes: confirm,
          fallback_kind: kind,
        },
        ipHash: c.var.ipHash,
      }),
    ]);
    const shop = await db.prepare('SELECT * FROM shops WHERE id = ?').bind(s.id).first();
    return c.json({ data: publicShop(shop as never) });
  });

  r.get('/users', requireOwner, async (c) => {
    const rows = await c.env.DB.prepare(
      'SELECT id, name, role, active, locked_until, created_at FROM users WHERE shop_id = ? ORDER BY active DESC, role DESC, name',
    )
      .bind(c.var.auth.shop.id)
      .all<{
        id: string;
        name: string;
        role: string;
        active: number;
        locked_until: number;
        created_at: number;
      }>();
    const now = c.var.deps.now();
    return c.json({
      data: rows.results.map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        active: u.active === 1,
        locked: u.locked_until > now,
      })),
    });
  });

  r.post('/users', requireOwner, async (c) => {
    const { auth, cfg, deps } = c.var;
    const db = c.env.DB;
    const body = await readJson(c.req.raw);
    const name = str(body, 'name', { max: 40 });
    const pin = pinFrom(body);
    const role = body.role === 'owner' ? 'owner' : 'attendant';
    const dupe = await db
      .prepare('SELECT id FROM users WHERE shop_id = ? AND name = ?')
      .bind(auth.shop.id, name)
      .first();
    if (dupe) throw new ApiError(409, 'name_taken', 'Someone with that name already exists.', 'name');
    const h = await hashPin(cfg.pinPepper, pin);
    const id = randomId('usr');
    const now = deps.now();
    await db.batch([
      db
        .prepare(
          'INSERT INTO users (id, shop_id, name, role, pin_hash, pin_salt, pin_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, auth.shop.id, name, role, h.hash, h.salt, h.iterations, now),
      auditStmt(db, now, {
        shopId: auth.shop.id,
        actorId: auth.user.id,
        action: 'user_added',
        subject: id,
        detail: { role },
        ipHash: c.var.ipHash,
      }),
    ]);
    return c.json({ data: { id, name, role, active: true, locked: false } }, 201);
  });

  /** Change role, (de)activate, or reset the PIN. Changes end the person's open sessions. */
  r.patch('/users/:id', requireOwner, async (c) => {
    const { auth, cfg, deps } = c.var;
    const db = c.env.DB;
    const id = c.req.param('id');
    const body = await readJson(c.req.raw);
    const user = await db
      .prepare('SELECT * FROM users WHERE id = ? AND shop_id = ?')
      .bind(id, auth.shop.id)
      .first<UserRow>();
    if (!user) throw new ApiError(404, 'not_found', 'No such person.');
    const now = deps.now();
    const stmts: D1PreparedStatement[] = [];
    const role =
      body.role === undefined ? user.role : body.role === 'owner' || body.role === 'attendant' ? body.role : null;
    if (role === null) throw new ApiError(422, 'validation_error', 'role is owner or attendant.', 'role');
    const active = body.active === undefined ? user.active === 1 : body.active === true;
    if ((role !== 'owner' || !active) && user.role === 'owner') {
      const owners = await db
        .prepare("SELECT COUNT(*) AS n FROM users WHERE shop_id = ? AND role = 'owner' AND active = 1 AND id != ?")
        .bind(auth.shop.id, id)
        .first<{ n: number }>();
      if ((owners?.n ?? 0) === 0) throw new ApiError(409, 'last_owner', 'The shop needs at least one active owner.');
    }
    if (role !== user.role) {
      stmts.push(
        db.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, id),
        auditStmt(db, now, {
          shopId: auth.shop.id,
          actorId: auth.user.id,
          action: 'role_changed',
          subject: id,
          detail: { from: user.role, to: role },
          ipHash: c.var.ipHash,
        }),
      );
    }
    if (active !== (user.active === 1)) {
      stmts.push(
        db.prepare('UPDATE users SET active = ? WHERE id = ?').bind(active ? 1 : 0, id),
        auditStmt(db, now, {
          shopId: auth.shop.id,
          actorId: auth.user.id,
          action: active ? 'user_reactivated' : 'user_deactivated',
          subject: id,
          ipHash: c.var.ipHash,
        }),
      );
    }
    if (body.pin !== undefined) {
      const h = await hashPin(cfg.pinPepper, pinFrom(body));
      stmts.push(
        db
          .prepare(
            'UPDATE users SET pin_hash = ?, pin_salt = ?, pin_iterations = ?, failed_count = 0, locked_until = 0 WHERE id = ?',
          )
          .bind(h.hash, h.salt, h.iterations, id),
        auditStmt(db, now, {
          shopId: auth.shop.id,
          actorId: auth.user.id,
          action: 'pin_reset',
          subject: id,
          ipHash: c.var.ipHash,
        }),
      );
    }
    if (body.unlock === true && user.locked_until > now) {
      stmts.push(
        db.prepare('UPDATE users SET failed_count = 0, locked_until = 0 WHERE id = ?').bind(id),
        auditStmt(db, now, {
          shopId: auth.shop.id,
          actorId: auth.user.id,
          action: 'user_unlocked',
          subject: id,
          ipHash: c.var.ipHash,
        }),
      );
    }
    if (stmts.length === 0) throw new ApiError(422, 'validation_error', 'Nothing to change.');
    // Any change to a person's access ends their sessions (except the owner's own current one).
    stmts.push(
      db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?')
        .bind(now, id, auth.sessionId),
    );
    await db.batch(stmts);
    const u = (await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>())!;
    return c.json({
      data: {
        id: u.id,
        name: u.name,
        role: u.role,
        active: u.active === 1,
        locked: u.locked_until > now,
      },
    });
  });

  r.get('/export.csv', requireOwner, async (c) => {
    const { auth, deps } = c.var;
    const from = c.req.query('from') ?? '';
    const to = c.req.query('to') ?? '';
    if (!isValidDate(from) || !isValidDate(to) || from > to)
      throw new ApiError(400, 'validation_error', 'Give from and to as YYYY-MM-DD, from first.');
    if (daysBetween(from, to) > 92) throw new ApiError(400, 'validation_error', 'Export at most 92 days at a time.');
    const db = c.env.DB;
    const rows = await db
      .prepare(
        `SELECT s.day, s.created_at, s.ref, u.name AS attendant_name, s.amount, s.status, s.receipt, s.phone_masked, s.manual_reason
         FROM sales s JOIN users u ON u.id = s.attendant_id WHERE s.shop_id = ? AND s.day BETWEEN ? AND ? ORDER BY s.created_at`,
      )
      .bind(auth.shop.id, from, to)
      .all<ExportRow>();
    await auditStmt(db, deps.now(), {
      shopId: auth.shop.id,
      actorId: auth.user.id,
      action: 'export_csv',
      detail: { from, to, rows: rows.results.length },
      ipHash: c.var.ipHash,
    }).run();
    return new Response(toCsv(rows.results), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="kioskpay-sales-${from}-to-${to}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  r.get('/audit', requireOwner, async (c) => {
    const rows = await c.env.DB.prepare(
      `SELECT a.id, a.at, a.action, a.subject, a.detail, u.name AS actor_name FROM audit_log a
       LEFT JOIN users u ON u.id = a.actor_id WHERE a.shop_id = ? ORDER BY a.id DESC LIMIT 100`,
    )
      .bind(c.var.auth.shop.id)
      .all<{
        id: number;
        at: number;
        action: string;
        subject: string | null;
        detail: string;
        actor_name: string | null;
      }>();
    return c.json({
      data: rows.results.map((r) => ({
        id: r.id,
        at: new Date(r.at).toISOString(),
        action: r.action,
        subject: r.subject,
        detail: JSON.parse(r.detail),
        actor_name: r.actor_name,
      })),
    });
  });

  return r;
}
