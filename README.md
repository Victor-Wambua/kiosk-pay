# KioskPay

A mobile sales app for small kiosks. The attendant types the **customer's M-Pesa number** and the **amount**; the
customer gets an M-Pesa prompt on **their own phone** and only enters their PIN. No paybill, till or account number
to type, so fewer mistakes and shorter queues. Attendants and the owner get a dashboard with the day's figures.

It is an installable web app (PWA) built for cheap Android phones, served by one Cloudflare Worker that sits on top
of [mpesa-gateway](https://github.com/Victor-Wambua/mpesa-gateway), which it calls server-side only.

<p>
  <img src="docs/screenshots/2-number.png" width="200" alt="Number step: a big keypad and the number grouped as 0712 345 678">
  <img src="docs/screenshots/5-confirming.png" width="200" alt="Status screen saying Confirming the payment, not Paid">
  <img src="docs/screenshots/6-paid.png" width="200" alt="Paid, verified by the gateway, with the M-Pesa receipt">
  <img src="docs/screenshots/8-dashboard.png" width="200" alt="Dashboard with verified total, comparisons and outcomes">
</p>

## What it is, and what it is not

- **It is** a working sale flow, dashboard and owner tools, tested against a deterministic stand-in for the gateway.
- **It does not move real money.** The demo runs against the owner's `mpesa-gateway` in **mock mode** (no prompt is
  sent; results are simulated). The gateway also has a separate Safaricom **sandbox** instance. Against that sandbox
  two payments have been completed with a PIN (KES 1 each, 2026-11-28, both by the owner on their own numbers; the
  second through the Duka storefront after a cancelled first attempt). In the first, the success callback arrived
  after about 9 seconds and the gateway only marked it succeeded once its STK Query agreed, about 30 seconds after
  the push. Two is still a small sample. Whether a sandbox success debits a real wallet has **not** been checked.
- A real kiosk needs a live till or paybill through Safaricom's Daraja "Go Live" process. That has not been done.
- English only for now. All copy lives in `web/src/strings.ts` so Kiswahili can be added.
- One shop, one owner (or more), several attendants. Amount only per sale; no items.

## The sale flow

1. **New sale** (one big button; today's verified total underneath).
2. **Customer's number** on an on-screen keypad. Accepts `07XXXXXXXX`, `01XXXXXXXX` and `2547XXXXXXXX`, validates as
   you type and shows it grouped (`0712 345 678`) so the customer can read it back. Saved customers (only with
   consent) are one tap.
3. **Amount** on a big keypad, whole shillings, up to the shop's limit; amounts over a threshold get a confirm step.
4. **Request payment.** The status screen follows the sale's real state:

   | Screen says                          | When                                                                                                                                                                                                                                                                       |
   | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Sending the request                  | The sale is stored and the gateway has not answered yet (normally a second or two).                                                                                                                                                                                        |
   | **No answer yet** (after about 8 s)  | The gateway has not given a clear answer to the request (network failure, an error page, a 5xx, a timeout). Says "Cannot reach the payment service yet. We are still trying. As far as we know nothing has been charged." with a timer, **Retry now** and **Cancel sale**. |
   | Waiting for the customer (countdown) | Gateway `pending`, no reply yet. The countdown is the gateway's own deadline.                                                                                                                                                                                              |
   | **Confirming the payment**           | Gateway still `pending` but M-Pesa has replied; the gateway is verifying with an STK Query. About 20 s after the callback in the first sandbox payment; two samples are too few to say more. Never shown as Paid.                                                          |
   | **Paid** (receipt, amount, time)     | Gateway `succeeded`. Only then.                                                                                                                                                                                                                                            |
   | Cancelled by the customer            | Gateway `cancelled`.                                                                                                                                                                                                                                                       |
   | No response in time                  | Gateway `timed_out`.                                                                                                                                                                                                                                                       |
   | Payment failed (with the reason)     | Gateway `failed`, or the gateway refused the request.                                                                                                                                                                                                                      |
   | **Needs a person to check**          | Gateway `needs_review` (for example a late success or a reply that the check contradicts), or no clear answer from the gateway for 120 s (see below). Never Paid, no retry.                                                                                                |

   **Retry** sends a new prompt (new idempotency key, same customer and amount; after "no response" it first warns that
   a late approval of the first prompt would also be charged). **Cancel sale** is always possible; if the gateway later
   reports a success anyway, the sale becomes Paid with a flag under "Needs attention".

5. **Prompt not arriving?** The screen shows the shop's till or paybill (display only) and the attendant can **mark
   the sale as paid another way** with a required reason. These are `manual`: never counted in verified totals, only in
   a separate "recorded by hand" figure. Not offered while the gateway is confirming a reply.

**No double charge.** The sale and its gateway `Idempotency-Key` are stored in D1 before the gateway is called. A
double tap or a retried request with the same client key returns the same sale. If the gateway's answer is lost, the
server re-sends the same request with the same key, so the gateway returns the existing payment instead of sending a
second prompt. A reload during a sale finds it again ("A sale is still waiting").

**When the gateway cannot be reached** while a sale is being created (network failure, a non-JSON or HTML error page
such as Cloudflare error 1042 with HTTP 404, a 5xx, or a timeout), the outcome is unknown: KioskPay never says paid or
failed, and the sale stays `requesting`.

- The server re-sends the create on later status polls and from the cron job, always with the **same** idempotency
  key, backing off between tries: 2 s, 4 s, 8 s, then every 15 s. **Retry now** re-sends at once, still with the same key.
- After about 8 seconds the status screen says "Cannot reach the payment service yet. We are still trying. As far as we
  know nothing has been charged.", with the time spent and the time left, **Retry now** and **Cancel sale**. It does
  not offer the till or "paid another way" while the outcome is unknown.
- If the gateway answers late, the sale carries on normally (waiting, then "Confirming the payment", then Paid).
- After **120 seconds** (the gateway's 90 s payment window plus a 30 s margin) with no clear answer, the sale becomes
  `needs_review`: "Check with the customer and your M-Pesa statement before trying again; do not assume it was not
  charged." Nothing is sent again after that, so no new prompt can appear after the attendant was told to check.
- **Cancel sale** stays possible while `requesting`, but warns that the request may already have reached the gateway and
  that the customer may have a prompt: check with the customer and the M-Pesa statement before taking payment another
  way. The sale is flagged under "Needs attention" and is not re-sent.

**Offline**: the app says so, switches off **Request payment**, never queues a payment, and keeps the last dashboard
figures on screen with their age.

## Architecture

```
 Attendant's phone (PWA)                 Cloudflare Worker (Hono)                 mpesa-gateway
 ┌───────────────────────┐  same-origin  ┌───────────────────────────┐  Bearer secret key  ┌──────────────┐
 │ keypad, status, dash  │ ────────────▶ │ /api/*  auth, sales, dash │ ──────────────────▶ │ /v1/payments │
 │ service worker (shell)│ ◀──────────── │ static assets (dist/web)  │ ◀────────────────── │ (mock or     │
 └───────────────────────┘  cookie+CSRF  │ cron: settle open sales   │   status, receipt   │  sandbox)    │
                                         └────────────┬──────────────┘                     └──────────────┘
                                                      │ D1: shops, users, sessions, sales,
                                                      │ payment_attempts, saved_customers,
                                                      ▼ day_closes, audit_log (append-only)
```

- The browser never calls the gateway. The secret key is a Worker secret. All gateway calls go through
  `worker/gateway/http.ts`; tests use `stub/gateway.ts` instead.
- The gateway is the source of truth for money. KioskPay keeps its own `sales` table for shop-level accounting.
- Each sale's reference is short and unique, as Safaricom shows at most 12 characters: `K-0042`, and `K-0042-2` for a retry.
- A cron job every minute re-checks sales left waiting (for example the app was closed), re-sends creates that got no
  clear answer (same idempotency key) and recently timed-out ones,
  because a late success can still turn up at the gateway.

## Roles

|                                                                                       | Attendant | Owner |
| ------------------------------------------------------------------------------------- | --------- | ----- |
| Take sales, retry, cancel, record by hand                                             | yes       | yes   |
| Dashboard: shop totals and outcomes                                                   | yes       | yes   |
| Sales lists and "needs attention" items                                               | own sales | all   |
| Per-attendant figures                                                                 | no        | yes   |
| Close the day                                                                         | yes       | yes   |
| Reopen a closed day (with a reason)                                                   | no        | yes   |
| People (add, PIN reset, role, remove access), shop settings, CSV export, activity log | no        | yes   |

Sign-in is a name and a 6-digit PIN. Five wrong PINs lock that person out for 30 s, doubling with each further miss
(capped at an hour); 20 failed sign-ins from one address in 15 minutes are refused. Sessions are signed tokens in an
HttpOnly, Secure, SameSite=Strict cookie, with a CSRF token on every change. After 3 minutes without use the app locks
and needs the PIN (the server enforces the same limit); five wrong PINs on the lock screen end the session.

## Privacy

- Customer numbers are stored only as a keyed hash and a masked copy (`07** *** 678`). The full number goes to the
  gateway for the prompt. A short-lived encrypted copy (AES-GCM) is kept on an unfinished sale so a retry can reuse it,
  and is deleted when the sale is final, or after two hours at most.
- Saving a customer for one-tap reuse is **opt-in**: the attendant must tick that the customer agreed. The number is
  stored encrypted and only the masked copy ever reaches the app. Delete any saved customer from the list, or use
  **Forget this number** while selling.
- Logs, the audit log and the CSV export never contain full numbers, PINs, keys or tokens.
- Limits: a per-shop maximum per sale (default KES 50,000, at most the gateway's 150,000), a confirm step above a
  threshold (default 5,000), 30 sales per attendant and 5 requests per customer number per 10 minutes.

## Dashboard definitions

- **Collected via M-Pesa, verified by the gateway**: the sum of sales whose status is `succeeded` at the gateway.
- **Recorded by hand (not verified)**: sales marked as paid another way. Shown separately, never added in.
- **Success rate**: paid sales / requested sales, where "requested" is every sale that has an outcome (sales still
  waiting are left out). A sale retried three times is one sale.
- **Comparisons**: for today, yesterday and the same weekday last week **up to the same time of day**; for a past
  day, whole days. Shown with the numbers and the words up/down, never colour alone.
- **Busiest hour**: most paid sales. **Slowest hour**: fewest paid sales between the day's first and last sale.
- **Needs attention**: `needs_review`, late successes, reply/check mismatches, success after a cancel or a manual
  entry, a late answer on an earlier prompt, and sales stuck waiting 2 minutes past their deadline.
- Times are Africa/Nairobi; a sale belongs to the Nairobi day and hour it was **created** in. Money is whole KES.
- **End-of-day close** freezes a summary in D1 (a trigger refuses edits and deletes). It is refused while a sale is
  still waiting. Reopening is owner-only, needs a reason and is audited; if late gateway answers change a closed day,
  the dashboard shows the live figures next to the frozen ones.

## Verified, and not

Verified by automated tests (no test calls a real gateway):

- **112 API and unit tests** (Vitest in the Workers runtime with a real local D1): sign-in, lockout and back-off,
  per-address limits, CSRF, cookies, roles, inactivity lock, audit log immutability, every gateway state including
  `needs_review` and `timed_out`, the "confirming" window (a success held `pending` for 35 s after the callback),
  idempotency under five simultaneous taps, lost answers, retries, late answers on earlier prompts, a gateway that
  cannot be reached (network failure, HTML 404 error page, HTML 502, JSON 503, timeout: outcome unknown, same-key
  re-sends creating exactly one payment, back-off, recovery, `needs_review` after 120 s, cancelling with a warning), insights maths,
  Nairobi day boundaries, day close freeze, CSV masking, saved-customer consent and deletion, phone and amount parsing.
- **11 end-to-end tests** (Playwright with the gateway stubbed): sale to Paid, cancel and retry, timeout, needs
  review, an unreachable gateway (the plain message, Retry now, Cancel with its warning, recovery without a second prompt), reload without a second prompt, offline, inactivity lock, attendant vs owner views, a 320 px screen, and
  axe accessibility checks on the main screens.

Not verified:

- The automated tests use a stub that follows the gateway's documented contract and mock scenarios; its result
  descriptions are illustrative. No test calls a real gateway.
- Seen once against the sandbox from this app (2026-11-28): KioskPay's own sandbox deployment sent a real prompt that
  reached the owner's phone. It was not approved in time: M-Pesa answered ResultCode 1037, "No response from user",
  26 seconds after the push, and both the gateway and KioskPay recorded `timed_out`. That is one observation of the
  no-response path. A KioskPay sale approved with a PIN against the sandbox has not been observed. The two
  PIN-approved sandbox payments above went through the gateway and the Duka storefront, not through this app.
- Whether a sandbox success debits a real wallet has not been checked.
- The unreachable-gateway handling is tested only with stubs and fake network failures. The 120 s limit (90 s gateway
  window plus a 30 s margin) is a chosen value, not a measured one. A "needs a person to check" sale of this kind
  has not been resolved against real M-Pesa statements.
- No live till or paybill, no real customer, no real money.
- Not tested on a physical low-end Android phone or a real 2G connection. The shell is about **27 KB gzipped**
  (JS 22.3 KB, CSS 3.9 KB, HTML 0.5 KB).
- PIN hashing cost was measured in Node on an Apple M4, not on Cloudflare (see `docs/DECISIONS.md`).

## Run it locally (stubbed gateway)

Needs Node 22.18 or newer (the stub is plain TypeScript run by Node).

```sh
npm ci
npm run stub      # terminal 1: the local gateway stub on 127.0.0.1:8788 (no network)
npm run dev       # terminal 2: builds the PWA, creates a local D1 with the demo shop, serves http://localhost:8790
```

`npm run dev` copies `.dev.vars.example` to `.dev.vars` (fake values only). Sign in with the demo PINs shown on the
login screen. For UI work with hot reload, also run `npm run dev:web` (Vite on 5173, proxying `/api`).

Checks: `npm run check` (lint, typecheck, tests), `npm run test:e2e` (starts its own stub and server; set
`PW_CHROMIUM` to use a local Chromium), `npm run build` (PWA + `wrangler deploy --dry-run`), `npm run screenshots`.

## Deploy (for the owner)

Nothing has been deployed and no Cloudflare resources or secrets have been created by this repo.

1. `npx wrangler d1 create kiosk-pay` and paste the `database_id` into `wrangler.jsonc`.
2. `npx wrangler d1 migrations apply DB --remote`
3. For the demo shop: `npx wrangler d1 execute DB --remote --file seed/demo.sql` (otherwise set `SETUP_TOKEN` and
   create the shop from the app's setup screen).
4. Set the secrets:

   ```sh
   npx wrangler secret put GATEWAY_SECRET_KEY   # the gateway's secret API key for the demo merchant
   npx wrangler secret put SESSION_SECRET       # random, at least 32 characters
   npx wrangler secret put PIN_PEPPER           # random, at least 16 characters; changing it invalidates all PINs
   npx wrangler secret put DATA_SECRET          # random, at least 32 characters; changing it makes saved customers unreadable
   npx wrangler secret put SETUP_TOKEN          # optional, only for a deployment without the demo seed
   ```

5. Variables in `wrangler.jsonc`: `GATEWAY_URL` (default: the mock gateway), `DEMO_MODE` (`"true"` shows demo PINs
   and the mock-scenario picker), `IDLE_LOCK_SECONDS` (default 180).
6. `npm run build && npx wrangler deploy`

Pointing `GATEWAY_URL` at the sandbox instance (`https://gateway-sbx.victorwambua004.workers.dev`) switches the
banner to a stronger warning, because that instance can send a real prompt to a real phone.

## Free-plan limits

Cloudflare's free plan (as documented when this was written): 10 ms CPU per request, 50 subrequests per invocation,
100,000 requests per day. A request does a few indexed D1 queries and at most one gateway call; sign-in does one
PBKDF2 hash (about 1.7 ms measured on an M4). The status screen polls every 1.5 s while a sale waits (about 10 to 60
requests per sale), so roughly 1,000 sales a day fit. The cron job checks at most 35 payments per run.

## Licence

MIT
