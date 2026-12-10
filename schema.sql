-- MC Warehouse — D1 schema (SQLite)
CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, name TEXT, role TEXT, extra TEXT DEFAULT '', active INTEGER DEFAULT 1, pin_hash TEXT, salt TEXT, failed INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0, last_login INTEGER DEFAULT 0, lang TEXT DEFAULT 'ar', pw_v INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS roles (role TEXT PRIMARY KEY, perms TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, user TEXT, action TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS products (upc TEXT PRIMARY KEY, sku TEXT, title TEXT, category TEXT, season TEXT, erp_qty INTEGER DEFAULT 0, in_erp INTEGER DEFAULT 1, location TEXT DEFAULT '', location2 TEXT DEFAULT '', shopify INTEGER, updated INTEGER, gender TEXT DEFAULT '', color TEXT DEFAULT '', size TEXT DEFAULT '', price REAL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_products_sku ON products(sku);
CREATE TABLE IF NOT EXISTS shopify_variants (id INTEGER PRIMARY KEY AUTOINCREMENT, vid TEXT, upc TEXT, sku TEXT, title TEXT, available INTEGER DEFAULT 0, gen INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_sv_upc ON shopify_variants(upc);
CREATE TABLE IF NOT EXISTS orders (num TEXT PRIMARY KEY, oid TEXT, created INTEGER, cdate TEXT, cancelled INTEGER DEFAULT 0, tags TEXT DEFAULT '', subtotal REAL DEFAULT 0, shipping REAL DEFAULT 0, financial TEXT DEFAULT '', gateways TEXT DEFAULT '', cod INTEGER DEFAULT 0, fulfillment TEXT DEFAULT '', tracking TEXT DEFAULT '', gen INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS order_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, num TEXT, sku TEXT, upc TEXT, qty INTEGER, unful INTEGER, title TEXT, variant TEXT, ptype TEXT, issue TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS ix_ol_num ON order_lines(num);
CREATE INDEX IF NOT EXISTS ix_ol_unful ON order_lines(num) WHERE unful>0;
CREATE INDEX IF NOT EXISTS ix_products_loc ON products(location) WHERE location<>'';
CREATE TABLE IF NOT EXISTS picking (k TEXT PRIMARY KEY, num TEXT, cdate TEXT, category TEXT, location TEXT, location2 TEXT, qty INTEGER, sku TEXT, cs TEXT, title TEXT, upc TEXT, flags TEXT, short INTEGER DEFAULT 0, ready INTEGER DEFAULT 1, done INTEGER DEFAULT 0, done_by TEXT, done_at INTEGER, prio INTEGER DEFAULT 0, oid TEXT);
CREATE INDEX IF NOT EXISTS ix_pick_num ON picking(num);
CREATE TABLE IF NOT EXISTS holds (num TEXT PRIMARY KEY, reason TEXT, status TEXT, by TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS barcode_gaps (id INTEGER PRIMARY KEY AUTOINCREMENT, num TEXT, sku TEXT, variant TEXT, bc TEXT, su TEXT, issue TEXT, used TEXT);
CREATE TABLE IF NOT EXISTS locations (code TEXT PRIMARY KEY, warehouse TEXT, section TEXT DEFAULT '', cabinet TEXT, shelf TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS import_stage (kind TEXT, seq INTEGER, i INTEGER, row TEXT);
CREATE TABLE IF NOT EXISTS courier (waybill TEXT PRIMARY KEY, status TEXT, type TEXT, num TEXT, account TEXT, collected TEXT, signed TEXT, reason TEXT, cod REAL, pieces INTEGER, updated INTEGER, items TEXT DEFAULT '', returned_in TEXT DEFAULT '', last_scan TEXT DEFAULT '', vip INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, fee REAL DEFAULT 0, first_seen INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, kind TEXT, summary TEXT, payload TEXT, by TEXT, at INTEGER, status TEXT DEFAULT 'open');
CREATE TABLE IF NOT EXISTS ai_usage (day TEXT PRIMARY KEY, n INTEGER DEFAULT 0);
-- المرحلة B1
CREATE TABLE IF NOT EXISTS count_results (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, t INTEGER, user TEXT, location TEXT, upc TEXT, title TEXT, expected INTEGER, counted INTEGER, diff INTEGER, status TEXT);
CREATE INDEX IF NOT EXISTS ix_count_t ON count_results(t);
CREATE TABLE IF NOT EXISTS handover (waybill TEXT PRIMARY KEY, t INTEGER, user TEXT, num TEXT, status TEXT, note TEXT);

CREATE TABLE IF NOT EXISTS receiving_data (code TEXT, upc TEXT, qty INTEGER, descr TEXT);
CREATE INDEX IF NOT EXISTS ix_rd_code ON receiving_data(code);
CREATE TABLE IF NOT EXISTS receiving_scan (id INTEGER PRIMARY KEY AUTOINCREMENT, upc TEXT, t INTEGER, user TEXT, code TEXT, status TEXT, location TEXT);
CREATE INDEX IF NOT EXISTS ix_rs_code ON receiving_scan(code);
CREATE TABLE IF NOT EXISTS receiving_sessions (code TEXT PRIMARY KEY, user TEXT, closed_at INTEGER, note TEXT);
CREATE TABLE IF NOT EXISTS returns_scan (id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT, upc TEXT, t INTEGER, user TEXT, num TEXT DEFAULT '', match TEXT DEFAULT '', awb TEXT DEFAULT '', putaway INTEGER DEFAULT 0, location TEXT, cond TEXT);
CREATE INDEX IF NOT EXISTS ix_ret_sid ON returns_scan(sid);
CREATE TABLE IF NOT EXISTS scan_seen (id TEXT PRIMARY KEY, t INTEGER);
CREATE TABLE IF NOT EXISTS exceptions (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT, type TEXT, ref TEXT, upc TEXT, expected INTEGER, actual INTEGER, diff INTEGER, status TEXT DEFAULT 'Open', resolved_by TEXT DEFAULT '', note TEXT DEFAULT '', assigned TEXT DEFAULT '', closed_at INTEGER DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS ux_exc ON exceptions(type, ref, upc);
CREATE TABLE IF NOT EXISTS adjustments (id TEXT PRIMARY KEY, date TEXT, upc TEXT, qty INTEGER, reason TEXT, status TEXT DEFAULT '', requested_by TEXT, decided_by TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS pick_log (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, date TEXT, user TEXT, num TEXT, upc TEXT, action TEXT, qty INTEGER);
CREATE INDEX IF NOT EXISTS ix_pl_date ON pick_log(date);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sv_vid ON shopify_variants(vid);

CREATE TABLE IF NOT EXISTS catalog (vid TEXT PRIMARY KEY, price REAL, ptype TEXT, tags TEXT, handle TEXT) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS place_rules (prefix TEXT PRIMARY KEY, place TEXT NOT NULL);
