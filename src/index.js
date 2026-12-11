import { analyticsX } from './analytics2.js';
import { trim, err, all, one, run, audit, kvGet, kvSet, kvDel, cfg, nowMs, DEFAULT_CONFIG } from './util.js';
import { PERMS, login, verifyToken, userPerms, publicUser, seedRoles, saveUser, changePin } from './auth.js';
import { syncVariants, syncOrders, shopifyStatus, shopifyConfigured } from './shopify.js';
import { rebuildPicking, pickingList, pickingDone, holdOrders, holdList, releaseOrders } from './picking.js';
import { importChunk, home, lookup, lookupAll, compare, barcodeGaps, reorderList, configList, configSet, locList, locSave, locDelete, setLocation, linkShopify, locOptions, locOptionsSave } from './data.js';
import { apiAsk, agent } from './ai.js';
import { applyProposal, clearPriority } from './plan.js';
import { tgWebhook, tgSetup } from './telegram.js';
import { waVerify, waWebhook } from './channels.js';
import { clientIp, ipBlocked, finalize, shopifySigOk, ctEq, MAX_BODY } from './security.js';
import { putawaySuggest, putawayAssign } from './putaway.js';
import { placeTree, placeSave, placeBulk, placeExport, skuOptions, locDeleteForce } from './places.js';
import { receivingCodes, receivingOpen, receivingScan, receivingUndo, receivingApprove, returnsScan, returnsUndo, putawayList, putawayDone, exceptionsList, exceptionUpdate, adjustAdd, adjustPending, adjustDecide, performance } from './stations.js';
import { courierSummaryApi, courierListApi } from './courier.js';
import { chatApi } from './customer.js';
import { isLimitErr } from './util.js';
import { usageMeter } from './usage.js';
import { Standby, withStandby, standbyServed, standbyCron, standbyStatus, standbyTest, standbyReseed, standbyToggle, standbyVerify } from './standby.js';
export { Standby };
import { backupNow, dailyBackup } from './backup.js';
import { analytics } from './analytics.js';
import { lostMoney } from './money.js';
import { dailyReport, shortAlert } from './report.js';
import { countExpected, countSubmit, handoverScan, handoverSummary } from './ops.js';

const NOT_READY = 'الميزة دي لسه بتتنقل لنظام Cloudflare (المرحلة التالية). استخدم النسخة القديمة لحد ما تجهز.';
const nr = () => { throw err('NOT_READY', NOT_READY); };
const uname = c => c.user.username;
export const ROUTES = {
  login: { perm: false, fn: (env, a) => login(env, a) },
  ping: { perm: false, fn: () => ({ time: new Date().toISOString() }) },
  me: { perm: null, fn: async (env, a, c) => ({ user: await publicUser(env, c.user), lookerUrl: '', perms: PERMS }) },
  setLang: { perm: null, fn: async (env, a, c) => { await run(env, 'UPDATE users SET lang=? WHERE username=?', a.lang === 'en' ? 'en' : 'ar', uname(c)); return {}; } },
  changePin: { perm: null, fn: (env, a, c) => changePin(env, a, c) },
  home: { perm: 'home', fn: env => home(env) },
  lookup: { perm: 'lookup', fn: (env, a) => lookup(env, a) },
  lookupAll: { perm: 'lookup', fn: (env, a) => lookupAll(env, a) },
  pickingList: { perm: 'picking', fn: (env, a) => pickingList(env, a) },
  pickingDone: { perm: 'picking', fn: (env, a, c) => pickingDone(env, a.keys || [], a.done !== false, uname(c)) },
  pickingRefresh: { perm: 'sync', fn: async (env, a, c) => { const s = await syncOrders(env, a.full ? 'full' : 'inc'); if (s.partial) return { message: `اتسحب ${s.orders} أوردر لحد دلوقتي، وهيكمّل لوحده كل 5 دقايق.`, partial: true }; const r = await rebuildPicking(env); await kvSet(env, 'home_cache', ''); return { message: r.message, partial: false }; } },
  holdOrders: { perm: 'hold', fn: async (env, a, c) => { const rm = {}; (a.orders || []).forEach(n => rm[trim(n)] = a.reason || ''); return { held: await holdOrders(env, (a.orders || []).map(trim), rm, uname(c)) }; } },
  holdList: { perm: 'hold', fn: env => holdList(env) },
  releaseOrders: { perm: 'hold', fn: (env, a, c) => releaseOrders(env, (a.orders || []).map(trim), uname(c)) },
  compare: { perm: 'compare', fn: (env, a) => compare(env, a) },
  barcodeGaps: { perm: 'compare', fn: env => barcodeGaps(env) },
  reorderList: { perm: 'compare', fn: env => reorderList(env) },
  shopifyStatus: { perm: 'home', fn: env => shopifyStatus(env) },
  shopifyRefresh: { perm: 'sync', fn: async (env, a, c) => { const r = await syncVariants(env); if (r.partial) return { partial: true, rows: r.rows, message: `اتسحب ${r.rows} صنف لحد دلوقتي، والباقي هيكمّل لوحده كل 5 دقايق.` }; await linkShopify(env); return { partial: false, rows: r.rows, message: `اتحدّث مخزون Shopify (${r.rows} صنف) واتحسبت المقارنة.` }; } },
  refreshStock: { perm: 'sync', fn: async env => { await linkShopify(env); return { message: 'اتحدّث المخزون' }; } },
  usageMeter: { perm: 'config', fn: (env, a) => usageMeter(env, a) },
  standbyStatus: { perm: 'config', fn: env => standbyStatus(env) },
  standbyTest: { perm: 'config', fn: (env, a) => standbyTest(env, a) },
  standbyReseed: { perm: 'config', fn: env => standbyReseed(env) },
  standbyVerify: { perm: 'config', fn: env => standbyVerify(env) },
  standbyToggle: { perm: 'config', fn: (env, a) => standbyToggle(env, a) },
  importChunk: { perm: 'import', fn: (env, a, c) => importChunk(env, a, c) },
  configList: { perm: 'config', fn: env => configList(env) },
  configSet: { perm: 'config', fn: (env, a, c) => configSet(env, a, c) },
  locList: { perm: 'config', fn: env => locList(env) },
  locSave: { perm: 'config', fn: (env, a, c) => locSave(env, a, c) },
  locDelete: { perm: 'config', fn: (env, a, c) => locDelete(env, a, c) },
  locDeleteForce: { perm: 'config', fn: (env, a, c) => locDeleteForce(env, a, c) },
  setLocation: { perm: 'config', fn: (env, a, c) => setLocation(env, a, c) },
  ask: { perm: 'ask', fn: (env, a, c) => apiAsk(env, a, c) },
  aiApply: { perm: 'ai_apply', fn: (env, a, c) => applyProposal(env, trim(a.id), uname(c)) },
  aiClearPriority: { perm: 'ai_apply', fn: (env, a, c) => clearPriority(env, uname(c)) },
  countExpected: { perm: 'count', fn: (env, a) => countExpected(env, a) },
  countSubmit: { perm: 'count', fn: (env, a, c) => countSubmit(env, a, c) },
  handoverScan: { perm: 'handover', fn: (env, a, c) => handoverScan(env, a, c) },
  handoverSummary: { perm: 'handover', fn: env => handoverSummary(env) },
  usersList: { perm: 'users', fn: async env => ({ users: (await all(env, 'SELECT username,name,role,extra,active FROM users')).map(u => ({ ...u, active: !!u.active })), roles: Object.fromEntries((await all(env, 'SELECT role,perms FROM roles')).map(r => [r.role, r.perms])), perms: PERMS }) },
  receivingCodes: { perm: 'receiving', fn: env => receivingCodes(env) },
  receivingOpen: { perm: 'receiving', fn: (env, a) => receivingOpen(env, a) },
  receivingScan: { perm: 'receiving', fn: (env, a, c) => receivingScan(env, a, c) },
  receivingUndo: { perm: 'receiving', fn: (env, a, c) => receivingUndo(env, a, c) },
  receivingApprove: { perm: 'receiving_approve', fn: (env, a, c) => receivingApprove(env, a, c) },
  returnsScan: { perm: 'returns', fn: (env, a, c) => returnsScan(env, a, c) },
  returnsUndo: { perm: 'returns', fn: (env, a, c) => returnsUndo(env, a, c) },
  placeTree: { perm: 'putaway', fn: (env, a) => placeTree(env, a) },
  placeSave: { perm: 'config', fn: (env, a, c) => placeSave(env, a, c) },
  placeBulk: { perm: 'config', fn: (env, a, c) => placeBulk(env, a, c) },
  skuOptions: { perm: 'putaway', fn: (env, a) => skuOptions(env, a) },
  locOptions: { perm: 'putaway', fn: env => locOptions(env) },
  locOptionsSave: { perm: 'config', fn: (env, a, c) => locOptionsSave(env, a, c) },
  locListPub: { perm: 'putaway', fn: async env => { const r = await locList(env); return { rows: r.rows.map(x => ({ code: x.code, warehouse: x.warehouse, section: x.section, cabinet: x.cabinet, shelf: x.shelf })) }; } },
  placeExport: { perm: 'putaway', fn: env => placeExport(env) },
  putawaySuggest: { perm: 'putaway', fn: (env, a) => putawaySuggest(env, a) },
  putawayAssign: { perm: 'putaway', fn: (env, a, c) => putawayAssign(env, a, c) },
  putawayList: { perm: 'putaway', fn: env => putawayList(env) },
  putawayDone: { perm: 'putaway', fn: (env, a, c) => putawayDone(env, a, c) },
  exceptionsList: { perm: 'exceptions', fn: (env, a) => exceptionsList(env, a) },
  exceptionUpdate: { perm: 'exceptions', fn: (env, a, c) => exceptionUpdate(env, a, c) },
  adjustAdd: { perm: 'adjust', fn: (env, a, c) => adjustAdd(env, a, c) },
  adjustPending: { perm: 'adjust_approve', fn: env => adjustPending(env) },
  adjustDecide: { perm: 'adjust_approve', fn: (env, a, c) => adjustDecide(env, a, c) },
  courierSummary: { perm: 'courier', fn: (env, a) => courierSummaryApi(env, a) },
  courierList: { perm: 'courier', fn: (env, a) => courierListApi(env, a) },
  analytics: { perm: 'dashboard', fn: (env, a) => analytics(env, a) },
  analyticsX: { perm: 'dashboard', fn: (env, a) => analyticsX(env, a) },
  backupNow: { perm: 'config', fn: env => backupNow(env) },
  lostMoney: { perm: 'dashboard', fn: env => lostMoney(env) },
  performance: { perm: 'performance', fn: (env, a) => performance(env, a) },
  rulesList: { perm: null, fn: nr }, rulesSave: { perm: null, fn: nr }, rulesApply: { perm: null, fn: nr },
  userSave: { perm: 'users', fn: (env, a) => saveUser(env, a) }
};

const J = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const SETUP_HTML = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>إعداد أولي</title>
<style>body{font-family:system-ui;max-width:420px;margin:30px auto;padding:0 16px;background:#0f1724;color:#e8edf5}input,button{width:100%;padding:12px;margin:6px 0;border-radius:8px;border:1px solid #33425a;background:#162033;color:#fff;font-size:16px}button{background:#2dd4bf;color:#06201c;font-weight:700;cursor:pointer}pre{white-space:pre-wrap;background:#162033;padding:10px;border-radius:8px}</style>
<h2>الإعداد الأولي للنظام</h2><p>اكتب مفتاح الإعداد (SETUP_KEY) اللي حطيته في أسرار Cloudflare.</p>
<input id="k" type="password" placeholder="مفتاح الإعداد"><input id="u" placeholder="اسم المدير (إنجليزي)" value="admin"><input id="p" type="password" inputmode="numeric" placeholder="PIN من 4 لـ 8 أرقام">
<button onclick="go('/setup',{key:k.value,username:u.value,pin:p.value})">إنشاء المدير</button><button onclick="go('/tg-setup',{key:k.value})" style="background:#8aa4ff">ربط بوت تليجرام</button><pre id="o"></pre>
<script>async function go(path,b){o.textContent='...';try{const r=await fetch(path,{method:'POST',body:JSON.stringify(b)});o.textContent=JSON.stringify(await r.json(),null,1)}catch(e){o.textContent=e.message}}</script></html>`;
let inited = null;
const MIGRATIONS = [
  'ALTER TABLE users ADD COLUMN pw_v INTEGER DEFAULT 0',
  'CREATE INDEX IF NOT EXISTS ix_ol_unful ON order_lines(num) WHERE unful>0',
  "CREATE INDEX IF NOT EXISTS ix_products_loc ON products(location) WHERE location<>''",
  'ALTER TABLE locations ADD COLUMN section TEXT DEFAULT \'\'',
  'ALTER TABLE products ADD COLUMN gender TEXT DEFAULT \'\'',
  'ALTER TABLE products ADD COLUMN color TEXT DEFAULT \'\'',
  'ALTER TABLE products ADD COLUMN size TEXT DEFAULT \'\'',
  'ALTER TABLE products ADD COLUMN price REAL DEFAULT 0',
  'CREATE TABLE IF NOT EXISTS place_rules (prefix TEXT PRIMARY KEY, place TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS catalog (vid TEXT PRIMARY KEY, price REAL, ptype TEXT, tags TEXT, handle TEXT) WITHOUT ROWID',
  'ALTER TABLE orders ADD COLUMN tracking TEXT DEFAULT \'\'',
  'CREATE TABLE IF NOT EXISTS count_results (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, t INTEGER, user TEXT, location TEXT, upc TEXT, title TEXT, expected INTEGER, counted INTEGER, diff INTEGER, status TEXT)',
  'CREATE INDEX IF NOT EXISTS ix_count_t ON count_results(t)',
  'CREATE TABLE IF NOT EXISTS handover (waybill TEXT PRIMARY KEY, t INTEGER, user TEXT, num TEXT, status TEXT, note TEXT)',
  'ALTER TABLE shopify_variants ADD COLUMN vid TEXT',
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_sv_vid ON shopify_variants(vid)',
  'CREATE TABLE IF NOT EXISTS receiving_data (code TEXT, upc TEXT, qty INTEGER, descr TEXT);',
  'CREATE INDEX IF NOT EXISTS ix_rd_code ON receiving_data(code);',
  'CREATE TABLE IF NOT EXISTS receiving_scan (id INTEGER PRIMARY KEY AUTOINCREMENT, upc TEXT, t INTEGER, user TEXT, code TEXT, status TEXT, location TEXT);',
  'CREATE INDEX IF NOT EXISTS ix_rs_code ON receiving_scan(code);',
  'CREATE TABLE IF NOT EXISTS receiving_sessions (code TEXT PRIMARY KEY, user TEXT, closed_at INTEGER, note TEXT);',
  'CREATE TABLE IF NOT EXISTS returns_scan (id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT, upc TEXT, t INTEGER, user TEXT, num TEXT DEFAULT \'\', match TEXT DEFAULT \'\', awb TEXT DEFAULT \'\', putaway INTEGER DEFAULT 0, location TEXT, cond TEXT);',
  'CREATE INDEX IF NOT EXISTS ix_ret_sid ON returns_scan(sid);',
  'CREATE TABLE IF NOT EXISTS scan_seen (id TEXT PRIMARY KEY, t INTEGER);',
  'CREATE TABLE IF NOT EXISTS exceptions (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT, type TEXT, ref TEXT, upc TEXT, expected INTEGER, actual INTEGER, diff INTEGER, status TEXT DEFAULT \'Open\', resolved_by TEXT DEFAULT \'\', note TEXT DEFAULT \'\', assigned TEXT DEFAULT \'\', closed_at INTEGER DEFAULT 0);',
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_exc ON exceptions(type, ref, upc);',
  'CREATE TABLE IF NOT EXISTS adjustments (id TEXT PRIMARY KEY, date TEXT, upc TEXT, qty INTEGER, reason TEXT, status TEXT DEFAULT \'\', requested_by TEXT, decided_by TEXT DEFAULT \'\');',
  'CREATE TABLE IF NOT EXISTS pick_log (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, date TEXT, user TEXT, num TEXT, upc TEXT, action TEXT, qty INTEGER);',
  'CREATE INDEX IF NOT EXISTS ix_pl_date ON pick_log(date);',
  'ALTER TABLE courier ADD COLUMN items TEXT DEFAULT \'\';',
  'ALTER TABLE courier ADD COLUMN returned_in TEXT DEFAULT \'\';',
  'ALTER TABLE courier ADD COLUMN last_scan TEXT DEFAULT \'\';',
  'ALTER TABLE courier ADD COLUMN vip INTEGER DEFAULT 0;',
  'ALTER TABLE courier ADD COLUMN attempts INTEGER DEFAULT 0;',
  'ALTER TABLE courier ADD COLUMN fee REAL DEFAULT 0;',
  'ALTER TABLE courier ADD COLUMN first_seen INTEGER DEFAULT 0;'
];
async function ensureInit(env) {
  if (!inited) inited = (async () => { for (const m of MIGRATIONS) { try { await env.DB.prepare(m).run(); } catch (e) { /* موجود قبل كده */ } } try { await seedRoles(env); } catch (e) { /* القراءة تكمّل حتى لو الكتابة واقفة */ } })();
  return inited;
}
export async function dispatch(env, req) {
  const r = ROUTES[req.action]; if (!r) throw err('NO_ACTION', 'عملية غير معروفة: ' + req.action);
  const ctx = {};
  if (r.perm !== false) {
    ctx.user = await verifyToken(env, req.token); ctx.perms = await userPerms(env, ctx.user);
    if (!(ctx.user.pw_v >= 2) && !['changePin', 'me'].includes(req.action)) throw err('MUST_CHANGE', 'لازم تغيّر كلمة السر الأول');
    if (r.perm && !ctx.perms.includes(r.perm)) throw err('FORBIDDEN', 'مش مسموحلك بالعملية دي (' + (PERMS[r.perm] || r.perm) + ')');
  }
  const out = await r.fn(env, req.args || {}, ctx);
  if (PICK_ACTIONS.has(req.action)) { try { await kvSet(env, 'pick_dirty', '1'); } catch (e) {} }
  if (req.action === 'importChunk') { try { await kvSet(env, 'link_dirty', '1'); } catch (e) {} } // الـ cron هيحدّث التحضير في أقرب دورة
  return out;
}
const PICK_ACTIONS = new Set(['importChunk', 'holdOrders', 'configSet', 'setLocation', 'putawayAssign', 'putawayDone', 'adjustDecide', 'locSave', 'locDelete']);
async function setup(env, body) {
  if (!env.SETUP_KEY || !ctEq(body.key, env.SETUP_KEY)) throw err('FORBIDDEN', 'مفتاح الإعداد غلط');
  const n = await one(env, 'SELECT COUNT(*) n FROM users'); if (n.n > 0) throw err('FORBIDDEN', 'الإعداد الأولي اتعمل قبل كده.');
  await seedRoles(env);
  for (const [k, v, note] of DEFAULT_CONFIG) await run(env, 'INSERT OR IGNORE INTO config(k,v,note) VALUES(?,?,?)', k, v, note);
  await saveUser(env, { username: body.username || 'admin', name: body.name || 'المدير', role: 'admin', pin: body.pin });
  return { ok: true };
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return finalize(env, request, url.pathname, new Response(null, { status: 204 }));
    env = withStandby(env);
    return finalize(env, request, url.pathname, await handle(request, env, ctx, url));
  },
  /** كل 5 دقايق: يكمّل السحب الجاري، وينزّل التغييرات، ويحدّث التحضير */
  async scheduled(event, env, ctx) { return runCron(withStandby(env), ctx); }
};
async function handle(request, env, ctx, url) {
    try {
      await ensureInit(env);
      if (request.method === 'GET' && url.pathname === '/setup') return new Response(SETUP_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      if (request.method === 'GET' && url.pathname === '/wa-webhook') return waVerify(env, url);
      if (request.method === 'GET') return J({ ok: true });
      const cl = Number(request.headers.get('Content-Length') || 0); if (cl > MAX_BODY) return J({ ok: false, code: 'BAD_INPUT', error: 'الطلب كبير جدًا' }, 413);
      const raw = await request.text(); if (raw.length > MAX_BODY) return J({ ok: false, code: 'BAD_INPUT', error: 'الطلب كبير جدًا' }, 413);
      let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return J({ ok: false, code: 'BAD_JSON', error: 'طلب غير صالح' }, 400); }
      if (url.pathname === '/wa-webhook') { ctx.waitUntil(waWebhook(env, raw, request.headers.get('X-Hub-Signature-256'))); return new Response('ok'); }
      if (url.pathname === '/setup') return J({ ok: true, data: await setup(env, body) });
      if (url.pathname.startsWith('/tg/')) { if (url.pathname.slice(4) !== env.TG_HOOK) return new Response('ok'); const p = tgWebhook(env, body); ctx.waitUntil(p); return new Response('ok'); }
      if (url.pathname === '/tg-setup') { return J({ ok: true, data: await tgSetup(env, body, url.origin) }); }
      if (url.pathname === '/chat') return J({ ok: true, data: await chatApi(env, body, request) });
      if (url.pathname === '/shopify-webhook') { if (!(await shopifySigOk(env, raw, request.headers.get('X-Shopify-Hmac-Sha256')))) return new Response('forbidden', { status: 401 }); await kvSet(env, 'ord_dirty', '1'); return new Response('ok'); }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return J({ ok: false, code: 'BAD_JSON', error: 'طلب غير صالح' }, 400);
      if (body.action === 'login' || body.action === 'changePin') { body.args = body.args && typeof body.args === 'object' ? body.args : {}; body.args.__ip = clientIp(request); }
      const t0 = Date.now(), data = await dispatch(env, body);
      return J({ ok: true, data, ms: Date.now() - t0, sb: standbyServed(env) ? 1 : 0 });
    } catch (e) {
      if (isLimitErr(e)) return J({ ok: false, code: 'DB_LIMIT', error: 'قاعدة البيانات وصلت حد الكتابة اليومي. القراءة شغالة، والعمليات المهمة بتتحفظ على جهازك وتتبعت تلقائي أول ما الحد يرجع.' });
      const code = e.apiCode || 'ERROR'; if (code === 'ERROR') { try { await audit(env, 'api', 'api error', e.message); } catch (x) {} }
      return J({ ok: false, code, error: code === 'ERROR' ? 'حصل خطأ في السيرفر. جرّب تاني، ولو اتكرر بلّغ المدير.' : e.message });
    }
}
async function runCron(env, ctx) {
    ctx.waitUntil((async () => {
      try { await standbyCron(env, MIGRATIONS); } catch (e) { /* الاحتياطي مش لازم يوقّف باقي الـ cron */ }
      try { // تنظيف كاش الاستعلامات مرة في اليوم
        const td = new Date().toISOString().slice(0, 10);
        if ((await kvGet(env, 'last_cclean')) !== td) { await run(env, "DELETE FROM kv WHERE k LIKE 'c:%'"); await kvSet(env, 'last_cclean', td); }
      } catch (e) {}
      try { await ensureInit(env); await dailyBackup(env); } catch (e) { try { await audit(env, 'cron', 'backup error', e.message); } catch (x) {} }
      try {
        if (!shopifyConfigured(env)) return;
        await ensureInit(env);
        const everyH = Number(await cfg(env, 'Sync.EveryHours', '3')) || 3, lastInv = Number(await kvGet(env, 'last_inv_sync') || 0), invRunning = await kvGet(env, 'job_inv');
        if (invRunning || Date.now() - lastInv > everyH * 3600000) { const r = await syncVariants(env);
          // الربط بيقرا عشرات الآلاف من الصفوف، فبيتعمل بس لو مخزون Shopify أو On Hand اتغير فعلاً
          if (!r.partial && (r.changed || (await kvGet(env, 'link_dirty')) || !(await kvGet(env, 'last_link')))) { await kvDel(env, 'link_dirty'); await linkShopify(env); await kvSet(env, 'last_link', String(Date.now())); } }
        const ordRunning = await kvGet(env, 'job_ord'), last = Number(await kvGet(env, 'last_ord_sync') || 0);
        if (ordRunning || (await kvGet(env, 'ord_dirty')) || Date.now() - last > (Number(await cfg(env, 'Sync.OrdersMinutes', '5')) || 5) * 60000) {
          await run(env, 'DELETE FROM kv WHERE k=?', 'ord_dirty');
          const s = await syncOrders(env, 'inc');
          if (!s.partial) {
            // إعادة بناء التحضير بس لو في حاجة اتغيرت فعلاً (توفير قراءات D1). شبكة أمان: مرة كل ساعة على الأقل
            const pd = await kvGet(env, 'pick_dirty'), lastP = Number(await kvGet(env, 'last_picking') || 0);
            if (pd || s.pick || Date.now() - lastP > 60 * 60000) { if (pd) await kvDel(env, 'pick_dirty'); await rebuildPicking(env); await kvSet(env, 'home_cache', ''); try { await shortAlert(env); } catch (e) {} }
            else if (s.writes) await kvSet(env, 'home_cache', '');
          }
        }
        if (await kvGet(env, 'pick_dirty')) { await kvDel(env, 'pick_dirty'); await rebuildPicking(env); await kvSet(env, 'home_cache', ''); } // تغيير (أماكن/On Hand/تعليق...) من غير أوردرات جديدة
        try { await dailyReport(env); } catch (e) {
          /* تقرير الصبح اختياري */
        }
      } catch (e) { await audit(env, 'cron', 'cron error', e.message); }
    })());
}
