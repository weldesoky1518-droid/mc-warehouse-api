// أدوات الأمان: مقارنة ثابتة الزمن، سياسة كلمة السر، حد المحاولات لكل IP، CORS وheaders، توقيع ويب هوك شوبيفاي
import { trim } from './util.js';
const enc = new TextEncoder();
export function ctEq(a, b) {
  a = String(a ?? ''); b = String(b ?? ''); let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const COMMON = new Set(['12345678', '123456789', '1234567890', '87654321', '11111111', '00000000', 'password', 'password1', 'qwertyui', 'qwerty123', 'admin123', 'admin1234', 'iloveyou', '12341234', 'abcd1234', '1q2w3e4r']);
export const pwMin = env => Math.max(4, Number(env && env.PW_MIN) || 8);
/** بيرجّع نص الخطأ بالعربي أو '' لو الكلمة مقبولة */
export function pwProblem(env, pw, username) {
  const p = String(pw ?? ''), min = pwMin(env);
  if (p.length < min) return `كلمة السر لازم ${min} حروف أو أرقام على الأقل`;
  if (p.length > 72) return 'كلمة السر طويلة جدًا (72 حرف بحد أقصى)';
  if (min >= 8) {
    if (COMMON.has(p.toLowerCase())) return 'كلمة السر دي شائعة ومتخمّنة بسهولة، اختار غيرها';
    if (/^(.)\1+$/.test(p)) return 'كلمة السر مينفعش تكون حرف واحد متكرر';
    if (username && p.toLowerCase() === String(username).toLowerCase()) return 'كلمة السر مينفعش تكون زي اسم المستخدم';
    if (/^\d+$/.test(p) && new Set(p).size < 4) return 'كلمة السر ضعيفة، استخدم حروف وأرقام متنوعة';
  }
  return '';
}
// حد المحاولات الفاشلة لكل IP (في ذاكرة الـ isolate: كافي كطبقة إضافية فوق قفل الحساب)
const fails = new Map();
const WINDOW = 15 * 60000, MAXF = 25;
export function ipBlocked(ip) { const r = fails.get(ip); if (!r) return false; if (Date.now() - r.t > WINDOW) { fails.delete(ip); return false; } return r.n >= MAXF; }
export function ipFail(ip) { const r = fails.get(ip); if (!r || Date.now() - r.t > WINDOW) fails.set(ip, { n: 1, t: Date.now() }); else r.n++; if (fails.size > 5000) fails.clear(); return fails.get(ip).n; }
export const ipOk = ip => fails.delete(ip);
export const clientIp = req => req.headers.get('CF-Connecting-IP') || (req.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'unknown';
// مسارات عامة لازم تفتح من أي مكان (الشات من الموقع، وويب هوكس من خدمات خارجية)
const OPEN_PATHS = ['/chat', '/wa-webhook', '/shopify-webhook'];
export function corsFor(env, request, path) {
  const h = { 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin' };
  const allow = String(env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  if (OPEN_PATHS.includes(path) || !allow.length) h['Access-Control-Allow-Origin'] = '*';
  else if (allow.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
export function secHeaders(path) {
  const h = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cross-Origin-Resource-Policy': 'cross-origin' };
  if (path !== '/setup') { h['Cache-Control'] = 'no-store'; h['Content-Security-Policy'] = "default-src 'none'; frame-ancestors 'none'"; }
  else h['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";
  return h;
}
export function finalize(env, request, path, resp) {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries({ ...corsFor(env, request, path), ...secHeaders(path) })) r.headers.set(k, v);
  return r;
}
/** توقيع ويب هوك شوبيفاي (X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(body, secret))) */
export async function shopifySigOk(env, raw, sig) {
  const secret = env.SHOPIFY_WEBHOOK_SECRET; if (!secret) return true; // لو مفيش سر متظبط بنقبل (متوافق مع الوضع القديم)
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(raw))); let s = ''; mac.forEach(b => s += String.fromCharCode(b));
  return ctEq(btoa(s), trim(sig));
}
export const MAX_BODY = 6 * 1024 * 1024;
