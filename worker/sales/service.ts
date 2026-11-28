import { checkAmount } from '../../shared/money';
import { maskPhone, normalisePhone } from '../../shared/phone';
import { nairobiDate } from '../../shared/time';
import type { Config } from '../env';
import type { GatewayClient, GatewayResponse } from '../gateway/types';
import { auditStmt } from '../lib/audit';
import { canonicalJson, decryptText, encryptText, hashPhone, randomId, sha256Hex } from '../lib/crypto';
import { ApiError } from '../lib/http';
import { countSince, hitStmt, LIMITS } from '../lib/ratelimit';
import type { Auth, ShopRow } from '../types';
import {
  allowedActions,
  attemptFromResponse,
  FINAL,
  MANUAL_ALLOWED,
  mergeFlags,
  needsAttention,
  nextSaleStatus,
  nextSaleStatusFromEarlier,
  RETRYABLE,
  VOIDABLE,
  type AttemptPatch,
  type AttemptStatus,
  type SaleStatus,
} from './state';

export interface SaleRow {
  id: string;
  shop_id: string;
  ref: string;
  attendant_id: string;
  amount: number;
  phone_hash: string;
  phone_masked: string;
  phone_enc: string | null;
  client_key: string;
  request_hash: string;
  status: SaleStatus;
  confirming: number;
  reason: string | null;
  receipt: string | null;
  flags: string;
  current_attempt: number;
  version: number;
  manual_reason: string | null;
  closed_by: string | null;
  day: string;
  created_at: number;
  updated_at: number;
  settled_at: number | null;
}

export interface AttemptRow {
  id: string;
  sale_id: string;
  n: number;
  idempotency_key: string;
  client_key: string;
  reference: string;
  scenario: string | null;
  gateway_payment_id: string | null;
  status: AttemptStatus;
  confirming: number;
  result_code: number | null;
  result_desc: string | null;
  reason: string | null;
  receipt: string | null;
  flags: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  last_checked_at: number;
  send_failures: number;
}

export interface SaleCtx {
  db: D1Database;
  cfg: Config;
  gateway: GatewayClient;
  now: () => number;
  ipHash: string;
}

/** How often a status poll may ask the gateway about one attempt (the gateway suggests about once a second). */
export const POLL_MIN_INTERVAL_MS = 1000;
/** After the deadline, ask the gateway to run its STK Query now (it limits this to once per 5 s). */
const REFRESH_AFTER_DEADLINE_MS = 3000;

/** The gateway's own payment window (`payment_timeout_seconds` in its /v1/config): a prompt lives for this long. */
export const GATEWAY_WINDOW_MS = 90_000;
/** Extra time on top of the gateway's window before an unanswered create is given up (see docs/DECISIONS.md). */
export const UNREACHABLE_MARGIN_MS = 30_000;
/**
 * How long a create request that gets no clear answer is retried, counted from when the sale was stored. After this
 * the sale moves to `needs_review` and nothing is sent again.
 */
export const UNREACHABLE_GIVE_UP_MS = GATEWAY_WINDOW_MS + UNREACHABLE_MARGIN_MS;

/**
 * Minimum wait before the next re-send of an unanswered create, by how many unclear answers in a row there have
 * been: 2 s, 4 s, 8 s, then every 15 s. "Retry now" skips the wait; the re-send is the same request either way.
 */
export function resendBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(2000 * 2 ** (failures - 1), 15_000);
}

const parseFlags = (s: string): string[] => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

export async function getSale(db: D1Database, shopId: string, id: string): Promise<SaleRow | null> {
  return db.prepare('SELECT * FROM sales WHERE id = ? AND shop_id = ?').bind(id, shopId).first<SaleRow>();
}

async function getAttempt(db: D1Database, saleId: string, n: number): Promise<AttemptRow | null> {
  return db.prepare('SELECT * FROM payment_attempts WHERE sale_id = ? AND n = ?').bind(saleId, n).first<AttemptRow>();
}

export async function isDayClosed(db: D1Database, shopId: string, day: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT id FROM day_closes WHERE shop_id = ? AND day = ? AND reopened_at IS NULL LIMIT 1')
    .bind(shopId, day)
    .first();
  return row !== null;
}

export interface CreateSaleInput {
  client_key: string;
  phone?: string;
  customer_id?: string;
  amount: unknown;
  save_customer?: boolean;
  customer_consent?: boolean;
  confirmed_large?: boolean;
  scenario?: string;
}

/**
 * Creates a sale and its first payment request. The sale, the attempt and its gateway Idempotency-Key are written
 * to D1 before the gateway is called, so a double tap, a reload or a retried request with the same client_key can
 * never send a second prompt: it finds the stored sale instead.
 */
export async function createSale(
  ctx: SaleCtx,
  auth: Auth,
  input: CreateSaleInput,
): Promise<{ sale: SaleRow; created: boolean }> {
  const { db, cfg } = ctx;
  const shop = auth.shop;
  const amountCheck = checkAmount(input.amount, shop.max_sale_kes, shop.confirm_above_kes);
  if (!amountCheck.ok) {
    const msg =
      amountCheck.reason === 'too_large'
        ? `The most this shop takes in one sale is KES ${shop.max_sale_kes.toLocaleString('en-KE')}.`
        : 'Enter a whole number of shillings, at least 1.';
    throw new ApiError(422, 'validation_error', msg, 'amount');
  }
  const amount = amountCheck.amount;

  let phone: string | null;
  let customerId: string | null = null;
  if (input.customer_id) {
    const cust = await db
      .prepare('SELECT id, phone_enc FROM saved_customers WHERE id = ? AND shop_id = ?')
      .bind(input.customer_id, shop.id)
      .first<{ id: string; phone_enc: string }>();
    if (!cust) throw new ApiError(422, 'validation_error', 'That saved customer no longer exists.', 'customer_id');
    phone = await decryptText(cfg.dataSecret, cust.phone_enc, `customer:${cust.id}`);
    customerId = cust.id;
  } else {
    phone = normalisePhone(input.phone ?? '');
    if (!phone)
      throw new ApiError(
        422,
        'validation_error',
        'Enter a Safaricom number: 07XXXXXXXX, 01XXXXXXXX or 2547XXXXXXXX.',
        'phone',
      );
  }
  let scenario: string | null = null;
  if (input.scenario) {
    if (!cfg.demoMode || cfg.gatewayKind !== 'mock')
      throw new ApiError(422, 'validation_error', 'Scenarios are only available in demo mode.', 'scenario');
    scenario = input.scenario;
  }
  const phoneHash = await hashPhone(cfg.dataSecret, phone);
  const requestHash = await sha256Hex(canonicalJson({ amount, phoneHash, scenario }));

  const existing = await db
    .prepare('SELECT * FROM sales WHERE shop_id = ? AND client_key = ?')
    .bind(shop.id, input.client_key)
    .first<SaleRow>();
  if (existing) return replay(ctx, existing, requestHash);

  if (amountCheck.needsConfirm && input.confirmed_large !== true) {
    throw new ApiError(
      422,
      'confirm_required',
      `Amounts over KES ${shop.confirm_above_kes.toLocaleString('en-KE')} need a confirm step.`,
      'amount',
    );
  }
  const now = ctx.now();
  const day = nairobiDate(now);
  if (await isDayClosed(db, shop.id, day))
    throw new ApiError(409, 'day_closed', 'Today has been closed. The owner can reopen it.');
  await assertSaleRate(ctx, shop.id, auth.user.id, phoneHash);

  const saleId = randomId('sale');
  const attemptId = randomId('att');
  const idemKey = crypto.randomUUID();
  const phoneEnc = await encryptText(cfg.dataSecret, phone, `sale:${saleId}`);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO sales (id, shop_id, ref, attendant_id, amount, phone_hash, phone_masked, phone_enc, client_key, request_hash,
           status, day, created_at, updated_at)
         SELECT ?, id, 'K-' || printf('%04d', next_ref), ?, ?, ?, ?, ?, ?, ?, 'requesting', ?, ?, ? FROM shops WHERE id = ?`,
      )
      .bind(
        saleId,
        auth.user.id,
        amount,
        phoneHash,
        maskPhone(phone),
        phoneEnc,
        input.client_key,
        requestHash,
        day,
        now,
        now,
        shop.id,
      ),
    db.prepare('UPDATE shops SET next_ref = next_ref + 1 WHERE id = ?').bind(shop.id),
    db
      .prepare(
        `INSERT INTO payment_attempts (id, sale_id, n, idempotency_key, client_key, reference, scenario, status, created_at, updated_at)
         SELECT ?, id, 1, ?, ?, ref, ?, 'requesting', ?, ? FROM sales WHERE id = ?`,
      )
      .bind(attemptId, idemKey, input.client_key, scenario, now, now, saleId),
    hitStmt(db, `sale-user:${auth.user.id}`, now),
    hitStmt(db, `sale-phone:${shop.id}:${phoneHash}`, now),
    auditStmt(db, now, {
      shopId: shop.id,
      actorId: auth.user.id,
      action: 'sale_created',
      subject: saleId,
      detail: { amount, ...(scenario ? { scenario } : {}) },
      ipHash: ctx.ipHash,
    }),
  ];
  if (customerId) {
    stmts.push(db.prepare('UPDATE saved_customers SET last_used_at = ? WHERE id = ?').bind(now, customerId));
  } else if (input.save_customer) {
    if (input.customer_consent !== true) {
      throw new ApiError(
        422,
        'consent_required',
        'Tick that the customer agreed before saving their number.',
        'customer_consent',
      );
    }
    const custId = randomId('cus');
    stmts.push(
      db
        .prepare(
          `INSERT INTO saved_customers (id, shop_id, phone_hash, phone_masked, phone_enc, consent_by, consent_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (shop_id, phone_hash) DO UPDATE SET last_used_at = excluded.last_used_at`,
        )
        .bind(
          custId,
          shop.id,
          phoneHash,
          maskPhone(phone),
          await encryptText(cfg.dataSecret, phone, `customer:${custId}`),
          auth.user.id,
          now,
          now,
        ),
      auditStmt(db, now, {
        shopId: shop.id,
        actorId: auth.user.id,
        action: 'customer_saved',
        subject: custId,
        detail: { consent: true },
      }),
    );
  }
  try {
    await db.batch(stmts);
  } catch (e) {
    // Lost a race with the same client_key: the other request's sale stands.
    const raced = await db
      .prepare('SELECT * FROM sales WHERE shop_id = ? AND client_key = ?')
      .bind(shop.id, input.client_key)
      .first<SaleRow>();
    if (raced) return replay(ctx, raced, requestHash);
    throw e;
  }
  const sale = (await getSale(db, shop.id, saleId))!;
  const attempt = (await getAttempt(db, saleId, 1))!;
  await sendCreate(ctx, sale, attempt, phone);
  return { sale: (await getSale(db, shop.id, saleId))!, created: true };
}

async function replay(ctx: SaleCtx, sale: SaleRow, requestHash: string): Promise<{ sale: SaleRow; created: boolean }> {
  if (sale.request_hash !== requestHash) {
    throw new ApiError(
      409,
      'idempotency_conflict',
      'This sale was already sent with a different number or amount. Start a new sale.',
    );
  }
  return { sale: await progressSale(ctx, sale), created: false };
}

async function assertSaleRate(ctx: SaleCtx, shopId: string, userId: string, phoneHash: string): Promise<void> {
  const now = ctx.now();
  const u = LIMITS.salesPerUser;
  const p = LIMITS.salesPerPhone;
  const [byUser, byPhone] = await Promise.all([
    countSince(ctx.db, `sale-user:${userId}`, now - u.windowMs),
    countSince(ctx.db, `sale-phone:${shopId}:${phoneHash}`, now - p.windowMs),
  ]);
  if (byUser.count >= u.max) {
    const ra = Math.ceil(((byUser.oldest ?? now) + u.windowMs - now) / 1000);
    throw new ApiError(
      429,
      'rate_limited',
      'Too many sales in a short time. Wait a few minutes.',
      undefined,
      Math.max(1, ra),
    );
  }
  if (byPhone.count >= p.max) {
    const ra = Math.ceil(((byPhone.oldest ?? now) + p.windowMs - now) / 1000);
    throw new ApiError(
      429,
      'rate_limited',
      'Too many payment requests to this number. Wait a few minutes or use the till.',
      undefined,
      Math.max(1, ra),
    );
  }
}

function createBody(sale: SaleRow, attempt: AttemptRow, phone: string) {
  return {
    amount: sale.amount,
    phone,
    reference: attempt.reference,
    description: `Sale ${sale.ref}`,
    ...(attempt.scenario ? { scenario: attempt.scenario } : {}),
  };
}

/** Sends (or re-sends, with the same Idempotency-Key and body) the create request for an attempt. */
async function sendCreate(ctx: SaleCtx, sale: SaleRow, attempt: AttemptRow, phone: string): Promise<void> {
  await ctx.db
    .prepare('UPDATE payment_attempts SET last_checked_at = ? WHERE id = ?')
    .bind(ctx.now(), attempt.id)
    .run();
  const res = await ctx.gateway.createPayment(createBody(sale, attempt, phone), attempt.idempotency_key);
  if (res.kind === 'unavailable') await noteUnclearAnswer(ctx, attempt.id);
  await applyResponse(ctx, sale.id, attempt.id, res);
}

/** Records that a create request got no clear answer, for the back-off. The outcome is unknown, never a failure. */
async function noteUnclearAnswer(ctx: SaleCtx, attemptId: string): Promise<void> {
  await ctx.db
    .prepare('UPDATE payment_attempts SET send_failures = send_failures + 1, last_checked_at = ? WHERE id = ?')
    .bind(ctx.now(), attemptId)
    .run();
}

/**
 * The create request got no clear answer for the whole window plus margin. We cannot know whether a prompt was sent,
 * so the sale needs a person; it is never shown as failed or as not charged. Nothing is re-sent after this, so a new
 * prompt cannot appear after the attendant has been told to check.
 */
async function giveUpOnCreate(ctx: SaleCtx, sale: SaleRow, attempt: AttemptRow): Promise<void> {
  const { db } = ctx;
  const now = ctx.now();
  const flags = mergeFlags(parseFlags(sale.flags), ['gateway_unreachable']);
  const moved = await db
    .prepare(
      `UPDATE sales SET status = 'needs_review', confirming = 0, flags = ?, reason = 'gateway_unreachable',
         phone_enc = NULL, settled_at = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ? AND status = 'requesting'`,
    )
    .bind(JSON.stringify(flags), now, now, sale.id, sale.version)
    .run();
  if (moved.meta.changes === 0) return; // an answer or an attendant action got there first
  await db.batch([
    db
      .prepare(
        `UPDATE payment_attempts SET status = 'needs_review', reason = 'gateway_unreachable', flags = ?, updated_at = ?
         WHERE id = ? AND status = 'requesting' AND gateway_payment_id IS NULL`,
      )
      .bind(JSON.stringify(['gateway_unreachable']), now, attempt.id),
    auditStmt(db, now, {
      shopId: sale.shop_id,
      actorId: null,
      action: 'sale_status',
      subject: sale.id,
      detail: {
        from: 'requesting',
        to: 'needs_review',
        attempt: attempt.n,
        reason: 'gateway_unreachable',
        unclear_answers: attempt.send_failures,
        flags: ['gateway_unreachable'],
      },
    }),
  ]);
}

/**
 * Applies a gateway answer to an attempt and its sale. Safe to call repeatedly with the same answer.
 */
export async function applyResponse(
  ctx: SaleCtx,
  saleId: string,
  attemptId: string,
  res: GatewayResponse,
): Promise<void> {
  const patch = attemptFromResponse(res);
  if (!patch) return; // No usable answer: the outcome is unknown, so nothing changes. The next poll asks again.
  await applyPatch(ctx, saleId, attemptId, patch);
}

async function applyPatch(
  ctx: SaleCtx,
  saleId: string,
  attemptId: string,
  patch: AttemptPatch,
  tries = 0,
): Promise<void> {
  const { db } = ctx;
  const now = ctx.now();
  const attempt = await db.prepare('SELECT * FROM payment_attempts WHERE id = ?').bind(attemptId).first<AttemptRow>();
  const sale = await db.prepare('SELECT * FROM sales WHERE id = ?').bind(saleId).first<SaleRow>();
  if (!attempt || !sale) return;
  // A settled gateway payment does not go back to pending; ignore a stale answer that says otherwise.
  if (attempt.status !== 'requesting' && attempt.status !== 'pending' && patch.status === 'pending') return;
  if (attempt.status === 'succeeded' && patch.status !== 'succeeded') return;

  const attemptChanged = attempt.status !== patch.status;
  const isCurrent = attempt.n === sale.current_attempt;
  const change = isCurrent
    ? nextSaleStatus(sale.status, patch.status)
    : attemptChanged
      ? nextSaleStatusFromEarlier(sale.status, patch.status)
      : { status: sale.status, addFlags: [] };
  const flags = mergeFlags(parseFlags(sale.flags), patch.flags, change.addFlags);
  const confirming = isCurrent && change.status === 'pending' && patch.confirming ? 1 : 0;
  const receipt =
    change.status === 'succeeded' ? (patch.receipt ?? sale.receipt) : sale.status === 'succeeded' ? sale.receipt : null;
  const statusChanged = change.status !== sale.status;
  const settled =
    statusChanged && change.status !== 'requesting' && change.status !== 'pending' ? now : sale.settled_at;
  const reason = isCurrent ? (patch.reason ?? (change.status === 'failed' ? 'mpesa_failed' : null)) : sale.reason;
  const keepPhone = !(FINAL as readonly string[]).includes(change.status);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE payment_attempts SET status = ?, confirming = ?, gateway_payment_id = COALESCE(?, gateway_payment_id), result_code = ?,
           result_desc = ?, reason = ?, receipt = ?, flags = ?, expires_at = COALESCE(?, expires_at), updated_at = ? WHERE id = ?`,
      )
      .bind(
        patch.status,
        patch.confirming ? 1 : 0,
        patch.gatewayPaymentId,
        patch.resultCode,
        patch.resultDesc,
        patch.reason,
        patch.receipt,
        JSON.stringify(patch.flags),
        patch.expiresAt,
        now,
        attempt.id,
      ),
    db
      .prepare(
        `UPDATE sales SET status = ?, confirming = ?, receipt = ?, flags = ?, reason = ?, settled_at = ?,
           phone_enc = CASE WHEN ? THEN phone_enc ELSE NULL END, version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .bind(
        change.status,
        confirming,
        receipt,
        JSON.stringify(flags),
        reason,
        settled,
        keepPhone ? 1 : 0,
        now,
        sale.id,
        sale.version,
      ),
  ];
  if (statusChanged || (attemptChanged && !isCurrent)) {
    stmts.push(
      auditStmt(db, now, {
        shopId: sale.shop_id,
        actorId: null,
        action: 'sale_status',
        subject: sale.id,
        detail: {
          from: sale.status,
          to: change.status,
          attempt: attempt.n,
          gateway_status: patch.status,
          ...(change.addFlags.length ? { flags: change.addFlags } : {}),
        },
      }),
    );
  }
  const results = await db.batch(stmts);
  if ((results[1]?.meta.changes ?? 0) === 0 && tries < 2) {
    // The sale changed under us (another poll, the cron job or an attendant action). Recompute from fresh rows.
    await applyPatch(ctx, saleId, attemptId, patch, tries + 1);
  }
}

/**
 * Brings a sale up to date with the gateway if its current request is still open. Called by status polls (at most
 * once a second per attempt) and by the cron job.
 */
export async function progressSale(
  ctx: SaleCtx,
  sale: SaleRow,
  minIntervalMs = POLL_MIN_INTERVAL_MS,
  opts: { skipBackoff?: boolean } = {},
): Promise<SaleRow> {
  const attempt = await getAttempt(ctx.db, sale.id, sale.current_attempt);
  if (attempt) await progressAttempt(ctx, sale, attempt, minIntervalMs, opts);
  return (await getSale(ctx.db, sale.shop_id, sale.id)) ?? sale;
}

export async function progressAttempt(
  ctx: SaleCtx,
  sale: SaleRow,
  attempt: AttemptRow,
  minIntervalMs: number,
  opts: { skipBackoff?: boolean } = {},
): Promise<void> {
  const open = attempt.status === 'requesting' || attempt.status === 'pending';
  const lateCheck = attempt.status === 'timed_out'; // a late success can still turn up at the gateway
  if (!open && !lateCheck) return;
  const now = ctx.now();
  const unanswered = attempt.status === 'requesting' || !attempt.gateway_payment_id;
  let waitMs = minIntervalMs;
  if (unanswered) {
    // Only a sale that is still `requesting` may have its create re-sent. After the attendant cancelled it, or after
    // it needs a person to check, a re-send could put a new prompt on the customer's phone that nobody expects.
    if (sale.status !== 'requesting') return;
    if (now - attempt.created_at >= UNREACHABLE_GIVE_UP_MS) {
      await giveUpOnCreate(ctx, sale, attempt);
      return;
    }
    if (!opts.skipBackoff) waitMs = Math.max(waitMs, resendBackoffMs(attempt.send_failures));
  }
  // Claim the check so concurrent polls do not all call the gateway.
  const claim = await ctx.db
    .prepare(
      'UPDATE payment_attempts SET last_checked_at = ? WHERE id = ? AND last_checked_at = ? AND ? - last_checked_at >= ?',
    )
    .bind(now, attempt.id, attempt.last_checked_at, now, waitMs)
    .run();
  if (claim.meta.changes === 0) return;
  if (attempt.status === 'requesting' || !attempt.gateway_payment_id) {
    // The create request's outcome is unknown. Re-send it with the same Idempotency-Key and body: the gateway
    // returns the existing payment if it has one, and creates it otherwise. Never a second prompt.
    if (!sale.phone_enc) return;
    const phone = await decryptText(ctx.cfg.dataSecret, sale.phone_enc, `sale:${sale.id}`);
    const res = await ctx.gateway.createPayment(createBody(sale, attempt, phone), attempt.idempotency_key);
    // A 429 on a re-send says nothing about the original request, which may have created the payment.
    if (res.kind === 'rate_limited') return;
    if (res.kind === 'unavailable') await noteUnclearAnswer(ctx, attempt.id);
    await applyResponse(ctx, sale.id, attempt.id, res);
    return;
  }
  const pastDeadline = attempt.expires_at !== null && now > attempt.expires_at + REFRESH_AFTER_DEADLINE_MS;
  const res =
    attempt.status === 'pending' && pastDeadline
      ? await ctx.gateway.refreshPayment(attempt.gateway_payment_id)
      : await ctx.gateway.getPayment(attempt.gateway_payment_id);
  if (res.kind === 'rate_limited' || res.kind === 'rejected') return; // keep the last known state
  await applyResponse(ctx, sale.id, attempt.id, res);
}

/** Retry: a NEW payment request (new Idempotency-Key, reference K-0042-2) for the same customer and amount. */
export async function retrySale(ctx: SaleCtx, auth: Auth, sale: SaleRow, retryKey: string): Promise<SaleRow> {
  const { db, cfg } = ctx;
  const prior = await db
    .prepare('SELECT * FROM payment_attempts WHERE sale_id = ? AND client_key = ?')
    .bind(sale.id, retryKey)
    .first<AttemptRow>();
  if (prior) return progressSale(ctx, sale);
  if (!RETRYABLE.includes(sale.status)) {
    throw new ApiError(409, 'not_retryable', retryRefusal(sale.status));
  }
  if (await isDayClosed(db, sale.shop_id, sale.day))
    throw new ApiError(409, 'day_closed', 'That day has been closed. Start a new sale.');
  if (!sale.phone_enc)
    throw new ApiError(409, 'number_forgotten', 'The number for this sale is no longer kept. Start a new sale.');
  await assertSaleRate(ctx, sale.shop_id, auth.user.id, sale.phone_hash);
  const now = ctx.now();
  const n = sale.current_attempt + 1;
  const attemptId = randomId('att');
  const findPrior = () =>
    db.prepare('SELECT id FROM payment_attempts WHERE sale_id = ? AND client_key = ?').bind(sale.id, retryKey).first();
  let results: D1Result[];
  try {
    results = await db.batch([
      db
        .prepare(
          `UPDATE sales SET current_attempt = ?, status = 'requesting', confirming = 0, reason = NULL, settled_at = NULL,
           version = version + 1, updated_at = ?
         WHERE id = ? AND current_attempt = ? AND status IN ('failed', 'cancelled', 'timed_out')`,
        )
        .bind(n, now, sale.id, sale.current_attempt),
      db
        .prepare(
          `INSERT INTO payment_attempts (id, sale_id, n, idempotency_key, client_key, reference, scenario, status, created_at, updated_at)
         SELECT ?, s.id, ?, ?, ?, s.ref || '-' || ?, a.scenario, 'requesting', ?, ?
         FROM sales s JOIN payment_attempts a ON a.sale_id = s.id AND a.n = ?
         WHERE s.id = ? AND s.current_attempt = ? AND s.status = 'requesting'`,
        )
        .bind(attemptId, n, crypto.randomUUID(), retryKey, String(n), now, now, sale.current_attempt, sale.id, n),
      hitStmt(db, `sale-user:${auth.user.id}`, now),
      hitStmt(db, `sale-phone:${sale.shop_id}:${sale.phone_hash}`, now),
      auditStmt(db, now, {
        shopId: sale.shop_id,
        actorId: auth.user.id,
        action: 'sale_retry',
        subject: sale.id,
        detail: { attempt: n },
        ipHash: ctx.ipHash,
      }),
    ]);
  } catch (e) {
    // A simultaneous retry with the same key won the race (unique sale_id + client_key); the batch rolled back.
    if (await findPrior()) return progressSale(ctx, (await getSale(db, sale.shop_id, sale.id))!);
    throw e;
  }
  if ((results[1]?.meta.changes ?? 0) === 0) {
    const again = await findPrior();
    const fresh = (await getSale(db, sale.shop_id, sale.id))!;
    if (again) return progressSale(ctx, fresh);
    throw new ApiError(409, 'not_retryable', retryRefusal(fresh.status));
  }
  const fresh = (await getSale(db, sale.shop_id, sale.id))!;
  const attempt = (await getAttempt(db, sale.id, n))!;
  const phone = await decryptText(cfg.dataSecret, fresh.phone_enc!, `sale:${sale.id}`);
  await sendCreate(ctx, fresh, attempt, phone);
  return (await getSale(db, sale.shop_id, sale.id))!;
}

function retryRefusal(status: SaleStatus): string {
  switch (status) {
    case 'requesting':
    case 'pending':
      return 'This sale is still waiting for the customer.';
    case 'succeeded':
      return 'This sale is already paid.';
    case 'needs_review':
      return 'This sale needs a person to check it before anything else is done.';
    default:
      return 'This sale cannot be retried.';
  }
}

export async function voidSale(ctx: SaleCtx, auth: Auth, sale: SaleRow, reason: string): Promise<SaleRow> {
  if (!VOIDABLE.includes(sale.status)) throw new ApiError(409, 'not_voidable', 'This sale can no longer be cancelled.');
  const now = ctx.now();
  const { db } = ctx;
  // Cancelling while the gateway has not answered is allowed, but the request may already have reached it and the
  // customer may have a live prompt. Keep a flag so the sale shows under "Needs attention" and nothing is re-sent.
  const unconfirmed = sale.status === 'requesting';
  const flags = unconfirmed ? mergeFlags(parseFlags(sale.flags), ['void_while_unconfirmed']) : parseFlags(sale.flags);
  const results = await db.batch([
    db
      .prepare(
        `UPDATE sales SET status = 'voided', confirming = 0, closed_by = ?, reason = ?, flags = ?, phone_enc = NULL,
           settled_at = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      )
      .bind(auth.user.id, reason || 'cancelled_by_attendant', JSON.stringify(flags), now, now, sale.id, sale.version),
    auditStmt(db, now, {
      shopId: sale.shop_id,
      actorId: auth.user.id,
      action: 'sale_voided',
      subject: sale.id,
      detail: {
        from: sale.status,
        ...(unconfirmed ? { gateway_answer_unknown: true } : {}),
        ...(reason ? { reason } : {}),
      },
      ipHash: ctx.ipHash,
    }),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0)
    throw new ApiError(409, 'changed', 'The sale changed. Check its status and try again.');
  return (await getSale(db, sale.shop_id, sale.id))!;
}

export async function markManual(
  ctx: SaleCtx,
  auth: Auth,
  sale: SaleRow,
  reason: string,
  ackPending: boolean,
): Promise<SaleRow> {
  if (!MANUAL_ALLOWED.includes(sale.status) || sale.confirming === 1)
    throw new ApiError(409, 'not_allowed', 'This sale cannot be recorded as paid another way.');
  if (sale.status === 'pending' && !ackPending) {
    throw new ApiError(
      422,
      'ack_required',
      "The prompt may still be on the customer's phone. Confirm they will not approve it.",
      'ack_pending',
    );
  }
  if (await isDayClosed(ctx.db, sale.shop_id, sale.day))
    throw new ApiError(409, 'day_closed', 'That day has been closed.');
  const now = ctx.now();
  const { db } = ctx;
  const results = await db.batch([
    db
      .prepare(
        `UPDATE sales SET status = 'manual', confirming = 0, closed_by = ?, manual_reason = ?, phone_enc = NULL, settled_at = ?,
           version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      )
      .bind(auth.user.id, reason, now, now, sale.id, sale.version),
    auditStmt(db, now, {
      shopId: sale.shop_id,
      actorId: auth.user.id,
      action: 'sale_manual',
      subject: sale.id,
      detail: { from: sale.status, amount: sale.amount, reason },
      ipHash: ctx.ipHash,
    }),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0)
    throw new ApiError(409, 'changed', 'The sale changed. Check its status and try again.');
  return (await getSale(db, sale.shop_id, sale.id))!;
}

/**
 * "Retry now": re-sends an unanswered create immediately, skipping the back-off. It is the same request with the same
 * Idempotency-Key, so the gateway returns the existing payment if it made one. It never starts a new payment.
 */
export async function resendNow(ctx: SaleCtx, sale: SaleRow): Promise<SaleRow> {
  if (sale.status !== 'requesting') return progressSale(ctx, sale);
  return progressSale(ctx, sale, 0, { skipBackoff: true });
}

export async function saleView(db: D1Database, sale: SaleRow, shop: ShopRow, now: number) {
  const attempt = await getAttempt(db, sale.id, sale.current_attempt);
  const attendant = await db
    .prepare('SELECT id, name FROM users WHERE id = ?')
    .bind(sale.attendant_id)
    .first<{ id: string; name: string }>();
  const flags = parseFlags(sale.flags);
  return {
    id: sale.id,
    ref: sale.ref,
    amount: sale.amount,
    phone_masked: sale.phone_masked,
    status: sale.status,
    confirming: sale.confirming === 1,
    reason: sale.reason,
    result_desc: attempt?.result_desc ?? null,
    receipt: sale.status === 'succeeded' ? sale.receipt : null,
    flags,
    attention: needsAttention(
      { status: sale.status, flags, created_at: sale.created_at },
      attempt?.expires_at ?? null,
      now,
    ),
    attempt: sale.current_attempt,
    expires_at: attempt?.expires_at ? new Date(attempt.expires_at).toISOString() : null,
    server_now: new Date(now).toISOString(),
    created_at: new Date(sale.created_at).toISOString(),
    settled_at: sale.settled_at ? new Date(sale.settled_at).toISOString() : null,
    day: sale.day,
    attendant: attendant ?? { id: sale.attendant_id, name: 'Unknown' },
    manual_reason: sale.manual_reason,
    actions: allowedActions(sale.status, sale.confirming === 1),
    retry_needs_warning: sale.status === 'timed_out',
    // Set while cancelling needs a warning: the request may have reached the gateway, or a prompt may be open.
    void_warning:
      sale.status === 'requesting'
        ? 'request_may_have_reached_gateway'
        : sale.status === 'pending'
          ? 'prompt_may_be_open'
          : null,
    // While `requesting`: how many answers in a row were unclear, when we last tried, and when we stop trying.
    delivery:
      sale.status === 'requesting' && attempt
        ? {
            unclear_answers: attempt.send_failures,
            last_try_at: attempt.send_failures > 0 ? new Date(attempt.last_checked_at).toISOString() : null,
            give_up_at: new Date(attempt.created_at + UNREACHABLE_GIVE_UP_MS).toISOString(),
          }
        : null,
    fallback:
      shop.fallback_kind && shop.fallback_number
        ? {
            kind: shop.fallback_kind,
            number: shop.fallback_number,
            account: shop.fallback_account,
          }
        : null,
  };
}

export { parseFlags };
