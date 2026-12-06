// تسكين: بعد سكان الصنف بنقوله يتحط فين.
// الترتيب: 1) مكانه المسجّل  2) قاعدة (موج+قسم، أو موج، أو قسم) -> أقل مكان ممتلئ جوه المنطقة  3) مفيش قاعدة
import { trim, err, all, one, run, audit, normBarcode, kvSet } from './util.js';
import { resolveUpcs } from './stations.js';

const up = s => trim(s).toUpperCase();
export async function putRulesList(env) {
  return { rows: await all(env, 'SELECT id,season,category,zone,note FROM putaway_rules ORDER BY id'), seasons: (await all(env, "SELECT DISTINCT season s FROM products WHERE season<>'' ORDER BY s")).map(r => r.s), categories: (await all(env, "SELECT DISTINCT category c FROM products WHERE category<>'' ORDER BY c")).map(r => r.c) };
}
export async function putRuleSave(env, a, c) {
  const season = up(a.season), category = trim(a.category), zone = up(a.zone).replace(/\s+/g, '');
  if (!zone) throw err('BAD_INPUT', 'اكتب المنطقة أو مقدمة كود المكان (مثلًا A أو B2)');
  if (!season && !category) throw err('BAD_INPUT', 'اختار موج أو قسم على الأقل');
  if (a.id) await run(env, 'UPDATE putaway_rules SET season=?,category=?,zone=?,note=? WHERE id=?', season, category, zone, trim(a.note), Number(a.id));
  else await run(env, 'INSERT INTO putaway_rules(season,category,zone,note) VALUES(?,?,?,?)', season, category, zone, trim(a.note));
  await audit(env, c.user.username, 'putRule', (season || '*') + '/' + (category || '*') + ' -> ' + zone); return {};
}
export async function putRuleDelete(env, a, c) { await run(env, 'DELETE FROM putaway_rules WHERE id=?', Number(a.id)); await audit(env, c.user.username, 'putRule del', String(a.id)); return {}; }

/** أنسب مكان لصنف. بيرجّع {where, reason, zone, options} */
export async function suggestFor(env, p, rules, locs) {
  if (p.location) { const known = locs.find(l => l.code === p.location); return { where: p.location, reason: 'registered', detail: known ? [known.warehouse, known.cabinet, known.shelf].filter(Boolean).join(' / ') : '' }; }
  let best = null, score = 0;
  for (const r of rules) {
    const sOk = !r.season || r.season === up(p.season), cOk = !r.category || r.category === trim(p.category);
    if (!sOk || !cOk) continue;
    const sc = (r.season ? 2 : 0) + (r.category ? 1 : 0);
    if (sc > score) { best = r; score = sc; }
  }
  if (!best) return { where: '', reason: 'none' };
  const inZone = locs.filter(l => l.code.startsWith(best.zone)).sort((a, b) => a.items - b.items || a.code.localeCompare(b.code));
  if (!inZone.length) return { where: best.zone, reason: 'zone', zone: best.zone, note: best.note || '' };
  return { where: inZone[0].code, reason: 'rule', zone: best.zone, note: best.note || '', options: inZone.slice(0, 4).map(l => l.code), detail: [inZone[0].warehouse, inZone[0].cabinet, inZone[0].shelf].filter(Boolean).join(' / ') };
}
async function ctx(env) {
  return { rules: await all(env, 'SELECT season,category,zone,note FROM putaway_rules'), locs: await all(env, 'SELECT code,warehouse,cabinet,shelf,(SELECT COUNT(*) FROM products p WHERE p.location=locations.code) items FROM locations') };
}
export async function putawaySuggest(env, a) {
  const raw = trim(a.upc); if (!raw) throw err('BAD_INPUT', 'امسح باركود');
  const rm = await resolveUpcs(env, [raw]), upc = normBarcode(rm.get(raw) || raw);
  const p = await one(env, 'SELECT upc,sku,title,category,season,location,location2 FROM products WHERE upc=?', upc);
  if (!p) return { status: 'UNKNOWN', upc };
  const { rules, locs } = await ctx(env), s = await suggestFor(env, p, rules, locs);
  return { status: s.where ? 'OK' : 'NO_RULE', upc: p.upc, sku: p.sku, title: p.title, season: p.season, category: p.category, location2: p.location2, ...s };
}
/** تثبيت المكان للصنف (بعد ما الموظف يحطه) */
export async function putawayAssign(env, a, c) {
  const code = up(a.code).replace(/\s+/g, ''), upc = normBarcode(a.upc);
  if (code && !(await one(env, 'SELECT 1 FROM locations WHERE code=?', code))) throw err('BAD_INPUT', 'المكان ' + code + ' مش متسجّل في الأماكن');
  const n = ((await run(env, 'UPDATE products SET location=? WHERE upc=? AND location IS NOT ?', code, upc, code)).meta || {}).changes || 0;
  if (n) { await audit(env, c.user.username, 'putawayAssign', upc + ' -> ' + code); await kvSet(env, 'home_cache', ''); }
  return { changed: n };
}
