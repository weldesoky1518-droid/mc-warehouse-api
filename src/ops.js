// عمليات المخزن: الجرد وتسليم الشحنات للكوريير
import { trim, num, normBarcode, err, all, one, run, batch, prep, audit, kvSet, dstr } from './util.js';
const okBarcode = b => /^\d{6,14}$/.test(b);
const normWaybill = v => trim(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
const locWhere = want => ({ sql: `(UPPER(location)=? OR UPPER(location) LIKE ?)`, p: [want, want + '-%'] });

export async function countExpected(env, a) {
  const want = trim(a.location).toUpperCase(); if (!want) throw err('BAD_INPUT', 'اكتب المكان');
  const w = locWhere(want), rows = (await all(env, `SELECT upc,sku,title,erp_qty FROM products WHERE in_erp=1 AND ${w.sql} ORDER BY sku`, ...w.p)).map(p => ({ u: p.upc, sku: p.sku, t: p.title, exp: p.erp_qty }));
  return { location: want, opening: false, basis: 'On Hand', rows, pieces: rows.reduce((s, r) => s + r.exp, 0) };
}
export async function countSubmit(env, a, c) {
  const want = trim(a.location).toUpperCase(); if (!want) throw err('BAD_INPUT', 'اكتب المكان');
  const scans = a.scans || []; if (!scans.length) throw err('BAD_INPUT', 'مفيش سكان');
  const user = c.user.username, sess = 'C' + Date.now().toString(36), cnt = {}, seen = new Set();
  scans.slice(0, 3000).forEach(s => { const b = normBarcode(s.upc); if (!okBarcode(b)) return; if (s.id) { if (seen.has(s.id)) return; seen.add(s.id); } cnt[b] = (cnt[b] || 0) + 1; });
  const w = locWhere(want), exp = new Map((await all(env, `SELECT upc,title,erp_qty FROM products WHERE in_erp=1 AND ${w.sql}`, ...w.p)).map(p => [p.upc, p]));
  const keys = new Set([...exp.keys(), ...Object.keys(cnt)]), titles = new Map();
  const extra = Object.keys(cnt).filter(u => !exp.has(u)); if (extra.length) (await all(env, `SELECT upc,title FROM products WHERE upc IN (${extra.map(() => '?').join(',')})`, ...extra)).forEach(p => titles.set(p.upc, p.title));
  const res = []; let ok = 0, diffs = 0, tc = 0; const t = Date.now();
  for (const u of keys) {
    const e = exp.has(u) ? exp.get(u).erp_qty : 0, ct = cnt[u] || 0, d = ct - e; tc += ct;
    let st = d === 0 ? 'مظبوط' : 'فرق'; if (d === 0) ok++; else diffs++; if (!exp.has(u) && ct) st += ' — مش مسجّل في المكان ده';
    res.push({ u, title: exp.has(u) ? exp.get(u).title : (titles.get(u) || ''), exp: e, cnt: ct, diff: d, st });
  }
  await batch(env, res.map(r => prep(env, 'INSERT INTO count_results(session,t,user,location,upc,title,expected,counted,diff,status) VALUES(?,?,?,?,?,?,?,?,?,?)', sess, t, user, want, r.u, r.title, r.exp, r.cnt, r.diff, r.st)));
  await audit(env, user, 'count', `${want} counted=${tc} diffs=${diffs}`); await kvSet(env, 'home_cache', '');
  const n = keys.size;
  return { session: sess, opening: false, items: n, ok, diffs, auto: 0, pending: 0, counted: tc, accuracy: n ? Math.round(ok / n * 100) : 100,
    rows: res.filter(r => r.diff !== 0).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff)).slice(0, 60).map(r => ({ u: r.u, t: r.title, exp: r.exp, cnt: r.cnt, diff: r.diff, st: r.st })),
    message: diffs ? `اتسجّل الجرد: ${diffs} صنف فيهم فرق عن On Hand. راجعهم قبل ما تعدّل في الـ ERP.` : 'الجرد مظبوط 100% ✔' };
}
export async function accuracyKpi(env) {
  const r = await one(env, 'SELECT COUNT(*) n, SUM(CASE WHEN diff=0 THEN 1 ELSE 0 END) ok FROM count_results WHERE t>=?', Date.now() - 30 * 86400000);
  return r.n ? Math.round(r.ok / r.n * 1000) / 10 : null;
}
export async function handoverScan(env, a, c) {
  const wb = normWaybill(a.waybill); if (wb.length < 8) throw err('BAD_INPUT', 'رقم البوليصة غير صالح');
  if (await one(env, 'SELECT 1 FROM handover WHERE waybill=?', wb)) return { dup: true, waybill: wb, message: 'البوليصة دي اتسلّمت قبل كده.' };
  let order = '', known = false;
  const o = await one(env, `SELECT num FROM orders WHERE (',' || REPLACE(UPPER(tracking),' ','') || ',') LIKE ?`, '%,' + wb + ',%'); if (o) { order = o.num; known = true; }
  const cs = await one(env, 'SELECT num FROM courier WHERE waybill=?', wb); if (cs) { known = true; if (!order) order = cs.num || ''; }
  await run(env, 'INSERT INTO handover(waybill,t,user,num,status,note) VALUES(?,?,?,?,?,?)', wb, Date.now(), c.user.username, order, known ? 'تم التسليم' : 'تم التسليم (بوليصة غير معروفة)', '');
  return { ok: true, waybill: wb, order, known, message: known ? 'اتسجّلت ✔' + (order ? ' (أوردر ' + order + ')' : '') : 'اتسجّلت، لكن البوليصة مش موجودة في Shopify ولا في تقرير J&T.' };
}
export async function handoverSummary(env) {
  const today = dstr(Date.now(), env.TZ), todayRows = (await all(env, 'SELECT * FROM handover WHERE t>=? ORDER BY t DESC', Date.now() - 36 * 3600000)).filter(r => dstr(r.t, env.TZ) === today);
  const total = (await one(env, 'SELECT COUNT(*) n FROM handover')).n, since = Date.now() - 3 * 86400000, done = new Set((await all(env, 'SELECT waybill FROM handover')).map(r => r.waybill)), missing = [];
  for (const o of await all(env, `SELECT num,tracking FROM orders WHERE created>=? AND tracking<>'' AND cancelled=0`, since)) String(o.tracking).split(',').forEach(w => { w = normWaybill(w); if (w && !done.has(w)) missing.push({ w, order: o.num }); });
  return { today: todayRows.length, total, missing: missing.slice(0, 80), missingCount: missing.length, recent: todayRows.slice(0, 10).map(r => ({ w: r.waybill, order: r.num, st: r.status })) };
}
