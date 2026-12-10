// أدوات عامة
export const trim = v => (v === null || v === undefined ? '' : String(v)).trim();
export const num = v => { const n = Number(String(v === null || v === undefined ? '' : v).replace(/,/g, '').trim()); return isFinite(n) ? n : 0; };
export function normBarcode(v) {
  if (v === null || v === undefined) return '';
  let s = String(v).trim().replace(/^'/, '');
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, '');
  if (/^\d+(\.\d+)?e\+\d+$/i.test(s)) s = Number(s).toFixed(0);
  return s;
}
export class ApiError extends Error { constructor(code, msg) { super(msg); this.apiCode = code; } }
export const err = (code, msg) => new ApiError(code, msg);
export function parseSku(sku) {
  const s = trim(sku).toUpperCase(), p = s.split('/');
  const prod = trim(p[2] || '');
  return { sku: s, cat: trim(p[0] || ''), season: trim(p[1] || ''), prod, model: prod.replace(/[A-Z]{2,3}$/, '') };
}
export const skuUpc = sku => { const m = /-\s*(\d{6,14})\s*$/.exec(String(sku || '')); return m ? normBarcode(m[1]) : ''; };
/** محرك مطابقة الباركود: باركود Shopify + UPC اللي في الـ SKU، والحَكَم هو On Hand (pset) */
export function resolveUpc(li, pset) {
  const bc = normBarcode(li.barcode), su = skuUpc(li.sku), r = { upc: bc, issue: '', bc, su };
  if (bc && su && bc !== su) {
    if (pset.has(bc) && !pset.has(su)) r.issue = 'باركود Shopify مختلف عن اللي في الـ SKU (اتاخد باركود Shopify لأنه الموجود في On Hand)';
    else if (!pset.has(bc) && pset.has(su)) { r.upc = su; r.issue = 'باركود Shopify مش في On Hand — اتاخد UPC من الـ SKU'; }
    else r.issue = 'تعارض: باركود Shopify ≠ UPC في الـ SKU (اتاخد باركود Shopify) — راجعه';
  } else if (!bc && su) { r.upc = su; r.issue = 'Shopify من غير باركود — اتاخد UPC من الـ SKU' + (pset.has(su) ? '' : ' (وغير موجود في On Hand)'); }
  else if (bc && !pset.has(bc)) r.issue = 'الباركود مش في On Hand';
  return r;
}
export function isCancelled(o, tokens) {
  if (o.cancelledAt) return true;
  const tags = (o.tags || []).map(x => String(x).toLowerCase());
  return tags.some(tg => tokens.some(k => tg.indexOf(k) >= 0));
}
export const natCmp = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
export function dstr(t, tz) {
  const d = t instanceof Date ? t : new Date(t || Date.now());
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return p;
}
export const nowMs = () => Date.now();
export const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

// ---- قاعدة البيانات ----
export async function all(env, sql, ...p) { return (await env.DB.prepare(sql).bind(...p).all()).results || []; }
export async function one(env, sql, ...p) { return (await env.DB.prepare(sql).bind(...p).first()) || null; }
export async function run(env, sql, ...p) { return env.DB.prepare(sql).bind(...p).run(); }
/** يجمّع كتابات كتير في batch (بحد 90 جملة في المرة) */
export async function batch(env, stmts) { for (const c of chunk(stmts, 90)) if (c.length) await env.DB.batch(c); }
export const prep = (env, sql, ...p) => env.DB.prepare(sql).bind(...p);

export const DEFAULT_CONFIG = [
  ['Chat.TelegramPublic', 'No', 'العملاء يكلموا البوت على تليجرام (Yes/No). المدير يجرّب بـ /c دايمًا'],
  ['Chat.WhatsApp', 'Yes', 'واتساب الرسمي شغال لو أسرار WA_TOKEN و WA_PHONE_ID و WA_VERIFY_TOKEN موجودة'],
  ['Sync.OrdersMinutes', '5', 'كل كام دقيقة نسحب الأوردرات الجديدة (زوّدها لو الكتابات كتير)'],
  ['Backup.Enabled', 'Yes', 'نسخة احتياطية يومية على Google Sheet (لازم BACKUP_URL و BACKUP_TOKEN)'],
  ['Backup.Hour', '4', 'ساعة النسخ الاحتياطي (توقيت القاهرة)'],
  ['Backup.Days', '60', 'عدد أيام الأوردرات في النسخة'],
  ['Chat.Enabled', 'Yes', 'مساعد العملاء شغال (Yes/No)'],
  ['Chat.StoreUrl', '', 'رابط المتجر لروابط المنتجات في الشات، مثال https://yourstore.com'],
  ['Chat.DailyLimit', '500', 'أقصى عدد ردود ذكية في اليوم قبل التحويل لموظف'],
  ['Chat.PerIpHour', '30', 'أقصى رسائل للعميل الواحد في الساعة'],
  ['Chat.Model', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'موديل Workers AI للشات'],
  ['Late.Days', '3', 'الأوردر المتأخر: عمره أكتر من كام يوم'],
  ['Picking.CancelTags', 'cancel,ملغي', 'كلمات في التاج تعني إن الأوردر ملغي (مفصولة بفاصلة)'],
  ['Picking.DaysBack', '30', 'أقدم أوردر يتسحب للتحضير (أيام). 0 = الكل'],
  ['Picking.StockCheck', 'Yes', 'حساب النقص على أساس On Hand'],
  ['Value.IncludeShipping', 'No', 'قيمة الأوردر تشمل الشحن؟ (Yes/No)'],
  ['Value.CountCOD', 'Yes', 'الدفع عند الاستلام يتحسب بيع زي المدفوع؟ (Yes/No)'],
  ['Plan.MinPerPiece', '0.5', 'دقايق تقديرية لتحضير القطعة'],
  ['Plan.MinPerLocation', '0.7', 'دقايق تقديرية لكل مكان مختلف'],
  ['Reorder.CoverDays', '7', 'الصنف اللي يكفي أقل من كام يوم يظهر في الطلب'],
  ['Reorder.Window', '30', 'فترة حساب المبيعات (أيام)'],
  ['Sync.PagesPerRun', '10', 'عدد صفحات Shopify في التشغيلة الواحدة'],
  ['Sync.EveryHours', '6', 'تحديث Shopify تلقائي كل كام ساعة'],
  ['Auth.SessionHours', '24', 'مدة الجلسة (ساعات)'],
  ['Telegram.AllowedChats', '', 'أرقام شاتات تليجرام المسموح لها (مفصولة بفاصلة)'],
  ['AI.Enabled', 'Yes', 'تفعيل الذكاء الاصطناعي'],
  ['AI.Model', 'gemini-2.5-flash', 'موديل جيمينى'],
  ['AI.DailyLimit', '60', 'الحد اليومي لأسئلة الذكاء الاصطناعي'],
  ['AI.ReportHour', '9', 'ساعة تقرير الصبح على تليجرام (بتوقيت القاهرة)'],
  ['Telegram.Alerts', 'Yes', 'تنبيه تليجرام لما الأوردرات الناقصة تزيد 5 أو أكتر'],
  ['Adjust.AutoLimit', '2', 'تسوية لحد كام قطعة بتتسجل من غير موافقة'],
  ['ShopifyApiVersion', '2025-10', 'نسخة Shopify API']
];
const _cfgCache = new WeakMap();
export async function cfgAll(env) {
  let m = _cfgCache.get(env);
  if (m && Date.now() - m.t < 5000) return m.v;
  const v = {}; DEFAULT_CONFIG.forEach(r => v[r[0]] = r[1]);
  (await all(env, 'SELECT k,v FROM config')).forEach(r => { v[r.k] = r.v; });
  _cfgCache.set(env, { t: Date.now(), v }); return v;
}
export const cfg = async (env, k, d) => { const c = await cfgAll(env); return c[k] === undefined || c[k] === '' ? (d === undefined ? '' : d) : c[k]; };
export function bustCfg(env) { _cfgCache.delete(env); }
export async function audit(env, user, action, detail) { try { await run(env, 'INSERT INTO audit(t,user,action,detail) VALUES(?,?,?,?)', Date.now(), user || '', action, String(detail || '').slice(0, 500)); } catch (e) {} }
export async function kvGet(env, k) { const r = await one(env, 'SELECT v FROM kv WHERE k=?', k); return r ? r.v : null; }
export async function kvSet(env, k, v) { await run(env, 'INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE v IS NOT excluded.v', k, v === null ? null : String(v)); }
export async function kvDel(env, k) { await run(env, 'DELETE FROM kv WHERE k=?', k); }
/** كاش قصير في جدول kv: بيمنع إعادة نفس الاستعلامات التقيلة (الذكاء الاصطناعي وبحث العملاء) خلال المدة. صف واحد بدل عشرات الآلاف */
export async function kvCache(env, key, ttlMs, fn) {
  const k = 'c:' + String(key).slice(0, 200);
  try { const raw = await kvGet(env, k); if (raw) { const o = JSON.parse(raw); if (Date.now() - o.t < ttlMs) return o.d; } } catch (e) { if (isLimitErr(e)) throw e; }
  const d = await fn();
  try { await kvSet(env, k, JSON.stringify({ t: Date.now(), d })); } catch (e) { if (isLimitErr(e)) throw e; }
  return d;
}

/** خطأ حد الكتابة اليومي في D1 */
export const isLimitErr = e => /free tier daily|row write limit|exceeded D1|exceeded.*limit/i.test(String((e && e.message) || e || ''));

/** احتمالات باركود الكاميرا: صفر زيادة (UPC-A متقري EAN-13)، شيل/زود رقم التحقق، أو مسافات/رموز مخفية */
export function upcCandidates(raw) {
  const s = String(raw === null || raw === undefined ? '' : raw).replace(/[^0-9A-Za-z]/g, ''), out = [], add = x => { if (x && !out.includes(x)) out.push(x); };
  add(s);
  if (/^\d+$/.test(s)) {
    const chk = d => { let t = 0; for (let i = 0; i < d.length; i++) t += Number(d[d.length - 1 - i]) * (i % 2 === 0 ? 3 : 1); return String((10 - (t % 10)) % 10); };
    const z = s.replace(/^0+/, ''); add(z); for (const n of [8, 12, 13, 14]) if (z.length && z.length <= n) add(z.padStart(n, '0'));
    if (s.length > 6) { const d = s.slice(0, -1); add(d); const dz = d.replace(/^0+/, ''); add(dz); for (const n of [11, 12, 13]) if (dz.length && dz.length <= n) add(dz.padStart(n, '0')); }
    if (s.length >= 6 && s.length <= 13) { add(s + chk(s)); add(z + chk(z)); }
  }
  return out;
}
