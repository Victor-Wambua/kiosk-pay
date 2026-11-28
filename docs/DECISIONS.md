# Decisions

## Why a separate backend in front of the gateway

The gateway's publishable key is safe in a browser only because it is capped at KES 1,000 and rate limited. A kiosk
needs larger amounts, staff accounts and shop-level figures, so KioskPay has its own Worker that holds the gateway's
**secret** key as a Worker secret and calls the gateway server-side. The browser only talks to KioskPay, same-origin,
with a session cookie. This also gives one place to enforce the per-shop limits, the attendant roles, the audit log
and the "persist before you call" idempotency rule.

The gateway stays the source of truth for money. KioskPay never decides that a payment succeeded; it copies the
gateway's status. The gateway has one demo merchant shared with other demos, so KioskPay keeps its own `sales` table
for accounting and matches gateway payments by id, not by reference.

## PIN hashing and the CPU budget

A 6-digit PIN has 1,000,000 possible values. Any work factor cheap enough for a 10 ms CPU budget can be brute-forced
offline in minutes if the hashes leak, so the hash cost is not the main defence. The design is:

1. **Pepper**: the PIN is first run through HMAC-SHA256 keyed with `PIN_PEPPER`, a Worker secret that is not in D1.
   A leaked database alone is not enough to test guesses.
2. **PBKDF2-SHA256** (WebCrypto, native in the Workers runtime) with a random 16-byte salt per user, so equal PINs do
   not share a hash and precomputed tables do not help.
3. **Online limits**: 5 wrong PINs lock the person out for 30 s, doubling each further miss up to an hour; 20
   failures per address per 15 minutes are refused; a lockout on the lock screen ends the session.

Measured with `npm run measure:pin` (WebCrypto PBKDF2 in Node 26 on an Apple M4, 30 runs each, 2026-11-28):

| Iterations | Median  | p95     |
| ---------- | ------- | ------- |
| 1,000      | 0.16 ms | 0.25 ms |
| 5,000      | 0.44 ms | 0.54 ms |
| 10,000     | 0.86 ms | 1.03 ms |
| 20,000     | 1.68 ms | 1.81 ms |
| 50,000     | 4.20 ms | 4.45 ms |
| 100,000    | 8.27 ms | 8.78 ms |

Chosen: **20,000 iterations**. Cloudflare's servers may be slower than an M4 and a request does more than hash, so
50,000 or more would risk the 10 ms limit; 20,000 leaves room even at two to three times slower. The Workers runtime
also refuses PBKDF2 above 100,000 iterations. CPU time cannot be measured inside a Worker (its timers do not advance
during computation), so this was not measured on Cloudflare. The iteration count is stored per user, so it can be
raised later without breaking existing PINs.

## Idempotency: persist first, then call

- The app makes one client key per sale draft. `POST /api/sales` with a key already seen returns that sale (200);
  with the same key and a different number or amount it is refused (409).
- The sale row, the attempt row and the gateway `Idempotency-Key` are written in one D1 batch **before** the gateway
  is called.
- If the gateway's answer is lost (timeout, 5xx, bad JSON), the attempt stays `requesting` and the next poll re-sends
  the identical request with the same key. The gateway checks idempotency before anything else, so it returns the
  payment if it made one. A 429 on a re-send is ignored because it says nothing about the original.
- A retry is a new attempt with a new key and reference (`K-0042-2`), allowed only after `failed`, `cancelled` or
  `timed_out`, and itself idempotent on a retry key. A late answer on an earlier attempt is still applied: a success
  makes the sale Paid with a flag, or flags a possible double payment.

## Honest status

- `pending` with a receipt from the gateway means M-Pesa has replied but the gateway has not verified it with an STK
  Query yet. KioskPay shows **Confirming the payment** and never Paid; no receipt is shown and recording the sale by
  hand is not offered. In the first of two sandbox successes observed (2026-11-28) that window lasted about 20 seconds
  after the callback; two samples are a small sample, and the tests hold it for 35 seconds.
- A gateway success always wins: after a cancel or a manual entry, a later success makes the sale Paid and adds a flag.
- `needs_review` is never Paid and cannot be retried, so nobody is asked to pay twice before a person has checked.

## Privacy

- Phone numbers: keyed hash (HMAC with a key derived from `DATA_SECRET`) for lookups and rate limits, plus a masked
  copy for display. Nothing stores the plain number.
- Saved customers are opt-in with a recorded consent tick, encrypted with AES-256-GCM (key derived from
  `DATA_SECRET` with HKDF; the row id is bound in as additional data so a ciphertext cannot be moved to another row).
  The app only ever receives masked numbers; one-tap reuse sends the saved customer's id.
- A sale keeps an encrypted copy of the number only while a retry might be needed. It is wiped when the sale is final
  and by the cron job after two hours.
- The CSV export reads the masked column; the code that builds it has no access to full numbers.
- The audit log records who did what and the amount, never numbers, PINs or tokens. Addresses are stored as a
  truncated keyed hash.

## Day close

A close is a frozen JSON summary in `day_closes`. SQLite triggers refuse any update except marking it reopened once,
and refuse deletes. Reopening needs the owner and a reason, and closing again writes a new row, so the history stays.
Gateway answers that arrive after a close still update the sales (money is money); the dashboard then shows the
frozen and live figures side by side instead of hiding the difference.

## Frontend

Preact, Vite and hand-written CSS keep the shell at about 27 KB gzipped for cheap phones on slow networks. No fonts,
analytics or CDNs: nothing is requested from third parties at runtime. Hash routes avoid server rewrites. The service
worker precaches the shell, never caches `/api/`, and the "update available: reload" bar reuses `watchForUpdate` and
`showUpdateBanner` from duka-storefront.
