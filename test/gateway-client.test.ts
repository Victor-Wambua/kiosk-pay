import { describe, expect, it } from 'vitest';
import { httpGateway } from '../worker/gateway/http';

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
  return { fn, calls };
}

const payment = {
  id: 'pay_1',
  reference: 'K-0001',
  amount: 150,
  currency: 'KES',
  phone_masked: '2547****111',
  status: 'pending',
  created_at: '2026-11-28T09:00:00.000Z',
  updated_at: '2026-11-28T09:00:00.000Z',
  expires_at: '2026-11-28T09:01:30.000Z',
  flags: [],
};

describe('gateway HTTP client', () => {
  it('sends the secret key and the Idempotency-Key server-side', async () => {
    const f = fakeFetch(202, { data: payment });
    const gw = httpGateway('https://gw.test', 'sk_test_fake', f.fn);
    const r = await gw.createPayment({ amount: 150, phone: '254712000111', reference: 'K-0001' }, 'idem-key-123456');
    expect(r.kind).toBe('payment');
    const h = f.calls[0]!.init.headers as Record<string, string>;
    expect(f.calls[0]!.url).toBe('https://gw.test/v1/payments');
    expect(h.Authorization).toBe('Bearer sk_test_fake');
    expect(h['Idempotency-Key']).toBe('idem-key-123456');
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({
      amount: 150,
      phone: '254712000111',
      reference: 'K-0001',
    });
  });

  it('maps answers: replay, refusal, rate limit, server error, bad JSON, bad shape, network error', async () => {
    const replay = await httpGateway('https://gw.test', 'k', fakeFetch(200, { data: payment }).fn).getPayment('pay_1');
    expect(replay).toMatchObject({ kind: 'payment', httpStatus: 200 });
    const conflict = await httpGateway(
      'https://gw.test',
      'k',
      fakeFetch(409, { error: { code: 'idempotency_conflict', message: 'x' } }).fn,
    ).getPayment('p');
    expect(conflict).toEqual({
      kind: 'rejected',
      httpStatus: 409,
      code: 'idempotency_conflict',
      message: 'x',
    });
    const limited = await httpGateway(
      'https://gw.test',
      'k',
      fakeFetch(429, { error: { code: 'rate_limited', message: 'slow' } }, { 'Retry-After': '17' }).fn,
    ).getPayment('p');
    expect(limited).toEqual({
      kind: 'rate_limited',
      retryAfterSeconds: 17,
      message: 'slow',
    });
    const down = await httpGateway(
      'https://gw.test',
      'k',
      fakeFetch(500, { error: { code: 'internal_error' } }).fn,
    ).getPayment('p');
    expect(down.kind).toBe('unavailable');
    const html = await httpGateway('https://gw.test', 'k', fakeFetch(502, '<html>').fn).getPayment('p');
    expect(html.kind).toBe('unavailable');
    const shape = await httpGateway(
      'https://gw.test',
      'k',
      fakeFetch(200, { data: { id: 'x', status: 'paid' } }).fn,
    ).getPayment('p');
    expect(shape.kind).toBe('unavailable');
    const net = await httpGateway('https://gw.test', 'k', async () => {
      throw new TypeError('network');
    }).getPayment('p');
    expect(net).toEqual({ kind: 'unavailable', reason: 'network' });
  });

  it('never treats an unknown status as a success', async () => {
    const r = await httpGateway(
      'https://gw.test',
      'k',
      fakeFetch(200, { data: { ...payment, status: 'paid' } }).fn,
    ).getPayment('p');
    expect(r.kind).toBe('unavailable');
  });

  it('reports an HTML error page with HTTP 404 (Cloudflare error 1042) as unavailable, not as a refusal', async () => {
    const page = '<!DOCTYPE html><html><body><h1>Error 1042</h1></body></html>';
    const r = await httpGateway(
      'https://gw.test',
      'k',
      fakeFetch(404, page, { 'Content-Type': 'text/html' }).fn,
    ).createPayment({ amount: 150, phone: '254712000111', reference: 'K-0001' }, 'idem-key-123456');
    expect(r).toEqual({ kind: 'unavailable', reason: 'bad_json_404' });
  });

  it('reports a request that outlives its timeout as unavailable', async () => {
    const hangs = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      });
    const r = await httpGateway('https://gw.test', 'k', hangs, 20).getPayment('p');
    expect(r).toEqual({ kind: 'unavailable', reason: 'network' });
  });
});
