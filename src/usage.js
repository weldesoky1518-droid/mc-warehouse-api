// عدّاد استهلاك D1 اليومي (من Cloudflare GraphQL Analytics). محتاج CF_API_TOKEN (سر) + CF_ACCOUNT_ID في إعدادات الـ Worker.
import { err } from './util.js';
const LIM = { read: 5000000, write: 100000 };
let memo = null;
async function gql(env, query, variables) {
  const r = await fetch('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.CF_API_TOKEN }, body: JSON.stringify({ query, variables }) });
  const j = await r.json().catch(() => null);
  if (!j) throw new Error('رد غير مفهوم من Cloudflare');
  if (j.errors && j.errors.length) throw new Error(String(j.errors[0].message || 'GraphQL error').slice(0, 160));
  return j.data;
}
const resetInfo = () => { const n = new Date(), nx = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1); return { resetAt: nx, hours: Math.round((nx - n.getTime()) / 360000) / 10 }; };
export async function usageMeter(env, a) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return { configured: false, limits: LIM };
  if (!a.fresh && memo && Date.now() - memo.t < 60000) return memo.d;
  const day = new Date().toISOString().slice(0, 10);
  let d;
  try {
    d = (await gql(env, 'query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){d1AnalyticsAdaptiveGroups(limit:100,filter:{date_geq:$d,date_leq:$d}){sum{rowsRead rowsWritten readQueries writeQueries}}}}}', { a: env.CF_ACCOUNT_ID, d: day })).viewer.accounts[0].d1AnalyticsAdaptiveGroups;
  } catch (e) { throw err('ERROR', 'تعذّر قراءة الاستهلاك من Cloudflare: ' + e.message + ' (راجع صلاحية التوكن: Account Analytics Read)'); }
  const s = { read: 0, write: 0, rq: 0, wq: 0 };
  for (const g of d) { s.read += g.sum.rowsRead || 0; s.write += g.sum.rowsWritten || 0; s.rq += g.sum.readQueries || 0; s.wq += g.sum.writeQueries || 0; }
  let top = [];
  try {
    const q = (await gql(env, 'query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){d1QueriesAdaptiveGroups(limit:6,filter:{date_geq:$d,date_leq:$d},orderBy:[sum_rowsRead_DESC]){count sum{rowsRead rowsWritten} dimensions{query}}}}}', { a: env.CF_ACCOUNT_ID, d: day })).viewer.accounts[0].d1QueriesAdaptiveGroups;
    top = q.map(x => ({ query: String(x.dimensions.query || '').replace(/\s+/g, ' ').slice(0, 110), count: x.count, read: x.sum.rowsRead, write: x.sum.rowsWritten }));
  } catch (e) { top = []; }
  const out = { configured: true, day, limits: LIM, read: s.read, write: s.write, readQueries: s.rq, writeQueries: s.wq, readPct: Math.round(s.read * 1000 / LIM.read) / 10, writePct: Math.round(s.write * 1000 / LIM.write) / 10, writeLeft: Math.max(0, LIM.write - s.write), readLeft: Math.max(0, LIM.read - s.read), top, ...resetInfo() };
  memo = { t: Date.now(), d: out }; return out;
}
