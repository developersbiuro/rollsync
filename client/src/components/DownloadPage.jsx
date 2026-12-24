import React, { useEffect, useState } from 'react';
import { ROLLSYNC_LOGO_DARK_THEME } from '../assets/rollsyncLogoDark.js';
import { ROLLSYNC_APP_PREVIEW } from '../assets/downloadPreview.js';

/* Public download page — rollsync.malac.pp.ua/download
   Owner 2026-12-17: sirf Student Android App download ho.
   Staff/all-role APK, desktop exe aur iPhone/PWA options page se
   hataye gaye hain; un ke files/endpoints existing installs aur
   in-app updates ke liye chalte rahenge, bas yahan offer nahi hote.
   Teachers/HOD/Admin web par /admin se sign in karte hain. */

const FEATURES = [
  { icon: 'check', title: 'Digital Check-in', text: 'Teacher lecture open karta hai, student apne bound mobile se Check In dabata hai — backend location aur device verify karke attendance lagata hai.' },
  { icon: 'phone', title: 'One Student, One Mobile', text: 'Pehle login par mobile student ke account se bind ho jata hai. Dusra student usi mobile se login nahi kar sakta.' },
  { icon: 'chart', title: 'Attendance & Timetable', text: 'Apni attendance, subject by subject percentage, timetable aur notifications — sab student app me.' },
  { icon: 'mail', title: 'Leave Requests', text: 'Student app se leave apply kare, teacher approve ya reject kare — status foran nazar aata hai.' },
];

const FAQS = [
  { q: 'Is the Student App free?', a: 'Yes — the Student Android App and installation are completely free. There are no charges.' },
  { q: 'Who can use this app?', a: 'Only students. Teachers sign in at rollsync.malac.pp.ua/teacher and Admin/HOD at rollsync.malac.pp.ua/admin.' },
  { q: 'Is the app data separate from the website?', a: 'No. The app and website are one system — the same account, attendance and timetable.' },
  { q: 'Is internet required?', a: 'Yes. Attendance is verified by the backend, so an internet connection and location must be on. Attendance cannot be saved offline.' },
];

const AndroidIcon = ({ size = 34 }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" fill="#3ddc84">
    <path d="M14.5 7.2 18 12.4M33.5 7.2 30 12.4" stroke="#3ddc84" strokeWidth="3" strokeLinecap="round" fill="none" />
    <path d="M10 22a14 14 0 0 1 28 0v1H10z" />
    <rect x="10" y="25" width="28" height="13" rx="3" />
    <circle cx="18" cy="18.5" r="2.1" fill="#0a1f44" />
    <circle cx="30" cy="18.5" r="2.1" fill="#0a1f44" />
  </svg>
);

const FeatureIcon = ({ kind }) => {
  const common = { width: 30, height: 30, viewBox: '0 0 24 24', fill: 'none', stroke: '#0A6E8C', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  if (kind === 'check') return (<svg {...common}><circle cx="12" cy="12" r="9" /><path d="m8.5 12.2 2.4 2.4 4.6-5" /></svg>);
  if (kind === 'phone') return (<svg {...common}><rect x="7" y="2.5" width="10" height="19" rx="2" /><path d="M11 18.5h2" /></svg>);
  if (kind === 'chart') return (<svg {...common}><path d="M4 20V10M10 20V4M16 20v-8M22 20H2" /></svg>);
  return (<svg {...common}><rect x="2.5" y="5" width="19" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>);
};

export default function DownloadPage() {
  /* Version label comes from /api/app/version (same source the
     in-app update check uses) so it can never drift from the
     shipped Student APK again — it sat at v1.0.5 after v1.0.6
     shipped. Fallback matches the current release if the fetch
     fails. Size: RollSync-Student.apk is 3,718,282 bytes = 3.5 MB. */
  const [studentVersion, setStudentVersion] = useState('1.0.8');
  useEffect(() => {
    document.title = 'Download RollSync Student App';
    fetch('/api/app/version', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((v) => { if (v?.androidStudent?.versionName) setStudentVersion(v.androidStudent.versionName); })
      .catch(() => {});
    return () => { document.title = 'RollSync — Smart Attendance System'; };
  }, []);

  return (
    <div className="dl-page">
      <header className="dl-hero">
        <div className="dl-hero-glow dl-hero-glow-a" aria-hidden="true" />
        <div className="dl-hero-glow dl-hero-glow-b" aria-hidden="true" />
        <div className="dl-hero-inner">
          <div className="dl-hero-copy">
            <img className="dl-logo" src={ROLLSYNC_LOGO_DARK_THEME} alt="RollSync — Smart Attendance System" />
            <p className="dl-eyebrow">Govt. Graduate College Samanabad Faisalabad</p>
            <h1>Download the<br />RollSync <span className="dl-grad">Student App</span></h1>
            <p className="dl-hero-sub">
              Student attendance on your own mobile — Digital Check-in,
              timetable, attendance history and notifications, all in one app.
              The same account and live data as the website.
            </p>

            <div className="dl-cta-row">
              <a className="dl-btn dl-btn-primary" href="/RollSync-Student.apk" download="RollSync-Student.apk">
                <span className="dl-btn-icon" aria-hidden="true"><AndroidIcon /></span>
                <span className="dl-btn-text">
                  <strong>Student Android App</strong>
                  <small>For students only · v{studentVersion} · 3.5 MB</small>
                </span>
              </a>
            </div>

            <ul className="dl-perks">
              <li>✓ Completely free</li>
              <li>✓ Student login only</li>
              <li>✓ One student, one bound mobile</li>
              <li>✓ Location must be on</li>
            </ul>

            <p className="dl-login-link">
              Teachers: <a href="/teacher">rollsync.malac.pp.ua/teacher</a> · Admin/HOD: <a href="/admin">rollsync.malac.pp.ua/admin →</a>
            </p>
          </div>

          <div className="dl-hero-visual" aria-hidden="true">
            <div className="dl-phone">
              <div className="dl-phone-notch" />
              <img src={ROLLSYNC_APP_PREVIEW} alt="" />
            </div>
            <div className="dl-float dl-float-a"><FeatureIcon kind="check" /> Digital Check-in</div>
            <div className="dl-float dl-float-b"><FeatureIcon kind="chart" /> Live Attendance</div>
          </div>
        </div>
      </header>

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

      <section className="dl-section dl-section-alt" id="install">
        <div className="dl-wrap">
          <p className="dl-kicker">Easy to install</p>
          <h2 className="dl-h2">Install the Student App</h2>
          <div className="dl-devices">
            <section className="dl-device dl-device-current">
              <div className="dl-device-head">
                <span className="dl-device-icon" aria-hidden="true"><AndroidIcon /></span>
                <div>
                  <h3>Android — Student App</h3>
                  <span className="dl-device-badge">Students only</span>
                </div>
              </div>
              <div className="dl-card-btns">
                <a className="dl-card-btn dl-card-btn-primary" href="/RollSync-Student.apk" download="RollSync-Student.apk">
                  <span className="dl-card-btn-main"><AndroidIcon size={22} /> Download Student App</span>
                  <small>RollSync-Student.apk · v{studentVersion} · 3.5 MB · student login only</small>
                </a>
                <p className="muted">Teachers download the Teacher app at <strong>rollsync.malac.pp.ua/teacher/download</strong> and Admin/HOD download the Admin app at <strong>rollsync.malac.pp.ua/admin/download</strong> — this page is Student app only.</p>
              </div>
              <ol className="dl-steps">
                <li>Download <strong>RollSync-Student.apk</strong> using the button above.</li>
                <li>Tap the downloaded file.</li>
                <li>If Android asks for permission, allow the browser under <strong>“Install unknown apps”</strong>, then tap <strong>Install</strong>.</li>
                <li>If Play Protect blocks it, choose <strong>“Install anyway”</strong> — this warning appears for every app installed outside the Play Store.</li>
                <li>Open the app, turn <strong>location on</strong>, and sign in with your student account. Your mobile binds to your account on first login.</li>
              </ol>
            </section>
          </div>

          <p className="dl-requirements">
            <strong>System Requirements:</strong> Android 8+ · Internet connection required ·
            Location must be on for the app to open · Camera permission for QR fallback.
          </p>
        </div>
      </section>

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

      <footer className="dl-footer">
        <img className="dl-footer-logo" src={ROLLSYNC_LOGO_DARK_THEME} alt="RollSync" />
        <p>RollSync — Smart Attendance System • Govt. Graduate College Samanabad Faisalabad</p>
        <p>Students sign in in the app. Teachers: <a href="/teacher">/teacher</a> · Admin/HOD: <a href="/admin">/admin</a></p>
      </footer>
    </div>
  );
}
