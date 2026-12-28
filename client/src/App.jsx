import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { api, registerPushToken } from './api.js';
import Login from './components/Login.jsx';
import AppVersionLine, { isInstalledApp, isStudentApp, isTeacherApp, isAdminApp } from './components/AppVersionLine.jsx';
import InstallPrompt from './components/InstallPrompt.jsx';
import { ToastProvider, toast } from './components/ui.jsx';
import { lazyWithRetry } from './lazyRetry.js';
const DownloadPage = lazyWithRetry(() => import('./components/DownloadPage.jsx'));
const RoleDownloadPage = lazyWithRetry(() => import('./components/RoleDownloadPage.jsx'));
/* Public website for unauthenticated browser visitors — code-split
   like the portals so login / the installed app never download it. */
const PublicSite = lazyWithRetry(() => import('./components/PublicSite.jsx'));

/* Public pages by path. Unauthenticated BROWSER visitors see these;
   /login shows the existing Login, the installed app goes straight
   to Login, an authenticated session is unchanged, and /download
   keeps its existing handling below. */
const PUBLIC_PAGES = {
  '/': 'home',
  '/about': 'about',
  '/features': 'features',
  '/how-it-works': 'how-it-works',
  '/contact': 'contact',
  '/privacy': 'privacy',
  '/terms': 'terms',
};
const normalizePath = (pathname) => {
  const p = String(pathname || '/').replace(/\/+$/, '');
  return p === '' ? '/' : p;
};
/* Perf: portals are code-split — the login/first paint no longer
   downloads and parses every section of every portal (the single
   bundle was ~477 KB gzipped). Each portal chunk loads on first
   use and is then served from the immutable asset cache. */
const TeacherPortal = lazyWithRetry(() => import('./components/TeacherPortal.jsx'));
const AdminPortal = lazyWithRetry(() => import('./components/AdminPortal.jsx'));
const StudentPortal = lazyWithRetry(() => import('./components/StudentPortal.jsx'));
import { I } from './components/icons.jsx';
import { ROLLSYNC_LOGO_SIDEBAR } from './assets/rollsyncLogoSidebar.js';
import { ROLLSYNC_LOGO_HORIZONTAL } from './assets/rollsyncLogoSide.js';
import { ROLLSYNC_LOGO_HORIZONTAL_DARK } from './assets/rollsyncLogoSideDark.js';
import { COLLEGE_BUILDING } from './assets/collegeBuilding.js';

const KEY = 'qattend_session';

/* Light / dark theme (owner 2026-12-24: "light or dark theme b
   bnao") — choice persists in localStorage; first visit follows
   the device. index.html applies it before first paint. */
/* Apply + persist a theme everywhere: DOM, localStorage, cookie,
   and notify every mounted toggle. Server profile is the durable
   copy (WebView storage can vanish on refresh — owner 2026-12-25). */
function applyThemePreference(next) {
  if (next !== 'dark' && next !== 'light') return;
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  try { localStorage.setItem('rollsync-theme', next); } catch {}
  try { document.cookie = `rollsync-theme=${next}; path=/; max-age=31536000; SameSite=Lax`; } catch {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'dark' ? '#081827' : '#0C2239');
  try { window.dispatchEvent(new CustomEvent('rollsync-theme-changed', { detail: { theme: next } })); } catch {}
}
function ThemeToggle({ floating = false }) {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  useEffect(() => {
    const onTheme = (e) => { if (e.detail && (e.detail.theme === 'dark' || e.detail.theme === 'light')) setTheme(e.detail.theme); };
    window.addEventListener('rollsync-theme-changed', onTheme);
    return () => window.removeEventListener('rollsync-theme-changed', onTheme);
  }, []);
  /* Favicon is NOT swapped here: it auto-detects the browser
     scheme in main.jsx (owner 2026-12-25). Swapping it with the
     in-app theme left the navy R invisible in dark Chrome when
     the saved site theme was light. */
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    applyThemePreference(next);
    setTheme(next);
    /* Durable copy on the account profile + stored session, so a
       WebView refresh that loses localStorage/cookies still
       restores this exact choice from the server. */
    try {
      const sess = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (sess && sess.type && sess[sess.type]) {
        sess[sess.type] = { ...sess[sess.type], themePreference: next };
        localStorage.setItem(KEY, JSON.stringify(sess));
        api.put('/api/auth/theme', { theme: next }).catch(() => {});
      }
    } catch {}
  };
  return (
    <button type="button" className={`theme-toggle no-print${floating ? ' theme-toggle-floating' : ''}`}
      onClick={toggle} aria-pressed={theme === 'dark'}
      aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      title={theme === 'dark' ? 'Light theme' : 'Dark theme'}>
      {theme === 'dark'
        ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
        : <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>}
      <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
    </button>
  );
}


/* Sidebar navigation per role. `tab` is the portal view key; `kind` presets
   the Register form (Students vs Subjects share the Register view).
   Phase 10F: coherent grouped navigation — People / Academics /
   Attendance / Reports for Admin/HOD; My Teaching / Students for
   teachers; My Studies / Leave for students. Headings only; every
   section stays visible, nothing is hidden behind a submenu. */
const NAV = {
  /* Master architecture (2026-12-15): exact grouped sidebar.
     Fingerprint Devices, separate Teacher Attendance and duplicate
     manual Mark Attendance are removed from primary
     navigation only — their routes/data are preserved. */
  admin: [
    { id: 'dashboard', tab: 'dashboard', label: 'Dashboard', icon: 'home', group: 'Overview' },
    { id: 'students', tab: 'students', label: 'Students', icon: 'userPlus', group: 'Teachers and HODs' },
    { id: 'teachers', tab: 'teachers', label: 'Teachers', icon: 'users', group: 'Teachers and HODs' },
    { id: 'hods', tab: 'hods', label: 'HODs', icon: 'key', group: 'Teachers and HODs' },
    { id: 'subjects', tab: 'subjects', label: 'Subjects List', icon: 'book', group: 'Classes and Subjects' },
    { id: 'academic', tab: 'academic', label: 'Departments, Programs & Semesters', icon: 'cap', group: 'Classes and Subjects' },
    { id: 'timetable', tab: 'timetable', label: 'Timetable & Classrooms', icon: 'calendar', group: 'Classes and Subjects' },
    { id: 'promotion', tab: 'promotion', label: 'Move to Next Semester', icon: 'cap', group: 'Classes and Subjects' },
    { id: 'examination', tab: 'examination', label: 'Exams', icon: 'file', group: 'Classes and Subjects' },
    { id: 'digital-devices', tab: 'digital-devices', label: 'Live Attendance', icon: 'checkCircle', group: 'Attendance' },
    { id: 'lectures', tab: 'lectures', label: 'Lectures', icon: 'clock', group: 'Attendance' },
    { id: 'records', tab: 'records', label: 'Attendance Records', icon: 'list', group: 'Attendance' },
    { id: 'corrections', tab: 'corrections', label: 'Corrections', icon: 'checkCircle', group: 'Attendance' },
    { id: 'leaves', tab: 'leaves', label: 'Leave Requests', icon: 'send', group: 'Attendance' },
    { id: 'dynamic-qr', tab: 'dynamic-qr', label: 'Changing QR', icon: 'qr', group: 'Attendance' },
    { id: 'cards', tab: 'cards', label: 'QR Cards', icon: 'qr', group: 'Attendance' },
    { id: 'reports', tab: 'reports', label: 'Reports', icon: 'chart', group: 'Reports and Messages' },
    { id: 'news', tab: 'news', label: 'Announcements', icon: 'news', group: 'Reports and Messages' },
    { id: 'notifications', tab: 'notifications', label: 'Notifications', icon: 'bell', group: 'Reports and Messages' },
    { id: 'roles', tab: 'roles', label: 'Who Can Do What', icon: 'key', group: 'System' },
    { id: 'audit', tab: 'audit', label: 'Change History', icon: 'file', group: 'System' },
    { id: 'settings', tab: 'settings', label: 'Settings', icon: 'sliders', group: 'System' },
    { id: 'profile', tab: 'profile', label: 'My Profile', icon: 'idCard', group: 'System' },
  ],
  /* Teacher Portal cleanup (owner 2026-12-19): exact sidebar.
     Digital Check-in + Dynamic QR live INSIDE My Lectures (QR
     alongside open check-in, 10s refresh — owner rule); My
     Subjects/My Semesters data shows inside Lectures/Timetable/
     Classes; Student Registration is Admin Portal only. Removed
     nav only — routes/data/history preserved, old hash links
     fall back to Dashboard via the role guard below. */
  teacher: [
    { id: 'dashboard', tab: 'dashboard', label: 'Dashboard', icon: 'home', group: 'Overview' },
    { id: 'lectures', tab: 'lectures', label: 'My Lectures', icon: 'clock', group: 'My Teaching' },
    { id: 'timetable', tab: 'timetable', label: 'My Timetable', icon: 'calendar', group: 'My Teaching' },
    { id: 'classes', tab: 'classes', label: 'My Classes', icon: 'users', group: 'My Teaching' },
    { id: 'profile', tab: 'profile', label: 'My Profile', icon: 'idCard', group: 'Account' },
    { id: 'notifications', tab: 'notifications', label: 'Notifications', icon: 'bell', group: 'Account' },
    { id: 'security', tab: 'security', label: 'Security', icon: 'key', group: 'Account' },
  ],
  /* Student app redesign (owner 2026-12-19): exact sidebar.
     Check In is the bottom-nav primary action; QR scan/card stay
     accessible inside Check In / Profile (owner fallback rule),
     not as duplicate sidebar items. Owner 2026-12-19 (later):
     Announcements have their OWN page + bottom tab; Notifications
     is a separate page opened from the top bell icon (unread
     badge) and from Profile — sidebar keeps both. */
  student: [
    { id: 'dashboard', tab: 'dashboard', label: 'Dashboard', icon: 'home', group: 'Overview' },
    { id: 'academics', tab: 'academics', label: 'My Subjects and Class', icon: 'book', group: 'My Subjects and Class' },
    { id: 'timetable', tab: 'timetable', label: 'Weekly Timetable', icon: 'calendar', group: 'My Subjects and Class' },
    { id: 'attendance', tab: 'attendance', label: 'Attendance & Reports', icon: 'list', group: 'My Subjects and Class' },
    { id: 'leave', tab: 'leave', label: 'Leave & Requests', icon: 'send', group: 'Student Help' },
    { id: 'announcements', tab: 'announcements', label: 'Announcements', icon: 'news', group: 'Student Help' },
    { id: 'notifications', tab: 'notifications', label: 'Notifications', icon: 'bell', group: 'Student Help' },
    { id: 'profile', tab: 'profile', label: 'My Profile', icon: 'idCard', group: 'Account' },
    { id: 'security', tab: 'security', label: 'Security & Devices', icon: 'key', group: 'Account' },
  ],
};

const initials = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

/* Phase C (item 11): hash deep links inside the portal, e.g.
   #/admin/audit, #/teacher/lectures, #/student/attendance.
   Hash routing is deliberate: the public paths (/about, /login,
   /download, …), the APK WebView and the desktop app keep working
   exactly as before (no server rewrites, no pathname changes),
   while Back/Forward, refresh and shared links land on the right
   section. Role guard: a link naming another role's section (or an
   unknown section) falls back to that user's own dashboard — the
   server still enforces every permission on the API itself. */
const parseHashRoute = () => {
  const m = String(window.location.hash || '').match(/^#\/(admin|teacher|student)\/([a-z0-9-]+)$/);
  return m ? { role: m[1], id: m[2] } : null;
};
const hashFor = (role, id) => `#/${role}/${id}`;

export default function App() {
  /* Current path drives the public-site / login routing below.
     PublicSite links carry real hrefs; plain clicks are intercepted
     and routed here with pushState so Back/Forward, direct loads
     and refreshes (SPA fallback) all land on the right page. */
  const [path, setPath] = useState(() => normalizePath(window.location.pathname));
  useEffect(() => {
    const onPop = () => setPath(normalizePath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  /* PublicSite sets its own per-page title; restore the app title
     everywhere else (login, portals) after in-app navigation. */
  useEffect(() => {
    if (!PUBLIC_PAGES[path]) document.title = 'RollSync — Smart Attendance System';
    const indexable = Boolean(PUBLIC_PAGES[path]) || path === '/download';
    let robots = document.querySelector('meta[name="robots"]');
    if (!robots) { robots = document.createElement('meta'); robots.name = 'robots'; document.head.appendChild(robots); }
    robots.content = indexable ? 'index, follow' : 'noindex, nofollow';
    let canon = document.querySelector('link[rel="canonical"]');
    if (!canon) { canon = document.createElement('link'); canon.rel = 'canonical'; document.head.appendChild(canon); }
    canon.href = 'https://rollsync.malac.pp.ua' + (indexable ? path : '/');
  }, [path]);
  const navigate = useCallback((to) => {
    if (normalizePath(window.location.pathname) !== to) {
      window.history.pushState(null, '', to);
    }
    setPath(to);
    window.scrollTo({ top: 0 });
  }, []);

  /* Public app-download page: rollsync.malac.pp.ua/download — no
     login required, works on direct load/refresh (SPA fallback).
     Unchanged: nothing routes into or out of /download in-app
     (links to it are plain anchors), so this early return still
     only ever happens on a fresh page load. */
  if (path === '/download') {
    return (<ToastProvider><InstallPrompt /><ThemeToggle floating /><Suspense fallback={<div className="rs-loading" role="status" aria-label="Loading RollSync"><img src="/icons/icon-192.png" alt="" /><b>RollSync</b><span className="rs-loading-bar"><i /></span></div>}><DownloadPage /></Suspense></ToastProvider>);
  }
  /* Owner 2026-12-23: download options login pages se khatam har
     jagah — alag pages /admin/download aur /teacher/download;
     student ka direct /download hi hai. No login required. */
  if (path === '/admin/download' || path === '/teacher/download') {
    const role = path.startsWith('/admin') ? 'admin' : 'teacher';
    return (<ToastProvider><InstallPrompt /><ThemeToggle floating /><Suspense fallback={<div className="rs-loading" role="status" aria-label="Loading RollSync"><img src="/icons/icon-192.png" alt="" /><b>RollSync</b><span className="rs-loading-bar"><i /></span></div>}><RoleDownloadPage role={role} /></Suspense></ToastProvider>);
  }

  const [session, setSession] = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem(KEY)) || null;
      /* Phase A: on web the stored session is the PROFILE only
         (the token lives in the HttpOnly cookie; /api/auth/me
         below verifies it). In the installed app the stored
         session must still carry its Bearer token. A record
         without type/role record is invalid either way. */
      const needsToken = isInstalledApp();
      if (!s || (needsToken && !s.token) || !s.type || !(s.teacher || s.admin || s.student)) {
        if (s) localStorage.removeItem(KEY);
        return null;
      }
      /* Strip any legacy web token from storage on sight. */
      if (!needsToken && s.token) {
        delete s.token;
        localStorage.setItem(KEY, JSON.stringify(s));
      }
      return s;
    } catch { return null; }
  });
  /* Phase A session restore (web): verify the cookie session with
     the server and refresh the profile; also restore when only
     the cookie survived (CSRF cookie present, no stored profile).
     A 401 with a stored profile means the session is dead. */
  useEffect(() => {
    if (isInstalledApp()) return;
    const hasCsrfCookie = /(?:^|;\s*)rollsync_csrf=/.test(document.cookie || '');
    if (!session && !hasCsrfCookie) return;
    let cancelled = false;
    api.get('/api/auth/me').then((me) => {
      if (cancelled || !me || !me.type) return;
      const restored = { type: me.type, [me.type]: me[me.type], loginAt: (session && session.loginAt) || Date.now() };
      localStorage.setItem(KEY, JSON.stringify(restored));
      setSession((cur) => (cur && cur.type === restored.type
        && JSON.stringify(cur[me.type]) === JSON.stringify(restored[me.type]) ? cur : restored));
    }).catch((err) => {
      if (cancelled) return;
      if (err && err.status === 401 && session) {
        localStorage.removeItem(KEY);
        setSession(null);
        setLoginNotice('Session expired — please log in again.');
        window.history.replaceState(null, '', '/login');
        setPath('/login');
      }
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* Perf: reload renders instantly from the persisted bootstrap
     cache; the refresh below revalidates in the background. */
  useEffect(() => {
    if (!session) return undefined;
    registerPushToken();
    /* Re-register whenever the app comes back to the front: a token
       issued/rotated while closed, or a registration lost earlier,
       is healed without needing a fresh login. */
    const again = () => { if (!document.hidden) registerPushToken(true); };
    document.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => { document.removeEventListener('visibilitychange', again); window.removeEventListener('focus', again); };
  }, [session]);
  /* Theme restore from the account profile on EVERY load (owner
     2026-12-25: app refresh reverted to light). Stored session
     applies instantly; /api/auth/me then confirms the server copy
     — including in the installed app, where session restore above
     is skipped. */
  const themeCheckedFor = useRef('');
  useEffect(() => {
    if (!session || !session.type) return;
    const rec = session[session.type] || {};
    if (rec.themePreference === 'dark' || rec.themePreference === 'light') applyThemePreference(rec.themePreference);
    const id = `${session.type}:${rec.loginId || rec.teacherId || rec.collegeRoll || rec.id || ''}`;
    if (themeCheckedFor.current === id) return;
    themeCheckedFor.current = id;
    api.get('/api/auth/me').then((me) => {
      const t = me && (me.themePreference || (me[me.type] && me[me.type].themePreference));
      if (t === 'dark' || t === 'light') {
        applyThemePreference(t);
        try {
          const sess = JSON.parse(localStorage.getItem(KEY) || 'null');
          if (sess && sess.type === me.type && sess[sess.type]) {
            sess[sess.type] = { ...sess[sess.type], themePreference: t };
            localStorage.setItem(KEY, JSON.stringify(sess));
          }
        } catch {}
      }
    }).catch(() => {});
  }, [session]);
  const [data, setData] = useState(() => api.peek('/api/bootstrap') || { students: [], teachers: [], subjects: [] });
  const [nav, setNav] = useState({ tab: 'dashboard', preset: null });
  const [drawer, setDrawer] = useState(false);
  /* Phase 5: the bell is the REAL notifications system — the count
     is the caller's unread notifications (leave applications,
     decisions, corrections, warnings, announcements), not a
     pending-leave tally. Pending-leave counts still live inside the
     Leaves screens themselves. */
  const [unread, setUnread] = useState(0);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifLoading, setNotifLoading] = useState(false);
  const [notifs, setNotifs] = useState([]);
  const [query, setQuery] = useState('');
  const [profileTab, setProfileTab] = useState(null);
  const [profileReturn, setProfileReturn] = useState(false);
  const [loginNotice, setLoginNotice] = useState('');
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const on = () => { setOnline(true); toast('Back online — RollSync is connected again.', 'success'); }; const off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  /* api.js expires the stored session when a token is definitively
     rejected (after its one silent retry) and fires this event — land
     on the login screen WITH a visible explanation, never a silent
     reset or a shell that can never load. */
  useEffect(() => {
    const onExpired = () => {
      localStorage.removeItem(KEY);
      setSession(null);
      setLoginNotice('Session expired — please log in again.');
      /* Land on /login (not the public home page) so the notice is
         seen on the login screen, exactly as before. */
      window.history.replaceState(null, '', '/login');
      setPath('/login');
    };
    window.addEventListener('rollsync-session-expired', onExpired);
    return () => window.removeEventListener('rollsync-session-expired', onExpired);
  }, []);

  /* Accessibility refinement (2026-12-15): labels focus their field on
     click, success/error banners announce via aria-live, Escape closes
     the topmost overlay/modal. Global, behaviour-only. */
  useEffect(() => {
    const onClick = (e) => {
      const label = e.target.closest && e.target.closest('label');
      if (!label || label.htmlFor) return;
      const field = label.parentElement && label.parentElement.querySelector('input,select,textarea');
      if (field) field.focus();
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      const overlays = document.querySelectorAll('.modal-overlay, .help-overlay, .drawer-overlay.open');
      const top = overlays[overlays.length - 1];
      if (top) top.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    };
    const tag = () => document.querySelectorAll('.success,.error').forEach((el) => {
      if (!el.getAttribute('aria-live')) el.setAttribute('aria-live', el.classList.contains('error') ? 'assertive' : 'polite');
      if (!el.getAttribute('role')) el.setAttribute('role', el.classList.contains('error') ? 'alert' : 'status');
    });
    tag();
    const mo = new MutationObserver(tag);
    mo.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    return () => { mo.disconnect(); document.removeEventListener('click', onClick); document.removeEventListener('keydown', onKey); };
  }, []);

  const refresh = useCallback(() => api.get('/api/bootstrap').then(setData).catch(() => {
    /* Session-expiry 401s are handled centrally in api.js (one silent
       retry, then the bounce above). Any other failure simply leaves
       the data already on screen in place. */
  }), []);
  /* Installed-app sessions without a token cannot load data —
     send them back to login. Web sessions legitimately have no
     stored token (HttpOnly cookie instead). */
  useEffect(() => {
    if (session && isInstalledApp() && !session.token) { localStorage.removeItem(KEY); setSession(null); }
  }, [session]);
  useEffect(() => { if (session) refresh(); }, [session, refresh]);
  /* Auto-bind (owner 2026-12-17): first successful student login in
     the installed app binds THIS mobile automatically — no manual
     Register button hunt. Once per student per app session; the
     server enforces one student <-> one mobile. */
  const bindAttemptedFor = useRef('');
  useEffect(() => {
    if (!session || session.type !== 'student' || !isInstalledApp()) return;
    const sid = (session.student && (session.student.id || session.student.collegeRoll)) || '';
    if (!sid || bindAttemptedFor.current === sid) return;
    bindAttemptedFor.current = sid;
    import('./components/DigitalAttendance.jsx')
      .then(({ ensureDeviceBound }) => ensureDeviceBound())
      .then((r) => {
        if (r.ok && r.pendingReview) toast('This mobile is recorded as a replacement device — Admin/HOD approval is needed before it can mark attendance.', 'info');
        else if (r.ok && !r.alreadyRegistered) toast('This mobile is now bound to your account for attendance.', 'success');
        else if (!r.ok && r.code === 'DEVICE_BOUND_OTHER_STUDENT') {
          /* Owner test 2026-12-17: two students logged in on the
             same mobile. One student = one mobile is enforced at
             login in the app: refuse this login clearly. Admin/HOD
             can revoke/replace the binding from Digital Check-in
             & Devices. */
          bindAttemptedFor.current = '';
          logout();
          setLoginNotice('This mobile is already bound to another student. One mobile can be used by only one student — log in on your own mobile, or ask Admin/HOD to unbind/replace the device.');
        }
        else if (!r.ok) {
          /* Bind could not be verified (network/key/chunk): do not
             leave a usable session on an unverified mobile. */
          bindAttemptedFor.current = '';
          logout();
          setLoginNotice(r.message || 'Your mobile could not be verified — check your internet connection and log in again.');
        }
      })
      .catch(() => {
        bindAttemptedFor.current = '';
        logout();
        setLoginNotice('Your mobile could not be verified — check your internet connection and log in again.');
      });
  }, [session]);
  useEffect(() => {
    const onUpdated = (e) => {
      if (e.detail && e.detail.path === '/api/bootstrap') {
        const fresh = api.peek('/api/bootstrap');
        if (fresh) setData(fresh);
      }
    };
    window.addEventListener('rollsync-cache-updated', onUpdated);
    return () => window.removeEventListener('rollsync-cache-updated', onUpdated);
  }, []);
  /* Perf: warm the dashboard + news caches shortly after sign-in so
     the first dashboard paint is already populated. */
  useEffect(() => {
    if (!session) return undefined;
    /* Perf (login): fire immediately, in parallel with bootstrap —
       the old 600 ms delay was pure added waiting after login. */
    if (session.type !== 'student') api.get('/api/dashboard/home').catch(() => {});
    api.get('/api/news').catch(() => {});
    return undefined;
  }, [session]);

  const loadUnread = useCallback(() => {
    if (!session) { setUnread(0); return; }
    api.get('/api/notifications/unread-count')
      .then((r) => setUnread(r.unread || 0))
      .catch(() => {});
  }, [session]);
  useEffect(() => { loadUnread(); }, [loadUnread, data, nav.tab]);
  /* In-app notification polling (no FCM): bell stays live so a
     laptop "Send to my phone" reaches the teacher app in seconds. */
  useEffect(() => {
    if (!session) return undefined;
    const t = setInterval(loadUnread, 15000);
    return () => clearInterval(t);
  }, [session, loadUnread]);

  /* Phase C deep links: apply the hash route for the signed-in
     role (on login/session-restore and on Back/Forward), guarded
     against other roles' sections. */
  useEffect(() => {
    if (!session) return undefined;
    const applyHash = () => {
      const route = parseHashRoute();
      const items = (NAV[session.type] || []).filter((item) => item.id !== 'hods'
        || (session.type === 'admin' && session.admin && session.admin.role === 'superadmin'));
      const alias = session.type === 'student'
        ? { subjects: 'academics', semester: 'academics', apply: 'leave', myleaves: 'leave', leaves: 'leave', news: 'announcements', 'digital-checkin': 'checkin', 'scan-qr': 'checkin', card: 'profile' }
        : session.type === 'admin' ? { faculty: 'academic' } : {};
      const routeId = route ? (alias[route.id] || route.id) : null;
      const item = route && route.role === session.type
        ? (routeId === 'checkin' ? { id: 'checkin', tab: 'digital-checkin' } : items.find((i) => i.id === routeId)) : null;
      if (item) {
        setNav((cur) => (cur.tab === item.tab && ((cur.preset && cur.preset.kind) || null) === (item.kind || null)
          ? cur : { tab: item.tab, preset: item.kind ? { kind: item.kind } : null }));
      } else {
        /* No route / wrong role / unknown section: normalise to
           this user's dashboard link without a history entry. */
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hashFor(session.type, 'dashboard')}`);
        setNav((cur) => (cur.tab === 'dashboard' && !cur.preset ? cur : { tab: 'dashboard', preset: null }));
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, [session]);

  /* Owner 2026-12-24: the bell opens the notification CENTER
     (dropdown panel) in every portal — never a page jump. */
  const toggleNotifs = useCallback(() => {
    setNotifOpen((open) => {
      if (!open) {
        setNotifLoading(true);
        api.get('/api/notifications?limit=50')
          .then((r) => { setNotifs(r.notifications || []); setUnread(r.unread || 0); })
          .catch(() => {})
          .finally(() => setNotifLoading(false));
      }
      return !open;
    });
  }, []);
  /* Notification center closes on Escape / route change. */
  useEffect(() => { setNotifOpen(false); }, [nav.tab]);
  useEffect(() => {
    if (!notifOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setNotifOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [notifOpen]);

  async function markNotifRead(n) {
    if (!n.read) {
      try { await api.post(`/api/notifications/${n.id}/read`, {}); } catch { /* the panel state below still reflects the tap */ }
      setNotifs((list) => list.map((x) => (x.id === n.id ? { ...x, read: true } : x)));
      setUnread((u) => Math.max(0, u - 1));
    }
    setNotifOpen(false);
    const t = String(n.type || '');
    if ((t.startsWith('leave') || t === 'attendance-dispute') && session.type !== 'teacher') goTo(session.type === 'student' ? 'leave' : 'leaves');
    else if (t.startsWith('leave') || t === 'attendance-dispute' || t === 'proxy-alert') goTo('lectures');
    else if ((t === 'lecture-open' || t === 'automatic-attendance') && session.type === 'student') goTo('digital-checkin');
    else if (t === 'lecture-generated') goTo('lectures');
    else if (t === 'centre-pairing') goTo('dashboard');
    else if (t === 'news') goTo(session.type === 'admin' ? 'news' : session.type === 'student' ? 'announcements' : 'notifications');
    else if ((t === 'attendance-corrected' || t === 'dispute-decided' || t === 'low-attendance') && session.type === 'student') goTo('attendance');
  }

  async function markAllRead() {
    try { await api.post('/api/notifications/read-all', {}); } catch { /* local state still updates */ }
    setNotifs((list) => list.map((x) => ({ ...x, read: true })));
    setUnread(0);
  }

  function onLogin(s) {
    /* loginAt lets api.js recognise the just-after-login window, where
       a 401 is most likely the serverless session race and earns a
       short wait before its single retry. */
    const stamped = { ...s, loginAt: Date.now() };
    /* Phase A: never persist the token on web (cookie session). */
    if (!isInstalledApp()) delete stamped.token;
    localStorage.setItem(KEY, JSON.stringify(stamped));
    setNav({ tab: 'dashboard', preset: null });
    setLoginNotice('');
    /* Keep the entrance route (/teacher, /admin) so the role guard
       still applies after login; other logins normalise to /. */
    const dest = (path === '/teacher' && stamped.type === 'teacher')
      || (path === '/admin' && stamped.type === 'admin') ? path : '/';
    window.history.replaceState(null, '', dest);
    setPath(dest);
    setSession(stamped);
  }
  function logout() {
    // Invalidate the token on the server, then clear the local session.
    api.post('/api/auth/logout', {}).catch(() => {});
    localStorage.removeItem(KEY);
    setLoginNotice('');
    setSession(null);
    /* Back to the login screen, as before — not the public home
       page (the installed app shows Login either way). */
    navigate('/login');
  }

  if (!session) {
    /* Installed app: straight to Login, exactly as today — the
       public website is for browser visitors only. */
    if (isInstalledApp() || path === '/login' || path === '/admin' || path === '/teacher' || !PUBLIC_PAGES[path]) {
      /* Owner 2026-12-17 routes: /teacher = Teacher only,
         /admin = Admin/HOD only, web /login = Teacher + Admin tabs
         (no student login on web — students use the Student app).
         Student APK is student-only. */
      /* Owner 2026-12-20: /login sirf teacher login, Admin/HOD
         sirf /admin, teacher /login + /teacher, student app only.
         Teacher/Admin APKs role-locked. */
      const allowedModes = isStudentApp() ? ['student']
        : isTeacherApp() ? ['teacher']
        : isAdminApp() ? ['admin']
        : path === '/admin' ? ['admin'] : ['teacher'];
      const notice = loginNotice || (path === '/teacher'
        ? 'Teachers sign in here.'
        : path === '/admin'
        ? 'Admin and HOD sign in here.'
        : ''); /* Student app: no default notice — staff guidance only appears if a staff login is actually attempted (server refusal). */
      return (<ToastProvider><InstallPrompt /><ThemeToggle floating /><Login onLogin={onLogin} notice={notice} allowedModes={allowedModes} entrance={path === '/admin' || isAdminApp() ? 'admin' : 'teacher'} /></ToastProvider>);
    }
    return (
      <ToastProvider>
        <InstallPrompt />
        <ThemeToggle floating />
        <Suspense fallback={<div className="rs-loading" role="status" aria-label="Loading RollSync"><img src="/icons/icon-192.png" alt="" /><b>RollSync</b><span className="rs-loading-bar"><i /></span></div>}>
          <PublicSite page={PUBLIC_PAGES[path]} onNavigate={navigate} />
        </Suspense>
      </ToastProvider>
    );
  }

  /* Role-entrance guard (owner 2026-12-17): wrong role on a route
     is refused clearly with the correct route. Students have no
     web portal — Student app only. */
  const routeRefusal = isTeacherApp() && session.type !== 'teacher'
    ? { h: 'This is the RollSync Teacher app', t: 'Only teacher accounts sign in here. Admin/HOD: rollsync.malac.pp.ua/admin · Students: Student app.' }
    : isAdminApp() && session.type !== 'admin'
    ? { h: 'This is the RollSync Admin app', t: 'Only Admin/HOD accounts sign in here. Teachers: rollsync.malac.pp.ua/teacher · Students: Student app.' }
    : isStudentApp() && session.type !== 'student'
    ? { h: 'Staff cannot sign in to the Student app', t: 'This app is for students only. Teachers: rollsync.malac.pp.ua/teacher · Admin/HOD: rollsync.malac.pp.ua/admin.' }
    : !isStudentApp() && session.type === 'student'
    ? { h: 'Students use the Student app', t: 'There is no student login on the website. Please use the RollSync Student app (download at rollsync.malac.pp.ua/download).' }
    : path === '/teacher' && session.type !== 'teacher'
    ? { h: 'This is the Teacher entrance', t: 'Admin/HOD accounts sign in at rollsync.malac.pp.ua/admin.' }
    : path === '/admin' && session.type !== 'admin'
    ? { h: 'This is the Admin / HOD entrance', t: 'Teacher accounts sign in at rollsync.malac.pp.ua/teacher.' }
    : null;
  if (routeRefusal) {
    return (
      <ToastProvider><div className="login-wrap"><div className="login-card">
        <h2>{routeRefusal.h}</h2>
        <p className="muted">{routeRefusal.t}</p>
        <button type="button" className="btn" onClick={logout}>Log out</button>
      </div></div></ToastProvider>
    );
  }
  const who = session.type === 'teacher' ? session.teacher : session.type === 'admin' ? session.admin : session.student;
  /* Phase 8 (Part 2): an HOD signs in through the same admin session;
     his identity label reads "HOD", the root account keeps "Super
     Admin", and the HODs section appears ONLY for the root account
     (the server enforces the same rule with requireSuperAdmin). */
  const roleLabel = session.type === 'teacher' ? `Teacher • ${who.teacherId}` : session.type === 'admin' ? (who.role === 'hod' ? 'HOD' : 'Super Admin') : `Student • ${who.collegeRoll}`;
  const items = (NAV[session.type] || []).filter((item) => item.id !== 'hods' || (session.type === 'admin' && who.role === 'superadmin'));

  /* Perf: hovering a nav item warms that section's data cache, so
     the click renders instantly (api.js dedupes + SWR-caches). */
  const prefetchSection = (tab) => {
    const map = {
      dashboard: session.type === 'student' ? null : '/api/dashboard/home',
      teachers: '/api/admin/teachers', hods: '/api/admins',
      offerings: '/api/offerings', teaching: '/api/teaching-assignments',
      timetable: '/api/timetable', news: '/api/news', announcements: '/api/news', leaves: '/api/leaves', corrections: '/api/disputes', notifications: '/api/notifications?limit=50', audit: '/api/audit?limit=200&offset=0', records: '/api/reports/query', academic: '/api/faculties',
      'teacher-attendance': '/api/teacher-attendance', settings: '/api/settings',
      lectures: '/api/lectures/mine',
      academics: '/api/student/academics', security: session.type === 'student' ? '/api/digital-attendance/my-device' : '/api/auth/security',
      classes: '/api/teaching-assignments/mine',
    };
    const path = map[tab];
    if (path) api.get(path).catch(() => {});
  };

  const goTo = (tabIn, preset = null) => {
    /* Legacy 'news' target (dashboard Latest Announcements):
       students land on their Announcements page, teachers on
       Notifications (announcements live there), admin unchanged. */
    const tab = tabIn === 'news' && session.type === 'student' ? 'announcements'
      : tabIn === 'news' && session.type === 'teacher' ? 'notifications' : tabIn;
    setNav({ tab, preset });
    if (tab === 'profile') setProfileTab(null);
    setDrawer(false);
    window.scrollTo({ top: 0 });
    /* Keep the URL shareable/back-button friendly (hash only —
       pathname, public routes and the installed apps untouched). */
    const item = (session.type === 'student' && tab === 'digital-checkin' ? { id: 'checkin' } : null)
      || items.find((i) => i.tab === tab && (i.kind || null) === ((preset && preset.kind) || null))
      || items.find((i) => i.tab === tab);
    if (item) {
      const next = `${window.location.pathname}${window.location.search}${hashFor(session.type, item.id)}`;
      if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
        window.history.pushState(null, '', next);
      }
    }
  };
  const isActive = (item) => item.tab === nav.tab && (item.kind || null) === ((nav.preset && nav.preset.kind) || null);

  /* Owner 2026-12-24 22:55 + 23:29: Profile MALAC jaisi bane,
     profile me tab ho — identity header + tabs inside Profile.
     Tabs cover BOTH the existing Profile content sections (jo
     pehle lambi scroll me thay: details, edit/photo,
     notifications, QR ID card…) AND the options that are not in
     the bottom tabs. Bottom-tab destinations are not duplicated;
     Student Notifications is a content tab, so it is not repeated
     as an option. */
  const profileContentTabs = {
    student: [['details', 'My Details'], ['edit', 'Edit Profile'], ['notifications', 'Notifications'], ['qr-card', 'My QR ID Card']],
    teacher: [['details', 'My Details'], ['my-attendance', 'My Attendance'], ['assignments', 'My Classes and Subjects'], ['semesters', 'My Semesters'], ['leave', 'Leave'], ['password', 'Change Password']],
    admin: [['details', 'My Details'], ['password-mfa', 'Password and Login Code']],
  }[session.type] || [['details', 'My Details']];
  const profileBottomTabs = {
    admin: ['dashboard', 'students', 'teachers', 'news', 'profile'],
    teacher: ['dashboard', 'lectures', 'timetable', 'classes', 'profile'],
    student: ['dashboard', 'digital-checkin', 'timetable', 'announcements', 'profile'],
  }[session.type] || ['profile'];
  const profileExtraItems = items.filter((i) => !profileBottomTabs.includes(i.tab)
    && !(session.type === 'student' && i.tab === 'notifications'));
  const profileGroups = [...new Set(profileExtraItems.map((i) => i.group || 'More'))];
  const allProfileTabs = profileContentTabs; /* owner 2026-12-25: no tab inside tab — groups are headings in ONE list, rows open work directly */
  /* Owner 2026-12-24 23:48: tab press krne pr alag page open ho
     jese MALAC app me — profileTab null = Profile menu list page;
     a tab id = that section's own page (title + back to list). */
  const activeProfileTab = allProfileTabs.some(([id]) => id === profileTab) ? profileTab : null;
  const activeProfileLabel = (allProfileTabs.find(([id]) => id === activeProfileTab) || [])[1] || '';
  const profileTabIcon = (id, label) => ({
    details: 'idCard', edit: 'sliders', notifications: 'bell', 'qr-card': 'qr',
    assignments: 'book', semesters: 'calendar', leave: 'file', 'my-attendance': 'check',
    password: 'key', 'password-mfa': 'key',
  }[id] || (/academic/i.test(label) ? 'cap' : /attendance/i.test(label) ? 'check'
    : /report|communication/i.test(label) ? 'chart' : /people/i.test(label) ? 'users'
    : /system|account/i.test(label) ? 'sliders' : 'list'));

  function submitSearch(e) {
    e.preventDefault();
    const q = query.trim();
    if (!q || session.type === 'student') return;
    if (session.type === 'teacher') { goTo('classes', { search: q }); return; }
    goTo('students', { search: q });
  }

  return (
    <ToastProvider>
    <div className={`shell shell-${session.type}`}>
      <InstallPrompt />
      {drawer && <div className="drawer-overlay no-print" onClick={() => setDrawer(false)} />}
      <aside className={`sidebar no-print ${drawer ? 'open' : ''}`}>
        <div className="side-head">
          {/* Owner 2026-12-11: dark-UI glowing logo on the navy
              sidebar (transparent-extracted, no black box). */}
          <div className="side-logo-card"><img src={ROLLSYNC_LOGO_SIDEBAR} alt="RollSync — Smart University Attendance System" /></div>
        </div>
        <nav className="side-nav">
          {items.map((item, i) => (
            <React.Fragment key={item.id}>
              {item.group && item.group !== (items[i - 1] || {}).group && (
                <div className="side-group">{item.group}</div>
              )}
              <button className={`side-item ${isActive(item) ? 'active' : ''}`}
                onMouseEnter={() => prefetchSection(item.tab)}
                onClick={() => goTo(item.tab, item.kind ? { kind: item.kind } : null)}>
                <span className="side-ic">{I[item.icon](20)}</span>
                <span>{item.label}</span>
              </button>
            </React.Fragment>
          ))}
        </nav>
        <div className="side-foot">
          {(session.type === 'teacher' || session.type === 'student') && (
            <button type="button" className="side-item" onClick={logout} style={{ width: '100%' }}>
              <span className="side-ic">{I.logout(20)}</span><span>Logout</span>
            </button>
          )}
          <div className="side-photo">
            <img src={COLLEGE_BUILDING} alt="" />
            <span className="cap">{I.pin(14)} GGC Samanabad, Faisalabad</span>
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar2 no-print">
          <div className="topbar-left">
            <button className="iconbtn hamb" onClick={() => setDrawer(true)} aria-label="Open menu">{I.menu(20)}</button>
            {/* Owner 2026-12-11: horizontal lockup in the header
                LEFT in every portal — his exact artwork; search
                bar centred. */}
            {/* Owner 2026-12-24: horizontal logo beside the page
                title (e.g. Dashboard) in every portal. */}
            <div className="brand topbar-brand" aria-label="RollSync">
              <img className="logo-light-theme" src={ROLLSYNC_LOGO_HORIZONTAL} alt="RollSync — Smart University Attendance System" /><img className="logo-dark-theme" src={ROLLSYNC_LOGO_HORIZONTAL_DARK} alt="" aria-hidden="true" />
            </div>
            <div className="topbar-title" aria-label="Current page">
              <b>{(items.find((i) => isActive(i)) || {}).label || 'Dashboard'}</b>
            </div>
          </div>
          {session.type !== 'student' ? (
            <form className="searchbox" onSubmit={submitSearch} role="search">
              {I.search(18)}
              <input value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder={session.type === 'teacher' ? 'Search my students or classes…' : 'Search students, teachers, or courses…'} aria-label="Search students" />
            </form>
          ) : <div className="searchbox-spacer" aria-hidden="true" />}
          <div className="top-actions">
            <ThemeToggle />
            <button className="iconbtn" aria-label="Notifications" aria-haspopup="true" aria-expanded={notifOpen}
              onClick={toggleNotifs}>
              {I.bell(19)}
              {unread > 0 && <span className="n-badge">{unread}</span>}
            </button>
            <div className="userchip">
              <span className="avatar">{initials(who.name)}</span>
              <span className="u-meta">
                <div className="u-name">{who.name}</div>
                <div className="u-role">{roleLabel}</div>
              </span>
            </div>
          </div>
        </header>

        {notifOpen && (
          <>
          <div className="notif-backdrop no-print" onClick={() => setNotifOpen(false)} aria-hidden="true" />
          <div className="notif-panel no-print" role="dialog" aria-label="Notification center">
            <div className="notif-head">
              <b>Notifications{unread > 0 ? ` (${unread} new)` : ''}</b>
              <span className="notif-head-actions">
                {unread > 0 && <button className="btn small ghost" onClick={markAllRead}>Mark all read</button>}
                <button className="iconbtn" aria-label="Close notifications" onClick={() => setNotifOpen(false)}>{I.x(16)}</button>
              </span>
            </div>
            {notifLoading && notifs.length === 0 && <p className="muted notif-empty">Loading notifications…</p>}
            {!notifLoading && notifs.length === 0 && <p className="muted notif-empty">No notifications yet.</p>}
            {notifs.map((n) => (
              <button key={n.id} className={`notif-item ${n.read ? '' : 'unread'}`} onClick={() => markNotifRead(n)}>
                <span className="notif-title">{!n.read && <span className="notif-dot" aria-label="Unread" />}{n.title}</span>
                <span className="notif-msg">{n.message}</span>
                <span className="notif-time">{String(n.createdAt || '').slice(0, 16).replace('T', ' ')}</span>
              </button>
            ))}
          </div>
          </>
        )}

        <div className="page">
          {/* Owner 2026-12-24 23:47-23:49: Profile MALAC app
              jaisi — identity header, phir vertical list card
              (icon circle + label + chevron rows); row press =
              alag page, back = wapas list. No pill buttons. */}
          <div className={`profile-layout ${nav.tab === 'profile' ? 'is-profile' : ''}`}>
          {nav.tab === 'profile' && !activeProfileTab && (
            <div className="profile-menu">
              <div className="profile-identity">
                <span className="profile-avatar">{initials(who.name)}</span>
                <span className="profile-identity-meta">
                  <b>{who.name}</b>
                  <span>{roleLabel}</span>
                </span>
              </div>
              <nav className="card profile-menu-card" aria-label="Profile sections">
                <div className="profile-menu-heading">My Account</div>
                {profileContentTabs.map(([id, label]) => (
                  <button key={id} type="button" className="profile-menu-row"
                    onClick={() => { setProfileTab(id); window.scrollTo({ top: 0 }); }}>
                    <span className="profile-menu-ic">{I[profileTabIcon(id, label)](18)}</span>
                    <span className="profile-menu-label">{label}</span>
                    <span className="profile-menu-chev" aria-hidden="true">›</span>
                  </button>
                ))}
                {profileGroups.map((g) => (
                  <React.Fragment key={g}>
                    <div className="profile-menu-heading">{g}</div>
                    {profileExtraItems.filter((i) => (i.group || 'More') === g).map((i) => (
                      <button key={i.id} type="button" className="profile-menu-row"
                        onClick={() => { goTo(i.tab, i.kind ? { kind: i.kind } : null); setProfileReturn(true); }}>
                        <span className="profile-menu-ic">{I[i.icon] ? I[i.icon](18) : null}</span>
                        <span className="profile-menu-label">{i.label}</span>
                        <span className="profile-menu-chev" aria-hidden="true">›</span>
                      </button>
                    ))}
                  </React.Fragment>
                ))}
                <button type="button" className="profile-menu-row danger" onClick={logout}>
                  <span className="profile-menu-ic">{I.logout(18)}</span>
                  <span className="profile-menu-label">Logout</span>
                  <span className="profile-menu-chev" aria-hidden="true">›</span>
                </button>
              </nav>
            </div>
          )}
          {nav.tab === 'profile' && activeProfileTab && (
            <div className="profile-subpage-head">
              <button type="button" className="profile-back-btn"
                onClick={() => { setProfileTab(null); window.scrollTo({ top: 0 }); }}>
                <span aria-hidden="true">‹</span> Profile
              </button>
              <h2>{activeProfileLabel}</h2>
            </div>
          )}
          {nav.tab !== 'profile' && profileReturn && (
            <div className="profile-subpage-head">
              <button type="button" className="profile-back-btn"
                onClick={() => { setProfileReturn(false); goTo('profile'); }}>
                <span aria-hidden="true">‹</span> Profile
              </button>
            </div>
          )}
          <div className="profile-panel" hidden={nav.tab === 'profile' && !activeProfileTab}>
          <Suspense fallback={<div className="rs-loading rs-loading-inline" role="status" aria-label="Loading"><img src="/icons/icon-192.png" alt="" /><b>RollSync</b><span className="rs-loading-bar"><i /></span></div>}>
          {session.type === 'teacher' && (
            <TeacherPortal teacher={session.teacher} data={data} refresh={refresh}
              tab={nav.tab} preset={nav.preset} goTo={goTo} profileSection={activeProfileTab || 'details'} />
          )}
          {session.type === 'admin' && (
            <AdminPortal data={data} refresh={refresh} admin={session.admin}
              tab={nav.tab} preset={nav.preset} goTo={goTo} profileSection={activeProfileTab || 'details'} />
          )}
          {session.type === 'student' && (
            <StudentPortal student={session.student} tab={nav.tab} goTo={goTo} profileSection={activeProfileTab || 'details'} />
          )}
          </Suspense>
          </div>
          </div>
          <AppVersionLine />
        </div>
      </div>
      {!online && <div className="offline-bar no-print" role="status">No internet connection. Attendance and other actions will not be saved until you are back online.</div>}
      {session.type === 'admin' && (
        <nav className="bottom-nav no-print" aria-label="Admin">
          {[['dashboard','Home','home'],['students','Students','userPlus'],['teachers','Teachers','users'],['news','Announcements','news'],['profile','Profile','idCard']].map(([tab,label,icon]) => (
            <button key={tab} className={nav.tab === tab ? 'active' : ''} aria-current={nav.tab === tab ? 'page' : undefined} onClick={() => goTo(tab)}>
              <span className="bn-ic">{I[icon](20)}</span>
              <span>{label}</span>
            </button>
          ))}
        </nav>
      )}
      {session.type === 'teacher' && (
        <nav className="bottom-nav no-print" aria-label="Teacher">
          {[['dashboard','Dashboard','home'],['lectures','Lectures','clock'],['timetable','Timetable','calendar'],['classes','Classes','users'],['profile','Profile','idCard']].map(([tab,label,icon]) => (
            <button key={tab} className={nav.tab === tab ? 'active' : ''} aria-current={nav.tab === tab ? 'page' : undefined} onClick={() => goTo(tab)}>
              <span className="bn-ic">{I[icon](20)}</span>
              <span>{label}</span>
            </button>
          ))}
        </nav>
      )}
      {session.type === 'student' && (
        <nav className="bottom-nav no-print" aria-label="Student">
          {[['dashboard','Home','home'],['digital-checkin','Check In','checkCircle'],['timetable','Timetable','calendar'],['announcements','Announcements','news'],['profile','Profile','idCard']].map(([tab,label,icon]) => (
            <button key={tab} className={nav.tab === tab ? 'active' : ''} aria-current={nav.tab === tab ? 'page' : undefined} onClick={() => goTo(tab)}>
              <span className="bn-ic">{I[icon](20)}</span>
              <span>{label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
    </ToastProvider>
  );
}
