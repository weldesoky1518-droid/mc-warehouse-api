import { trim, num, normBarcode, err, all, one, run, batch, prep, cfg, audit, kvGet, kvSet, kvDel, chunk, nowMs } from './util.js';
const VERSIONS = ['2025-10', '2026-01', '2026-04', '2025-07'];
export const shopifyConfigured = env => !!(env.SHOPIFY_DOMAIN && (env.SHOPIFY_TOKEN || (env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET)));
/** توكن Shopify: لو فيه SHOPIFY_TOKEN ثابت بنستخدمه، وإلا بنطلب توكن (24 ساعة) بالـ Client ID والـ Secret ونحفظه ونجدده قبل ما ينتهي */
const _tok = { v: '', exp: 0, key: '' };
async function shopifyToken(env, force) {
  if (env.SHOPIFY_TOKEN) return env.SHOPIFY_TOKEN;
  const now = Date.now(), key = domain(env) + '|' + env.SHOPIFY_CLIENT_ID;
  if (_tok.key !== key) { _tok.v = ''; _tok.exp = 0; _tok.key = key; }
  if (!force && _tok.v && _tok.exp - now > 120000) return _tok.v;
  if (!force) { try { const saved = JSON.parse((await kvGet(env, 'shopify_tok')) || 'null'); if (saved && saved.exp - now > 120000) { _tok.v = saved.v; _tok.exp = saved.exp; return saved.v; } } catch (e) {} }
  const res = await (env.fetch || fetch)(`https://${domain(env)}/admin/oauth/access_token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET }).toString() });
  const txt = await res.text(); let j = {}; try { j = JSON.parse(txt); } catch (e) {}
  if (res.status !== 200 || !j.access_token) {
    const why = /shop_not_permitted/.test(txt) ? 'التطبيق والمتجر مش في نفس الـ Organization في Shopify Dev Dashboard (shop_not_permitted).' : /invalid_client|unauthorized/i.test(txt) ? 'الـ Client ID أو الـ Client Secret غلط.' : 'HTTP ' + res.status + ' ' + txt.slice(0, 120).replace(/client_secret=[^&"\s]+/g, 'client_secret=***');
    throw new Error('فشل الحصول على توكن Shopify: ' + why);
  }
  _tok.v = j.access_token; _tok.exp = now + (Number(j.expires_in) || 86399) * 1000;
  try { await kvSet(env, 'shopify_tok', JSON.stringify({ v: _tok.v, exp: _tok.exp })); } catch (e) {}
  return _tok.v;
}
const domain = env => String(env.SHOPIFY_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.myshopify\.com$/, '') + '.myshopify.com';
export async function gql(env, query, variables) {
  if (!shopifyConfigured(env)) throw err('BAD_INPUT', 'Shopify مش متظبط: ضيف SHOPIFY_DOMAIN و SHOPIFY_CLIENT_ID و SHOPIFY_CLIENT_SECRET في أسرار Cloudflare.');
  const cv = await cfg(env, 'ShopifyApiVersion', VERSIONS[0]), vs = [cv, ...VERSIONS.filter(v => v !== cv)];
  let last = '', refreshed = false;
  for (const v of vs) {
    let bad = false;
    for (let a = 0; a < 4; a++) {
      let res = await (env.fetch || fetch)(`https://${domain(env)}/admin/api/${v}/graphql.json`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await shopifyToken(env) }, body: JSON.stringify({ query, variables: variables || {} }) });
      if (res.status === 401 && !env.SHOPIFY_TOKEN && !refreshed) { refreshed = true; res = await (env.fetch || fetch)(`https://${domain(env)}/admin/api/${v}/graphql.json`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await shopifyToken(env, true) }, body: JSON.stringify({ query, variables: variables || {} }) }); }
      const body = await res.text();
      if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, 800 * (a + 1))); continue; }
      if (res.status === 404 || res.status === 406 || (res.status === 400 && /version/i.test(body))) { bad = true; last = 'HTTP ' + res.status; break; }
      if (res.status !== 200) throw new Error('Shopify HTTP ' + res.status + ': ' + body.slice(0, 160));
      const j = JSON.parse(body);
      if (j.errors) { if (JSON.stringify(j.errors).includes('THROTTLED')) { await new Promise(r => setTimeout(r, 1500 * (a + 1))); continue; } throw new Error('Shopify: ' + JSON.stringify(j.errors).slice(0, 260)); }
      if (v !== cv) await run(env, 'INSERT INTO config(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', 'ShopifyApiVersion', v);
      return j.data;
    }
    if (!bad) throw new Error('Shopify: فشل بعد عدة محاولات');
  }
  throw new Error('Shopify رفض كل نسخ الـ API (' + last + '). راجع الدومين والتوكن.');
}

/** ---- مخزون المتغيرات (على تشغيلات؛ بيكمّل بالـ cron) ---- */
export async function syncVariants(env, opts) {
  opts = opts || {};
  const pages = Number(await cfg(env, 'Sync.PagesPerRun', '10')) || 10, state = JSON.parse((await kvGet(env, 'job_inv')) || 'null');
  let st = state && Date.now() - state.t < 6 * 3600000 ? state : null, gen = st ? st.gen : Date.now();
  const doGone = st && st.gone !== undefined ? st.gone : (st ? true : Date.now() - Number(await kvGet(env, 'last_gone') || 0) > 20 * 3600000); // فحص الأصناف المحذوفة مرة كل يوم تقريبًا (بيقرا الجدول كله)
  let cursor = st ? st.cursor : null, count = st ? st.count : 0, page = st ? (st.page || 0) : 0, more = true, n = 0;
  let wr = st ? (st.wr || 0) : 0; // عدد الصفوف اللي اتغيرت فعلاً (علشان نعرف لو محتاجين نربط مخزون Shopify بالأصناف)
  const q = 'query($c:String){ productVariants(first:250, after:$c){ pageInfo{hasNextPage endCursor} nodes{ id sku barcode title inventoryQuantity price product{title productType tags handle} } } }';
  while (more && n < pages) {
    const d = (await gql(env, q, { c: cursor })).productVariants, ids = d.nodes.map(v => trim(v.id) || (trim(v.sku) + '|' + normBarcode(v.barcode)));
    // كتابة الصفوف اللي اتغيّرت بس: لو الصنف زي ما هو الجملة مش بتكتب حاجة (بتوفّر حد الكتابة اليومي في D1)
    // المقارنة في الذاكرة: بنقرا القديم مرة واحدة (قراءة رخيصة) وبنكتب الصنف المتغيّر بس. لو مفيش تغيير = صفر كتابات
    // بنقرا القديم للصفحة دي بس (250 صنف) بدل الجدولين كلهم في كل تشغيلة
    const oldV = new Map(), oldC = new Map(), jb = JSON.stringify(ids);
    const [rv, rc] = await env.DB.batch([prep(env, 'SELECT vid,upc,sku,title,available FROM shopify_variants WHERE vid IN (SELECT value FROM json_each(?))', jb), prep(env, 'SELECT vid,price,ptype,tags,handle FROM catalog WHERE vid IN (SELECT value FROM json_each(?))', jb)]);
    (rv.results || []).forEach(r => oldV.set(r.vid, [r.upc, r.sku, r.title, r.available].map(x => String(x ?? '')).join('\u0001')));
    (rc.results || []).forEach(r => oldC.set(r.vid, [r.price, r.ptype, r.tags, r.handle].map(x => String(x ?? '')).join('\u0001')));
    const stm = d.nodes.flatMap(v => {
      const vid = trim(v.id) || (trim(v.sku) + '|' + normBarcode(v.barcode));
      const upc = normBarcode(v.barcode), sku = trim(v.sku), title = (v.product ? v.product.title : '') + (v.title && v.title !== 'Default Title' ? ' - ' + v.title : ''), av = num(v.inventoryQuantity);
      const out = [], pr = num(v.price), pt = trim(v.product && v.product.productType), tg = ((v.product && v.product.tags) || []).slice(0, 12).join('|'), hd = trim(v.product && v.product.handle);
      if (oldV.get(vid) !== [upc, sku, title, av].map(x => String(x ?? '')).join('\u0001')) out.push(prep(env, `INSERT INTO shopify_variants(vid,upc,sku,title,available,gen) VALUES(?,?,?,?,?,0)
        ON CONFLICT(vid) DO UPDATE SET upc=excluded.upc, sku=excluded.sku, title=excluded.title, available=excluded.available`, vid, upc, sku, title, av));
      if (oldC.get(vid) !== [pr, pt, tg, hd].map(x => String(x ?? '')).join('\u0001')) out.push(prep(env, `INSERT INTO catalog(vid,price,ptype,tags,handle) VALUES(?,?,?,?,?)
        ON CONFLICT(vid) DO UPDATE SET price=excluded.price, ptype=excluded.ptype, tags=excluded.tags, handle=excluded.handle`, vid, pr, pt, tg, hd));
      wr += out.length; return out;
    });
    if (doGone) stm.push(prep(env, 'INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', 'seen:' + gen + ':' + page, JSON.stringify(ids)));
    await batch(env, stm);
    count += d.nodes.length; n++; page++; cursor = d.pageInfo.hasNextPage ? d.pageInfo.endCursor : null; more = !!cursor;
  }
  if (more) { await kvSet(env, 'job_inv', JSON.stringify({ cursor, gen, count, page, wr, gone: doGone, t: st ? st.t : Date.now() })); return { partial: true, rows: count }; }
  // مسح الأصناف اللي اتشالت من Shopify (وأي صفوف قديمة من غير vid): مرة كل يوم تقريبًا لأنه بيقرا الجدول كله
  let gone = [];
  if (doGone) {
    const seen = new Set(); (await all(env, "SELECT v FROM kv WHERE k LIKE ?", 'seen:' + gen + ':%')).forEach(r => { try { JSON.parse(r.v).forEach(x => seen.add(x)); } catch (e) {} });
    gone = (await all(env, 'SELECT id, vid FROM shopify_variants')).filter(r => !r.vid || !seen.has(r.vid)).map(r => r.id);
    if (seen.size >= count * 0.9) for (let i = 0; i < gone.length; i += 90) await env.DB.batch(gone.slice(i, i + 90).map(id => prep(env, 'DELETE FROM shopify_variants WHERE id=?', id)));
    await run(env, "DELETE FROM kv WHERE k LIKE 'seen:%'"); await kvSet(env, 'last_gone', String(Date.now()));
  }
  await kvDel(env, 'job_inv'); await kvSet(env, 'last_sync', new Date().toLocaleString('sv-SE', { timeZone: env.TZ || 'Africa/Cairo' }).slice(0, 16)); await kvSet(env, 'last_inv_sync', String(Date.now()));
  await audit(env, '', 'syncVariants', count + ' variants, removed ' + gone.length);
  return { partial: false, rows: count, changed: wr + gone.length };
}

/** ---- الأوردرات: سحب كامل لآخر N يوم، وبعدها تحديث بالتغييرات فقط ---- */
const ORDER_Q = size => 'query($c:String,$q:String){ orders(first:' + size + ', after:$c, query:$q, sortKey:UPDATED_AT){ pageInfo{hasNextPage endCursor} nodes{ id name createdAt tags cancelledAt displayFinancialStatus paymentGatewayNames currentSubtotalPriceSet{shopMoney{amount}} totalShippingPriceSet{shopMoney{amount}} fulfillments(first:5){ trackingInfo{ number } } lineItems(first:30){ nodes{ sku title variantTitle quantity unfulfilledQuantity variant{ barcode } product{ productType } } } } } }';
const SIZES = [25, 10, 5, 2];
export async function upsertOrders(env, nodes) {
  // كتابة الفروق بس: الأوردر واللاينز ما بيتكتبوش لو ما اتغيروش (حد الكتابة اليومي في D1)
  const st = [], nums = nodes.map(o => String(o.name || '').replace('#', '')), oldO = new Map(), oldL = new Map();
  for (const c of chunk(nums, 80)) {
    const ph = c.map(() => '?').join(',');
    (await all(env, `SELECT num,oid,created,cdate,cancelled,tags,subtotal,shipping,financial,gateways,cod,tracking FROM orders WHERE num IN (${ph})`, ...c)).forEach(r => oldO.set(r.num, r));
    (await all(env, `SELECT num,sku,upc,qty,unful,title,variant,ptype FROM order_lines WHERE num IN (${ph})`, ...c)).forEach(r => { if (!oldL.has(r.num)) oldL.set(r.num, []); oldL.get(r.num).push(r); });
  }
  let pick = false; // هل التغيير يأثر على قايمة التحضير؟ (سطور / كانسل / تاج / تاريخ)
  const sigP = r => [r.created, r.cancelled, r.tags].map(x => String(x === null || x === undefined ? '' : x)).join('\u0001');
  const sigO = r => [r.oid, r.created, r.cdate, r.cancelled, r.tags, r.subtotal, r.shipping, r.financial, r.gateways, r.cod, r.tracking].map(x => String(x === null || x === undefined ? '' : x)).join('\u0001');
  const sigL = l => [l.sku, l.upc, l.qty, l.unful, l.title, l.variant, l.ptype].map(x => String(x === null || x === undefined ? '' : x)).join('\u0001');
  for (const o of nodes) {
    const num_ = String(o.name || '').replace('#', ''), gw = (o.paymentGatewayNames || []).join(', ');
    const cod = /cash on delivery|\bcod\b|الدفع عند|عند الاستلام/i.test(gw) ? 1 : 0;
    const row = { num: num_, oid: String(o.id || '').replace(/\D/g, ''), created: o.createdAt ? Date.parse(o.createdAt) : 0, cdate: o.createdAt ? new Date(o.createdAt).toLocaleDateString('en-CA', { timeZone: env.TZ || 'Africa/Cairo' }) : '', cancelled: o.cancelledAt ? 1 : 0,
      tags: (o.tags || []).join('|'), subtotal: num(o.currentSubtotalPriceSet && o.currentSubtotalPriceSet.shopMoney.amount), shipping: num(o.totalShippingPriceSet && o.totalShippingPriceSet.shopMoney.amount), financial: o.displayFinancialStatus || '', gateways: gw, cod,
      tracking: (o.fulfillments || []).flatMap(f => (f.trackingInfo || []).map(t => trim(t.number))).filter(Boolean).join(',') };
    const oo = oldO.get(num_);
    if (!oo || sigP(oo) !== sigP(row)) pick = true;
    if (!oo || sigO(oo) !== sigO(row)) st.push(prep(env, `INSERT INTO orders(num,oid,created,cdate,cancelled,tags,subtotal,shipping,financial,gateways,cod,tracking) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(num) DO UPDATE SET oid=excluded.oid, created=excluded.created, cdate=excluded.cdate, cancelled=excluded.cancelled, tags=excluded.tags, subtotal=excluded.subtotal, shipping=excluded.shipping, financial=excluded.financial, gateways=excluded.gateways, cod=excluded.cod, tracking=excluded.tracking`,
      row.num, row.oid, row.created, row.cdate, row.cancelled, row.tags, row.subtotal, row.shipping, row.financial, row.gateways, row.cod, row.tracking));
    const lines = o.lineItems.nodes.map(li => ({ sku: trim(li.sku), upc: li.variant ? normBarcode(li.variant.barcode) : '', qty: num(li.quantity), unful: num(li.unfulfilledQuantity), title: li.title || '', variant: li.variantTitle || '', ptype: (li.product && li.product.productType) || '' }));
    if (lines.map(sigL).sort().join('\u0002') !== (oldL.get(num_) || []).map(sigL).sort().join('\u0002')) {
      pick = true;
      st.push(prep(env, 'DELETE FROM order_lines WHERE num=?', num_));
      for (const l of lines) st.push(prep(env, 'INSERT INTO order_lines(num,sku,upc,qty,unful,title,variant,ptype) VALUES(?,?,?,?,?,?,?,?)', num_, l.sku, l.upc, l.qty, l.unful, l.title, l.variant, l.ptype));
    }
  }
  await batch(env, st);
  return { writes: st.length, pick };
}
/** mode: 'full' (آخر N يوم) أو 'inc' (اللي اتغير من آخر مرة). بيرجّع {partial, orders} */
export async function syncOrders(env, mode) {
  const pages = Number(await cfg(env, 'Sync.PagesPerRun', '10')) || 10;
  let job = JSON.parse((await kvGet(env, 'job_ord')) || 'null');
  if (job && Date.now() - job.t > 6 * 3600000) job = null;
  if (!job) {
    const since = await kvGet(env, 'ord_since'), back = Math.max(Number(await cfg(env, 'Picking.DaysBack', '30')) || 0, Number(await cfg(env, 'Reorder.Window', '30')) || 0, 7);
    mode = mode === 'full' || !since ? 'full' : 'inc';
    const from = mode === 'full' ? new Date(Date.now() - back * 86400000) : new Date(Number(since) - 10 * 60000);
    job = { mode, q: (mode === 'full' ? 'created_at:>=' : 'updated_at:>=') + from.toISOString().slice(0, 19) + 'Z', cursor: null, count: 0, size: 0, started: Date.now(), t: Date.now() };
  }
  let more = true, n = 0;
  while (more && n < pages) {
    let d;
    try { d = (await gql(env, ORDER_Q(SIZES[job.size]), { c: job.cursor, q: job.q })).orders; }
    catch (e) { if (/cost|MAX_COST|exceed/i.test(e.message) && job.size < SIZES.length - 1) { job.size++; continue; } throw e; }
    const u = await upsertOrders(env, d.nodes); job.writes = (job.writes || 0) + u.writes; if (u.pick) job.pick = true;
    job.count += d.nodes.length; n++; job.cursor = d.pageInfo.hasNextPage ? d.pageInfo.endCursor : null; more = !!job.cursor;
  }
  if (more) { await kvSet(env, 'job_ord', JSON.stringify(job)); return { partial: true, orders: job.count, mode: job.mode }; }
  await kvDel(env, 'job_ord'); await kvSet(env, 'ord_since', String(job.started)); await kvSet(env, 'last_ord_sync', String(Date.now()));
  if (job.mode === 'full' || job.writes) await audit(env, '', 'syncOrders', job.mode + ' ' + job.count + ' | كتابات ' + (job.writes || 0)); // مفيش سجل لو مفيش تغيير
  return { partial: false, orders: job.count, mode: job.mode, changed: job.count, writes: job.writes || 0, pick: job.mode === 'full' || !!job.pick };
}
export async function shopifyStatus(env) {
  const j = JSON.parse((await kvGet(env, 'job_inv')) || 'null');
  return { configured: shopifyConfigured(env), running: !!j, count: j ? j.count : 0, last: (await kvGet(env, 'last_sync')) || '' };
}
/** Webhook من Shopify: أوردر اتغيّر → نحدّثه فورا */
export async function handleOrderWebhook(env, node) {
  // الـ webhook بيبعت REST payload؛ بنكتفي بتعليم إن في تغيير ونخلي الـ cron يسحب الفرق في أقرب دقيقة
  await kvSet(env, 'ord_dirty', '1');
}
