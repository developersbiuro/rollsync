/* RollSync PWA (installable desktop + mobile app) — single source for
   the web app manifest and the service worker. The Vite plugin in
   vite.config.js emits these as real files at build time
   (/manifest.webmanifest, /sw.js, /icons/*.png) so the repo stays
   text-only for snapshot pushes. server/test/pwa.test.js imports this
   module and asserts the installability + safety contract:
   - API/auth responses are NEVER cached (network-only for /api/),
   - only the app shell + hashed static assets are cached,
   - cache is versioned per build, old caches are deleted on activate,
     so an installed app can never get stuck on a stale version. */

export const PWA_MANIFEST = {
  name: 'RollSync — Smart Attendance System',
  short_name: 'RollSync',
  description:
    'Smart university attendance: QR card scanning, lecture-wise attendance, leave, reports — Govt. Graduate College Samanabad Faisalabad.',
  lang: 'en',
  dir: 'ltr',
  id: '/',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  background_color: '#0a1f44',
  theme_color: '#0a1f44',
  categories: ['education', 'productivity'],
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

export function serviceWorkerSource(buildId) {
  return `/* RollSync service worker — build ${buildId}.
   Shell + hashed assets cached; /api/ is network-only, always. */
const CACHE = 'rollsync-shell-${buildId}';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      /* Do NOT skipWaiting here: the new worker must stay WAITING
         so the Refresh banner's one click activates it and reloads
         (owner 2026-12-22: Refresh felt broken / multi-click). */
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => {
        /* Keep the previous shell cache too: a page still running
           the old build must be able to lazy-load its hashed
           chunks after login — deleting them mid-session crashed
           the app on the owner's phone (2026-12-19). Older than
           one generation is still cleaned up. */
        const shells = keys.filter((k) => k.startsWith('rollsync-shell-') && k !== CACHE);
        const keep = shells.length ? shells[shells.length - 1] : null;
        return Promise.all(keys.filter((k) => k !== CACHE && k !== keep).map((k) => caches.delete(k)));
      })
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  /* API + auth: network-only, never cached. Attendance, sessions and
     every record always come from the live server. */
  if (url.pathname.startsWith('/api/')) return;
  /* Downloads (.exe/.apk/.zip) and Range requests: network-only.
     The fast desktop download fetches Range chunks; routing them
     through the shell cache can serve a stale/short copy and
     cache.put rejects 206 responses (owner 2026-12-22). */
  if (req.headers.has('range') || /\\.(exe|apk|zip)$/i.test(url.pathname)) return;

  /* Page loads: fresh HTML first (new deploys show immediately),
     cached shell only when the network is gone. */
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  /* Hashed build assets are immutable: cache-first. */
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }))
    );
    return;
  }

  /* Everything else same-origin (manifest, icons): stale-while-revalidate. */
  event.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || network;
    })
  );
});
`;
}
