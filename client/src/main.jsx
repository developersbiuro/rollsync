import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import './tailwind.css';

/* PWA install prompt can fire before React mounts — capture it early
   and hand it to the InstallPrompt banner via a window slot + event. */
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.__rollsyncInstallPrompt = e;
  window.dispatchEvent(new Event('rollsync-install-available'));
});
window.addEventListener('appinstalled', () => {
  window.__rollsyncInstallPrompt = null;
  window.dispatchEvent(new Event('rollsync-installed'));
});

/* Service worker: app shell + hashed assets only; /api/ stays
   network-only (see client/pwa.js). Registered after load so it never
   competes with first paint/login. A waiting new version surfaces a
   refresh banner instead of silently serving a stale app. */
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            window.__rollsyncUpdateWorker = worker;
            window.dispatchEvent(new Event('rollsync-update-available'));
          }
        });
      });
    }).catch(() => { /* PWA is progressive enhancement; site works without it */ });
  });
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
