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
