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
  const ids = [...new Set(Object.values(lib0).map(v => v && v.id).filter(id => /^\d{5,14}$/.test(id)))];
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
  for (const v of Object.values(lib)) {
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
const same = (a, b) => { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };

export default {
  // daily price refresh (cron set in wrangler.jsonc)
  async scheduled(event, env, ctx) {
    if (event.cron === '17 11 * * *') ctx.waitUntil(refreshWmPrices(env));
    else ctx.waitUntil(catStep(env).then(() => catGeneric(env)).then(() => catPrices(env)).catch(() => {})); // every 15 min: food catalog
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
            const m = b.mac, mn = x => Math.max(0, Math.min(5000, +x || 0)); if (m && +m.s > 0 && +m.s <= 100000) lib[n].mac = { s: +m.s, u: String(m.u || '').slice(0, 16), cal: mn(m.cal), p: mn(m.p), c: mn(m.c), f: mn(m.f) };if (b.pn) lib[n].pn = String(b.pn).slice(0, 160); }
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
          ev.push({ ex: b.ex.slice(0, 80), j: Math.max(0, Math.min(30, b.j | 0)), w: n(b.w), r: n(b.r), u: String(b.u || 'lb').slice(0, 8), t: Date.now() });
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
