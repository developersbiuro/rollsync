import React, { useEffect, useState } from 'react';
import { ROLLSYNC_LOGO_DARK_THEME } from '../assets/rollsyncLogoDark.js';

/* Role download pages — owner 2026-12-23: download options login
   pages par nahi hongi, har jagah se khatam; alag page bane:
   /admin/download (Admin/HOD), /teacher/download (Teacher).
   Student ka direct /download hi rehta hai.
   Desktop .exe plain anchor /__fast/<file> se normal Chrome
   download hoti hai (chrome://downloads me visible, pause/resume
   wahi se) aur service worker parallel Range chunks se fast
   stream karta hai — owner ki fast + Chrome-list dono shartein. */

const ROLE = {
  admin: {
    title: 'Admin / HOD',
    apk: 'RollSync-Admin.apk',
    exe: 'RollSync-Admin-Setup-1.0.9.exe',
    apkKey: 'androidAdmin',
    desktopKey: 'desktopAdmin',
    desktopFallback: '1.0.9',
    apkFallback: '1.0.6',
    loginHref: '/admin',
    loginLabel: 'Admin / HOD login',
    note: 'Admin/HOD login only — teacher and student accounts cannot sign in to this app.',
  },
  teacher: {
    title: 'Teacher',
    apk: 'RollSync-Teacher.apk',
    exe: 'RollSync-Teacher-Setup-1.0.8.exe',
    apkKey: 'androidTeacher',
    desktopKey: 'desktopTeacher',
    desktopFallback: '1.0.8',
    apkFallback: '1.0.6',
    loginHref: '/teacher',
    loginLabel: 'Teacher login',
    note: 'Teacher login only — Admin/HOD and student accounts cannot sign in to this app.',
  },
};


/* Owner 2026-12-23 speed: 54 KB/s aya kyunki naya service worker
   WAITING reh gaya tha aur /__fast download slow single-connection
   edge route par chala gaya. Download se pehle SW ko active +
   controlling karna lazmi hai taake parallel fast stream chale. */
async function ensureFastWorker() {
  if (!('serviceWorker' in navigator)) return false;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await reg.update().catch(() => {});
    let pending = reg.waiting || reg.installing;
    if (pending && pending.state !== 'activated') {
      /* Wait for the NEW worker to take control even when an old
         worker already controls the page. The old code returned
         at once in that case, so a click right after a release
         ran under the old worker, whose file list did not know
         the new .exe and fell back to the slow single-connection
         route (owner 2026-12-27: 10 KB/s in Chrome). */
      const controlled = new Promise((res) => {
        const t = setTimeout(() => res(false), 8000);
        navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); res(true); }, { once: true });
      });
      if (pending.state === 'installing') {
        await Promise.race([
          new Promise((res) => pending.addEventListener('statechange', () => {
            if (pending.state === 'installed' || pending.state === 'activated') res();
          })),
          new Promise((res) => setTimeout(res, 8000)),
        ]);
        pending = reg.waiting || pending;
      }
      if (pending.state !== 'activated') pending.postMessage({ type: 'SKIP_WAITING' });
      await controlled;
    }
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise((res) => navigator.serviceWorker.addEventListener('controllerchange', res, { once: true })),
        new Promise((res) => setTimeout(res, 8000)),
      ]);
    }
    return Boolean(navigator.serviceWorker.controller)
      && (!reg.active || navigator.serviceWorker.controller === reg.active);
  } catch { return false; }
}

export default function RoleDownloadPage({ role }) {
  const cfg = ROLE[role] || ROLE.teacher;
  const [apkVersion, setApkVersion] = useState(cfg.apkFallback);
  const [desktopVersion, setDesktopVersion] = useState(cfg.desktopFallback);
  const [dlState, setDlState] = useState('');
  useEffect(() => {
    document.title = `Download RollSync ${cfg.title} App`;
    fetch('/api/app/version', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((v) => {
        if (v?.[cfg.apkKey]?.versionName) setApkVersion(v[cfg.apkKey].versionName);
        if (v?.[cfg.desktopKey]?.version) setDesktopVersion(v[cfg.desktopKey].version);
      })
      .catch(() => {});
    ensureFastWorker();
    return () => { document.title = 'RollSync — Smart Attendance System'; };
  }, [cfg]);

  return (
    <div className="dl-page">
      <header className="dl-hero">
        <div className="dl-hero-glow dl-hero-glow-a" aria-hidden="true" />
        <div className="dl-hero-glow dl-hero-glow-b" aria-hidden="true" />
        <div className="dl-hero-inner">
          <div className="dl-hero-copy" style={{ maxWidth: 640 }}>
            <img className="dl-logo" src={ROLLSYNC_LOGO_DARK_THEME} alt="RollSync — Smart Attendance System" />
            <p className="dl-eyebrow">Govt. Graduate College Samanabad Faisalabad</p>
            <h1>Download the<br />RollSync <span className="dl-grad">{cfg.title} App</span></h1>
            <p className="dl-hero-sub">
              {cfg.note} The same account and live data as the website.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 520 }}>
              <a className="login-download-btn" href={`/${cfg.apk}`} download={cfg.apk}>
                <span className="login-download-icon" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12"/><path d="m6.5 10.5 5.5 5.5 5.5-5.5"/><path d="M4 20h16"/></svg>
                </span>
                <span className="login-download-text">
                  <span className="login-download-main">Download {cfg.title} App</span>
                  <span className="login-download-sub">{cfg.title} Android App · v{apkVersion} · {cfg.title} login only</span>
                </span>
              </a>
              <a className="login-download-btn" href={`/__fast/${cfg.exe}`} download={cfg.exe}
                onClick={async (e) => {
                  e.preventDefault();
                  if (dlState === 'preparing') return;
                  setDlState('preparing');
                  const ok = await ensureFastWorker();
                  if (!ok) { setDlState('failed'); return; }
                  setDlState('');
                  const a = document.createElement('a');
                  a.href = `/__fast/${cfg.exe}`; a.download = cfg.exe;
                  document.body.appendChild(a); a.click(); a.remove();
                }}>
                <span className="login-download-icon" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
                </span>
                <span className="login-download-text">
                  <span className="login-download-main">Download {cfg.title} Desktop App</span>
                  <span className="login-download-sub">{dlState === 'preparing' ? 'Preparing fast download…' : `Windows .exe · v${desktopVersion} · 72.0 MB · fast download · ${cfg.title} login only`}</span>
                </span>
              </a>
              {dlState === 'failed' && (
                <p className="dl-login-link" role="alert">
                  Fast download could not start. Tap the button again to retry, or{' '}
                  <a href={`/${cfg.exe}`} download={cfg.exe}>download directly (may be slow)</a>.
                </p>
              )}
            </div>

            <p className="dl-login-link">
              Already installed? <a href={cfg.loginHref}>{cfg.loginLabel} →</a>
            </p>
            <p className="dl-login-link">
              Students: <a href="/download">rollsync.malac.pp.ua/download</a>
            </p>
          </div>
        </div>
      </header>

      <section className="dl-section">
        <div className="dl-wrap">
          <p className="dl-kicker">Easy to install</p>
          <h2 className="dl-h2">Install steps</h2>
          <div className="dl-devices">
            <section className="dl-device dl-device-current">
              <div className="dl-device-head">
                <div>
                  <h3>Android — {cfg.title} App</h3>
                  <span className="dl-device-badge">{cfg.title} only</span>
                </div>
              </div>
              <ol className="dl-steps">
                <li>Download <strong>{cfg.apk}</strong> using the button above.</li>
                <li>Tap the downloaded file.</li>
                <li>If Android asks for permission, allow the browser under <strong>“Install unknown apps”</strong>, then tap <strong>Install</strong>.</li>
                <li>If Play Protect blocks it, choose <strong>“Install anyway”</strong> — this warning appears for every app installed outside the Play Store.</li>
                <li>Open the app, turn <strong>location on</strong>, and sign in with your {cfg.title} account.</li>
              </ol>
            </section>
            <section className="dl-device">
              <div className="dl-device-head">
                <div>
                  <h3>Windows — {cfg.title} Desktop App</h3>
                  <span className="dl-device-badge">{cfg.title} only</span>
                </div>
              </div>
              <ol className="dl-steps">
                <li>Download <strong>{cfg.exe}</strong> using the button above — it downloads in Chrome's download list, fast.</li>
                <li>Let the download finish completely (72.0 MB), then open the file.</li>
                <li>If Windows SmartScreen appears, choose <strong>“More info” → “Run anyway”</strong>.</li>
                <li>Sign in with your {cfg.title} account. Updates arrive inside the app.</li>
              </ol>
            </section>
          </div>
          <p className="dl-requirements">
            <strong>System Requirements:</strong> Android 8+ or Windows 10/11 · Internet connection required ·
            Location must be on for the mobile app to open.
          </p>
        </div>
      </section>

      <footer className="dl-footer">
        <img className="dl-footer-logo" src={ROLLSYNC_LOGO_DARK_THEME} alt="RollSync" />
        <p>RollSync — Smart Attendance System • Govt. Graduate College Samanabad Faisalabad</p>
        <p>Teachers: <a href="/teacher">/teacher</a> · Admin/HOD: <a href="/admin">/admin</a> · Students: <a href="/download">/download</a></p>
      </footer>
    </div>
  );
}
