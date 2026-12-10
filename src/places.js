// أماكن بالكود: قاعدة مكان لكل (قسم) أو (قسم/سيزون) أو (قسم/سيزون/كود منتج) أو (.../لون). الأدق بيكسب.
// القواعد كام عشرة سطر بس، والصنف بياخد مكانه بالحساب في الذاكرة (من غير كتابة 35 ألف صف في D1).
import { trim, err, all, one, run, audit, kvSet, kvGet } from './util.js';
import { rebuildPicking } from './picking.js';

const norm = s => trim(s).toUpperCase().replace(/\s+/g, '');
/** SKU -> مستويات: [قسم, سيزون, كود منتج, لون] أو null لو الشكل غريب */
export function skuLevels(sku) {
  const p = trim(sku).toUpperCase().split('/').map(x => x.trim());
  if (p.length < 3 || !p[0] || !p[1]) return null;
  const rest = p.slice(2).join('/'), m = /^([A-Z]\d{6})\s*(.*)$/.exec(rest.replace(/^\s+/, ''));
  const code = m ? m[1] : norm(rest), color = m ? norm(m[2]) : '';
  return [norm(p[0]), norm(p[1]), code, color].filter((x, i) => x || i < 3);
}
const keyOf = levels => levels.join('/');
/** مفاتيح من الأدق للأعم */
const chain = levels => {
  const out = levels.slice(2).map((_, i) => keyOf(levels.slice(0, levels.length - i)));   // قسم/سيزون/كود/لون ثم قسم/سيزون/كود
  const code = levels[2], color = levels[3];
  if (color) out.push(code + color);                                                    // M202650OFFWHITE
  out.push(code);                                                                        // M202650
  out.push(keyOf(levels.slice(0, 2)), levels[0]);                                        // قسم/سيزون ثم قسم
  return out;
};
export async function loadPlaces(env) {
  const rules = new Map((await all(env, 'SELECT prefix,place FROM place_rules')).map(r => [r.prefix, r.place]));
  const cache = new Map();
  const find = sku => { const lv = skuLevels(sku); if (!lv) return null; for (const k of chain(lv)) if (rules.has(k)) return { place: rules.get(k), from: k }; return null; };
  return { rules, find, resolve: sku => { if (cache.has(sku)) return cache.get(sku); const f = find(sku); const v = f ? f.place : ''; cache.set(sku, v); return v; } };
}
const cleanPrefix = s => norm(s).replace(/\/+/g, '/').replace(/^\/|\/$/g, '');

/** شجرة/جدول: مجموعات على مستوى (1 قسم، 2 قسم+سيزون، 3 +كود منتج، 4 +لون) */
export async function placeTree(env, a) {
  const level = Math.min(4, Math.max(1, Number(a.level) || 2)), only = !!a.missing, q = norm(a.q), pl = await loadPlaces(env);
  const prods = await all(env, 'SELECT sku,erp_qty,location FROM products WHERE in_erp=1'), g = new Map(), bad = []; let noPlace = 0;
  for (const p of prods) {
    const lv = skuLevels(p.sku); if (!lv) { if (bad.length < 15) bad.push(p.sku); continue; }
    const f = p.location ? { place: p.location, from: 'صنف' } : pl.find(p.sku); if (!f) noPlace++;
    const key = keyOf(lv.slice(0, level)); let r = g.get(key);
    if (!r) { r = { key, skus: 0, pieces: 0, nop: 0, places: new Set(), sample: p.sku }; g.set(key, r); }
    r.skus++; r.pieces += Number(p.erp_qty) || 0; if (!f) r.nop++; else r.places.add(f.place);
  }
  let rows = [...g.values()].map(r => ({ key: r.key, skus: r.skus, pieces: r.pieces, nop: r.nop, own: pl.rules.get(r.key) || '', places: [...r.places].slice(0, 4), sample: r.sample }));
  if (only) rows = rows.filter(r => r.nop > 0); if (q) rows = rows.filter(r => r.key.includes(q));
  rows.sort((x, y) => x.key.localeCompare(y.key));
  let names = {}; try { names = JSON.parse((await kvGet(env, 'dept_names')) || '{}'); } catch (e) { }
  return { level, names, total: rows.length, rows: rows.slice(0, 150), rulesCount: pl.rules.size, noPlace, bad, hasMore: rows.length > 150 };
}
// التحضير بيتحدّث في الـ cron خلال دقايق (بدل إعادة بناء كاملة مع كل تغيير: كذا ربط ورا بعض = كذا إعادة بناء)
async function afterChange(env) { await kvSet(env, 'home_cache', ''); await kvSet(env, 'pick_dirty', '1'); }
export async function placeSave(env, a, c) {
  const prefix = cleanPrefix(a.prefix), place = trim(a.place);
  if (!prefix) throw err('BAD_INPUT', 'اكتب الكود (مثلًا 001 أو 001/S26)');
  if (place && !(await one(env, 'SELECT 1 FROM locations WHERE code=?', place.toUpperCase().replace(/\s+/g, '')))) throw err('BAD_INPUT', 'المكان ' + place + ' مش متسجّل. ضيفه الأول من تاب الأماكن.');
  const pl = place.toUpperCase().replace(/\s+/g, '');
  if (place) await run(env, 'INSERT INTO place_rules(prefix,place) VALUES(?,?) ON CONFLICT(prefix) DO UPDATE SET place=excluded.place WHERE place IS NOT excluded.place', prefix, pl);
  else await run(env, 'DELETE FROM place_rules WHERE prefix=?', prefix);
  await audit(env, c.user.username, 'placeRule', prefix + ' -> ' + (place || '(حذف)')); await afterChange(env); return {};
}
/** لصق كتير: كل سطر "الكود  المكان" (مسافتين أو Tab أو فاصلة أو ;) */
export async function placeBulk(env, a, c) {
  const lines = String(a.text || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean).slice(0, 500), ok = [], badl = [];
  for (const l of lines) { const m = /^(\S+?)\s*(?:\t|,|;|\s{2,}|\s)\s*(.+)$/.exec(l); const pre = m ? cleanPrefix(m[1]) : ''; if (m && pre && trim(m[2])) ok.push([pre, trim(m[2])]); else badl.push(l); }
  const locs = new Set((await all(env, 'SELECT code FROM locations')).map(r => r.code)), good = [];
  for (const [pre, place] of ok) { const pc = place.toUpperCase().replace(/\s+/g, ''); if (locs.has(pc)) good.push([pre, pc]); else badl.push(pre + '  ' + place + ' (مكان مش متسجّل)'); }
  ok.length = 0; ok.push(...good);
  for (const [pre, place] of ok) await run(env, 'INSERT INTO place_rules(prefix,place) VALUES(?,?) ON CONFLICT(prefix) DO UPDATE SET place=excluded.place WHERE place IS NOT excluded.place', pre, place);
  if (ok.length) { await audit(env, c.user.username, 'placeBulk', ok.length + ' rules'); await afterChange(env); }
  return { saved: ok.length, bad: badl.slice(0, 10) };
}
export async function placeExport(env) { return { rows: await all(env, 'SELECT prefix,place FROM place_rules ORDER BY prefix') }; }

/** قوايم الربط: الأقسام، وأكواد المنتجات بألوانها داخل قسم (من On Hand) مع مكانها الحالي */
export async function skuOptions(env, a) {
  let names = {}; try { names = JSON.parse((await kvGet(env, 'dept_names')) || '{}'); } catch (e) { }
  const dept = norm(a.dept);
  if (!dept) {
    const rows = await all(env, "SELECT category k, COUNT(*) upcs, SUM(CASE WHEN erp_qty>0 THEN erp_qty ELSE 0 END) pieces FROM products WHERE in_erp=1 AND category<>'' GROUP BY category ORDER BY category");
    return { depts: rows.map(r => ({ key: r.k, name: names[r.k] || '', upcs: r.upcs, pieces: r.pieces })) };
  }
  const prods = await all(env, 'SELECT sku,erp_qty,location FROM products WHERE in_erp=1 AND category=?', dept), pl = await loadPlaces(env), g = new Map();
  for (const p of prods) {
    const lv = skuLevels(p.sku); if (!lv || lv.length < 3) continue; const key = keyOf(lv.slice(0, 4)); let r = g.get(key);
    if (!r) { const f = pl.find(p.sku); r = { key, season: lv[1], code: lv[2], color: lv[3] || '', upcs: 0, pieces: 0, place: (pl.rules.get(key) || (f && f.place) || ''), own: pl.rules.get(key) || '' }; g.set(key, r); }
    r.upcs++; r.pieces += Math.max(0, Number(p.erp_qty) || 0);
  }
  return { dept, name: names[dept] || '', rows: [...g.values()].sort((x, y) => x.code.localeCompare(y.code) || x.color.localeCompare(y.color)).slice(0, 800) };
}

/** حذف مكان مع فك كل ربطه (أصناف + قواعد). الواجهة بتطلب تأكيد قبلها */
export async function locDeleteForce(env, a, c) {
  const code = trim(a.code).toUpperCase().replace(/\s+/g, ''); if (!code) throw err('BAD_INPUT', 'كود المكان ناقص');
  const items = (await run(env, "UPDATE products SET location='' WHERE location=?", code)).meta?.changes || 0;
  const rules = (await run(env, 'DELETE FROM place_rules WHERE place=?', code)).meta?.changes || 0;
  await run(env, 'DELETE FROM locations WHERE code=?', code);
  await audit(env, c.user.username, 'locDeleteForce', code + ' items ' + items + ' rules ' + rules);
  if (items || rules) await afterChange(env);
  return { items, rules };
}
