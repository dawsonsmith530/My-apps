// FORM accounts: sign in and keep a cloud copy of each person's data in Workers KV.
// Keys: u:<name> = login record, d:<name> = that person's app data, cfg:secret = token signing key.
const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = n => b64(crypto.getRandomValues(new Uint8Array(n)));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const NAME = /^[a-z0-9._-]{3,24}$/;
const MAX = 5 * 1024 * 1024;

async function hashPass(pass, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 256));
}
async function secret(env) {
  let s = await env.FORM_KV.get('cfg:secret');
  if (!s) { s = rand(32); await env.FORM_KV.put('cfg:secret', s); }
  return crypto.subtle.importKey('raw', enc.encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function makeToken(env, user) {
  const body = `${user}.${Date.now() + 365 * 864e5}`;
  return `${body}.${b64(await crypto.subtle.sign('HMAC', await secret(env), enc.encode(body)))}`;
}
async function checkToken(env, req) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const [user, exp, sig] = t.split('.');
  if (!user || !exp || !sig || +exp < Date.now()) return null;
  const want = b64(await crypto.subtle.sign('HMAC', await secret(env), enc.encode(`${user}.${exp}`)));
  return want === sig ? user : null;
}
// Walmart's official Affiliate API (walmart.io). Keys live in Cloudflare secrets: WALMART_CONSUMER_ID, WALMART_KEY_VERSION, WALMART_PRIVATE_KEY (PKCS#8 PEM).
// Each request is signed with SHA256withRSA over "consumerId\ntimestamp\nkeyVersion\n" (header names sorted); a signature is good for 180 s.
const WM_API = 'https://developer.api.walmart.com/api-proxy/service/affil/product/v2/';
let wmKey = null;
async function wmHeaders(env) {
  if (!wmKey) {
    const pem = String(env.WALMART_PRIVATE_KEY).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
    wmKey = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  }
  const id = String(env.WALMART_CONSUMER_ID).trim(), ver = String(env.WALMART_KEY_VERSION || '1').trim(), ts = String(Date.now());
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', wmKey, enc.encode(`${id}\n${ts}\n${ver}\n`));
  return { 'WM_CONSUMER.ID': id, 'WM_CONSUMER.INTIMESTAMP': ts, 'WM_SEC.KEY_VERSION': ver, 'WM_SEC.AUTH_SIGNATURE': btoa(String.fromCharCode(...new Uint8Array(sig))), accept: 'application/json' };
}
// package size from the product name or size field, e.g. "16 oz", "2 lb", "18 Count", "64 fl oz", "1 gal"
function wmSize(s) {
  s = String(s || '').toLowerCase();
  let m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(fl\.?\s*oz|fluid ounces?)\b/); if (m) return { per: Math.round(+m[1] * 29.5735), u: 'mL' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(oz|ounces?)\b/); if (m) return { per: Math.round(+m[1] * 28.3495), u: 'g' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(lbs?|pounds?)\b/); if (m) return { per: Math.round(+m[1] * 453.592), u: 'g' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(kg)\b/); if (m) return { per: Math.round(+m[1] * 1000), u: 'g' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(g|grams?)\b/); if (m) return { per: +m[1], u: 'g' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(gal|gallons?)\b/); if (m) return { per: Math.round(+m[1] * 3785.41), u: 'mL' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(qt|quarts?)\b/); if (m) return { per: Math.round(+m[1] * 946.353), u: 'mL' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(pt|pints?)\b/); if (m) return { per: Math.round(+m[1] * 473.176), u: 'mL' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(l|liters?|litres?)\b/); if (m) return { per: Math.round(+m[1] * 1000), u: 'mL' };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:-\s*)?(ml)\b/); if (m) return { per: +m[1], u: 'mL' };
  m = s.match(/(\d+)\s*(?:-\s*)?(count|ct|pack|pk|slices?|pieces?)\b/); if (m) return { per: +m[1], u: /slice/.test(m[2]) ? 'slices' : 'ct' };
  return null;
}
// Whole-package size. Walmart titles give the size of ONE unit plus a count ("8 fl oz, 12 Count", "5.3 oz 4PK", "1 Ounce (Pack of 40)"),
// while the size field is usually the package total ("21.2 oz") but sometimes one unit ("8 fl oz (12 Pack)"). Checked 2026-12-10 on
// Horizon boxes, Kraft Singles, Chobani 4-packs, Doritos multipacks, GV eggs. Returns null when name and size disagree (can't tell).
function wmPack(name, size) {
  const n = String(name || '').toLowerCase(), z = String(size || '').toLowerCase();
  const amt = t => { const x = wmSize(String(t).replace(/(\d+)\s*(?:-\s*)?(count|ct|pack|pk|slices?|pieces?)\b/g, ' ')); return x && x.u !== 'ct' && x.u !== 'slices' ? x : null; };
  const near = (a, b) => Math.abs(a - b) <= 0.06 * Math.max(a, b); // oz vs fl oz differ ~4%
  const tot = n.match(/(\d+(?:\.\d+)?\s*(?:fl\.?\s*oz|oz|ounces?|lbs?|g|kg|ml|l)\.?)\s*total\b/);
  if (tot) return amt(tot[1]);
  const S = /\d\s*x\s*\d/.test(z) ? null : amt(z.replace(/\(\d+\s*pack\)/, '')), zN = +(z.match(/\((\d+)\s*pack\)/) || [])[1] || 0;
  // "N Count" can mean N units (12 milk boxes) or N pieces of the stated total (bread: "12 oz, 12 Count" rolls). "Pack"/"pack of"/bags/cups
  // etc. mean separate units. Checked 2026-12-10: Hawaiian rolls 12 oz 12 ct, Ezekiel 24 oz loaf 20 ct, steak rolls 13 oz 8 ct = totals.
  const U = amt(n), po = n.match(/pack of (\d+)/), cm = po ? [po[0], po[1], 'pack'] : n.match(/(\d+)\s*(?:-\s*)?(count|ct|pk|pack|bags|cups|cans|bottles|boxes|pouches)\b/),
    N = cm ? +cm[1] : (zN || 1),
    // "6 oz Cups, 4 Count" / "1 oz Bags, 18 Count": a plural container word means the size is per cup/bag and Count is separate
    // units (checked 2026-12-11 on GV yogurt cups, Oikos, Activia, Doritos); "13 oz, 8 Count" rolls or "12 oz Bag, 12 Count"
    // string cheese stay one package
    units = !!cm && (!/^(count|ct)$/.test(cm[2]) || /\b(?:cups|bags|bottles|cans|pouches|tubes|containers|cartons|boxes|bars|packets)\b/.test(n));
  if (U && zN > 1) return { per: Math.round(U.per * zN), u: U.u };
  if (U && N > 1) {
    const all = { per: Math.round(U.per * N), u: U.u };
    if (S && near(S.per, all.per)) return all;
    if (S && near(S.per, U.per)) return units ? all : U;
    return S ? null : units ? all : null;
  }
  if (U) return U;
  if (S) return zN > 1 ? { per: Math.round(S.per * zN), u: S.u } : S;
  return wmSize(n) || wmSize(z);
}
// sold-by-weight meat lists a weight range ("Chuck Roast, Fresh, 1.6 - 2.85 lb") and an estimated price for the middle of it
// (checked: $17.93 for 1.6-2.85 lb matched Walmart's $7.97/lb). Returns the middle weight in lb, or null.
function wmRange(s) {
  // also "0.82 – 1.25 lbs." (en dash) and "Tray, 5 Count, Fresh, 1.36 - 1.85" (meat tray titles that end in a bare range)
  const t = String(s || '').toLowerCase().replace(/[\u2012-\u2015]/g, '-');
  const m = t.match(/(\d+(?:\.\d+)?)\s*(?:lbs?\.?\s*)?-\s*(\d+(?:\.\d+)?)\s*(?:lbs?|pounds?)\b/) || (/\btray\b/.test(t) && t.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*$/));
  if (!m) return null; const lo = +m[1], hi = +m[2];
  return hi > lo && lo > 0 ? (lo + hi) / 2 : null;
}
function wmItem(it) {
  const sale = +it.salePrice || null, msrp = +it.msrp || null;
  // rule: record the regular price, never a sale price. The API only gives today's price (salePrice) and the maker's list price (msrp);
  // when msrp is a little above today's price the item is likely on rollback, so use msrp (keeps the budget on the high side).
  // pr = today's live price (sales and rollbacks included, since it's current). reg = best guess at the regular price
  // (the maker's list price when it's a little above today's price), used once a saved price is no longer fresh.
  const pr = sale, reg = sale && msrp && msrp > sale && msrp <= sale * 1.6 ? msrp : sale;
  const mid = wmRange(it.name) || wmRange(it.size);
  const sz = mid ? { per: Math.round(mid * 453.592), u: 'g' } : wmPack(it.name, it.size);
  return { id: String(it.itemId), pn: it.name, brand: it.brandName || null, upc: it.upc || null, pr, reg, sale, msrp, maybeSale: !!(msrp && sale && msrp > sale),
    clearance: !!it.clearance, size: it.size || null, per: sz && sz.per, u: sz && sz.u, unitPr: sz && pr ? +(pr / sz.per).toFixed(5) : null,
    wt: mid ? 1 : 0, ppl: mid && pr ? +(pr / mid).toFixed(2) : null,
    seller: it.marketplace ? (it.sellerInfo || 'marketplace') : 'Walmart', available: it.availableOnline !== false && it.stock !== 'Not available', category: it.categoryPath || null };
}
// label macros per 100 g (or 100 mL) from USDA FoodData Central, matched by the barcode
async function fdcByUpc(env, upc) {
  const code = String(upc || '').replace(/^0+/, '');
  if (!code) return null;
  const r = await fetch(`https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${env.FDC_KEY || 'DEMO_KEY'}&dataType=Branded&pageSize=5&query=${code}`, { cf: { cacheTtl: 604800, cacheEverything: true } });
  if (!r.ok) return null;
  const f = ((await r.json()).foods || []).filter(x => String(x.gtinUpc || '').replace(/^0+/, '') === code).sort((a, b) => String(b.publishedDate).localeCompare(String(a.publishedDate)))[0];
  if (!f) return null;
  const get = re => { const x = (f.foodNutrients || []).find(n => re.test(n.nutrientName) && !/kj/i.test(n.unitName)); return x ? +x.value : 0; };
  const u = /ml/i.test(f.servingSizeUnit || '') ? 'mL' : 'g';
  return macOk({ src: 'usda', fdcId: f.fdcId, name: f.description, brand: f.brandOwner || f.brandName || null, s: 100, u, cal: get(/^Energy/), p: get(/^Protein/), c: get(/^Carbohydrate, by difference/), f: get(/^Total lipid/),
    serving: f.servingSize ? `${f.householdServingFullText || ''} (${f.servingSize} ${u})`.trim() : null, published: f.publishedDate || null });
}
// Label sanity check: calories should roughly match 4 x protein + 4 x carbs + 9 x fat.
// A missing calorie value is filled from the macros; a big mismatch (e.g. dry-rice calories with cooked-rice carbs) is rejected.
function macOk(m) {
  if (!m) return null;
  const calc = 4 * m.p + 4 * m.c + 9 * m.f;
  if (!(m.cal > 0)) { if (calc > 0) m.cal = Math.round(calc * 10) / 10; return m; }
  if (calc > 0 && Math.abs(calc - m.cal) > Math.max(30, 0.25 * m.cal)) return null;
  return m;
}
// backup when USDA doesn't have the barcode: Open Food Facts (free, no key), per 100 g / 100 mL
// strict (catalog): the per-100 numbers must agree with the label's own per-serving numbers, because Open Food Facts entries
// sometimes have per-serving values typed into the per-100 fields (seen: 1% milk at 4 kcal, strawberry milk at 150 kcal per 100 mL)
async function offByUpc(upc, strict) {
  const code = String(upc || '').replace(/\D/g, '');
  if (!code) return null;
  const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,brands,nutriments,serving_size,serving_quantity,quantity`, { headers: { 'user-agent': 'FORM-app/1.0' }, cf: { cacheTtl: 604800, cacheEverything: true } });
  if (!r.ok) return null;
  const j = await r.json(), p = j && j.status === 1 && j.product, n = p && p.nutriments;
  // only trust a complete label: calories, protein, carbs and fat all present (partial entries showed 0 g protein for eggs)
  if (!n || ['energy-kcal_100g', 'proteins_100g', 'carbohydrates_100g', 'fat_100g'].some(k => n[k] == null || n[k] === '')) return null;
  if (+n['energy-kcal_100g'] > 50 && +n.proteins_100g + +n.carbohydrates_100g + +n.fat_100g === 0) return null;
  if (strict) {
    const sq = +p.serving_quantity, ks = +n['energy-kcal_serving'], k = +n['energy-kcal_100g'];
    if (!(sq > 0 && ks >= 0 && n['energy-kcal_serving'] != null)) return null;
    if (Math.abs(ks * 100 / sq - k) > Math.max(5, 0.1 * k)) return null;
  }
  return macOk({ src: 'openfoodfacts', name: p.product_name || null, brand: p.brands || null, s: 100, u: /ml|l\b/i.test(p.quantity || '') ? 'mL' : 'g',
    cal: +n['energy-kcal_100g'] || 0, p: +n.proteins_100g || 0, c: +n.carbohydrates_100g || 0, f: +n.fat_100g || 0, serving: p.serving_size || null });
}
// Refresh live Walmart prices for every food in the shared library (wmlib): 20 items per API call, so ~150 foods = 8 calls.
// Each entry gets pr (today's price), reg (regular-price guess) and prAt (when it was checked). The app only trusts pr while it's fresh.
async function refreshWmPrices(env) {
  if (!env.WALMART_CONSUMER_ID || !env.WALMART_PRIVATE_KEY) return { error: 'Walmart API keys are not set up yet' };
  const lib0 = (await env.FORM_KV.get('wmlib', 'json')) || {};
  const ids = [...new Set(Object.values(lib0).flatMap(v => v ? [v.id, ...(Array.isArray(v.alt) ? v.alt.map(a => a && a.id) : [])] : []).filter(id => /^\d{5,14}$/.test(id)))];
  const got = {}; let calls = 0, failed = 0;
  for (let i = 0; i < ids.length; i += 20) {
    if (calls) await new Promise(r => setTimeout(r, 1000)); // gentle pace
    calls++;
    try {
      const r = await fetch(WM_API + 'items?ids=' + ids.slice(i, i + 20).join(','), { headers: await wmHeaders(env) });
      if (!r.ok) { failed++; continue; }
      for (const it of ((await r.json()).items || [])) { const w = wmItem(it); if (w.pr > 0) got[w.id] = w; }
    } catch (e) { failed++; }
  }
  // Fresh meat, produce, herbs and some frozen items aren't returned by item-id lookups, but Walmart's search does list them.
  // For those, search by the saved product name and take the result with the same item id. Up to 30 a day, ones never refreshed first.
  const miss = Object.values(lib0).filter(v => v && /^\d{5,14}$/.test(v.id) && !got[v.id] && v.pn)
    .sort((a, b) => (a.prAt || 0) - (b.prAt || 0)).filter((v, i, a) => a.findIndex(x => x.id === v.id) === i).slice(0, 30);
  let searched = 0;
  for (const v of miss) {
    // drop our own notes from the name: "(≈340 g cooked)", "(~2.25 lb, $7.97/lb …)"
    const q = String(v.pn).replace(/\([^)]*[≈~$][^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!q) continue;
    await new Promise(r => setTimeout(r, 1000)); calls++;
    try {
      const r = await fetch(WM_API + `search?query=${encodeURIComponent(q)}&numItems=25`, { headers: await wmHeaders(env) });
      if (!r.ok) { failed++; continue; }
      const it = ((await r.json()).items || []).find(x => String(x.itemId) === String(v.id));
      if (!it) continue;
      const w = wmItem(it);
      // sold-by-weight items can list a per-lb price; only trust a price in line with the saved package price
      if (w.pr > 0 && (!(+v.pr > 0) || (w.pr >= v.pr * 0.5 && w.pr <= v.pr * 2))) { got[w.id] = w; searched++; }
    } catch (e) { failed++; }
  }
  // re-read just before writing so edits made during the refresh aren't lost
  const lib = (await env.FORM_KV.get('wmlib', 'json')) || {}, now = Date.now(); let updated = 0;
  // the main product and any other package sizes (alt) of each food
  for (const v of Object.values(lib).flatMap(v => v ? [v, ...(Array.isArray(v.alt) ? v.alt : [])] : [])) {
    const w = v && got[v.id];
    if (!w) continue;
    v.pr = Math.round(w.pr * 100) / 100; v.reg = Math.round((w.reg || w.pr) * 100) / 100; v.prAt = now;
    if (w.available) delete v.oos; else v.oos = 1;
    // sold by weight: price per lb and the typical package weight (raw grams), so the app can price what's actually needed
    if (w.wt && w.ppl > 0) { v.wt = 1; v.ppl = w.ppl; v.wtG = w.per; } else { delete v.wt; delete v.ppl; delete v.wtG; }
    updated++;
  }
  if (updated) await env.FORM_KV.put('wmlib', JSON.stringify(lib));
  return { foods: Object.keys(lib).length, products: ids.length, updated, bySearch: searched, calls, failed, at: now };
}
// ---------- Walmart food catalog (D1 "form-catalog"): links ~200 foods a day, most common first ----------
// Walmart's search inside Food (category 976759), sorted by best sellers, one aisle at a time in this order (staples first).
// First pass takes each aisle's top 100 sellers; later passes go deeper (up to Walmart's 1,000-result limit per search).
const CAT_FOOD = '976759', CAT_PER_DAY = 200, CAT_PER_RUN = 12;
const CAT_Q = ['milk','eggs','bread','bananas','chicken breast','ground beef','cheese','butter','yogurt','cereal','coffee','rice','pasta','potatoes','onions','apples','tomatoes','lettuce','strawberries','orange juice',
  'peanut butter','oatmeal','bacon','lunch meat','hot dogs','tortillas','frozen pizza','frozen vegetables','canned soup','canned beans','canned vegetables','canned tuna','pasta sauce','salad dressing','ketchup','mayonnaise','mustard','cooking oil','olive oil','flour',
  'sugar','salt','spices','chicken thighs','pork chops','steak','sausage','salmon','shrimp','tilapia','turkey','ground turkey','deli meat','sliced cheese','shredded cheese','cream cheese','sour cream','cottage cheese','heavy cream','coffee creamer',
  'almond milk','oat milk','greek yogurt','protein powder','protein bars','protein shakes','granola','granola bars','crackers','chips','pretzels','popcorn','nuts','almonds','trail mix','cookies','snack cakes','fruit snacks','applesauce','fruit cups',
  'grapes','oranges','lemons','limes','avocados','blueberries','raspberries','pineapple','watermelon','cantaloupe','peaches','pears','mangoes','carrots','celery','broccoli','cauliflower','spinach','bell peppers','cucumbers',
  'zucchini','mushrooms','corn','green beans','sweet potatoes','garlic','ginger','fresh herbs','salad kits','frozen fruit','frozen meals','frozen chicken','frozen fish','frozen breakfast','frozen waffles','ice cream','frozen potatoes','frozen burritos','bagels','english muffins',
  'hamburger buns','hot dog buns','dinner rolls','muffins','donuts','pancake mix','syrup','jam','honey','nutella','hummus','salsa','guacamole','dips','pickles','olives','soy sauce','hot sauce','bbq sauce','vinegar',
  'baking powder','baking soda','vanilla extract','chocolate chips','cake mix','brownie mix','frosting','yeast','cornstarch','bread crumbs','broth','bouillon','tomato paste','canned tomatoes','canned fruit','canned chicken','beans dry','lentils','quinoa','couscous',
  'ramen','mac and cheese','instant rice','stuffing','mashed potatoes instant','gravy','taco seasoning','taco shells','rice cakes','dried fruit','raisins','seeds','chia seeds','flaxseed','tofu','plant based meat','eggs liquid','egg whites','kefir','string cheese',
  'pudding','gelatin','tea','juice','sparkling water','sports drinks','soda','energy drinks','kombucha','baby food','breakfast sandwiches','rotisserie chicken','prepared meals','sushi','pork','lamb','roast','ribs','ham','jerky'];
// v2 = restarted after the accuracy fixes (PR 40): older saved progress is dropped so every aisle starts from the top again
// When a product's barcode has no label in USDA or Open Food Facts, use USDA's generic entry, but ONLY when it is the very
// same plain food (Dawson 2026-12-10: reliable source, never a different food's macros). Values per 100 g from USDA
// FoodData Central SR Legacy (fdc id noted), read 2026-12-10. Anything cooked, seasoned, breaded, flavored, bone-in or
// a blend not listed here stays without macros. Ground beef 73/27 has no USDA entry, so it stays without macros too.
const GENERIC = [
  [/\bwhole\b.*\bmilk\b|\bmilk\b.*\bwhole\b/, 171265, 61, 3.15, 4.8, 3.25],
  [/\b2%.*\bmilk\b|\bmilk\b.*\b2%/, 171267, 50, 3.3, 4.8, 1.98],
  [/\b1%.*\bmilk\b|\bmilk\b.*\b1%/, 170872, 42, 3.37, 4.99, 0.97],
  [/\b(fat[- ]free|skim|nonfat)\b.*\bmilk\b|\bmilk\b.*\b(fat[- ]free|skim|nonfat)\b/, 169868, 35, 3.4, 4.85, 0.18],
  [/\beggs?\b/, 171287, 143, 12.6, 0.72, 9.51, 'egg'],
  [/\bchicken breast(s)?\b.*\b(boneless|fillets?|tenders?|tenderloins?|cutlets?)\b|\bboneless\b.*\bchicken breast/, 171077, 120, 22.5, 0, 2.62],
  [/\bboneless\b.*\bskinless\b.*\bchicken thighs?\b|\bskinless\b.*\bboneless\b.*\bchicken thighs?\b/, 173627, 121, 19.7, 0, 4.12],
  [/\b70% lean\b/, 168652, 332, 14.4, 0, 30, 'beef'], [/\b75% lean\b/, 174037, 293, 15.8, 0, 25, 'beef'],
  [/\b80% lean\b/, 174036, 254, 17.2, 0, 20, 'beef'], [/\b85% lean\b/, 171796, 215, 18.6, 0, 15, 'beef'],
  [/\b90% lean\b/, 174030, 176, 20, 0, 10, 'beef'], [/\b93% lean\b/, 173110, 152, 20.8, 0, 7, 'beef'],
  [/\b95% lean\b/, 171790, 137, 21.4, 0, 5, 'beef'], [/\b97% lean\b/, 173111, 121, 22, 0, 3, 'beef'],
  [/^(marketside )?(fresh )?(organic )?bananas?\b|\bsliced bananas\b/, 173944, 89, 1.09, 22.8, 0.33, 'banana'],
  [/^fresh plantains?\b/, 169130, 122, 1.3, 31.9, 0.35, 'plantain'],
];
const GEN_NOT = /\b(cooked|seasoned|breaded|marinated|bites|nuggets|strips|meal|bundle|kit|chocolate|strawberry|vanilla|flavored|lactose|ultra[- ]filtered|fairlife|a2|goat|condensed|evaporated|powder|dry|dried|freeze|chips?|bread|substitute|liquid egg|egg whites?|hard[- ]boiled|burgers?|meatballs|with ribs|bone[- ]in|turkey|pork|chorizo|sausage)\b/;
// USDA SR Legacy portion weights: eggs medium 44 g, large 50, extra large 56, jumbo 63; banana medium (7"-7 7/8") 118 g;
// plantain medium 179 g. Used as "1 piece" so a single item can be tracked, and to size items sold "Each".
const EGG_G = n => /\bjumbo\b/.test(n) ? 63 : /\bextra[- ]large\b/.test(n) ? 56 : /\bmedium\b/.test(n) ? 44 : /\blarge\b/.test(n) ? 50 : 0;
function genericMac(name) {
  const n = String(name || '').toLowerCase();
  if (GEN_NOT.test(n)) return null;
  for (const [re, id, cal, p, c, f, kind] of GENERIC) {
    if (!re.test(n)) continue;
    if (kind === 'beef' && !/\bground (beef|chuck|round|sirloin)\b|\bbeef\b.*\bground\b|\bground beef\b/.test(n)) return null;
    if (kind === 'egg' && !EGG_G(n)) return null;
    const pc = kind === 'egg' ? [EGG_G(n), `1 ${n.match(/jumbo|extra[- ]large|medium|large/)[0]} egg`] : kind === 'banana' && !/sliced/.test(n) ? [118, '1 medium banana']
      : kind === 'plantain' ? [179, '1 medium plantain'] : [0, null];
    return { src: 'usda-generic', fdc: id, cal, p, c, f, eggG: kind === 'egg' ? EGG_G(n) : 0, pcg: pc[0] || null, pcl: pc[1], each: /\beach\b/.test(n) };
  }
  return null;
}
// fill generic macros for catalog rows that have no label yet (and turn egg counts into grams), 40 per run
async function catGeneric(env) {
  const rows = (await env.CATALOG.prepare("SELECT id,name,per,u FROM wmcat WHERE cal IS NULL AND (msrc IS NULL OR msrc='') LIMIT 40").all()).results;
  // eggs that already have a label but are sold by count: give them grams too (count x egg size) and a 1-egg portion
  const eggs = (await env.CATALOG.prepare("SELECT id,name,per FROM wmcat WHERE u='ct' AND pcg IS NULL AND cal IS NOT NULL AND name LIKE '%egg%' LIMIT 40").all()).results;
  const eb = eggs.map(r => { const n = r.name.toLowerCase(), g = EGG_G(n); return g && !GEN_NOT.test(n) && r.per > 0
    ? env.CATALOG.prepare("UPDATE wmcat SET per=?,u='g',pcg=?,pcl=? WHERE id=?").bind(r.per * g, g, `1 ${n.match(/jumbo|extra[- ]large|medium|large/)[0]} egg`, r.id)
    : env.CATALOG.prepare('UPDATE wmcat SET pcg=0 WHERE id=?').bind(r.id); });
  if (eb.length) await env.CATALOG.batch(eb);
  if (!rows.length) return eggs.length;
  await env.CATALOG.batch(rows.map(r => {
    const g = genericMac(r.name);
    if (!g) return env.CATALOG.prepare("UPDATE wmcat SET msrc='none' WHERE id=?").bind(r.id);
    // eggs sold by count -> grams (count x egg size); a single item sold "Each" -> one medium piece
    let per = r.per, u = r.u;
    if (g.eggG && r.u === 'ct' && r.per > 0) { per = r.per * g.eggG; u = 'g'; } else if (g.each && g.pcg && !(r.per > 0)) { per = g.pcg; u = 'g'; }
    return env.CATALOG.prepare('UPDATE wmcat SET cal=?,p=?,c=?,f=?,msrc=?,per=?,u=?,pcg=?,pcl=? WHERE id=?').bind(g.cal, g.p, g.c, g.f, 'usda-generic', per, u, g.pcg, g.pcl, r.id);
  }));
  return rows.length + eggs.length;
}
// Sam's Club links for Dawson's Plan 1 foods (approved 2026-12-12). Sam's has no public product API, so these were read by hand
// from samsclub.com on 2026-12-07 (price, package size in the plan's unit, label macros). Added once to the shared Sam's library
// (sclib) without overwriting anything already there. Heavy whipping cream is left out until its size is confirmed.
const SC_SEED = {"rolled oats": {"id": "Quaker-Old-Fashioned-Oats-160-oz/3000041000", "pn": "Quaker Old Fashioned Oats, 160 oz.", "pr": 7.98, "per": 4536, "u": "g", "mac": {"s": 40, "u": "g", "cal": 150, "p": 5, "c": 27, "f": 3}, "qty": 1}, "frozen mixed fruit": {"id": "Member-s-Mark-Mixed-Fruit-Frozen-1-lb-5-pk/13599671704", "pn": "Member's Mark Mixed Fruit, Frozen, 1 lb., 5 pk.", "pr": 12.92, "per": 2268, "u": "g", "mac": {"s": 123, "u": "g", "cal": 60, "p": 0.5, "c": 14, "f": 0}, "qty": 1}, "grandma sycamore's home-maid white bread": {"id": "Grandma-Sycamore-s-Home-Maid-Bread-24-oz-2-pk/13580867850", "pn": "Grandma Sycamore's Home-Maid Bread, 24 oz., 2 pk.", "pr": 5.18, "per": 38, "u": "slice", "mac": {"s": 1, "u": "slice", "cal": 90, "p": 3, "c": 19, "f": 0}, "qty": 1}, "honey": {"id": "Member-s-Mark-Wildflower-Pure-Premium-Honey-48-oz/15006863838", "pn": "Member's Mark Wildflower Pure Premium Honey, 48 oz.", "pr": 8.78, "per": 1361, "u": "g", "mac": {"s": 21, "u": "g", "cal": 60, "p": 0, "c": 17, "f": 0}, "qty": 1}, "banana": {"id": "Bananas-3-lbs/18638953319", "pn": "Bananas, 3 lbs.", "pr": 1.47, "per": 11, "u": "medium", "mac": {"s": 1, "u": "medium", "cal": 105, "p": 1.3, "c": 27, "f": 0.4}, "qty": 1}, "cheese": {"id": "Member-s-Mark-Mild-Cheddar-Shredded-Cheese-5-lbs/13612615277", "pn": "Member's Mark Mild Cheddar Shredded Cheese 5 lbs.", "pr": 11.98, "per": 2268, "u": "g", "mac": {"s": 28, "u": "g", "cal": 110, "p": 6, "c": 2, "f": 9}, "qty": 1}, "tomato ketchup": {"id": "Heinz-Original-Tomato-Ketchup-44-oz-3-pk/137350", "pn": "Heinz Original Tomato Ketchup, 44 oz., 3 pk.", "pr": 10.98, "per": 3742, "u": "g", "mac": {"s": 17, "u": "g", "cal": 20, "p": 0, "c": 5, "f": 0}, "qty": 1}, "yellow mustard": {"id": "French-s-100-Natural-Classic-Yellow-Mustard-30-oz-2-pk/4150081071", "pn": "French's Classic Yellow Mustard, 30 oz., 2 pk.", "pr": 5.48, "per": 1701, "u": "g", "mac": {"s": 5, "u": "g", "cal": 0, "p": 0, "c": 0, "f": 0}, "qty": 1}, "fairlife nutrition plan chocolate protein shake": {"id": "Fairlife-Nutrition-Plan-30g-Protein-Shake-Chocolate-11-5-fl-oz-12-pk/81162002218", "pn": "Fairlife Nutrition Plan 30g Protein Shake, Chocolate, 11.5 fl. oz., 12 pk.", "pr": 26.78, "per": 12, "u": "bottle", "mac": {"s": 1, "u": "bottle", "cal": 150, "p": 30, "c": 4, "f": 2.5}, "qty": 1}, "butter": {"id": "Member-s-Mark-Salted-Sweet-Cream-Butter-Sticks-4-oz-16-ct/15365221245", "pn": "Member's Mark Salted Sweet Cream Butter Sticks, 4 oz., 16 ct.", "pr": 9.74, "per": 1814, "u": "g", "mac": {"s": 14, "u": "g", "cal": 100, "p": 0, "c": 0, "f": 11}, "qty": 1}, "chicken breast, boneless & skinless": {"id": "Member-s-Mark-Boneless-and-Skinless-Chicken-Breasts-Frozen-10-lbs/13896820369", "pn": "Member's Mark Boneless and Skinless Chicken Breasts, Frozen, 10 lbs.", "pr": 24.97, "per": 4536, "u": "g", "mac": {"s": 112, "u": "g", "cal": 110, "p": 23, "c": 0, "f": 2.5}, "qty": 1}, "long-grain white rice": {"id": "Member-s-Mark-Long-Grain-White-Rice-25-lbs/7874220242", "pn": "Member's Mark Long Grain White Rice, 25 lbs.", "pr": 11.98, "per": 11340, "u": "g", "mac": {"s": 45, "u": "g", "cal": 160, "p": 3, "c": 36, "f": 0}, "qty": 1}, "kinder's bbq sauce": {"id": "Kinder-s-Hickory-Brown-Sugar-BBQ-Sauce-27-oz/13605502906", "pn": "Kinder's Hickory Brown Sugar BBQ Sauce, 27 oz.", "pr": 5.64, "per": 765, "u": "g", "mac": {"s": 34, "u": "g", "cal": 70, "p": 0, "c": 16, "f": 0}, "qty": 1}};
// Walmart library foods Dawson asked for by name; looked up once through the Walmart API (price, size) with label macros by
// barcode, then kept current by the daily refresh. 2026-12-12: Herdez Salsa Verde Mild, 16 oz glass jar (walmart.com/ip/10292961;
// the 7 oz can and 68 oz jug also exist). Sam's Club shows no Herdez Salsa Verde listing, so there is no Sam's link.
const WM_SEED = { 'herdez salsa verde': '10292961' };
// 2026-12-13: minced garlic in a jar, from Dawson's Walmart search screenshot. Item ids aren't known here, so each is found by a
// Walmart API search and an exact title match, Walmart-sold only. Each goes in under its own name (no substitutes). The
// third-party "Sophia Garlic Chopped 32oz" ($35.50 vs $7.27 for the same size) is left out.
const WM_SEED2 = [
  { k: 'minced garlic', q: 'Spice World Fresh Minced Garlic 32 oz', re: /minced garlic/i, not: /organic|squeeze|pack of|\(\d+ ?pack\)/i, size: /32 ?oz/i },
  { k: 'organic minced garlic', q: 'Marketside Organic Minced Garlic 9.5 oz', re: /marketside organic minced garlic/i, not: /pack of|\(\d+ ?pack\)/i, size: /9\.5 ?oz/i },
];
async function seedWm(env) {
  if (!env.WALMART_CONSUMER_ID) return 0;
  const flag = (await env.FORM_KV.get('wmSeed1')) ? 'wmSeed2' : 'wmSeed1';
  if (flag === 'wmSeed2' && await env.FORM_KV.get('wmSeed2')) return 0;
  const got = {}, want = {};
  if (flag === 'wmSeed1') {
    const r = await fetch(WM_API + 'items?ids=' + Object.values(WM_SEED).join(','), { headers: await wmHeaders(env) });
    if (!r.ok) return 0;
    for (const it of ((await r.json()).items || [])) { const w = wmItem(it); if (w.pr > 0) got[w.id] = w; }
    Object.assign(want, WM_SEED);
  } else {
    for (const s of WM_SEED2) {
      const r = await fetch(WM_API + `search?query=${encodeURIComponent(s.q)}&numItems=25&responseGroup=full`, { headers: await wmHeaders(env) });
      if (!r.ok) return 0; // try again next run
      const its = ((await r.json()).items || []).filter(it => !it.marketplace && +it.salePrice > 0 && s.re.test(it.name || '') && !s.not.test(it.name || '')
        && s.size.test((it.name || '') + ' ' + (it.size || '')));
      const ws = its.map(wmItem).filter(w => w.pr > 0).sort((a, b) => (a.pr / (a.per || 1)) - (b.pr / (b.per || 1)));
      if (ws[0]) { got[ws[0].id] = ws[0]; want[s.k] = ws[0].id; } else want[s.k] = '';
    }
  }
  const lib = (await env.FORM_KV.get('wmlib', 'json')) || {}, out = {};
  for (const [k, id] of Object.entries(want)) {
    const w = got[id]; if (!w) { out[k] = 'not found'; continue; }
    const m = w.upc ? (await fdcByUpc(env, w.upc).catch(() => null)) || (await offByUpc(w.upc).catch(() => null)) : null;
    if (lib[k]) out[k] = 'kept'; else lib[k] = { id, qty: 1, pn: w.pn, pr: w.pr, reg: w.reg, prAt: Date.now(), ...(w.per > 0 ? { per: w.per, u: w.u === 'mL' ? 'ml' : w.u } : {}),
      ...(m ? { mac: { s: 100, u: m.u === 'mL' ? 'ml' : 'g', cal: m.cal, p: m.p, c: m.c, f: m.f } } : {}) };
    if (!out[k]) out[k] = m ? 'added' : 'added, no label macros';
    // also put it in the catalog so it shows in the app's food search (and so the result can be checked in D1)
    if (env.CATALOG) await env.CATALOG.prepare('INSERT OR IGNORE INTO wmcat (id,name,brand,upc,pr,reg,per,u,wt,ppl,cat,q,rank,cal,p,c,f,msrc,oos,prAt,added) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(id, w.pn, w.brand, w.upc, w.pr, w.reg, w.per || null, w.u || null, 0, null, (w.category || '').replace(/^Home Page\//, ''), 'asked:' + k, 0,
        m ? m.cal : null, m ? m.p : null, m ? m.c : null, m ? m.f : null, m ? m.src : null, w.available ? 0 : 1, Date.now(), Date.now()).run().catch(() => {});
  }
  await env.FORM_KV.put('wmlib', JSON.stringify(lib));
  await env.FORM_KV.put(flag, JSON.stringify({ at: Date.now(), out }));
  return out;
}
// 2027-01-02: Walmart products for the foods that came in with the 50 new recipes (PR 111). Each id was matched by its exact Walmart
// title; `re` must still match the live title and the live package size must agree with `g` (grams or mL in the package, within 8%),
// Walmart-sold only, so a reused id or a third-party listing is never linked. The cheapest per gram becomes the main entry and the other
// sizes go in `alt`. f = grams (or mL, for foods sold by volume) in one of the food's own units (tbsp, tsp, slice...).
// page = price read on the product page, used for fresh items the API doesn't return. Not linked, no confident Walmart-sold match:
// crème fraîche, Lebanese 7 spice. Checked live 2027-01-02, only third-party sellers right now: oat flour, brown rice syrup, whole grain
// mustard, rice vinegar, sumac, ras el hanout.
// wmSeed4 (2027-01-02): second run with Walmart-sold BBQ sauce, casein and Oreos, and the bigger broth cartons.
const NEW_FOODS = {
  'almond butter': { re: /almond butter/i, ids: { 19650218462: 340, 10811103: 340 } },
  'unsweetened cocoa powder': { re: /unsweetened cocoa/i, f: 5.4, ids: { 110307843: 227 } },
  'almond flour': { re: /blanched almond flour/i, ids: { 350880676: 454, 896217647: 907 } },
  'psyllium husk powder': { re: /psyllium husk powder/i, f: 9, ids: { 161986926: 340, 144181089: 680, 52699139: 340 } },
  'oat flour': { re: /oat flour/i, ids: { 908498397: 567, 969494038: 567, 5518409643: 510 } },
  'coconut flour': { re: /coconut flour/i, ids: { 225301474: 1021 } },
  'toasted oat cereal': { re: /toasted o|cheerios/i, ids: { 146871727: 340, 40617013: 340, 10311410: 510 } },
  'brown rice syrup': { re: /brown rice syrup/i, f: 21, ids: { 28645099: 595 } },
  'allulose sweetener': { re: /allulose/i, f: 12, ids: { 885840292: 340, 1567686288: 340 } },
  'cold brew coffee': { re: /unsweetened.*cold brew/i, ids: { 52694732: 1420, 574049282: 1420, 264170175: 1420 } },
  'active dry yeast': { re: /active dry yeast/i, f: 3.1, ids: { 10306743: 113 } },
  'casein protein powder': { re: /casein.*(vanilla|chocolate)/i, f: 33, ids: { 39881136: 907, 167390591: 1814 } },
  'strawberries': { re: /fresh strawberries/i, ids: { 44391605: 454 }, page: 2.67 },
  'sourdough bread': { re: /sourdough/i, f: 57, ids: { 46491805: 680, 52145691: 680 } },
  'sun-dried tomatoes in oil': { re: /sun[- ]dried tomatoes in (olive )?oil/i, ids: { 12167477: 241, 22217956: 241, 149411733: 227 } },
  'asparagus': { re: /asparagus bunch/i, ids: { 44390952: 454 }, page: 4.27, est: '\u22481 lb bunch' },
  'cucumber': { re: /fresh cucumber/i, ids: { 44390954: 300 }, page: 0.76, est: '\u2248300 g each' },
  'eggplant': { re: /purple eggplant/i, ids: { 44391086: 454 }, page: 1.66, est: '\u22481 lb each' },
  'butternut squash': { re: /fresh butternut squash/i, ids: { 44391159: 1339 }, page: 4.37, est: '\u22482.95 lb each' },
  'leeks': { re: /leeks/i, ids: { 44391102: 0 }, page: 4.38 }, // bunch, no weight given: counts as one bunch
  'fresh basil': { re: /fresh basil/i, f: 1.5, ids: { 3757188318: 14 }, page: 1.92 },
  'fresh mint': { re: /fresh mint/i, f: 3.2, ids: { 3107390475: 14 } },
  'dried apricots': { re: /dried apricots/i, ids: { 10452488: 170, 974611955: 454 } },
  'pearl couscous, dry': { re: /pearl couscous/i, ids: { 157638272: 695 } },
  'cannellini beans, canned': { re: /cannellini beans/i, ids: { 22002645: 439 }, fix: 255, est: '\u2248255 g drained' },
  'naan bread': { re: /original naan/i, ids: { 10532949: 249, 276106434: 748 } },
  'chicken broth': { re: /^great value (family size )?(gluten-free )?chicken broth/i, ids: { 10899013: 907, 46330157: 1361, 10314956: 411 } },
  'canned diced tomatoes & green chiles': { re: /diced tomatoes with green chil/i, ids: { 10315170: 283, 21788698: 283 } },
  'taco seasoning': { re: /taco seasoning/i, f: 8, ids: { 13286353539: 241, 913906651: 28 } },
  'harissa paste': { re: /harissa/i, f: 16, ids: { 773599552: 283 } },
  'ras el hanout spice blend': { re: /ras el hanout/i, f: 6.6, ids: { 337370400: 31, 29304588: 51 } },
  'curry powder': { re: /great value curry powder/i, f: 2, ids: { 685605242: 57 } },
  'whole grain mustard': { re: /whole grain dijon/i, f: 15, ids: { 45791869: 207 } },
  'bbq sauce': { re: /original (barbecue|bbq) sauce/i, ids: { 593927194: 510, 5290151506: 510 } },
  'mayonnaise': { re: /^great value mayonnaise/i, f: 14.79, ids: { 17056889: 444, 17056888: 887 } },
  'panko breadcrumbs': { re: /plain panko/i, ids: { 21656980: 227 } },
  'ground allspice': { re: /ground allspice/i, f: 1.9, ids: { 603026137: 57, 10535116: 26 } },
  'balsamic vinegar': { re: /balsamic vinegar/i, f: 14.79, ids: { 184022143: 500 } },
  'chocolate sandwich cookie': { re: /oreo.*chocolate sandwich cookies/i, f: 12, ids: { 5035879686: 685, 1830120353: 514 } },
  'pita bread': { re: /white.*pita/i, f: 57, ids: { 20528374996: 340, 190678483: 340, 21805024: 340 }, fix: 340 },
  'ground sumac': { re: /sumac/i, f: 2.5, ids: { 159324759: 135, 135178476: 113, 701403810: 142 } },
  'rice vinegar': { re: /(natural|brewed|unseasoned).*rice vinegar|rice vinegar.*natural/i, f: 14.79, ids: { 10309455: 355, 922695879: 355 } },
};
const NEW_UNIT = { 'casein protein powder': 'scoop', 'sourdough bread': 'slice', 'chocolate sandwich cookie': 'cookie', 'pita bread': 'pita', 'active dry yeast': 'tsp', 'curry powder': 'tsp', 'ground allspice': 'tsp', 'ground sumac': 'tsp' };
const BAD_PACK = /pack of \d|\(\d+\s*(pack|pk)\)|^\s*\d+\s*x\b/i;
// turns one API item into a library size for food k, or null when it isn't clearly the same product
function newFoodSize(k, it) {
  const d = NEW_FOODS[k], g = d && d.ids[String(it.itemId)], name = String(it.name || '');
  if (g == null || it.marketplace || !(+it.salePrice > 0) || !d.re.test(name) || BAD_PACK.test(name)) return null;
  const w = wmItem(it);
  if (!d.est && !d.fix && w.per > 0 && /^(g|mL)$/.test(w.u || '') && Math.abs(w.per - g) > 0.08 * g) return null;
  return newFoodEntry(k, w.id, w.pn, w.pr, w.reg, Date.now(), w.available);
}
function newFoodEntry(k, id, pn, pr, reg, prAt, ok) {
  const d = NEW_FOODS[k], g = d.fix || d.ids[id], u = NEW_UNIT[k] || (d.f ? 'tbsp' : 'g'), r2 = x => Math.round(x * 100) / 100;
  return { id: String(id), pn: pn + (d.est ? ` (${d.est})` : ''), pr: r2(pr), reg: r2(reg || pr), ...(prAt ? { prAt } : {}), ...(g ? { per: Math.round(g / (d.f || 1) * 10) / 10, u } : {}), ...(ok ? {} : { oos: 1 }) };
}
async function seedNewFoods(env) {
  if (!env.WALMART_CONSUMER_ID || await env.FORM_KV.get('wmSeed4')) return 0;
  const sizes = {}, add = (k, e) => { if (e && !(sizes[k] = sizes[k] || []).some(x => x.id === e.id)) sizes[k].push(e); };
  const all = Object.entries(NEW_FOODS).flatMap(([k, d]) => Object.keys(d.ids).map(id => [id, k])), by = Object.fromEntries(all), seen = new Set();
  for (let i = 0; i < all.length; i += 20) {
    const r = await fetch(WM_API + 'items?ids=' + all.slice(i, i + 20).map(x => x[0]).join(','), { headers: await wmHeaders(env) });
    if (!r.ok) return 0; // try again next run
    for (const it of ((await r.json()).items || [])) { const k = by[String(it.itemId)]; if (k) { seen.add(String(it.itemId)); add(k, newFoodSize(k, it)); } }
  }
  // fresh items aren't returned by id, but the search lists them
  for (const [k, d] of Object.entries(NEW_FOODS)) {
    if (sizes[k] || Object.keys(d.ids).every(id => seen.has(id))) continue;
    await new Promise(r => setTimeout(r, 300));
    const r = await fetch(WM_API + `search?query=${encodeURIComponent(k)}&numItems=25`, { headers: await wmHeaders(env) });
    if (!r.ok) return 0;
    for (const it of ((await r.json()).items || [])) if (d.ids[String(it.itemId)] != null) { const e = newFoodSize(k, it);
      // sold-by-weight items can list a per-lb price
      if (e && (!d.page || (e.pr >= d.page * 0.5 && e.pr <= d.page * 2))) add(k, e); }
    if (!sizes[k] && d.page) { const id = Object.keys(d.ids)[0]; add(k, newFoodEntry(k, id, 'Fresh ' + k.replace(/^fresh /, '').replace(/\b\w/g, c => c.toUpperCase()), d.page, d.page, 0, true)); }
  }
  const lib = (await env.FORM_KV.get('wmlib', 'json')) || {}, out = {};
  for (const k of Object.keys(NEW_FOODS)) {
    if (!sizes[k]) { out[k] = 'not found'; continue; }
    if (lib[k] && NEW_FOODS[k].ids[lib[k].id] == null) { out[k] = 'kept'; continue; } // someone picked their own product
    // in stock first, then cheapest per unit
    const [m, ...rest] = sizes[k].sort((a, b) => (a.oos || 0) - (b.oos || 0) || a.pr / (a.per || 1) - b.pr / (b.per || 1));
    lib[k] = { qty: 1, ...m, ...(rest.length ? { alt: rest } : {}) }; out[k] = 'added';
  }
  await env.FORM_KV.put('wmlib', JSON.stringify(lib));
  await env.FORM_KV.put('wmSeed4', JSON.stringify({ at: Date.now(), out }));
  return out;
}
async function seedSc(env) {
  if (await env.FORM_KV.get('scSeed1')) return 0;
  const lib = (await env.FORM_KV.get('sclib', 'json')) || {};
  let n = 0;
  for (const [k, v] of Object.entries(SC_SEED)) if (!lib[k]) { lib[k] = v; n++; }
  if (n) await env.FORM_KV.put('sclib', JSON.stringify(lib));
  await env.FORM_KV.put('scSeed1', String(Date.now()));
  return n;
}
async function catState(env) { const s = await env.FORM_KV.get('wmcatState', 'json'); return s && s.v === 2 ? s : { v: 2, qi: 0, start: 0, pass: 0, day: '', count: 0, rank: 0 }; }
// Dawson (2026-12-09): set it up but don't start importing until tomorrow, midnight Boise time (MST, UTC-7)
const CAT_START = Date.parse('2026-12-10T07:00:00Z');
// one small step: adds up to CAT_PER_RUN new foods (search + label macros), so each run stays well under Cloudflare's per-run request limits
async function catStep(env, force) {
  if (!env.CATALOG || !env.WALMART_CONSUMER_ID || !env.WALMART_PRIVATE_KEY) return { skipped: 'not set up' };
  if (Date.now() < CAT_START && !force) return { waiting: 'starts ' + new Date(CAT_START).toISOString() };
  const st = await catState(env), today = new Date().toISOString().slice(0, 10);
  if (st.day !== today) { st.day = today; st.count = 0; }
  if (st.count >= CAT_PER_DAY) return { done: 'daily limit', ...st };
  const maxStart = st.pass === 0 ? 75 : 975; // first pass: top 100 per aisle
  if (st.qi >= CAT_Q.length) { st.qi = 0; st.pass++; st.start = st.pass === 1 ? 100 : st.start; }
  const q = CAT_Q[st.qi];
  const r = await fetch(WM_API + `search?query=${encodeURIComponent(q)}&categoryId=${CAT_FOOD}&numItems=25&start=${st.start + 1}&responseGroup=full`, { headers: await wmHeaders(env) });
  if (!r.ok) { await env.FORM_KV.put('wmcatState', JSON.stringify(st)); return { error: 'Walmart ' + r.status, q }; }
  // Walmart-sold groceries only: no marketplace sellers, no "(6 pack)" / "2x |" reseller bundles, no baby formula or baby food
  const items = ((await r.json()).items || []).filter(it => it.itemId && !it.marketplace && /\/Food\//.test(it.categoryPath || '') && +it.salePrice > 0 && it.availableOnline !== false
    && !/^\s*(\(\s*\d+\s*(pack|pk|ct|count)\s*\)|\d+\s*x\s*\|)/i.test(it.name || '') && !/\b(formula|infant|baby|toddler)\b/i.test((it.name || '') + ' ' + (it.categoryPath || '')));
  const ids = items.map(it => String(it.itemId));
  const have = new Set(ids.length ? (await env.CATALOG.prepare(`SELECT id FROM wmcat WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results.map(x => x.id) : []);
  const fresh = items.filter(it => !have.has(String(it.itemId))), room = Math.min(CAT_PER_RUN, CAT_PER_DAY - st.count), now = Date.now();
  const add = [];
  for (const it of fresh.slice(0, room)) {
    const w = wmItem(it);
    const m = w.upc ? (await fdcByUpc(env, w.upc).catch(() => null)) || (await offByUpc(w.upc, true).catch(() => null)) : null;
    st.rank++;
    add.push(env.CATALOG.prepare('INSERT OR IGNORE INTO wmcat (id,name,brand,upc,pr,reg,per,u,wt,ppl,cat,q,rank,cal,p,c,f,msrc,oos,prAt,added) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(w.id, w.pn, w.brand, w.upc, w.pr, w.reg, w.per || null, w.u || null, w.wt || 0, w.ppl, (it.categoryPath || '').replace(/^Home Page\//, ''), q, st.rank,
        m ? m.cal : null, m ? m.p : null, m ? m.c : null, m ? m.f : null, m ? m.src : null, w.available ? 0 : 1, now, now));
  }
  if (add.length) await env.CATALOG.batch(add);
  st.count += add.length;
  // move on once this page has nothing new left (or the aisle runs out)
  if (fresh.length <= room) { if (items.length < 10 || st.start >= maxStart) { st.qi++; st.start = st.pass === 0 ? 0 : 100; } else st.start += 25; }
  await env.FORM_KV.put('wmcatState', JSON.stringify(st));
  return { q, added: add.length, today: st.count, aisle: st.qi, start: st.start, pass: st.pass };
}
// ---------- Whey protein powders (Dawson, 2026-12-13: "add any whey proteins from Walmart", every size and flavor as its own entry with its
// own label macros). Protein powder isn't in Walmart's Food category, so the aisle import never reaches it. This sweep searches the
// queries below (generic + the main brands), keeps whey protein POWDER tubs/bags only (no bars, shakes, drinks, single-serve packets or
// "(N pack)" bundles), Walmart-sold first when the same product also has a third-party listing, and adds up to WHEY_PER_RUN a run.
// It has its own once-a-minute cron run, separate from the 15-minute import, so the two never crowd one run's request limit.
const WHEY_Q = ['whey protein powder', 'whey protein isolate powder', 'Optimum Nutrition Gold Standard 100% Whey', 'Optimum Nutrition Gold Standard Isolate',
  'Thorne Whey Protein Isolate', 'Nutricost Whey Protein', 'Dymatize ISO100', 'Dymatize Elite 100% Whey', 'Isopure Whey Protein Isolate', 'Body Fortress Whey Protein',
  'Six Star Whey Protein', 'MuscleTech Nitro-Tech Whey', 'Rule 1 Whey', 'Ghost Whey Protein', 'Pure Protein Whey Powder', 'Premier Protein Powder Whey',
  'Muscle Milk Whey Protein Powder', 'Garden of Life Grass Fed Whey', 'Naked Whey Protein', 'Quest Protein Powder', 'BSN Syntha-6', 'Cellucor Whey Protein',
  'EAS 100% Whey Protein', 'Equate Whey Protein Powder', 'Orgain Grass Fed Whey Protein', 'Ascent Whey Protein', 'Transparent Labs Whey', 'Kaged Whey Protein',
  'Clean Simple Eats Whey', 'Bare Performance Nutrition Whey', 'Gold Standard Whey 5 lb', 'whey protein 5 lb', 'grass fed whey protein',
  // added 2026-12-13 at Dawson's ask (append only: the sweep's position is an index into this list)
  'Levels Grass Fed Whey Protein', 'Levels 100% Grass Fed Whey', 'Naked Nutrition Naked Whey'];
const WHEY_PER_RUN = 8, WHEY_PAGES = 4;
const WHEY_NOT = /\b(bars?|shakes?|drinks?|ready[- ]to[- ]drink|rtd|beverage|bottles?|cans?|cookies?|chips|crisps|puffs|pancakes?|cereal|water|gummies|capsules|tablets|creamer|ice cream|packets?|sticks?|single[- ]serve|samples?|travel|on[- ]the[- ]go|bundle|variety|shaker|bottle|vegan|plant[- ]based|pea protein|collagen|for (?:dogs|cats))\b|pack of|\(\s*\d+\s*(?:pack|pk|ct|count)\s*\)|^\s*\d+\s*x\b|\b\d+\s*x\s*\|/i;
// labels read from Dawson's screenshots (2026-12-13), used only for these exact products (same formula in every size of that flavor)
const WHEY_LABEL = [
  { re: /thorne/i, fl: /chocolate/i, iso: true, s: 30.2, cal: 100, p: 21, c: 4, f: 1 },
  { re: /optimum nutrition|\bon\b/i, fl: /double rich chocolate/i, gs: true, s: 31, cal: 120, p: 24, c: 3, f: 1.5 },
  { re: /nutricost/i, fl: /milk chocolate/i, iso: true, s: 38, cal: 140, p: 30, c: 2, f: 1 },
];
const wheyKey = n => String(n || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
function wheyLabel(name) {
  for (const L of WHEY_LABEL) if (L.re.test(name) && L.fl.test(name) && (L.iso ? /isolate/i.test(name) : /gold standard 100% whey/i.test(name) && !/isolate/i.test(name)))
    return { cal: +(L.cal * 100 / L.s).toFixed(1), p: +(L.p * 100 / L.s).toFixed(1), c: +(L.c * 100 / L.s).toFixed(1), f: +(L.f * 100 / L.s).toFixed(1), src: 'label' };
  return null;
}
// "24g Protein" / "21 grams of Easy-to-Digest Whey Protein" in a title is per scoop, not the tub size
const wheySz = n => String(n || '').replace(/\d+(?:\.\d+)?\s*(?:g|grams?)\b\s*(?:of\s+)?(?:[\w-]+\s+){0,3}?protein/ig, ' ');
async function catWhey(env) {
  if (!env.CATALOG || !env.WALMART_CONSUMER_ID) return { skipped: 'not set up' };
  const st = (await env.FORM_KV.get('wheyState', 'json')) || { qi: 0, start: 0, added: 0 };
  if (st.qi >= WHEY_Q.length) return { done: true, ...st };
  const q = WHEY_Q[st.qi];
  const r = await fetch(WM_API + `search?query=${encodeURIComponent(q)}&numItems=25&start=${st.start + 1}&responseGroup=full`, { headers: await wmHeaders(env) });
  if (!r.ok) return { error: 'Walmart ' + r.status, q };
  const raw = (await r.json()).items || [];
  // whey protein powder in a tub or bag (at least ~200 g), sold in grams; Walmart-sold listings first so they win a same-name tie
  const items = raw.filter(it => it.itemId && +it.salePrice > 0 && it.availableOnline !== false && /\bwhey\b/i.test(it.name || '') && /protein/i.test(it.name || '') && !WHEY_NOT.test(it.name || ''))
    .map(it => ({ it, w: { ...wmItem({ ...it, name: wheySz(it.name) }), pn: it.name } })).filter(x => x.w.u === 'g' && x.w.per >= 200)
    .sort((a, b) => (a.it.marketplace ? 1 : 0) - (b.it.marketplace ? 1 : 0));
  const ids = items.map(x => x.w.id);
  const have = new Set(ids.length ? (await env.CATALOG.prepare(`SELECT id FROM wmcat WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results.map(x => x.id) : []);
  const names = new Set((await env.CATALOG.prepare("SELECT name FROM wmcat WHERE q LIKE 'whey:%'").all()).results.map(x => wheyKey(x.name)));
  const fresh = items.filter(x => !have.has(x.w.id) && !names.has(wheyKey(x.w.pn)));
  const add = [], now = Date.now();
  for (const { it, w } of fresh.slice(0, WHEY_PER_RUN)) {
    if (names.has(wheyKey(w.pn))) continue; names.add(wheyKey(w.pn));
    const m = wheyLabel(w.pn) || (w.upc ? (await fdcByUpc(env, w.upc).catch(() => null)) || (await offByUpc(w.upc, true).catch(() => null)) : null);
    add.push(env.CATALOG.prepare('INSERT OR IGNORE INTO wmcat (id,name,brand,upc,pr,reg,per,u,wt,ppl,cat,q,rank,cal,p,c,f,msrc,oos,prAt,added) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(w.id, w.pn, w.brand, w.upc, w.pr, w.reg, w.per, 'g', 0, null, (it.categoryPath || '').replace(/^Home Page\//, ''), 'whey:' + q, 0,
        m ? m.cal : null, m ? m.p : null, m ? m.c : null, m ? m.f : null, m ? m.src : null, w.available ? 0 : 1, now, now));
  }
  if (add.length) await env.CATALOG.batch(add);
  st.added += add.length;
  if (fresh.length <= WHEY_PER_RUN) { if (raw.length < 25 || st.start >= (WHEY_PAGES - 1) * 25) { st.qi++; st.start = 0; } else st.start += 25; }
  await env.FORM_KV.put('wheyState', JSON.stringify(st));
  return { q, added: add.length, total: st.added, qi: st.qi, start: st.start };
}
// ---------- Other package sizes for every linked food (Dawson 2026-12-13: "give me the cheapest option BASED on how much I need").
// One food a minute: search Walmart's Food aisle for the food's name and keep other Walmart-sold sizes of the SAME food (every word of the
// food's name in the title, and no form word like powder/sauce/frozen/organic that the saved product doesn't have), sold in the same unit.
// They go in the food's alt list (up to 6, cheapest per size); the shopping list then buys the mix with the lowest total for the amount needed.
// Progress is kept in D1 (jobstate), and the food library is only written when a food's sizes change.
const ALT_FORM = /\b(powder(?:ed)?|salt|seasoning|sauce|bread|dried|dehydrated|frozen|canned|chips?|flakes?|paste|juice|oil|butter|spread|dressing|soup|mix|flavou?red|sugar[- ]free|diet|zero|light|lite|reduced|low[- ]fat|fat[- ]free|organic|roasted|toasted|smoked|seasoned|marinated|breaded|whole wheat|gluten[- ]free|keto|unsweetened|sweetened|vanilla|chocolate|strawberry|honey|cinnamon|garlic|onion|spicy|hot|mild|bbq|ranch|cheddar|mozzarella|parmesan|shredded|sliced|grated|crumbles|cubes?|whipped|jumbo|extra[- ]large|medium|small|boiled|liquid|whites?|yolks?|instant|minute|microwave|kids?|mini|bites?|sticks?|bars?|snack|cups?|pouch(?:es)?|single[- ]serve|variety|black|pink|himalayan|sea|coarse|grinder|dark|avocado|olive|potted|plant|bulbs?|heads?|yellow|burrito|fajita|street|super size|king size|no sugar added|simply|quick|wondra|self[- ]rising|cake|pastry|nonfat|non[- ]fat|fat free|whole milk)\b/g;
// milkfat / lean percentages (2% vs 4% cottage cheese, 93/7 vs 80/20 beef) must match: they're different foods with different macros
const altPct = t => [...new Set((String(t || '').toLowerCase().match(/\d+(?:\.\d+)?\s*%|\b\d{2}\s*\/\s*\d{1,2}\b/g) || []).map(x => x.replace(/\s/g, '')))];
const altWords = t => String(t || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2).map(w => w.replace(/(?:es|s)$/, ''));
// unit families: grams, millilitres, slices, or a count (eggs, rolls, patties...)
const altCls = u => { u = String(u || '').toLowerCase(); return u === 'g' ? 'g' : u === 'ml' ? 'ml' : /slice/.test(u) ? 'slice' : 'ct'; };
const ALT_PER_RUN = 5;
// single produce the search doesn't return: always looked up by id as well (lemon: Walmart lists the single one as "Fresh Bulk Yellow Lemons")
const ALT_PIN = { lemon: ['41752773'] };
async function altStep(env) {
  if (!env.CATALOG || !env.WALMART_CONSUMER_ID) return { skipped: 'not set up' };
  const row = await env.CATALOG.prepare("SELECT v FROM jobstate WHERE k='alt'").first().catch(() => null);
  let st = row ? JSON.parse(row.v) : null;
  // v2 (2026-12-13): counts too, 5 a minute, counted foods first. Redeployed 2026-12-13 after the first build sat in Cloudflare's queue.
  if (!st || st.v !== 7) st = { v: 7, i: 0, pass: 0, at: 0, done: 0 }; // v3: single produce ("Each") and "about N" bags count as pieces; v4: tsp/tbsp/scoop/bottle foods convert other sizes by weight; v5: more form words (black sesame, pink salt, garlic bulb, potted herb, tortilla sizes); v6: single lemons ("Fresh Bulk" = 1 piece, pinned id)
  const save = () => env.CATALOG.prepare("INSERT OR REPLACE INTO jobstate (k,v) VALUES ('alt',?)").bind(JSON.stringify(st)).run();
  if (st.done && Date.now() - st.at >= 7 * 864e5) { st.i = 0; st.done = 0; st.pass++; } // re-check every food once a week
  const lib0 = (await env.FORM_KV.get('wmlib', 'json')) || {};
  // between weekly passes, foods added since (no altlog row yet) get their sizes within a minute or two
  let fresh = null;
  if (st.done) { const seen = new Set((await env.CATALOG.prepare('SELECT k FROM altlog').all()).results.map(x => x.k));
    fresh = Object.keys(lib0).filter(k => !seen.has(k)).slice(0, ALT_PER_RUN); if (!fresh.length) return { waiting: 'weekly' }; }
  const keys = fresh || Object.keys(lib0).sort((a, b) => ((altCls(lib0[a] && lib0[a].u) === 'g' || altCls(lib0[a] && lib0[a].u) === 'ml') - (altCls(lib0[b] && lib0[b].u) === 'g' || altCls(lib0[b] && lib0[b].u) === 'ml')) || a.localeCompare(b));
  const changes = {}, out = [], logs = [];
  for (let n = 0; n < ALT_PER_RUN; n++) {
    if (fresh ? n >= fresh.length : st.i >= keys.length) { if (!fresh) { st.done = 1; st.at = Date.now(); } break; }
    const k = fresh ? fresh[n] : keys[st.i], v = lib0[k], cls = altCls(v && v.u);
    // hand-matched foods (NEW_FOODS) keep their own sizes: a name search would pull in cucumber salad, mint gum or squash ravioli
    if (NEW_FOODS[k] && v && NEW_FOODS[k].ids[v.id] != null) { if (!fresh) st.i++; logs.push(env.CATALOG.prepare('INSERT OR REPLACE INTO altlog (k,u,main,sizes,n,at) VALUES (?,?,?,?,?,?)').bind(k, String(v.u || ''), `${v.per || ''} ${v.u || ''} $${v.pr} ${v.pn || ''}`.slice(0, 200), 'hand-matched', (v.alt || []).length, Date.now())); continue; }
    // foods that can't have sizes still get a log row, so they aren't picked up again as new
    if (!v || !/^\d{5,14}$/.test(String(v.id)) || !(+v.per > 0) || v.wt) { if (!fresh) st.i++; logs.push(env.CATALOG.prepare('INSERT OR REPLACE INTO altlog (k,u,main,sizes,n,at) VALUES (?,?,?,?,?,?)').bind(k, String(v && v.u || ''), v && v.wt ? 'sold by weight' : 'no package size', '', -1, Date.now())); continue; }
    const q = k.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const r = await fetch(WM_API + `search?query=${encodeURIComponent(q)}&categoryId=${CAT_FOOD}&numItems=25&responseGroup=full`, { headers: await wmHeaders(env) });
    if (!r.ok) break; // same food again next minute
    if (!fresh) st.i++;
    // how many of this food's units are in one gram/mL of its saved package (from the package size in its name), for non-count units
    const mz = cls === 'ct' && !/\b(each|about\s+\d+)\b/i.test(String(v.pn || '')) ? wmPack(String(v.pn || '').replace(/\([^)]*[≈~][^)]*\)/g, ' '), '') : null;
    const conv = mz && /^(g|mL)$/.test(mz.u) && mz.per > 0 ? { u: mz.u, f: +v.per / mz.per } : null;
    const need = [...new Set(altWords(q))], mainForms = new Set((String(v.pn || '') + ' ' + k).toLowerCase().match(ALT_FORM) || []), mainPct = altPct(String(v.pn || '') + ' ' + k);
    let items = (await r.json()).items || [];
    const pin = (ALT_PIN[k] || []).filter(id => !items.some(it => String(it.itemId) === id));
    if (pin.length) { const pr = await fetch(WM_API + `items?ids=${pin.join(',')}`, { headers: await wmHeaders(env) }).catch(() => null);
      if (pr && pr.ok) items = items.concat((await pr.json()).items || []); }
    const cands = items.filter(it => it.itemId && String(it.itemId) !== String(v.id) && !it.marketplace && +it.salePrice > 0 && it.availableOnline !== false
        && !/^\s*(\(\s*\d+\s*(pack|pk|ct|count)\s*\)|\d+\s*x\s*\|)/i.test(it.name || '') && !/pack of \d|\(\d+\s*pack\)/i.test(it.name || ''))
      .filter(it => { const tw = new Set(altWords(it.name)); return (ALT_PIN[k] || []).includes(String(it.itemId)) || (need.every(w => tw.has(w)) && ((it.name || '').toLowerCase().match(ALT_FORM) || []).every(f => mainForms.has(f)) && altPct(it.name).every(x => mainPct.includes(x)) && mainPct.every(x => altPct(it.name).includes(x) || !altPct(it.name).length)); })
      .map(it => { const w = wmItem(it);
        // produce sold singly ("Fresh Lemon, Each") is 1 piece; a bag that says "(about 10 lemons)" is that many pieces
        if (cls === 'ct') { const ab = String(it.name || '').match(/\babout\s+(\d+)\b/i);
          if (ab) { w.per = +ab[1]; w.u = 'ct'; w.wt = 0; } else if ((/\beach\b/i.test(it.name || '') || /^\s*fresh\b.*\bbulk\b/i.test(it.name || '')) && !(w.per > 0 && w.u === 'ct')) { w.per = 1; w.u = 'ct'; w.wt = 0; }
          // foods measured in tsp, tbsp, scoops, bottles, containers...: the saved package's weight or volume (12 oz = 68 tsp) converts
          // another size of the same product line (a 6 oz jar = 34 tsp)
          // (same brand only: scoops and servings differ by brand)
          else if (conv && w.per > 0 && w.u === conv.u && altWords(it.name)[0] === altWords(v.pn)[0]) { w.per = Math.round(w.per * conv.f * 10) / 10; w.u = 'ct'; } }
        return w; })
      .filter(w => w.pr > 0 && w.per > 0 && !w.wt && altCls(w.u === 'slices' ? 'slice' : w.u) === cls);
    // the cheapest listing of each size (sizes within 3% count as the same), smallest sizes first, up to 6
    const bySize = [];
    for (const w of cands.sort((a, b) => a.pr - b.pr)) if (!bySize.some(x => Math.abs(x.per - w.per) <= 0.03 * Math.max(x.per, w.per))) bySize.push(w);
    const now = Date.now(), alt = bySize.sort((a, b) => a.per - b.per).slice(0, 6).map(w => ({ id: w.id, per: w.per, u: v.u, pr: Math.round(w.pr * 100) / 100, reg: Math.round((w.reg || w.pr) * 100) / 100, prAt: now, pn: w.pn }));
    if (JSON.stringify((v.alt || []).map(a => a.id).sort()) !== JSON.stringify(alt.map(a => a.id).sort())) changes[k] = alt;
    out.push(`${k}: ${alt.length}`);
    // a readable log of every food's sizes, so the result can be checked from D1
    logs.push(env.CATALOG.prepare('INSERT OR REPLACE INTO altlog (k,u,main,sizes,n,at) VALUES (?,?,?,?,?,?)').bind(k, String(v.u || ''), `${v.per} ${v.u} $${v.pr} ${v.pn || ''}`.slice(0, 200),
      alt.map(a => `${a.per} ${a.u} $${a.pr} ${a.pn}`.slice(0, 160)).join(' | '), alt.length, now));
  }
  if (Object.keys(changes).length) { const lib = (await env.FORM_KV.get('wmlib', 'json')) || {};
    for (const [k, alt] of Object.entries(changes)) if (lib[k]) { if (alt.length) lib[k].alt = alt; else delete lib[k].alt; }
    await env.FORM_KV.put('wmlib', JSON.stringify(lib)); }
  if (logs.length) await env.CATALOG.batch(logs).catch(() => {});
  await save();
  return { out, i: st.i, of: keys.length };
}
// keep catalog prices current: 2 x 20 of the oldest prices per run (~3,800 a day)
async function catPrices(env) {
  if (!env.CATALOG || !env.WALMART_CONSUMER_ID) return 0;
  const old = (await env.CATALOG.prepare('SELECT id FROM wmcat WHERE prAt < ? ORDER BY prAt LIMIT 40').bind(Date.now() - 20 * 3600e3).all()).results.map(x => x.id);
  let n = 0;
  for (let i = 0; i < old.length; i += 20) {
    const r = await fetch(WM_API + 'items?ids=' + old.slice(i, i + 20).join(','), { headers: await wmHeaders(env) });
    if (!r.ok) continue;
    const got = {}; for (const it of ((await r.json()).items || [])) { const w = wmItem(it); if (w.pr > 0) got[w.id] = w; }
    const now = Date.now();
    // items Walmart didn't return keep their price but are marked checked, so they don't block the queue
    await env.CATALOG.batch(old.slice(i, i + 20).map(id => got[id]
      ? env.CATALOG.prepare('UPDATE wmcat SET pr=?, reg=?, wt=?, ppl=?, oos=?, prAt=? WHERE id=?').bind(got[id].pr, got[id].reg, got[id].wt || 0, got[id].ppl, got[id].available ? 0 : 1, now, id)
      : env.CATALOG.prepare('UPDATE wmcat SET prAt=? WHERE id=?').bind(now, id)));
    n += Object.keys(got).length;
  }
  return n;
}
// ---------- Social media recipes: import a recipe from an Instagram / Facebook post (or any recipe page) as written, with its photo.
// sr:<user> = that person's list, si:<id> = a saved photo (served at /api/simg/<id>), sk:<key> = share key -> user (for the iPhone Shortcut), skf:<user> = their key.
const SR_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const BR_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const unent = s => String(s || '').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const htmlText = s => unent(String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const metaTag = (h, p) => { const m = h.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]*>`, 'i')); if (!m) return ''; const c = m[0].match(/content=["']([^"']*)["']/i); return c ? unent(c[1]) : ''; };
const jstr = s => { try { return JSON.parse('"' + s + '"'); } catch (e) { return ''; } };
const firstUrl = t => { const m = String(t || '').match(/https?:\/\/[^\s<>"']+/); return m ? m[0].replace(/[).,]+$/, '') : ''; };
const platOf = u => /instagram\.com|instagr\.am/i.test(u) ? 'Instagram' : /facebook\.com|fb\.watch|fb\.com/i.test(u) ? 'Facebook' : /tiktok\.com/i.test(u) ? 'TikTok' : (() => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } })();
async function getHtml(u, ua) {
  const r = await fetch(u, { headers: { 'user-agent': ua, 'accept': 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.9' }, redirect: 'follow' });
  return { ok: r.ok, url: r.url || u, html: r.ok ? (await r.text()).slice(0, 3e6) : '' };
}
// longest caption-like string in the page's embedded JSON
function jsonCaption(h) {
  let best = '';
  for (const re of [/"edge_media_to_caption":\{"edges":\[\{"node":\{"text":"((?:[^"\\]|\\.)*)"/g, /"caption":\{[^{}]*?"text":"((?:[^"\\]|\\.)*)"/g, /"message":\{"text":"((?:[^"\\]|\\.)*)"/g, /"(?:accessibility_caption|description)":"((?:[^"\\]|\\.){80,})"/g]) {
    let m; while ((m = re.exec(h))) { const s = jstr(m[1]); if (s.length > best.length) best = s; }
    if (best.length > 80) break;
  }
  return best;
}
// "123 likes, 4 comments - user on March 1, 2025: "caption"." -> caption
const ogCaption = d => { const m = d.match(/^[\s\S]*?\bon [A-Z][a-z]+ \d{1,2}, \d{4}:\s*["“]([\s\S]*)["”]\.?\s*$/); return (m ? m[1] : d).replace(/(?:\.\.\.|…)\s*(?:see )?more\s*$/i, '…').trim(); };
function ldRecipe(h) {
  const blocks = [...h.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  const find = o => { if (!o || typeof o !== 'object') return null; if (Array.isArray(o)) { for (const x of o) { const r = find(x); if (r) return r; } return null; }
    const t = o['@type']; if (t === 'Recipe' || (Array.isArray(t) && t.includes('Recipe'))) return o; return find(o['@graph']); };
  for (const b of blocks) { try { const r = find(JSON.parse(b)); if (r) return r; } catch (e) {} }
  return null;
}
const isoMin = d => { const m = String(d || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?/); if (!m) return ''; const t = (+m[1] || 0) * 60 + (+m[2] || 0); return t ? (t >= 60 ? `${Math.floor(t / 60)} hr${t % 60 ? ' ' + (t % 60) + ' min' : ''}` : t + ' min') : ''; };
// read the post: caption, photo and author. Instagram's embed page carries the full caption; Facebook shares the post's preview (og) tags with link crawlers.
async function readPost(u) {
  const out = { url: u, plat: platOf(u), cap: '', img: '', by: '', title: '' };
  const ig = u.match(/instagram\.com\/(?:[^/]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  if (ig) {
    out.url = `https://www.instagram.com/${ig[1] === 'reels' ? 'reel' : ig[1].toLowerCase()}/${ig[2]}/`;
    try {
      const e = await getHtml(`https://www.instagram.com/p/${ig[2]}/embed/captioned/`, BR_UA);
      const c = e.html.match(/<div class="Caption">([\s\S]*?)<div class="CaptionComments">/);
      if (c) { const by = c[1].match(/class="CaptionUsername"[^>]*>([^<]+)</); if (by) out.by = unent(by[1]).trim(); out.cap = htmlText(c[1].replace(/<a class="CaptionUsername"[\s\S]*?<\/a>/, '')); }
      if (!out.cap) out.cap = jsonCaption(e.html);
      const im = e.html.match(/<img[^>]+class="EmbeddedMediaImage"[^>]+src="([^"]+)"/) || e.html.match(/"display_url":"((?:[^"\\]|\\.)*)"/);
      if (im) out.img = im[0].startsWith('<img') ? unent(im[1]) : jstr(im[1]);
      if (!out.by) { const by = e.html.match(/class="UsernameText"[^>]*>([^<]+)</); if (by) out.by = unent(by[1]).trim(); }
    } catch (e) {}
  }
  if (!out.cap || !out.img) {
    for (const ua of [SR_UA, BR_UA]) {
      try {
        const p = await getHtml(out.url, ua); if (!p.html) continue;
        if (!ig) out.url = p.url;
        const ld = ldRecipe(p.html);
        if (ld) { out.ld = ld; out.title = out.title || unent(ld.name || ''); const im = Array.isArray(ld.image) ? ld.image[0] : ld.image; out.img = out.img || (typeof im === 'string' ? im : im && im.url) || ''; const a = Array.isArray(ld.author) ? ld.author[0] : ld.author; out.by = out.by || (a && (a.name || a)) || ''; }
        const jc = jsonCaption(p.html), od = ogCaption(metaTag(p.html, 'og:description') || metaTag(p.html, 'description'));
        const cap = jc.length > od.length ? jc : od; if (cap.length > out.cap.length) out.cap = cap;
        out.img = out.img || metaTag(p.html, 'og:image');
        out.title = out.title || metaTag(p.html, 'og:title');
        if (out.cap && out.img) break;
      } catch (e) {}
    }
  }
  if (!out.by && out.plat === 'Instagram') { const m = out.title.match(/^(.+?) on Instagram/); if (m) out.by = m[1]; }
  if (!out.by && out.plat === 'Facebook') { const m = out.title.match(/^(.+?) \| /) || out.title.match(/^(?:Reel|Video) by (.+)$/i); if (m) out.by = m[1]; }
  return out;
}
async function aiJson(env, models, messages, max) {
  for (const model of models) {
    try {
      const r = await env.AI.run(model, { messages, max_tokens: max, temperature: 0 });
      const t = r && (r.response ?? (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content));
      if (t && typeof t === 'object') return t;
      if (typeof t === 'string') { const m = t.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); }
    } catch (e) {}
  }
  return null;
}
// read caption text off screenshots of the post (the user expands "more" and screenshots it)
async function shotsText(env, shots) {
  const ask = 'These are screenshots of a recipe post on social media. Copy the recipe text exactly as written: title, ingredients with amounts, steps, servings and any macros. Reply with JSON only: {"text":string}. Keep the original wording and line breaks. Leave out likes, comments, buttons and the app interface.';
  const content = [{ type: 'text', text: ask }, ...shots.map(u => ({ type: 'image_url', image_url: { url: u } }))];
  const o = await aiJson(env, ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/mistralai/mistral-small-3.1-24b-instruct'], [{ role: 'user', content }], 1800);
  return o && typeof o.text === 'string' ? o.text.trim() : '';
}
// split a caption into a recipe. Wording is copied, never rewritten or made up.
const SR_ING = /^\s*(?:[-•*▪️◦✔️✅🔸🔹►▶︎·]+\s*)?(?:\d+(?:[.,/]\d+)?|[½⅓⅔¼¾⅛]|a |an |one |two |half )\s*(?:[½⅓⅔¼¾⅛])?\s*(?:-\s*\d+\s*)?(?:cups?|c\b|tbsps?|tablespoons?|tsps?|teaspoons?|g\b|grams?|kg|oz|ounces?|lbs?|pounds?|ml|l\b|scoops?|cans?|cloves?|large|medium|small|slices?|pinch|dash|packets?|sticks?|whole|eggs?|bananas?)?/i;
function heurRecipe(cap) {
  const L = cap.split(/\n+/).map(s => s.trim()).filter(Boolean), ing = [], steps = []; let mode = '';
  for (const s of L) {
    if (/^(?:🛒\s*)?ingredients?\b\s*:?\s*$/i.test(s.replace(/[^\w\s:]/g, '').trim())) { mode = 'i'; continue; }
    if (/^(?:directions|instructions|method|steps|how to make( it)?)\b\s*:?\s*$/i.test(s.replace(/[^\w\s:]/g, '').trim())) { mode = 's'; continue; }
    if (/^#\w/.test(s)) continue;
    if (/^\s*(?:step\s*)?\d+[.)]\s+\S/i.test(s) && mode !== 'i') { steps.push(s.replace(/^\s*(?:step\s*)?\d+[.)]\s+/i, '')); mode = 's'; continue; }
    if (mode === 's') { steps.push(s.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '')); continue; }
    if (mode === 'i' || SR_ING.test(s) && s.length < 90 && /\d|½|¼|¾|⅓/.test(s)) { ing.push(s.replace(/^\s*[-•*▪◦]\s*/, '')); if (!mode) mode = 'i'; continue; }
  }
  return { n: '', ing, steps };
}
async function structRecipe(env, cap, hint) {
  const ask = `Below is a recipe post from social media. Pull out the recipe EXACTLY as written. Copy the creator's own words for every ingredient and step. Do not rewrite, summarize, add, convert or invent anything; leave fields empty or null when the post doesn't say. Reply with JSON only:
{"title":string,"servings":number|null,"time":string|null,"ingredients":[string],"steps":[string],"notes":string|null,"per_serving":{"calories":number|null,"protein_g":number|null,"carbs_g":number|null,"fat_g":number|null}}
title: the dish name as the post gives it (no emojis, no hashtags). ingredients: one per line with its amount, as written. steps: in order, as written, without the leading number. notes: tips, swaps or storage text the creator wrote that isn't an ingredient or a step. per_serving: only if the post states macros (if it gives totals for the whole recipe and a serving count, use the per-serving numbers it gives; otherwise null). Leave out hashtags, calls to follow, comment or save.
${hint ? 'Page title: ' + hint + '\n' : ''}POST:
${cap.slice(0, 7000)}`;
  const o = await aiJson(env, ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct'], [{ role: 'user', content: ask }], 2500);
  const arr = a => Array.isArray(a) ? a.map(x => String(x || '').trim()).filter(Boolean).slice(0, 80).map(x => x.slice(0, 400)) : [];
  const num = (x, hi) => x == null || x === '' || isNaN(+x) ? null : Math.max(0, Math.min(hi, +x));
  const h = heurRecipe(cap);
  if (!o) return { ...h, ai: false };
  const ps = o.per_serving || {}, mac = [num(ps.calories, 5000), num(ps.protein_g, 500), num(ps.carbs_g, 1000), num(ps.fat_g, 500)];
  // keep the AI's split only where its lines really come from the post (copied, not rewritten), and it didn't drop lines the simple split found
  const nz = x => x.toLowerCase().replace(/[^a-z0-9]+/g, ''), nc = nz(cap), real = a => !a.length || a.filter(x => nc.includes(nz(x).slice(0, 40))).length >= a.length * 0.7;
  let ing = arr(o.ingredients), steps = arr(o.steps);
  if (!real(ing) || h.ing.length > ing.length + 1) ing = h.ing.length ? h.ing : real(ing) ? ing : [];
  if (!real(steps) || h.steps.length > steps.length + 1) steps = h.steps.length ? h.steps : real(steps) ? steps : [];
  return { n: String(o.title || '').replace(/#\w+/g, '').trim().slice(0, 120), sv: num(o.servings, 100), t: o.time ? String(o.time).slice(0, 40) : '', ing: ing.length ? ing : h.ing, steps: steps.length ? steps : h.steps,
    notes: o.notes ? String(o.notes).slice(0, 1500) : '', mac: mac[0] != null || mac[1] != null ? mac : null, ai: true };
}
async function saveImg(env, id, src) {
  try {
    let type = 'image/jpeg', buf;
    if (src.startsWith('data:image/')) { const m = src.match(/^data:(image\/[a-z+.-]+);base64,(.*)$/); if (!m) return ''; type = m[1]; buf = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0)).buffer; }
    else { const r = await fetch(src, { headers: { 'user-agent': BR_UA, 'accept': 'image/*' } }); if (!r.ok) return ''; type = (r.headers.get('content-type') || type).split(';')[0]; if (!type.startsWith('image/')) return ''; buf = await r.arrayBuffer(); }
    if (!buf.byteLength || buf.byteLength > 8e6) return '';
    await env.FORM_KV.put('si:' + id, buf, { metadata: { type } });
    return '/api/simg/' + id;
  } catch (e) { return ''; }
}
// build one recipe from a link and/or pasted caption and/or screenshots (+ optional photo)
async function srImport(env, { url: u0, text, shots, photo }) {
  const url = firstUrl(u0) || firstUrl(text);
  let cap = '';
  if (text) { cap = String(text).trim(); if (url && cap.replace(url, '').trim().length < 40) cap = ''; else if (url) cap = cap.replace(url, '').trim(); }
  const post = url ? await readPost(url) : { url: '', plat: '', cap: '', img: '', by: '', title: '' };
  if (Array.isArray(shots) && shots.length && env.AI) { const t = await shotsText(env, shots.slice(0, 4)); if (t.length > cap.length) cap = t; }
  if (!cap) cap = post.cap;
  const id = rand(9);
  let r = { n: '', ing: [], steps: [] };
  if (post.ld) {
    const ld = post.ld, steps = [];
    const walk = x => { if (!x) return; if (typeof x === 'string') steps.push(htmlText(x)); else if (Array.isArray(x)) x.forEach(walk); else if (x.itemListElement) walk(x.itemListElement); else if (x.text) steps.push(htmlText(x.text)); };
    walk(ld.recipeInstructions);
    const y = String(Array.isArray(ld.recipeYield) ? ld.recipeYield[0] : ld.recipeYield || '').match(/\d+/);
    r = { n: unent(ld.name || ''), sv: y ? +y[0] : null, t: isoMin(ld.totalTime || ld.cookTime), ing: (ld.recipeIngredient || []).map(x => htmlText(x)), steps, notes: '', mac: null };
    const nu = ld.nutrition; if (nu) { const g = v => { const m = String(v || '').match(/[\d.]+/); return m ? +m[0] : null; }; const mac = [g(nu.calories), g(nu.proteinContent), g(nu.carbohydrateContent), g(nu.fatContent)]; if (mac[0] != null) r.mac = mac; }
  } else if (cap) r = env.AI ? await structRecipe(env, cap, post.title) : heurRecipe(cap);
  const img = photo ? await saveImg(env, id, photo) : post.img ? await saveImg(env, id, post.img) : '';
  const name = r.n || (cap.split('\n').find(s => s.replace(/[^\w]/g, '').length > 3) || '').replace(/#\w+/g, '').replace(/[^\p{L}\p{N}\s'&,-]/gu, '').trim().slice(0, 80) || 'Recipe from ' + (post.plat || 'a link');
  return { id, n: name, by: String(post.by || '').slice(0, 60), plat: post.plat || '', url: post.url || url || '', img, cap: cap.slice(0, 8000),
    sv: r.sv || null, t: r.t || '', ing: r.ing || [], steps: r.steps || [], notes: r.notes || '', mac: r.mac || null, my: 0, at: Date.now(), need: !(r.ing && r.ing.length) };
}
const srList = async (env, user) => (await env.FORM_KV.get('sr:' + user, 'json')) || [];
const srPut = (env, user, list) => env.FORM_KV.put('sr:' + user, JSON.stringify(list.slice(0, 500)));
async function readBody(req) {
  const ct = req.headers.get('content-type') || '', txt = await req.text();
  if (/json/.test(ct) || /^\s*\{/.test(txt)) { try { const o = JSON.parse(txt); return typeof o === 'string' ? { url: o } : o; } catch (e) {} }
  if (/form-urlencoded/.test(ct)) { const p = new URLSearchParams(txt); return { url: p.get('url') || p.get('u') || '', text: p.get('text') || '' }; }
  return { url: txt, text: txt };
}

const same = (a, b) => { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };

export default {
  // daily price refresh (cron set in wrangler.jsonc)
  async scheduled(event, env, ctx) {
    if (event.cron === '17 11 * * *') ctx.waitUntil(refreshWmPrices(env));
    // whey powders (Dawson 2026-12-13: "do them now"): their own run every minute until the sweep is done, then it's a single KV read
    else if (event.cron === '* * * * *') ctx.waitUntil(catWhey(env).catch(() => {}).then(() => altStep(env)).catch(() => {}));
    else ctx.waitUntil(seedSc(env).catch(() => {}).then(() => seedWm(env)).catch(() => {}).then(() => seedNewFoods(env)).catch(() => {}).then(() => catStep(env)).catch(() => {}).then(() => catGeneric(env)).then(() => catPrices(env)).catch(() => {})); // every 15 min: food catalog
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      if (req.method === 'POST' && (url.pathname === '/api/signup' || url.pathname === '/api/login')) {
        const { user: u0, pass } = await req.json();
        const user = String(u0 || '').trim().toLowerCase();
        if (!NAME.test(user)) return json({ error: 'Username: 3–24 letters or numbers' }, 400);
        if (typeof pass !== 'string' || pass.length < 6 || pass.length > 200) return json({ error: 'Password must be at least 6 characters' }, 400);
        const rec = await env.FORM_KV.get('u:' + user, 'json');
        if (url.pathname === '/api/signup') {
          if (rec) return json({ error: 'That username is taken' }, 409);
          const salt = rand(16);
          await env.FORM_KV.put('u:' + user, JSON.stringify({ salt, hash: await hashPass(pass, salt), created: Date.now() }));
        } else {
          // slow down password guessing: 8 wrong tries locks that username for 15 minutes
          const lk = 'lf:' + user, fails = +(await env.FORM_KV.get(lk)) || 0;
          if (fails >= 8) return json({ error: 'Too many tries. Wait 15 minutes and try again.' }, 429);
          if (!rec || !same(await hashPass(pass, rec.salt), rec.hash)) {
            await env.FORM_KV.put(lk, String(fails + 1), { expirationTtl: 900 });
            return json({ error: 'Wrong username or password' }, 401);
          }
          if (fails) await env.FORM_KV.delete(lk);
        }
        return json({ user, token: await makeToken(env, user) });
      }
      // foods the family added from package labels, keyed by barcode
      const fm = url.pathname.match(/^\/api\/food\/(\d{6,14})$/);
      if (fm) {
        const key = 'f:' + fm[1].replace(/^0+/, '');
        if (req.method === 'GET') { const v = await env.FORM_KV.get(key); return v ? new Response(v, { headers: { 'content-type': 'application/json' } }) : json({ error: 'Not found' }, 404); }
        if (req.method === 'PUT') {
          if (!(await checkToken(env, req))) return json({ error: 'Please sign in' }, 401);
          const f = await req.json(), num = x => Math.max(0, Math.min(5000, +x || 0));
          if (!f || typeof f.n !== 'string' || !f.sv) return json({ error: 'Bad food' }, 400);
          const clean = { n: f.n.slice(0, 80), brand: String(f.brand || '').slice(0, 60), code: fm[1],
            sv: { g: f.sv.g ? num(f.sv.g) : null, label: String(f.sv.label || '1 serving').slice(0, 40), cal: num(f.sv.cal), p: num(f.sv.p), c: num(f.sv.c), f: num(f.sv.f) },
            per: f.per ? { cal: num(f.per.cal), p: num(f.per.p), c: num(f.per.c), f: num(f.per.f) } : null };
          await env.FORM_KV.put(key, JSON.stringify(clean));
          return json({ ok: true });
        }
      }
      // Walmart product links the family has matched to foods, shared so each food is linked once
      if (url.pathname === '/api/wm') {
        const sc = url.searchParams.get('store') === 'sc', libKey = sc ? 'sclib' : 'wmlib';
        const lib = (await env.FORM_KV.get(libKey, 'json')) || {};
        if (req.method === 'GET') return json(lib);
        if (req.method === 'PUT') {
          if (!(await checkToken(env, req))) return json({ error: 'Please sign in' }, 401);
          const b = await req.json(), n = String((b && b.n) || '').toLowerCase().slice(0, 80).trim();
          if (!n) return json({ error: 'Bad item' }, 400);
          if (b.id && (sc ? /^(?:[\w%.,'()-]{1,200}\/)?\d{5,14}$/ : /^\d{5,14}$/).test(String(b.id))) { lib[n] = { id: String(b.id), qty: Math.max(1, Math.min(50, parseInt(b.qty) || 1)) }; const per = parseFloat(b.per); if (per > 0 && per <= 100000) { lib[n].per = per; lib[n].u = String(b.u || '').slice(0, 16); }
            const pr = parseFloat(b.pr); if (pr > 0 && pr <= 10000) lib[n].pr = Math.round(pr * 100) / 100;
            const m = b.mac, mn = x => Math.max(0, Math.min(5000, +x || 0)); if (m && +m.s > 0 && +m.s <= 100000) lib[n].mac = { s: +m.s, u: String(m.u || '').slice(0, 16), cal: mn(m.cal), p: mn(m.p), c: mn(m.c), f: mn(m.f) };if (b.pn) lib[n].pn = String(b.pn).slice(0, 160);
            // other package sizes of the same food (e.g. a single lemon next to the 20-bag): the shopping list buys the cheapest mix that covers the amount needed
            if (Array.isArray(b.alt)) { const idOk = sc ? /^(?:[\w%.,'()-]{1,200}\/)?\d{5,14}$/ : /^\d{5,14}$/;
              const alt = b.alt.slice(0, 6).map(a => a && idOk.test(String(a.id)) && String(a.id) !== lib[n].id && +a.per > 0 && +a.per <= 100000 && +a.pr > 0 && +a.pr <= 10000
                ? { id: String(a.id), per: +a.per, u: String(a.u || '').slice(0, 16), pr: Math.round(+a.pr * 100) / 100, ...(a.pn ? { pn: String(a.pn).slice(0, 160) } : {}) } : null).filter(Boolean);
              if (alt.length) lib[n].alt = alt; } }
          else delete lib[n];
          await env.FORM_KV.put(libKey, JSON.stringify(lib));
          return json({ ok: true });
        }
      }
      // read a store product page screenshot (Walmart / Sam's Club app): name, price, package size and any nutrition shown
      if (url.pathname === '/api/product' && req.method === 'POST') {
        if (!env.AI) return json({ error: 'Screenshot reading is not set up' }, 503);
        const { image } = await req.json();
        if (typeof image !== 'string' || !image.startsWith('data:image/') || image.length > 6e6) return json({ error: 'Bad image' }, 400);
        const ask = 'This is a screenshot of a grocery product page (Walmart or Sam\'s Club). Reply with JSON only, no other text: {"name":string|null,"price":number|null,"size":string|null,"serving_text":string|null,"serving_size_g":number|null,"calories":number|null,"protein_g":number|null,"carbs_g":number|null,"fat_g":number|null}. name is the full product title. price is the current price in dollars for one item (not the per-unit or per-ounce price, not a crossed-out price). size is the package size or count as written, e.g. "18 ct" or "20 oz" (copy it from the title if that is where it is). The nutrition fields are per serving, only if a Nutrition Facts panel is visible. Use null for anything not shown.';
        const messages = [{ role: 'user', content: [{ type: 'text', text: ask }, { type: 'image_url', image_url: { url: image } }] }];
        let out = null;
        for (const model of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/mistralai/mistral-small-3.1-24b-instruct']) {
          try {
            const r = await env.AI.run(model, { messages, max_tokens: 400, temperature: 0 });
            let t = r && (r.response ?? (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content));
            if (t && typeof t === 'object') out = t;
            else if (typeof t === 'string') { const m = t.match(/\{[\s\S]*\}/); if (m) out = JSON.parse(m[0]); }
            if (out) break;
          } catch (e) {}
        }
        if (!out) return json({ error: "Couldn't read the screenshot" }, 422);
        const n = (x, hi) => (x == null || x === '' || isNaN(+x)) ? null : Math.max(0, Math.min(hi, +x)), str = (x, l) => x ? String(x).slice(0, l) : null;
        return json({ name: str(out.name, 160), price: n(out.price, 10000), size: str(out.size, 40), serving: str(out.serving_text, 40), g: n(out.serving_size_g, 5000),
          cal: n(out.calories, 5000), p: n(out.protein_g, 5000), c: n(out.carbs_g, 5000), f: n(out.fat_g, 5000) });
      }
      // read a Nutrition Facts label from a photo
      if (url.pathname === '/api/label' && req.method === 'POST') {
        if (!env.AI) return json({ error: 'Label reading is not set up' }, 503);
        const { image } = await req.json();
        if (typeof image !== 'string' || !image.startsWith('data:image/') || image.length > 4e6) return json({ error: 'Bad photo' }, 400);
        const ask = 'Read this Nutrition Facts label. Reply with JSON only, no other text: {"name":string|null,"serving_text":string|null,"serving_size_g":number|null,"calories":number|null,"protein_g":number|null,"carbs_g":number|null,"fat_g":number|null,"readable":boolean}. Use the per-serving column (the first column if there are two). serving_size_g is the gram (or ml) amount shown in parentheses next to the serving size. Use null for anything you cannot read clearly. Set readable to false if this is not a nutrition label.';
        const messages = [{ role: 'user', content: [{ type: 'text', text: ask }, { type: 'image_url', image_url: { url: image } }] }];
        let out = null;
        for (const model of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/mistralai/mistral-small-3.1-24b-instruct']) {
          try {
            const r = await env.AI.run(model, { messages, max_tokens: 300, temperature: 0 });
            let t = r && (r.response ?? (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content));
            if (t && typeof t === 'object') out = t;
            else if (typeof t === 'string') { const m = t.match(/\{[\s\S]*\}/); if (m) out = JSON.parse(m[0]); }
            if (out) break;
          } catch (e) {}
        }
        if (!out) return json({ error: "Couldn't read the label" }, 422);
        const n = x => (x == null || x === '' || isNaN(+x)) ? null : Math.max(0, Math.min(5000, +x));
        return json({ name: out.name ? String(out.name).slice(0, 80) : null, serving: out.serving_text ? String(out.serving_text).slice(0, 40) : null, g: n(out.serving_size_g),
          cal: n(out.calories), p: n(out.protein_g), c: n(out.carbs_g), f: n(out.fat_g), readable: out.readable !== false });
      }
      // USDA FoodData Central search, for phones that can't call it directly
      if (url.pathname === '/api/fdc' && req.method === 'GET') {
        const q = new URLSearchParams(url.search);
        q.set('api_key', env.FDC_KEY || q.get('api_key') || 'DEMO_KEY');
        const r = await fetch('https://api.nal.usda.gov/fdc/v1/foods/search?' + q.toString(), { cf: { cacheTtl: 86400, cacheEverything: true } });
        return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' } });
      }
      // Walmart official API lookup for the shared food library (signed-in only, to protect the daily call limit).
      //   GET /api/wmapi/status            -> whether the keys are set up
      //   GET /api/wmapi?q=great value eggs -> search (up to 25 results)
      //   GET /api/wmapi?ids=123,456        -> lookup by item id (up to 20)   ·  ?upc=078742370743 -> lookup by barcode
      //   add &nutr=1 to a lookup to attach USDA label macros (per 100 g / 100 mL) matched by barcode
      if (url.pathname === '/api/wmapi/refresh' && req.method === 'POST') {
        if (!(await checkToken(env, req))) return json({ error: 'Please sign in' }, 401);
        return json(await refreshWmPrices(env));
      }
      // Walmart food catalog: GET /api/wmcat?q=eggs[&n=20] (signed in) · /api/wmcat/status · POST /api/wmcat/step runs one step now
      if (url.pathname === '/api/wmcat/status') {
        if (!env.CATALOG) return json({ error: 'Catalog database is not connected' }, 503);
        const c = await env.CATALOG.prepare('SELECT COUNT(*) n, SUM(cal IS NOT NULL) mac, SUM(wt) wt FROM wmcat').first();
        return json({ ...c, state: await catState(env), aisles: CAT_Q.length });
      }
      if (url.pathname === '/api/wmcat/step' && req.method === 'POST') {
        if (!(await checkToken(env, req))) return json({ error: 'Please sign in' }, 401);
        const out = await catStep(env, url.searchParams.get('now') === '1');
        out.generic = await catGeneric(env);
        return json(out);
      }
      if (url.pathname === '/api/wmcat' && req.method === 'GET') {
        if (!(await checkToken(env, req))) return json({ error: 'Please sign in' }, 401);
        if (!env.CATALOG) return json({ error: 'Catalog database is not connected' }, 503);
        const words = (url.searchParams.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
        if (!words.length) return json({ items: [] });
        const n = Math.max(1, Math.min(50, parseInt(url.searchParams.get('n')) || 20));
        const rs = await env.CATALOG.prepare(`SELECT * FROM wmcat WHERE ${words.map(() => 'name LIKE ?').join(' AND ')} ORDER BY rank LIMIT ?`).bind(...words.map(w => '%' + w + '%'), n).all();
        return json({ items: rs.results });
      }
      // Walmart pickup/delivery points near a ZIP, for the cart link's storeId + ap (fresh items like eggs and meat only add
      // to the cart when it knows the store and pickup/delivery point). Public, cached a day. GET /api/wmapi/stores?zip=83401
      if (url.pathname === '/api/wmapi/stores' && req.method === 'GET') {
        const zip = (url.searchParams.get('zip') || '').replace(/\D/g, '').slice(0, 5);
        if (zip.length !== 5) return json({ error: 'Give a 5-digit zip' }, 400);
        if (!env.WALMART_CONSUMER_ID || !env.WALMART_PRIVATE_KEY) return json({ error: 'Walmart API keys are not set up yet' }, 503);
        const cache = caches.default, ck = new Request('https://wmapi.cache/stores3/' + zip);
        const hit = await cache.match(ck); if (hit) return json(await hit.json());
        const out = { zip };
        try {
          const r = await fetch('https://developer.api.walmart.com/api-proxy/service/affil/storeservice/v1/storeServiceLocator?storesLimit=10', {
            method: 'POST', headers: { ...(await wmHeaders(env)), 'content-type': 'application/json' },
            body: JSON.stringify({ payload: { postalCode: zip } }) });
          const t = await r.text(); out.locStatus = r.status;
          try { const d = JSON.parse(t); out.points = (d.payload?.accessPointList || []).map(a => ({ ap: a.accessPointId, name: a.accessPointName, store: a.fulfillmentStoreId, type: a.fulfillmentType, city: a.serviceAddress?.city, mi: a.distance?.measurementValue })); if (!out.points.length) out.locDetail = t.slice(0, 400); }
          catch { out.locDetail = t.slice(0, 400); }
        } catch (e) { out.locErr = String(e).slice(0, 200); }
        try {
          const r = await fetch(WM_API + 'stores?zip=' + zip, { headers: await wmHeaders(env) });
          const t = await r.text(); out.storesStatus = r.status;
          try { out.stores = (JSON.parse(t) || []).slice(0, 5).map(s => ({ no: s.no, name: s.name, city: s.city, street: s.streetAddress })); } catch { out.storesDetail = t.slice(0, 300); }
        } catch (e) { out.storesErr = String(e).slice(0, 200); }
        if (out.points?.length) await cache.put(ck, new Response(JSON.stringify(out), { headers: { 'cache-control': 'public, max-age=86400' } }));
        return json(out);
      }
      // How Walmart sells an item (offer id, offer type, cart link), to work out why the cart link skips fresh items.
      // Public, read-only, cached 6 h. GET /api/wmapi/offer?ids=421705528,160330922 (up to 10)
      if (url.pathname === '/api/wmapi/offer' && req.method === 'GET') {
        const ids = (url.searchParams.get('ids') || '').split(',').map(s => s.trim()).filter(s => /^\d{5,14}$/.test(s)).slice(0, 10);
        if (!ids.length) return json({ error: 'Give ids' }, 400);
        if (!env.WALMART_CONSUMER_ID || !env.WALMART_PRIVATE_KEY) return json({ error: 'Walmart API keys are not set up yet' }, 503);
        const path = 'items?ids=' + ids.join(','), cache = caches.default, ck = new Request('https://wmapi.cache/' + path);
        let data, hit = await cache.match(ck);
        if (hit) data = await hit.json();
        else {
          const r = await fetch(WM_API + path, { headers: await wmHeaders(env) }), t = await r.text();
          if (!r.ok) return json({ error: `Walmart API ${r.status}`, detail: t.slice(0, 300) }, 502);
          data = JSON.parse(t); await cache.put(ck, new Response(t, { headers: { 'cache-control': 'public, max-age=21600' } }));
        }
        const keep = ['itemId', 'parentItemId', 'name', 'offerId', 'offerType', 'addToCartUrl', 'availableOnline', 'stock', 'isTwoDayShippingEligible', 'shipToStore', 'freeShipToStore', 'marketplace', 'bundle', 'preOrder', 'standardShipRate', 'sellerInfo'];
        return json({ items: (data.items || []).map(it => Object.fromEntries(keep.filter(k => k in it).map(k => [k, it[k]]))), other: Object.keys((data.items || [])[0] || {}) });
      }
      if (url.pathname === '/api/wmapi/status') return json({ walmart: !!(env.WALMART_CONSUMER_ID && env.WALMART_PRIVATE_KEY), usda: !!env.FDC_KEY });
      if (url.pathname === '/api/wmapi' && req.method === 'GET') {
        if (!(await checkToken(env, req))) return json({ error: 'Please sign in' }, 401);
        if (!env.WALMART_CONSUMER_ID || !env.WALMART_PRIVATE_KEY) return json({ error: 'Walmart API keys are not set up yet' }, 503);
        const sp = url.searchParams, q = (sp.get('q') || '').trim().slice(0, 120), upc = (sp.get('upc') || '').replace(/\D/g, '').slice(0, 14);
        const ids = (sp.get('ids') || '').split(',').map(s => s.trim()).filter(s => /^\d{5,14}$/.test(s)).slice(0, 20);
        let path;
        if (ids.length) path = 'items?ids=' + ids.join(',');
        else if (upc) path = 'items?upc=' + upc;
        else if (q) { const n = Math.max(1, Math.min(25, parseInt(sp.get('n')) || 10)); path = `search?query=${encodeURIComponent(q)}&numItems=${n}&responseGroup=full` + (/^\d+$/.test(sp.get('cat') || '') ? '&categoryId=' + sp.get('cat') : ''); }
        else return json({ error: 'Give q, ids or upc' }, 400);
        const zip = (sp.get('zip') || '').replace(/\D/g, '').slice(0, 5); if (zip.length === 5) path += '&zipCode=' + zip;
        if (env.WALMART_PUBLISHER_ID) path += '&publisherId=' + encodeURIComponent(env.WALMART_PUBLISHER_ID);
        // same query within 6 hours comes from Cloudflare's cache instead of using another Walmart call
        const cache = caches.default, ck = new Request('https://wmapi.cache/' + path);
        let data = null, hit = await cache.match(ck);
        if (hit) data = await hit.json();
        else {
          const r = await fetch(WM_API + path, { headers: await wmHeaders(env) });
          const txt = await r.text();
          if (!r.ok) return json({ error: `Walmart API ${r.status}`, detail: txt.slice(0, 300), retryAfter: r.headers.get('retry-after') }, r.status === 429 ? 429 : 502);
          data = JSON.parse(txt);
          await cache.put(ck, new Response(txt, { headers: { 'cache-control': 'public, max-age=21600' } }));
        }
        const items = (data.items || []).map(wmItem);
        if (sp.get('nutr') === '1' && !q) for (const it of items) it.mac = it.upc ? (await fdcByUpc(env, it.upc).catch(() => null)) || (await offByUpc(it.upc).catch(() => null)) : null;
        return json({ total: data.totalResults ?? items.length, items });
      }
      // workout partners: two signed-in people share a short code for the day. Each logs their own sets in their own account;
      // every finished set is also posted here so the partner's phone can show it (and how to change the plates).
      // pr:<code> = {a, b, t} (who is paired) · pe:<code>:<user> = that person's recent sets (one writer per key, so no lost updates)
      const pm = url.pathname.match(/^\/api\/pair(?:\/([A-Z0-9]{6}))?(?:\/(join|set))?$/);
      if (pm) {
        const user = await checkToken(env, req);
        if (!user) return json({ error: 'Please sign in first' }, 401);
        const TTL = { expirationTtl: 12 * 3600 };
        if (!pm[1] && req.method === 'POST') {
          const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
          let code = '';
          for (let i = 0; i < 5 && !code; i++) {
            const c = [...crypto.getRandomValues(new Uint8Array(6))].map(v => ABC[v % ABC.length]).join('');
            if (!(await env.FORM_KV.get('pr:' + c))) code = c;
          }
          if (!code) return json({ error: 'Try again' }, 503);
          await env.FORM_KV.put('pr:' + code, JSON.stringify({ a: user, b: null, t: Date.now() }), TTL);
          return json({ code });
        }
        if (!pm[1]) return json({ error: 'Not found' }, 404);
        const key = 'pr:' + pm[1], rec = await env.FORM_KV.get(key, 'json');
        if (!rec) return json({ error: 'That code has ended or is wrong' }, 404);
        if (pm[2] === 'join' && req.method === 'POST') {
          if (rec.a === user) return json({ error: "That's your own code. Your partner enters it on their phone." }, 400);
          if (rec.b && rec.b !== user) return json({ error: 'Someone already joined with that code' }, 409);
          rec.b = user;
          await env.FORM_KV.put(key, JSON.stringify(rec), TTL);
          return json({ partner: rec.a });
        }
        if (rec.a !== user && rec.b !== user) return json({ error: 'Not your pairing' }, 403);
        const partner = rec.a === user ? rec.b : rec.a;
        if (pm[2] === 'set' && req.method === 'POST') {
          const b = await req.json(), n = x => Math.max(-2000, Math.min(5000, +x || 0));
          if (!b || typeof b.ex !== 'string') return json({ error: 'Bad set' }, 400);
          const ek = `pe:${pm[1]}:${user}`, ev = ((await env.FORM_KV.get(ek, 'json')) || []).filter(e => !(e.ex === b.ex.slice(0, 80) && e.j === (b.j | 0)));
          ev.push({ ex: b.ex.slice(0, 80), j: Math.max(0, Math.min(30, b.j | 0)), w: n(b.w), r: n(b.r), u: String(b.u || 'lb').slice(0, 12), ...(b.bw ? { bw: 1 } : {}), ...(['min', 'sec'].includes(b.ru) ? { ru: b.ru } : {}), t: Date.now() });
          await env.FORM_KV.put(ek, JSON.stringify(ev.slice(-40)), TTL);
          return json({ ok: true });
        }
        if (req.method === 'GET') {
          const ev = partner ? (await env.FORM_KV.get(`pe:${pm[1]}:${partner}`, 'json')) || [] : [];
          const since = +url.searchParams.get('since') || 0;
          return json({ a: rec.a, b: rec.b, partner, ev: ev.filter(e => e.t > since), now: Date.now() });
        }
        if (req.method === 'DELETE') {
          await env.FORM_KV.delete(key);
          return json({ ok: true });
        }
      }
      // ---------- social media recipes
      const sim = url.pathname.match(/^\/api\/simg\/([A-Za-z0-9_-]{6,20})$/);
      if (sim && req.method === 'GET') {
        const { value, metadata } = await env.FORM_KV.getWithMetadata('si:' + sim[1], 'arrayBuffer');
        if (!value) return new Response('Not found', { status: 404 });
        return new Response(value, { headers: { 'content-type': (metadata && metadata.type) || 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
      }
      // the iPhone Shortcut in the Share menu posts the shared link here with the person's share key; the reply is shown as the Shortcut's notification
      const shm = url.pathname.match(/^\/api\/share\/([A-Za-z0-9_-]{16,40})$/);
      if (shm && req.method === 'POST') {
        const txt = (s, st = 200) => new Response(s, { status: st, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
        const user = await env.FORM_KV.get('sk:' + shm[1]);
        if (!user) return txt('This FORM share key is old. Open FORM › Meals › Recipes and set up the Share button again.', 403);
        const b = await readBody(req);
        if (!firstUrl(b.url) && !firstUrl(b.text) && !(b.text && b.text.length > 40)) return txt("Nothing to save. Share a post's link to FORM.", 400);
        const it = await srImport(env, { url: b.url, text: b.text && b.text !== b.url ? b.text : '' });
        const list = await srList(env, user); list.unshift(it); await srPut(env, user, list);
        return txt(it.need ? `Saved the link to FORM. Open Recipes to add the recipe text (the post's caption couldn't be read).` : `Saved to FORM: ${it.n} (${it.ing.length} ingredients${it.img ? ', with photo' : ''})`);
      }
      if (url.pathname === '/api/srec' || url.pathname.startsWith('/api/srec/')) {
        const user = await checkToken(env, req);
        if (!user) return json({ error: 'Please sign in again' }, 401);
        const sub = url.pathname.slice('/api/srec'.length).replace(/^\//, '');
        if (sub === '' && req.method === 'GET') return json({ list: await srList(env, user) });
        if (sub === 'key') {
          let k = await env.FORM_KV.get('skf:' + user);
          if (!k || req.method === 'POST') { if (k) await env.FORM_KV.delete('sk:' + k); k = rand(18); await env.FORM_KV.put('sk:' + k, user); await env.FORM_KV.put('skf:' + user, k); }
          return json({ key: k, url: `${url.origin}/api/share/${k}` });
        }
        if (sub === 'import' && req.method === 'POST') {
          const b = await req.json();
          if (b.shots && (!Array.isArray(b.shots) || b.shots.some(s => typeof s !== 'string' || !s.startsWith('data:image/') || s.length > 5e6))) return json({ error: 'Bad screenshot' }, 400);
          if (b.photo && (typeof b.photo !== 'string' || !b.photo.startsWith('data:image/') || b.photo.length > 6e6)) return json({ error: 'Bad photo' }, 400);
          const it = await srImport(env, { url: b.url, text: b.text, shots: b.shots, photo: b.photo });
          const list = await srList(env, user);
          if (b.id) { const i = list.findIndex(x => x.id === b.id); if (i < 0) return json({ error: 'Not found' }, 404); const old = list[i];
            // re-read into an existing card: keep its id, rating, link and photo unless the new read found better
            list[i] = { ...it, id: old.id, my: old.my, at: old.at, url: it.url || old.url, plat: it.plat || old.plat, by: it.by || old.by, img: it.img || old.img, n: it.need && old.n ? old.n : it.n }; await srPut(env, user, list); return json({ item: list[i] }); }
          list.unshift(it); await srPut(env, user, list); return json({ item: it });
        }
        const one = sub.match(/^([A-Za-z0-9_-]{6,20})$/);
        if (one) {
          const list = await srList(env, user), i = list.findIndex(x => x.id === one[1]);
          if (i < 0) return json({ error: 'Not found' }, 404);
          if (req.method === 'DELETE') { list.splice(i, 1); await srPut(env, user, list); await env.FORM_KV.delete('si:' + one[1]).catch(() => {}); return json({ ok: true }); }
          if (req.method === 'PUT') {
            const b = await req.json(), it = list[i], s = (v, l) => String(v || '').slice(0, l), a = v => Array.isArray(v) ? v.map(x => s(x, 400).trim()).filter(Boolean).slice(0, 80) : undefined;
            if (b.my != null) it.my = Math.max(0, Math.min(5, Math.round(+b.my) || 0));
            if (b.n != null) it.n = s(b.n, 120) || it.n;
            if (b.by != null) it.by = s(b.by, 60);
            if (b.ing) it.ing = a(b.ing); if (b.steps) it.steps = a(b.steps);
            if (b.notes != null) it.notes = s(b.notes, 1500);
            if (b.sv != null) it.sv = +b.sv > 0 ? Math.min(100, +b.sv) : null;
            if (b.t != null) it.t = s(b.t, 40);
            if (b.mynote != null) it.mynote = s(b.mynote, 1000);
            if (b.photo && typeof b.photo === 'string' && b.photo.startsWith('data:image/') && b.photo.length < 6e6) it.img = (await saveImg(env, it.id + Date.now().toString(36).slice(-3), b.photo)) || it.img;
            it.need = !(it.ing && it.ing.length);
            await srPut(env, user, list); return json({ item: it });
          }
        }
        return json({ error: 'Not found' }, 404);
      }
      if (url.pathname === '/api/history') {
        // earlier saved copies of your own data: GET lists them, GET ?t=<updated> returns one
        const user = await checkToken(env, req);
        if (!user) return json({ error: 'Please sign in again' }, 401);
        const t = url.searchParams.get('t');
        if (t) {
          if (!/^\d+$/.test(t)) return json({ error: 'Bad time' }, 400);
          const v = await env.FORM_KV.get('h:' + user + ':' + t);
          return v ? json({ data: JSON.parse(v), updated: +t }) : json({ error: 'Not found' }, 404);
        }
        const list = await env.FORM_KV.list({ prefix: 'h:' + user + ':' });
        return json({ copies: list.keys.map(k => ({ updated: (k.metadata && k.metadata.updated) || +k.name.split(':').pop(), size: k.metadata && k.metadata.size })).sort((a, b) => b.updated - a.updated) });
      }
      if (url.pathname === '/api/data') {
        const user = await checkToken(env, req);
        if (!user) return json({ error: 'Please sign in again' }, 401);
        if (req.method === 'GET') {
          const { value, metadata } = await env.FORM_KV.getWithMetadata('d:' + user);
          return json({ data: value ? JSON.parse(value) : null, updated: (metadata && metadata.updated) || 0 });
        }
        if (req.method === 'PUT') {
          const txt = await req.text();
          if (txt.length > MAX) return json({ error: 'Too large' }, 413);
          const d = JSON.parse(txt);
          if (!d || !d.plan || !d.lib) return json({ error: 'Not FORM data' }, 400);
          const updated = Date.now();
          // never save over a newer copy: x-base is the copy this phone's data was built on. If another phone or the
          // home-screen app saved since then, send back the newer copy so the app can merge both instead of overwriting.
          const base = req.headers.get('x-base') || '0';
          const cur = await env.FORM_KV.getWithMetadata('d:' + user);
          if (base !== 'force' && cur.value) {
            const cu = (cur.metadata && cur.metadata.updated) || 0;
            if (cu > (+base || 0)) return json({ error: 'Another copy of FORM saved newer changes. Merging…', data: JSON.parse(cur.value), updated: cu }, 409);
          }
          // keep the copy being replaced for 60 days (h:<user>:<when it was saved>), so a bad sync can always be undone
          const prev = await env.FORM_KV.getWithMetadata('d:' + user);
          if (prev.value) {
            const pu = (prev.metadata && prev.metadata.updated) || updated - 1;
            await env.FORM_KV.put('h:' + user + ':' + pu, prev.value, { expirationTtl: 60 * 86400, metadata: { updated: pu, size: prev.value.length } });
          }
          await env.FORM_KV.put('d:' + user, txt, { metadata: { updated } });
          return json({ ok: true, updated });
        }
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: 'Server error' }, 500);
    }
  }
};
