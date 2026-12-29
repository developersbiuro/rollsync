import React from 'react';

/* Owner rule (2026-12-13): the installed app version is written
   small at the bottom ONLY inside the RollSync apps — never in a
   normal browser. Detection is by the app shells' user-agent
   suffixes: Android WebView sends "RollSyncApp/x.y.z" and the
   desktop Electron shell sends "RollSyncDesktop/x.y.z" (kept in
   sync with the APK versionName / desktop package.json version on
   every release). The version shown is parsed from the UA, so it
   always matches the installed build. Plain browsers have neither
   suffix, so this renders nothing there. */
export function installedAppVersion(userAgent) {
  const ua = String(userAgent || '');
  const m = ua.match(/RollSync(?:App|Desktop|Student|Teacher|Admin)\/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/* True inside the installed Android/desktop app, false in a normal
   browser. Owner rule (2026-12-13): download/install-app prompts
   must not show inside the installed app. */
export function isInstalledApp() {
  return typeof window !== 'undefined'
    && installedAppVersion(window.navigator.userAgent) !== null;
}

export default function AppVersionLine({ style }) {
  const version = typeof window !== 'undefined'
    ? installedAppVersion(window.navigator.userAgent)
    : null;
  if (!version) return null;
  return (
    <div
      className="app-version-line no-print"
      style={{
        textAlign: 'center',
        fontSize: 11.5,
        color: '#8a97a8',
        padding: '14px 0 4px',
        letterSpacing: '.02em',
        ...(style || {}),
      }}
    >
      RollSync v{version}
      {typeof window !== 'undefined'
        && /RollSync(?:Student|Teacher|Admin)\//.test(window.navigator.userAgent || '') ? (
        <>
          {' · '}
          <button
            type="button"
            onClick={async () => {
              if (window.RollSyncApp
                && typeof window.RollSyncApp.checkForUpdates === 'function') {
                window.RollSyncApp.checkForUpdates();
                return;
              }
              /* Older installed build without the bridge. Desktop
                 (Electron) must download the role .exe — never the
                 APK (owner 2026-12-29: "exe hi download ho"). Use
                 the /__fast/ route so the service worker streams it
                 in parallel chunks on slow connections. Android
                 fetches the role APK; tapping it opens the system
                 installer. */
              try {
                const r = await fetch('/api/app/version', { cache: 'no-store' });
                const v = await r.json();
                const ua = window.navigator.userAgent || '';
                if (/Electron\//.test(ua)) {
                  const d = ua.includes('RollSyncAdmin/') ? v?.desktopAdmin : v?.desktopTeacher;
                  if (d?.downloadUrl) {
                    const file = d.downloadUrl.split('/').pop();
                    window.location.href = `/__fast/${file}`;
                  }
                  return;
                }
                const key = ua.includes('RollSyncTeacher/') ? 'androidTeacher'
                  : ua.includes('RollSyncAdmin/') ? 'androidAdmin' : 'androidStudent';
                if (v?.[key]?.downloadUrl) window.location.href = v[key].downloadUrl;
              } catch { /* silent */ }
            }}
            style={{
              background: 'none', border: 'none', padding: '6px 2px',
              color: '#0a6e8c', fontSize: 12.5, fontWeight: 600,
              cursor: 'pointer', textDecoration: 'underline',
            }}
          >
            Check for updates
          </button>
        </>
      ) : null}
    </div>
  );
}

/* True only inside the student-only APK (com.rollsync.student). */
export function isTeacherApp() {
  return typeof window !== 'undefined'
    && /RollSyncTeacher\/\d+\.\d+\.\d+/.test(window.navigator.userAgent || '');
}
export function isAdminApp() {
  return typeof window !== 'undefined'
    && /RollSyncAdmin\/\d+\.\d+\.\d+/.test(window.navigator.userAgent || '');
}
export function isStudentApp() {
  return typeof window !== 'undefined'
    && /RollSyncStudent\/\d+\.\d+\.\d+/.test(window.navigator.userAgent || '');
}
