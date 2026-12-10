import { trim, num, err, all, one, run, cfg, dstr, kvCache } from './util.js';

/**
 * وكيل خدمة العملاء: بيفهم سؤال العميل بكلامه ويستعمل أدوات قراءة فقط (منتجات + حالة أوردر).
 * خصوصية: ما بيشوفش ولا بيرجّع تليفون ولا عنوان ولا اسم عميل. مفيش أي كتابة في الداتا.
 * الموديل: Workers AI (env.AI) وقابل للتبديل من الإعداد Chat.Model.
 */
export const CHAT_SYSTEM = 'أنت مساعد خدمة عملاء لمتجر ملابس أونلاين في مصر. اتكلم بالعامية المصرية بأسلوب مهذب ومختصر (من سطرين لأربعة). ' +
  'قواعد صارمة: (1) أي سعر أو مقاس أو لون أو توفر لازم يجي من نتيجة أداة، ممنوع تخمّن أو تألف. (2) أسماء المنتجات في المتجر غالبًا بالإنجليزي، فترجم كلمات البحث للإنجليزي وجرّب أكتر من صيغة لو النتيجة فاضية. ' +
  '(3) لما العميل يوصف اللي عايزه (خامة، مناسبة، لون، ميزانية، فصل)، دوّر بالأداة ورشّح من 1 إلى 3 منتجات متاحة فعلًا مع السعر والمقاسات المتاحة واللينك، وقول ليه رشحتها. ' +
  '(4) لو الصنف مش متاح، رشّح أقرب بديل متاح من نفس النوع أو اللون. (5) لو محتاج معلومة ناقصة، اسأل سؤال واحد بس. ' +
  '(6) لو العميل بيسأل عن أوردر، اطلب رقم الأوردر واستعمل أداة order_status. ' +
  '(7) لو العميل زعلان أو عايز استرجاع أو استبدال أو شكوى أو بيطلب حاجة خارج المنتجات والأوردرات، استعمل أداة request_human وقوله إن حد من الفريق هيتواصل معاه. ' +
  '(8) ما تطلبش ولا تحفظ تليفون أو عنوان العميل، ولو بعتهم تجاهلهم.';

const TOOLS = [
  { name: 'search_products', description: 'بحث في منتجات المتجر المتاحة. بيرجّع المنتجات المتاحة فقط مع السعر والمقاسات/الألوان المتاحة واللينك.',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'كلمات البحث بالإنجليزي (نوع المنتج أو الموديل أو الخامة أو اللون)' },
      size: { type: 'string', description: 'مقاس اختياري زي M أو L أو 42' },
      color: { type: 'string', description: 'لون اختياري بالإنجليزي' },
      max_price: { type: 'number', description: 'أقصى سعر اختياري بالجنيه' } }, required: ['query'] } },
  { name: 'order_status', description: 'حالة أوردر برقمه: تجهيز أو شحن أو تسليم أو نقص صنف. من غير أي بيانات شخصية.',
    parameters: { type: 'object', properties: { num: { type: 'string', description: 'رقم الأوردر' } }, required: ['num'] } },
  { name: 'request_human', description: 'تحويل العميل لموظف حقيقي (شكوى، استرجاع، استبدال، عميل غاضب، طلب خارج النطاق).',
    parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } }
];

const esc = s => String(s || '').replace(/[%_\\]/g, ' ').trim();
function split(title) { const i = title.indexOf(' - '); return i < 0 ? [title, ''] : [title.slice(0, i), title.slice(i + 3)]; }

export async function searchProducts(env, a) {
  const words = esc(a.query).split(/\s+/).filter(w => w.length > 1).slice(0, 5); if (!words.length) return { error: 'اكتب كلمات بحث' };
  const conds = [], p = [];
  for (const w of words) { conds.push('(v.title LIKE ? OR c.ptype LIKE ? OR c.tags LIKE ?)'); p.push('%' + w + '%', '%' + w + '%', '%' + w + '%'); }
  for (const k of ['size', 'color']) if (trim(a[k])) { conds.push('v.title LIKE ?'); p.push('%' + esc(a[k]) + '%'); }
  const mp = num(a.max_price); if (mp > 0) { conds.push('c.price <= ?'); p.push(mp); }
  // نفس البحث اتكرر؟ نرجّع النتيجة المخزنة (البحث بيمسح جدولين كبار)
  const mins = Number(await cfg(env, 'Chat.CacheMinutes', '10'));
  const rows = await kvCache(env, 'cs:' + JSON.stringify([words.map(w => w.toLowerCase()), trim(a.size).toLowerCase(), trim(a.color).toLowerCase(), mp]), (mins > 0 ? mins : 0) * 60000, () => all(env, `SELECT v.title, v.available, c.price, c.handle FROM shopify_variants v LEFT JOIN catalog c ON c.vid=v.vid
    WHERE v.available>0 AND ${conds.join(' AND ')} ORDER BY v.available DESC LIMIT 120`, ...p));
  const by = new Map(), store = trim(await cfg(env, 'Chat.StoreUrl', '')).replace(/\/$/, '');
  for (const r of rows) {
    const [name, variant] = split(r.title); let o = by.get(name);
    if (!o) { if (by.size >= 6) continue; o = { product: name, price: r.price || null, link: store && r.handle ? store + '/products/' + r.handle : '', available: [] }; by.set(name, o); }
    if (variant && o.available.length < 12) o.available.push(variant);
  }
  return { total: by.size, items: [...by.values()], note: by.size ? '' : 'مفيش نتايج متاحة بالكلمات دي. جرّب كلمات أوسع أو بالإنجليزي.' };
}

export async function orderStatus(env, a) {
  const n = trim(a.num).replace(/\D/g, ''); if (!n) return { error: 'رقم الأوردر غير صحيح' };
  const o = await one(env, 'SELECT num, cancelled, tracking, financial FROM orders WHERE num=?', n);
  if (!o) return { found: false, note: 'مفيش أوردر بالرقم ده. اتأكد من الرقم.' };
  const lines = await all(env, 'SELECT title, variant, qty FROM order_lines WHERE num=? LIMIT 20', n);
  const items = lines.map(l => (l.title || '') + (l.variant && l.variant !== 'Default Title' ? ' - ' + l.variant : '') + ' x' + l.qty);
  if (o.cancelled) return { found: true, status: 'الأوردر ملغي', items };
  const c = await one(env, 'SELECT status, type FROM courier WHERE num=? ORDER BY updated DESC LIMIT 1', n);
  if (c) { const st = String(c.status || ''), ty = String(c.type || ''); const status = /return|مرتجع/i.test(st + ty) ? 'الشحنة راجعة للمتجر' : /deliver|signed|تسليم|استلم|تم/i.test(st) ? 'الأوردر اتسلم' : 'الأوردر مع شركة الشحن في الطريق'; return { found: true, status, items }; }
  if (o.tracking) return { found: true, status: 'الأوردر اتشحن وفي الطريق', items };
  const sh = await all(env, 'SELECT title, short FROM picking WHERE num=? AND short=1 LIMIT 10', n);
  if (sh.length) return { found: true, status: 'الأوردر لسه متجهزش: في صنف ناقص مؤقتًا', missing: sh.map(x => x.title), items, hint: 'اعرض على العميل بديل متاح بأداة search_products أو اسأله يستنى' };
  return { found: true, status: 'الأوردر قيد التجهيز', items };
}

async function execTool(env, name, args, st) {
  try {
    if (name === 'search_products') return await searchProducts(env, args || {});
    if (name === 'order_status') return await orderStatus(env, args || {});
    if (name === 'request_human') { st.handoff = trim((args || {}).reason).slice(0, 120) || 'طلب'; return { ok: true }; }
  } catch (e) { return { error: 'تعذر تنفيذ الطلب' }; }
  return { error: 'أداة غير معروفة' };
}

async function callModel(env, model, messages) {
  if (env.__chatModel) return env.__chatModel(messages, TOOLS);
  if (!env.AI) throw err('CHAT_OFF', 'الشات غير متاح دلوقتي.');
  return env.AI.run(model, { messages, tools: TOOLS, max_tokens: 500, temperature: 0.3 });
}

const limiter = new Map();
function rate(ip, max) { const k = ip + ':' + Math.floor(Date.now() / 3600000), n = (limiter.get(k) || 0) + 1; limiter.set(k, n); if (limiter.size > 5000) limiter.clear(); return n <= max; }

export async function chatApi(env, a, request) {
  const ip = (request && request.headers && (request.headers.get('CF-Connecting-IP') || '')) || 'x';
  return chatCore(env, a, ip);
}
/** النواة المشتركة بين الموقع وتليجرام وواتساب. key = معرّف المرسل (للحد فقط، مش بيتخزن) */
export async function chatCore(env, a, ip) {
  if ((await cfg(env, 'Chat.Enabled', 'Yes')).toLowerCase() !== 'yes') throw err('CHAT_OFF', 'الشات متوقف حاليًا.');
  const q = trim(a.q).slice(0, 400); if (!q) throw err('BAD_INPUT', 'اكتب سؤالك');
  if (!rate(ip, Number(await cfg(env, 'Chat.PerIpHour', '30')) || 30)) return { answer: 'عدد الرسائل كتير شوية، جرّب بعد شوية أو كلّمنا على واتساب.', handoff: true };
  const lim = Number(await cfg(env, 'Chat.DailyLimit', '500')) || 500, day = 'chat:' + dstr(Date.now(), env.TZ);
  const used = (await one(env, 'SELECT n FROM ai_usage WHERE day=?', day) || { n: 0 }).n;
  if (used >= lim) return { answer: 'ضغط الرسائل عالي دلوقتي. حد من الفريق هيرد عليك في أقرب وقت.', handoff: true };
  await run(env, 'INSERT INTO ai_usage(day,n) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET n=n+1', day);
  const st = { handoff: '' }, msgs = [{ role: 'system', content: CHAT_SYSTEM }];
  (Array.isArray(a.hist) ? a.hist : []).slice(-4).forEach(h => { if (trim(h.q)) msgs.push({ role: 'user', content: trim(h.q).slice(0, 300) }); if (trim(h.a)) msgs.push({ role: 'assistant', content: trim(h.a).slice(0, 500) }); });
  msgs.push({ role: 'user', content: q });
  const model = await cfg(env, 'Chat.Model', '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  for (let step = 0; step < 4; step++) {
    const r = await callModel(env, model, msgs), calls = (r && r.tool_calls) || [];
    if (!calls.length) return { answer: trim(r && (r.response || r.text)) || 'مقدرتش أرد، جرّب تسأل بطريقة تانية.', handoff: !!st.handoff };
    msgs.push({ role: 'assistant', content: r.response || '', tool_calls: calls });
    for (const c of calls) { const args = typeof c.arguments === 'string' ? (() => { try { return JSON.parse(c.arguments); } catch (e) { return {}; } })() : c.arguments; msgs.push({ role: 'tool', name: c.name, content: JSON.stringify(await execTool(env, c.name, args, st)).slice(0, 3500) }); }
  }
  return { answer: 'مقدرتش أكمل الرد. حد من الفريق هيتواصل معاك.', handoff: true };
}
