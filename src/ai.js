import { trim, num, err, all, one, run, cfg, kvGet, kvSet, kvCache, dstr, audit } from './util.js';
import { home, lookup, reorderRows } from './data.js';
import { listOrders, latePlan, revenuePlan, shortageReport, salesSummary, courierSummary, saveProposal } from './plan.js';

export const SYSTEM = 'أنت مدير عمليات مخزن لمتجر أونلاين على Shopify، وبتشتغل مع صاحب المتجر. عندك أدوات بتجيب بيانات حقيقية وتحسب خطط. استخدم الأدوات دايما قبل ما تجاوب على أي سؤال عن الأرقام أو الأوردرات أو المخزون، ومتخترعش أرقام. ' +
  'لما يطلب ترتيب أو خطة (مثلا: رتّبلي التحضير بالمتأخر، أو عايز أبيع بمبلغ كذا)، استدعي الأداة المناسبة، واشرح النتيجة بإيجاز: الأوردرات، القيمة، عدد القطع، الوقت التقديري، وليه الاختيار ده. وبعدها قول إنه لازم يضغط زر تأكيد عشان الترتيب يتطبق. ' +
  'جاوب بالعامية المصرية وباختصار ووضوح، وقدّم مشاكل وحلول مش مجرد أرقام. لو في بيانات ناقصة قول إيه المطلوب. متطلبش بيانات عملاء.';
const T = (name, description, properties, perm) => ({ name, description, parameters: { type: 'OBJECT', properties: properties || {} }, perm });
export const TOOLS = [
  T('overview', 'ملخص الوضع: المخزون، الأوردرات الجاهزة والناقصة، الفروق، الأصناف اللي هتخلص'),
  T('list_orders', 'قايمة أوردرات التحضير المفتوحة', { status: { type: 'STRING', description: 'all أو ready أو short أو late' }, limit: { type: 'NUMBER' } }),
  T('late_ready_plan', 'ترتيب التحضير: الأوردرات المتأخرة الجاهزة الأول (حسب أيام التأخير في الإعدادات) وبعدها باقي الجاهز. بتحفظ اقتراح يتأكد من المدير'),
  T('revenue_plan', 'أقل مجموعة أوردرات جاهزة توصّل لقيمة مبيعات مستهدفة بأقل وقت تحضير. بتحفظ اقتراح يتأكد من المدير', { target_value: { type: 'NUMBER', description: 'قيمة الهدف بالجنيه' } }),
  T('shortage_report', 'الأوردرات الواقفة بسبب نقص المخزون، والأصناف اللي لو وصلت تفك أكبر قيمة'),
  T('find_item', 'استعلام عن صنف بالباركود أو الكود أو الاسم (On Hand والمكان)', { q: { type: 'STRING' } }),
  T('reorder_suggestions', 'أصناف هتخلص قريب وكمية الطلب المقترحة', { limit: { type: 'NUMBER' } }),
  T('sales_summary', 'مبيعات آخر أيام (قيمة وعدد أوردرات يوميا) وأكتر الأصناف مبيعا', { days: { type: 'NUMBER' } }),
  T('courier_summary', 'حالة شحنات J&T ونسبة المرتجع وأهم الأسباب')
];
const CACHED_TOOLS = new Set(['overview', 'list_orders', 'shortage_report', 'reorder_suggestions', 'sales_summary', 'courier_summary']);
/** الأدوات اللي بتقرا بس بتتخزن نتيجتها دقايق قليلة (توفير قراءات D1). أدوات الخطط بتتنفذ دايمًا لأنها بتحفظ اقتراح */
async function exec(env, name, a, ctx) {
  if (!CACHED_TOOLS.has(name)) return exec0(env, name, a, ctx);
  const mins = Number(await cfg(env, 'AI.CacheMinutes', '5')); if (!(mins > 0)) return exec0(env, name, a, ctx);
  return kvCache(env, 'ai:' + name + ':' + JSON.stringify(a || {}), mins * 60000, () => exec0(env, name, a, ctx));
}
async function exec0(env, name, a, ctx) {
  a = a || {};
  switch (name) {
    case 'overview': { const m = await home(env); return { onHand: m.erp, onHandItems: m.erpItems, shopify: m.shopifyAll, itemsWithGap: m.gapES, noLocation: m.noLoc, openOrders: m.orders, ready: m.readyOrders, shortOrders: m.shortOrders, pieces: m.pieces, picked: m.pickedPieces, reorder: m.reorderCount, topGaps: m.gapRows.slice(0, 5) }; }
    case 'list_orders': return listOrders(env, a);
    case 'late_ready_plan': { const r = await latePlan(env); const id = await saveProposal(env, 'late', `أوردرات متأخرة جاهزة ${r.lateReady} ثم باقي الجاهز`, r.orders, ctx.user.username); ctx.proposal = { id, summary: `ترتيب ${r.orders.length} أوردر: المتأخر الجاهز (${r.lateReady}) الأول`, orders: r.orders.length }; return { ...r, orders: undefined, proposalId: id }; }
    case 'revenue_plan': { const r = await revenuePlan(env, a); if (r.error) return r; if (r.orders.length) { const id = await saveProposal(env, 'revenue', `هدف ${r.target}`, r.orders, ctx.user.username); ctx.proposal = { id, summary: `هدف ${r.target}: ${r.count} أوردر بقيمة ${r.achieved}`, orders: r.count }; r.proposalId = id; } return { ...r, orders: undefined }; }
    case 'shortage_report': return shortageReport(env);
    case 'find_item': { const r = await lookup(env, { q: trim(a.q) }); return { total: r.total, matches: (r.matches || []).slice(0, 8), detail: r.detail ? { sku: r.detail.sku, title: r.detail.title, location: r.detail.location, onHand: r.detail.erp, shopify: r.detail.shopify, pendingDemand: r.detail.pendingDemand } : null }; }
    case 'reorder_suggestions': { const r = await reorderRows(env); return { total: r.rows.length, coverDays: r.cover, items: r.rows.slice(0, Math.min(Number(a.limit) || 10, 25)).map(x => ({ sku: x.sku, avail: x.avail, perDay: x.perDay, cover: x.cover, suggest: x.suggest, loc: x.loc })) }; }
    case 'sales_summary': return salesSummary(env, a);
    case 'courier_summary': return courierSummary(env);
    default: return { error: 'أداة غير معروفة' };
  }
}
async function gemini(env, model, body) {
  const res = await (env.fetch || fetch)('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.AI_KEY }, body: JSON.stringify(body) });
  let j = {}; try { j = JSON.parse(await res.text() || '{}'); } catch (e) {} return { status: res.status, j };
}
/** حلقة الأدوات مع إعادة محاولة وموديل بديل لو جيمينى مزدحم (حد زمني ~40 ثانية) */
export async function agent(env, ctx, question, hist) {
  if (!env.AI_KEY) throw err('BAD_INPUT', 'الذكاء الاصطناعي مش متظبط: ضيف السر AI_KEY في Cloudflare.');
  if ((await cfg(env, 'AI.Enabled', 'Yes')).toLowerCase() !== 'yes') throw err('BAD_INPUT', 'الذكاء الاصطناعي متوقف من الإعدادات.');
  const lim = Number(await cfg(env, 'AI.DailyLimit', '60')) || 60, day = dstr(Date.now(), env.TZ), used = (await one(env, 'SELECT n FROM ai_usage WHERE day=?', day) || { n: 0 }).n;
  if (used >= lim) throw err('LIMIT', `وصلت الحد اليومي لأسئلة الذكاء الاصطناعي (${lim}). جرّب بكرة أو زوّد الحد من الإعدادات.`);
  await run(env, 'INSERT INTO ai_usage(day,n) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET n=n+1', day);
  const perms = ctx.perms || [], tools = TOOLS.filter(t => !t.perm || perms.includes(t.perm)).map(({ perm, ...d }) => d), model0 = await cfg(env, 'AI.Model', 'gemini-2.5-flash');
  const contents = []; (hist || []).slice(-3).forEach(h => { contents.push({ role: 'user', parts: [{ text: trim(h.q).slice(0, 300) }] }, { role: 'model', parts: [{ text: trim(h.a).slice(0, 700) }] }); });
  contents.push({ role: 'user', parts: [{ text: trim(question).slice(0, 600) }] });
  const t0 = Date.now(), busyRx = /high demand|overloaded|unavailable|try again|quota|rate/i; const models = [model0, model0.replace(/flash(?!-lite)/, 'flash-lite'), 'gemini-flash-lite-latest'].filter((m, i, a) => a.indexOf(m) === i);
  let lastErr = '', busy = false;
  for (let step = 0; step < 6; step++) {
    let r = null;
    for (const m of models) {
      if (Date.now() - t0 > 40000) break;
      r = await gemini(env, m, { systemInstruction: { parts: [{ text: SYSTEM }] }, contents, tools: [{ functionDeclarations: tools }], generationConfig: { maxOutputTokens: 1400, temperature: 0.3 } });
      if (r.status === 200) { busy = false; break; }
      const em = (r.j.error && r.j.error.message) || ''; lastErr = em || 'HTTP ' + r.status; busy = busyRx.test(em) || r.status === 429 || r.status >= 500;
      if (!busy && !/no longer available|not found|not supported|deprecated/i.test(em)) break;
    }
    if (!r || r.status !== 200) throw err('AI', busy ? 'جيمينى مزدحم دلوقتي عند جوجل. جرّب تاني بعد دقيقة.' : 'AI: ' + lastErr);
    const parts = ((r.j.candidates || [])[0] || {}).content; const ps = (parts && parts.parts) || [], calls = ps.filter(p => p.functionCall);
    if (!calls.length) return ps.map(p => p.text || '').join('').trim() || 'مفيش رد.';
    contents.push({ role: 'model', parts: ps });
    const out = [];
    for (const p of calls) { let res; try { res = await exec(env, p.functionCall.name, p.functionCall.args, ctx); } catch (e) { if (env.DEBUG) console.log('TOOL ERR', e.stack); res = { error: e.message }; } if (env.DEBUG) console.log('TOOL', p.functionCall.name, JSON.stringify(res).slice(0,400)); out.push({ functionResponse: { name: p.functionCall.name, response: { result: res } } }); }
    contents.push({ role: 'user', parts: out });
  }
  return 'مقدرتش أكمل الرد، جرّب سؤال أبسط.';
}
export async function apiAsk(env, a, c) {
  const q = trim(a.q).slice(0, 500); if (!q) throw err('BAD_INPUT', 'اكتب سؤالك');
  const ctx = { user: c.user, perms: c.perms, proposal: null }, ans = await agent(env, ctx, q, Array.isArray(a.hist) ? a.hist : []);
  await audit(env, c.user.username, 'ask', q.slice(0, 80));
  const lim = Number(await cfg(env, 'AI.DailyLimit', '60')) || 60, used = (await one(env, 'SELECT n FROM ai_usage WHERE day=?', dstr(Date.now(), env.TZ)) || { n: 0 }).n;
  return { answer: ans, remaining: Math.max(lim - used, 0), proposal: ctx.proposal && c.perms.includes('ai_apply') ? ctx.proposal : null };
}
