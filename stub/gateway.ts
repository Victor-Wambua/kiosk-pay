/**
 * An in-memory stand-in for mpesa-gateway, used by the API tests (as a GatewayClient) and, through
 * scripts/gateway-stub.ts, by the end-to-end tests and local demo runs. Nothing here talks to any network.
 *
 * It follows the gateway's documented contract and mock scenarios (mpesa-gateway docs/API.md): idempotent creates,
 * statuses computed from elapsed time, and a success that stays `pending` while the gateway verifies the callback
 * with an STK Query. Against the real sandbox that window was about 20 seconds after the callback in the first of two
 * successes observed (2026-11-28; a small sample); `success_slow_confirm` holds it for 35 seconds. Result descriptions are illustrative.
 * Plain erasable TypeScript so Node can run it directly.
 */
import type { CreatePaymentBody, GatewayClient, GatewayPayment, GatewayResponse } from '../worker/gateway/types';

export const STUB_SCENARIOS = [
  'success',
  'insufficient_funds',
  'wrong_pin',
  'cancelled_by_user',
  'timeout_no_callback',
  'duplicate_callback',
  'late_success',
  'callback_then_query_disagree',
  // Stub only:
  'success_slow_confirm',
  'push_failed',
  'push_unknown',
];

export interface StubOptions {
  now?: () => number;
  callbackMs?: number;
  confirmMs?: number;
  timeoutMs?: number;
  lateMs?: number;
  defaultScenario?: string;
}

interface Stored {
  payment: {
    id: string;
    reference: string;
    amount: number;
    phone: string;
    created: number;
    scenario: string;
  };
  idemKey: string;
  bodyKey: string;
}

type FailMode = 'before' | 'after';

export interface StubGateway {
  client: GatewayClient;
  /** STK pushes "sent" (new payments created). A double charge would show up here. */
  pushes(): number;
  payments(): GatewayPayment[];
  /** The next create calls fail: 'before' = nothing created; 'after' = created but the answer is lost. */
  failNextCreates(n: number, mode: FailMode): void;
  failNextReads(n: number): void;
  /** Scenario names seen per reference, to check what was asked for. */
  scenarioOf(reference: string): string | undefined;
}

export function createStubGateway(opts: StubOptions = {}): StubGateway {
  const now = opts.now ?? (() => Date.now());
  const callbackMs = opts.callbackMs ?? 3000;
  const confirmMs = opts.confirmMs ?? 2000;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const lateMs = opts.lateMs ?? 15_000;
  const byId = new Map<string, Stored>();
  const byKey = new Map<string, Stored>();
  let seq = 0;
  let pushCount = 0;
  let failCreates: { n: number; mode: FailMode } = { n: 0, mode: 'before' };
  let failReads = 0;

  const view = (s: Stored): GatewayPayment => {
    const p = s.payment;
    const t = now() - p.created;
    const iso = (ms: number) => new Date(ms).toISOString();
    const base: GatewayPayment = {
      id: p.id,
      reference: p.reference,
      amount: p.amount,
      currency: 'KES',
      phone_masked: `${p.phone.slice(0, 4)}****${p.phone.slice(-3)}`,
      status: 'pending',
      checkout_request_id: `ws_CO_STUB_${p.id.slice(4)}`,
      created_at: iso(p.created),
      updated_at: iso(p.created),
      expires_at: iso(p.created + timeoutMs),
      flags: [],
    };
    const receipt = `MOCK${p.id.slice(-6).toUpperCase()}`;
    const settle = (patch: Partial<GatewayPayment>, at: number): GatewayPayment => ({
      ...base,
      ...patch,
      updated_at: iso(p.created + at),
    });
    const success = (confirm: number): GatewayPayment => {
      if (t < callbackMs) return base;
      // Callback received; the gateway holds it as pending until its STK Query agrees.
      if (t < callbackMs + confirm)
        return {
          ...base,
          mpesa_receipt: receipt,
          updated_at: iso(p.created + callbackMs),
        };
      return settle(
        {
          status: 'succeeded',
          result_code: 0,
          result_desc: 'The service request is processed successfully.',
          mpesa_receipt: receipt,
        },
        callbackMs + confirm,
      );
    };
    const failAfterCallback = (status: GatewayPayment['status'], code: number, desc: string) =>
      t < callbackMs ? base : settle({ status, result_code: code, result_desc: desc }, callbackMs);
    switch (p.scenario) {
      case 'success':
      case 'duplicate_callback':
        return success(confirmMs);
      case 'success_slow_confirm':
        return success(35_000);
      case 'insufficient_funds':
        return failAfterCallback('failed', 1, 'The balance is insufficient for the transaction. (illustrative)');
      case 'wrong_pin':
        return failAfterCallback('failed', 2001, 'The initiator information is invalid. (illustrative)');
      case 'cancelled_by_user':
        return failAfterCallback('cancelled', 1032, 'Request cancelled by user. (illustrative)');
      case 'callback_then_query_disagree':
        return t < callbackMs
          ? base
          : settle(
              {
                status: 'needs_review',
                result_code: 1,
                result_desc: 'Query disagreed with callback',
                flags: ['callback_query_mismatch'],
              },
              callbackMs,
            );
      case 'timeout_no_callback':
        return t < timeoutMs
          ? base
          : settle(
              {
                status: 'timed_out',
                result_code: 1037,
                result_desc: 'No response from user. (illustrative)',
                flags: ['no_result_before_deadline'],
              },
              timeoutMs,
            );
      case 'late_success':
        if (t < timeoutMs) return base;
        if (t < timeoutMs + lateMs)
          return settle(
            {
              status: 'timed_out',
              result_code: 1037,
              result_desc: 'No response from user. (illustrative)',
              flags: ['no_result_before_deadline'],
            },
            timeoutMs,
          );
        return settle(
          {
            status: 'needs_review',
            result_code: 0,
            mpesa_receipt: receipt,
            flags: ['no_result_before_deadline', 'late_success'],
          },
          timeoutMs + lateMs,
        );
      case 'push_failed':
        return settle(
          {
            status: 'failed',
            result_desc: 'The push was not accepted. (illustrative)',
          },
          0,
        );
      case 'push_unknown':
        return settle({ status: 'needs_review', flags: ['push_outcome_unknown'] }, 0);
      default:
        return base;
    }
  };

  const reject = (httpStatus: number, code: string, message: string): GatewayResponse => ({
    kind: 'rejected',
    httpStatus,
    code,
    message,
  });

  const client: GatewayClient = {
    async createPayment(body: CreatePaymentBody, idemKey: string): Promise<GatewayResponse> {
      if (failCreates.n > 0 && failCreates.mode === 'before') {
        failCreates.n--;
        return { kind: 'unavailable', reason: 'network' };
      }
      if (!/^[\x21-\x7e]{8,128}$/.test(idemKey))
        return reject(400, 'validation_error', 'Idempotency-Key is malformed.');
      const bodyKey = JSON.stringify([
        body.amount,
        body.phone,
        body.reference,
        body.description ?? null,
        body.scenario ?? null,
      ]);
      const seen = byKey.get(idemKey);
      if (seen) {
        if (seen.bodyKey !== bodyKey)
          return reject(409, 'idempotency_conflict', 'Same Idempotency-Key, different body.');
        return { kind: 'payment', httpStatus: 200, payment: view(seen) };
      }
      if (!Number.isInteger(body.amount) || body.amount < 1 || body.amount > 150_000)
        return reject(422, 'validation_error', 'amount must be an integer from 1 to 150000.');
      const m = /^(?:0|\+?254)([17]\d{8})$/.exec(body.phone);
      if (!m) return reject(422, 'validation_error', 'phone must be a Kenyan mobile number.');
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(body.reference))
        return reject(422, 'validation_error', 'reference is invalid.');
      const scenario = body.scenario ?? opts.defaultScenario ?? 'success';
      if (!STUB_SCENARIOS.includes(scenario)) return reject(422, 'validation_error', 'unknown scenario.');
      for (const s of byId.values()) {
        if (s.payment.reference === body.reference && view(s).status === 'pending')
          return reject(409, 'reference_pending', 'A payment for this reference is still in flight.');
      }
      seq++;
      pushCount++;
      const stored: Stored = {
        payment: {
          id: `pay_stub${String(seq).padStart(8, '0')}${Math.random().toString(16).slice(2, 10)}`,
          reference: body.reference,
          amount: body.amount,
          phone: `254${m[1]}`,
          created: now(),
          scenario,
        },
        idemKey,
        bodyKey,
      };
      byId.set(stored.payment.id, stored);
      byKey.set(idemKey, stored);
      if (failCreates.n > 0 && failCreates.mode === 'after') {
        failCreates.n--;
        return { kind: 'unavailable', reason: 'network' };
      }
      return { kind: 'payment', httpStatus: 202, payment: view(stored) };
    },
    async getPayment(id: string): Promise<GatewayResponse> {
      if (failReads > 0) {
        failReads--;
        return { kind: 'unavailable', reason: 'network' };
      }
      const s = byId.get(id);
      if (!s) return reject(404, 'not_found', 'No such payment.');
      return { kind: 'payment', httpStatus: 200, payment: view(s) };
    },
    async refreshPayment(id: string): Promise<GatewayResponse> {
      return client.getPayment(id);
    },
  };

  return {
    client,
    pushes: () => pushCount,
    payments: () => [...byId.values()].map(view),
    failNextCreates(n: number, mode: FailMode) {
      failCreates = { n, mode };
    },
    failNextReads(n: number) {
      failReads = n;
    },
    scenarioOf(reference: string) {
      for (const s of byId.values()) if (s.payment.reference === reference) return s.payment.scenario;
      return undefined;
    },
  };
}
