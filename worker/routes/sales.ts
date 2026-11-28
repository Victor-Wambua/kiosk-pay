import { Hono, type Context } from 'hono';
import { normalisePhone } from '../../shared/phone';
import { isValidDate, nairobiDate } from '../../shared/time';
import { MOCK_SCENARIOS } from '../gateway/types';
import { auditStmt } from '../lib/audit';
import { hashPhone } from '../lib/crypto';
import { ApiError, clientKey, readJson, str } from '../lib/http';
import {
  createSale,
  getSale,
  markManual,
  progressSale,
  resendNow,
  retrySale,
  saleView,
  voidSale,
  type SaleCtx,
  type SaleRow,
} from '../sales/service';
import type { AppEnv } from '../types';

export function saleCtx(c: Context<AppEnv>): SaleCtx {
  return {
    db: c.env.DB,
    cfg: c.var.cfg,
    gateway: c.var.deps.gateway(c.var.cfg),
    now: c.var.deps.now,
    ipHash: c.var.ipHash,
  };
}

/** Attendants see their own sales; the owner sees every sale in the shop. */
async function loadVisibleSale(c: Context<AppEnv>, id: string): Promise<SaleRow> {
  const { auth } = c.var;
  const sale = await getSale(c.env.DB, auth.shop.id, id);
  if (!sale || (auth.user.role !== 'owner' && sale.attendant_id !== auth.user.id)) {
    throw new ApiError(404, 'not_found', 'No such sale.');
  }
  return sale;
}

const STATUSES = [
  'requesting',
  'pending',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'needs_review',
  'voided',
  'manual',
];

export function saleRoutes() {
  const r = new Hono<AppEnv>();

  r.post('/sales', async (c) => {
    const body = await readJson(c.req.raw);
    const { auth, cfg } = c.var;
    const scenario = typeof body.scenario === 'string' && body.scenario ? body.scenario : undefined;
    if (scenario && !(MOCK_SCENARIOS as readonly string[]).includes(scenario)) {
      throw new ApiError(422, 'validation_error', 'Unknown scenario.', 'scenario');
    }
    const { sale, created } = await createSale(saleCtx(c), auth, {
      client_key: clientKey(body, 'client_key'),
      phone: typeof body.phone === 'string' ? body.phone : undefined,
      customer_id: typeof body.customer_id === 'string' && body.customer_id ? body.customer_id : undefined,
      amount: body.amount,
      save_customer: body.save_customer === true,
      customer_consent: body.customer_consent === true,
      confirmed_large: body.confirmed_large === true,
      scenario,
    });
    void cfg;
    return c.json({ data: await saleView(c.env.DB, sale, auth.shop, c.var.deps.now()) }, created ? 201 : 200);
  });

  /** The attendant's sale that is still waiting, if any: lets the app recover after a reload. */
  r.get('/sales/active', async (c) => {
    const { auth, deps } = c.var;
    const now = deps.now();
    const sale = await c.env.DB.prepare(
      `SELECT * FROM sales WHERE shop_id = ? AND attendant_id = ? AND status IN ('requesting', 'pending') AND created_at > ?
       ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(auth.shop.id, auth.user.id, now - 30 * 60_000)
      .first<SaleRow>();
    return c.json({
      data: sale ? await saleView(c.env.DB, sale, auth.shop, now) : null,
    });
  });

  r.get('/sales/:id', async (c) => {
    const sale = await loadVisibleSale(c, c.req.param('id'));
    const fresh = await progressSale(saleCtx(c), sale);
    return c.json({
      data: await saleView(c.env.DB, fresh, c.var.auth.shop, c.var.deps.now()),
    });
  });

  r.get('/sales', async (c) => {
    const { auth, deps } = c.var;
    const day = c.req.query('day') ?? nairobiDate(deps.now());
    if (!isValidDate(day)) throw new ApiError(400, 'validation_error', 'day must be YYYY-MM-DD.', 'day');
    const status = c.req.query('status');
    const where = ['s.shop_id = ?', 's.day = ?'];
    const args: unknown[] = [auth.shop.id, day];
    if (status) {
      const list = status.split(',').filter((x) => STATUSES.includes(x));
      if (list.length === 0) throw new ApiError(400, 'validation_error', 'Unknown status.', 'status');
      where.push(`s.status IN (${list.map(() => '?').join(',')})`);
      args.push(...list);
    }
    const attendant = c.req.query('attendant');
    if (auth.user.role !== 'owner') {
      where.push('s.attendant_id = ?');
      args.push(auth.user.id);
    } else if (attendant) {
      where.push('s.attendant_id = ?');
      args.push(attendant);
    }
    const rows = await c.env.DB.prepare(
      `SELECT s.id, s.ref, s.amount, s.phone_masked, s.status, s.confirming, s.created_at, s.flags, u.name AS attendant_name
       FROM sales s JOIN users u ON u.id = s.attendant_id WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC LIMIT 300`,
    )
      .bind(...args)
      .all<{
        id: string;
        ref: string;
        amount: number;
        phone_masked: string;
        status: string;
        confirming: number;
        created_at: number;
        flags: string;
        attendant_name: string;
      }>();
    return c.json({
      data: rows.results.map((s) => ({
        id: s.id,
        ref: s.ref,
        amount: s.amount,
        phone_masked: s.phone_masked,
        status: s.status,
        confirming: s.confirming === 1,
        created_at: new Date(s.created_at).toISOString(),
        attendant_name: s.attendant_name,
      })),
    });
  });

  r.post('/sales/:id/retry', async (c) => {
    const body = await readJson(c.req.raw);
    const sale = await loadVisibleSale(c, c.req.param('id'));
    const next = await retrySale(saleCtx(c), c.var.auth, sale, clientKey(body, 'retry_key'));
    return c.json({
      data: await saleView(c.env.DB, next, c.var.auth.shop, c.var.deps.now()),
    });
  });

  /** "Retry now" for a sale whose request the gateway has not clearly answered. Same request, same key. */
  r.post('/sales/:id/resend', async (c) => {
    const sale = await loadVisibleSale(c, c.req.param('id'));
    const next = await resendNow(saleCtx(c), sale);
    return c.json({
      data: await saleView(c.env.DB, next, c.var.auth.shop, c.var.deps.now()),
    });
  });

  r.post('/sales/:id/void', async (c) => {
    const body = await readJson(c.req.raw);
    const sale = await loadVisibleSale(c, c.req.param('id'));
    const reason = str(body, 'reason', { optional: true, max: 120 });
    const next = await voidSale(saleCtx(c), c.var.auth, sale, reason);
    return c.json({
      data: await saleView(c.env.DB, next, c.var.auth.shop, c.var.deps.now()),
    });
  });

  r.post('/sales/:id/manual', async (c) => {
    const body = await readJson(c.req.raw);
    const sale = await loadVisibleSale(c, c.req.param('id'));
    const reason = str(body, 'reason', { min: 3, max: 120 });
    const next = await markManual(saleCtx(c), c.var.auth, sale, reason, body.ack_pending === true);
    return c.json({
      data: await saleView(c.env.DB, next, c.var.auth.shop, c.var.deps.now()),
    });
  });

  // Saved customers (opt-in). Only masked numbers ever leave the server.
  r.get('/customers', async (c) => {
    const rows = await c.env.DB.prepare(
      'SELECT id, phone_masked, last_used_at FROM saved_customers WHERE shop_id = ? ORDER BY last_used_at DESC LIMIT 8',
    )
      .bind(c.var.auth.shop.id)
      .all<{ id: string; phone_masked: string; last_used_at: number }>();
    return c.json({
      data: rows.results.map((r) => ({
        id: r.id,
        phone_masked: r.phone_masked,
        last_used_at: new Date(r.last_used_at).toISOString(),
      })),
    });
  });

  r.delete('/customers/:id', async (c) => {
    const { auth, deps } = c.var;
    const db = c.env.DB;
    const id = c.req.param('id');
    const now = deps.now();
    const res = await db.batch([
      db.prepare('DELETE FROM saved_customers WHERE id = ? AND shop_id = ?').bind(id, auth.shop.id),
      auditStmt(db, now, {
        shopId: auth.shop.id,
        actorId: auth.user.id,
        action: 'customer_deleted',
        subject: id,
        ipHash: c.var.ipHash,
      }),
    ]);
    if ((res[0]?.meta.changes ?? 0) === 0) throw new ApiError(404, 'not_found', 'No such saved customer.');
    return c.json({ data: { deleted: true } });
  });

  /** "Forget this number" at the point of sale: deletes the saved copy, if there is one. */
  r.post('/customers/forget', async (c) => {
    const body = await readJson(c.req.raw);
    const { auth, cfg, deps } = c.var;
    const db = c.env.DB;
    const phone = normalisePhone(typeof body.phone === 'string' ? body.phone : '');
    if (!phone) throw new ApiError(422, 'validation_error', 'Enter the number to forget.', 'phone');
    const hash = await hashPhone(cfg.dataSecret, phone);
    const now = deps.now();
    const res = await db.batch([
      db.prepare('DELETE FROM saved_customers WHERE shop_id = ? AND phone_hash = ?').bind(auth.shop.id, hash),
      // Also drop the short-lived encrypted copy on this attendant's unfinished sales for that number.
      db
        .prepare(
          "UPDATE sales SET phone_enc = NULL WHERE shop_id = ? AND phone_hash = ? AND status NOT IN ('requesting', 'pending')",
        )
        .bind(auth.shop.id, hash),
      auditStmt(db, now, {
        shopId: auth.shop.id,
        actorId: auth.user.id,
        action: 'customer_forgotten',
        ipHash: c.var.ipHash,
      }),
    ]);
    return c.json({ data: { deleted: (res[0]?.meta.changes ?? 0) > 0 } });
  });

  return r;
}
