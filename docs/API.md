# KioskPay API

Same-origin JSON under `/api`. Every response is `{ "data": ... }` or
`{ "error": { "code": "...", "message": "...", "field": "..." } }` (`field` only when one input is to blame).
Money is whole KES; times are ISO-8601 UTC; `day` values are Africa/Nairobi dates (`YYYY-MM-DD`).

## Authentication

- `POST /api/auth/login` sets `kp_session` (HttpOnly, Secure, SameSite=Strict, 12 h) and `kp_csrf` (readable).
- Every non-GET call must send `X-CSRF-Token: <kp_csrf>`. Requests with a foreign `Origin` are refused.
- After `IDLE_LOCK_SECONDS` (default 180) without activity, calls answer `423 locked_session` until
  `POST /api/auth/unlock`. Requests with `X-Background: 1` (status polls) do not count as activity.

| Code | `code`                                                                                                                 | When                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 400  | `invalid_json`, `validation_error`                                                                                     | Bad body or query                             |
| 401  | `unauthenticated`, `wrong_pin`                                                                                         | No session; wrong name or PIN                 |
| 403  | `csrf`, `bad_origin`, `forbidden`                                                                                      | Missing CSRF token, cross-site, owner-only    |
| 404  | `not_found`                                                                                                            | Unknown, or another attendant's sale          |
| 409  | `idempotency_conflict`, `not_retryable`, `not_voidable`, `day_closed`, `sales_waiting`, `already_closed`, `last_owner` | State conflicts                               |
| 422  | `validation_error`, `confirm_required`, `consent_required`, `ack_required`                                             | Field problems                                |
| 423  | `locked_session`                                                                                                       | Inactivity lock                               |
| 429  | `locked`, `rate_limited`                                                                                               | PIN lockout or rate limit; see `Retry-After`  |
| 503  | `not_configured`                                                                                                       | Required secrets missing (names not revealed) |

## Session

- `GET /api/session`: app settings (`demo`, `gateway_kind`: `mock`/`sandbox`/`unknown`, `idle_lock_seconds`,
  `scenarios` in demo mode), the login list (with `demo_pin` only in demo mode) and the current session if any.
- `POST /api/auth/login` `{ user_id, pin }` -> `{ user, shop, csrf }`
- `POST /api/auth/unlock` `{ pin }`, `POST /api/auth/lock`, `POST /api/auth/logout`
- `POST /api/setup` `{ setup_token, shop_name, owner_name, pin }`: first shop only, needs `SETUP_TOKEN`.
- `GET /api/health`

## Sales

`POST /api/sales`

```json
{
  "client_key": "6c0f8a8e-6a43-4c1e-9a43-0d0f2b6b1e57",
  "phone": "0712345678",
  "amount": 350,
  "save_customer": false,
  "customer_consent": false,
  "confirmed_large": false,
  "scenario": "success"
}
```

Use `customer_id` instead of `phone` for a saved customer. `scenario` is accepted only in demo mode with the mock
gateway. `201` for a new sale, `200` for a repeat of the same `client_key` and body.

The Sale object:

```json
{
  "id": "sale_3f2a...",
  "ref": "K-0001",
  "amount": 350,
  "phone_masked": "07** *** 678",
  "status": "pending",
  "confirming": true,
  "reason": null,
  "result_desc": null,
  "receipt": null,
  "flags": [],
  "attention": [],
  "attempt": 1,
  "expires_at": "2026-11-28T14:43:30.000Z",
  "server_now": "2026-11-28T14:42:05.000Z",
  "created_at": "2026-11-28T14:42:00.000Z",
  "settled_at": null,
  "day": "2026-11-28",
  "attendant": { "id": "usr_achieng", "name": "Achieng" },
  "manual_reason": null,
  "actions": { "retry": false, "void": true, "manual": false },
  "retry_needs_warning": false,
  "void_warning": "prompt_may_be_open",
  "delivery": null,
  "fallback": { "kind": "till", "number": "000000", "account": null }
}
```

`status`: `requesting` (stored, gateway has not clearly answered), `pending`, `succeeded`, `failed`, `cancelled`, `timed_out`,
`needs_review`, `voided` (cancelled by the attendant), `manual` (paid another way, not verified). `confirming` is true
while the gateway holds an unverified success callback. `receipt` is only set for `succeeded`.

- `delivery` is set only while `requesting`: `unclear_answers` (how many in a row), `last_try_at`, and `give_up_at`
  (when the sale will move to `needs_review`).
- `void_warning` says why cancelling needs a warning: `request_may_have_reached_gateway` (status `requesting`) or
  `prompt_may_be_open` (status `pending`); `null` otherwise. Cancelling a `requesting` sale is allowed, adds the flag
  `void_while_unconfirmed` and stops any re-sending.

- `GET /api/sales/:id`: the sale, after asking the gateway at most once a second if it is still open. While
  `requesting`, an unclear answer is not an error: the sale stays `requesting`, the create is re-sent with the same key
  with back-off (2 s, 4 s, 8 s, then 15 s), and after 120 s (the gateway's 90 s window + 30 s) the sale becomes
  `needs_review` with the flag `gateway_unreachable`.
- `POST /api/sales/:id/resend`: "Retry now" for a sale still `requesting`. Re-sends the same create request with the
  same `Idempotency-Key` immediately (no back-off); the gateway returns its existing payment if it made one, so it never
  creates a second. On any other status it just returns the sale.
- `GET /api/sales/active`: the caller's sale still waiting, or `null`.
- `GET /api/sales?day=&status=a,b&attendant=`: attendants always get their own sales only.
- `POST /api/sales/:id/retry` `{ retry_key }`
- `POST /api/sales/:id/void` `{ reason? }`
- `POST /api/sales/:id/manual` `{ reason, ack_pending? }` (`ack_pending` is required while the prompt may be open)

## Saved customers

- `GET /api/customers`: up to 8, masked only.
- `DELETE /api/customers/:id`
- `POST /api/customers/forget` `{ phone }`

## Dashboard and day close

- `GET /api/insights?day=&scope=mine&attendant=`: `verified` (collected, paid count, average, success rate),
  `manual`, `outcomes`, `by_hour`, `busiest_hour`, `slowest_hour`, `compare` (`yesterday`, `last_week`, with `until`
  for a same-time comparison), `attention`, `per_attendant` (owner only) and `close`.
- `GET /api/insights/week?end=&scope=mine`: the 7 days ending on `end`.
- `GET /api/days/:day/close`, `POST /api/days/:day/close`, `POST /api/days/:day/reopen` `{ reason }` (owner).

## Owner

- `GET /api/shop`, `PATCH /api/shop` `{ name?, max_sale_kes?, confirm_above_kes?, fallback?: { kind, number, account? } | null }`
- `GET /api/users`, `POST /api/users` `{ name, pin, role? }`, `PATCH /api/users/:id` `{ role?, active?, pin?, unlock? }`
- `GET /api/export.csv?from=&to=` (at most 92 days; phone numbers masked)
- `GET /api/audit` (last 100 entries)
