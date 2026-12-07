import { all, one, trim, dstr, kvGet } from './util.js';
import { loadPlaces } from './places.js';

/* صفحات التحليلات التفصيلية بفلاتر: onhand / shopify / shipping. قراءة فقط. */
const lim = (n, d, m) => Math.max(1, Math.min(Number(n) || d, m));
const fx = r => ({ ...r });
const pct = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;

export async function analyticsX(env, a = {}) {
  const page = trim(a.page);
  if (page === 'onhand') return onhand(env, a);
  if (page === 'shopify') return shopify(env, a);
  if (page === 'shipping') return cache('sh' + JSON.stringify([a.days, a.f, !!a.facets]), 120000, () => shipping(env, a), !!a.fresh);
  throw Object.assign(new Error('صفحة غير معروفة'), { code: 'BAD_INPUT' });
}

/* كاش في ذاكرة الـ isolate: تغيير الفلاتر ميقراش من الداتابيز تاني (يوفّر rows read) */
const memo = new Map();
async function cache(key, ttl, fn, fresh) { const m = memo.get(key); if (!fresh && m && Date.now() - m.t < ttl) return m.v; const v = await fn(); memo.set(key, { t: Date.now(), v }); if (memo.size > 12) memo.delete(memo.keys().next().value); return v; }
const sum = (rows, f) => rows.reduce((x, r) => x + f(r), 0);
function group(rows, key, valFn) { const m = new Map(); for (const r of rows) { const k = key(r) || ''; let g = m.get(k); if (!g) m.set(k, g = { k, upcs: 0, pieces: 0, value: 0 }); g.upcs++; const q = Math.max(0, r.q); g.pieces += q; g.value += q * (r.price || 0); } return [...m.values()].sort((x, y) => y.pieces - x.pieces).slice(0, 40).map(g => ({ ...g, value: Math.round(g.value) })); }

async function onhand(env, a) {
  const f = a.f || {}, fresh = !!a.fresh;
  const all0 = await cache('oh', 300000, () => all(env, "SELECT sku,title,upc,erp_qty q,shopify s,location,category,season,gender,color,size,price FROM products WHERE in_erp=1"), fresh);
  const q = trim(f.q).toUpperCase();
  const rows = all0.filter(r => (!f.dept || r.category === f.dept) && (!f.season || r.season === f.season) && (!f.gender || r.gender === f.gender) && (!f.color || r.color === f.color) && (!f.size || r.size === f.size)
    && (!q || (r.sku || '').toUpperCase().includes(q) || String(r.upc).includes(q) || (r.title || '').toUpperCase().includes(q))
    && (!f.stock || (f.stock === 'zero' ? r.q === 0 : f.stock === 'neg' ? r.q < 0 : f.stock === 'low' ? r.q >= 1 && r.q <= 2 : f.stock === 'pos' ? r.q > 0 : true))
    && (f.gap !== 'yes' || (r.s !== null && r.s !== r.q)) && (f.noshop !== 'yes' || r.s === null));
  const pl = await loadPlaces(env);
  const t = { upcs: rows.length, pieces: sum(rows, r => Math.max(0, r.q)), value: Math.round(sum(rows, r => Math.max(0, r.q) * (r.price || 0))), neg: rows.filter(r => r.q < 0).length, zero: rows.filter(r => r.q === 0).length, low: rows.filter(r => r.q >= 1 && r.q <= 2).length, gap: rows.filter(r => r.s !== null && r.s !== r.q).length, noshop: rows.filter(r => r.s === null).length, skus: new Set(rows.map(r => r.sku)).size, noPlace: rows.filter(r => r.q > 0 && !r.location && !pl.find(r.sku)).length };
  const band = r => !(r.price > 0) ? 'بدون سعر' : r.price < 500 ? 'أقل من 500' : r.price < 1000 ? '500 - 999' : r.price < 1500 ? '1000 - 1499' : '1500 فأكثر';
  const order = ['بدون سعر', 'أقل من 500', '500 - 999', '1000 - 1499', '1500 فأكثر'];
  const bands = group(rows, band).sort((x, y) => order.indexOf(x.k) - order.indexOf(y.k));
  const top = rows.slice().sort((x, y) => y.q - x.q).slice(0, 15).map(r => ({ sku: r.sku, title: r.title, upc: r.upc, q: r.q, s: r.s, location: r.location }));
  let facets = null; if (a.facets) { const d = k => [...new Set(all0.map(r => r[k]).filter(Boolean))].sort().slice(0, 200); facets = { dept: d('category'), season: d('season'), gender: d('gender'), color: d('color'), size: d('size') }; }
  let names = {}; try { names = JSON.parse((await kvGet(env, 'dept_names')) || '{}'); } catch (e) { }
  return { page: 'onhand', names, facets, totals: t, byDept: group(rows, r => r.category), bySeason: group(rows, r => r.season), byGender: group(rows, r => r.gender), bySize: group(rows, r => r.size), byColor: group(rows, r => r.color), bands, top };
}

async function shopify(env, a) {
  const f = a.f || {}, days = lim(a.days, 30, 180), from = dstr(Date.now() - days * 864e5).slice(0, 10), fresh = !!a.fresh;
  const vars = await cache('sv', 600000, () => all(env, 'SELECT v.sku sku,v.title title,v.upc upc,v.available av,c.price price,c.ptype ptype FROM shopify_variants v LEFT JOIN catalog c ON c.vid=v.vid'), fresh);
  const prod = await cache('sp', 300000, () => all(env, 'SELECT upc,erp_qty q,shopify s FROM products WHERE in_erp=1'), fresh);
  const have = new Set(prod.map(p => p.upc)), q = trim(f.q).toUpperCase();
  const rows = vars.filter(v => (!f.ptype || v.ptype === f.ptype) && (!q || (v.sku || '').toUpperCase().includes(q) || String(v.upc || '').includes(q) || (v.title || '').toUpperCase().includes(q))
    && (!f.stock || (f.stock === 'zero' ? v.av === 0 : f.stock === 'neg' ? v.av < 0 : f.stock === 'low' ? v.av >= 1 && v.av <= 2 : f.stock === 'pos' ? v.av > 0 : true))
    && (f.match !== 'no' || (v.upc && !have.has(v.upc))) && (f.match !== 'nobc' || !v.upc));
  const t = { variants: rows.length, pieces: sum(rows, v => Math.max(0, v.av)), zero: rows.filter(v => v.av === 0).length, neg: rows.filter(v => v.av < 0).length, low: rows.filter(v => v.av >= 1 && v.av <= 2).length, nobc: rows.filter(v => !v.upc).length, value: Math.round(sum(rows, v => Math.max(0, v.av) * (v.price || 0))), notInOnHand: vars.filter(v => v.upc && !have.has(v.upc)).length, onhandNotShop: prod.filter(p => p.q > 0 && p.s === null).length };
  const tm = new Map(); for (const v of rows) { const k = v.ptype || '—'; let g = tm.get(k); if (!g) tm.set(k, g = { k, variants: 0, pieces: 0, zero: 0 }); g.variants++; g.pieces += Math.max(0, v.av); if (v.av === 0) g.zero++; }
  const byType = [...tm.values()].sort((x, y) => y.pieces - x.pieces).slice(0, 30);
  const list = rows.slice().sort((x, y) => y.av - x.av).slice(0, 25).map(v => ({ sku: v.sku, title: v.title, upc: v.upc, av: v.av, price: v.price, ptype: v.ptype }));
  const sold = await cache('so' + days, 300000, async () => ({
    sold: await all(env, 'SELECT ol.sku sku, MAX(ol.title) title, SUM(ol.qty) qty FROM order_lines ol JOIN orders o ON o.num=ol.num WHERE o.cancelled=0 AND substr(o.cdate,1,10)>=? GROUP BY ol.sku ORDER BY qty DESC LIMIT 15', from),
    typeSales: await all(env, "SELECT COALESCE(NULLIF(ol.ptype,''),'—') k, SUM(ol.qty) qty, COUNT(DISTINCT ol.num) orders FROM order_lines ol JOIN orders o ON o.num=ol.num WHERE o.cancelled=0 AND substr(o.cdate,1,10)>=? GROUP BY k ORDER BY qty DESC LIMIT 15", from),
    byUpc: await all(env, "SELECT ol.upc upc, MAX(ol.sku) sku, MAX(ol.title) title, SUM(ol.qty) qty FROM order_lines ol JOIN orders o ON o.num=ol.num WHERE o.cancelled=0 AND ol.upc<>'' AND substr(o.cdate,1,10)>=? GROUP BY ol.upc ORDER BY qty DESC LIMIT 300", from) }), fresh);
  const av = new Map(vars.map(v => [v.upc, v.av])); const oos = sold.byUpc.filter(r => av.has(r.upc) && av.get(r.upc) <= 0).slice(0, 15).map(r => ({ sku: r.sku, title: r.title, qty: r.qty }));
  let ptypes = null; if (a.facets) ptypes = [...new Set(vars.map(v => v.ptype).filter(Boolean))].sort().slice(0, 200);
  return { page: 'shopify', days, ptypes, totals: t, byType, sold: sold.sold, oos, typeSales: sold.typeSales, list };
}

async function shipping(env, a) {
  const f = a.f || {}, days = a.days === 0 || a.days === '0' ? 0 : lim(a.days, 30, 365), from = days ? dstr(Date.now() - (days - 1) * 864e5).slice(0, 10) : '';
  const w = ['1=1'], p = [];
  if (from) { w.push("(substr(collected,1,10)>=? OR collected IS NULL OR collected='')"); p.push(from); }
  const eq = (c, v) => { v = trim(v); if (v) { w.push(c + '=?'); p.push(v); } };
  eq('status', f.status); eq('type', f.type); eq('account', f.account); if (f.vip === 'yes') w.push('vip=1');
  const W = 'WHERE ' + w.join(' AND ');
  const t = await one(env, `SELECT COUNT(*) total, SUM(status='Signed') signed, SUM(status IN ('Returned','Returning')) returned, SUM(vip=1) vip, COALESCE(SUM(cod),0) cod, COALESCE(SUM(CASE WHEN status='Signed' THEN cod ELSE 0 END),0) codSigned, COALESCE(SUM(CASE WHEN status IN ('Returned','Returning') THEN cod ELSE 0 END),0) codReturned, COALESCE(SUM(fee),0) fees, COALESCE(AVG(NULLIF(attempts,0)),0) attempts, COALESCE(SUM(pieces),0) pieces FROM courier ${W}`, ...p) || {};
  const done = (t.signed || 0) + (t.returned || 0);
  const byStatus = await all(env, `SELECT COALESCE(NULLIF(status,''),'—') k, COUNT(*) n, COALESCE(SUM(cod),0) cod FROM courier ${W} GROUP BY k ORDER BY n DESC`, ...p);
  const byType = await all(env, `SELECT COALESCE(NULLIF(type,''),'Standard') k, COUNT(*) n, SUM(status IN ('Returned','Returning')) returned FROM courier ${W} GROUP BY k ORDER BY n DESC LIMIT 10`, ...p);
  const byAccount = await all(env, `SELECT COALESCE(NULLIF(account,''),'—') k, COUNT(*) n, SUM(status='Signed') signed, SUM(status IN ('Returned','Returning')) returned, COALESCE(SUM(cod),0) cod FROM courier ${W} GROUP BY k ORDER BY n DESC LIMIT 15`, ...p);
  const reasons = await all(env, `SELECT reason k, COUNT(*) n FROM courier ${W} AND status IN ('Returned','Returning') AND reason<>'' GROUP BY reason ORDER BY n DESC LIMIT 12`, ...p);
  const daily = await all(env, `SELECT substr(collected,1,10) d, COUNT(*) n, SUM(status='Signed') signed, SUM(status IN ('Returned','Returning')) returned FROM courier ${W} AND collected<>'' GROUP BY d ORDER BY d DESC LIMIT 45`, ...p);
  const att = await all(env, `SELECT CASE WHEN attempts>=3 THEN '3+' ELSE CAST(attempts AS TEXT) END k, COUNT(*) n FROM courier ${W} GROUP BY k ORDER BY k`, ...p);
  const stuck = await all(env, `SELECT waybill,num,status,account,last_scan,cod FROM courier ${W} AND status NOT IN ('Signed','Returned') AND last_scan<>'' ORDER BY last_scan ASC LIMIT 15`, ...p);
  let facets = null; if (a.facets) { const d = c => all(env, `SELECT DISTINCT ${c} v FROM courier WHERE ${c}<>'' ORDER BY v LIMIT 200`); const [s, ty, ac] = await Promise.all([d('status'), d('type'), d('account')]); facets = { status: s.map(x => x.v), type: ty.map(x => x.v), account: ac.map(x => x.v) }; }
  return { page: 'shipping', days, facets, totals: { ...t, cod: Math.round(t.cod), codSigned: Math.round(t.codSigned), codReturned: Math.round(t.codReturned), fees: Math.round(t.fees), attempts: Math.round((t.attempts || 0) * 10) / 10, deliveryRate: done ? pct(t.signed, done) : null, returnRate: done ? pct(t.returned, done) : null }, byStatus, byType, byAccount, reasons, daily: daily.reverse(), attempts: att, stuck };
}
