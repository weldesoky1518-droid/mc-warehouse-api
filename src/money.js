import { trim, all, cfg, dstr } from './util.js';
import { recon } from './courier.js';
import { shortageReport } from './plan.js';

/** "الفلوس الضايعة": قيمة بالجنيه لكل حاجة معطّلة أو ممكن تضيع، من بيانات المتجر نفسها */
export async function lostMoney(env) {
  const rows = await recon(env), cod = new Map((await all(env, 'SELECT waybill, cod, num FROM courier')).map(c => [c.waybill, c]));
  const pend = [], part = []; let pendValue = 0, partValue = 0; const ag = { d0_3: 0, d4_7: 0, d8: 0 };
  for (const r of rows) {
    const c = cod.get(r.waybill) || {}, v = Number(c.cod) || 0;
    if (r.result === 'جاري المتابعة') { pendValue += v; pend.push({ waybill: r.waybill, order: r.order, value: v, age: Number(r.age) || 0, reason: r.reason, account: r.account }); const n = Number(r.age) || 0; if (n <= 3) ag.d0_3++; else if (n <= 7) ag.d4_7++; else ag.d8++; }
    else if (r.result === 'استلام ناقص' && r.courierPcs > 0) { const lost = v * (r.courierPcs - r.scanned) / r.courierPcs; partValue += lost; part.push({ waybill: r.waybill, order: r.order, value: Math.round(lost), age: Number(r.age) || 0, missing: r.courierPcs - r.scanned }); }
  }
  const unmatched = rows.filter(r => r.result === 'اتسكن وغير موجود في تقرير J&T').reduce((s, r) => s + r.scanned, 0);
  const sh = await shortageReport(env), top = pend.sort((a, b) => b.value - a.value || b.age - a.age).slice(0, 10);
  const returnsValue = Math.round(pendValue + partValue), total = returnsValue + sh.stuckValue;
  return {
    asOf: dstr(Date.now()), currency: 'EGP', total,
    returns: { notReceivedCount: pend.length, notReceivedValue: Math.round(pendValue), partialCount: part.length, partialValue: Math.round(partValue), value: returnsValue, aging: ag, top, unmatchedScanned: unmatched },
    shortage: { orders: sh.stuckOrders, value: sh.stuckValue, late: sh.lateStuck, topItems: sh.topItems.slice(0, 5) },
    note: 'قيمة المرتجعات من مبلغ التحصيل في تقرير J&T. قيمة النقص من أوردرات التحضير الواقفة (من غير الشحن).'
  };
}
