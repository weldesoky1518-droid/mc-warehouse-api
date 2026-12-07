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
  if (page === 'shipping') return shipping(env, a);
  throw Object.assign(new Error('صفحة غير معروفة'), { code: 'BAD_INPUT' });
}

async function onhand(env, a) {
  const f = a.f || {}, w = ['in_erp=1'], p = [];
  const eq = (col, v) => { v = trim(v); if (v) { w.push(col + '=?'); p.push(v); } };
  eq('category', f.dept); eq('season', f.season); eq('gender', f.gender); eq('color', f.color); eq('size', f.size);
  const q = trim(f.q).toUpperCase(); if (q) { w.push('(UPPER(sku) LIKE ? OR upc LIKE ? OR UPPER(title) LIKE ?)'); p.push('%' + q + '%', '%' + q + '%', '%' + q + '%'); }
  if (f.stock === 'zero') w.push('erp_qty=0'); else if (f.stock === 'neg') w.push('erp_qty<0'); else if (f.stock === 'low') w.push('erp_qty BETWEEN 1 AND 2'); else if (f.stock === 'pos') w.push('erp_qty>0');
  if (f.gap === 'yes') w.push('shopify IS NOT NULL AND shopify<>erp_qty'); if (f.noshop === 'yes') w.push('shopify IS NULL');
  const W = 'WHERE ' + w.join(' AND '), val = 'SUM(CASE WHEN erp_qty>0 THEN erp_qty*COALESCE(price,0) ELSE 0 END)';
  const t = await one(env, `SELECT COUNT(*) upcs, COALESCE(SUM(CASE WHEN erp_qty>0 THEN erp_qty ELSE 0 END),0) pieces, COALESCE(${val},0) value, SUM(erp_qty<0) neg, SUM(erp_qty=0) zero, SUM(erp_qty BETWEEN 1 AND 2) low, SUM(shopify IS NOT NULL AND shopify<>erp_qty) gap, SUM(shopify IS NULL) noshop, COUNT(DISTINCT substr(sku,1,instr(sku||' ',' ')-1)) skus FROM products ${W}`, ...p) || {};
  const grp = col => all(env, `SELECT ${col} k, COUNT(*) upcs, SUM(CASE WHEN erp_qty>0 THEN erp_qty ELSE 0 END) pieces, ROUND(COALESCE(${val},0)) value FROM products ${W} GROUP BY ${col} ORDER BY pieces DESC LIMIT 40`, ...p);
  const [byDept, bySeason, byGender, bySize, byColor] = await Promise.all([grp('category'), grp('season'), grp('gender'), grp('size'), grp('color')]);
  const top = await all(env, `SELECT sku,title,upc,erp_qty q,shopify s,location FROM products ${W} ORDER BY erp_qty DESC LIMIT 15`, ...p);
  const bands = await all(env, `SELECT CASE WHEN price<=0 OR price IS NULL THEN 'بدون سعر' WHEN price<500 THEN 'أقل من 500' WHEN price<1000 THEN '500 - 999' WHEN price<1500 THEN '1000 - 1499' ELSE '1500 فأكثر' END k, COUNT(*) upcs, SUM(CASE WHEN erp_qty>0 THEN erp_qty ELSE 0 END) pieces FROM products ${W} GROUP BY k ORDER BY MIN(COALESCE(price,0))`, ...p);
  const dist = c => all(env, `SELECT DISTINCT ${c} v FROM products WHERE in_erp=1 AND ${c}<>'' ORDER BY v LIMIT 200`);
  let facets = null; if (a.facets) { const [d, s, g, c, z] = await Promise.all([dist('category'), dist('season'), dist('gender'), dist('color'), dist('size')]); facets = { dept: d.map(x => x.v), season: s.map(x => x.v), gender: g.map(x => x.v), color: c.map(x => x.v), size: z.map(x => x.v) }; }
  let names = {}; try { names = JSON.parse((await kvGet(env, 'dept_names')) || '{}'); } catch (e) { }
  let noPlace = null; if (!q && !f.size && !f.color) { const pl = await loadPlaces(env); const rows = await all(env, `SELECT sku,location FROM products ${W} AND erp_qty>0`, ...p); noPlace = rows.filter(r => !r.location && !pl.find(r.sku)).length; }
  return { page: 'onhand', names, facets, totals: { ...t, value: Math.round(t.value || 0), noPlace }, byDept, bySeason, byGender, bySize, byColor, bands, top };
}

async function shopify(env, a) {
  const f = a.f || {}, days = lim(a.days, 30, 180), since = Date.now() - days * 864e5, from = dstr(since).slice(0, 10);
  const w = ['1=1'], p = [];
  const q = trim(f.q).toUpperCase(); if (q) { w.push('(UPPER(v.sku) LIKE ? OR v.upc LIKE ? OR UPPER(v.title) LIKE ?)'); p.push('%' + q + '%', '%' + q + '%', '%' + q + '%'); }
  if (f.ptype) { w.push('c.ptype=?'); p.push(trim(f.ptype)); }
  if (f.stock === 'zero') w.push('v.available=0'); else if (f.stock === 'neg') w.push('v.available<0'); else if (f.stock === 'pos') w.push('v.available>0'); else if (f.stock === 'low') w.push('v.available BETWEEN 1 AND 2');
  if (f.match === 'no') w.push('v.upc IS NOT NULL AND v.upc<>\'\' AND NOT EXISTS (SELECT 1 FROM products p WHERE p.upc=v.upc AND p.in_erp=1)');
  if (f.match === 'nobc') w.push('(v.upc IS NULL OR v.upc=\'\')');
  const W = 'WHERE ' + w.join(' AND '), J = 'FROM shopify_variants v LEFT JOIN catalog c ON c.vid=v.vid';
  const t = await one(env, `SELECT COUNT(*) variants, COALESCE(SUM(CASE WHEN v.available>0 THEN v.available ELSE 0 END),0) pieces, SUM(v.available=0) zero, SUM(v.available<0) neg, SUM(v.available BETWEEN 1 AND 2) low, SUM(v.upc IS NULL OR v.upc='') nobc, COALESCE(SUM(CASE WHEN v.available>0 THEN v.available*COALESCE(c.price,0) ELSE 0 END),0) value ${J} ${W}`, ...p) || {};
  const byType = await all(env, `SELECT COALESCE(NULLIF(c.ptype,''),'—') k, COUNT(*) variants, SUM(CASE WHEN v.available>0 THEN v.available ELSE 0 END) pieces, SUM(v.available=0) zero ${J} ${W} GROUP BY k ORDER BY pieces DESC LIMIT 30`, ...p);
  const notInOnHand = (await one(env, `SELECT COUNT(*) n FROM shopify_variants v WHERE v.upc<>'' AND v.upc IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products p WHERE p.upc=v.upc AND p.in_erp=1)`)) || {};
  const onhandNotShop = (await one(env, `SELECT COUNT(*) n FROM products WHERE in_erp=1 AND erp_qty>0 AND shopify IS NULL`)) || {};
  // مبيعات الفترة (أوردرات غير ملغية)
  const sold = await all(env, `SELECT ol.sku sku, MAX(ol.title) title, SUM(ol.qty) qty FROM order_lines ol JOIN orders o ON o.num=ol.num WHERE o.cancelled=0 AND substr(o.cdate,1,10)>=? GROUP BY ol.sku ORDER BY qty DESC LIMIT 15`, from);
  const oos = await all(env, `SELECT v.sku sku, MAX(v.title) title, SUM(ol.qty) qty FROM order_lines ol JOIN orders o ON o.num=ol.num JOIN shopify_variants v ON v.upc=ol.upc AND v.upc<>'' WHERE o.cancelled=0 AND substr(o.cdate,1,10)>=? AND v.available<=0 GROUP BY v.sku ORDER BY qty DESC LIMIT 15`, from);
  const typeSales = await all(env, `SELECT COALESCE(NULLIF(ol.ptype,''),'—') k, SUM(ol.qty) qty, COUNT(DISTINCT ol.num) orders FROM order_lines ol JOIN orders o ON o.num=ol.num WHERE o.cancelled=0 AND substr(o.cdate,1,10)>=? GROUP BY k ORDER BY qty DESC LIMIT 15`, from);
  const list = await all(env, `SELECT v.sku,v.title,v.upc,v.available av,c.price,c.ptype ${J} ${W} ORDER BY v.available DESC LIMIT 25`, ...p);
  let ptypes = null; if (a.facets) ptypes = (await all(env, `SELECT DISTINCT ptype v FROM catalog WHERE ptype<>'' ORDER BY v LIMIT 200`)).map(x => x.v);
  return { page: 'shopify', days, ptypes, totals: { ...t, value: Math.round(t.value || 0), notInOnHand: notInOnHand.n, onhandNotShop: onhandNotShop.n }, byType, sold, oos, typeSales, list };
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
