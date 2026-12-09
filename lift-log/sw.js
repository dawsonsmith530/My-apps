// FORM offline support: keeps a copy of the app on the phone so it opens with no signal.
// - The page itself: try the network first (so updates show up right away), fall back to the saved copy
//   if there's no signal or the network takes longer than a few seconds.
// - Pictures, exercise list, icons, fonts: use the saved copy instantly, refresh it in the background.
// - /api/ (sign-in, sync, food lookups) is never cached; the app already saves data locally and syncs later.
const SHELL = 'form-shell-v1';
const RUNTIME = 'form-runtime-v1';
const EXTRA = 'form-extra-v1'; // pictures from other sites (exercise demos), capped
const EXTRA_MAX = 100;
const PAGE = new URL('./', self.location).href; // /lift-log/
const PRECACHE = [
  './', 'manifest.webmanifest', 'exercises.json',
  'icon-180.png', 'icon-192.png', 'icon-512.png', 'mascot.png', 'mascot-rest.png',
  'bear-cheer.png', 'bear-encourage.png', 'bear-flex.png', 'bear-fuel.png', 'bear-nudge.png',
  'bear-proud.png', 'bear-ready.png', 'bear-rest.png', 'bear-think.png', 'bear-victory.png',
  'https://fonts.googleapis.com/css2?family=Michroma&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap'
];
const NET_WAIT = 4000;

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    // one missing file shouldn't stop the rest from being saved
    await Promise.all(PRECACHE.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keep = [SHELL, RUNTIME, EXTRA];
    for (const k of await caches.keys()) if (k.startsWith('form-') && !keep.includes(k)) await caches.delete(k);
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable().catch(() => {});
    await self.clients.claim();
  })());
});

const timeout = (p, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('slow')), ms); p.then(v => { clearTimeout(t); res(v) }, e => { clearTimeout(t); rej(e) }); });

async function page(e) {
  const c = await caches.open(SHELL);
  const net = (async () => {
    const r = (await e.preloadResponse) || await fetch(e.request, { cache: 'no-store' });
    if (r && r.ok) await c.put(PAGE, r.clone());
    return r;
  })();
  e.waitUntil(net.catch(() => {}));
  try { return await timeout(net, NET_WAIT); }
  catch (err) {
    const hit = await c.match(PAGE);
    if (hit) return hit;
    return net; // nothing saved yet: wait for the network
  }
}

// saved copy right away, refreshed in the background
async function swr(e, cacheName, cap) {
  const c = await caches.open(cacheName);
  const hit = (await c.match(e.request)) || (cacheName === RUNTIME && await caches.match(e.request));
  const net = fetch(e.request).then(async r => {
    if (r && (r.ok || r.type === 'opaque')) {
      await c.put(e.request, r.clone());
      if (cap) { const ks = await c.keys(); for (let i = 0; i < ks.length - cap; i++) await c.delete(ks[i]); }
    }
    return r;
  });
  if (hit) { e.waitUntil(net.catch(() => {})); return hit; }
  return net;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/api/')) return;
    if (req.mode === 'navigate') { e.respondWith(page(e)); return; }
    if (url.pathname.startsWith(new URL(PAGE).pathname)) { e.respondWith(swr(e, RUNTIME)); return; }
    return;
  }
  if (/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) { e.respondWith(swr(e, RUNTIME)); return; }
  if (req.destination === 'image') { e.respondWith(swr(e, EXTRA, EXTRA_MAX)); return; }
});
