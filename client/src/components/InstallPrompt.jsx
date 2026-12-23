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

/* Installed Android app update banner (owner 2026-12-23: Teacher
   APK showed no install-update option). The native check only runs
   on a cold launch (onCreate), so an app left open in the
   background never re-checks when a new release ships. The app
   loads this live site, so the web layer checks too: parse the
   role + version from the app UA suffix, compare with
   /api/app/version, and offer the update right here. Electron
   desktop shells share the role tokens — excluded, they update
   through their own flow. */
const APP_ROLE_KEYS = { Teacher: 'androidTeacher', Admin: 'androidAdmin', Student: 'androidStudent', App: 'android' };
export function appUpdateFromUa(ua, release) {
  const s = String(ua || '');
  if (/Electron\//i.test(s) || !/Android/i.test(s)) return null;
  const m = s.match(/RollSync(Teacher|Admin|Student|App)\/(\d+)\.(\d+)\.(\d+)/);
  if (!m || !release) return null;
  const rel = release[APP_ROLE_KEYS[m[1]]];
  if (!rel || !rel.versionName || !rel.downloadUrl) return null;
  const cur = [Number(m[2]), Number(m[3]), Number(m[4])];
  const lat = String(rel.versionName).split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((lat[i] || 0) > cur[i]) return { versionName: rel.versionName, downloadUrl: rel.downloadUrl };
    if ((lat[i] || 0) < cur[i]) return null;
  }
  return null;
}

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
  const [appUpdate, setAppUpdate] = useState(null);
  const [appUpdateDismissed, setAppUpdateDismissed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const iosModalRef = useRef(null);
  const closeIos = useCallback(() => setShowIosSteps(false), []);
  useFocusTrap(iosModalRef, showIosSteps, closeIos);
  const appUpdateRef = useRef(null);
  const closeAppUpdate = useCallback(() => setAppUpdateDismissed(true), []);
  useFocusTrap(appUpdateRef, Boolean(appUpdate && !appUpdateDismissed), closeAppUpdate);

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

  /* Check on mount and whenever the app comes back to the front,
     so a release shipped while the app sat in the background is
     offered without a force-stop. Later only hides it for this
     session — it returns on the next open until updated. */
  useEffect(() => {
    let alive = true;
    const check = () => {
      fetch('/api/app/version', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((rel) => { if (alive) setAppUpdate(appUpdateFromUa(window.navigator.userAgent, rel)); })
        .catch(() => { /* offline — next foreground check retries */ });
    };
    check();
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', check);
    /* Owner 2026-12-23: APK downloads fine but the update popup
       never appeared. The native dialog only fires on cold launch
       and the old web banner sat at the bottom where it is easily
       missed behind the app's bottom tabs. This layer now shows a
       proper centred popup and re-checks every minute while the
       app stays open, so a release shipped mid-session is offered
       without force-stopping the app. */
    const timer = setInterval(() => { if (document.visibilityState === 'visible') check(); }, 60000);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', check);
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

  const showInstall = !isInstalledApp() && !installed && !dismissed && (promptEvent || isIos());

  return (
    <>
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
      {appUpdate && !appUpdateDismissed && (
        <div className="help-overlay app-update-overlay no-print" role="dialog" aria-modal="true" aria-label="Update available">
          <div ref={appUpdateRef} className="help-modal app-update-modal">
            <h3 style={{ margin: '0 0 8px' }}>Update available</h3>
            <p style={{ margin: '0 0 18px', lineHeight: 1.55 }}>
              A new version of RollSync (v{appUpdate.versionName}) is available. Update now?
            </p>
            <div className="app-update-actions">
              <button type="button" className="btn ghost" onClick={() => setAppUpdateDismissed(true)}>Later</button>
              <a className="btn" href={appUpdate.downloadUrl}>Update</a>
            </div>
          </div>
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
