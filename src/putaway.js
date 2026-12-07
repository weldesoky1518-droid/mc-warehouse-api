// تسكين: بعد سكان الصنف بنقوله يتحط فين. الترتيب: مكان الصنف نفسه، ثم قاعدة الكود (الأدق يكسب)، ثم "مفيش قاعدة".
import { trim, err, one, run, audit, normBarcode, kvSet } from './util.js';
import { resolveUpcs } from './stations.js';
import { loadPlaces } from './places.js';

export async function putawaySuggest(env, a) {
  const raw = trim(a.upc); if (!raw) throw err('BAD_INPUT', 'امسح باركود');
  const rm = await resolveUpcs(env, [raw]), upc = normBarcode(rm.get(raw) || raw);
  const p = await one(env, 'SELECT upc,sku,title,category,season,location,location2 FROM products WHERE upc=?', upc);
  if (!p) return { status: 'UNKNOWN', upc };
  const base = { upc: p.upc, sku: p.sku, title: p.title, season: p.season, category: p.category, location2: p.location2 };
  if (p.location) return { status: 'OK', ...base, where: p.location, reason: 'registered' };
  const f = (await loadPlaces(env)).find(p.sku);
  if (f) return { status: 'OK', ...base, where: f.place, reason: 'rule', from: f.from };
  return { status: 'NO_RULE', ...base, where: '', reason: 'none' };
}
/** تثبيت مكان لصنف واحد (استثناء) */
export async function putawayAssign(env, a, c) {
  const code = trim(a.code), upc = normBarcode(a.upc);
  const n = ((await run(env, 'UPDATE products SET location=? WHERE upc=? AND location IS NOT ?', code, upc, code)).meta || {}).changes || 0;
  if (n) { await audit(env, c.user.username, 'putawayAssign', upc + ' -> ' + code); await kvSet(env, 'home_cache', ''); }
  return { changed: n };
}
