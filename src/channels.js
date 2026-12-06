import { trim, cfg, kvGet, kvSet, audit } from './util.js';
import { chatCore } from './customer.js';
import { tgSend } from './telegram.js';

/** تاريخ المحادثة في الذاكرة بس (من غير كتابة في D1): آخر 4 أدوار، 30 دقيقة */
const mem = new Map();
const hist = key => { const h = mem.get(key); return h && Date.now() - h.t < 1800000 ? h.items : []; };
const remember = (key, q, a) => { const items = hist(key).concat([{ q, a }]).slice(-4); mem.set(key, { t: Date.now(), items }); if (mem.size > 2000) mem.clear(); };

/** رد وكيل العملاء لقناة معينة. بيرجّع {answer, handoff} وبيبلّغ المدير على تليجرام لو محتاج موظف */
export async function channelReply(env, channel, key, text) {
  const r = await chatCore(env, { q: text, hist: hist(channel + key) }, channel + ':' + key);
  remember(channel + key, text, r.answer);
  if (r.handoff && env.TG_CHAT && channel !== 'tg-admin') {
    try { await tgSend(env, env.TG_CHAT, `🔔 عميل محتاج موظف (${channel})\nالمرسل: ${key}\nرسالته: ${trim(text).slice(0, 300)}\nرد المساعد: ${trim(r.answer).slice(0, 300)}`); } catch (e) {}
  }
  return r;
}

/* ===== واتساب (Cloud API الرسمي): العميل هو اللي بيبدأ، فالرد جوه نافذة الـ 24 ساعة ===== */
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function validSig(env, raw, header) {
  if (!env.WA_APP_SECRET) return true; // اختياري: لو حطيت WA_APP_SECRET بنتحقق من توقيع ميتا
  try {
    const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.WA_APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return 'sha256=' + hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(raw))) === String(header || '');
  } catch (e) { return false; }
}
export function waVerify(env, url) {
  const q = url.searchParams;
  return q.get('hub.mode') === 'subscribe' && env.WA_VERIFY_TOKEN && q.get('hub.verify_token') === env.WA_VERIFY_TOKEN ? new Response(q.get('hub.challenge') || '', { status: 200 }) : new Response('forbidden', { status: 403 });
}
export async function waSend(env, to, text) {
  if (!env.WA_TOKEN || !env.WA_PHONE_ID) return false;
  try {
    const r = await (env.fetch || fetch)(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.WA_TOKEN }, body: JSON.stringify({ messaging_product: 'whatsapp', to: String(to), type: 'text', text: { body: String(text).slice(0, 3500) } }) });
    return r.ok !== false;
  } catch (e) { await audit(env, 'system', 'whatsapp send error', String(e.message).slice(0, 100)); return false; }
}
export async function waWebhook(env, raw, sig) {
  if (!(await validSig(env, raw, sig))) return;
  if ((await cfg(env, 'Chat.WhatsApp', 'Yes')).toLowerCase() !== 'yes') return;
  let body; try { body = JSON.parse(raw); } catch (e) { return; }
  for (const en of body.entry || []) for (const ch of en.changes || []) for (const m of (ch.value && ch.value.messages) || []) {
    try {
      if (!m.id || await kvGet(env, 'wa_' + m.id)) continue; await kvSet(env, 'wa_' + m.id, '1');
      if (m.type !== 'text' || !m.text) { await waSend(env, m.from, 'أهلًا! ابعتلي سؤالك كتابة وأنا أساعدك.'); continue; }
      const r = await channelReply(env, 'whatsapp', m.from, m.text.body);
      await waSend(env, m.from, r.answer);
    } catch (e) { await audit(env, 'system', 'whatsapp error', String(e.message).slice(0, 120)); }
  }
}
