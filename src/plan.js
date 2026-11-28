// محرك القرار: حسابات حقيقية على بيانات المتجر (الذكاء الاصطناعي بيستدعيها كأدوات ويشرح النتيجة)
import { trim, num, natCmp, all, one, run, cfg, prep, batch, audit } from './util.js';
import { cancelTokens } from './picking.js';

/** الأوردرات المفتوحة للتحضير (من جدول picking) بقيمتها وعمرها وجاهزيتها */
export async function openOrders(env) {
  const rows = await all(env, 'SELECT num,cdate,qty,location,sku,short,ready,done FROM picking');
  const meta = new Map((await all(env, 'SELECT num,created,subtotal,shipping,cod,financial FROM orders WHERE num IN (SELECT DISTINCT num FROM picking)')).map(o => [o.num, o]));
  const lateDays = Number(await cfg(env, 'Late.Days', '3')) || 3, withShip = (await cfg(env, 'Value.IncludeShipping', 'No')).toLowerCase() === 'yes', countCod = (await cfg(env, 'Value.CountCOD', 'Yes')).toLowerCase() === 'yes';
  const by = new Map();
  for (const r of rows) {
    let o = by.get(r.num); if (!o) { const m = meta.get(r.num) || {}; o = { num: r.num, created: m.created || 0, ageDays: m.created ? Math.floor((Date.now() - m.created) / 86400000) : 0, value: (countCod || !m.cod ? num(m.subtotal) + (withShip ? num(m.shipping) : 0) : 0), cod: !!m.cod, pieces: 0, openPieces: 0, lines: 0, ready: true, short: [], locs: new Set() }; by.set(r.num, o); }
    o.pieces += r.qty; if (!r.done) o.openPieces += r.qty; o.lines++; if (!r.ready) o.ready = false; if (r.short > 0) o.short.push({ sku: r.sku, short: r.short }); o.locs.add(r.location);
  }
  const list = [...by.values()].map(o => ({ ...o, late: o.ageDays > lateDays, done: o.openPieces === 0 }));
  return { list, lateDays };
}
export async function estMinutes(env, orders) {
  const mpp = Number(await cfg(env, 'Plan.MinPerPiece', '0.5')) || 0.5, mpl = Number(await cfg(env, 'Plan.MinPerLocation', '0.7')) || 0.7, locs = new Set();
  let pieces = 0; orders.forEach(o => { pieces += o.openPieces; o.locs.forEach(l => locs.add(l)); });
  return { pieces, locations: locs.size, minutes: Math.round(pieces * mpp + locs.size * mpl) };
}
const brief = o => ({ order: o.num, ageDays: o.ageDays, value: Math.round(o.value), pieces: o.openPieces, ready: o.ready, cod: o.cod });

export async function listOrders(env, a) {
  const { list } = await openOrders(env), st = a.status || 'all', lim = Math.min(Number(a.limit) || 15, 40);
  let f = list.filter(o => !o.done);
  if (st === 'ready') f = f.filter(o => o.ready); if (st === 'short') f = f.filter(o => !o.ready); if (st === 'late') f = f.filter(o => o.late);
  f.sort((x, y) => y.ageDays - x.ageDays || natCmp(x.num, y.num));
  return { total: f.length, totalValue: Math.round(f.reduce((s, o) => s + o.value, 0)), orders: f.slice(0, lim).map(o => ({ ...brief(o), missing: o.short.slice(0, 3) })) };
}
/** ترتيب التحضير: المتأخر الجاهز الأول (الأقدم الأول)، وبعدها باقي الجاهز. الترتيب جوه الأوردر بالمكان */
export async function latePlan(env) {
  const { list, lateDays } = await openOrders(env), ready = list.filter(o => o.ready && !o.done);
  const late = ready.filter(o => o.late).sort((x, y) => y.ageDays - x.ageDays || natCmp(x.num, y.num)), rest = ready.filter(o => !o.late).sort((x, y) => y.ageDays - x.ageDays || natCmp(x.num, y.num));
  const ordered = late.concat(rest), est = await estMinutes(env, late);
  const stuckLate = list.filter(o => !o.ready && o.late).length;
  return { lateDays, lateReady: late.length, otherReady: rest.length, stuckLateByShortage: stuckLate, estLate: est, orders: ordered.map(o => o.num), preview: late.slice(0, 12).map(brief) };
}
/** هدف مبيعات: أقل مجموعة أوردرات جاهزة توصل للقيمة بأقل وقت تحضير */
export async function revenuePlan(env, a) {
  const target = num(a.target_value || a.target), { list } = await openOrders(env), ready = list.filter(o => o.ready && !o.done && o.value > 0);
  if (!(target > 0)) return { error: 'حدد قيمة الهدف' };
  const total = ready.reduce((s, o) => s + o.value, 0);
  const score = o => o.value / Math.max(o.openPieces, 1) + o.ageDays * 0.5;   // قيمة القطعة + أفضلية بسيطة للأقدم
  const sorted = ready.slice().sort((x, y) => score(y) - score(x)), pick = []; let sum = 0;
  for (const o of sorted) { if (sum >= target) break; pick.push(o); sum += o.value; }
  // تقليل: شيل أقل أوردر كثافة لو الهدف لسه متحقق من غيره
  pick.sort((x, y) => score(x) - score(y));
  for (let i = 0; i < pick.length;) { if (sum - pick[i].value >= target) { sum -= pick[i].value; pick.splice(i, 1); } else i++; }
  pick.sort((x, y) => y.ageDays - x.ageDays || natCmp(x.num, y.num));
  const est = await estMinutes(env, pick);
  return { target, reachable: sum >= target, achieved: Math.round(sum), readyValueAvailable: Math.round(total), orders: pick.map(o => o.num), count: pick.length, est, preview: pick.slice(0, 15).map(brief), note: sum >= target ? '' : 'الأوردرات الجاهزة الحالية مش كفاية للهدف' };
}
/** الأوردرات الواقفة بسبب النقص + الصنف اللي لو وصل يفك أكبر قيمة */
export async function shortageReport(env) {
  const { list } = await openOrders(env), stuck = list.filter(o => !o.ready && !o.done), by = new Map();
  stuck.forEach(o => { const single = o.short.length === 1; o.short.forEach(s => { const x = by.get(s.sku) || { sku: s.sku, orders: 0, short: 0, freesOrders: 0, freesValue: 0 }; x.orders++; x.short += s.short; if (single) { x.freesOrders++; x.freesValue += o.value; } by.set(s.sku, x); }); });
  const items = [...by.values()].sort((x, y) => y.freesValue - x.freesValue || y.orders - x.orders).slice(0, 12).map(x => ({ ...x, freesValue: Math.round(x.freesValue) }));
  return { stuckOrders: stuck.length, stuckValue: Math.round(stuck.reduce((s, o) => s + o.value, 0)), lateStuck: stuck.filter(o => o.late).length, topItems: items };
}
export async function salesSummary(env, a) {
  const days = Math.min(Number(a.days) || 7, 60), since = Date.now() - days * 86400000, toks = (await cancelTokens(env)).filter(t => /^[^%_'"\\]+$/.test(t)), nl = toks.map(() => 'AND LOWER(tags) NOT LIKE ?').join(' ');
  const rows = await all(env, `SELECT cdate d, COUNT(*) n, SUM(subtotal) v FROM orders WHERE created>=? AND cancelled=0 ${nl} GROUP BY cdate ORDER BY cdate DESC`, since, ...toks.map(t => '%' + t + '%'));
  const top = await all(env, `SELECT l.sku, SUM(l.qty) q FROM order_lines l JOIN orders o ON o.num=l.num WHERE o.created>=? AND o.cancelled=0 GROUP BY l.sku ORDER BY q DESC LIMIT 8`, since);
  return { days, perDay: rows.map(r => ({ day: r.d, orders: r.n, value: Math.round(r.v || 0) })), totalOrders: rows.reduce((s, r) => s + r.n, 0), totalValue: Math.round(rows.reduce((s, r) => s + (r.v || 0), 0)), topSkus: top };
}
export async function courierSummary(env) {
  const st = await all(env, 'SELECT status s, COUNT(*) n FROM courier GROUP BY status ORDER BY n DESC'), rs = await all(env, `SELECT reason r, COUNT(*) n FROM courier WHERE status LIKE '%eturn%' AND reason<>'' GROUP BY reason ORDER BY n DESC LIMIT 5`);
  const tot = st.reduce((s, r) => s + r.n, 0), ret = st.filter(r => /return/i.test(r.s)).reduce((s, r) => s + r.n, 0);
  return { total: tot, status: st, returnRate: tot ? Math.round(ret / tot * 1000) / 10 : 0, topReturnReasons: rs };
}
/** حفظ اقتراح ترتيب (بيتطبق بعد تأكيد المدير) */
export async function saveProposal(env, kind, summary, orders, by) {
  const id = 'P' + Date.now().toString(36); await run(env, 'INSERT INTO proposals(id,kind,summary,payload,by,at) VALUES(?,?,?,?,?,?)', id, kind, summary, JSON.stringify(orders), by, Date.now()); return id;
}
export async function applyProposal(env, id, by) {
  const p = await one(env, 'SELECT * FROM proposals WHERE id=?', id); if (!p) throw Object.assign(new Error('الاقتراح مش موجود'), { apiCode: 'BAD_INPUT' });
  if (p.status !== 'open') throw Object.assign(new Error('الاقتراح ده اتطبق قبل كده'), { apiCode: 'BAD_INPUT' });
  const nums = JSON.parse(p.payload), st = [prep(env, 'UPDATE picking SET prio=0 WHERE prio<>0')];
  nums.forEach((n, i) => st.push(prep(env, 'UPDATE picking SET prio=? WHERE num=?', i + 1, n)));
  st.push(prep(env, 'UPDATE proposals SET status=? WHERE id=?', 'applied', id)); await batch(env, st);
  await audit(env, by, 'ai apply', id + ' ' + nums.length + ' orders'); return { applied: nums.length, message: 'اتطبق ترتيب ' + nums.length + ' أوردر في قايمة التحضير.' };
}
export async function clearPriority(env, by) { await run(env, 'UPDATE picking SET prio=0'); await audit(env, by, 'ai clear', ''); return {}; }
