-- Demo data: a synthetic shop with an owner and two attendants. Safe to run more than once.
-- PIN hashes are NULL on purpose: in demo mode (DEMO_MODE=true) the first login with the published demo PIN
-- sets the hash, because the hash depends on the PIN_PEPPER secret that a SQL file cannot know.
INSERT OR IGNORE INTO shops (id, name, fallback_kind, fallback_number, fallback_account, max_sale_kes, confirm_above_kes, next_ref, created_at)
VALUES ('shop_demo', 'Mwangi''s Kiosk', 'till', '000000', NULL, 50000, 5000, 1, 1796428800000);

INSERT OR IGNORE INTO users (id, shop_id, name, role, created_at)
VALUES ('usr_owner', 'shop_demo', 'Joseph Mwangi', 'owner', 1796428800000);
INSERT OR IGNORE INTO users (id, shop_id, name, role, created_at)
VALUES ('usr_achieng', 'shop_demo', 'Achieng', 'attendant', 1796428800000);
INSERT OR IGNORE INTO users (id, shop_id, name, role, created_at)
VALUES ('usr_brian', 'shop_demo', 'Brian', 'attendant', 1796428800000);
