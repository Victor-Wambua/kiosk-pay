/** The app's only network module. Same-origin calls to the KioskPay Worker; the browser never calls the gateway. */

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public field?: string,
    public retryAfter?: number,
  ) {
    super(message);
  }
}

type Handler = () => void;
const handlers: { unauthenticated: Handler; locked: Handler } = { unauthenticated: () => {}, locked: () => {} };

export function onAuthProblem(h: { unauthenticated: Handler; locked: Handler }): void {
  handlers.unauthenticated = h.unauthenticated;
  handlers.locked = h.locked;
}

function csrf(): string {
  const m = /(?:^|;\s*)kp_csrf=([^;]+)/.exec(document.cookie);
  return m ? decodeURIComponent(m[1]!) : '';
}

export async function api<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { background?: boolean; quietAuth?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-CSRF-Token'] = csrf();
  if (opts.background) headers['X-Background'] = '1';
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'offline', 'No connection.');
  }
  let json: { data?: T; error?: { code: string; message: string; field?: string } } = {};
  try {
    json = await res.json();
  } catch {
    if (!res.ok) throw new ApiError(res.status, 'bad_response', 'Unexpected answer from the server.');
  }
  if (!res.ok) {
    const e = json.error ?? { code: 'error', message: 'Something went wrong.' };
    const ra = Number(res.headers.get('Retry-After'));
    if (!opts.quietAuth) {
      if (res.status === 401 && e.code === 'unauthenticated') handlers.unauthenticated();
      if (res.status === 423) handlers.locked();
    }
    throw new ApiError(res.status, e.code, e.message, e.field, Number.isFinite(ra) && ra > 0 ? ra : undefined);
  }
  return json.data as T;
}

export function newKey(): string {
  return crypto.randomUUID();
}

// Types of what the API returns (mirrors worker/sales/service.ts saleView and the insights module).

export interface AppInfo {
  demo: boolean;
  gateway_kind: 'mock' | 'sandbox' | 'unknown';
  idle_lock_seconds: number;
  needs_setup: boolean;
  setup_available: boolean;
  scenarios: string[];
}

export interface User {
  id: string;
  name: string;
  role: 'owner' | 'attendant';
}

export interface Shop {
  id: string;
  name: string;
  fallback: { kind: 'till' | 'paybill'; number: string; account: string | null } | null;
  max_sale_kes: number;
  confirm_above_kes: number;
}

export interface Boot {
  app: AppInfo;
  shop: { name: string } | null;
  login_users: (User & { demo_pin?: string })[];
  session: { locked: boolean; user: User; shop: Shop | null } | null;
}

export type SaleStatus =
  'requesting' | 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'needs_review' | 'voided' | 'manual';

export interface Sale {
  id: string;
  ref: string;
  amount: number;
  phone_masked: string;
  status: SaleStatus;
  confirming: boolean;
  reason: string | null;
  result_desc: string | null;
  receipt: string | null;
  flags: string[];
  attention: string[];
  attempt: number;
  expires_at: string | null;
  server_now: string;
  created_at: string;
  settled_at: string | null;
  day: string;
  attendant: { id: string; name: string };
  manual_reason: string | null;
  actions: { retry: boolean; void: boolean; manual: boolean };
  retry_needs_warning: boolean;
  /** Why cancelling needs a warning: the request may have reached the gateway, or a prompt may be open. */
  void_warning: 'request_may_have_reached_gateway' | 'prompt_may_be_open' | null;
  /** While `requesting`: unclear answers so far, when we last tried, and when we stop trying. */
  delivery: { unclear_answers: number; last_try_at: string | null; give_up_at: string } | null;
  fallback: Shop['fallback'];
}

export interface SaleListItem {
  id: string;
  ref: string;
  amount: number;
  phone_masked: string;
  status: SaleStatus;
  confirming: boolean;
  created_at: string;
  attendant_name: string;
}

export interface Insights {
  day: string;
  generated_at: string;
  is_today: boolean;
  scope: 'shop' | 'attendant';
  verified: {
    collected_kes: number;
    paid_count: number;
    average_kes: number | null;
    requested_count: number;
    success_rate: { paid: number; requested: number; percent: number | null };
  };
  manual: { count: number; amount_kes: number };
  outcomes: Record<string, number>;
  by_hour: { hour: number; paid_count: number; collected_kes: number }[];
  busiest_hour: number | null;
  slowest_hour: number | null;
  compare: { yesterday: Compare; last_week: Compare };
  attention: {
    id: string;
    ref: string;
    amount: number;
    status: SaleStatus;
    reasons: string[];
    created_at: string;
    attendant_name: string;
  }[];
  per_attendant?: {
    id: string;
    name: string;
    collected_kes: number;
    paid_count: number;
    requested_count: number;
    manual_count: number;
    manual_kes: number;
    success_percent: number | null;
  }[];
  close: CloseView;
}

export interface Compare {
  day: string;
  until: string | null;
  collected_kes: number;
  paid_count: number;
}

export interface CloseView {
  day: string;
  closed: boolean;
  closed_at?: string;
  closed_by_name?: string;
  summary?: {
    verified: { collected_kes: number; paid_count: number; requested_count: number; success_percent: number | null };
    manual: { count: number; amount_kes: number };
    outcomes: Record<string, number>;
    attention_count: number;
  };
  changed_since_close?: { collected_kes: number; paid_count: number; manual_kes: number } | null;
  history: {
    id: number;
    closed_at: number;
    reopened_at: number | null;
    closed_by_name: string;
    reopened_by_name: string | null;
  }[];
}

export interface Week {
  from: string;
  to: string;
  days: { day: string; collected_kes: number; paid_count: number; requested_count: number; manual_kes: number }[];
  collected_kes: number;
  paid_count: number;
}
