/**
 * A local stand-in for mpesa-gateway, for `npm run dev`, screenshots and the end-to-end tests. It listens on
 * 127.0.0.1 only and never talks to any network. Run: node scripts/gateway-stub.ts
 *
 * Environment (all optional): STUB_PORT (8788), STUB_CALLBACK_MS (3000), STUB_CONFIRM_MS (2000),
 * STUB_TIMEOUT_S (90), STUB_SECRET_KEY (must match GATEWAY_SECRET_KEY in .dev.vars).
 *
 * Fault injection for tests: POST /__stub/fault?mode=html404|http503|drop|none makes every /v1/payments call fail
 * the way an unreachable gateway does (a Cloudflare-style HTML 404, a JSON 503, or a dropped connection) until it is
 * set back to `none`. Nothing is created while a fault is on.
 */
import { createServer } from 'node:http';
import { createStubGateway } from '../stub/gateway.ts';

const port = Number(process.env.STUB_PORT ?? 8788);
const secret = process.env.STUB_SECRET_KEY ?? 'sk_dev_fake_gateway_key_change_me';
const stub = createStubGateway({
  callbackMs: Number(process.env.STUB_CALLBACK_MS ?? 3000),
  confirmMs: Number(process.env.STUB_CONFIRM_MS ?? 2000),
  timeoutMs: Number(process.env.STUB_TIMEOUT_S ?? 90) * 1000,
  lateMs: Number(process.env.STUB_LATE_MS ?? 15000),
});

type Res = import('node:http').ServerResponse;
let fault = 'none';
const CLOUDFLARE_1042 =
  '<!DOCTYPE html><html><head><title>Error 1042</title></head><body><h1>Error 1042</h1></body></html>';
const send = (res: Res, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/v1/health') return send(res, 200, { data: { ok: true, mode: 'stub' } });
  if (url.pathname === '/__stub/stats')
    return send(res, 200, { data: { pushes: stub.pushes(), payments: stub.payments().length } });
  if (url.pathname === '/__stub/fault') {
    fault = url.searchParams.get('mode') ?? 'none';
    return send(res, 200, { data: { fault } });
  }
  if (req.headers.authorization !== `Bearer ${secret}`)
    return send(res, 401, { error: { code: 'unauthorized', message: 'Missing or unknown key.' } });
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (fault !== 'none' && url.pathname.startsWith('/v1/payments')) {
    if (fault === 'drop') return req.socket.destroy();
    if (fault === 'html404') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      return res.end(CLOUDFLARE_1042);
    }
    return send(res, 503, { error: { code: 'unavailable', message: 'stub fault' } });
  }
  const out = (r: Awaited<ReturnType<typeof stub.client.getPayment>>) => {
    if (r.kind === 'payment') return send(res, r.httpStatus, { data: r.payment });
    if (r.kind === 'rejected') return send(res, r.httpStatus, { error: { code: r.code, message: r.message } });
    if (r.kind === 'rate_limited')
      return send(
        res,
        429,
        { error: { code: 'rate_limited', message: r.message } },
        { 'Retry-After': String(r.retryAfterSeconds) },
      );
    return send(res, 503, { error: { code: 'unavailable', message: 'stub unavailable' } });
  };
  const m = /^\/v1\/payments\/([^/]+)(\/refresh)?$/.exec(url.pathname);
  if (req.method === 'POST' && url.pathname === '/v1/payments') {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string')
      return send(res, 400, { error: { code: 'idempotency_key_required', message: 'Idempotency-Key is required.' } });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: { code: 'invalid_json', message: 'Body is not JSON.' } });
    }
    return out(await stub.client.createPayment(body as Parameters<typeof stub.client.createPayment>[0], key));
  }
  if (m && req.method === 'GET' && !m[2]) return out(await stub.client.getPayment(decodeURIComponent(m[1]!)));
  if (m && req.method === 'POST' && m[2]) return out(await stub.client.refreshPayment(decodeURIComponent(m[1]!)));
  return send(res, 404, { error: { code: 'not_found', message: 'No such route.' } });
}).listen(port, '127.0.0.1', () => {
  console.log(`Gateway stub on http://127.0.0.1:${port} (no network, synthetic results)`);
});
