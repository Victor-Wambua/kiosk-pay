import type { CreatePaymentBody, GatewayClient, GatewayPayment, GatewayResponse } from './types';
import { GATEWAY_STATUSES } from './types';

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The only module that talks to the gateway. Server-side only: the secret key never reaches a browser.
 * Every call has a timeout; anything that is not a clear answer is reported as `unavailable` (outcome unknown),
 * never as a success or a failure.
 */
export function httpGateway(
  baseUrl: string,
  secretKey: string,
  fetchFn: FetchFn = (i, init) => fetch(i, init),
  timeoutMs = 8000,
): GatewayClient {
  const call = async (method: string, path: string, body?: unknown, idemKey?: string): Promise<GatewayResponse> => {
    const r = await callOnce(method, path, body, idemKey);
    // An unclear answer is never a success or a failure; log why (no secrets, no phone numbers) so it can be diagnosed.
    if (r.kind === 'unavailable') console.warn('gateway unavailable', method, path, r.reason);
    return r;
  };
  const callOnce = async (method: string, path: string, body?: unknown, idemKey?: string): Promise<GatewayResponse> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idemKey) headers['Idempotency-Key'] = idemKey;
    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { kind: 'unavailable', reason: 'network' };
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return { kind: 'unavailable', reason: `bad_json_${res.status}` };
    }
    if (res.status === 200 || res.status === 202) {
      const p = (json as { data?: unknown }).data;
      if (!isPayment(p)) return { kind: 'unavailable', reason: 'bad_shape' };
      return { kind: 'payment', httpStatus: res.status, payment: p };
    }
    const err = (json as { error?: { code?: unknown; message?: unknown } }).error;
    const code = typeof err?.code === 'string' ? err.code : `http_${res.status}`;
    const message = typeof err?.message === 'string' ? err.message : '';
    if (res.status === 429) {
      const ra = Number(res.headers.get('Retry-After'));
      return {
        kind: 'rate_limited',
        retryAfterSeconds: Number.isFinite(ra) && ra > 0 ? ra : 30,
        message,
      };
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408) {
      return { kind: 'rejected', httpStatus: res.status, code, message };
    }
    return { kind: 'unavailable', reason: `http_${res.status}` };
  };

  return {
    createPayment: (body: CreatePaymentBody, key: string) => call('POST', '/v1/payments', body, key),
    getPayment: (id: string) => call('GET', `/v1/payments/${encodeURIComponent(id)}`),
    refreshPayment: (id: string) => call('POST', `/v1/payments/${encodeURIComponent(id)}/refresh`),
  };
}

function isPayment(p: unknown): p is GatewayPayment {
  if (!p || typeof p !== 'object') return false;
  const o = p as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.amount === 'number' &&
    typeof o.status === 'string' &&
    (GATEWAY_STATUSES as readonly string[]).includes(o.status) &&
    typeof o.expires_at === 'string' &&
    Array.isArray(o.flags)
  );
}
