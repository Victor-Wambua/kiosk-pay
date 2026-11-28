import type { GatewayPayment, GatewayResponse, GatewayStatus } from '../gateway/types';

/**
 * The sale state machine. Pure functions only; the service applies their results to D1.
 *
 * The rule that matters most: a sale is `succeeded` (shown as Paid) only when the gateway says `succeeded`. A success
 * callback that the gateway has not yet verified with an STK Query is still `pending` at the gateway, and here it is
 * `pending` with `confirming = true`, never Paid. A gateway success always wins: if a sale was voided or recorded by
 * hand and the gateway later reports success, the sale becomes `succeeded` with a flag so a person looks at it.
 */

export type SaleStatus =
  | 'requesting' // persisted, request sent or about to be sent; the gateway has not answered yet
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'needs_review'
  | 'voided' // cancelled by the attendant
  | 'manual'; // recorded as paid another way (never counted as verified)

/** An attempt is one payment request. `rejected` means the gateway refused it and no payment exists. */
export type AttemptStatus = 'requesting' | 'rejected' | GatewayStatus;

export const RETRYABLE: readonly SaleStatus[] = ['failed', 'cancelled', 'timed_out'];
export const VOIDABLE: readonly SaleStatus[] = ['requesting', 'pending', 'failed', 'cancelled', 'timed_out'];
export const MANUAL_ALLOWED: readonly SaleStatus[] = ['pending', 'failed', 'cancelled', 'timed_out'];
/** States after which the sale cannot change through attendant actions. */
export const FINAL: readonly SaleStatus[] = ['succeeded', 'needs_review', 'voided', 'manual'];

/** Gateway flags that mean a person should look at the sale. */
export const ATTENTION_FLAGS = [
  'late_success',
  'callback_query_mismatch',
  'callback_field_mismatch',
  'unverified_success',
  'push_outcome_unknown',
  'paid_after_void',
  'paid_after_manual',
  'paid_on_earlier_request',
  'possible_double_payment',
  'earlier_request_needs_review',
  // Set by KioskPay itself when the gateway never gave a clear answer to the create request.
  'gateway_unreachable',
  'void_while_unconfirmed',
] as const;

export interface AttemptPatch {
  status: AttemptStatus;
  confirming: boolean;
  gatewayPaymentId: string | null;
  resultCode: number | null;
  resultDesc: string | null;
  receipt: string | null;
  flags: string[];
  expiresAt: number | null;
  /** Human reason code for failures we produced ourselves (refused or rate limited by the gateway). */
  reason: string | null;
}

/** Maps one gateway answer to the attempt's new fields. `null` means "no usable answer: leave as it is". */
export function attemptFromResponse(res: GatewayResponse): AttemptPatch | null {
  switch (res.kind) {
    case 'payment':
      return attemptFromPayment(res.payment);
    case 'rejected':
      return {
        status: 'rejected',
        confirming: false,
        gatewayPaymentId: null,
        resultCode: null,
        resultDesc: res.message || null,
        receipt: null,
        flags: [],
        expiresAt: null,
        reason: `gateway_${res.code}`,
      };
    case 'rate_limited':
      return {
        status: 'rejected',
        confirming: false,
        gatewayPaymentId: null,
        resultCode: null,
        resultDesc: `Try again in ${res.retryAfterSeconds} s.`,
        receipt: null,
        flags: [],
        expiresAt: null,
        reason: 'gateway_rate_limited',
      };
    case 'unavailable':
      return null;
  }
}

export function attemptFromPayment(p: GatewayPayment): AttemptPatch {
  const expires = Date.parse(p.expires_at);
  return {
    status: p.status,
    // The gateway sets the receipt when a success callback arrives but keeps the payment pending until its STK
    // Query agrees. That window is "confirming". It is not a success.
    confirming: p.status === 'pending' && typeof p.mpesa_receipt === 'string' && p.mpesa_receipt !== '',
    gatewayPaymentId: p.id,
    resultCode: typeof p.result_code === 'number' ? p.result_code : null,
    resultDesc: typeof p.result_desc === 'string' ? p.result_desc : null,
    // A receipt is only ever shown for a verified success.
    receipt: p.status === 'succeeded' && p.mpesa_receipt ? p.mpesa_receipt : null,
    flags: p.flags.filter((f) => typeof f === 'string'),
    expiresAt: Number.isFinite(expires) ? expires : null,
    reason: null,
  };
}

/** The sale status that follows from its current attempt's status. */
export function saleStatusFromAttempt(a: AttemptStatus): SaleStatus {
  return a === 'rejected' ? 'failed' : a;
}

export interface SaleChange {
  status: SaleStatus;
  addFlags: string[];
}

/**
 * Applies a change of the sale's CURRENT attempt to the sale.
 */
export function nextSaleStatus(current: SaleStatus, attempt: AttemptStatus): SaleChange {
  const fromAttempt = saleStatusFromAttempt(attempt);
  if (current === 'succeeded') {
    // Never downgrade a verified success. If the gateway ever reported something else, a person should look.
    return {
      status: 'succeeded',
      addFlags: fromAttempt === 'succeeded' ? [] : ['gateway_status_changed'],
    };
  }
  if (current === 'voided' || current === 'manual') {
    if (fromAttempt === 'succeeded')
      return {
        status: 'succeeded',
        addFlags: [current === 'voided' ? 'paid_after_void' : 'paid_after_manual'],
      };
    if (fromAttempt === 'needs_review') return { status: current, addFlags: ['earlier_request_needs_review'] };
    return { status: current, addFlags: [] };
  }
  return { status: fromAttempt, addFlags: [] };
}

/**
 * Applies a change of an EARLIER attempt (one replaced by a retry). A late answer on an old request matters: the
 * customer may have approved it as well as the retry.
 */
export function nextSaleStatusFromEarlier(current: SaleStatus, attempt: AttemptStatus): SaleChange {
  if (attempt === 'succeeded') {
    if (current === 'succeeded') return { status: 'succeeded', addFlags: ['possible_double_payment'] };
    return { status: 'succeeded', addFlags: ['paid_on_earlier_request'] };
  }
  if (attempt === 'needs_review') return { status: current, addFlags: ['earlier_request_needs_review'] };
  return { status: current, addFlags: [] };
}

export function mergeFlags(existing: string[], ...more: string[][]): string[] {
  const out = [...existing];
  for (const list of more) for (const f of list) if (!out.includes(f)) out.push(f);
  return out;
}

export interface SaleActions {
  retry: boolean;
  void: boolean;
  manual: boolean;
}

/**
 * While confirming, the customer has very likely approved: recording the sale by hand then would invite a second
 * payment, so it is not offered. Cancelling is still allowed (a later gateway success wins and is flagged).
 */
export function allowedActions(status: SaleStatus, confirming = false): SaleActions {
  return {
    retry: RETRYABLE.includes(status),
    void: VOIDABLE.includes(status),
    manual: MANUAL_ALLOWED.includes(status) && !confirming,
  };
}

export function needsAttention(
  sale: { status: SaleStatus; flags: string[]; created_at: number },
  attemptExpiresAt: number | null,
  now: number,
): string[] {
  const reasons: string[] = [];
  if (sale.status === 'needs_review') reasons.push('needs_review');
  for (const f of sale.flags)
    if ((ATTENTION_FLAGS as readonly string[]).includes(f) && !reasons.includes(f)) reasons.push(f);
  const stuckAfter = (attemptExpiresAt ?? sale.created_at + 90_000) + 2 * 60_000;
  if ((sale.status === 'requesting' || sale.status === 'pending') && now > stuckAfter) reasons.push('stuck');
  return reasons;
}
