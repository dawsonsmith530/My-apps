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
const same = (a, b) => { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };

export default {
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
            const pr = parseFloat(b.pr); if (pr > 0 && pr <= 10000) lib[n].pr = Math.round(pr * 100) / 100; }
          else delete lib[n];
          await env.FORM_KV.put(libKey, JSON.stringify(lib));
          return json({ ok: true });
        }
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
