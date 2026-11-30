import { all, one, cfg, kvGet, kvSet, audit } from './util.js';
import { agent } from './ai.js';
import { tgSend } from './telegram.js';

const chats = async env => [...new Set([String(env.TG_CHAT || '')].concat((await cfg(env, 'Telegram.AllowedChats', '')).split(',').map(x => x.trim())).filter(Boolean))];
const cairo = t => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', hour12: false }).format(new Date(t)); return parseInt(p, 10) % 24; };

/** تقرير الصبح: بيتبعت مرة في اليوم عند ساعة AI.ReportHour (القاهرة) */
export async function dailyReport(env, force) {
  if (!env.TG_TOKEN || (await cfg(env, 'AI.Enabled', 'Yes')) !== 'Yes') return false;
  const hour = Number(await cfg(env, 'AI.ReportHour', '9')), today = new Date().toISOString().slice(0, 10);
  if (!force && (cairo(Date.now()) !== hour || (await kvGet(env, 'last_report')) === today)) return false;
  await kvSet(env, 'last_report', today);
  const ctx = { user: { username: 'telegram' }, perms: ['ask'], proposal: null };
  let txt; try { txt = await agent(env, ctx, 'اعمل تقرير الصبح: الوضع الحالي، أهم 3 أولويات النهارده، المشاكل وحلها. باختصار.', []); } catch (e) { await audit(env, 'system', 'report error', e.message); return false; }
  for (const c of await chats(env)) await tgSend(env, c, '☀️ تقرير الصبح\n' + txt);
  return true;
}
/** تنبيه لو الأوردرات اللي فيها نقص زادت 5 أو أكتر من آخر مرة */
export async function shortAlert(env) {
  if (!env.TG_TOKEN || (await cfg(env, 'Telegram.Alerts', 'Yes')) !== 'Yes') return false;
  const n = (await one(env, 'SELECT COUNT(DISTINCT num) n FROM picking WHERE done=0 AND ready=0')).n, prev = kvGetNum(await kvGet(env, 'last_short'));
  await kvSet(env, 'last_short', n);
  if (prev !== null && n - prev >= 5) { for (const c of await chats(env)) await tgSend(env, c, `⚠️ الأوردرات اللي فيها نقص زادت: من ${prev} لـ ${n}`); return true; }
  return false;
}
const kvGetNum = v => (v === null || v === '' ? null : Number(v));
