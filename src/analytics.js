import { all, dstr } from './util.js';

/** تحليلات المتجر: اتجاه الأوردرات، أكتر الأصناف، سرعة التحضير، حالة الشحن. قراءة فقط. */
export async function analytics(env, a = {}) {
  const days = Math.min(90, Math.max(7, Number(a.days) || 30)), from = dstr(Date.now() - days * 864e5).slice(0, 10);
  const daily = await all(env, `SELECT substr(cdate,1,10) d, COUNT(*) orders, SUM(CASE WHEN cancelled=0 THEN subtotal ELSE 0 END) sales, SUM(cancelled) cancelled, SUM(CASE WHEN cod=1 AND cancelled=0 THEN 1 ELSE 0 END) cod
    FROM orders WHERE substr(cdate,1,10)>=? GROUP BY d ORDER BY d`, from);
  const tot = daily.reduce((s, r) => ({ orders: s.orders + r.orders, sales: s.sales + (r.sales || 0), cancelled: s.cancelled + (r.cancelled || 0), cod: s.cod + (r.cod || 0) }), { orders: 0, sales: 0, cancelled: 0, cod: 0 });
  const top = await all(env, `SELECT ol.sku, MAX(ol.title) title, SUM(ol.qty) qty FROM order_lines ol JOIN orders o ON o.num=ol.num
    WHERE o.cancelled=0 AND substr(o.cdate,1,10)>=? GROUP BY ol.sku ORDER BY qty DESC LIMIT 10`, from);
  const pick = await all(env, `SELECT date d, SUM(CASE WHEN action='done' THEN qty ELSE 0 END) pieces, SUM(CASE WHEN action='order_done' THEN 1 ELSE 0 END) orders
    FROM pick_log WHERE date>=? GROUP BY date ORDER BY date`, from);
  const people = await all(env, `SELECT user, SUM(CASE WHEN action='done' THEN qty ELSE 0 END) pieces, SUM(CASE WHEN action='order_done' THEN 1 ELSE 0 END) orders
    FROM pick_log WHERE date>=? GROUP BY user ORDER BY pieces DESC LIMIT 10`, from);
  const stock = (await all(env, `SELECT COUNT(*) items, COALESCE(SUM(erp_qty),0) pieces FROM products WHERE in_erp=1`))[0] || {};
  return {
    days, from, currency: 'EGP', totals: { ...tot, sales: Math.round(tot.sales), avgOrder: tot.orders - tot.cancelled > 0 ? Math.round(tot.sales / (tot.orders - tot.cancelled)) : 0, cancelRate: tot.orders ? Math.round(tot.cancelled / tot.orders * 1000) / 10 : 0 },
    daily: daily.map(r => ({ ...r, sales: Math.round(r.sales || 0) })), top, picking: pick, people, stock
  };
}
