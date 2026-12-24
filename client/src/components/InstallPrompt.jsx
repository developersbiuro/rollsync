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

/* Owner 2026-12-24 (latest): app ke andar "Update available"
   option aay; Update tap par silent download + Android system
   installer. No centred popup. */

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
  const [appUpdate, setAppUpdate] = useState(null);
  const iosModalRef = useRef(null);
  const closeIos = useCallback(() => setShowIosSteps(false), []);
  useFocusTrap(iosModalRef, showIosSteps, closeIos);

  useEffect(() => {
    const onAvailable = () => setPromptEvent(window.__rollsyncInstallPrompt || null);
    const onInstalled = () => { setInstalled(true); setPromptEvent(null); };
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    const onUpdate = () => setUpdateReady(true);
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

  useEffect(() => {
    const ua = window.navigator.userAgent || '';
    const m = ua.match(/RollSync(Student|Teacher|Admin)\/(\d+\.\d+\.\d+)/);
    if (!m) return undefined;
    const key = m[1] === 'Teacher' ? 'androidTeacher'
      : m[1] === 'Admin' ? 'androidAdmin' : 'androidStudent';
    const newer = (a, b) => {
      const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
      for (let i = 0; i < 3; i += 1) { if ((pa[i]||0) !== (pb[i]||0)) return (pa[i]||0) > (pb[i]||0); }
      return false;
    };
    let alive = true;
    const check = async () => {
      try {
        const r = await fetch('/api/app/version', { cache: 'no-store' });
        const v = await r.json();
        const rel = v?.[key];
        if (alive && rel?.versionName && newer(rel.versionName, m[2])) {
          setAppUpdate(rel);
          /* Owner 2026-12-24: jese pehle automatically update hoti
             thi — app khulte hi download + system installer, tap
             ka intezar nahi. Ek version par ek dafa per session
             (installer cancel kare to loop nahi); card fallback
             ke tor par rehta hai. Purani installed apps bhi live
             site se yehi auto-update lengi. */
          try {
            const k = `rollsync_auto_update_${rel.versionName}`;
            if (!sessionStorage.getItem(k)
              && window.RollSyncApp
              && typeof window.RollSyncApp.checkForUpdates === 'function') {
              sessionStorage.setItem(k, '1');
              window.RollSyncApp.checkForUpdates();
            }
          } catch { /* card se manual Update mojood hai */ }
        }
        else if (alive) setAppUpdate(null);
      } catch { /* silent */ }
    };
    check();
    const t = setInterval(check, 60000);
    const onVis = () => { if (!document.hidden) check(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', check);
    return () => { alive = false; clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', check); };
  }, []);

  function startAppUpdate() {
    if (window.RollSyncApp
      && typeof window.RollSyncApp.checkForUpdates === 'function') {
      window.RollSyncApp.checkForUpdates();
    } else if (appUpdate?.downloadUrl) {
      window.location.href = appUpdate.downloadUrl;
    }
  }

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

  const showInstall = !isInstalledApp() && !installed && !dismissed && (promptEvent || isIos());

  return (
    <>
      {appUpdate && (
        <div className="no-print" role="status" style={{
          position: 'fixed', left: 12, right: 12, bottom: 86, zIndex: 1200,
          display: 'flex', alignItems: 'center', gap: 12,
          background: '#0c2239', color: '#fff', borderRadius: 14,
          padding: '14px 16px', boxShadow: '0 10px 30px rgba(0,0,0,.35)',
          maxWidth: 520, margin: '0 auto',
        }}>
          <span style={{ flex: 1 }}>
            <strong>Update available</strong>
            <br />
            <span style={{ opacity: .85, fontSize: 13 }}>
              RollSync v{appUpdate.versionName} is downloading automatically…
            </span>
          </span>
          <button type="button" className="btn small" onClick={startAppUpdate}>Update</button>
          <button type="button" className="btn small ghost" style={{ color: '#fff' }}
            onClick={() => setAppUpdate(null)} aria-label="Later">✕</button>
        </div>
      )}
      {offline && (
        <div className="pwa-banner pwa-offline no-print" role="alert">
          <span><strong>No internet connection.</strong> RollSync data comes from the live server — internet is required for attendance, sign-in and reports. This message will disappear when the connection returns.</span>
        </div>
      )}
      {updateReady && (
        <div className="pwa-banner no-print" role="status">
          <span><strong>A new version is ready.</strong> Refresh to run the latest RollSync.</span>
          <button type="button" className="btn small" onClick={applyUpdate} disabled={refreshing} aria-busy={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
          <button type="button" className="btn small ghost" onClick={() => setUpdateReady(false)} aria-label="Close">✕</button>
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
