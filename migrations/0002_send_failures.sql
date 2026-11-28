-- How many times in a row the gateway gave no clear answer to this attempt's create request (network failure, a
-- non-JSON error page, a 5xx or a timeout). Drives the back-off between re-sends; the re-sends reuse the same
-- Idempotency-Key, so the gateway returns the existing payment instead of creating a second one.
ALTER TABLE payment_attempts ADD COLUMN send_failures INTEGER NOT NULL DEFAULT 0;
