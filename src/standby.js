// قاعدة بيانات احتياطية جوه Cloudflare (Durable Object بـ SQLite) بحدود يومية منفصلة عن D1.
// الفكرة: كل كتابة بتتنفذ على D1 وبتتنسخ على الاحتياطي. لو D1 رفضت بسبب الحد اليومي، التطبيق بيكمّل على الاحتياطي
// (قراءة وكتابة)، والكتابات بتتسجل في دفتر (journal) وبتتعاد على D1 أول ما ترجع.
import { isLimitErr, err } from './util.js';

const READ_RX = /^\s*(select|with|explain)\b/i, DDL_RX = /^\s*(create|alter|drop|pragma|vacuum|reindex|analyze)\b/i;
const isRead = q => READ_RX.test(q), isDDL = q => DDL_RX.test(q);
const norm = v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

/** ترتيب النسخ الأولي: الأساسي الأول، والكبير (أصناف Shopify) في الآخر */
const PRIORITY = ['config', 'roles', 'users', 'kv', 'locations', 'place_rules', 'putaway_rules', 'holds', 'products', 'picking', 'orders', 'order_lines', 'courier', 'handover', 'adjustments', 'exceptions', 'proposals', 'count_results', 'receiving_data', 'receiving_sessions', 'receiving_scan', 'returns_scan', 'scan_seen', 'ai_usage', 'barcode_gaps', 'pick_log', 'audit', 'catalog', 'shopify_variants'];
const OPTIONAL = new Set(['catalog', 'shopify_variants', 'audit', 'pick_log', 'import_stage']); // مش لازم لتشغيل الطوارئ الأساسي
const SKIP_TABLES = new Set(['import_stage', 'sqlite_sequence', '_cf_KV']);
const SKIP_INDEX = new Set(['ix_sv_upc']);           // فهرس مش مهم للطوارئ (بيوفّر كتابات)
const DAY_BUDGET = 55000;                            // كتابات النسخ الأولي في اليوم (الحد اليومي 100 ألف)
const CHUNK = 250;

/* ======================= الـ Durable Object ======================= */
export class Standby {
  constructor(state) {
    this.state = state; this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS _meta(k TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS _journal(id INTEGER PRIMARY KEY AUTOINCREMENT, b INTEGER, q TEXT, p TEXT)');
  }
  async fetch(request) {
    try { return json({ ok: true, r: this.op(await request.json()) }); }
    catch (e) { return json({ ok: false, error: String((e && e.message) || e) }); }
  }
  one(q, p) {
    const cur = this.sql.exec(q, ...(p || []).map(norm)), cols = cur.columnNames, rows = Array.from(cur.raw()), out = { cols, rows };
    if (!isRead(q)) { const c = Array.from(this.sql.exec('SELECT changes() c, last_insert_rowid() r').raw())[0]; out.changes = c[0]; out.rowid = c[1]; }
    return out;
  }
  op(b) {
    switch (b.op) {
      case 'exec': {
        const out = [], body = () => { for (const s of b.list) { out.push(this.one(s.q, s.p)); if (b.j && !isRead(s.q) && !isDDL(s.q)) this.sql.exec('INSERT INTO _journal(b,q,p) VALUES(?,?,?)', b.b || 0, s.q, JSON.stringify(s.p || [])); } };
        if (b.list.length > 1 || b.list.some(s => !isRead(s.q))) this.state.storage.transactionSync(body); else body();
        return out;
      }
      case 'meta': return Object.fromEntries(Array.from(this.sql.exec('SELECT k,v FROM _meta').raw()));
      case 'metaSet': { for (const [k, v] of Object.entries(b.kv || {})) { const cur = Array.from(this.sql.exec('SELECT v FROM _meta WHERE k=?', k).raw())[0]; if (v === null) { if (cur) this.sql.exec('DELETE FROM _meta WHERE k=?', k); } else if (!cur || cur[0] !== String(v)) this.sql.exec('INSERT INTO _meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)); } return true; }
      case 'journalPeek': return Array.from(this.sql.exec('SELECT id,b,q,p FROM _journal ORDER BY id LIMIT ?', b.limit || 400).raw()).map(r => ({ id: r[0], b: r[1], q: r[2], p: JSON.parse(r[3] || '[]') }));
      case 'journalAck': this.sql.exec('DELETE FROM _journal WHERE id<=?', b.upto); return true;
      case 'journalCount': return Array.from(this.sql.exec('SELECT COUNT(*) FROM _journal').raw())[0][0];
      case 'wipeTable': this.sql.exec('DELETE FROM ' + String(b.t).replace(/[^A-Za-z0-9_]/g, '')); return true;
      default: throw new Error('op غير معروف');
    }
  }
}

/* ======================= الغلاف حوالين env.DB ======================= */
const G = { st: null, t: 0 };   // حالة مشتركة جوه الـ isolate (بتتجدد كل دقيقة)
const rowsOf = r => r.rows.map(a => { const o = {}; r.cols.forEach((c, i) => o[c] = a[i]); return o; });
const asD1 = r => ({ results: rowsOf(r), success: true, meta: { changes: r.changes || 0, last_row_id: r.rowid || 0, rows_read: 0, rows_written: 0 } });

class Stmt {
  constructor(sb, q, p) { this.sb = sb; this.q = q; this.p = p; }
  bind(...p) { return new Stmt(this.sb, this.q, p); }
  async all() { return (await this.sb.run([this], false))[0]; }
  async first(col) { const r = (await this.sb.run([this], false))[0], row = r.results[0] || null; return col ? (row ? row[col] : null) : row; }
  async run() { return (await this.sb.run([this], false))[0]; }
}

class SB {
  constructor(env) {
    this.env = env; this.d1 = env.DB; this.served = false; this.bseq = 0;
    this.stub = env.STANDBY.get(env.STANDBY.idFromName('main'));
  }
  async call(body) {
    const res = await this.stub.fetch('https://standby/op', { method: 'POST', body: JSON.stringify(body) }), j = await res.json();
    if (!j.ok) throw new Error(j.error);
    return j.r;
  }
  async meta(force) {
    if (!force && G.st && Date.now() - G.t < 60000) return G.st;
    try { G.st = await this.call({ op: 'meta' }); } catch (e) { G.st = { _err: String(e.message || e) }; }
    G.t = Date.now(); return G.st;
  }
  async setMeta(kv) { await this.call({ op: 'metaSet', kv }); if (G.st) { for (const [k, v] of Object.entries(kv)) { if (v === null) delete G.st[k]; else G.st[k] = String(v); } } }
  /** مسموح نحوّل للاحتياطي؟ (النسخة الأساسية كاملة) */
  canServe(m) { return m.schema_ready === '1' && m.core_done === '1' && m.enabled !== '0'; }
  async run(list, batch) {
    const m = await this.meta(), stmts = list.map(s => ({ q: s.q, p: (s.p || []).map(norm) })), write = stmts.some(s => !isRead(s.q));
    if (m.failover === '1' && this.canServe(m)) return this.onStandby(stmts, write);
    let out;
    try { out = batch || stmts.length > 1 ? await this.d1.batch(list.map(s => this.d1.prepare(s.q).bind(...(s.p || [])))) : [await runOne(this.d1, list[0])]; }
    catch (e) {
      if (isLimitErr(e) && this.canServe(m)) { await this.failover('limit', String(e.message || e).slice(0, 160)); return this.onStandby(stmts, write); }
      throw e;
    }
    if (write && m.schema_ready === '1' && m.enabled !== '0') await this.mirror(stmts);
    return out;
  }
  async onStandby(stmts, write) {
    this.served = true;
    const res = await this.call({ op: 'exec', list: stmts, j: write ? 1 : 0, b: Date.now() * 1000 + (this.bseq++ % 1000) });
    return res.map(asD1);
  }
  async mirror(stmts) {
    const list = stmts.filter(s => !isRead(s.q) && !isDDL(s.q) && !skipMirror(s));
    if (!list.length) return;
    try { await this.call({ op: 'exec', list, j: 0 }); }
    catch (e) { try { await this.setMeta({ mirror_err: String(e.message || e).slice(0, 200), mirror_err_at: new Date().toISOString(), drift: '1' }); } catch (x) { } }
  }
  async failover(reason, detail) {
    await this.setMeta({ failover: '1', fo_since: new Date().toISOString(), fo_reason: reason, fo_detail: detail || '', fo_until: null });
  }
}
async function runOne(d1, s) {
  const st = d1.prepare(s.q).bind(...(s.p || []));
  return isRead(s.q) ? st.all() : st.run();
}
/** كتابات مالهاش لازمة في الاحتياطي: كاش الاستعلامات والحالات المؤقتة */
function skipMirror(s) {
  if (/\bkv\b/i.test(s.q)) { if (/LIKE\s+'(seen|c):%'/i.test(s.q)) return true; const k = String((s.p || [])[0] || ''); if (/^(c:|seen:|job_|home_cache$)/.test(k)) return true; }
  return /\bimport_stage\b/i.test(s.q);
}

export function withStandby(env) {
  if (!env || !env.STANDBY || env.__sb) return env;
  const sb = new SB(env), db = { prepare: q => new Stmt(sb, q, []), batch: async list => sb.run(list, true), _raw: env.DB };
  return Object.assign({}, env, { DB: db, D1: env.DB, __sb: sb });
}
export const standbyServed = env => !!(env && env.__sb && env.__sb.served);

/* ======================= النسخ الأولي + الاسترجاع (من الـ cron) ======================= */
const pkOf = ddl => {
  const m = /\(([\s\S]*)\)\s*(WITHOUT ROWID)?\s*;?\s*$/i.exec(String(ddl || '')); if (!m) return { pk: null };
  const cols = m[1].split(/,(?![^(]*\))/).map(s => s.trim());
  for (const c of cols) if (/PRIMARY KEY/i.test(c) && !/^PRIMARY KEY/i.test(c)) return { pk: c.split(/\s+/)[0].replace(/["`\[\]]/g, ''), noRowid: !!m[2] };
  return { pk: null, noRowid: !!m[2] };
};
const today = () => new Date().toISOString().slice(0, 10);

/** استدعاء من الـ cron كل 5 دقايق. بيرجّع وصف اللي اتعمل (للاختبار) */
export async function standbyCron(env, MIGRATIONS) {
  const sb = env.__sb; if (!sb) return 'off';
  let m = await sb.meta(true); if (m._err) return 'unreachable';
  if (m.enabled === '0') return 'disabled';
  if (m.failover === '1') return recover(sb, m);
  if (m.schema_ready !== '1') return seedSchema(sb);
  if (MIGRATIONS && Number(m.mig_n || 0) < MIGRATIONS.length) { for (let i = Number(m.mig_n || 0); i < MIGRATIONS.length; i++) { try { await sb.call({ op: 'exec', list: [{ q: MIGRATIONS[i], p: [] }], j: 0 }); } catch (e) { /* موجود */ } } await sb.setMeta({ mig_n: MIGRATIONS.length }); }
  if (m.seed_done !== '1') return seedStep(sb, m);
  return 'ok';
}

async function seedSchema(sb) {
  const rows = (await sb.d1.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all()).results;
  const tables = rows.filter(r => r.type === 'table' && !SKIP_TABLES.has(r.name)), idx = rows.filter(r => r.type === 'index' && !SKIP_INDEX.has(r.name) && !SKIP_TABLES.has(r.tbl_name));
  const info = {};
  for (const t of tables) { const p = pkOf(t.sql); info[t.name] = { pk: p.pk, idx: idx.filter(i => i.tbl_name === t.name).length + (/UNIQUE/i.test(t.sql) ? 1 : 0) }; }
  const list = [...tables.map(t => ({ q: t.sql.replace(/^CREATE TABLE\s+(?!IF NOT EXISTS)/i, 'CREATE TABLE IF NOT EXISTS '), p: [] })), ...idx.map(i => ({ q: i.sql.replace(/^CREATE (UNIQUE )?INDEX\s+(?!IF NOT EXISTS)/i, 'CREATE $1INDEX IF NOT EXISTS '), p: [] }))];
  for (const s of list) await sb.call({ op: 'exec', list: [s], j: 0 });
  const order = [...PRIORITY.filter(t => info[t]), ...Object.keys(info).filter(t => !PRIORITY.includes(t))];
  await sb.setMeta({ schema_ready: '1', tables: JSON.stringify(order), tinfo: JSON.stringify(info), mig_n: '0' });
  return 'schema';
}

async function seedStep(sb, m) {
  const order = JSON.parse(m.tables || '[]'), info = JSON.parse(m.tinfo || '{}'), day = today();
  let spent = m.seed_day === day ? Number(m.seed_w || 0) : 0, copied = 0;
  for (const t of order) {
    if (m['done:' + t] === '1') continue;
    if (spent >= DAY_BUDGET) { await sb.setMeta({ seed_day: day, seed_w: spent, seed_wait: 'daily-budget' }); return 'budget'; }
    const pk = info[t].pk, w = 1 + (info[t].idx || 0);
    let cur = m['cur:' + t] === undefined ? null : JSON.parse(m['cur:' + t]), rows;
    const kvf = t === 'kv' ? " k NOT LIKE 'c:%' AND k NOT LIKE 'seen:%'" : '';
    const where = [pk && cur !== null ? `${pk} > ?` : (!pk && cur !== null ? 'rowid > ?' : ''), kvf].filter(Boolean).join(' AND '), ord = pk || 'rowid';
    const q = `SELECT ${pk ? '*' : 'rowid AS __rid, *'} FROM ${t}${where ? ' WHERE ' + where : ''} ORDER BY ${ord} LIMIT ${CHUNK}`;
    rows = (await sb.d1.prepare(q).bind(...(cur !== null ? [cur] : [])).all()).results;
    if (rows.length) {
      const cols = Object.keys(rows[0]).filter(c => c !== '__rid');
      const list = rows.map(r => ({ q: `INSERT OR REPLACE INTO ${t}(${pk ? '' : 'rowid,'}${cols.join(',')}) VALUES(${pk ? '' : '?,'}${cols.map(() => '?').join(',')})`, p: [...(pk ? [] : [r.__rid]), ...cols.map(c => r[c])] }));
      await sb.call({ op: 'exec', list, j: 0 });
      const last = rows[rows.length - 1]; cur = pk ? last[pk] : last.__rid; spent += rows.length * w; copied += rows.length;
      await sb.setMeta({ ['cur:' + t]: JSON.stringify(cur), ['rows:' + t]: String((Number(m['rows:' + t] || 0)) + rows.length), seed_day: day, seed_w: spent });
      m['cur:' + t] = JSON.stringify(cur); m['rows:' + t] = String(Number(m['rows:' + t] || 0) + rows.length);
    }
    if (rows.length < CHUNK) { await sb.setMeta({ ['done:' + t]: '1' }); m['done:' + t] = '1'; }
    if (copied >= CHUNK * 4) break;            // حد الشغل في الدورة الواحدة
  }
  const left = order.filter(t => m['done:' + t] !== '1'), coreLeft = left.filter(t => !OPTIONAL.has(t));
  const kv = {}; if (!coreLeft.length && m.core_done !== '1') kv.core_done = '1';
  if (!left.length) { kv.seed_done = '1'; kv.seeded_at = new Date().toISOString(); kv.seed_wait = null; }
  if (Object.keys(kv).length) await sb.setMeta(kv);
  return left.length ? 'seeding' : 'seeded';
}

/** رجوع D1: نعيد الكتابات اللي اتسجلت وقت الطوارئ، وبعدين نرجع للوضع العادي */
async function recover(sb, m) {
  if (m.fo_until && Date.now() < Number(m.fo_until)) return 'manual-wait';
  try { await sb.d1.prepare('SELECT k FROM config LIMIT 1').all(); } catch (e) { return isLimitErr(e) ? 'd1-still-limited' : 'd1-error'; }
  let replayed = 0, skipped = 0;
  for (let round = 0; round < 3; round++) {
    const rows = await sb.call({ op: 'journalPeek', limit: 360 });
    if (!rows.length) { await sb.setMeta({ failover: null, fo_since: null, fo_reason: null, fo_detail: null, fo_until: null, last_recover: new Date().toISOString(), last_replayed: String(Number(m.last_replayed || 0) + replayed) }); return 'recovered'; }
    const groups = []; for (const r of rows) { const g = groups[groups.length - 1]; if (g && g.b === r.b) g.rows.push(r); else groups.push({ b: r.b, rows: [r] }); }
    for (const g of groups) {
      try { for (let i = 0; i < g.rows.length; i += 90) await sb.d1.batch(g.rows.slice(i, i + 90).map(r => sb.d1.prepare(r.q).bind(...r.p))); replayed += g.rows.length; }
      catch (e) {
        if (isLimitErr(e)) { await sb.call({ op: 'journalAck', upto: g.rows[0].id - 1 }); await sb.setMeta({ last_replayed: String(Number(m.last_replayed || 0) + replayed) }); return 'replay-limited'; }
        // جملة واحدة فشلت (مثلا تعارض): نعيد الباقي واحدة واحدة ونتخطى الفاشلة بس
        for (const r of g.rows) {
          try { await sb.d1.prepare(r.q).bind(...r.p).run(); replayed++; }
          catch (e2) { if (isLimitErr(e2)) { await sb.call({ op: 'journalAck', upto: r.id - 1 }); return 'replay-limited'; } skipped++; await sb.setMeta({ replay_err: String(e2.message || e2).slice(0, 200), replay_skipped: String(Number(m.replay_skipped || 0) + skipped) }); }
        }
      }
      await sb.call({ op: 'journalAck', upto: g.rows[g.rows.length - 1].id });
    }
  }
  return 'replaying';
}

/* ======================= أوامر الإدارة ======================= */
const need = env => { const sb = env.__sb; if (!sb) throw err('BAD_INPUT', 'النسخة الاحتياطية مش متفعّلة: ضيف الربط STANDBY في الإعدادات.'); return sb; };

export async function standbyStatus(env) {
  const sb = env.__sb; if (!sb) return { enabled: false, reason: 'no-binding' };
  const m = await sb.meta(true); if (m._err) return { enabled: false, reason: 'unreachable', error: m._err };
  const order = JSON.parse(m.tables || '[]'); let journal = 0; try { journal = await sb.call({ op: 'journalCount' }); } catch (e) { }
  return {
    enabled: m.enabled !== '0', schemaReady: m.schema_ready === '1', coreDone: m.core_done === '1', seedDone: m.seed_done === '1', seededAt: m.seeded_at || '', wait: m.seed_wait || '',
    failover: m.failover === '1', since: m.fo_since || '', reason: m.fo_reason || '', detail: m.fo_detail || '', journal, drift: m.drift === '1', mirrorErr: m.mirror_err || '', mirrorErrAt: m.mirror_err_at || '',
    lastRecover: m.last_recover || '', replayed: Number(m.last_replayed || 0), replaySkipped: Number(m.replay_skipped || 0), replayErr: m.replay_err || '',
    tables: order.map(t => ({ t, rows: Number(m['rows:' + t] || 0), done: m['done:' + t] === '1', optional: OPTIONAL.has(t) })), verify: m.verify ? JSON.parse(m.verify) : null
  };
}
/** تجربة وضع الطوارئ: on → الشغل على الاحتياطي (15 دقيقة كحد أقصى)، off → رجوع للأساسي */
export async function standbyTest(env, a) {
  const sb = need(env), m = await sb.meta(true);
  if (a.on) {
    if (!sb.canServe(m)) throw err('BAD_INPUT', 'النسخة الاحتياطية لسه مش جاهزة (النسخ الأولي شغال). شوف نسبة النسخ.');
    await sb.setMeta({ failover: '1', fo_since: new Date().toISOString(), fo_reason: 'manual', fo_detail: 'تجربة يدوية', fo_until: String(Date.now() + 15 * 60000) });
    return { message: 'التطبيق شغال دلوقتي على النسخة الاحتياطية لمدة 15 دقيقة كحد أقصى.' };
  }
  await sb.setMeta({ fo_until: null }); const r = await recover(sb, await sb.meta(true));
  return { message: r === 'recovered' ? 'رجعنا للقاعدة الأساسية وتمت إعادة الكتابات.' : r === 'replaying' ? 'بيعيد الكتابات... كرّر الضغط لو لسه.' : 'القاعدة الأساسية لسه مش متاحة (' + r + '). هنفضل على الاحتياطي لحد ما ترجع.', result: r };
}
export async function standbyReseed(env) {
  const sb = need(env), m = await sb.meta(true), kv = { seed_done: null, core_done: null, seeded_at: null, drift: null, mirror_err: null, verify: null };
  for (const k of Object.keys(m)) if (/^(done|cur|rows):/.test(k)) kv[k] = null;
  for (const t of JSON.parse(m.tables || '[]')) await sb.call({ op: 'wipeTable', t });
  await sb.setMeta(kv); return { message: 'هيبدأ نسخ كامل من الأول على مدار الأيام الجاية (حسب الحد اليومي).' };
}
export async function standbyToggle(env, a) { const sb = need(env); await sb.setMeta({ enabled: a.enabled ? null : '0' }); return { enabled: !!a.enabled }; }

/** مقارنة عدد الصفوف بين D1 والاحتياطي للجداول الأساسية (بتقرا جداول كاملة، فتتشغل يدويًا) */
export async function standbyVerify(env) {
  const sb = need(env), m = await sb.meta(true), order = JSON.parse(m.tables || '[]').filter(t => !OPTIONAL.has(t) && t !== 'kv'), res = [];
  for (const t of order) {
    const a = (await sb.d1.prepare(`SELECT COUNT(*) n FROM ${t}`).first()).n, r = (await sb.call({ op: 'exec', list: [{ q: `SELECT COUNT(*) FROM ${t}`, p: [] }], j: 0 }))[0].rows[0][0];
    res.push({ t, d1: a, standby: r, ok: a === r });
  }
  const bad = res.filter(x => !x.ok);
  await sb.setMeta({ verify: JSON.stringify({ at: new Date().toISOString(), tables: res.length, bad }), drift: bad.length ? '1' : null });
  return { checked: res.length, bad, message: bad.length ? 'في فروق في ' + bad.map(x => x.t).join(', ') + '. اعمل نسخ كامل من جديد.' : 'كل الجداول الأساسية متطابقة.' };
}
