import React, { useEffect, useState } from 'react';
import { ROLLSYNC_LOGO_HORIZONTAL } from '../assets/rollsyncLogoSide.js';
import { ROLLSYNC_LOGO_HORIZONTAL_DARK } from '../assets/rollsyncLogoSideDark.js';
import { ROLLSYNC_LOGO_DARK_THEME } from '../assets/rollsyncLogoDark.js';
import { COLLEGE_BUILDING } from '../assets/collegeBuilding.js';
import { COLLEGE_EMBLEM } from '../assets/collegeEmblem.js';

/* ==================================================================
   RollSync public website (browser visitors who are not signed in).
   Pages: Home / About / Features / How It Works / Contact /
   Privacy / Terms. English only, navy #0D233B + teal design system
   from styles.css (scoped .public- classes appended there).
   Supplied logos/emblem/building photo are used as-is; icons are
   inline SVG (no emoji). No invented phone numbers or email
   addresses anywhere — contact routes through the college.
   ================================================================== */

const COLLEGE = 'Govt. Graduate College Samanabad Faisalabad';

const NAV = [
  { path: '/', label: 'Home', page: 'home' },
  { path: '/about', label: 'About', page: 'about' },
  { path: '/features', label: 'Features', page: 'features' },
  { path: '/how-it-works', label: 'How It Works', page: 'how-it-works' },
  { path: '/contact', label: 'Contact', page: 'contact' },
];

const TITLES = {
  home: 'RollSync — Smart Attendance System',
  about: 'About — RollSync',
  features: 'Features — RollSync',
  'how-it-works': 'How It Works — RollSync',
  contact: 'Contact — RollSync',
  privacy: 'Privacy Policy — RollSync',
  terms: 'Terms of Use — RollSync',
};

/* Small inline SVG icon set (stroke style, matches the app UI). */
const P = ({ children, size = 22 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const Ic = {
  qr: (s) => <P size={s}><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3z" /><path d="M21 14v3h-3" /><path d="M14 21h3" /><path d="M21 21v-.01" /></P>,
  shield: (s) => <P size={s}><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z" /><polyline points="9 11.5 11 13.5 15 9.5" /></P>,
  chart: (s) => <P size={s}><line x1="12" y1="20" x2="12" y2="10" /><line x1="18" y1="20" x2="18" y2="4" /><line x1="6" y1="20" x2="6" y2="16" /></P>,
  users: (s) => <P size={s}><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></P>,
  calendar: (s) => <P size={s}><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></P>,
  clock: (s) => <P size={s}><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></P>,
  bell: (s) => <P size={s}><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></P>,
  file: (s) => <P size={s}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /></P>,
  idCard: (s) => <P size={s}><rect x="2" y="5" width="20" height="14" rx="2" /><circle cx="8" cy="11" r="2" /><path d="M5.2 17c.4-1.4 1.5-2 2.8-2s2.4.6 2.8 2" /><line x1="14" y1="9" x2="19" y2="9" /><line x1="14" y1="13" x2="19" y2="13" /></P>,
  key: (s) => <P size={s}><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4" /></P>,
  book: (s) => <P size={s}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></P>,
  check: (s) => <P size={s}><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" /></P>,
  cap: (s) => <P size={s}><polygon points="12 3 22 8 12 13 2 8 12 3" /><path d="M6 10.5V16c0 1.66 2.69 3 6 3s6-1.34 6-3v-5.5" /><line x1="22" y1="8" x2="22" y2="13" /></P>,
  arrow: (s) => <P size={s}><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></P>,
  menu: (s) => <P size={s}><line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" /></P>,
  x: (s) => <P size={s}><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></P>,
  download: (s) => <P size={s}><path d="M12 3v12" /><path d="m6.5 10.5 5.5 5.5 5.5-5.5" /><path d="M4 20h16" /></P>,
  login: (s) => <P size={s}><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" /><polyline points="10 17 15 12 10 7" /><line x1="15" y1="12" x2="3" y2="12" /></P>,
  building: (s) => <P size={s}><rect x="4" y="3" width="16" height="18" rx="1" /><path d="M9 21v-4h6v4" /><path d="M8 7h.01M12 7h.01M16 7h.01M8 11h.01M16 11h.01" /></P>,
  pin: (s) => <P size={s}><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0z" /><circle cx="12" cy="10" r="3" /></P>,
  phone: (s) => <P size={s}><rect x="6" y="2" width="12" height="20" rx="2" /><path d="M12 18h.01" /></P>,
  eye: (s) => <P size={s}><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" /><circle cx="12" cy="12" r="3" /></P>,
};

const FEATURES = [
  {
    icon: 'pin', title: 'Digital Check-in — GPS Attendance from the Teacher’s Device',
    text: 'When the teacher opens a lecture, RollSync creates the attendance circle from that teacher’s own device location — 10 metres for a classroom, with 20, 30 or 50 metres available for large rooms and halls. Students inside the circle check in from the app; the server verifies the location before recording attendance.',
  },
  {
    icon: 'phone', title: 'Student App, One Bound Mobile',
    text: 'Students use the RollSync Student Android app, downloadable from this website. Each student account binds to one mobile: another student cannot mark attendance from that phone, and changing phones needs college approval.',
  },
  {
    icon: 'qr', title: 'Dynamic QR and QR ID Cards',
    text: 'If GPS is weak in a room, attendance can still be marked with the teacher’s Changing QR code, which refreshes every 10 seconds, or by scanning the QR code on the student’s college ID card. Reissuing a card invalidates the old code.',
  },
  {
    icon: 'calendar', title: 'Timetable and Lectures',
    text: 'Departments, classes and university-wide subjects are set up once. Teachers are allocated directly in each class timetable — no separate assignment step — and RollSync produces the dated lectures, period by period, with teacher, room and class clash checks.',
  },
  {
    icon: 'chart', title: 'Reports and Percentages',
    text: 'Attendance registers, subject by subject and student-wise percentages, and low-attendance (defaulter) lists are generated from the same records marked in class. Exactly 75% is not counted as a defaulter.',
  },
  {
    icon: 'file', title: 'Leave Applications',
    text: 'Students apply for leave inside RollSync and teachers, HODs and administration decide on the request in the system, so approved leave is reflected in the attendance record.',
  },
  {
    icon: 'bell', title: 'Announcements and Notifications',
    text: 'College announcements are published in RollSync, and users receive in-app notifications for lecture opening, leave decisions, attendance corrections and timetable changes that concern them.',
  },
  {
    icon: 'shield', title: 'Role-Based Access, Integrity and Audit',
    text: 'Students see only their own record, teachers their assigned classes, and HODs and administration manage the college. Duplicate rolls, emails and subjects are blocked, mistaken records can be deleted safely when nothing is linked to them, and important actions are written to an change history.',
  },
];

const PORTALS = [
  {
    icon: 'cap', title: 'Student App',
    text: 'Students sign in on the RollSync Student Android app with the account issued by the college. The phone binds to that one student, and attendance is marked with Check In when the teacher opens the lecture.',
    points: ['Check In inside the teacher’s attendance circle', 'Timetable, attendance and percentage', 'Leave, announcements and QR ID card'],
  },
  {
    icon: 'book', title: 'Teacher Portal',
    text: 'Teachers sign in at rollsync.malac.pp.ua/teacher, open their assigned lecture, and watch attendance arrive live. The attendance circle is created from the teacher’s own device location.',
    points: ['Open lecture and set the radius', 'Live attendance list', 'Reports, leave and corrections'],
  },
  {
    icon: 'users', title: 'HOD Portal',
    text: 'Heads of department sign in at /admin and administer the college-wide setup — faculty, students, subjects and timetables — and review attendance and device requests.',
    points: ['College-wide administration', 'Timetable and student devices', 'Leave, reports and oversight'],
  },
  {
    icon: 'key', title: 'Super Admin Portal',
    text: 'The Super Admin controls the whole system at /admin: accounts and roles, HOD appointments, academic setup, settings, data-integrity checks and the complete reporting and audit view.',
    points: ['Accounts, roles and settings', 'Full reports and change history', 'Integrity checks and safe deletion'],
  },
];

const STEPS = [
  {
    title: 'The lecture is scheduled',
    text: 'Administration and HODs set up departments, classes and subjects, and build each class timetable with the teacher allocated directly in it. RollSync turns the timetable into dated lectures and blocks teacher, room and class clashes.',
  },
  {
    title: 'The teacher opens attendance',
    text: 'In the classroom the teacher signs in at /teacher and opens the lecture. RollSync creates the attendance circle from the teacher’s own device location — 10 metres for a classroom, or a larger radius for a hall.',
  },
  {
    title: 'Students check in from their own phone',
    text: 'Each student opens the Student app, signed in on the mobile bound to their account, and presses Check In. The server verifies the student, the bound device, the lecture and the GPS location before recording Present or Late.',
  },
  {
    title: 'Records, leave and reports follow',
    text: 'The teacher sees the live list. Weak GPS gives a Pending result with the reason, never a false Present; Dynamic QR and QR ID cards remain as fallbacks, and percentages and short attendance lists are generated from the final record.',
  },
];

export default function PublicSite({ page = 'home', onNavigate }) {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    document.title = TITLES[page] || TITLES.home;
    setMenuOpen(false);
  }, [page]);

  /* Real hrefs (direct load / refresh / share work via the SPA
     fallback); a plain left click is handled in-app so moving
     between public pages and to /login does not reload the bundle.
     /download is intentionally NOT intercepted — it stays a normal
     full-page navigation exactly as before. */
  const go = (path) => (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (onNavigate) onNavigate(path);
    else window.location.assign(path);
  };

  const link = (path, className, children, extra = {}) => (
    <a href={path} className={className} onClick={go(path)} {...extra}>{children}</a>
  );

  return (
    <div className="public-site">
      <a className="public-skip" href="#public-main">Skip to content</a>

      <header className="public-header">
        <div className="public-wrap public-header-in">
          {link('/', 'public-brand', (
            <><img className="logo-light-theme" src={ROLLSYNC_LOGO_HORIZONTAL} alt="RollSync — Smart Attendance System" /><img className="logo-dark-theme" src={ROLLSYNC_LOGO_HORIZONTAL_DARK} alt="" aria-hidden="true" /></>
          ), { 'aria-label': 'RollSync home' })}
          <nav className={`public-nav ${menuOpen ? 'open' : ''}`} aria-label="Public site">
            {NAV.map((item) => (
              <React.Fragment key={item.path}>
                {link(item.path, `public-nav-link ${page === item.page ? 'active' : ''}`, item.label,
                  page === item.page ? { 'aria-current': 'page' } : {})}
              </React.Fragment>
            ))}
            <a className="public-nav-link" href="/download">Download App</a>
            {link('/login', 'btn amber public-login-btn', (<>{Ic.login(17)}<span>Login</span></>))}
          </nav>
          <button type="button" className="public-menu-btn" aria-expanded={menuOpen}
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            onClick={() => setMenuOpen((v) => !v)}>
            {menuOpen ? Ic.x(22) : Ic.menu(22)}
          </button>
        </div>
      </header>

      <main id="public-main">
        {page === 'home' && <Home link={link} />}
        {page === 'about' && <About link={link} />}
        {page === 'features' && <Features link={link} />}
        {page === 'how-it-works' && <HowItWorks link={link} />}
        {page === 'contact' && <Contact link={link} />}
        {page === 'privacy' && <Privacy link={link} />}
        {page === 'terms' && <Terms link={link} />}
      </main>

      <footer className="public-footer">
        <div className="public-wrap public-footer-grid">
          <div className="public-footer-brand">
            <img src={ROLLSYNC_LOGO_DARK_THEME} alt="RollSync — Smart Attendance System" />
            <p>RollSync is the smart attendance system of {COLLEGE} — GPS check-in from the student app, timetables, leave and reports in one place.</p>
          </div>
          <nav aria-label="Site">
            <h3>Site</h3>
            {NAV.map((item) => (
              <React.Fragment key={item.path}>{link(item.path, 'public-footer-link', item.label)}</React.Fragment>
            ))}
          </nav>
          <nav aria-label="Access">
            <h3>Access</h3>
            {link('/download', 'public-footer-link', 'Student App')}
            {link('/teacher', 'public-footer-link', 'Teacher Login')}{link('/admin', 'public-footer-link', 'Admin / HOD Login')}
            <a className="public-footer-link" href="/download">Download App</a>
            {link('/how-it-works', 'public-footer-link', 'How It Works')}
            {link('/contact', 'public-footer-link', 'Contact')}
          </nav>
          <nav aria-label="Legal">
            <h3>Legal</h3>
            {link('/privacy', 'public-footer-link', 'Privacy Policy')}
            {link('/terms', 'public-footer-link', 'Terms of Use')}
          </nav>
        </div>
        <div className="public-wrap public-footer-base">
          <span>© {new Date().getFullYear()} RollSync — {COLLEGE}. All rights reserved.</span>
          <span>Accounts are issued by the college. There is no public sign-up.</span>
        </div>
      </footer>
    </div>
  );
}

/* ------------------------------ shared pieces ------------------------------ */

function PageHero({ kicker, title, lead }) {
  return (
    <section className="public-page-hero">
      <div className="public-wrap">
        <p className="public-kicker light">{kicker}</p>
        <h1>{title}</h1>
        {lead && <p className="public-page-lead">{lead}</p>}
      </div>
    </section>
  );
}

function SectionHead({ kicker, title, lead }) {
  return (
    <div className="public-section-head">
      <p className="public-kicker">{kicker}</p>
      <h2>{title}</h2>
      {lead && <p>{lead}</p>}
    </div>
  );
}

function FeatureGrid({ items }) {
  return (
    <div className="public-grid public-grid-features">
      {items.map((f) => (
        <article className="public-card" key={f.title}>
          <span className="public-card-ic">{Ic[f.icon](24)}</span>
          <h3>{f.title}</h3>
          <p>{f.text}</p>
        </article>
      ))}
    </div>
  );
}

function PortalGrid() {
  return (
    <div className="public-grid public-grid-portals">
      {PORTALS.map((p) => (
        <article className="public-card public-portal-card" key={p.title}>
          <span className="public-card-ic">{Ic[p.icon](24)}</span>
          <h3>{p.title}</h3>
          <p>{p.text}</p>
          <ul className="public-checklist">
            {p.points.map((point) => (
              <li key={point}><span className="public-check">{Ic.check(16)}</span>{point}</li>
            ))}
          </ul>
        </article>
      ))}
    </div>
  );
}

function DynamicQrSection({ link }) {
  return (
    <section className="public-section public-section-navy">
      <div className="public-wrap public-split">
        <div>
          <p className="public-kicker light">Digital Check-in · GPS Attendance</p>
          <h2>The circle starts at the teacher’s device</h2>
          <p>
            When a teacher opens a lecture, RollSync takes that teacher’s device location as the
            centre and draws the attendance circle around it — <strong>10 metres</strong> for a
            normal classroom. For a large room or hall the teacher can choose 20, 30 or 50 metres,
            so a class of 100 to 200 students is covered the same way. Sir Salman’s lecture uses
            Sir Salman’s device; an HOD’s lecture uses the HOD’s device.
          </p>
          <p>
            The student then presses <strong>Check In</strong> in the Student app. Attendance is not
            marked by itself: the server first verifies the student’s login, the mobile bound to
            that student, the open lecture and the GPS location, and only then records Present or
            Late. The teacher watches the list fill in live.
          </p>
          <p className="public-honest">
            <span className="public-honest-ic">{Ic.eye(20)}</span>
            <span>
              <strong>When GPS is weak, RollSync says so.</strong> Indoor location can be uncertain,
              so an unclear reading becomes Pending with the reason shown — never a guessed
              Present and never an automatic Absent. The student can try again, and the teacher’s
              Changing QR code (refreshed every 10 seconds) and the student QR ID card remain
              available as fallbacks. Location is read only at Check In, never tracked in the
              background.
            </span>
          </p>
          {link('/how-it-works', 'btn amber public-btn', (<>See how a session runs {Ic.arrow(17)}</>))}
        </div>
        <div className="public-qr-visual" aria-hidden="true">
          <div className="public-qr-card">
            <span className="public-qr-live"><span className="public-live-dot" /> Lecture open</span>
            <span className="public-qr-glyph">{Ic.pin(150)}</span>
            <span className="public-qr-refresh">{Ic.clock(17)} 10 m classroom · up to 50 m hall</span>
            <span className="public-qr-bar"><span /></span>
          </div>
          <div className="public-qr-note">
            <span className="public-check">{Ic.check(17)}</span>
            One student, one bound mobile
          </div>
          <div className="public-qr-note">
            <span className="public-check">{Ic.check(17)}</span>
            Server verifies before marking attendance
          </div>
        </div>
      </div>
    </section>
  );
}

function ReportsSecuritySection() {
  return (
    <section className="public-section">
      <div className="public-wrap">
        <SectionHead kicker="Reports and Security" title="Records the college can rely on"
          lead="Attendance is only useful if it can be checked. RollSync keeps one record per lecture and builds every report from it." />
        <div className="public-grid public-grid-two">
          <article className="public-card public-wide-card">
            <span className="public-card-ic">{Ic.chart(24)}</span>
            <h3>Reports</h3>
            <ul className="public-checklist">
              <li><span className="public-check">{Ic.check(16)}</span>Daily and lecture by lecture attendance registers</li>
              <li><span className="public-check">{Ic.check(16)}</span>Student-wise and subject by subject attendance percentages</li>
              <li><span className="public-check">{Ic.check(16)}</span>Low-attendance (defaulter) identification for follow-up</li>
              <li><span className="public-check">{Ic.check(16)}</span>Leave status reflected in the final record</li>
              <li><span className="public-check">{Ic.check(16)}</span>Pending GPS results kept separate from Present and Absent</li>
            </ul>
          </article>
          <article className="public-card public-wide-card">
            <span className="public-card-ic">{Ic.shield(24)}</span>
            <h3>Security</h3>
            <ul className="public-checklist">
              <li><span className="public-check">{Ic.check(16)}</span>Accounts are issued by the college — there is no public sign-up</li>
              <li><span className="public-check">{Ic.check(16)}</span>Role-based access: students, teachers, HODs and Super Admin see only what their role allows</li>
              <li><span className="public-check">{Ic.check(16)}</span>Password recovery by a one-time code sent to the registered email address</li>
              <li><span className="public-check">{Ic.check(16)}</span>An change history records important actions and attendance corrections</li>
              <li><span className="public-check">{Ic.check(16)}</span>Location read only at Check In — no background tracking, no facial recognition</li>
            </ul>
          </article>
        </div>
      </div>
    </section>
  );
}

function CtaBand({ link }) {
  return (
    <section className="public-cta">
      <div className="public-wrap public-cta-in">
        <div>
          <h2>Already have a RollSync account?</h2>
          <p>Students sign in on the Student Android app. Teachers sign in at /teacher and HODs/Admin at /admin.</p>
        </div>
        <div className="public-cta-btns">
          {link('/teacher', 'btn amber public-btn', (<>{Ic.login(18)} Teacher Login</>))}
          <a className="btn ghost public-btn public-btn-on-dark" href="/download">{Ic.download(18)} Download App</a>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------ pages ------------------------------ */

function Home({ link }) {
  return (
    <>
      <section className="public-hero">
        <div className="public-wrap public-hero-in">
          <div className="public-hero-txt">
            <p className="public-hero-eyebrow">{Ic.building(16)} {COLLEGE}</p>
            <h1>Smart attendance, <span>without the paper register.</span></h1>
            <p className="public-hero-lead">
              The teacher opens the lecture and RollSync draws the attendance circle from the
              teacher’s own device. Students check in from the app on the mobile bound to
              their account, and timetables, leave and reports stay in one system.
            </p>
            <div className="public-hero-btns">
              <a className="btn amber public-btn public-btn-lg" href="/download">{Ic.download(19)} Download Student App</a>
              {link('/how-it-works', 'btn ghost public-btn public-btn-lg public-btn-on-dark', 'How It Works')}
            </div>
            <ul className="public-hero-points">
              <li><span className="public-check">{Ic.check(16)}</span>GPS circle from the teacher’s device — 10 m to 50 m</li>
              <li><span className="public-check">{Ic.check(16)}</span>One student, one bound mobile</li>
              <li><span className="public-check">{Ic.check(16)}</span>Reports, leave and notifications built in</li>
            </ul>
          </div>
          <div className="public-hero-media">
            <img src={COLLEGE_BUILDING} alt={`${COLLEGE} entrance`} />
            <span className="public-hero-caption">{COLLEGE}</span>
          </div>
        </div>
      </section>

      <section className="public-section">
        <div className="public-wrap">
          <SectionHead kicker="Features" title="Attendance, timetable and leave — one college record"
            lead="From the timetable that creates each lecture to the short attendance list at the end of term, RollSync keeps the whole attendance cycle together — GPS check-in first, Dynamic QR and ID cards as fallbacks." />
          <FeatureGrid items={FEATURES.slice(0, 6)} />
          <p className="public-center-btn">
            {link('/features', 'btn ghost public-btn', (<>Explore all features {Ic.arrow(17)}</>))}
          </p>
        </div>
      </section>

      <DynamicQrSection link={link} />

      <section className="public-section">
        <div className="public-wrap">
          <SectionHead kicker="Portals" title="One system, four portals"
            lead="Each role signs in to its own portal and sees exactly the classes, records and controls that belong to that role." />
          <PortalGrid />
        </div>
      </section>

      <section className="public-section public-section-alt">
        <div className="public-wrap">
          <SectionHead kicker="How It Works" title="From timetable to marked attendance"
            lead="Four steps take a lecture from the timetable to a checked attendance record." />
          <ol className="public-steps">
            {STEPS.map((step, i) => (
              <li className="public-step" key={step.title}>
                <span className="public-step-num">{i + 1}</span>
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </li>
            ))}
          </ol>
          <p className="public-center-btn">
            {link('/how-it-works', 'btn ghost public-btn', (<>Read the full walkthrough {Ic.arrow(17)}</>))}
          </p>
        </div>
      </section>

      <ReportsSecuritySection />
      <CtaBand link={link} />
    </>
  );
}

function About({ link }) {
  return (
    <>
      <PageHero kicker="About RollSync" title="Attendance built for this college"
        lead={`RollSync is the smart attendance system of ${COLLEGE}. It replaces the paper register with a checked, reportable record of every lecture.`} />
      <section className="public-section">
        <div className="public-wrap public-split public-split-media">
          <div>
            <h2>Why RollSync exists</h2>
            <p>
              Paper registers are slow to mark, easy to lose and hard to turn into the percentages
              and short attendance lists a college needs each term. RollSync was built so that attendance
              is recorded once, at the lecture itself, and every register, percentage and report is
              generated from that single record.
            </p>
            <p>
              The system covers the full cycle: academic setup (departments, classes, university-wide
              subjects and giving subjects and timetable), class timetables with teachers allocated directly
              in them, GPS attendance from the teacher’s device with Dynamic QR and student QR ID
              cards as fallbacks, leave applications, announcements and notifications, and
              reporting for teachers, HODs and administration.
            </p>
            <h2>How it is run</h2>
            <p>
              Accounts are issued by the college. Students sign in on the Student Android app, on the
              mobile bound to their account; teachers sign in at /teacher and HODs/the Super Admin at /admin,
              and access follows the role. There is no public sign-up,
              and attendance decisions, corrections and disputes remain with the college
              administration, exactly as they do with a paper register.
            </p>
            <ul className="public-checklist public-about-list">
              <li><span className="public-check">{Ic.check(16)}</span>Built around the college timetable and class structure</li>
              <li><span className="public-check">{Ic.check(16)}</span>Honest about weak GPS — Pending with a reason, never a guessed Present</li>
              <li><span className="public-check">{Ic.check(16)}</span>Location only at Check In — no background tracking or facial recognition</li>
              <li><span className="public-check">{Ic.check(16)}</span>Student Android app for students; browser at /teacher and /admin for staff</li>
            </ul>
            <p className="public-inline-btns">
              {link('/features', 'btn amber public-btn', 'See the features')}
              {link('/contact', 'btn ghost public-btn', 'Contact the college')}
            </p>
          </div>
          <figure className="public-about-media">
            <img className="public-about-photo" src={COLLEGE_BUILDING} alt={`${COLLEGE} entrance`} />
            <figcaption>
              <img className="public-about-emblem" src={COLLEGE_EMBLEM} alt={`Emblem of ${COLLEGE}`} />
              <span>{COLLEGE}</span>
            </figcaption>
          </figure>
        </div>
      </section>
      <section className="public-section public-section-alt">
        <div className="public-wrap">
          <SectionHead kicker="Portals" title="Who uses RollSync" />
          <PortalGrid />
        </div>
      </section>
      <CtaBand link={link} />
    </>
  );
}

function Features({ link }) {
  return (
    <>
      <PageHero kicker="Features" title="What RollSync does"
        lead="GPS attendance from the teacher’s device, a bound student app, Dynamic QR and ID-card fallbacks, timetables, leave, announcements, reports and role-based security — the complete attendance cycle in one system." />
      <section className="public-section">
        <div className="public-wrap">
          <FeatureGrid items={FEATURES} />
        </div>
      </section>
      <DynamicQrSection link={link} />
      <ReportsSecuritySection />
      <CtaBand link={link} />
    </>
  );
}

function HowItWorks({ link }) {
  return (
    <>
      <PageHero kicker="How It Works" title="How attendance is marked"
        lead="A lecture moves from the timetable to a checked record in four steps. Here is exactly what happens at each one." />
      <section className="public-section">
        <div className="public-wrap">
          <ol className="public-steps public-steps-detail">
            {STEPS.map((step, i) => (
              <li className="public-step" key={step.title}>
                <span className="public-step-num">{i + 1}</span>
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <DynamicQrSection link={link} />

      <section className="public-section">
        <div className="public-wrap">
          <SectionHead kicker="Other Ways Attendance Is Recorded" title="Fallbacks, corrections and leave" />
          <div className="public-grid public-grid-features">
            <article className="public-card">
              <span className="public-card-ic">{Ic.idCard(24)}</span>
              <h3>Student QR ID card</h3>
              <p>
                Where GPS is weak, attendance can be marked with the teacher&apos;s Changing QR code, or by
                scanning the QR code on the student&apos;s college ID card. The card code carries a secret, and reissuing a card
                invalidates the previous code, so an old print or screenshot no longer works.
              </p>
            </article>
            <article className="public-card">
              <span className="public-card-ic">{Ic.check(24)}</span>
              <h3>Corrections</h3>
              <p>
                Genuine mistakes can be corrected by the teacher or administration, and corrections
                are recorded in the change history with the attendance record, so the history of a
                record can always be checked.
              </p>
            </article>
            <article className="public-card">
              <span className="public-card-ic">{Ic.file(24)}</span>
              <h3>Leave</h3>
              <p>
                Students apply for leave in RollSync before or after an absence. The request is
                decided by the teacher, HOD or administration in the system, and approved leave is
                shown as leave — not absence — in registers and percentages.
              </p>
            </article>
          </div>
          <div className="public-note">
            <h3>Getting started</h3>
            <p>
              There is nothing to register on this website. Your account is issued by the college.
              Students install the Student app from the <a className="public-inline-link" href="/download">download page</a> and
              sign in there — the phone then binds to that student. Teachers, HODs and Admin sign in
              at {link('/admin', 'public-inline-link', '/admin')}. Forgotten passwords are reset with a
              one-time code sent to the registered email address.
            </p>
          </div>
        </div>
      </section>
      <CtaBand link={link} />
    </>
  );
}

function Contact({ link }) {
  return (
    <>
      <PageHero kicker="Contact" title="Contact"
        lead={`RollSync accounts and attendance are managed by ${COLLEGE}. Please contact the college through the channels below.`} />
      <section className="public-section">
        <div className="public-wrap public-contact-grid">
          <article className="public-card public-wide-card">
            <span className="public-card-ic">{Ic.building(24)}</span>
            <h3>{COLLEGE}</h3>
            <p>
              For admission, account and attendance matters, please contact the college
              administration or your department office in person during college hours. This website
              does not publish a phone number or email address for the college, and there is no
              contact form — enquiries are handled by the college office directly.
            </p>
          </article>
          <article className="public-card public-wide-card">
            <span className="public-card-ic">{Ic.users(24)}</span>
            <h3>Who to ask</h3>
            <ul className="public-checklist">
              <li><span className="public-check">{Ic.check(16)}</span><span><strong>Students:</strong> ask your class teacher first, then your Head of Department, for attendance, leave or ID-card questions.</span></li>
              <li><span className="public-check">{Ic.check(16)}</span><span><strong>Teachers:</strong> contact your Head of Department or the college administration for account and class-setup matters.</span></li>
              <li><span className="public-check">{Ic.check(16)}</span><span><strong>New students:</strong> your RollSync account is issued by the college after admission — there is no public sign-up on this website.</span></li>
            </ul>
          </article>
          <article className="public-card public-wide-card">
            <span className="public-card-ic">{Ic.key(24)}</span>
            <h3>Account help</h3>
            <p>
              Students sign in on the Student Android app; teachers, HODs and Admin sign in at
              {link('/admin', 'public-inline-link', '/admin')}. Forgotten passwords are reset with a one-time code sent to your
              registered email address. If you cannot access that email address, or your account
              details are wrong, the college administration can correct them for you.
            </p>
            <p className="public-inline-btns">
              {link('/teacher', 'btn amber public-btn', (<>{Ic.login(17)} Teacher Login</>))}
              <a className="btn ghost public-btn" href="/download">{Ic.download(17)} Download App</a>
            </p>
          </article>
          <figure className="public-about-media public-contact-media">
            <img className="public-about-photo" src={COLLEGE_BUILDING} alt={`${COLLEGE} entrance`} />
            <figcaption>
              <img className="public-about-emblem" src={COLLEGE_EMBLEM} alt={`Emblem of ${COLLEGE}`} />
              <span>{COLLEGE}</span>
            </figcaption>
          </figure>
        </div>
      </section>
      <CtaBand link={link} />
    </>
  );
}

function LegalSection({ title, children }) {
  return (
    <section className="public-legal-block">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Privacy({ link }) {
  return (
    <>
      <PageHero kicker="Privacy Policy" title="Privacy Policy"
        lead="What data RollSync holds, why it holds it, who can see it, and what it does not collect." />
      <section className="public-section">
        <div className="public-wrap public-legal">
          <p className="public-legal-intro">
            RollSync is the attendance system of {COLLEGE}. It is used by the college to record
            student and teacher attendance and to administer classes, timetables, leave and
            reports. This policy describes the data the system holds for that purpose.
          </p>

          <LegalSection title="Data RollSync holds">
            <ul>
              <li><strong>Account and personal details</strong> issued or confirmed by the college: name, role (student, teacher, HOD or administrator), college roll number and related identifiers, department and class.</li>
              <li><strong>Contact details</strong> provided for the account, including the registered email address used for password recovery.</li>
              <li><strong>Academic setup:</strong> subjects, timetable with direct teacher allocation, and lectures.</li>
              <li><strong>Attendance records:</strong> present, absent, late and leave status per lecture, including how attendance was marked (GPS check-in, a Dynamic QR scan or an ID-card scan), the distance and GPS accuracy recorded at check-in, and any later correction.</li>
              <li><strong>Leave applications</strong> and their decisions, and college announcements and notifications.</li>
              <li><strong>Device and QR data:</strong> the mobile bound to a student account (a public device key, never the private key), the code on a student ID card, and the short-lived codes used in Changing QR sessions, which expire after about 10 seconds.</li>
              <li><strong>Security and audit records:</strong> sign-in and session information and an change history of important actions, used to protect accounts and to check how a record was created or changed.</li>
            </ul>
          </LegalSection>

          <LegalSection title="What RollSync does not collect">
            <ul>
              <li><strong>No background location tracking.</strong> Location is read only when a teacher opens a lecture or a student presses Check In. RollSync does not follow where anyone is, and raw student coordinates are not stored — only the calculated distance, GPS accuracy and decision.</li>
              <li><strong>No facial recognition.</strong> Photographs used on ID cards are for visual identification only and are not processed for face matching.</li>
              <li><strong>No active fingerprint attendance.</strong> Attendance is marked by Dynamic QR, ID-card QR or by the teacher; fingerprint attendance is not in active use.</li>
              <li><strong>Camera use is limited to scanning.</strong> The camera is used only when a user opens the QR scanner, to read the code in front of it.</li>
            </ul>
          </LegalSection>

          <LegalSection title="Why the data is used">
            <p>
              Data is used to run college attendance: marking and checking lecture attendance,
              producing registers, percentages and low-attendance lists, deciding leave, publishing
              college announcements, sending account and attendance notifications, and keeping accounts
              secure. Attendance data is an education record of the college; it is not sold, and it
              is not used for advertising.
            </p>
          </LegalSection>

          <LegalSection title="Who can see the data">
            <p>Access follows the user&apos;s role and is enforced by the system:</p>
            <ul>
              <li>Students can see their own subjects, timetable, attendance and leave.</li>
              <li>Teachers can see the classes and students assigned to them.</li>
              <li>HODs and the Super Admin administer the college-wide setup and records.</li>
            </ul>
            <p>
              This public website shows no personal data. Personal records are only available after
              signing in with an account issued by the college.
            </p>
          </LegalSection>

          <LegalSection title="Storage, retention and security">
            <p>
              Records are kept for as long as the college needs them for attendance, examination
              eligibility and related administration, in line with college record-keeping practice.
              Accounts are protected by passwords, role-based access and session controls; password
              recovery uses a one-time code sent to the registered email address. The system keeps
              an change history so that changes to attendance records can be reviewed.
            </p>
            <p>
              RollSync keeps you signed in with a secure session cookie in the browser, or a protected token in the app. It does
              not use advertising trackers on this website.
            </p>
          </LegalSection>

          <LegalSection title="Your questions and corrections">
            <p>
              If your name, roll number, class or contact details are wrong, or you have a question
              about your attendance record, contact your teacher, your Head of Department or the
              college administration — see the {link('/contact', 'public-inline-link', 'Contact page')}.
              The college can correct account details and review attendance records with you.
            </p>
          </LegalSection>

          <LegalSection title="Changes to this policy">
            <p>
              If the way RollSync handles data changes — for example if a new attendance method is
              introduced — this page will be updated to describe it before or as it takes effect.
            </p>
          </LegalSection>
        </div>
      </section>
      <CtaBand link={link} />
    </>
  );
}

function Terms({ link }) {
  return (
    <>
      <PageHero kicker="Terms of Use" title="Terms of Use"
        lead="The conditions for using RollSync and this website, as a student, teacher, HOD or administrator of the college." />
      <section className="public-section">
        <div className="public-wrap public-legal">
          <p className="public-legal-intro">
            RollSync is provided by {COLLEGE} for recording and administering attendance. By signing
            in and using RollSync you agree to these terms and to the college rules that apply to
            attendance.
          </p>

          <LegalSection title="Accounts">
            <ul>
              <li>Accounts are issued by the college to its students, teachers, HODs and administrators. There is no public sign-up.</li>
              <li>Your account is personal. Keep your password to yourself and do not sign in as, or share your account with, another person.</li>
              <li>Tell your teacher, HOD or the college administration promptly if you believe someone else has used your account.</li>
              <li>The college may suspend or close an account when a student leaves or a staff role ends, or where these terms are broken.</li>
            </ul>
          </LegalSection>

          <LegalSection title="Honest attendance">
            <ul>
              <li>Only mark your own attendance, and only for a lecture you are attending.</li>
              <li>Do not check in for someone else, lend your bound mobile or account for attendance, share or relay a live Changing QR code, or use another student&apos;s ID card or account. This is proxy attendance and is treated as misconduct under college rules.</li>
              <li>Teachers and administrators must mark and correct attendance accurately; corrections are recorded in the change history.</li>
              <li>A GPS check-in records that your bound mobile was inside the teacher&apos;s attendance circle when you pressed Check In; a Dynamic QR scan records that a current code was scanned from your account. The college may still verify presence in the classroom, and the teacher&apos;s record in the room prevails in case of dispute.</li>
            </ul>
          </LegalSection>

          <LegalSection title="Attendance decisions">
            <p>
              Percentages, leave decisions, corrections and examination-eligibility consequences are
              decided by the college under its own rules. If you believe a record is wrong, raise it
              with your teacher or Head of Department promptly — see the{' '}
              {link('/contact', 'public-inline-link', 'Contact page')}. RollSync provides the record;
              the decision rests with the college administration.
            </p>
          </LegalSection>

          <LegalSection title="Acceptable use">
            <ul>
              <li>Use RollSync only for college attendance and related administration.</li>
              <li>Do not attempt to access another user&apos;s account or records, interfere with the service, or probe it for weaknesses.</li>
              <li>Announcements and notifications are for college communication; do not post content that is unlawful, abusive or unrelated to the college.</li>
            </ul>
          </LegalSection>

          <LegalSection title="Availability">
            <p>
              RollSync is provided as a college service and may occasionally be unavailable for
              maintenance or because of network or hosting problems. Where the system is unavailable
              in a lecture, the teacher&apos;s alternative record for that lecture stands and can be
              entered or corrected afterwards.
            </p>
          </LegalSection>

          <LegalSection title="Privacy">
            <p>
              How attendance and account data is handled is described in the{' '}
              {link('/privacy', 'public-inline-link', 'Privacy Policy')}, which forms part of these terms.
            </p>
          </LegalSection>

          <LegalSection title="Changes">
            <p>
              The college may update RollSync and these terms as the system develops. The current
              version is the one published on this page; continued use of RollSync after a change
              means you accept the updated terms.
            </p>
          </LegalSection>
        </div>
      </section>
      <CtaBand link={link} />
    </>
  );
}
