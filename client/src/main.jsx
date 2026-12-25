import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import './tailwind.css';
import { applyPhoneLayout } from './device.js';

/* Phone in Desktop-site mode still gets the phone layout. */
applyPhoneLayout();

/* Role favicon: Cap-ok final RS (owner 2026-12-24): Student white, Teacher #0b6e8d, Admin #0c2239.
   Chosen by entrance route or installed-app UA; public pages keep
   the default badge. ?v=14 busts the old per-role favicon cache. */
try {
  const p = window.location.pathname;
  const ua = navigator.userAgent || '';
  const role = p.startsWith('/admin') || /RollSyncAdmin/.test(ua) ? 'admin'
    : p.startsWith('/teacher') || p.startsWith('/login') || /RollSyncTeacher/.test(ua) ? 'teacher'
    : p.startsWith('/download') || /RollSyncStudent/.test(ua) ? 'student' : null;
  if (role) {
    document.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]').forEach((l) => l.remove());
    for (const size of [32, 48]) {
      const l = document.createElement('link');
      l.rel = 'icon'; l.type = 'image/png'; l.sizes = `${size}x${size}`;
      l.href = `/favicon-${role}-${size}.png?v=14`;
      document.head.appendChild(l);
    }
    const apple = document.querySelector('link[rel="apple-touch-icon"]');
    if (apple) apple.href = `/icons/icon-${role}-180.png?v=14`;
  } else {
    /* General favicon auto-detects the BROWSER scheme (owner
       2026-12-25: "dark or light theme browser auto detect ho kr
       website favicon change ho") — dark browser = white R,
       light browser = navy R, live on scheme change. Deliberately
       NOT tied to the in-app theme: a saved light site theme in a
       dark Chrome left the navy R invisible on the dark tab strip.
       Role pages keep their role favicon (coloured bg, visible
       on both tab strips). */
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const applyFavicon = () => {
      const variant = mq.matches ? 'dark' : 'light';
      document.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]').forEach((l) => l.remove());
      for (const size of [32, 48]) {
        const l = document.createElement('link');
        l.rel = 'icon'; l.type = 'image/png'; l.sizes = `${size}x${size}`;
        l.href = `/favicon-v16-${variant}-${size}.png`;
        document.head.appendChild(l);
      }
    };
    applyFavicon();
    if (mq.addEventListener) mq.addEventListener('change', applyFavicon);
    else if (mq.addListener) mq.addListener(applyFavicon);
  }
} catch { /* favicon is cosmetic */ }

/* PWA install prompt can fire before React mounts — capture it early
   and hand it to the InstallPrompt banner via a window slot + event. */
/* Pairing link (owner 2026-12-20): /teacher?setLocation=123456 sent by
   WhatsApp/email — capture the code before login routing strips the
   query, so Set lecture location is prefilled after same-teacher login. */
try {
  const q = new URLSearchParams(window.location.search).get('setLocation');
  if (q && /^\d{6}$/.test(q)) sessionStorage.setItem('rollsync-set-location-code', q);
} catch { /* ignore */ }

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
      const announce = (worker) => {
        if (!worker || !navigator.serviceWorker.controller) return;
        window.__rollsyncUpdateWorker = worker;
        window.dispatchEvent(new Event('rollsync-update-available'));
      };
      if (reg.waiting) announce(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed') announce(worker);
        });
      });
    }).catch(() => { /* PWA is progressive enhancement; site works without it */ });
  });
}

/* Graceful failure (owner 2026-12-17): a render crash must never
   leave a blank page — show what happened and how to recover. */
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { failed: false, detail: '' }; }
  static getDerivedStateFromError(err) { return { failed: true, detail: String((err && err.message) || err || '').slice(0, 160) }; }
  componentDidCatch() { /* details stay in the browser console */ }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ maxWidth: 520, margin: '12vh auto', padding: 24, fontFamily: 'system-ui, sans-serif', textAlign: 'center' }}>
        <h2 style={{ color: '#0D233B' }}>RollSync hit a display problem</h2>
        <p style={{ color: '#475569', lineHeight: 1.6 }}>
          Your data is safe — nothing was changed. Reload the page to continue.
          If this keeps happening on the same screen, take a screenshot and tell the Super Admin.
        </p>
        {this.state.detail && <p style={{ color: '#94A3B8', fontSize: 12 }}>{this.state.detail}</p>}
        <button type="button" onClick={() => window.location.reload()}
          style={{ background: '#0D233B', color: '#fff', border: 0, borderRadius: 8, padding: '12px 28px', fontSize: 16, cursor: 'pointer' }}>
          Reload RollSync
        </button>
      </div>
    );
  }
}

/* Instant click feedback (owner 2026-12-22: buttons felt like they
   needed 3-4 clicks). First click immediately shows pressed +
   processing state and repeat clicks on the SAME button are ignored
   briefly, so one click clearly processes. API activity keeps the
   spinner until the request finishes. */
(() => {
  let lastBtn = null; let apiBusy = 0; let clearTimer = null; let clickAt = 0;
  const clear = () => { if (lastBtn) { lastBtn.classList.remove('is-processing'); lastBtn.removeAttribute('aria-busy'); } };
  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('button, .btn, [role="button"]');
    if (!btn || btn.disabled) return;
    const now = Date.now();
    if (btn.dataset.rsLastClick && now - Number(btn.dataset.rsLastClick) < 700) {
      e.preventDefault(); e.stopPropagation(); return;
    }
    btn.dataset.rsLastClick = String(now); clickAt = now; apiBusy = 0;
    clear(); lastBtn = btn;
    btn.classList.add('is-processing'); btn.setAttribute('aria-busy', 'true');
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => { if (!apiBusy) clear(); }, 900);
  }, true);
  window.addEventListener('rollsync-api-start', () => { if (Date.now() - clickAt < 1200 || apiBusy > 0) apiBusy += 1; });
  window.addEventListener('rollsync-api-end', () => {
    apiBusy = Math.max(0, apiBusy - 1);
    if (!apiBusy) setTimeout(clear, 150);
  });
})();

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
