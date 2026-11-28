/** The subset of the mpesa-gateway contract (docs/API.md in that repo) that KioskPay uses. */

export type GatewayStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'needs_review';

export const GATEWAY_STATUSES: readonly GatewayStatus[] = [
  'pending',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'needs_review',
];

export interface GatewayPayment {
  id: string;
  reference: string;
  amount: number;
  currency: 'KES';
  phone_masked: string;
  status: GatewayStatus;
  result_code?: number;
  result_desc?: string;
  mpesa_receipt?: string;
  checkout_request_id?: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  flags: string[];
}

export interface CreatePaymentBody {
  amount: number;
  phone: string;
  reference: string;
  description?: string;
  scenario?: string;
}

export type GatewayResponse =
  /** The gateway answered with a payment (new: 202, replayed: 200, or a read). */
  | { kind: 'payment'; httpStatus: number; payment: GatewayPayment }
  /** The gateway refused the request; no payment exists for it. */
  | { kind: 'rejected'; httpStatus: number; code: string; message: string }
  /** Too many requests; nothing was created. */
  | { kind: 'rate_limited'; retryAfterSeconds: number; message: string }
  /** No usable answer (network error, timeout, 5xx, bad JSON). The outcome is unknown. */
  | { kind: 'unavailable'; reason: string };

export interface GatewayClient {
  createPayment(body: CreatePaymentBody, idempotencyKey: string): Promise<GatewayResponse>;
  getPayment(id: string): Promise<GatewayResponse>;
  refreshPayment(id: string): Promise<GatewayResponse>;
}

/** Mock-mode scenarios the deployed mock gateway accepts (its /v1/config). Offered only in demo mode. */
export const MOCK_SCENARIOS = [
  'success',
  'insufficient_funds',
  'wrong_pin',
  'cancelled_by_user',
  'timeout_no_callback',
  'duplicate_callback',
  'late_success',
  'callback_then_query_disagree',
] as const;
