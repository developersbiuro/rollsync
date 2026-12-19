import { lazy } from 'react';

/* Chunk-load resilience (owner phone crash 2026-12-19): a deploy
   while the app is open can leave the running page pointing at a
   hashed chunk that no longer exists (the new service worker also
   clears old caches) — the lazy import then throws and the whole
   app hits the error boundary right after login. Retry once, then
   reload once (guarded, so a genuinely broken build cannot loop). */
export const lazyWithRetry = (load) => lazy(() => load().catch(() => new Promise((resolve) => {
  setTimeout(() => load().then(resolve, () => {
    const KEY_R = 'rollsync_chunk_reload_at';
    const last = Number(sessionStorage.getItem(KEY_R) || 0);
    if (Date.now() - last > 60000) {
      sessionStorage.setItem(KEY_R, String(Date.now()));
      window.location.reload();
    }
    resolve({ default: () => null });
  }), 600);
})));
