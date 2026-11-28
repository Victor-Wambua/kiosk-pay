import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Config } from './env';
import { auditStmt } from './lib/audit';
import { hmacHex, randomBytes, sha256Hex, timingSafeEqual, toHex } from './lib/crypto';
import { ApiError } from './lib/http';
import { hashPin, isValidPin, verifyPin } from './lib/pin';
import { countSince, hitStmt, LIMITS, lockoutMs } from './lib/ratelimit';
import { DEMO_PINS } from './demo';
import type { AppEnv, Auth, ShopRow, UserRow } from './types';

export const SESSION_COOKIE = 'kp_session';
export const CSRF_COOKIE = 'kp_csrf';
export const SESSION_TTL_MS = 12 * 60 * 60_000;

async function sign(cfg: Config, sid: string): Promise<string> {
  return hmacHex(cfg.sessionSecret, `session:v1:${sid}`);
}

export async function sessionToken(cfg: Config, sid: string): Promise<string> {
  return `${sid}.${await sign(cfg, sid)}`;
}

/** Returns the session id if the token's signature is valid. */
export async function parseToken(cfg: Config, token: string | undefined): Promise<string | null> {
  if (!token) return null;
  const [sid, sig] = token.split('.');
  if (!sid || !sig || !/^[0-9a-f]{48}$/.test(sid)) return null;
  return timingSafeEqual(sig, await sign(cfg, sid)) ? sid : null;
}

function cookieOpts(maxAgeSeconds: number, httpOnly: boolean) {
  return {
    path: '/',
    httpOnly,
    secure: true,
    sameSite: 'Strict' as const,
    maxAge: maxAgeSeconds,
  };
}

export interface LoginResult {
  user: UserRow;
  csrf: string;
}

/** Verifies a PIN for a user, applying the per-user lockout. Does not create a session. */
export async function checkPin(
  c: Context<AppEnv>,
  user: UserRow,
  pin: string,
  purpose: 'login' | 'unlock',
): Promise<void> {
  const { cfg, deps } = c.var;
  const db = c.env.DB;
  const now = deps.now();
  if (user.locked_until > now) {
    const retryAfter = Math.ceil((user.locked_until - now) / 1000);
    throw new ApiError(
      429,
      'locked',
      `Too many wrong PINs. Try again in ${retryAfter} seconds.`,
      undefined,
      retryAfter,
    );
  }
  let ok = false;
  if (user.pin_hash && user.pin_salt && user.pin_iterations) {
    ok = await verifyPin(cfg.pinPepper, pin, {
      hash: user.pin_hash,
      salt: user.pin_salt,
      iterations: user.pin_iterations,
    });
  } else if (cfg.demoMode && DEMO_PINS[user.id]) {
    // Demo seed: no hash yet. Compare with the published demo PIN and store a proper hash on success.
    ok = timingSafeEqual(pin, DEMO_PINS[user.id]!);
    if (ok) {
      const h = await hashPin(cfg.pinPepper, pin);
      await db
        .prepare('UPDATE users SET pin_hash = ?, pin_salt = ?, pin_iterations = ? WHERE id = ? AND pin_hash IS NULL')
        .bind(h.hash, h.salt, h.iterations, user.id)
        .run();
    }
  }
  if (ok) {
    if (user.failed_count !== 0 || user.locked_until !== 0)
      await db.prepare('UPDATE users SET failed_count = 0, locked_until = 0 WHERE id = ?').bind(user.id).run();
    return;
  }
  const failed = user.failed_count + 1;
  const lockMs = lockoutMs(failed);
  const stmts = [
    db
      .prepare('UPDATE users SET failed_count = ?, locked_until = ? WHERE id = ?')
      .bind(failed, lockMs ? now + lockMs : 0, user.id),
    hitStmt(db, `login-fail-ip:${c.var.ipHash}`, now),
    auditStmt(db, now, {
      shopId: user.shop_id,
      actorId: user.id,
      action: lockMs ? 'login_locked' : `${purpose}_failed`,
      subject: user.id,
      detail: {
        failed_count: failed,
        ...(lockMs ? { locked_seconds: lockMs / 1000 } : {}),
      },
      ipHash: c.var.ipHash,
    }),
  ];
  await db.batch(stmts);
  if (lockMs) {
    throw new ApiError(
      429,
      'locked',
      `Too many wrong PINs. Try again in ${lockMs / 1000} seconds.`,
      undefined,
      lockMs / 1000,
    );
  }
  const left = LIMITS.userFailuresBeforeLock - failed;
  throw new ApiError(
    401,
    'wrong_pin',
    `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left before a short lockout.`,
  );
}

export async function assertAddressAllowed(c: Context<AppEnv>): Promise<void> {
  const { windowMs, max } = LIMITS.loginFailuresPerAddress;
  const now = c.var.deps.now();
  const { count, oldest } = await countSince(c.env.DB, `login-fail-ip:${c.var.ipHash}`, now - windowMs);
  if (count >= max) {
    const retryAfter = Math.max(1, Math.ceil(((oldest ?? now) + windowMs - now) / 1000));
    throw new ApiError(
      429,
      'rate_limited',
      'Too many failed sign-ins from this device. Wait and try again.',
      undefined,
      retryAfter,
    );
  }
}

export async function login(c: Context<AppEnv>, userId: string, pin: string): Promise<LoginResult> {
  const db = c.env.DB;
  await assertAddressAllowed(c);
  if (!isValidPin(pin)) throw new ApiError(422, 'validation_error', 'PIN must be 6 digits.', 'pin');
  const user = await db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').bind(userId).first<UserRow>();
  if (!user) {
    await hitStmt(db, `login-fail-ip:${c.var.ipHash}`, c.var.deps.now()).run();
    throw new ApiError(401, 'wrong_pin', 'Wrong name or PIN.');
  }
  await checkPin(c, user, pin, 'login');
  const now = c.var.deps.now();
  const sid = toHex(randomBytes(24));
  const csrf = toHex(randomBytes(24));
  await db.batch([
    db
      .prepare(
        'INSERT INTO sessions (id, user_id, csrf_hash, created_at, expires_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(sid, user.id, await sha256Hex(csrf), now, now + SESSION_TTL_MS, now),
    auditStmt(db, now, {
      shopId: user.shop_id,
      actorId: user.id,
      action: 'login',
      subject: user.id,
      ipHash: c.var.ipHash,
    }),
  ]);
  setCookie(c, SESSION_COOKIE, await sessionToken(c.var.cfg, sid), cookieOpts(SESSION_TTL_MS / 1000, true));
  setCookie(c, CSRF_COOKIE, csrf, cookieOpts(SESSION_TTL_MS / 1000, false));
  return { user, csrf };
}

export function clearCookies(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
  deleteCookie(c, CSRF_COOKIE, { path: '/', secure: true });
}

interface SessionRow {
  id: string;
  user_id: string;
  csrf_hash: string;
  created_at: number;
  expires_at: number;
  last_active_at: number;
  revoked_at: number | null;
}

export interface SessionState {
  auth: Auth;
  locked: boolean;
  csrfHash: string;
}

/** Loads the session from the cookie, or null if there is no valid one. */
export async function loadSession(c: Context<AppEnv>): Promise<SessionState | null> {
  const sid = await parseToken(c.var.cfg, getCookie(c, SESSION_COOKIE));
  if (!sid) return null;
  const db = c.env.DB;
  const s = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sid).first<SessionRow>();
  const now = c.var.deps.now();
  if (!s || s.revoked_at !== null || s.expires_at <= now) return null;
  const user = await db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').bind(s.user_id).first<UserRow>();
  if (!user) return null;
  const shop = await db.prepare('SELECT * FROM shops WHERE id = ?').bind(user.shop_id).first<ShopRow>();
  if (!shop) return null;
  return {
    auth: { sessionId: sid, user, shop },
    locked: now - s.last_active_at > c.var.cfg.idleLockMs,
    csrfHash: s.csrf_hash,
  };
}

/** Paths a locked session may still call. */
const ALLOWED_WHILE_LOCKED = new Set(['/api/auth/unlock', '/api/auth/logout']);

/**
 * Requires a valid, unlocked session. State-changing requests must carry the CSRF token (double submit: the
 * readable kp_csrf cookie is sent back in X-CSRF-Token and checked against the hash stored with the session).
 * Requests marked `X-Background: 1` (status polls) do not count as activity for the inactivity lock.
 */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const state = await loadSession(c);
  if (!state) throw new ApiError(401, 'unauthenticated', 'Please sign in.');
  if (state.locked && !ALLOWED_WHILE_LOCKED.has(c.req.path)) {
    throw new ApiError(423, 'locked_session', 'Locked after inactivity. Enter your PIN to continue.');
  }
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const sent = c.req.header('X-CSRF-Token') ?? '';
    if (!sent || !timingSafeEqual(await sha256Hex(sent), state.csrfHash)) {
      throw new ApiError(403, 'csrf', 'Security check failed. Reload the app and try again.');
    }
  }
  c.set('auth', state.auth);
  if (c.req.header('X-Background') !== '1' && !state.locked) {
    await c.env.DB.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?')
      .bind(c.var.deps.now(), state.auth.sessionId)
      .run();
  }
  await next();
};

export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.var.auth.user.role !== 'owner') throw new ApiError(403, 'forbidden', 'Only the owner can do this.');
  await next();
};
