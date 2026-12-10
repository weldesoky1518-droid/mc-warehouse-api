import { loadPlaces } from './places.js';
import { upcCandidates, trim, num, normBarcode, parseSku, skuUpc, natCmp, err, all, one, run, batch, prep, cfg, audit, kvGet, kvSet, chunk, dstr } from './util.js';
import { cancelTokens } from './picking.js';
import { accuracyKpi } from './ops.js';
import { importCourier } from './courier.js';
import { importReceiving } from './stations.js';

/* ================= الاستيراد (دفعات من التطبيق) ================= */
const RX = {
  bc: [/upc/i, /bar\s*code/i, /باركود/], sku: [/desc(ription)?\s*2/i, /sku\s*2/i, /^sku$/i, /sku/i], dept: [/^dept/i, /department/i, /^قسم/], season: [/^season$/i, /سيزون/],
  color: [/^colou?r$/i, /لون/], size: [/^size$/i, /مقاس/], desc: [/desc/i, /name/i, /وصف/, /اسم/], qty: [/on\s*hand/i, /qty/i, /quantity/i, /كمية/, /رصيد/]
};
const findHeaderRow = (vals, rxs) => { for (let i = 0; i < Math.min(20, vals.length); i++) if ((vals[i] || []).some(c => rxs.some(rx => rx.test(trim(c))))) return i; return -1; };
const findCol = (h, rxs) => { for (const rx of rxs) { const i = h.findIndex(x => rx.test(x)); if (i >= 0) return i; } return -1; };
async function importOnHand(env, vals) {
  const hr = findHeaderRow(vals, RX.bc.concat(RX.sku)); if (hr < 0) throw err('BAD_INPUT', 'الملف فاضي أو مفيهوش عناوين (UPC / الكمية).');
  const h = vals[hr].map(trim), cB = findCol(h, RX.bc), cS1 = h.findIndex(x => /^sku\s*1$/i.test(x)), cS = cS1 >= 0 ? cS1 : findCol(h, RX.sku), cGen = h.findIndex(x => /^gender$/i.test(x)), cPr = h.findIndex(x => /unit\s*price|^price$|سعر/i.test(x)), cD = findCol(h, RX.desc), cQ = findCol(h, RX.qty), cDept = findCol(h, RX.dept), cSeas = findCol(h, RX.season), cCol = findCol(h, RX.color), cSz = findCol(h, RX.size);
  if (cQ < 0) throw err('BAD_INPUT', 'مش لاقي عمود الكمية. العناوين: ' + h.filter(Boolean).join(' | '));
  if (cB < 0) throw err('BAD_INPUT', 'مش لاقي عمود UPC/الباركود. العناوين: ' + h.filter(Boolean).join(' | '));
  const depts = {}, items = new Map(), st = { rows: 0, grandTotal: 0, blank: 0, negative: 0, dupBarcode: 0 };
  for (let i = hr + 1; i < vals.length; i++) {
    const r = vals[i] || [];
    if (/grand\s*total/i.test(r.join(' '))) { st.grandTotal++; continue; }
    const bc = normBarcode(r[cB]), sku = cS >= 0 ? trim(r[cS]) : '';
    if (!bc) { st.blank++; continue; }
    const q = num(r[cQ]); if (q < 0) st.negative++;
    if (items.has(bc)) { st.dupBarcode++; items.get(bc).qty += q; continue; }
    const dm = cDept >= 0 ? /^\s*(\d{1,3})\b/.exec(trim(r[cDept])) : null, ttl = cD >= 0 ? trim(r[cD]) : '', cs = [cCol >= 0 ? trim(r[cCol]) : '', cSz >= 0 ? trim(r[cSz]) : ''].filter(Boolean).join(' / ');
    const deptTxt = cDept >= 0 ? trim(r[cDept]) : ''; if (dm && /^\s*\d{1,3}\s+\S/.test(deptTxt)) depts[('000' + dm[1]).slice(-3)] = deptTxt.replace(/^\s*\d{1,3}\s+/, '');
    items.set(bc, { gender: cGen >= 0 ? trim(r[cGen]) : '', color: cCol >= 0 ? trim(r[cCol]) : '', size: cSz >= 0 ? trim(r[cSz]) : '', price: cPr >= 0 ? num(r[cPr]) : 0, bc, sku, title: (ttl + (cs ? ' ' + cs : '')).trim(), qty: q, cat: dm ? ('000' + dm[1]).slice(-3) : '', season: cSeas >= 0 ? trim(r[cSeas]).toUpperCase() : '' }); st.rows++;
  }
  const old = new Map((await all(env, 'SELECT upc,sku,title,category,season,erp_qty,in_erp,gender,color,size,price FROM products')).map(p => [p.upc, p]));
  const stm = []; let added = 0, changed = 0, gone = 0; const now = Date.now();
  for (const it of items.values()) {
    const o = old.get(it.bc);
    if (!o) { stm.push(prep(env, 'INSERT INTO products(upc,sku,title,category,season,erp_qty,in_erp,updated,gender,color,size,price) VALUES(?,?,?,?,?,?,1,?,?,?,?,?)', it.bc, it.sku, it.title, it.cat, it.season, it.qty, now, it.gender, it.color, it.size, it.price)); added++; }
    else if (o.erp_qty !== it.qty || !o.in_erp || (it.sku && o.sku !== it.sku) || (it.title && o.title !== it.title) || (it.cat && o.category !== it.cat) || (it.season && o.season !== it.season) || (it.gender || '') !== (o.gender || '') || (it.color || '') !== (o.color || '') || (it.size || '') !== (o.size || '') || (it.price || 0) !== (o.price || 0)) {
      stm.push(prep(env, 'UPDATE products SET sku=?,title=?,category=?,season=?,erp_qty=?,in_erp=1,updated=?,gender=?,color=?,size=?,price=? WHERE upc=?', it.sku || o.sku, it.title || o.title, it.cat || o.category, it.season || o.season, it.qty, now, it.gender, it.color, it.size, it.price, it.bc)); if (o.erp_qty !== it.qty) changed++;
    }
  }
  for (const [u, o] of old) if (!items.has(u) && o.in_erp) { stm.push(prep(env, 'UPDATE products SET in_erp=0, erp_qty=0, updated=? WHERE upc=?', now, u)); gone++; }
  await batch(env, stm);
  if (Object.keys(depts).length) { const cur = await kvGet(env, 'dept_names'); const js = JSON.stringify(depts); if (cur !== js) await kvSet(env, 'dept_names', js); }
  await linkShopify(env);
  const msg = `On Hand (${cS1 >= 0 ? 'الشكل الجديد SKU 1' : 'الشكل القديم'}): ${st.rows} صنف | جديد ${added} | اتغيّر ${changed} | اختفى ${gone}\nاستبعدت: إجمالي ${st.grandTotal} | فاضي ${st.blank} | باركود مكرر اتجمّع ${st.dupBarcode} | سالب ${st.negative}`;
  return { ...st, added, changed, gone, message: msg };
}
export async function importChunk(env, a, c) {
  const kind = a.kind; if (!['onhand', 'courier', 'sales', 'receiving'].includes(kind)) throw err('BAD_INPUT', 'نوع الملف غير معروف');
  const rows = a.rows || [], seq = Number(a.seq) || 0; if (!rows.length && !a.last) throw err('BAD_INPUT', 'مفيش بيانات'); if (rows.length > 3000) throw err('BAD_INPUT', 'الدفعة كبيرة');
  if (seq === 0) await run(env, 'DELETE FROM import_stage WHERE kind=?', kind);
  if (rows.length) await run(env, 'INSERT INTO import_stage(kind,seq,i,row) VALUES(?,?,?,?)', kind, seq, 0, JSON.stringify(rows));   // صف واحد لكل دفعة (توفير كتابة)
  if (!a.last) return { ok: true, seq };
  const vals = (await all(env, 'SELECT row FROM import_stage WHERE kind=? ORDER BY seq,i', kind)).flatMap(r => JSON.parse(r.row));
  await run(env, 'DELETE FROM import_stage WHERE kind=?', kind);
  let res;
  if (kind === 'onhand') res = await importOnHand(env, vals);
  else if (kind === 'courier') res = await importCourier(env, vals);
  else if (kind === 'receiving') res = await importReceiving(env, vals);
  else throw err('BAD_INPUT', 'استيراد ملف المبيعات بيتم تلقائي من Shopify (مش محتاج ملف).');
  await kvSet(env, 'home_cache', ''); await audit(env, c.user.username, 'import ' + kind, res.message);
  return { done: true, message: res.message };
}
/** ربط On Hand بمخزون Shopify بالـ UPC (SQL بالكامل علشان السرعة) */
export async function linkShopify(env) {
  await run(env, `UPDATE products SET shopify=(SELECT SUM(available) FROM shopify_variants v WHERE v.upc=products.upc) WHERE shopify IS NOT (SELECT SUM(available) FROM shopify_variants v WHERE v.upc=products.upc)`);
  await kvSet(env, 'home_cache', '');
}

/* ================= الرئيسية ================= */
async function reorderRows(env) {
  const win = Number(await cfg(env, 'Reorder.Window', '30')) || 30, cover = Number(await cfg(env, 'Reorder.CoverDays', '7')) || 7, since = Date.now() - win * 86400000;
  const toks = (await cancelTokens(env)).filter(t => /^[^%_'"\\]+$/.test(t)), notLike = toks.map(() => `AND LOWER(o.tags) NOT LIKE ?`).join(' ');
  const sold = await all(env, `SELECT l.upc, SUM(l.qty) AS sold FROM order_lines l JOIN orders o ON o.num=l.num WHERE o.created>=? AND o.cancelled=0 ${notLike} AND l.upc<>'' GROUP BY l.upc`, since, ...toks.map(t => '%' + t + '%'));
  const dem = new Map((await all(env, 'SELECT upc, SUM(qty) q FROM picking WHERE done=0 GROUP BY upc')).map(r => [r.upc, r.q]));
  const prods = new Map((await all(env, 'SELECT upc,sku,title,location,erp_qty,shopify FROM products WHERE in_erp=1')).map(p => [p.upc, p]));
  const out = [];
  for (const s of sold) {
    const p = prods.get(s.upc); if (!p || s.sold <= 0) continue;
    const avail = p.shopify !== null && p.shopify !== undefined ? p.shopify : p.erp_qty, pd = s.sold / win, dc = Math.round(Math.max(avail, 0) / pd * 10) / 10;
    if (dc < cover) out.push({ u: p.upc, sku: p.sku, t: p.title, avail, sold: s.sold, perDay: Math.round(pd * 100) / 100, cover: dc, min: Math.ceil(pd * cover), suggest: Math.max(Math.ceil(pd * cover * 2 - avail), 1), loc: p.location, demand: dem.get(p.upc) || 0 });
  }
  out.sort((x, y) => x.cover - y.cover); return { rows: out, cover };
}
export async function reorderList(env) { const r = await reorderRows(env); return { rows: r.rows.slice(0, 300), total: r.rows.length, days: r.cover }; }
export { reorderRows };
export async function home(env) {
  const cached = await kvGet(env, 'home_cache'); if (cached) { try { const j = JSON.parse(cached); if (Date.now() - j._t < 60000) return j; } catch (e) {} }
  const m = { opening: false, onhand: true, actual: 0, actualItems: null, gapAE: null, negative: null, accuracy: null, openExc: 0, byType: {}, pendOrders: 0, pendPieces: 0, recvToday: 0, soldToday: 0, retToday: 0, returnsArea: 0, putawayPieces: 0, excRows: [], dayRows: [] };
  const p = await one(env, `SELECT SUM(CASE WHEN in_erp=1 THEN erp_qty ELSE 0 END) erp, SUM(CASE WHEN in_erp=1 AND erp_qty>0 THEN 1 ELSE 0 END) items, SUM(CASE WHEN in_erp=1 AND shopify IS NOT NULL THEN shopify ELSE 0 END) sh,
     SUM(CASE WHEN in_erp=1 AND shopify IS NOT NULL AND erp_qty<>shopify THEN 1 ELSE 0 END) gap, SUM(CASE WHEN in_erp=1 AND location='' THEN 1 ELSE 0 END) noloc FROM products`);
  const v = await one(env, 'SELECT COALESCE(SUM(available),0) s, COUNT(*) n FROM shopify_variants');
  const pk = await one(env, `SELECT COUNT(DISTINCT num) orders, COALESCE(SUM(qty),0) pieces, COALESCE(SUM(CASE WHEN done=1 THEN qty ELSE 0 END),0) picked, COUNT(DISTINCT CASE WHEN ready=0 THEN num END) short FROM picking`);
  m.erp = p.erp || 0; m.erpItems = p.items || 0; m.shopify = p.sh || 0; m.shopifyAll = v.s; m.shopifyVariants = v.n; m.shopifyMatched = m.shopify; m.gapES = p.gap || 0; m.noLoc = p.noloc || 0;
  m.orders = pk.orders; m.pieces = pk.pieces; m.pickedPieces = pk.picked; m.shortOrders = pk.short; m.readyOrders = pk.orders - pk.short;
  m.reorderCount = (await reorderRows(env)).rows.length;
  m.alerts = (await one(env, 'SELECT COUNT(*) n FROM (SELECT pk.upc FROM picking pk LEFT JOIN products p ON p.upc=pk.upc WHERE pk.done=0 AND pk.upc<>\'\' GROUP BY pk.upc HAVING SUM(pk.qty) > COALESCE(MAX(p.erp_qty),0))')).n;
  m.held = (await one(env, 'SELECT COUNT(*) n FROM holds WHERE status=?', 'واقف')).n;
  m.accuracy = await accuracyKpi(env);
  m.updated = new Date().toLocaleString('sv-SE', { timeZone: env.TZ || 'Africa/Cairo' }).slice(0, 16);
  m.gapTitle = 'أكبر 10 فروق (On Hand - Shopify)';
  m.gapRows = (await all(env, `SELECT sku, title, upc, erp_qty-shopify AS g FROM products WHERE in_erp=1 AND shopify IS NOT NULL AND erp_qty<>shopify ORDER BY ABS(erp_qty-shopify) DESC LIMIT 10`)).map(x => [(x.sku || x.upc) + ' ' + trim(x.title).slice(0, 14), x.g]);
  m.catRows = (await all(env, `SELECT COALESCE(NULLIF(category,''),'—') c, SUM(erp_qty) e, SUM(COALESCE(shopify,0)) s FROM products WHERE in_erp=1 GROUP BY c ORDER BY e DESC LIMIT 8`)).map(x => [x.c, 0, x.e, x.s]);
  m.demRows = (await all(env, `SELECT COALESCE(NULLIF(sku,''),upc) n, SUM(qty) q FROM picking WHERE upc<>'' GROUP BY upc ORDER BY q DESC LIMIT 10`)).map(x => [x.n, x.q, 0]);
  m._t = Date.now(); try { await kvSet(env, 'home_cache', JSON.stringify(m)); } catch (e) { /* قراءة بس لو الكتابة واقفة */ } return m;
}

/* ================= استعلام ================= */
export async function lookup(env, a) {
  const q = trim(a.q); if (!q) throw err('BAD_INPUT', 'اكتب باركود أو كود أو اسم');
  let bc = normBarcode(q); let hits = await all(env, 'SELECT * FROM products WHERE upc=? AND in_erp=1', bc), exact = hits.length > 0;
  if (!exact && /^[0-9A-Za-z\s\u200e\u200f]{6,16}$/.test(q)) for (const c of upcCandidates(q).slice(1)) { const h2 = await all(env, 'SELECT * FROM products WHERE upc=? AND in_erp=1', c); if (h2.length) { hits = h2; exact = true; bc = c; break; } }
  if (!hits.length) {
    const toks = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    hits = await all(env, `SELECT * FROM products WHERE in_erp=1 AND ${toks.map(() => `LOWER(sku||' '||title||' '||upc) LIKE ?`).join(' AND ')} ORDER BY sku LIMIT 60`, ...toks.map(t => '%' + t + '%'));
  }
  const out = { query: q, total: hits.length };
  if (!hits.length) { const sf = await shopifyOnly(env, q, bc); if (sf) return sf; out.notFound = true; out.matches = []; return out; }
  const pl = await loadPlaces(env);
  out.matches = hits.slice(0, 25).map(p => ({ upc: p.upc, sku: p.sku, title: p.title, location: p.location || pl.resolve(p.sku), erp: p.erp_qty }));
  if (hits.length === 1 || exact) out.detail = await lookupDetail(env, hits[0]);
  return out;
}
async function lookupDetail(env, p) {
  const d = await one(env, 'SELECT COALESCE(SUM(qty),0) q FROM picking WHERE upc=? AND done=0', p.upc), s = parseSku(p.sku);
  return { upc: p.upc, sku: p.sku, title: p.title, category: p.category, season: p.season, model: s.model, location: p.location || (await loadPlaces(env)).resolve(p.sku), location2: p.location2, rule: '', erp: p.erp_qty, shopify: p.shopify === undefined ? null : p.shopify,
    inErp: p.in_erp ? 'Yes' : 'No', inShopify: p.shopify === null || p.shopify === undefined ? 'No' : 'Yes', opening: 0, received: 0, sold: 0, returned: 0, adjust: 0, actual: p.erp_qty, gapActualErp: null, erpShopify: p.shopify === null || p.shopify === undefined ? null : p.erp_qty - p.shopify,
    returnsArea: 0, pendingDemand: d.q, movements: [], hasOpening: false };
}
async function shopifyOnly(env, q, bc) {
  const toks = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
  const hits = bc ? await all(env, 'SELECT * FROM shopify_variants WHERE upc=? LIMIT 25', bc) : await all(env, `SELECT * FROM shopify_variants WHERE ${toks.map(() => `LOWER(sku||' '||title||' '||upc) LIKE ?`).join(' AND ')} LIMIT 25`, ...toks.map(t => '%' + t + '%'));
  if (!hits.length) return null;
  const out = { total: hits.length, shopifyOnly: true, matches: hits.map(v => ({ upc: v.upc, sku: v.sku, title: v.title, location: '', erp: 0 })) };
  if (hits.length === 1 || bc) { const v = hits[0], s = parseSku(v.sku), d = await one(env, 'SELECT COALESCE(SUM(qty),0) q FROM picking WHERE upc=? AND done=0', v.upc);
    out.detail = { upc: v.upc, sku: v.sku, title: v.title, category: s.cat, season: s.season, model: s.model, location: '', location2: '', rule: '', erp: 0, shopify: v.available, inErp: 'No', inShopify: 'Yes', opening: 0, received: 0, sold: 0, returned: 0, adjust: 0, actual: 0, gapActualErp: null, erpShopify: null, returnsArea: 0, pendingDemand: d.q, movements: [], hasOpening: false, notInErp: true }; }
  return out;
}
/** استعلام شامل: بيدوّر على أوردر برقمه أو صنف، ويقارن Shopify + On Hand + المكان */
export async function lookupAll(env, a) {
  const q = trim(a.q).replace(/^#/, ''); if (!q) throw err('BAD_INPUT', 'اكتب باركود أو كود أو اسم أو رقم أوردر');
  if (/^\d{4,7}$/.test(q)) {
    const o = await one(env, 'SELECT * FROM orders WHERE num=?', q);
    if (o) {
      const toks = await cancelTokens(env), canc = !!o.cancelled || toks.some(t => String(o.tags).toLowerCase().includes(t));
      const ls = await all(env, 'SELECT * FROM order_lines WHERE num=?', q), pm = {}; (await all(env, `SELECT upc,location,erp_qty,shopify FROM products WHERE upc IN (${ls.map(() => '?').join(',') || "''"})`, ...ls.map(l => l.upc))).forEach(p => pm[p.upc] = p);
      const lines = ls.map(l => { const p = pm[l.upc] || {}, avail = p.erp_qty === undefined ? 0 : p.erp_qty; return { sku: l.sku, upc: l.upc, title: l.title, qty: l.qty, unful: l.unful, location: p.location || '', avail, ok: avail >= l.unful }; });
      const report = [`الأوردر #${q} — إنشاء ${o.cdate}`, `الدفع: ${o.financial}${o.cod ? ' (عند الاستلام)' : ''} | قيمة الأوردر: ${o.subtotal}`, `التاج: ${o.tags || '—'}`];
      if (canc) report.push('تنبيه: الأوردر ملغي'); lines.forEach(l => { if (!l.ok && l.unful > 0) report.push(`تنبيه: ${l.sku} المتاح ${l.avail} أقل من المطلوب ${l.unful}`); if (!l.location) report.push(`تنبيه: ${l.sku} مالوش مكان`); });
      return { kind: 'order', found: true, order: q, cancelled: canc, report, lines };
    }
    if (!/^\d{6,}$/.test(q)) return { kind: 'order', found: false, order: q };
  }
  const r = await lookup(env, { q }); const items = [];
  for (const m of (r.matches || []).slice(0, 10)) {
    const p = await one(env, 'SELECT * FROM products WHERE upc=?', m.upc), sv = await all(env, 'SELECT SUM(available) s FROM shopify_variants WHERE upc=?', m.upc), live = sv[0] && sv[0].s !== null ? sv[0].s : null, d = await one(env, 'SELECT COALESCE(SUM(qty),0) q FROM picking WHERE upc=? AND done=0', m.upc);
    const erp = p ? p.erp_qty : 0, rep = [`On Hand ${erp} | Shopify ${live === null ? 'غير موجود' : live} | مطلوب في أوردرات مفتوحة ${d.q}`];
    if (live !== null && live !== erp) rep.push(`تنبيه: فرق ${erp - live} بين On Hand وShopify`); if (!m.location) rep.push('تنبيه: مالوش مكان'); if (d.q > erp) rep.push(`تنبيه: المطلوب ${d.q} أكبر من On Hand ${erp}`);
    items.push({ upc: m.upc, sku: m.sku, title: m.title, location: m.location, location2: p ? p.location2 : '', erp, shopify: p ? p.shopify : null, shopifyLive: live, pendingDemand: d.q, hasOpening: false, report: rep });
  }
  return { kind: 'item', total: r.total || 0, items };
}

/* ================= مقارنة ================= */
export async function compare(env, a) {
  const q = trim(a.q).toLowerCase(), f = a.f || 'all', loc = trim(a.location).toLowerCase(), w = ['in_erp=1'], p = [];
  if (q) { w.push(`LOWER(upc||' '||sku||' '||title) LIKE ?`); p.push('%' + q + '%'); }
  if (loc) { w.push(`LOWER(location) LIKE ?`); p.push(loc + '%'); }
  if (f === 'es' || f === 'gap') w.push('shopify IS NOT NULL AND erp_qty<>shopify'); if (f === 'noshop') w.push('shopify IS NULL');
  const W = w.join(' AND '), tot = await one(env, `SELECT COUNT(*) items, COALESCE(SUM(erp_qty),0) e, COALESCE(SUM(COALESCE(shopify,0)),0) s, SUM(CASE WHEN shopify IS NOT NULL AND erp_qty<>shopify THEN 1 ELSE 0 END) es FROM products WHERE ${W}`, ...p);
  const off = Number(a.offset) || 0, lim = Math.min(Number(a.limit) || 100, 300);
  const rows = await all(env, `SELECT upc,sku,title,location,erp_qty,shopify FROM products WHERE ${W} ORDER BY ABS(COALESCE(erp_qty-shopify,0)) DESC, sku LIMIT ? OFFSET ?`, ...p, lim, off);
  return { opening: false, onhand: true, total: tot.items, offset: off, totals: { e: tot.e, s: tot.s, a: 0, items: tot.items, es: tot.es || 0, ae: 0 }, rows: rows.map(r => ({ u: r.upc, sku: r.sku, t: r.title, loc: r.location, a: null, e: r.erp_qty, s: r.shopify === undefined ? null : r.shopify, d1: null, d2: r.shopify === null ? null : r.erp_qty - r.shopify })) };
}
export async function barcodeGaps(env) { const rows = await all(env, 'SELECT * FROM barcode_gaps LIMIT 300'), t = await one(env, 'SELECT COUNT(*) n FROM barcode_gaps'); return { rows: rows.map(g => ({ order: g.num, sku: g.sku, variant: g.variant, bc: g.bc, su: g.su, issue: g.issue, used: g.used })), total: t.n }; }

/* ================= إعدادات وأماكن ================= */
export async function configList(env) {
  const { DEFAULT_CONFIG, cfgAll } = await import('./util.js'), c = await cfgAll(env);
  return { rows: DEFAULT_CONFIG.map(r => ({ key: r[0], value: String(c[r[0]] === undefined ? '' : c[r[0]]), note: r[2] })) };
}
export async function configSet(env, a, c) {
  const { DEFAULT_CONFIG, bustCfg } = await import('./util.js'), key = trim(a.key); if (!DEFAULT_CONFIG.some(r => r[0] === key)) throw err('BAD_INPUT', 'الإعداد ده مش موجود');
  await run(env, 'INSERT INTO config(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', key, String(a.value === undefined ? '' : a.value).slice(0, 500)); bustCfg(env); await kvSet(env, 'home_cache', '');
  await audit(env, c.user.username, 'config', key); return { ok: true };
}
const locCode = s => trim(s).toUpperCase().replace(/\s+/g, '');
export async function locList(env) {
  // عدّ الأصناف والقواعد بجروب واحد بدل عدّ منفصل لكل مكان (كان بيمسح جدول المنتجات كله مرة لكل مكان)
  const rows = await all(env, 'SELECT code,warehouse,section,cabinet,shelf,note FROM locations ORDER BY code');
  const items = new Map((await all(env, "SELECT location l, COUNT(*) n FROM products WHERE location<>'' GROUP BY location")).map(r => [r.l, r.n]));
  const rules = new Map((await all(env, 'SELECT place p, COUNT(*) n FROM place_rules GROUP BY place')).map(r => [r.p, r.n]));
  return { rows: rows.map(r => Object.assign(r, { items: items.get(r.code) || 0, rules: rules.get(r.code) || 0 })) };
}
export async function locSave(env, a, c) {
  const wh = trim(a.warehouse), cb = trim(a.cabinet).toUpperCase(), sh = trim(a.shelf), sec = trim(a.section).replace(/,/g, ' ');
  const code = locCode(a.code) || (wh && cb && sh ? locCode(wh) + (sec ? ',' + locCode(sec) : '') + ',' + cb + sh : ''); if (!code) throw err('BAD_INPUT', 'اختار المخزن والدولاب والرف');
  await run(env, `INSERT INTO locations(code,warehouse,section,cabinet,shelf,note) VALUES(?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET warehouse=excluded.warehouse,section=excluded.section,cabinet=excluded.cabinet,shelf=excluded.shelf,note=excluded.note`, code, trim(a.warehouse), sec, trim(a.cabinet), trim(a.shelf), trim(a.note));
  await audit(env, c.user.username, 'loc save', code); return { code };
}
export async function locDelete(env, a, c) { const code = locCode(a.code); const n = await one(env, 'SELECT (SELECT COUNT(*) FROM products WHERE location=?1)+(SELECT COUNT(*) FROM place_rules WHERE place=?1) n', code); if (n.n) throw err('BAD_INPUT', 'المكان ده مربوط بـ ' + n.n + ' صنف. انقلهم الأول.'); await run(env, 'DELETE FROM locations WHERE code=?', code); return {}; }
/** ربط أصناف بمكان: بالـ UPC أو بمقدمة الـ SKU */
export async function setLocation(env, a, c) {
  const code = locCode(a.code); if (code && !(await one(env, 'SELECT 1 FROM locations WHERE code=?', code))) throw err('BAD_INPUT', 'المكان ' + code + ' مش متسجّل. ضيفه الأول.');
  const upcs = (a.upcs || []).map(normBarcode).filter(Boolean), pre = trim(a.skuPrefix).toUpperCase();
  let n = 0;
  if (upcs.length) for (const ch of chunk(upcs, 80)) n += ((await run(env, `UPDATE products SET location=? WHERE upc IN (${ch.map(() => '?').join(',')})`, code, ...ch)).meta || {}).changes || 0;
  if (pre) n += ((await run(env, `UPDATE products SET location=? WHERE UPPER(sku) LIKE ?`, code, pre.replace(/[%_]/g, '') + '%')).meta || {}).changes || 0;
  await audit(env, c.user.username, 'setLocation', code + ' x' + n); await kvSet(env, 'home_cache', ''); return { changed: n };
}

/** خيارات القوايم (مخزن/دولاب/رف) قابلة للتعديل */
const DEF_OPTS = { warehouse: ['Main', 'Office 1', 'Office 2'], section: [], cabinet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''), shelf: ['1', '2', '3', '4', '5', '6', '7'] };
export async function locOptions(env) { let o = {}; try { o = JSON.parse((await kvGet(env, 'loc_opts')) || '{}'); } catch (e) { } return { warehouse: o.warehouse && o.warehouse.length ? o.warehouse : DEF_OPTS.warehouse, section: Array.isArray(o.section) ? o.section : [], cabinet: o.cabinet && o.cabinet.length ? o.cabinet : DEF_OPTS.cabinet, shelf: o.shelf && o.shelf.length ? o.shelf : DEF_OPTS.shelf }; }
export async function locOptionsSave(env, a, c) {
  const k = trim(a.key); if (!DEF_OPTS[k]) throw err('BAD_INPUT', 'خيار غير معروف');
  const vals = [...new Set((a.values || []).map(v => trim(v)).filter(Boolean).map(v => v.slice(0, 30)))].slice(0, 100); if (!vals.length && k !== 'section') throw err('BAD_INPUT', 'لازم يفضل خيار واحد على الأقل');
  const cur = await locOptions(env); cur[k] = k === 'cabinet' ? vals.map(v => v.toUpperCase()) : k === 'section' ? vals.map(v => v.replace(/,/g, ' ')) : vals; await kvSet(env, 'loc_opts', JSON.stringify(cur)); await audit(env, c.user.username, 'loc options', k); return cur;
}
