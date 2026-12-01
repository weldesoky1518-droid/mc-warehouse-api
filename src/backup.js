import { trim, all, cfg, kvGet, kvSet, dstr, audit } from './util.js';

/** نسخة احتياطية يومية على Google Sheet عن طريق Apps Script (مجاني). مفيش بيانات عملاء في الجداول دي. */
const SETS = [
  ['products', 'SELECT upc,sku,title,category,erp_qty,location FROM products WHERE in_erp=1'],
  ['orders', "SELECT num,cdate,cancelled,subtotal,shipping,financial,cod,tracking,tags FROM orders WHERE cdate>=?"],
  ['order_lines', "SELECT l.num,l.sku,l.title,l.variant,l.qty,l.unful FROM order_lines l JOIN orders o ON o.num=l.num WHERE o.cdate>=?"],
  ['courier', 'SELECT waybill,status,type,num,account,cod,pieces,attempts,reason,signed,returned_in FROM courier'],
  ['returns_scan', 'SELECT sid,upc,t,user,num,match,awb,putaway,location FROM returns_scan']
];

export async function backupNow(env) {
  if (!env.BACKUP_URL || !env.BACKUP_TOKEN) throw Object.assign(new Error('النسخ الاحتياطي مش متظبط: ضيف السرّين BACKUP_URL و BACKUP_TOKEN في Cloudflare.'), { apiCode: 'BAD_INPUT' });
  const f = env.fetch || fetch, days = Number(await cfg(env, 'Backup.Days', '60')) || 60, from = dstr(Date.now() - days * 864e5, env.TZ).slice(0, 10), out = {};
  for (const [name, sql] of SETS) {
    const rows = await all(env, sql, ...(sql.includes('?') ? [from] : [])), header = rows.length ? Object.keys(rows[0]) : [];
    const data = rows.map(r => header.map(k => r[k] === null || r[k] === undefined ? '' : r[k]));
    for (let i = 0, first = true; first || i < data.length; i += 1500, first = false) {
      const res = await f(env.BACKUP_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: env.BACKUP_TOKEN, sheet: name, header, rows: data.slice(i, i + 1500), start: i === 0 }) });
      const t = trim(await res.text()); if (!/^ok/.test(t)) throw new Error('النسخ الاحتياطي فشل في ' + name + ': ' + t.slice(0, 80));
    }
    out[name] = data.length;
  }
  await kvSet(env, 'last_backup', dstr(Date.now(), env.TZ).slice(0, 10)); await audit(env, 'cron', 'backup', JSON.stringify(out));
  return out;
}

/** من الـ cron: مرة في اليوم بعد ساعة Backup.Hour (توقيت القاهرة) */
export async function dailyBackup(env) {
  if (!env.BACKUP_URL || (await cfg(env, 'Backup.Enabled', 'Yes')).toLowerCase() !== 'yes') return null;
  const today = dstr(Date.now(), env.TZ).slice(0, 10), hour = Number(new Date().toLocaleString('en-GB', { timeZone: env.TZ || 'Africa/Cairo', hour: '2-digit', hour12: false })) || 0;
  if (hour < (Number(await cfg(env, 'Backup.Hour', '4')) || 4) || (await kvGet(env, 'last_backup')) === today) return null;
  await kvSet(env, 'last_backup', today); // قبل التنفيذ: عشان لو فشل ما يتكررش كل 5 دقايق
  return backupNow(env);
}
