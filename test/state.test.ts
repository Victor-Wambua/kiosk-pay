import { describe, expect, it } from 'vitest';
import type { GatewayPayment, GatewayStatus } from '../worker/gateway/types';
import {
  allowedActions,
  attemptFromPayment,
  attemptFromResponse,
  needsAttention,
  nextSaleStatus,
  nextSaleStatusFromEarlier,
  type SaleStatus,
} from '../worker/sales/state';

function payment(status: GatewayStatus, extra: Partial<GatewayPayment> = {}): GatewayPayment {
  return {
    id: 'pay_1',
    reference: 'K-0001',
    amount: 100,
    currency: 'KES',
    phone_masked: '2547****111',
    status,
    created_at: '2026-11-28T09:00:00.000Z',
    updated_at: '2026-11-28T09:00:00.000Z',
    expires_at: '2026-11-28T09:01:30.000Z',
    flags: [],
    ...extra,
  };
}

describe('mapping every gateway state', () => {
  const cases: [GatewayStatus, SaleStatus][] = [
    ['pending', 'pending'],
    ['succeeded', 'succeeded'],
    ['failed', 'failed'],
    ['cancelled', 'cancelled'],
    ['timed_out', 'timed_out'],
    ['needs_review', 'needs_review'],
  ];
  for (const [gw, sale] of cases) {
    it(`${gw} -> ${sale}`, () => {
      const a = attemptFromPayment(payment(gw));
      expect(a.status).toBe(gw);
      expect(nextSaleStatus('pending', a.status).status).toBe(sale);
      expect(nextSaleStatus('requesting', a.status).status).toBe(sale);
    });
  }

  it('treats a pending payment that has a receipt as confirming, not paid', () => {
    const a = attemptFromPayment(payment('pending', { mpesa_receipt: 'MOCKABC123' }));
    expect(a.status).toBe('pending');
    expect(a.confirming).toBe(true);
    expect(a.receipt).toBeNull(); // a receipt is never shown before the gateway verifies the success
    expect(nextSaleStatus('pending', a.status).status).toBe('pending');
  });

  it('keeps the receipt only for a verified success', () => {
    expect(attemptFromPayment(payment('succeeded', { mpesa_receipt: 'MOCK1' })).receipt).toBe('MOCK1');
    expect(
      attemptFromPayment(
        payment('needs_review', {
          mpesa_receipt: 'MOCK2',
          flags: ['late_success'],
        }),
      ).receipt,
    ).toBeNull();
  });

  it('carries gateway flags through', () => {
    const a = attemptFromPayment(payment('needs_review', { flags: ['callback_query_mismatch'] }));
    expect(a.flags).toEqual(['callback_query_mismatch']);
  });

  it('maps refusals and rate limits to a failed sale, and no answer to no change', () => {
    const rej = attemptFromResponse({
      kind: 'rejected',
      httpStatus: 422,
      code: 'validation_error',
      message: 'bad phone',
    });
    expect(rej?.status).toBe('rejected');
    expect(rej?.reason).toBe('gateway_validation_error');
    expect(nextSaleStatus('requesting', 'rejected').status).toBe('failed');
    const rl = attemptFromResponse({
      kind: 'rate_limited',
      retryAfterSeconds: 42,
      message: '',
    });
    expect(rl?.reason).toBe('gateway_rate_limited');
    expect(rl?.resultDesc).toContain('42');
    expect(attemptFromResponse({ kind: 'unavailable', reason: 'network' })).toBeNull();
  });
});

describe('sale transitions', () => {
  it('never downgrades a verified success', () => {
    expect(nextSaleStatus('succeeded', 'succeeded')).toEqual({
      status: 'succeeded',
      addFlags: [],
    });
    expect(nextSaleStatus('succeeded', 'failed')).toEqual({
      status: 'succeeded',
      addFlags: ['gateway_status_changed'],
    });
  });

  it('lets a gateway success win over a void or a manual entry, with a flag', () => {
    expect(nextSaleStatus('voided', 'succeeded')).toEqual({
      status: 'succeeded',
      addFlags: ['paid_after_void'],
    });
    expect(nextSaleStatus('manual', 'succeeded')).toEqual({
      status: 'succeeded',
      addFlags: ['paid_after_manual'],
    });
    expect(nextSaleStatus('voided', 'cancelled')).toEqual({
      status: 'voided',
      addFlags: [],
    });
    expect(nextSaleStatus('manual', 'needs_review')).toEqual({
      status: 'manual',
      addFlags: ['earlier_request_needs_review'],
    });
  });

  it('flags a late answer on an earlier request', () => {
    expect(nextSaleStatusFromEarlier('succeeded', 'succeeded')).toEqual({
      status: 'succeeded',
      addFlags: ['possible_double_payment'],
    });
    expect(nextSaleStatusFromEarlier('failed', 'succeeded')).toEqual({
      status: 'succeeded',
      addFlags: ['paid_on_earlier_request'],
    });
    expect(nextSaleStatusFromEarlier('pending', 'needs_review')).toEqual({
      status: 'pending',
      addFlags: ['earlier_request_needs_review'],
    });
    expect(nextSaleStatusFromEarlier('pending', 'timed_out')).toEqual({
      status: 'pending',
      addFlags: [],
    });
  });

  it('allows retry, cancel and manual only where they are safe', () => {
    expect(allowedActions('timed_out')).toEqual({
      retry: true,
      void: true,
      manual: true,
    });
    expect(allowedActions('pending')).toEqual({
      retry: false,
      void: true,
      manual: true,
    });
    expect(allowedActions('requesting')).toEqual({
      retry: false,
      void: true,
      manual: false,
    });
    expect(allowedActions('succeeded')).toEqual({
      retry: false,
      void: false,
      manual: false,
    });
    expect(allowedActions('needs_review')).toEqual({
      retry: false,
      void: false,
      manual: false,
    });
    expect(allowedActions('manual')).toEqual({
      retry: false,
      void: false,
      manual: false,
    });
  });

  it('lists what needs a person', () => {
    const now = Date.parse('2026-11-28T10:00:00Z');
    expect(needsAttention({ status: 'needs_review', flags: ['late_success'], created_at: now }, null, now)).toEqual([
      'needs_review',
      'late_success',
    ]);
    expect(
      needsAttention(
        {
          status: 'succeeded',
          flags: ['no_result_before_deadline'],
          created_at: now,
        },
        null,
        now,
      ),
    ).toEqual([]);
    const old = now - 10 * 60_000;
    expect(needsAttention({ status: 'pending', flags: [], created_at: old }, old + 90_000, now)).toEqual(['stuck']);
    expect(needsAttention({ status: 'pending', flags: [], created_at: now - 5000 }, now + 85_000, now)).toEqual([]);
  });
});
