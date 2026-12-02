import { trim, err, all, one, run, cfg, audit, batch, prep } from './util.js';
export const PERMS = {
  home: 'الرئيسية', lookup: 'الاستعلام عن صنف', receiving: 'مسح الاستلام', receiving_approve: 'اعتماد الاستلام', returns: 'مسح المرتجعات',
  putaway: 'توزيع المرتجعات', picking: 'قايمة التحضير', hold: 'إيقاف/إرجاع الأوردرات', exceptions: 'الاستثناءات', dashboard: 'الداشبورد',
  adjust: 'التسويات', adjust_approve: 'اعتماد التسويات', performance: 'الأداء والسرعة', courier: 'الشحن (J&T)', count: 'الجرد', handover: 'تسليم الشحنات للكوريير',
  compare: 'مقارنة الأصناف', sync: 'تحديث البيانات', ask: 'الذكاء الاصطناعي', import: 'رفع الملفات', config: 'الإعدادات والأماكن', ai_apply: 'تأكيد قرارات الذكاء الاصطناعي', users: 'المستخدمين'
};
export const DEFAULT_ROLES = [
  ['admin', '*', 'كل الصلاحيات'],
  ['supervisor', 'home,lookup,receiving,receiving_approve,returns,putaway,picking,hold,exceptions,dashboard,sync,adjust,adjust_approve,performance,courier,count,handover,compare,ask', 'مشرف مخزن'],
  ['receiving', 'home,lookup,receiving', 'استلام'], ['picking', 'home,lookup,picking,hold', 'تحضير'],
  ['returns', 'home,lookup,returns,putaway', 'مرتجعات'], ['viewer', 'home,lookup,dashboard', 'مشاهدة فقط']
];
const enc = new TextEncoder();
const b64 = buf => { let s = ''; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s); };
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
export const hashPin = async (pin, salt) => b64(await crypto.subtle.digest('SHA-256', enc.encode(salt + ':' + pin)));
async function hmac(env, txt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET || 'dev-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(txt)));
}
const validPin = p => /^\d{4,8}$/.test(String(p));
const normUser = s => trim(s).toLowerCase();
export async function seedRoles(env) {
  const have = new Set((await all(env, 'SELECT role FROM roles')).map(r => r.role));
  await batch(env, DEFAULT_ROLES.filter(r => !have.has(r[0])).map(r => prep(env, 'INSERT INTO roles(role,perms,note) VALUES(?,?,?)', r[0], r[1], r[2])));
}
export async function userPerms(env, u) {
  const r = await one(env, 'SELECT perms FROM roles WHERE role=?', trim(u.role).toLowerCase());
  const list = ((r ? r.perms : '') + ',' + (u.extra || '')).split(/[,;\s]+/).filter(Boolean);
  if (list.includes('*')) return Object.keys(PERMS);
  return [...new Set(list.filter(p => PERMS[p]))];
}
export const publicUser = async (env, u) => ({ username: u.username, name: u.name, role: u.role, perms: await userPerms(env, u), lang: u.lang || 'ar' });
async function makeToken(env, u) {
  const hours = Number(await cfg(env, 'Auth.SessionHours', '24')) || 24, exp = Date.now() + hours * 3600000;
  const body = [u.username, exp, String(u.pin_hash).slice(0, 8).replace(/[^A-Za-z0-9]/g, 'x')].join('.');
  return { token: body + '.' + await hmac(env, body), exp };
}
export async function verifyToken(env, token) {
  const p = String(token || '').split('.'); if (p.length !== 4) throw err('AUTH', 'سجّل دخول تاني');
  const body = p.slice(0, 3).join('.');
  if (await hmac(env, body) !== p[3]) throw err('AUTH', 'سجّل دخول تاني');
  if (Number(p[1]) < Date.now()) throw err('AUTH', 'الجلسة انتهت، سجّل دخول تاني');
  const u = await one(env, 'SELECT * FROM users WHERE username=?', p[0]);
  if (!u || !u.active || String(u.pin_hash).slice(0, 8).replace(/[^A-Za-z0-9]/g, 'x') !== p[2]) throw err('AUTH', 'سجّل دخول تاني');
  return u;
}
export async function login(env, a) {
  const un = normUser(a.username), u = await one(env, 'SELECT * FROM users WHERE username=?', un);
  if (!u || !u.active) throw err('BAD_LOGIN', 'اسم المستخدم أو الـ PIN غلط');
  if (u.locked_until > Date.now()) throw err('LOCKED', 'الحساب مقفول مؤقتا، جرّب بعد شوية');
  if (await hashPin(String(a.pin || ''), u.salt) !== u.pin_hash) {
    const f = (u.failed || 0) + 1, lock = f >= 5 ? Date.now() + 10 * 60000 : 0;
    await run(env, 'UPDATE users SET failed=?, locked_until=? WHERE username=?', lock ? 0 : f, lock, un);
    throw err('BAD_LOGIN', 'اسم المستخدم أو الـ PIN غلط');
  }
  try { await run(env, 'UPDATE users SET failed=0, locked_until=0, last_login=? WHERE username=?', Date.now(), un); } catch (e) { /* مش حرج: الدخول لازم يشتغل حتى لو حد الكتابة خلص */ }
  const t = await makeToken(env, u);
  await audit(env, un, 'login', '');
  return { token: t.token, exp: t.exp, user: await publicUser(env, u) };
}
export async function saveUser(env, a) {
  a = { ...a, pin: a.pin !== undefined && a.pin !== '' ? a.pin : a.newPin }; // التطبيق بيبعت newPin
  const un = normUser(a.username); if (!/^[a-z0-9_\-]{2,24}$/.test(un)) throw err('BAD_INPUT', 'اسم المستخدم إنجليزي صغير وأرقام (2-24)');
  const old = await one(env, 'SELECT * FROM users WHERE username=?', un);
  if (!old && !validPin(a.pin)) throw err('BAD_INPUT', 'الـ PIN من 4 لـ 8 أرقام');
  if (a.pin && !validPin(a.pin)) throw err('BAD_INPUT', 'الـ PIN من 4 لـ 8 أرقام');
  const salt = old ? old.salt : crypto.randomUUID().replace(/-/g, ''), ph = a.pin ? await hashPin(String(a.pin), salt) : old.pin_hash;
  await run(env, `INSERT INTO users(username,name,role,extra,active,pin_hash,salt) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(username) DO UPDATE SET name=excluded.name, role=excluded.role, extra=excluded.extra, active=excluded.active, pin_hash=excluded.pin_hash`,
    un, trim(a.name) || un, trim(a.role) || 'viewer', trim(a.extra), a.active === false ? 0 : 1, ph, salt);
  return { username: un };
}
export async function changePin(env, a, c) {
  if (!validPin(a.newPin)) throw err('BAD_INPUT', 'الـ PIN الجديد من 4 لـ 8 أرقام');
  if (await hashPin(String(a.oldPin || ''), c.user.salt) !== c.user.pin_hash) throw err('BAD_LOGIN', 'الـ PIN الحالي غلط');
  await run(env, 'UPDATE users SET pin_hash=? WHERE username=?', await hashPin(String(a.newPin), c.user.salt), c.user.username);
  return {};
}
