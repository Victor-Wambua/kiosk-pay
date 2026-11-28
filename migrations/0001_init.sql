-- KioskPay schema. All money is whole KES integers; all times are UTC epoch milliseconds.
-- `day` columns are Africa/Nairobi calendar dates (YYYY-MM-DD).

CREATE TABLE shops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Display-only fallback shown when a prompt does not arrive. KioskPay never charges through it.
  fallback_kind TEXT CHECK (fallback_kind IN ('till', 'paybill')),
  fallback_number TEXT,
  fallback_account TEXT,
  max_sale_kes INTEGER NOT NULL DEFAULT 50000 CHECK (max_sale_kes BETWEEN 1 AND 150000),
  confirm_above_kes INTEGER NOT NULL DEFAULT 5000 CHECK (confirm_above_kes >= 1),
  next_ref INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'attendant')),
  -- PBKDF2-SHA256 over HMAC(PIN_PEPPER, pin). NULL means no PIN set yet (demo seed: set on first login).
  pin_hash TEXT,
  pin_salt TEXT,
  pin_iterations INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (shop_id, name)
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Generic sliding-window counters (login attempts per address, sale creation per user and per phone).
CREATE TABLE rate_events (
  bucket TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX rate_events_bucket ON rate_events(bucket, at);

-- Customers saved for one-tap reuse, only with the customer's consent. The number is encrypted (AES-GCM).
CREATE TABLE saved_customers (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  phone_hash TEXT NOT NULL,
  phone_masked TEXT NOT NULL,
  phone_enc TEXT NOT NULL,
  consent_by TEXT NOT NULL REFERENCES users(id),
  consent_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  UNIQUE (shop_id, phone_hash)
);

CREATE TABLE sales (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  ref TEXT NOT NULL,
  attendant_id TEXT NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  phone_hash TEXT NOT NULL,
  phone_masked TEXT NOT NULL,
  -- Encrypted copy kept only while a retry may be needed; wiped when the sale is final and by the cron job.
  phone_enc TEXT,
  -- The client's idempotency key for creating this sale (persisted before any gateway call).
  client_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('requesting', 'pending', 'succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review', 'voided', 'manual')),
  -- Set while the gateway holds a success callback it has not yet verified with an STK Query.
  confirming INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  receipt TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  current_attempt INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  manual_reason TEXT,
  closed_by TEXT REFERENCES users(id),
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE (shop_id, ref),
  UNIQUE (shop_id, client_key)
);
CREATE INDEX sales_day ON sales(shop_id, day);
CREATE INDEX sales_status ON sales(status);
CREATE INDEX sales_attendant ON sales(attendant_id, created_at);

-- One row per payment request sent (or about to be sent) to the gateway.
CREATE TABLE payment_attempts (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES sales(id),
  n INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  client_key TEXT NOT NULL,
  reference TEXT NOT NULL,
  -- Mock-mode scenario (demo mode only), kept so a resend after an unknown outcome is byte-for-byte the same.
  scenario TEXT,
  gateway_payment_id TEXT,
  status TEXT NOT NULL,
  confirming INTEGER NOT NULL DEFAULT 0,
  result_code INTEGER,
  result_desc TEXT,
  reason TEXT,
  receipt TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE (sale_id, n),
  UNIQUE (sale_id, client_key)
);
CREATE INDEX attempts_status ON payment_attempts(status, last_checked_at);

-- End-of-day close. A row is a frozen summary; it can only be marked reopened (once), never edited or deleted.
CREATE TABLE day_closes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  day TEXT NOT NULL,
  closed_by TEXT NOT NULL REFERENCES users(id),
  closed_at INTEGER NOT NULL,
  summary TEXT NOT NULL,
  reopened_by TEXT REFERENCES users(id),
  reopened_at INTEGER
);
CREATE INDEX day_closes_day ON day_closes(shop_id, day);

CREATE TRIGGER day_closes_no_delete BEFORE DELETE ON day_closes
BEGIN
  SELECT RAISE(ABORT, 'day_closes rows cannot be deleted');
END;

CREATE TRIGGER day_closes_frozen BEFORE UPDATE ON day_closes
WHEN OLD.reopened_at IS NOT NULL
  OR NEW.reopened_at IS NULL
  OR NEW.reopened_by IS NULL
  OR NEW.shop_id IS NOT OLD.shop_id
  OR NEW.day IS NOT OLD.day
  OR NEW.closed_by IS NOT OLD.closed_by
  OR NEW.closed_at IS NOT OLD.closed_at
  OR NEW.summary IS NOT OLD.summary
BEGIN
  SELECT RAISE(ABORT, 'a day close summary is frozen');
END;

-- Append-only audit log of logins, sales, voids, manual entries, day closes and role changes.
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id TEXT,
  at INTEGER NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  subject TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT
);
CREATE INDEX audit_at ON audit_log(shop_id, at);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
