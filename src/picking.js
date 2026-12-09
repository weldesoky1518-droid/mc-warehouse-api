import { trim, num, normBarcode, resolveUpc, parseSku, isCancelled, natCmp, err, all, one, run, batch, prep, cfg, audit, kvSet, chunk, dstr } from './util.js';
import { loadPlaces } from './places.js';
export const HOLD_ACTIVE = 'واقف', HOLD_BACK = 'رجع للتحضير', HOLD_FULFILLED = 'اتجهز', HOLD_CANCELLED = 'اتلغى';
export const NO_LOC = '⚠ بدون مكان';
export async function cancelTokens(env) { return (await cfg(env, 'Picking.CancelTags', 'cancel,ملغي')).toLowerCase().split(',').map(trim).filter(Boolean); }
const orderCancelled = (o, tokens) => !!o.cancelled || isCancelled({ tags: String(o.tags || '').split('|').filter(Boolean) }, tokens);

/** توزيع المخزون المتاح على الأوردرات من الأقدم للأحدث */
export function allocate(rows, created, basis) {
  const avail = { ...basis }, idx = rows.map((r, i) => i);
  idx.sort((a, b) => (created[rows[a].num] || 0) - (created[rows[b].num] || 0) || natCmp(rows[a].num, rows[b].num));
  const bad = {};
  idx.forEach(i => {
    const r = rows[i]; r.short = 0; if (!r.upc) return;
    const a = Math.max(avail[r.upc] === undefined ? 0 : avail[r.upc], 0), give = Math.min(r.qty, a);
    avail[r.upc] = a - give; r.short = r.qty - give; if (r.short > 0) bad[r.num] = 1;
  });
  rows.forEach(r => { r.ready = bad[r.num] ? 0 : 1; });
  return { shortOrders: Object.keys(bad).length };
}
export async function rebuildPicking(env, a_force) {
  const tokens = await cancelTokens(env), daysBack = Number(await cfg(env, 'Picking.DaysBack', '30')) || 0, since = daysBack ? Date.now() - daysBack * 86400000 : 0;
  const stockOn = (await cfg(env, 'Picking.StockCheck', 'Yes')).toLowerCase() === 'yes';
  const prods = await all(env, 'SELECT upc,sku,location,location2,erp_qty,in_erp FROM products'), places = await loadPlaces(env);
  prods.forEach(p => { if (!p.location) p.location = places.resolve(p.sku); });
  const pset = new Set(prods.filter(p => p.in_erp).map(p => p.upc)), pmap = {}, avail = {};
  prods.forEach(p => { pmap[p.upc] = p; avail[p.upc] = p.in_erp ? p.erp_qty : 0; });
  const held = new Set((await all(env, 'SELECT num FROM holds WHERE status=?', HOLD_ACTIVE)).map(h => h.num));
  const LQ = ix => `SELECT o.num,o.oid,o.created,o.cdate,o.cancelled,o.tags,l.sku,l.upc AS bc,l.unful,l.title,l.variant,l.ptype FROM order_lines l${ix} JOIN orders o ON o.num=l.num WHERE l.unful>0 AND o.created>=?`;
  let lines; try { lines = await all(env, LQ(' INDEXED BY ix_ol_unful'), since); } catch (e) { if (/limit|quota/i.test(String(e.message))) throw e; lines = await all(env, LQ(''), since); } // الفهرس الجزئي: بيقرا السطور المفتوحة بس بدل الجدول كله
  const merged = new Map(), created = {}, gaps = [], seenGap = new Set(); let cancelled = 0; const cset = new Set();
  for (const l of lines) {
    if (orderCancelled(l, tokens)) { cset.add(l.num); continue; }
    if (held.has(l.num)) continue;
    created[l.num] = l.created;
    const rs = resolveUpc({ barcode: l.bc, sku: l.sku }, pset), upc = rs.upc;
    if (rs.issue && /تعارض|مختلف|مش في On Hand — |من غير باركود/.test(rs.issue)) { const gk = l.sku + '|' + rs.issue; if (!seenGap.has(gk)) { seenGap.add(gk); gaps.push([l.num, l.sku, l.variant || '', rs.bc, rs.su, rs.issue, upc]); } }
    const k = l.num + '|' + upc + '|' + (upc ? '' : trim(l.sku) + trim(l.variant)), cur = merged.get(k);
    if (cur) { cur.qty += l.unful; continue; }
    merged.set(k, { k, num: l.num, oid: l.oid, cdate: l.cdate, category: l.ptype || parseSku(l.sku).cat || '—', qty: l.unful, sku: trim(l.sku), cs: l.variant || '', title: l.title || '', upc, _issue: rs.issue });
  }
  cancelled = cset.size;
  const rows = [...merged.values()], demand = {};
  rows.forEach(r => { if (r.upc) demand[r.upc] = (demand[r.upc] || 0) + r.qty; });
  rows.forEach(r => {
    const p = pmap[r.upc], flags = []; r.location = p && p.location ? p.location : NO_LOC; r.location2 = p ? p.location2 : '';
    if (!p || !p.location) flags.push('الصنف مالوش مكان');
    if (!r.upc) flags.push('الصنف في Shopify من غير باركود'); else if (r._issue) flags.push(r._issue);
    if (stockOn && r.upc && (avail[r.upc] || 0) < demand[r.upc]) flags.push('ناقص: On Hand ' + (avail[r.upc] || 0) + ' والمطلوب ' + demand[r.upc]);
    r.flags = flags.join(' | ');
  });
  const alloc = stockOn ? allocate(rows, created, avail) : (rows.forEach(r => { r.short = 0; r.ready = 1; }), { shortOrders: 0 });
  rows.forEach(r => { if (r.short > 0) r.flags = (r.flags ? r.flags + ' | ' : '') + 'ناقص ' + r.short + ' من ' + r.qty; });
  // كتابة الفروق بس (علشان حد الكتابة اليومي)
  const old = new Map((await all(env, 'SELECT * FROM picking')).map(r => [r.k, r]));
  const sig = r => [r.num, r.cdate, r.category, r.location, r.location2, r.qty, r.sku, r.cs, r.title, r.upc, r.flags, r.short, r.ready, r.oid].join('\u0001');
  const st = []; let changed = 0;
  for (const r of rows) {
    const o = old.get(r.k);
    if (!o) { st.push(prep(env, 'INSERT INTO picking(k,num,cdate,category,location,location2,qty,sku,cs,title,upc,flags,short,ready,oid) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', r.k, r.num, r.cdate, r.category, r.location, r.location2, r.qty, r.sku, r.cs, r.title, r.upc, r.flags, r.short, r.ready, r.oid)); changed++; }
    else if (sig(o) !== sig(r)) { st.push(prep(env, 'UPDATE picking SET cdate=?,category=?,location=?,location2=?,qty=?,sku=?,cs=?,title=?,upc=?,flags=?,short=?,ready=?,oid=? WHERE k=?', r.cdate, r.category, r.location, r.location2, r.qty, r.sku, r.cs, r.title, r.upc, r.flags, r.short, r.ready, r.oid, r.k)); changed++; }
    old.delete(r.k);
  }
  for (const k of old.keys()) { st.push(prep(env, 'DELETE FROM picking WHERE k=?', k)); changed++; }
  await batch(env, st);
  const gsig = a => a.map(x => x.join('\u0001')).sort().join('\u0002'), oldG = (await all(env, 'SELECT num,sku,variant,bc,su,issue,used FROM barcode_gaps')).map(r => [r.num, r.sku, r.variant, r.bc, r.su, r.issue, r.used]);
  if (gsig(oldG) !== gsig(gaps.map(g => g.map(x => x === null || x === undefined ? '' : x)))) { // بس لو الفجوات اتغيرت
    await run(env, 'DELETE FROM barcode_gaps');
    await batch(env, gaps.map(g => prep(env, 'INSERT INTO barcode_gaps(num,sku,variant,bc,su,issue,used) VALUES(?,?,?,?,?,?,?)', ...g)));
  }
  const ords = new Set(rows.map(r => r.num)), pieces = rows.reduce((s, r) => s + r.qty, 0);
  await kvSet(env, 'last_picking', String(Date.now()));
  const msg = `التحضير: ${ords.size} أوردر | ${pieces} قطعة` + (alloc.shortOrders ? ` | أوردرات فيها نقص: ${alloc.shortOrders}` : '') + (cancelled ? ` | اتستبعد كانسل: ${cancelled}` : '') + (gaps.length ? ` | مشاكل باركود: ${gaps.length}` : '');
  if (changed > 0 || a_force) await audit(env, '', 'rebuildPicking', msg);
  return { orders: ords.size, lines: rows.length, pieces, shortOrders: alloc.shortOrders, cancelled, gaps: gaps.length, changed, message: msg };
}

export async function pickingList(env, a) {
  const rows = await all(env, 'SELECT * FROM picking'), handle = String(env.SHOPIFY_DOMAIN || '').replace(/\.myshopify\.com$/, '');
  const q = trim(a.q).toLowerCase(), from = trim(a.from), to = trim(a.to), cat = trim(a.category), loc = trim(a.location).toLowerCase(), st = a.status || 'open', rdy = a.ready || '';
  const days = {}, cats = {};
  rows.forEach(r => { const d = days[r.cdate] || (days[r.cdate] = { date: r.cdate, orders: new Set(), pieces: 0, open: 0 }); d.orders.add(r.num); d.pieces += r.qty; if (!r.done) d.open += r.qty; cats[r.category] = (cats[r.category] || 0) + 1; });
  const f = rows.filter(r => {
    if (from && r.cdate < from) return false; if (to && r.cdate > to) return false; if (cat && r.category !== cat) return false;
    if (loc && String(r.location).toLowerCase().indexOf(loc) !== 0) return false;
    if (st === 'open' && r.done) return false; if (st === 'done' && !r.done) return false;
    if (rdy === 'ready' && !r.ready) return false; if (rdy === 'short' && r.ready) return false;
    if (q && `${r.num} ${r.sku} ${r.title} ${r.upc} ${r.cs}`.toLowerCase().indexOf(q) < 0) return false;
    return true;
  });
  f.sort((x, y) => ((x.prio || 9e9) - (y.prio || 9e9)) || natCmp(x.cdate, y.cdate) || natCmp(x.category, y.category) || natCmp(x.location, y.location) || natCmp(x.num, y.num));
  const off = Number(a.offset) || 0, lim = Math.min(Number(a.limit) || 300, 600), page = f.slice(off, off + lim);
  const ord = new Set(), shortSet = new Set(); let pieces = 0, openPieces = 0;
  f.forEach(r => { ord.add(r.num); if (!r.ready) shortSet.add(r.num); pieces += r.qty; if (!r.done) openPieces += r.qty; });
  return { total: f.length, offset: off, orders: ord.size, shortOrders: shortSet.size, pieces, openPieces,
    days: Object.keys(days).sort().map(k => ({ date: days[k].date, orders: days[k].orders.size, pieces: days[k].pieces, open: days[k].open })), categories: Object.keys(cats).sort(), handle,
    rows: page.map(r => ({ k: r.k, done: !!r.done, date: r.cdate, cat: r.category, loc: r.location, loc2: r.location2, qty: r.qty, sku: r.sku, cs: r.cs, title: r.title, order: r.num, upc: r.upc, flags: r.flags, short: r.short, ready: !!r.ready, cust: '', oid: r.oid || '' })) };
}
export async function pickingDone(env, keys, done, user) {
  keys = keys.slice(0, 500); let n = 0; const rows = [];
  for (const c of chunk(keys, 90)) rows.push(...await all(env, `SELECT k,num,upc,qty,done FROM picking WHERE k IN (${c.map(() => '?').join(',')})`, ...c));
  const target = done ? 1 : 0, ch = rows.filter(r => (r.done ? 1 : 0) !== target), now = Date.now(), ds = dstr(now), st = [];
  for (const r of ch) {
    st.push(prep(env, 'UPDATE picking SET done=?, done_by=?, done_at=? WHERE k=?', target, user, now, r.k));
    st.push(prep(env, 'INSERT INTO pick_log(t,date,user,num,upc,action,qty) VALUES(?,?,?,?,?,?,?)', now, ds, user, r.num, r.upc || '', done ? 'done' : 'undone', r.qty || 0));
  }
  for (const c of chunk(st, 90)) await env.DB.batch(c);
  n = ch.length;
  const nums = [...new Set(ch.map(r => r.num))], ev = [];
  for (const num of nums) {
    const left = await one(env, 'SELECT COUNT(*) n FROM picking WHERE num=? AND done=0', num);
    if (done && left.n === 0) ev.push(prep(env, 'INSERT INTO pick_log(t,date,user,num,upc,action,qty) VALUES(?,?,?,?,?,?,?)', now, ds, user, num, '', 'order_done', 0));
    if (!done && left.n > 0) ev.push(prep(env, 'INSERT INTO pick_log(t,date,user,num,upc,action,qty) VALUES(?,?,?,?,?,?,?)', now, ds, user, num, '', 'order_open', 0));
  }
  await batch(env, ev);
  return { changed: n };
}
export async function holdOrders(env, nums, reasons, by) {
  const st = []; for (const n of nums) { st.push(prep(env, 'INSERT INTO holds(num,reason,status,by,at) VALUES(?,?,?,?,?) ON CONFLICT(num) DO UPDATE SET reason=excluded.reason,status=excluded.status,at=excluded.at', n, (reasons && reasons[n]) || 'بدون سبب', HOLD_ACTIVE, by, Date.now())); st.push(prep(env, 'DELETE FROM picking WHERE num=?', n)); }
  await batch(env, st); await audit(env, by, 'hold orders', nums.join(',')); return nums.length;
}
export async function holdList(env) {
  const rows = await all(env, 'SELECT h.*, (SELECT cancelled FROM orders o WHERE o.num=h.num) AS canc, (SELECT SUM(unful) FROM order_lines l WHERE l.num=h.num) AS unful FROM holds h ORDER BY at DESC');
  return { rows: rows.map(r => ({ order: r.num, reason: r.reason, heldAt: new Date(r.at).toISOString().slice(0, 16).replace('T', ' '), status: r.status === HOLD_ACTIVE && r.canc ? HOLD_CANCELLED : (r.status === HOLD_ACTIVE && r.unful === 0 ? HOLD_FULFILLED : r.status), age: Math.floor((Date.now() - r.at) / 86400000), note: '' })) };
}
export async function releaseOrders(env, nums, by) {
  for (const n of nums) await run(env, 'DELETE FROM holds WHERE num=?', n);
  await audit(env, by, 'release orders', nums.join(',')); const r = await rebuildPicking(env); return { released: nums.length, message: r.message };
}
