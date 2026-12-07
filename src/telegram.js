import { trim, all, one, run, cfg, kvGet, kvSet, audit, err } from './util.js';
import { home, reorderRows } from './data.js';
import { agent } from './ai.js';
import { lostMoney } from './money.js';
import { userPerms } from './auth.js';
import { channelReply } from './channels.js';
import { ctEq } from './security.js';
const HELP = 'الأوامر:\n/today ملخص النهارده\n/orders حالة الأوردرات\n/low الأصناف اللي هتخلص\n/plan أعمل إيه دلوقتي؟\n/money الفلوس الضايعة\n/id رقم الشات\nأو اكتب أي سؤال عادي.';
export async function tgSend(env, chat, text) {
  if (!env.TG_TOKEN) return false;
  try { const r = await (env.fetch || fetch)(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: String(chat), text: String(text).slice(0, 4000) }) }); return r.status === 200; }
  catch (e) { await audit(env, 'system', 'telegram error', String(e.message).replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, 'bot***')); return false; }
}
async function allowed(env, chat) { const ok = [String(env.TG_CHAT || '')].concat((await cfg(env, 'Telegram.AllowedChats', '')).split(',').map(trim)); return !!chat && ok.includes(String(chat)); }
async function answer(env, text, chat) {
  const cmd = (text.split(/\s+/)[0] || '').toLowerCase().replace(/@\w+$/, '');
  if (cmd === '/id') return 'رقم الشات: ' + chat;
  if (cmd === '/help' || cmd === '/start' || !text) return HELP;
  if (cmd === '/today') { const m = await home(env); return `ملخص اليوم\nOn Hand: ${m.erp} قطعة (${m.erpItems} صنف)\nShopify: ${m.shopifyAll} قطعة\nأوردرات للتحضير: ${m.orders} (جاهزة ${m.readyOrders}، فيها نقص ${m.shortOrders})\nأصناف فيها فرق: ${m.gapES}\nبدون مكان: ${m.noLoc}`; }
  if (cmd === '/money') { const m = await lostMoney(env); return `الفلوس الضايعة: ${m.total} جنيه\nمرتجعات ما وصلتش: ${m.returns.notReceivedCount} شحنة (${m.returns.notReceivedValue} جنيه)\nاستلام ناقص: ${m.returns.partialCount} شحنة (${m.returns.partialValue} جنيه)\nأوردرات واقفة لنقص: ${m.shortage.orders} (${m.shortage.value} جنيه)`; }
  if (cmd === '/orders') { const m = await home(env); return `أوردرات للتحضير: ${m.orders}\nجاهزة كلها: ${m.readyOrders}\nفيها نقص: ${m.shortOrders}\nالقطع: ${m.pieces} (اتجهز ${m.pickedPieces})`; }
  if (cmd === '/low') { const r = (await reorderRows(env)).rows.slice(0, 10); return r.length ? 'هيخلص قريب:\n' + r.map(x => `${x.sku} — متاح ${x.avail}، يكفي ${x.cover} يوم، اطلب ${x.suggest}`).join('\n') : 'مفيش أصناف قربت تخلص.'; }
  const q = cmd === '/plan' ? 'أعمل إيه دلوقتي؟ رتّب لي أهم 3 أولويات للنهارده مع حل محدد لكل مشكلة.' : text;
  const ctx = { user: { username: 'telegram' }, perms: ['ask'], proposal: null };   // تليجرام للقراءة والسؤال فقط (التأكيد من التطبيق)
  try { const a = await agent(env, ctx, q, []); return ctx.proposal ? a + '\n\n(الاقتراح محفوظ. أكّده من التطبيق في تاب اسأل أو قايمة التحضير)' : a; } catch (e) { return 'حصلت مشكلة في الذكاء الاصطناعي: ' + e.message; }
}
export async function tgWebhook(env, upd) {
  try {
    if (await kvGet(env, 'tgu_' + upd.update_id)) return; await kvSet(env, 'tgu_' + upd.update_id, '1');
    const msg = upd.message || upd.edited_message; if (!msg || !msg.chat) return; const chat = msg.chat.id, text = trim(msg.text || '');
    if (/^\/(id|start)\b/i.test(text) && !(await allowed(env, chat))) { await tgSend(env, chat, 'رقم الشات بتاعك: ' + chat + '\nادّيه لمدير المخزن عشان يضيفك.'); return; }
    const isAdmin = await allowed(env, chat), isC = /^\/c(@\w+)?(\s|$)/i.test(text);
    // المدير يجرّب المساعد بـ /c سؤالك. والعملاء (لو Chat.TelegramPublic = Yes) بيكلموه عادي.
    if (isC || (!isAdmin && (await cfg(env, 'Chat.TelegramPublic', 'No')).toLowerCase() === 'yes')) {
      const q = trim(text.replace(/^\/c(@\w+)?/i, '')) || (isC ? '' : text);
      if (!q || /^\/(start|help)\b/i.test(text)) { await tgSend(env, chat, isC ? 'اكتب سؤالك بعد /c، مثال:\n/c عايز تيشيرت بولو قطن أسود مقاس L' : 'أهلًا! اسألني عن المنتجات أو عن أوردرك (اكتب رقم الأوردر).'); return; }
      const r = await channelReply(env, isAdmin ? 'tg-admin' : 'telegram', String(chat), q); await tgSend(env, chat, r.answer); return;
    }
    if (!isAdmin) return;
    if (!/^\/(help|start|today|orders|low|id|money)\b/i.test(text)) await tgSend(env, chat, '⏳ ثواني، بجهز الرد...');
    await tgSend(env, chat, await answer(env, text, chat));
  } catch (e) {
    await audit(env, 'system', 'tg webhook error', e.message);
    try { const ch = (upd.message || upd.edited_message || {}).chat; if (ch && await allowed(env, ch.id)) await tgSend(env, ch.id, 'حصل خطأ: ' + String(e.message).slice(0, 300)); } catch (x) {}
  }
}
/** تسجيل الـ webhook (مرة واحدة): POST /tg-setup {key: SETUP_KEY} */
export async function tgSetup(env, body, origin) {
  if (!env.SETUP_KEY || !ctEq(body.key, env.SETUP_KEY)) throw err('FORBIDDEN', 'مفتاح الإعداد غلط');
  if (!env.TG_TOKEN || !env.TG_HOOK) throw err('BAD_INPUT', 'ضيف TG_TOKEN و TG_HOOK في الأسرار الأول.');
  const r = await (env.fetch || fetch)(`https://api.telegram.org/bot${env.TG_TOKEN}/setWebhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `${origin}/tg/${env.TG_HOOK}`, drop_pending_updates: true }) });
  return { status: r.status };
}
