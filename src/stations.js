import { upcCandidates, trim, num, normBarcode, natCmp, err, all, one, run, batch, prep, cfg, audit, dstr, chunk, kvSet } from './util.js';
import { loadPlaces } from './places.js';
import { matchReturns } from './courier.js';

export const LOC_NONE = '⚠ بدون مكان', LOC_UNKNOWN = '⚠ باركود غير معروف';
const okBarcode = b => /^\d{6,14}$/.test(b);
const bust = env => kvSet(env, 'home_cache', '');

async function prodMap(env, upcs) {
  const m = {}, list = [...new Set(upcs.filter(Boolean))], pl = await loadPlaces(env);
  for (const c of chunk(list, 90)) (await all(env, `SELECT upc, sku, title, location, location2 FROM products WHERE upc IN (${c.map(() => '?').join(',')})`, ...c)).forEach(p => { if (!p.location) p.location = pl.resolve(p.sku); m[p.upc] = p; });
  return m;
}
const locOf = p => (p ? (trim(p.location) || LOC_NONE) : LOC_UNKNOWN);

/** يمنع تكرار نفس السكان لو الموبايل بعته مرتين */
async function unseen(env, scans) {
  const ids = scans.map(s => trim(s.id)).filter(Boolean), seen = new Set();
  for (const c of chunk(ids, 90)) (await all(env, `SELECT id FROM scan_seen WHERE id IN (${c.map(() => '?').join(',')})`, ...c)).forEach(r => seen.add(r.id));
  const now = Date.now(); await batch(env, ids.filter(i => !seen.has(i)).map(i => prep(env, 'INSERT OR IGNORE INTO scan_seen(id,t) VALUES(?,?)', i, now)));
  if (Math.random() < 0.05) await run(env, 'DELETE FROM scan_seen WHERE t<?', now - 3 * 86400000);
  return id => { id = trim(id); if (!id) return false; if (seen.has(id)) return true; seen.add(id); return false; };
}

/* ======================= الاستلام ======================= */
const sums = (exp, counts) => {
  let tE = 0, tS = 0, short = 0, over = 0, extra = 0; const keys = new Set([...Object.keys(exp), ...Object.keys(counts)]);
  keys.forEach(b => { const e = exp[b] || 0, c = counts[b] || 0; tE += e; tS += c; if (!e) extra += c; else if (c < e) short += e - c; else over += c - e; });
  return { expected: tE, scanned: tS, short, over, extra };
};
async function recvState(env, code) {
  const exp = {}, desc = {};
  (await all(env, 'SELECT upc, qty, descr FROM receiving_data WHERE code=?', code)).forEach(r => { exp[r.upc] = (exp[r.upc] || 0) + r.qty; if (r.descr) desc[r.upc] = r.descr; });
  const counts = {}; (await all(env, 'SELECT upc, COUNT(*) n FROM receiving_scan WHERE code=? GROUP BY upc', code)).forEach(r => { counts[r.upc] = r.n; });
  return { exp, desc, counts };
}
const approved = async (env, code) => !!(await one(env, 'SELECT code FROM receiving_sessions WHERE code=?', code));

/** استيراد إذن الاستلام: أعمدة كود الإذن / Local UPC / Orig Qty / Desc1 / Desc2 / Size — الأكواد الموجودة بتتبدّل */
/** بيحوّل باركود الكاميرا للباركود المخزّن فعلًا في المنتجات (يعالج صفر زيادة ورقم التحقق) */
export async function resolveUpcs(env, raws) {
  const all_ = new Map(), set = new Set();
  raws.forEach(r => all_.set(String(r), upcCandidates(r)));
  const flat = [...new Set([...all_.values()].flat())];
  for (const c of chunk(flat, 90)) (await all(env, `SELECT upc FROM products WHERE upc IN (${c.map(() => '?').join(',')})`, ...c)).forEach(p => set.add(p.upc));
  const out = new Map(); all_.forEach((cands, raw) => out.set(raw, cands.find(x => set.has(x)) || normBarcode(raw)));
  return out;
}
export async function importReceiving(env, vals) {
  let hr = -1; for (let i = 0; i < Math.min(20, vals.length) && hr < 0; i++) if ((vals[i] || []).some(c => /كود\s*الإذن|كود\s*الاذن/.test(trim(c)))) hr = i;
  if (hr < 0) throw err('BAD_INPUT', 'مش لاقي عمود "كود الإذن" في الملف.');
  const h = vals[hr].map(x => trim(x).toLowerCase()), fi = (...rx) => { for (const r of rx) { const i = h.findIndex(x => r.test(x)); if (i >= 0) return i; } return -1; };
  const cCode = fi(/كود\s*ال[إا]ذن/), cUpc = fi(/local\s*upc/, /upc/, /باركود/), cQty = fi(/orig\s*qty/, /qty/, /كمية/), d1 = fi(/^desc1$/), d2 = fi(/^desc2$/), sz = fi(/^size$/);
  if (cUpc < 0 || cQty < 0) throw err('BAD_INPUT', 'مش لاقي عمود Local UPC أو Orig Qty.');
  const by = new Map(); let bad = 0;
  for (let i = hr + 1; i < vals.length; i++) {
    const r = vals[i] || [], code = trim(r[cCode]), upc = normBarcode(r[cUpc]); if (!code) continue; if (!upc) { bad++; continue; }
    const d = [d1, d2, sz].map(k => k >= 0 ? trim(r[k]) : '').filter(Boolean).join(' ');
    if (!by.has(code)) by.set(code, new Map()); const m = by.get(code), o = m.get(upc) || { qty: 0, d: '' }; o.qty += num(r[cQty]); o.d = d || o.d; m.set(upc, o);
  }
  if (!by.size) throw err('BAD_INPUT', 'مفيش أكواد إذن في الملف.');
  const stm = []; let lines = 0, skipped = 0;
  for (const [code, m] of by) {
    if (await approved(env, code)) { skipped++; continue; }
    stm.push(prep(env, 'DELETE FROM receiving_data WHERE code=?', code));
    for (const [upc, o] of m) { stm.push(prep(env, 'INSERT INTO receiving_data(code,upc,qty,descr) VALUES(?,?,?,?)', code, upc, o.qty, o.d)); lines++; }
  }
  await batch(env, stm);
  return { total: lines, message: `الاستلام: ${by.size - skipped} إذن | ${lines} سطر` + (skipped ? ` | تخطيت ${skipped} إذن معتمد قبل كده` : '') + (bad ? ` | ${bad} صف من غير باركود` : '') };
}

export async function receivingCodes(env) {
  const rows = await all(env, `SELECT d.code, COUNT(*) lines, SUM(d.qty) expected, MIN(d.rowid) r0,
    (SELECT COUNT(*) FROM receiving_scan s WHERE s.code=d.code) scanned, (SELECT 1 FROM receiving_sessions x WHERE x.code=d.code) done FROM receiving_data d GROUP BY d.code ORDER BY r0 DESC`);
  return { codes: rows.map(r => ({ code: r.code, lines: r.lines, expected: r.expected, scanned: r.scanned, approved: !!r.done })) };
}
export async function receivingOpen(env, a) {
  const code = trim(a.code); if (!code) throw err('BAD_INPUT', 'اختار كود الإذن');
  const m = await recvState(env, code), pm = await prodMap(env, [...Object.keys(m.exp), ...Object.keys(m.counts)]), exp = {}, loc = {};
  Object.keys(m.exp).forEach(b => { exp[b] = [m.exp[b], m.desc[b] || '']; });
  new Set([...Object.keys(m.exp), ...Object.keys(m.counts)]).forEach(b => { loc[b] = locOf(pm[b]); });
  return { code, approved: await approved(env, code), exp, counts: m.counts, loc, totals: sums(m.exp, m.counts) };
}
export async function receivingScan(env, a, c) {
  const code = trim(a.code); if (!code) throw err('BAD_INPUT', 'اختار كود الإذن الأول');
  if (await approved(env, code)) throw err('APPROVED', 'الإذن ' + code + ' اتعتمد خلاص، مينفعش سكان عليه.');
  const m = await recvState(env, code); if (!Object.keys(m.exp).length) throw err('NO_CODE', 'الكود ' + code + ' مش موجود في بيانات الاستلام (ارفع ملف الاستلام الأول)');
  const scans = (a.scans || []).slice(0, 200), rm = await resolveUpcs(env, scans.map(s => s.upc)); scans.forEach(s => { s.upc = rm.get(String(s.upc)) || s.upc; }); const seen = await unseen(env, scans), pm = await prodMap(env, scans.map(s => normBarcode(s.upc))), stm = [], results = [], t = Date.now();
  for (const s of scans) {
    const b = normBarcode(s.upc);
    if (!okBarcode(b)) { results.push({ id: s.id, upc: s.upc, status: 'INVALID' }); continue; }
    if (seen(s.id)) { results.push({ id: s.id, upc: b, status: 'DUP' }); continue; }
    const e = m.exp[b] || 0, cn = m.counts[b] || 0, st = e === 0 ? 'NOT_IN_LIST' : (cn + 1 > e ? 'OVER' : 'OK'); m.counts[b] = cn + 1; const lab = locOf(pm[b]);
    stm.push(prep(env, 'INSERT INTO receiving_scan(upc,t,user,code,status,location) VALUES(?,?,?,?,?,?)', b, t, c.user.username, code, st, lab));
    results.push({ id: s.id, upc: b, status: st, count: cn + 1, expected: e, location: lab, desc: m.desc[b] || '' });
  }
  await batch(env, stm);
  return { results, totals: sums(m.exp, m.counts) };
}
export async function receivingUndo(env, a, c) {
  const code = trim(a.code), upc = normBarcode(a.upc); if (await approved(env, code)) throw err('APPROVED', 'الإذن اتعتمد.');
  const canAny = (c.perms || []).includes('receiving_approve') || (c.perms || []).includes('*');
  const hit = await one(env, `SELECT id FROM receiving_scan WHERE code=? AND upc=? ${canAny ? '' : 'AND lower(user)=lower(?)'} ORDER BY id DESC LIMIT 1`, ...[code, upc].concat(canAny ? [] : [c.user.username]));
  if (!hit) throw err('NOT_FOUND', 'مفيش سكان للصنف ده تقدر تتراجع عنه');
  await run(env, 'DELETE FROM receiving_scan WHERE id=?', hit.id); await audit(env, c.user.username, 'receiving undo', code + ' ' + upc);
  const m = await recvState(env, code); return { count: m.counts[upc] || 0, totals: sums(m.exp, m.counts) };
}
async function addExceptions(env, rows) {
  await batch(env, rows.map(x => prep(env, 'INSERT OR IGNORE INTO exceptions(date,type,ref,upc,expected,actual,diff,status,note) VALUES(?,?,?,?,?,?,?,?,?)', x.date, x.type, x.ref, x.upc, x.expected, x.actual, x.diff, 'Open', x.note || '')));
}
export async function receivingApprove(env, a, c) {
  const code = trim(a.code); if (!code) throw err('BAD_INPUT', 'اختار كود الإذن');
  if (await approved(env, code)) throw err('APPROVED', 'كود الإذن ' + code + ' اتعتمد قبل كده.');
  const m = await recvState(env, code); if (!Object.keys(m.exp).length) throw err('NO_CODE', 'الكود ' + code + ' مش موجود في بيانات الاستلام.');
  const keys = [...new Set([...Object.keys(m.exp), ...Object.keys(m.counts)])], pm = await prodMap(env, keys), ds = dstr(Date.now()), exc = []; let moved = 0, shortQ = 0, overQ = 0, extraQ = 0;
  keys.forEach(b => {
    const e = m.exp[b] || 0, cn = m.counts[b] || 0, d = cn - e;
    if (!pm[b] && cn > 0) exc.push({ date: ds, type: 'باركود غير معروف', ref: code, upc: b, expected: e, actual: cn, diff: d, note: 'استلام' });
    if (e === 0 && cn > 0) { extraQ += cn; exc.push({ date: ds, type: 'خارج إذن الاستلام', ref: code, upc: b, expected: 0, actual: cn, diff: d }); }
    else if (d < 0) { shortQ += -d; exc.push({ date: ds, type: 'نقص استلام', ref: code, upc: b, expected: e, actual: cn, diff: d }); }
    else if (d > 0) { overQ += d; exc.push({ date: ds, type: 'زيادة استلام', ref: code, upc: b, expected: e, actual: cn, diff: d }); }
    moved += cn;
  });
  const note = `قطع ${moved} | نقص ${shortQ} | زيادة ${overQ} | خارج الإذن ${extraQ}`;
  await addExceptions(env, exc);
  await run(env, 'INSERT INTO receiving_sessions(code,user,closed_at,note) VALUES(?,?,?,?)', code, c.user.username, Date.now(), note);
  await audit(env, c.user.username, 'approveReceiving', code + ' ' + note); await bust(env);
  return { moved, shortQty: shortQ, overQty: overQ, extraQty: extraQ, note, message: 'اتعتمد الإذن ' + code + '\n' + note };
}

/* ======================= المرتجعات والتوزيع ======================= */
export async function returnsScan(env, a, c) {
  const scans = (a.scans || []).slice(0, 200), rm = await resolveUpcs(env, scans.map(s => s.upc)); scans.forEach(s => { s.upc = rm.get(String(s.upc)) || s.upc; }); const seen = await unseen(env, scans), pm = await prodMap(env, scans.map(s => normBarcode(s.upc))), stm = [], res = [], t = Date.now();
  for (const s of scans) {
    const b = normBarcode(s.upc);
    if (!okBarcode(b)) { res.push({ id: s.id, upc: s.upc, status: 'INVALID' }); continue; }
    if (seen(s.id)) { res.push({ id: s.id, upc: b, status: 'DUP' }); continue; }
    const p = pm[b], lab = locOf(p), cond = ['تالف', 'حجر'].includes(trim(s.cond)) ? trim(s.cond) : 'سليم';
    stm.push(prep(env, "INSERT INTO returns_scan(sid,upc,t,user,num,match,awb,putaway,location,cond) VALUES(?,?,?,?,'','','',0,?,?)", trim(s.id), b, t, c.user.username, lab, cond));
    res.push({ id: s.id, upc: b, status: p ? 'OK' : 'UNKNOWN', location: lab, title: trim(p && p.title), sku: trim(p && p.sku) });
  }
  await batch(env, stm); await matchReturns(env);
  const ids = res.filter(r => r.status === 'OK' || r.status === 'UNKNOWN').map(r => trim(r.id)), got = {};
  for (const ch of chunk(ids, 90)) (await all(env, `SELECT sid, num, match FROM returns_scan WHERE sid IN (${ch.map(() => '?').join(',')})`, ...ch)).forEach(r => { got[r.sid] = r; });
  res.forEach(r => { const x = got[trim(r.id)]; if (x) { r.order = trim(x.num); r.match = trim(x.match); } });
  await bust(env); return { results: res };
}
export async function returnsUndo(env, a, c) {
  const upc = normBarcode(a.upc), canAny = (c.perms || []).includes('putaway') || (c.perms || []).includes('*');
  const hit = await one(env, `SELECT id FROM returns_scan WHERE upc=? AND putaway=0 ${canAny ? '' : 'AND lower(user)=lower(?)'} ORDER BY id DESC LIMIT 1`, ...[upc].concat(canAny ? [] : [c.user.username]));
  if (!hit) throw err('NOT_FOUND', 'مفيش سكان تقدر تتراجع عنه');
  await run(env, 'DELETE FROM returns_scan WHERE id=?', hit.id); await matchReturns(env); await audit(env, c.user.username, 'returns undo', upc); return { ok: true };
}
export async function putawayList(env) {
  const rows = await all(env, `SELECT r.upc, COUNT(*) qty, p.sku, p.title, p.location, p.location2, (p.upc IS NOT NULL) known FROM returns_scan r LEFT JOIN products p ON p.upc=r.upc WHERE r.putaway=0 GROUP BY r.upc`);
  const pl = await loadPlaces(env);
  return { rows: rows.map(r => ({ upc: r.upc, sku: trim(r.sku), title: trim(r.title), qty: r.qty, loc: trim(r.location) || pl.resolve(r.sku) || (r.known ? LOC_NONE : LOC_UNKNOWN), loc2: trim(r.location2) })).sort((a, b) => natCmp(a.loc, b.loc) || natCmp(a.upc, b.upc)) };
}
export async function putawayDone(env, a, c) {
  const upc = normBarcode(a.upc), done = a.done !== false, qty = Math.max(1, Number(a.qty) || 1); let n;
  if (done) n = ((await run(env, 'UPDATE returns_scan SET putaway=? WHERE upc=? AND putaway=0', Date.now(), upc)).meta || {}).changes || 0;
  else n = ((await run(env, 'UPDATE returns_scan SET putaway=0 WHERE id IN (SELECT id FROM returns_scan WHERE upc=? AND putaway>0 ORDER BY id DESC LIMIT ?)', upc, qty)).meta || {}).changes || 0;
  await audit(env, c.user.username, done ? 'putaway' : 'putaway undo', upc + ' x' + n); await bust(env); return { changed: n };
}

/* ======================= الاستثناءات ======================= */
const exStatuses = async env => (await cfg(env, 'Exceptions.Statuses', 'Open,تحت التحقيق,اتعمل تسوية,عجز كوريير,تالف,Closed')).split(',').map(trim).filter(Boolean);
export async function exceptionsList(env, a) {
  const st = trim(a.status || 'active'), ty = trim(a.type), rows = (await all(env, 'SELECT e.*, p.title, p.sku FROM exceptions e LEFT JOIN products p ON p.upc=e.upc ORDER BY e.date DESC, e.id DESC'))
    .map(r => ({ id: r.id, date: r.date, type: trim(r.type), ref: trim(r.ref), upc: r.upc, title: trim(r.title), sku: trim(r.sku), expected: r.expected, actual: r.actual, diff: r.diff, status: trim(r.status) || 'Open', by: trim(r.resolved_by), note: trim(r.note), assigned: trim(r.assigned), closedAt: r.closed_at ? dstr(r.closed_at) : '' }))
    .filter(x => !(ty && x.type !== ty) && (st === 'active' ? x.status !== 'Closed' : st === 'all' ? true : x.status === st));
  const types = {}; rows.forEach(x => { types[x.type] = 1; });
  return { total: rows.length, statuses: await exStatuses(env), types: Object.keys(types).sort(), rows: rows.slice(0, 500) };
}
export async function exceptionUpdate(env, a, c) {
  const id = Number(a.id), sts = await exStatuses(env); if (a.status && !sts.includes(a.status)) throw err('BAD_INPUT', 'حالة غير معروفة');
  const r = await one(env, 'SELECT * FROM exceptions WHERE id=?', id); if (!r) throw err('NOT_FOUND', 'الاستثناء مش موجود');
  if (a.ref !== undefined && (trim(r.ref) !== trim(a.ref) || normBarcode(r.upc) !== normBarcode(a.upc))) throw err('STALE', 'الجدول اتغيّر، حدّث الصفحة');
  const sets = [], vals = [];
  if (a.status) { sets.push('status=?'); vals.push(a.status); if (a.status === 'Closed') { sets.push('closed_at=?', 'resolved_by=?'); vals.push(Date.now(), c.user.username); } else sets.push('closed_at=0'); }
  if (a.note !== undefined) { sets.push('note=?'); vals.push(String(a.note).slice(0, 500)); }
  if (a.assigned !== undefined) { sets.push('assigned=?'); vals.push(trim(a.assigned).slice(0, 60)); }
  if (sets.length) await run(env, `UPDATE exceptions SET ${sets.join(',')} WHERE id=?`, ...vals, id);
  await audit(env, c.user.username, 'exception update', id + ' ' + (a.status || '')); await bust(env); return { id };
}

/* ======================= التسويات (On Hand هو المخزون الفعلي، فالتسوية للتسجيل والمراجعة) ======================= */
const PENDING = 'بانتظار الموافقة';
export async function adjustAdd(env, a, c) {
  const upc = normBarcode(a.upc), qty = num(a.qty), why = trim(a.reason); if (!upc || !qty || !why) throw err('BAD_INPUT', 'الباركود والكمية والسبب كلهم مطلوبين');
  const limit = Number(await cfg(env, 'Adjust.AutoLimit', '2')) || 0, boss = (c.perms || []).includes('adjust_approve') || (c.perms || []).includes('*'), auto = boss || (limit > 0 && Math.abs(qty) <= limit);
  await run(env, 'INSERT INTO adjustments(id,date,upc,qty,reason,status,requested_by,decided_by) VALUES(?,?,?,?,?,?,?,?)', 'A' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), dstr(Date.now()), upc, qty, why + ' (' + c.user.username + ')', auto ? '' : PENDING, c.user.username, auto ? (boss ? c.user.username : 'تلقائي') : '');
  await audit(env, c.user.username, auto ? 'adjust add' : 'adjust request', upc + ' ' + qty);
  if (auto) return { message: 'اتسجّلت التسوية. (المخزون الفعلي بيتحدّث من ملف On Hand)' };
  return { pending: true, message: 'التسوية أكبر من الحد المسموح (' + limit + ' قطعة). اتبعتت للموافقة.' };
}
export async function adjustPending(env) {
  const rows = await all(env, 'SELECT a.*, p.title FROM adjustments a LEFT JOIN products p ON p.upc=a.upc WHERE a.status=? ORDER BY a.rowid', PENDING);
  return { rows: rows.map(r => ({ id: r.id, date: r.date, upc: r.upc, title: trim(r.title), qty: r.qty, reason: r.reason, by: r.requested_by })) };
}
export async function adjustDecide(env, a, c) {
  const ids = (a.ids || []).map(trim).filter(Boolean), ok = a.approve !== false; let n = 0;
  for (const id of ids) n += ((await run(env, 'UPDATE adjustments SET status=?, decided_by=? WHERE id=? AND status=?', ok ? '' : 'مرفوض', c.user.username, id, PENDING)).meta || {}).changes || 0;
  if (n) await audit(env, c.user.username, ok ? 'adjust approve' : 'adjust reject', n + ' rows'); return { changed: n };
}

/* ======================= الأداء: سرعة التحضير لكل موظف ======================= */
export async function performance(env, a) {
  const days = Math.max(1, Math.min(Number(a.days) || 7, 90)), from = trim(a.from) || dstr(Date.now() - (days - 1) * 86400000), to = trim(a.to) || dstr(Date.now());
  const ev = await all(env, 'SELECT * FROM pick_log WHERE date>=? AND date<=? ORDER BY t, id', from, to);
  const net = {}, orderStart = {}, orderDone = {}, perUser = {}, perDay = {}, hourly = {};
  const U = n => perUser[n] || (perUser[n] = { user: n, lines: 0, pieces: 0, orders: 0, durs: [], times: [] });
  const hourOf = t => parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', hour12: false }).format(new Date(t)), 10) % 24;
  ev.forEach(r => {
    const k = r.num + '|' + r.upc;
    if (r.action === 'done') { net[k] = r; if (orderStart[r.num] === undefined) orderStart[r.num] = r.t; U(r.user).times.push(r.t); }
    else if (r.action === 'undone') delete net[k];
    else if (r.action === 'order_done') orderDone[r.num] = r; else if (r.action === 'order_open') delete orderDone[r.num];
  });
  Object.values(net).forEach(r => { const u = U(r.user), q = r.qty || 0; u.lines++; u.pieces += q; const d = perDay[r.date] || (perDay[r.date] = { date: r.date, orders: 0, pieces: 0 }); d.pieces += q; const h = hourOf(r.t); hourly[h] = (hourly[h] || 0) + q; });
  const allDur = [];
  Object.keys(orderDone).forEach(o => {
    const r = orderDone[o], u = U(r.user), st = orderStart[o], dur = st === undefined ? null : Math.round((r.t - st) / 1000); u.orders++;
    const d = perDay[r.date] || (perDay[r.date] = { date: r.date, orders: 0, pieces: 0 }); d.orders++;
    if (dur !== null && dur >= 0 && dur <= 4 * 3600) { u.durs.push(dur); allDur.push(dur); }
  });
  const avg = x => x.length ? Math.round(x.reduce((s, v) => s + v, 0) / x.length) : null;
  const med = x => { if (!x.length) return null; const y = x.slice().sort((p, q) => p - q), m = Math.floor(y.length / 2); return y.length % 2 ? y[m] : Math.round((y[m - 1] + y[m]) / 2); };
  const users = Object.values(perUser).map(u => {
    let act = 0; for (let i = 1; i < u.times.length; i++) { const g = u.times[i] - u.times[i - 1]; if (g <= 10 * 60000) act += g; }
    const mins = Math.round(act / 60000); return { user: u.user, lines: u.lines, pieces: u.pieces, orders: u.orders, avgOrderSec: avg(u.durs), activeMin: mins, piecesPerHour: mins > 0 ? Math.round(u.pieces / (mins / 60) * 10) / 10 : null };
  }).sort((x, y) => y.pieces - x.pieces);
  const hrs = []; for (let i = 0; i < 24; i++) hrs.push({ hour: i, pieces: hourly[i] || 0 });
  return { from, to, hasData: ev.length > 0, totals: { orders: Object.keys(orderDone).length, pieces: users.reduce((s, u) => s + u.pieces, 0), avgOrderSec: avg(allDur), medianOrderSec: med(allDur) },
    users, days: Object.keys(perDay).sort().map(k => perDay[k]), hours: hrs, speed: [] };
}
