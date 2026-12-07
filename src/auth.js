import { trim, err, all, one, run, cfg, audit, batch, prep } from './util.js';
import { ctEq, pwProblem, ipBlocked, ipFail, ipOk } from './security.js';
import { tgSend } from './telegram.js';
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
export const hashPin = async (pin, salt) => b64(await crypto.subtle.digest('SHA-256', enc.encode(salt + ':' + pin)));   // القديم (للمستخدمين اللي لسه ما غيّروش)
/** الجديد: PBKDF2 بملح لكل مستخدم + فلفل سري من الوركر */
export async function hashPw(env, pw, salt, iter) {
  iter = iter || Number(env.PBKDF2_ITER) || 15000;
  const key = await crypto.subtle.importKey('raw', enc.encode(String(pw)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt + ':' + (env.SESSION_SECRET || 'dev-secret')), iterations: iter }, key, 256);
  return 'p2$' + iter + '$' + b64(bits);
}
async function pwOk(env, pw, u) {
  const h = String(u.pin_hash || '');
  if (h.startsWith('p2$')) return ctEq(await hashPw(env, pw, u.salt, Number(h.split('$')[1]) || 15000), h);
  return ctEq(await hashPin(String(pw), u.salt), h);
}
const sv = async (env, u) => (await hmac(env, 'sv:' + u.pin_hash)).slice(0, 12);   // بصمة الجلسة: بتتغيّر لما كلمة السر تتغيّر
async function hmac(env, txt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET || 'dev-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(txt)));
}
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
  const body = [u.username, exp, await sv(env, u)].join('.');
  return { token: body + '.' + await hmac(env, body), exp };
}
export async function verifyToken(env, token) {
  const p = String(token || '').split('.'); if (p.length !== 4) throw err('AUTH', 'سجّل دخول تاني');
  const body = p.slice(0, 3).join('.');
  if (!ctEq(await hmac(env, body), p[3])) throw err('AUTH', 'سجّل دخول تاني');
  if (Number(p[1]) < Date.now()) throw err('AUTH', 'الجلسة انتهت، سجّل دخول تاني');
  const u = await one(env, 'SELECT * FROM users WHERE username=?', p[0]);
  if (!u || !u.active || !ctEq(await sv(env, u), p[2])) throw err('AUTH', 'سجّل دخول تاني');
  return u;
}
export async function login(env, a) {
  const ip = String(a.__ip || 'unknown');
  if (ipBlocked(ip)) throw err('LOCKED', 'محاولات كتير غلط من نفس الجهاز، جرّب بعد 15 دقيقة');
  const un = normUser(a.username).slice(0, 40), u = await one(env, 'SELECT * FROM users WHERE username=?', un);
  const bad = async () => {
    const n = ipFail(ip); try { await audit(env, un || '?', 'login_fail', ip); } catch (e) { }
    if (n === 25) { try { if (env.TG_CHAT) await tgSend(env, env.TG_CHAT, '⚠ محاولات دخول فاشلة كتيرة من جهاز واحد (' + ip + ')'); } catch (e) { } }
    throw err('BAD_LOGIN', 'اسم المستخدم أو كلمة السر غلط');
  };
  if (!u || !u.active) { await hashPw(env, 'x', 'dummy'); return bad(); }   // نفس زمن الحساب الحقيقي تقريبًا
  if (u.locked_until > Date.now()) throw err('LOCKED', 'الحساب مقفول مؤقتا، جرّب بعد شوية');
  if (!(await pwOk(env, String(a.pin ?? a.password ?? '').slice(0, 200), u))) {
    const f = (u.failed || 0) + 1, lock = f >= 5 ? Date.now() + 10 * 60000 : 0;
    try { await run(env, 'UPDATE users SET failed=?, locked_until=? WHERE username=?', lock ? 0 : f, lock, un); } catch (e) { }
    if (lock) { try { if (env.TG_CHAT) await tgSend(env, env.TG_CHAT, '🔒 اتقفل حساب ' + un + ' 10 دقايق بعد محاولات دخول غلط'); } catch (e) { } }
    return bad();
  }
  ipOk(ip);
  try { await run(env, 'UPDATE users SET failed=0, locked_until=0, last_login=? WHERE username=? AND (failed<>0 OR locked_until<>0 OR last_login<?)', Date.now(), un, Date.now() - 3600000); } catch (e) { /* مش حرج */ }
  const t = await makeToken(env, u);
  try { await audit(env, un, 'login', ip); } catch (e) { }
  return { token: t.token, exp: t.exp, mustChange: !(u.pw_v >= 2), user: await publicUser(env, u) };
}
export async function saveUser(env, a) {
  a = { ...a, pin: a.pin !== undefined && a.pin !== '' ? a.pin : a.newPin }; // التطبيق بيبعت newPin
  const un = normUser(a.username); if (!/^[a-z0-9_\-]{2,24}$/.test(un)) throw err('BAD_INPUT', 'اسم المستخدم إنجليزي صغير وأرقام (2-24)');
  const old = await one(env, 'SELECT * FROM users WHERE username=?', un);
  if (!old && !a.pin) throw err('BAD_INPUT', 'اكتب كلمة سر للمستخدم الجديد');
  if (a.pin) { const pr = pwProblem(env, a.pin, un); if (pr) throw err('BAD_INPUT', pr); }
  const salt = old ? old.salt : crypto.randomUUID().replace(/-/g, ''), ph = a.pin ? await hashPw(env, String(a.pin), salt) : old.pin_hash, pv = a.pin ? 2 : (old ? old.pw_v || 0 : 0);
  await run(env, `INSERT INTO users(username,name,role,extra,active,pin_hash,salt,pw_v) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(username) DO UPDATE SET name=excluded.name, role=excluded.role, extra=excluded.extra, active=excluded.active, pin_hash=excluded.pin_hash, pw_v=excluded.pw_v`,
    un, trim(a.name).slice(0, 60) || un, trim(a.role).slice(0, 30) || 'viewer', trim(a.extra).slice(0, 300), a.active === false ? 0 : 1, ph, salt, pv);
  return { username: un };
}
export async function changePin(env, a, c) {
  const pr = pwProblem(env, a.newPin, c.user.username); if (pr) throw err('BAD_INPUT', pr);
  if (!(await pwOk(env, String(a.oldPin ?? ''), c.user))) throw err('BAD_LOGIN', 'كلمة السر الحالية غلط');
  if (String(a.oldPin) === String(a.newPin)) throw err('BAD_INPUT', 'اختار كلمة سر مختلفة عن الحالية');
  await run(env, 'UPDATE users SET pin_hash=?, pw_v=2 WHERE username=?', await hashPw(env, String(a.newPin), c.user.salt), c.user.username);
  return {};
}
