import React, { useEffect, useState } from 'react';
import { ROLLSYNC_LOGO_DARK } from '../assets/rollsyncLogoLight.js';
import { ROLLSYNC_APP_PREVIEW } from '../assets/downloadPreview.js';

/* Public app download landing page — rollsync.malac.pp.ua/download
   No login required. Big APK + Install buttons, real dashboard
   screenshot inside a CSS phone frame, feature highlights, clean
   per-device install steps and a small FAQ. Same account, same
   live data as the website — the installed app IS RollSync. */

const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  window.navigator.standalone === true;

function detectPlatform() {
  const ua = window.navigator.userAgent;
  if (/iphone|ipad|ipod/i.test(ua) ||
      (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1)) return 'ios';
  if (/android/i.test(ua)) return 'android';
  return 'desktop';
}

const FEATURES = [
  { icon: 'qr', title: 'QR Attendance', text: 'The teacher scans the QR on the student college card with the camera — attendance is marked instantly and duplicate scans are blocked automatically.' },
  { icon: 'chart', title: 'Live Reports', text: 'Class-wise, subject-wise and defaulter reports are always ready — students below 75% are clearly highlighted.' },
  { icon: 'mail', title: 'Leave Requests', text: 'Students apply for leave in the app and teachers approve or reject it — both see the status instantly.' },
  { icon: 'bell', title: 'Notifications & News', text: 'College news, timetable changes and attendance warnings — everything inside the app, in the bell.' },
];

const FAQS = [
  { q: 'Is the app completely free?', a: 'Yes — the app, the APK and installation are all completely free. There are no charges.' },
  { q: 'Is the app data separate from the website?', a: 'No. The app and website are one system — the same account, attendance and reports. Wherever you sign in, you see the same data.' },
  { q: 'How do I install the app on iPhone?', a: 'Open this page in Safari, tap the Share button and choose "Add to Home Screen" — the icon will appear on your home screen.' },
  { q: 'Is internet required?', a: 'Yes. Attendance and data come from the live server, so an internet connection is required. Attendance cannot be saved offline.' },
];


/* Professional SVG brand icons (owner 2026-12-12: windows icon theek
   kro, professional look) — clean vector marks, no emoji. */
const WindowsIcon = ({ size = 34 }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
    <polygon points="4,9.5 21.5,7 21.5,22.5 4,22.5" fill="#00adef" />
    <polygon points="24.5,6.6 44,4 44,22.5 24.5,22.5" fill="#00adef" />
    <polygon points="4,25.5 21.5,25.5 21.5,41 4,38.5" fill="#00adef" />
    <polygon points="24.5,25.5 44,25.5 44,44 24.5,41.4" fill="#00adef" />
  </svg>
);
const AndroidIcon = ({ size = 34 }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" fill="#3ddc84">
    <path d="M14.5 7.2 18 12.4M33.5 7.2 30 12.4" stroke="#3ddc84" strokeWidth="3" strokeLinecap="round" fill="none" />
    <path d="M10 22a14 14 0 0 1 28 0v1H10z" />
    <rect x="10" y="25" width="28" height="13" rx="3" />
    <circle cx="18" cy="18.5" r="2.1" fill="#0a1f44" />
    <circle cx="30" cy="18.5" r="2.1" fill="#0a1f44" />
  </svg>
);
const AppleIcon = ({ size = 34 }) => (
  <svg width={size} height={size} viewBox="0 0 384 512" aria-hidden="true" fill="currentColor">
    <path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z" />
  </svg>
);
const DownloadIcon = ({ size = 30 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v12" /><path d="m6.5 10.5 5.5 5.5 5.5-5.5" /><path d="M4 20h16" /></svg>
);
const MonitorIcon = ({ size = 34 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#7ee2c8" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M9 21h6M12 17v4" /></svg>
);

const FeatureIcon = ({ kind }) => {
  const common = { width: 30, height: 30, viewBox: '0 0 24 24', fill: 'none', stroke: '#0E7C74', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  if (kind === 'qr') return (<svg {...common}><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M18 18h3v3h-3z" /></svg>);
  if (kind === 'chart') return (<svg {...common}><path d="M4 20V10M10 20V4M16 20v-8M22 20H2" /></svg>);
  if (kind === 'mail') return (<svg {...common}><rect x="2.5" y="5" width="19" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>);
  return (<svg {...common}><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8" /><path d="M13.7 20a2 2 0 0 1-3.4 0" /></svg>);
};

function DeviceCard({ icon, title, current, children }) {
  return (
    <section className={`dl-device ${current ? 'dl-device-current' : ''}`} style={{ order: current ? -1 : 0 }}>
      <div className="dl-device-head">
        <span className="dl-device-icon" aria-hidden="true">{icon}</span>
        <div>
          <h3>{title}</h3>
          {current && <span className="dl-device-badge">Your device</span>}
        </div>
      </div>
      {children}
    </section>
  );
}

export default function DownloadPage() {
  const [promptEvent, setPromptEvent] = useState(() => window.__rollsyncInstallPrompt || null);
  const [installed, setInstalled] = useState(isStandalone);
  const [platform] = useState(detectPlatform);

  useEffect(() => {
    document.title = 'Download RollSync App — Desktop + Mobile';
    const onAvailable = () => setPromptEvent(window.__rollsyncInstallPrompt || null);
    const onInstalled = () => { setInstalled(true); setPromptEvent(null); };
    window.addEventListener('rollsync-install-available', onAvailable);
    window.addEventListener('rollsync-installed', onInstalled);
    return () => {
      window.removeEventListener('rollsync-install-available', onAvailable);
      window.removeEventListener('rollsync-installed', onInstalled);
      document.title = 'RollSync — Smart Attendance System';
    };
  }, []);

  async function install() {
    if (!promptEvent) return;
    promptEvent.prompt();
    const choice = await promptEvent.userChoice.catch(() => null);
    window.__rollsyncInstallPrompt = null;
    setPromptEvent(null);
    if (choice && choice.outcome === 'accepted') setInstalled(true);
  }

  return (
    <div className="dl-page">
      {/* ---------- HERO ---------- */}
      <header className="dl-hero">
        <div className="dl-hero-glow dl-hero-glow-a" aria-hidden="true" />
        <div className="dl-hero-glow dl-hero-glow-b" aria-hidden="true" />
        <div className="dl-hero-inner">
          <div className="dl-hero-copy">
            <img className="dl-logo" src={ROLLSYNC_LOGO_DARK} alt="RollSync — Smart Attendance System" />
            <p className="dl-eyebrow">Govt. Graduate College Samanabad Faisalabad</p>
            <h1>Download the<br />RollSync <span className="dl-grad">App</span></h1>
            <p className="dl-hero-sub">
              Smart attendance on your phone and desktop — QR scanning,
              live reports, leave and college news, all in one app.
              The same account and live data as the website.
            </p>

            {installed ? (
              <p className="dl-installed">✓ The app is installed — open RollSync from your home screen or desktop.</p>
            ) : (
              <div className="dl-cta-row">
                {platform === 'desktop' && (
                  <>
                    <a className="dl-btn dl-btn-primary" href="/RollSync-Setup.exe" download="RollSync-Setup.exe">
                      <span className="dl-btn-icon" aria-hidden="true"><WindowsIcon /></span>
                      <span className="dl-btn-text">
                        <strong>Download .exe File</strong>
                        <small>Windows setup · RollSync-Setup.exe · 81 MB</small>
                      </span>
                    </a>
                    {promptEvent ? (
                      <button type="button" className="dl-btn dl-btn-ghost" onClick={install}>
                        <span className="dl-btn-icon" aria-hidden="true"><DownloadIcon /></span>
                        <span className="dl-btn-text">
                          <strong>Install in Browser</strong>
                          <small>Install RollSync App · Chrome/Edge</small>
                        </span>
                      </button>
                    ) : (
                      <a className="dl-btn dl-btn-ghost" href="#install">
                        <span className="dl-btn-icon" aria-hidden="true"><DownloadIcon /></span>
                        <span className="dl-btn-text">
                          <strong>Install in Browser</strong>
                          <small>Steps to install the RollSync App</small>
                        </span>
                      </a>
                    )}
                  </>
                )}
                {platform === 'android' && (
                  <>
                    <a className="dl-btn dl-btn-primary" href="/RollSync-Student.apk" download="RollSync-Student.apk">
                      <span className="dl-btn-icon" aria-hidden="true"><AndroidIcon /></span>
                      <span className="dl-btn-text">
                        <strong>Student Android App</strong>
                        <small>For students · v1.0.1 · 0.21 MB</small>
                      </span>
                    </a>
                    {promptEvent && (
                      <button type="button" className="dl-btn dl-btn-ghost" onClick={install}>
                        <span className="dl-btn-icon" aria-hidden="true"><DownloadIcon /></span>
                        <span className="dl-btn-text">
                          <strong>Install RollSync App</strong>
                          <small>Install directly from the browser</small>
                        </span>
                      </button>
                    )}
                  </>
                )}
                {platform === 'ios' && (
                  <a className="dl-btn dl-btn-primary" href="#install">
                    <span className="dl-btn-icon" aria-hidden="true"><AppleIcon /></span>
                    <span className="dl-btn-text">
                      <strong>Add to Home Screen</strong>
                      <small>See the iPhone installation steps</small>
                    </span>
                  </a>
                )}
              </div>
            )}

            <ul className="dl-perks">
              <li>✓ Completely free</li>
              <li>✓ Same account, same data</li>
              <li>✓ QR scanning with the camera</li>
              <li>✓ Only a few MB, fast updates</li>
            </ul>

            <p className="dl-login-link">
              Already have an account? <a href="/">Sign in →</a>
            </p>
          </div>

          <div className="dl-hero-visual" aria-hidden="true">
            <div className="dl-phone">
              <div className="dl-phone-notch" />
              <img src={ROLLSYNC_APP_PREVIEW} alt="" />
            </div>
            <div className="dl-float dl-float-a"><FeatureIcon kind="qr" /> QR Attendance</div>
            <div className="dl-float dl-float-b"><FeatureIcon kind="chart" /> Live Reports</div>
          </div>
        </div>
      </header>

      {/* ---------- FEATURES ---------- */}
      <section className="dl-section">
        <div className="dl-wrap">
          <p className="dl-kicker">What you get in the app</p>
          <h2 className="dl-h2">College attendance, now in your pocket</h2>
          <div className="dl-features">
            {FEATURES.map((f) => (
              <article className="dl-feature" key={f.title}>
                <span className="dl-feature-icon" aria-hidden="true"><FeatureIcon kind={f.icon} /></span>
                <h3>{f.title}</h3>
                <p>{f.text}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ---------- INSTALL STEPS ---------- */}
      <section className="dl-section dl-section-alt" id="install">
        <div className="dl-wrap">
          <p className="dl-kicker">Easy to install</p>
          <h2 className="dl-h2">Follow the steps for your device</h2>
          <p className="dl-devices-note">Your device option is shown first — the options for other devices are also available below.</p>
          <div className="dl-devices">
            <DeviceCard icon={<MonitorIcon />} title="Desktop" current={platform === 'desktop'}>
              <div className="dl-card-btns">
                {promptEvent ? (
                  <button type="button" className="dl-card-btn dl-card-btn-primary" onClick={install}>
                    <span className="dl-card-btn-main"><DownloadIcon size={20} /> Install in Browser</span>
                  </button>
                ) : (
                  <span className="dl-card-btn dl-card-btn-primary dl-card-btn-note">
                    <span className="dl-card-btn-main"><DownloadIcon size={20} /> Install in Browser</span>
                    <small>Use the install icon in the Chrome/Edge address bar</small>
                  </span>
                )}
                <a className="dl-card-btn dl-card-btn-ghost" href="/RollSync-Setup.exe" download="RollSync-Setup.exe">
                  <span className="dl-card-btn-main"><WindowsIcon size={22} /> Download .exe File</span>
                  <small>Setup file for Windows · 81 MB</small>
                </a>
              </div>
              <ol className="dl-steps">
                <li><strong>Browser install:</strong> Open this page in Chrome or Edge, tap <strong>Install RollSync App</strong>, then confirm <strong>Install</strong> — the app opens in its own window and can be pinned to the taskbar.</li>
                <li><strong>.exe file:</strong> Download <strong>RollSync-Setup.exe</strong>, run it and complete the setup.</li>
                <li>If Windows shows a warning, choose <strong>“More info” → “Run anyway”</strong> — this appears for every new app.</li>
              </ol>
            </DeviceCard>

            <DeviceCard icon={<AndroidIcon />} title="Android" current={platform === 'android'}>
              <div className="dl-card-btns">
                <a className="dl-card-btn dl-card-btn-primary" href="/RollSync-Student.apk" download="RollSync-Student.apk">
                  <span className="dl-card-btn-main"><AndroidIcon size={22} /> Download Student App</span>
                  <small>RollSync-Student.apk · v1.0.1 · 0.21 MB · student login only</small>
                </a>
                <a className="dl-card-btn" href="/RollSync.apk" download="RollSync.apk">
                  <span className="dl-card-btn-main"><AndroidIcon size={22} /> Staff / All-Role App</span>
                  <small>RollSync.apk · v1.0.6 · teachers &amp; admin (existing installs keep updating)</small>
                </a>
                <p className="muted">Teachers, HOD and Admin can also sign in on the web at <strong>rollsync.malac.pp.ua/admin</strong>.</p>
              </div>
              <ol className="dl-steps">
                <li>Students download <strong>RollSync-Student.apk</strong> using the first button above.</li>
                <li>Tap the downloaded file.</li>
                <li>If Android asks for permission, allow the browser under <strong>“Install unknown apps”</strong>, then tap <strong>Install</strong>.</li>
                <li>If Play Protect blocks it, choose <strong>“Install anyway”</strong> — this warning appears for every app installed outside the Play Store.</li>
                <li>The icon will appear on your home screen — sign in with the same account.</li>
              </ol>
            </DeviceCard>


            <DeviceCard icon={<AppleIcon size={30} />} title="iPhone / iPad" current={platform === 'ios'}>
              <ol className="dl-steps">
                <li>Open <strong>rollsync.malac.pp.ua/download</strong> in Safari.</li>
                <li>Tap the <strong>Share</strong> button at the bottom (square with an up arrow).</li>
                <li>Choose <strong>“Add to Home Screen”</strong> from the list.</li>
                <li>Tap <strong>Add</strong> — the icon will appear on your home screen.</li>
              </ol>
            </DeviceCard>
          </div>

          <p className="dl-requirements">
            <strong>System Requirements:</strong> Windows 10/11 (Chrome/Edge) · Android 8+ · iOS 14+ (Safari) ·
            Internet connection required · Camera and permission required for QR scanning.
          </p>
        </div>
      </section>

      {/* ---------- FAQ ---------- */}
      <section className="dl-section">
        <div className="dl-wrap">
          <p className="dl-kicker">Common questions</p>
          <h2 className="dl-h2">Questions &amp; Answers</h2>
          <div className="dl-faqs">
            {FAQS.map((f) => (
              <article className="dl-faq" key={f.q}>
                <h3>{f.q}</h3>
                <p>{f.a}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ---------- FOOTER ---------- */}
      <footer className="dl-footer">
        <img className="dl-footer-logo" src={ROLLSYNC_LOGO_DARK} alt="RollSync" />
        <p>RollSync — Smart Attendance System • Govt. Graduate College Samanabad Faisalabad</p>
        <p>Go back to <a href="/">rollsync.malac.pp.ua</a> and sign in with your account.</p>
      </footer>
    </div>
  );
}
