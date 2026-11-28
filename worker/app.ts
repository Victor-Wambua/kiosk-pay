import { Hono } from 'hono';
import { loadConfig } from './env';
import { ApiError, errorBody } from './lib/http';
import { sha256Hex } from './lib/crypto';
import { authRoutes } from './routes/auth';
import { saleRoutes } from './routes/sales';
import { dashboardRoutes } from './routes/dashboard';
import { ownerRoutes } from './routes/owner';
import { requireAuth } from './auth';
import type { AppEnv, Deps } from './types';

export function buildApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      if (err.retryAfter) c.header('Retry-After', String(err.retryAfter));
      return c.json(errorBody(err), err.status);
    }
    // Never return internals. Log only the error name and message (no request bodies: they can hold numbers).
    console.error('internal_error', err instanceof Error ? `${err.name}: ${err.message}` : 'unknown');
    return c.json(
      {
        error: {
          code: 'internal_error',
          message: 'Something went wrong. Try again.',
        },
      },
      500,
    );
  });

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such route.' } }, 404));

  app.use('/api/*', async (c, next) => {
    const cfg = loadConfig(c.env);
    c.set('cfg', cfg);
    c.set('deps', deps);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (c.req.path === '/api/health') return next();
    if (cfg.problems.length > 0)
      throw new ApiError(503, 'not_configured', 'This deployment is missing required settings.');
    const ip = c.req.header('CF-Connecting-IP') ?? 'local';
    c.set('ipHash', (await sha256Hex(`${cfg.dataSecret}:ip:${ip}`)).slice(0, 32));
    // Cross-site requests are refused outright (the cookie is also SameSite=Strict).
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('Origin');
      if (origin && origin !== new URL(c.req.url).origin)
        throw new ApiError(403, 'bad_origin', 'Cross-site request refused.');
    }
    await next();
  });

  app.get('/api/health', async (c) => {
    const cfg = c.var.cfg;
    let db = false;
    try {
      db = (await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>())?.ok === 1;
    } catch {
      db = false;
    }
    const ok = db && cfg.problems.length === 0;
    return c.json({ data: { ok, db, configured: cfg.problems.length === 0 } }, ok ? 200 : 503);
  });

  app.route('/api', authRoutes());
  app.use('/api/*', requireAuth);
  app.route('/api', saleRoutes());
  app.route('/api', dashboardRoutes());
  app.route('/api', ownerRoutes());

  return app;
}
