import { env } from 'cloudflare:workers';
import { buildApp } from '../worker/app';
import type { Env } from '../worker/env';
import { hashPin } from '../worker/lib/pin';
import { createStubGateway, type StubOptions } from '../stub/gateway';
import type { GatewayClient } from '../worker/gateway/types';

/** 2026-11-28 12:00 in Nairobi (09:00 UTC). */
export const NOON = Date.parse('2026-11-28T09:00:00Z');
export const TODAY = '2026-11-28';

let shopSeq = 0;

export interface TestShop {
  shopId: string;
  owner: { id: string; pin: string };
  a1: { id: string; pin: string };
  a2: { id: string; pin: string };
}

/** A fresh shop with an owner and two attendants, so tests never share sales or counters. */
export async function createShop(opts: { max?: number; confirmAbove?: number } = {}): Promise<TestShop> {
  shopSeq++;
  const tag = `${Date.now().toString(36)}${shopSeq}${Math.random().toString(36).slice(2, 6)}`;
  const shopId = `shop_t${tag}`;
  const db = env.DB;
  const pepper = env.PIN_PEPPER!;
  const users = [
    { id: `usr_o${tag}`, name: 'Owner', role: 'owner', pin: '482913' },
    { id: `usr_a${tag}`, name: 'Achieng', role: 'attendant', pin: '739204' },
    { id: `usr_b${tag}`, name: 'Brian', role: 'attendant', pin: '615830' },
  ];
  const stmts = [
    db
      .prepare(
        "INSERT INTO shops (id, name, fallback_kind, fallback_number, max_sale_kes, confirm_above_kes, created_at) VALUES (?, ?, 'till', '123456', ?, ?, ?)",
      )
      .bind(shopId, `Test Kiosk ${tag}`, opts.max ?? 50000, opts.confirmAbove ?? 5000, NOON),
  ];
  for (const u of users) {
    const h = await hashPin(pepper, u.pin, 1000); // fewer iterations keep the suite fast; verify reads the stored count
    stmts.push(
      db
        .prepare(
          'INSERT INTO users (id, shop_id, name, role, pin_hash, pin_salt, pin_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(u.id, shopId, u.name, u.role, h.hash, h.salt, h.iterations, NOON),
    );
  }
  await db.batch(stmts);
  return {
    shopId,
    owner: { id: users[0]!.id, pin: users[0]!.pin },
    a1: { id: users[1]!.id, pin: users[1]!.pin },
    a2: { id: users[2]!.id, pin: users[2]!.pin },
  };
}

export interface Harness {
  clock: { now: number };
  advance(ms: number): void;
  stub: ReturnType<typeof createStubGateway>;
  app: ReturnType<typeof buildApp>;
  env: Env;
  client(ip?: string): Client;
}

export function harness(
  opts: {
    env?: Partial<Env>;
    stub?: StubOptions;
    gateway?: GatewayClient;
    start?: number;
  } = {},
): Harness {
  const clock = { now: opts.start ?? NOON };
  const stub = createStubGateway({ now: () => clock.now, ...opts.stub });
  const gw = opts.gateway ?? stub.client;
  const app = buildApp({ gateway: () => gw, now: () => clock.now });
  const e = { ...env, ...opts.env } as Env;
  const h: Harness = {
    clock,
    advance: (ms) => {
      clock.now += ms;
    },
    stub,
    app,
    env: e,
    client: (ip = '203.0.113.10') => new Client(h, ip),
  };
  return h;
}

export class Client {
  cookies = new Map<string, string>();
  csrf = '';
  constructor(
    private h: Harness,
    private ip: string,
  ) {}

  async raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const hdrs: Record<string, string> = {
      'CF-Connecting-IP': this.ip,
      ...headers,
    };
    if (this.cookies.size) hdrs.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) hdrs['Content-Type'] = 'application/json';
    if (method !== 'GET' && this.csrf && !('X-CSRF-Token' in headers)) hdrs['X-CSRF-Token'] = this.csrf;
    const res = await this.h.app.request(
      `http://kiosk.test${path}`,
      {
        method,
        headers: hdrs,
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      this.h.env,
    );
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair!.indexOf('=');
      const k = pair!.slice(0, i);
      const v = pair!.slice(i + 1);
      if (v === '' || /Max-Age=0/i.test(sc)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    return res;
  }

  async json<T = any>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: T; res: Response }> {
    const res = await this.raw(method, path, body, headers);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, res };
  }

  get = (path: string, headers?: Record<string, string>) => this.json('GET', path, undefined, headers);
  post = (path: string, body: unknown = {}, headers?: Record<string, string>) => this.json('POST', path, body, headers);

  async login(userId: string, pin: string) {
    const r = await this.post('/api/auth/login', { user_id: userId, pin });
    if (r.status === 200) this.csrf = r.body.data.csrf;
    return r;
  }
}

export function key(n: number | string = Math.random().toString(36).slice(2)): string {
  return `key-${String(n).padStart(4, '0')}-${crypto.randomUUID()}`;
}

/** Inserts a sale directly, for insights tests. */
export async function insertSale(
  shopId: string,
  attendantId: string,
  s: {
    amount: number;
    status: string;
    at: number;
    day: string;
    flags?: string[];
    ref?: string;
    receipt?: string;
    manualReason?: string;
  },
): Promise<string> {
  const id = `sale_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  await env.DB.prepare(
    `INSERT INTO sales (id, shop_id, ref, attendant_id, amount, phone_hash, phone_masked, client_key, request_hash, status, flags, receipt, manual_reason, day, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'h', '07** *** 111', ?, 'x', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      shopId,
      s.ref ?? `K-${id.slice(-6)}`,
      attendantId,
      s.amount,
      crypto.randomUUID(),
      s.status,
      JSON.stringify(s.flags ?? []),
      s.receipt ?? null,
      s.manualReason ?? null,
      s.day,
      s.at,
      s.at,
    )
    .run();
  return id;
}
