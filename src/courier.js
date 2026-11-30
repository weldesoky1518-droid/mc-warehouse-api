import { trim, num, normBarcode, err, all, run, batch, prep, cfg, dstr } from './util.js';

/** أعمدة تقرير J&T → أعمدة جدول courier */
const HDR = {
  'waybill': 'waybill', 'waybill status': 'status', 'prodcut type': 'type', 'product type': 'type', 'client order no.': 'num', 'order account name': 'account', 'order source': 'source',
  'collection time': 'collected', 'sign time': 'signed', 'delivery time': 'last_scan', 'returning parcel sign-in time': 'returned_in', 'out for delivery times': 'attempts',
  'abnormal parcel description': 'reason', 'cod amount': 'cod', 'reference delivery fees': 'fee', 'pickup information': 'pickup'
};
const ctime = v => { const s = trim(v); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 19) : s; };
const cdate = s => trim(s).slice(0, 10);
const upcsOf = text => { const out = [], re = /-\s*(\d{6,14})(?!\d)/g; let m; const s = String(text || ''); while ((m = re.exec(s))) out.push(normBarcode(m[1])); return out; };
const list = async (env, k, d) => (await cfg(env, k, d)).split(',').map(trim).filter(Boolean);

export async function importCourier(env, vals) {
  let hr = -1; for (let i = 0; i < Math.min(15, vals.length) && hr < 0; i++) if ((vals[i] || []).some(c => /^waybill$/i.test(trim(c)))) hr = i;
  if (hr < 0) throw err('BAD_INPUT', 'مش لاقي عمود Waybill في الملف.');
  const col = {}; vals[hr].forEach((h, k) => { const key = HDR[trim(h).toLowerCase()]; if (key && col[key] === undefined) col[key] = k; });
  if (col.status === undefined) throw err('BAD_INPUT', 'مش لاقي عمود Waybill status.');
  const g = (r, k) => col[k] === undefined ? '' : r[col[k]], stm = []; let n = 0, bad = 0; const now = Date.now();
  for (let i = hr + 1; i < vals.length; i++) {
    const r = vals[i] || [], wb = trim(g(r, 'waybill')).replace(/\s/g, ''); if (!wb) { if (r.some(c => trim(c))) bad++; continue; }
    const up = upcsOf(g(r, 'pickup')), on = (String(g(r, 'num')).match(/\d{3,}/) || [''])[0], acct = trim(g(r, 'account')).replace(/[（(].*$/, '').trim(), vip = /^vip$/i.test(trim(g(r, 'source'))) ? 1 : 0;
    stm.push(prep(env, `INSERT INTO courier(waybill,status,type,num,account,collected,signed,reason,cod,pieces,updated,items,returned_in,last_scan,vip,attempts,fee,first_seen)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(waybill) DO UPDATE SET status=excluded.status,type=excluded.type,num=excluded.num,account=excluded.account,signed=excluded.signed,reason=excluded.reason,pieces=excluded.pieces,
      items=excluded.items,returned_in=excluded.returned_in,last_scan=excluded.last_scan,vip=excluded.vip,attempts=excluded.attempts,fee=excluded.fee,
      updated=CASE WHEN courier.status<>excluded.status OR courier.items<>excluded.items OR courier.returned_in<>excluded.returned_in OR courier.last_scan<>excluded.last_scan OR courier.reason<>excluded.reason THEN excluded.updated ELSE courier.updated END`,
      wb, trim(g(r, 'status')), trim(g(r, 'type')) || 'Standard', on, acct, ctime(g(r, 'collected')), ctime(g(r, 'signed')), trim(g(r, 'reason')), num(g(r, 'cod')), up.length, now,
      up.join(' '), ctime(g(r, 'returned_in')), ctime(g(r, 'last_scan')), vip, num(g(r, 'attempts')), num(g(r, 'fee')), now)); n++;
  }
  await batch(env, stm);
  let extra = ''; try { const m = await matchReturns(env); extra = `\nمطابقة المرتجعات: مطابق ${m.matched} | غير مطابق ${m.unmatched}`; } catch (e) { /* الجدول لسه مش موجود */ }
  return { total: n, skipped: bad, message: `شحن J&T: ${n} بوليصة اتسجّلت/اتحدّثت` + (bad ? ` | تخطيت ${bad} صف من غير Waybill` : '') + extra };
}

const groupOf = s => { const ty = trim(s.type); return ty === 'Ex' ? 'exchange' : (ty === 'Back' || ty === 'Delivered Return') ? 'exchange_return' : 'return'; };
async function arrivedFn(env) {
  const retSt = await list(env, 'Courier.ReturnStatuses', 'Returned,Returning'), exRetSt = await list(env, 'Courier.ExReturnStatuses', 'Signed,Returned,Returning');
  return { retSt, exRetSt, arrived: s => { const g = groupOf(s), st = trim(s.status); return g === 'exchange_return' ? exRetSt.includes(st) : retSt.includes(st); } };
}
async function loadShips(env) {
  const days = Number(await cfg(env, 'Courier.DaysBack', '120')) || 0, from = days ? dstr(Date.now() - days * 86400000) : '';
  return (await all(env, 'SELECT * FROM courier')).filter(s => { const d = cdate(s.collected) || cdate(s.returned_in); return !from || !d || d >= from; });
}

/** يربط كل قطعة مسكّنة بشحنة مرتجعة من J&T (بالـ UPC، الأقدم الأول) */
export async function matchReturns(env) {
  const { arrived } = await arrivedFn(env), ships = (await loadShips(env)).filter(s => arrived(s) && trim(s.items));
  ships.sort((a, b) => String(a.returned_in || a.collected).localeCompare(String(b.returned_in || b.collected)));
  const pools = ships.map(s => { const lines = {}; trim(s.items).split(/\s+/).forEach(u => { lines[u] = (lines[u] || 0) + 1; }); return { awb: s.waybill, num: s.num || '', lines }; });
  const rows = await all(env, 'SELECT id, upc, awb, num, match FROM returns_scan ORDER BY id'), stm = []; let matched = 0, unmatched = 0;
  for (const r of rows) {
    const b = normBarcode(r.upc); let hit = null;
    if (b) for (const p of pools) if ((p.lines[b] || 0) > 0) { hit = p; break; }
    let awb = '', n = '', m = 'UNMATCHED';
    if (hit) { hit.lines[b]--; awb = hit.awb; n = hit.num; m = 'MATCHED'; matched++; } else unmatched++;
    if (awb !== (r.awb || '') || n !== (r.num || '') || m !== (r.match || '')) stm.push(prep(env, 'UPDATE returns_scan SET awb=?, num=?, match=? WHERE id=?', awb, n, m, r.id));
  }
  await batch(env, stm);
  return { matched, unmatched };
}

export const RESULT_ORDER = ['جاري المتابعة', 'استلام ناقص', 'زيادة عن J&T', 'مسجّل مرتجع و J&T مش راجّعه', 'اتسكن وغير موجود في تقرير J&T', 'مستلمة', 'في الطريق', 'تم التسليم'];

export async function recon(env) {
  const { arrived } = await arrivedFn(env), ships = await loadShips(env);
  const scans = await all(env, "SELECT upc, awb FROM returns_scan"), byAwb = {}, unm = {};
  scans.forEach(r => { if (r.awb) byAwb[r.awb] = (byAwb[r.awb] || 0) + 1; else { const u = normBarcode(r.upc); if (u) unm[u] = (unm[u] || 0) + 1; } });
  const today = Date.parse(dstr(Date.now()) + 'T00:00:00Z'), age = d => { d = cdate(d); return d ? Math.max(0, Math.round((today - Date.parse(d + 'T00:00:00Z')) / 86400000)) : ''; };
  const rows = [];
  ships.sort((a, b) => String(a.returned_in || a.collected).localeCompare(String(b.returned_in || b.collected)));
  for (const s of ships) {
    const g = groupOf(s), st = trim(s.status), arr = arrived(s), exp = Number(s.pieces) || 0, took = byAwb[s.waybill] || 0; let result, note = '';
    if (g === 'return' && !arr) continue;             // شحنة عادية لسه مش مرتجعة: مش داخلة في المقارنة
    if (!arr) result = st === 'Signed' ? 'تم التسليم' : 'في الطريق';
    else if (took === 0) result = 'جاري المتابعة';
    else if (exp > 0 && took < exp) result = 'استلام ناقص';
    else result = 'مستلمة';
    if (took && trim(s.items)) note = 'مطابقة بالباركود';
    rows.push({ waybill: s.waybill, order: trim(s.num), group: g, status: st, type: trim(s.type), result, reason: trim(s.reason), account: trim(s.account), vip: !!s.vip, returnedAt: cdate(s.returned_in) || cdate(s.last_scan),
      age: result === 'جاري المتابعة' || result === 'استلام ناقص' ? age(s.returned_in || s.last_scan || s.collected) : '', courierPcs: exp, registered: 0, scanned: took, note, items: trim(s.items) ? trim(s.items).split(/\s+/).length : 0 });
  }
  Object.keys(unm).forEach(u => rows.push({ waybill: '', order: '', group: 'return', status: '', type: '', result: 'اتسكن وغير موجود في تقرير J&T', reason: '', account: '', vip: false, returnedAt: '', age: '', courierPcs: 0, registered: 0, scanned: unm[u], note: 'باركود ' + u + ' × ' + unm[u], items: 0 }));
  return rows;
}
const rank = (a, b) => RESULT_ORDER.indexOf(a.result) - RESULT_ORDER.indexOf(b.result) || (Number(b.age) || 0) - (Number(a.age) || 0);

export async function courierSummaryApi(env, a) {
  const days = a.days === 0 || a.days === '0' ? 0 : Math.max(1, Math.min(Number(a.days) || 30, 365)), from = days ? dstr(Date.now() - (days - 1) * 86400000) : '';
  const ships = (await all(env, 'SELECT * FROM courier')).filter(s => { const d = cdate(s.collected); return !from || !d || d >= from; });
  const st = {}, ty = {}, rs = {}, ac = {}; let vip = 0, last = 0;
  ships.forEach(s => {
    const k = trim(s.status) || '—'; st[k] = (st[k] || 0) + 1; const t = trim(s.type) || 'Standard'; ty[t] = (ty[t] || 0) + 1;
    const a2 = trim(s.account) || '—', x = ac[a2] || (ac[a2] = { account: a2, vip: !!s.vip, total: 0, signed: 0, returned: 0 }); x.total++; if (s.status === 'Signed') x.signed++; if (s.status === 'Returned' || s.status === 'Returning') x.returned++;
    if (s.vip) vip++; if ((s.status === 'Returned' || s.status === 'Returning') && trim(s.reason)) rs[trim(s.reason)] = (rs[trim(s.reason)] || 0) + 1;
    if ((s.updated || 0) > last) last = s.updated;
  });
  const done = (st.Signed || 0) + (st.Returned || 0) + (st.Returning || 0), rc = {}, ag = { d0_3: 0, d4_7: 0, d8: 0 }; let pendPcs = 0;
  (await recon(env)).forEach(r => { rc[r.result] = (rc[r.result] || 0) + 1; if (r.result === 'جاري المتابعة') { const n = Number(r.age) || 0; if (n <= 3) ag.d0_3++; else if (n <= 7) ag.d4_7++; else ag.d8++; pendPcs += r.courierPcs; } });
  return { days, total: ships.length, status: st, types: ty, vip, deliveryRate: done ? Math.round((st.Signed || 0) / done * 1000) / 10 : null, returnRate: done ? Math.round(((st.Returned || 0) + (st.Returning || 0)) / done * 1000) / 10 : null,
    reasons: Object.keys(rs).map(k => ({ reason: k, n: rs[k] })).sort((x, y) => y.n - x.n).slice(0, 12), accounts: Object.values(ac).sort((x, y) => y.total - x.total).slice(0, 10),
    recon: rc, aging: ag, pendingPieces: pendPcs, results: RESULT_ORDER, lastImport: last ? dstr(last) + ' ' + new Date(last).toLocaleTimeString('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit' }) : '', hasData: ships.length > 0 };
}
export async function courierListApi(env, a) {
  const res = trim(a.result), grp = trim(a.group), q = trim(a.q).toLowerCase(), vip = a.vip === true || a.vip === 'yes';
  let rows = (await recon(env)).filter(r => !(res && r.result !== res) && !(grp && r.group !== grp) && !(vip && !r.vip) && !(q && (r.waybill + ' ' + r.order + ' ' + r.account).toLowerCase().indexOf(q) < 0));
  rows.sort(rank); const off = Number(a.offset) || 0, lim = Math.min(Number(a.limit) || 100, 300);
  return { total: rows.length, offset: off, handle: trim(env.SHOPIFY_DOMAIN).replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace('.myshopify.com', ''), rows: rows.slice(off, off + lim) };
}
