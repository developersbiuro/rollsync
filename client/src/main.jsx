import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import './tailwind.css';
import { applyPhoneLayout } from './device.js';

/* Phone in Desktop-site mode still gets the phone layout. */
applyPhoneLayout();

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

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
