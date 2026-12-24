import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusTrap } from './ui.jsx';
import { isInstalledApp } from './AppVersionLine.jsx';

/* Install App banner + offline/update notices (PWA).
   - Android + desktop Chrome/Edge: real install prompt
     (beforeinstallprompt captured early in main.jsx).
   - iPhone/iPad Safari has no prompt API: step-by-step
     "Add to Home Screen" instructions instead.
   - Already installed (standalone display) or dismissed within the
     last 7 days: stay hidden — never nag.
   - Offline: honest message; attendance needs the live server, there
     is no fake offline marking. */

const SNOOZE_KEY = 'rollsync_install_dismissed_at';
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  window.navigator.standalone === true;

const isIos = () =>
  /iphone|ipad|ipod/i.test(window.navigator.userAgent) ||
  (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);

/* Owner 2026-12-24 22:26 (screenshots): app update sirf native
   popup se hoga — "Update available / A new version of RollSync
   (vX.Y.Z) is available. Update now?" LATER / UPDATE, phir
   download + Android system installer. Neeche wala web banner
   ("downloading automatically...") NAHI aayega — web layer me
   koi update UI nahi, native app khud check + popup karti hai. */

const snoozed = () => {
  try {
    const at = Number(localStorage.getItem(SNOOZE_KEY) || 0);
    return at > 0 && Date.now() - at < SNOOZE_MS;
  } catch { return false; }
};

export default function InstallPrompt() {
  const [promptEvent, setPromptEvent] = useState(() => window.__rollsyncInstallPrompt || null);
  const [installed, setInstalled] = useState(isStandalone);
  const [dismissed, setDismissed] = useState(snoozed);
  const [showIosSteps, setShowIosSteps] = useState(false);
  const [offline, setOffline] = useState(!window.navigator.onLine);
  const [updateReady, setUpdateReady] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pull, setPull] = useState(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const iosModalRef = useRef(null);
  const closeIos = useCallback(() => setShowIosSteps(false), []);
  useFocusTrap(iosModalRef, showIosSteps, closeIos);

  useEffect(() => {
    const onAvailable = () => setPromptEvent(window.__rollsyncInstallPrompt || null);
    const onInstalled = () => { setInstalled(true); setPromptEvent(null); };
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    const onUpdate = () => { setUpdateReady(true); };
    window.addEventListener('rollsync-install-available', onAvailable);
    window.addEventListener('rollsync-installed', onInstalled);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('rollsync-update-available', onUpdate);
    return () => {
      window.removeEventListener('rollsync-install-available', onAvailable);
      window.removeEventListener('rollsync-installed', onInstalled);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('rollsync-update-available', onUpdate);
    };
  }, []);

  async function install() {
    if (!promptEvent) return;
    promptEvent.prompt();
    const choice = await promptEvent.userChoice.catch(() => null);
    window.__rollsyncInstallPrompt = null;
    setPromptEvent(null);
    if (choice && choice.outcome === 'accepted') setInstalled(true);
    else dismiss();
  }

  function dismiss() {
    try { localStorage.setItem(SNOOZE_KEY, String(Date.now())); } catch { /* private mode */ }
    setDismissed(true);
    setShowIosSteps(false);
  }

  function applyUpdate() {
    if (refreshing) return;
    setRefreshing(true);
    let reloaded = false;
    const reloadOnce = () => { if (!reloaded) { reloaded = true; window.location.reload(); } };
    navigator.serviceWorker?.addEventListener('controllerchange', reloadOnce, { once: true });
    const worker = window.__rollsyncUpdateWorker;
    if (worker) worker.postMessage({ type: 'SKIP_WAITING' });
    /* One click must visibly work: if the worker was already active
       (no controllerchange coming), reload promptly anyway. */
    setTimeout(reloadOnce, worker ? 800 : 50);
  }

  /* Owner 2026-12-25: refresh banner khatam — web layer updates
     silently by itself, no banner/toast. */
  useEffect(() => {
    if (!updateReady) return undefined;
    const busy = () => {
      const el = document.activeElement;
      return (el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))
        || document.querySelector('.help-overlay, [role="dialog"]');
    };
    if (!busy()) { applyUpdate(); return undefined; }
    const t = setInterval(() => { if (!busy()) { clearInterval(t); applyUpdate(); } }, 5000);
    return () => clearInterval(t);
  }, [updateReady]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Owner 2026-12-25: Daraz jaisa swipe down to refresh — pull
     down from the very top, logo circle + "Pull down to
     refresh...", release refreshes. Only at scroll top. */
  useEffect(() => {
    let startY = null; let dy = 0;
    const rootEl = () => document.getElementById('root');
    const setShift = (v) => { const r = rootEl(); if (r) { r.style.transform = v ? `translateY(${v}px)` : ''; r.style.transition = v ? 'none' : 'transform .25s ease'; } };
    const onStart = (e) => { if (window.scrollY <= 0 && !pullRefreshing) { startY = e.touches[0].clientY; dy = 0; } else startY = null; };
    const onMove = (e) => {
      if (startY === null) return;
      dy = e.touches[0].clientY - startY;
      if (dy > 0 && window.scrollY <= 0) { e.preventDefault(); const v = Math.min(dy * 0.45, 96); setPull(v); setShift(v); }
      else { setPull(0); setShift(0); }
    };
    const onEnd = () => {
      if (startY === null) return;
      const go = dy > 150;
      startY = null; dy = 0;
      if (go) { setPullRefreshing(true); setPull(64); setShift(64); setTimeout(() => window.location.reload(), 450); }
      else { setPull(0); setShift(0); }
    };
    document.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', onEnd);
    return () => {
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
      setShift(0);
    };
  }, [pullRefreshing]);

  const showInstall = !isInstalledApp() && !installed && !dismissed && (promptEvent || isIos());

  const roleColour = /RollSyncAdmin/.test(navigator.userAgent) || window.location.pathname.startsWith('/admin') ? '#0c2239'
    : /RollSyncTeacher/.test(navigator.userAgent) || window.location.pathname.startsWith('/teacher') ? '#0b6e8d' : '#0e7490';
  return (
    <>
      {(pull > 4 || pullRefreshing) && (
        <div className="no-print" aria-hidden="true" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: Math.max(pull, pullRefreshing ? 64 : 0), display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 2, zIndex: 60, pointerEvents: 'none', overflow: 'hidden' }}>
          <div style={{ width: 38, height: 38, borderRadius: '50%', background: roleColour, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 14, transform: pullRefreshing ? 'none' : `rotate(${pull * 3}deg)`, transition: 'transform .1s linear' }}>RS</div>
          <div style={{ fontSize: 12, opacity: 0.75 }}>{pullRefreshing ? 'Refreshing...' : 'Pull down to refresh... ˅˅'}</div>
        </div>
      )}
      {offline && (
        <div className="pwa-banner pwa-offline no-print" role="alert">
          <span><strong>No internet.</strong> Please turn on internet and try again.</span>
        </div>
      )}
      {showInstall && (
        <div className="pwa-banner no-print" role="status">
          <span><strong>Install the RollSync App</strong> — on desktop and mobile, with the same account and live data. Camera QR scanning also works in the app.</span>
          {promptEvent
            ? <button type="button" className="btn small" onClick={install}>Install App</button>
            : <button type="button" className="btn small" onClick={() => setShowIosSteps(true)}>Install App</button>}
          <button type="button" className="btn small ghost" onClick={dismiss} aria-label="Not now">✕</button>
        </div>
      )}
      {showIosSteps && (
        <div className="help-overlay" role="dialog" aria-modal="true" aria-label="Install RollSync on iPhone"
          onClick={() => setShowIosSteps(false)}>
          <div ref={iosModalRef} className="help-modal" onClick={(e) => e.stopPropagation()}>
            <div className="help-head">
              <h3 style={{ margin: 0 }}>Install on iPhone / iPad</h3>
              <button type="button" className="btn small ghost" onClick={() => setShowIosSteps(false)} aria-label="Close">✕</button>
            </div>
            <p className="muted">Apple Safari does not show an install prompt, so please follow these 3 steps:</p>
            <ol className="help-steps">
              <li>Tap the <strong>Share</strong> button at the bottom of Safari (square with an up arrow).</li>
              <li>Choose <strong>“Add to Home Screen”</strong> from the list.</li>
              <li>Tap <strong>Add</strong> — the RollSync icon will appear on your home screen, with the same account and live data.</li>
            </ol>
            <button type="button" className="btn" onClick={() => setShowIosSteps(false)}>Got it — Close</button>
          </div>
        </div>
      )}
    </>
  );
}
