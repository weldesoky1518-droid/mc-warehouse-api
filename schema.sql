-- MC Warehouse — D1 schema (SQLite)
CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, name TEXT, role TEXT, extra TEXT DEFAULT '', active INTEGER DEFAULT 1, pin_hash TEXT, salt TEXT, failed INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0, last_login INTEGER DEFAULT 0, lang TEXT DEFAULT 'ar');
CREATE TABLE IF NOT EXISTS roles (role TEXT PRIMARY KEY, perms TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, user TEXT, action TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS products (upc TEXT PRIMARY KEY, sku TEXT, title TEXT, category TEXT, season TEXT, erp_qty INTEGER DEFAULT 0, in_erp INTEGER DEFAULT 1, location TEXT DEFAULT '', location2 TEXT DEFAULT '', shopify INTEGER, updated INTEGER);
CREATE INDEX IF NOT EXISTS ix_products_sku ON products(sku);
CREATE TABLE IF NOT EXISTS shopify_variants (id INTEGER PRIMARY KEY AUTOINCREMENT, upc TEXT, sku TEXT, title TEXT, available INTEGER DEFAULT 0, gen INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_sv_upc ON shopify_variants(upc);
CREATE TABLE IF NOT EXISTS orders (num TEXT PRIMARY KEY, oid TEXT, created INTEGER, cdate TEXT, cancelled INTEGER DEFAULT 0, tags TEXT DEFAULT '', subtotal REAL DEFAULT 0, shipping REAL DEFAULT 0, financial TEXT DEFAULT '', gateways TEXT DEFAULT '', cod INTEGER DEFAULT 0, fulfillment TEXT DEFAULT '', tracking TEXT DEFAULT '', gen INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS order_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, num TEXT, sku TEXT, upc TEXT, qty INTEGER, unful INTEGER, title TEXT, variant TEXT, ptype TEXT, issue TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS ix_ol_num ON order_lines(num);
CREATE TABLE IF NOT EXISTS picking (k TEXT PRIMARY KEY, num TEXT, cdate TEXT, category TEXT, location TEXT, location2 TEXT, qty INTEGER, sku TEXT, cs TEXT, title TEXT, upc TEXT, flags TEXT, short INTEGER DEFAULT 0, ready INTEGER DEFAULT 1, done INTEGER DEFAULT 0, done_by TEXT, done_at INTEGER, prio INTEGER DEFAULT 0, oid TEXT);
CREATE INDEX IF NOT EXISTS ix_pick_num ON picking(num);
CREATE TABLE IF NOT EXISTS holds (num TEXT PRIMARY KEY, reason TEXT, status TEXT, by TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS barcode_gaps (id INTEGER PRIMARY KEY AUTOINCREMENT, num TEXT, sku TEXT, variant TEXT, bc TEXT, su TEXT, issue TEXT, used TEXT);
CREATE TABLE IF NOT EXISTS locations (code TEXT PRIMARY KEY, warehouse TEXT, cabinet TEXT, shelf TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS import_stage (kind TEXT, seq INTEGER, i INTEGER, row TEXT);
CREATE TABLE IF NOT EXISTS courier (waybill TEXT PRIMARY KEY, status TEXT, type TEXT, num TEXT, account TEXT, collected TEXT, signed TEXT, reason TEXT, cod REAL, pieces INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, kind TEXT, summary TEXT, payload TEXT, by TEXT, at INTEGER, status TEXT DEFAULT 'open');
CREATE TABLE IF NOT EXISTS ai_usage (day TEXT PRIMARY KEY, n INTEGER DEFAULT 0);
-- المرحلة B1
CREATE TABLE IF NOT EXISTS count_results (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, t INTEGER, user TEXT, location TEXT, upc TEXT, title TEXT, expected INTEGER, counted INTEGER, diff INTEGER, status TEXT);
CREATE INDEX IF NOT EXISTS ix_count_t ON count_results(t);
CREATE TABLE IF NOT EXISTS handover (waybill TEXT PRIMARY KEY, t INTEGER, user TEXT, num TEXT, status TEXT, note TEXT);
