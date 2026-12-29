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

export function serviceWorkerSource(buildId, assets = []) {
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
/* Hashed JS/CSS chunks of THIS build, precached at install
   (owner 2026-12-28: app blank/slow on open). Before this the
   shell cache held only HTML+icons, so every deploy made the
   next open re-download the whole bundle on a slow connection
   before anything could paint. Precaching happens in the
   background after first load; repeat opens then run entirely
   from cache. Individual adds (not addAll) so one failed chunk
   cannot abort the whole precache. */
const ASSETS = ${JSON.stringify(assets)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL)
        .then(() => Promise.allSettled(ASSETS.map((u) => cache.add(u)))))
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


/* Fast desktop download INSIDE Chrome's download list (owner
   2026-12-23: "Chrome list + fast dono"). The button is a plain
   anchor to /__fast/<file>, so Chrome's download manager owns it
   (visible in chrome://downloads, pause/resume). This worker
   intercepts that URL and streams parallel 256 KB Range chunks from
   four hostnames (one hostname = one HTTP/2 connection, which
   crawled at 3.2 KB/s on the owner's net) into the download.
   A Range request from Chrome (resume) streams only that slice. */
const FAST_FILES = ['RollSync-Teacher-Setup-1.0.8.exe', 'RollSync-Admin-Setup-1.0.9.exe', 'RollSync-Teacher-Setup-1.0.7.exe', 'RollSync-Admin-Setup-1.0.8.exe', 'RollSync-Teacher-Setup-1.0.6.exe', 'RollSync-Admin-Setup-1.0.7.exe', 'RollSync-Admin-Setup-1.0.6.exe', 'RollSync-Teacher-Setup-1.0.5.exe', 'RollSync-Admin-Setup-1.0.5.exe', 'RollSync-Teacher-Setup-1.0.4.exe'];
const FAST_HOSTS = ['', 'https://qattend.vercel.app', 'https://qattend.malac.pp.ua', 'https://g4a1j0psga1djb3b.public.blob.vercel-storage.com'];
async function fastChunk(file, start, end, seed) {
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const host = FAST_HOSTS[(seed + attempt) % FAST_HOSTS.length];
    const ctrl = new AbortController();
    try {
      const res = await fetch(host + '/' + file, { headers: { Range: 'bytes=' + start + '-' + end }, signal: ctrl.signal, credentials: 'omit', priority: 'high' });
      if (res.status !== 206) throw new Error('range ' + res.status);
      const reader = res.body.getReader();
      const parts = []; let got = 0;
      /* Idle timeout ONLY: abort if NO byte arrives for 15s.
         The old code armed a 5s abort timer on every read and
         never cleared it, so any 1 MB chunk taking >5s total
         (owner net ~20-60 KB/s per connection = 17-50s/chunk)
         was aborted mid-flow and retried forever — downloads
         crawled at 19-28 KB/s despite 5.4 Mbps (2026-12-23). */
      let idle = null;
      const armIdle = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), 15000); };
      try {
        armIdle();
        for (;;) {
          const read = await reader.read();
          if (read.done) break;
          armIdle();
          parts.push(read.value); got += read.value.length;
        }
      } finally { clearTimeout(idle); }
      if (got !== end - start + 1) throw new Error('short chunk ' + got);
      const out = new Uint8Array(got); let off = 0;
      for (const part of parts) { out.set(part, off); off += part.length; }
      return out;
    } catch (e) { lastErr = e; try { ctrl.abort(); } catch (_) {} await new Promise((r) => setTimeout(r, 250 * (attempt + 1))); }
  }
  throw lastErr || new Error('chunk failed');
}
async function fastDownloadResponse(req, file) {
  const probe = await fetch('/' + file, { headers: { Range: 'bytes=0-0' } });
  const cr = probe.headers.get('content-range') || '';
  const total = parseInt((cr.split('/')[1] || ''), 10);
  if (!total) return fetch('/' + file);
  let start = 0, end = total - 1, status = 200;
  const range = req.headers.get('range');
  const m = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (m && (m[1] || m[2])) {
    if (m[1]) start = parseInt(m[1], 10);
    if (m[2]) end = Math.min(parseInt(m[2], 10), total - 1);
    if (!m[1] && m[2]) { start = Math.max(0, total - parseInt(m[2], 10)); end = total - 1; }
    status = 206;
  }
  const CHUNK = 262144, WINDOW = 32;
  const count = Math.ceil((end - start + 1) / CHUNK);
  const pending = new Map();
  let nextStart = 0, nextSend = 0;
  const launch = () => {
    while (nextStart < count && nextStart < nextSend + WINDOW) {
      const i = nextStart++;
      const cs = start + i * CHUNK, ce = Math.min(cs + CHUNK - 1, end);
      pending.set(i, fastChunk(file, cs, ce, i));
    }
  };
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        launch();
        if (nextSend >= count) { controller.close(); return; }
        const data = await pending.get(nextSend);
        pending.delete(nextSend); nextSend++;
        controller.enqueue(data);
        launch();
        if (nextSend >= count) controller.close();
      } catch (e) { controller.error(e); }
    },
  });
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(end - start + 1),
    'Content-Disposition': 'attachment; filename="' + file + '"',
    'Accept-Ranges': 'bytes',
  };
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
  return new Response(stream, { status, headers });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/__fast/')) {
    const file = decodeURIComponent(url.pathname.slice(8));
    if (FAST_FILES.includes(file) || /^RollSync-[A-Za-z0-9.-]+\.exe$/i.test(file)) { event.respondWith(fastDownloadResponse(req, file)); return; }
  }
  /* API + auth: network-only, never cached. Attendance, sessions and
     every record always come from the live server. */
  if (url.pathname.startsWith('/api/')) return;
  /* Downloads (.exe/.apk/.zip) and Range requests: network-only.
     The fast desktop download fetches Range chunks; routing them
     through the shell cache can serve a stale/short copy and
     cache.put rejects 206 responses (owner 2026-12-22). */
  if (req.headers.has('range') || /\\.(exe|apk|zip)$/i.test(url.pathname)) return;

  /* Page loads: cached shell INSTANTLY, fresh HTML revalidated
     in the background (owner 2026-12-28: blank screen while the
     app loaded — network-first HTML made every open wait on the
     connection before first paint). The cached HTML references
     this build's hashed, precached chunks, so shell+assets stay
     consistent; a new deploy arrives via the waiting-worker
     Refresh banner as before. First ever visit (no cache) still
     goes to the network. */
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('/index.html').then((hit) => {
        const network = fetch(req)
          .then((res) => {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put('/index.html', copy));
            return res;
          })
          .catch(() => hit);
        return hit || network;
      })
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
