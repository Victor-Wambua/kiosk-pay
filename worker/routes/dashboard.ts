import { Hono } from 'hono';
import { isValidDate, nairobiDate } from '../../shared/time';
import { requireOwner } from '../auth';
import { closeDay, closeView, reopenDay } from '../insights/dayclose';
import { dayInsights, weekInsights } from '../insights/insights';
import { ApiError, readJson, str } from '../lib/http';
import type { AppEnv } from '../types';

function dayParam(v: string | undefined, now: number): string {
  const day = v ?? nairobiDate(now);
  if (!isValidDate(day)) throw new ApiError(400, 'validation_error', 'day must be YYYY-MM-DD.', 'day');
  return day;
}

export function dashboardRoutes() {
  const r = new Hono<AppEnv>();

  /**
   * Shop figures for everyone signed in. The owner also gets per-attendant figures. `scope=mine` narrows to the
   * caller's own sales; an attendant's "needs attention" list only lists their own sales.
   */
  r.get('/insights', async (c) => {
    const { auth, deps } = c.var;
    const now = deps.now();
    const day = dayParam(c.req.query('day'), now);
    const isOwner = auth.user.role === 'owner';
    const mine = c.req.query('scope') === 'mine';
    const attendant = isOwner ? c.req.query('attendant') : undefined;
    const data = await dayInsights(c.env.DB, auth.shop.id, day, now, {
      attendantId: mine ? auth.user.id : attendant,
      perAttendant: isOwner && !mine && !attendant,
      attentionFor: isOwner ? undefined : auth.user.id,
    });
    const close = await closeView(c.env.DB, auth.shop.id, day, now);
    return c.json({ data: { ...data, close } });
  });

  r.get('/insights/week', async (c) => {
    const { auth, deps } = c.var;
    const end = dayParam(c.req.query('end'), deps.now());
    const mine = c.req.query('scope') === 'mine';
    return c.json({
      data: await weekInsights(c.env.DB, auth.shop.id, end, mine ? auth.user.id : undefined),
    });
  });

  r.get('/days/:day/close', async (c) => {
    const { auth, deps } = c.var;
    const day = dayParam(c.req.param('day'), deps.now());
    return c.json({
      data: await closeView(c.env.DB, auth.shop.id, day, deps.now()),
    });
  });

  r.post('/days/:day/close', async (c) => {
    const { auth, deps } = c.var;
    const now = deps.now();
    const day = dayParam(c.req.param('day'), now);
    await closeDay(c.env.DB, auth, day, now, c.var.ipHash);
    return c.json({ data: await closeView(c.env.DB, auth.shop.id, day, now) }, 201);
  });

  r.post('/days/:day/reopen', requireOwner, async (c) => {
    const { auth, deps } = c.var;
    const now = deps.now();
    const day = dayParam(c.req.param('day'), now);
    const body = await readJson(c.req.raw);
    const reason = str(body, 'reason', { min: 3, max: 120 });
    await reopenDay(c.env.DB, auth, day, reason, now, c.var.ipHash);
    return c.json({ data: await closeView(c.env.DB, auth.shop.id, day, now) });
  });

  return r;
}
