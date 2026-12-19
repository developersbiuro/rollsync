'use strict';

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const store = require('./store');
const sessions = require('./sessions');
const throttle = require('./throttle');
const records = require('./records');
const crypto = require('crypto');
const { hashPassword, verifyPassword, needsRehash, staffPasswordError, studentPasswordError } = require('./passwords');
const mfa = require('./mfa');
const mailer = require('./mailer');
const passwordReset = require('./passwordReset');
const stats = require('./stats');
const whatsapp = require('./whatsapp');
const { canonicalPkPhone, PHONE_ERROR } = require('./phone');
const exportLib = require('./exports');
/* Phase A security: demo-login flag, cookie+CSRF browser sessions,
   integration-secret encryption (docs/SECURITY-PHASE-A.md). */
const demoLogins = require('./demoLogins');
const secretBox = require('./secretBox');
const cookieAuth = require('./cookieAuth');
/* Phase C: shared pagination/sorting + error monitoring hooks. */
const { parsePagination, paginate, applySort } = require('./pagination');
const monitoring = require('./monitoring');
const { inferProgrammeDepartment, DEFAULT_DESIGNATIONS } = require('./seed');
/* Perf: demo timetable rows load lazily inside the demo-seed handler. */

const app = express();
app.disable('x-powered-by');
/* Phase1 B13: exactly one proxy hop (Vercel) is trusted, so req.ip is
   the real client IP from the trusted hop — a client-supplied
   X-Forwarded-For first entry is never read directly (spoofable). */
app.set('trust proxy', 1);

/* INIT GATE — the FIRST middleware, before CORS, body parsing and
   every route (health and logins included). store.init() is async
   (mongoose connect + document load) and the serverless entry
   (api/index.js) exports this app WITHOUT awaiting it, so without
   this gate a cold instance serves requests while its initialisation
   is still in flight: getDB() already returns the seed (assigned
   synchronously), so a login can "succeed" against demo data while
   the sessions backend is not yet bound to Mongo — the token lands in
   that instance's private memory and the next request, handled by an
   initialised instance reading the real sessions collection, 401s.
   That was the production login bounce. init() never rejects (it
   catches internally and settles into demo mode), so awaiting the
   ready promise per request is safe; once settled it is a resolved
   promise and the await costs a microtask. */
app.use(async (req, res, next) => {
  try { await store.ready; } catch { /* init never rejects */ }
  /* Cross-instance freshness: reload the main document when another
     serverless instance has written (throttled inside; auth routes
     force it so OTPs/password changes are never invisible). */
  try { await store.refreshIfStale(req.path.startsWith('/api/auth/')); } catch { /* never blocks a request */ }
  next();
});

/* CORS: only the app's own origins (and local dev) may call the API
   from a browser. Non-browser callers send no Origin and are unaffected. */
const ALLOWED_ORIGINS = [
  'https://qattend.malac.pp.ua',
  'https://qattend.vercel.app',
  'https://rollsync.malac.pp.ua',
];
app.use(cors({
  /* Phase A: cookie sessions need credentialed CORS for the
     allowlisted origins below (same-origin use is unaffected). */
  credentials: true,
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    /* Localhost dev origins are accepted only outside production —
       a production deployment must never trust a localhost Origin. */
    if (process.env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) return cb(null, true);
    return cb(null, false);
  },
}));
/* Standard security headers on every API response (Spec 3 Part 3;
   BUG-04, 2026-12-11). Registered BEFORE the body parser so even a
   malformed-JSON 400 carries them. The API serves JSON/downloads
   only, so its CSP allows nothing to load or frame it; the HTML
   shell's CSP lives in vercel.json (the static host sets it).
   (Transport security is Vercel's TLS.) */
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  /* Phase B audit: geolocation=(self) — the classroom GPS check-in
     (flag OFF) and the Admin classroom-pin capture read foreground
     location on our own origin; geolocation=() blocked even that.
     No other origin ever gets it. Mirrors vercel.json. */
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self)');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  /* API responses carry personal/attendance data — never cache them
     (a route may still set a stricter private/no-store itself). */
  if (String(req.path || req.url || '').includes('/api/') || String(req.originalUrl || '').includes('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

/* Phase C (item 14): request/error counters for health + System
   Health (redacted; see monitoring.js). */
app.use(monitoring.middleware);

/* General API rate limit (security-complete): per IP + bearer token
   (token hashed for the key, never stored raw), generous for normal
   use — 600/min general, 60/min for export/bulk routes. Health and
   app-version are exempt. Loopback callers outside production are
   exempt so local development and the test suite (which fires
   thousands of loopback requests) are never throttled; production
   traffic arrives via a real client IP and is always limited.
   In-memory per instance: a coarse abuse brake, not a quota system
   (credential endpoints keep their shared Mongo throttle). */
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const rateLimitBuckets = new Map(); // key -> { count, windowStart }
function rateLimitKey(req, bucket) {
  const auth = String(req.headers.authorization || '');
  const tokenPart = auth ? crypto.createHash('sha256').update(auth).digest('hex').slice(0, 16) : 'anon';
  const ip = req.ip || 'unknown';
  return `${bucket}:${ip}:${tokenPart}`;
}
app.use((req, res, next) => {
  const pathOnly = String(req.originalUrl || req.url || '').split('?')[0];
  if (!pathOnly.includes('/api/')) return next();
  if (/\/(?:health|app\/version)\/?$/.test(pathOnly)) return next();
  const ip = req.ip || '';
  const isLoopback = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(ip);
  if (isLoopback && process.env.NODE_ENV !== 'production') return next();
  const strict = /\/(?:exports\/|audit\/export|teacher-attendance\/export|students\/bulk|students\/import-error-report)/.test(pathOnly);
  const limit = strict ? 60 : 600;
  const key = rateLimitKey(req, strict ? 'strict' : 'general');
  const now = Date.now();
  let bucket = rateLimitBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    bucket = { count: 0, windowStart: now };
    rateLimitBuckets.set(key, bucket);
    /* Opportunistic cleanup so the map cannot grow unbounded. */
    if (rateLimitBuckets.size > 10000) {
      for (const [k, v] of rateLimitBuckets) {
        if (now - v.windowStart >= RATE_LIMIT_WINDOW_MS) rateLimitBuckets.delete(k);
      }
    }
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(429).json({ ok: false, error: `Too many requests — please wait ${retryAfterSec} second(s) and try again.` });
  }
  return next();
});

/* Phase 5 (leave documents): a 5 MB attachment travels as base64
   JSON (~6.7 MB), so the leave routes get a larger parser limit.
   Every other route keeps the tight 2 MB limit below. */
app.use('/api/leaves', express.json({ limit: '8mb' }));
app.use(express.json({ limit: '2mb' }));

/* BUG-02 (2026-12-11): a malformed JSON body is the client's error,
   not a server fault — answer 400 with the standard error shape and
   never leak the parser's message/stack. Oversized bodies get the
   same treatment (413). Anything else falls through to the tail. */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err))) {
    return res.status(400).json({ ok: false, error: 'The request could not be read. Refresh the page and try again; if it repeats, check your internet connection.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'The file/data sent is too large. Use a smaller file (photos and documents have size limits shown on the form) and try again.' });
  }
  return next(err);
});

/* Perf: any mutation invalidates the dataView cache (before handling
   and again when the response finishes, so a read racing the write
   cannot re-cache pre-mutation data for the TTL window). */
app.use((req, res, next) => {
  if (req.method !== 'GET') {
    invalidateDataView();
    res.on('finish', invalidateDataView);
  }
  next();
});

const db = () => store.getDB();

/* Phase 3 (DP-1): lectures, attendance and audit entries live in the
   records layer (their own MongoDB collections in production; the
   document arrays in demo/rollback mode). Read models that need the
   whole dataset (stats, reports, exports) receive this assembled
   view — the main document for everything else, the records layer
   for the three record kinds. */
/* Perf (2026-12-10, owner: dashboard sections sat on "Loading..."
   for 20-30 s): every stats/report request used to re-list the whole
   lectures + attendance collections from Atlas. Within one warm
   instance the assembled view is now reused for up to 4 s and
   concurrent callers share ONE in-flight load (single-flight), so a
   dashboard burst costs one pair of queries, not thirteen. The TTL
   is the staleness bound across instances; attendance/lecture
   mutations on THIS instance invalidate immediately (see
   invalidateDataView calls in the marking/lifecycle handlers), and
   the client clears its own cache on every mutation, so a user who
   just marked attendance never sees pre-mark numbers. */
let dataViewCache = null; // { at, promise }
const DATA_VIEW_TTL_MS = 4000;
function invalidateDataView() { dataViewCache = null; }
async function dataView() {
  const now = Date.now();
  if (dataViewCache && now - dataViewCache.at < DATA_VIEW_TTL_MS) return dataViewCache.promise;
  const promise = (async () => {
    const [lectures, attendance] = await Promise.all([records.listLectures(), records.listAttendance()]);
    return { ...db(), lectures, attendance };
  })();
  dataViewCache = { at: now, promise };
  promise.catch(() => { if (dataViewCache && dataViewCache.promise === promise) dataViewCache = null; });
  return promise;
}

/* Async route wrapper: Express 4 does not catch rejected promises,
   and an unhandled rejection would take the process down — every
   async handler is registered through this. */
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* Final gap analysis 2026-12-14: 36 async routes were registered
   without ah() (forgot-password, logins, MFA, student/admin/teacher
   management, export download) — a rejection inside one hung the
   request instead of reaching the error tail. Wrap EVERY async
   handler at registration time so no route can miss it again. */
for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
  const orig = app[method].bind(app);
  app[method] = (...args) => (args.length < 2 ? orig(...args)
    : orig(...args.map((a) => (typeof a === 'function' && a.constructor.name === 'AsyncFunction' ? ah(a) : a))));
}

/* Academic structure view for bootstrap / dropdown consumers: the
   Super Admin manages the full record set; everyone else receives
   only active records (deactivated values stay on historical records
   but are no longer selectable). */
function academicView(role) {
  const a = db().academic || {};
  const pick = (arr) => (Array.isArray(arr) ? arr : []);
  if (role === 'admin') {
    return {
      departments: pick(a.departments), programmes: pick(a.programmes),
      sessions: pick(a.sessions), semesters: pick(a.semesters),
      /* Phase 10A foundations: shifts, class groups, rooms and
         period templates ride along for every dropdown/builder. */
      shifts: pick(a.shifts), groups: pick(a.groups),
      rooms: pick(a.rooms), periodTemplates: pick(a.periodTemplates),
    };
  }
  const act = (arr) => pick(arr).filter((r) => r.active !== false);
  return {
    departments: act(a.departments), programmes: act(a.programmes),
    sessions: act(a.sessions), semesters: act(a.semesters),
    shifts: act(a.shifts), groups: act(a.groups),
    rooms: act(a.rooms), periodTemplates: act(a.periodTemplates),
  };
}
/* Phase 7 (G-13): ONE "today" for the whole server — the calendar
   date in Asia/Karachi (the college's timezone), never UTC. Between
   00:00–05:00 PKT the UTC date is still yesterday, which used to
   shift leave appliedOn dates, overview/register defaults and
   generation windows. True timestamps (createdAt, decidedAt, …)
   remain ISO instants via new Date().toISOString() — only BUSINESS
   dates go through this helper. 'en-CA' yields YYYY-MM-DD. */
const pktDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });
const todayStr = () => pktDateFmt.format(new Date());
/* Owner spec 2026-12-19: same-day attendance editing. Deadline is
   23:59:59 Asia/Karachi on the PKT date the lecture was OPENED
   (owner rule: Open = live now, any lecture date). Server time only. */
const pktDateOf = (iso) => (iso ? pktDateFmt.format(new Date(iso)) : null);
function attendanceEditDeadline(lecture) {
  const openedDate = pktDateOf(lecture && lecture.openedAt) || (lecture && lecture.date) || todayStr();
  return { openedDate, deadline: `${openedDate} 23:59:59 Asia/Karachi`, editableToday: openedDate >= todayStr() };
}
function teacherEditLocked(req, lecture) {
  return req.actor.role === 'teacher' && !attendanceEditDeadline(lecture).editableToday;
}
/* Owner 2026-12-19: teacher opens attendance, closes it, may REOPEN
   the same day until 23:59:59 Asia/Karachi; after that teacher
   reopen is refused server-side (Admin/HOD correction path). */
function lectureReopenDeadline(lecture) {
  const closedDate = pktDateOf(lecture && lecture.closedAt);
  const openedDate = pktDateOf(lecture && lecture.openedAt);
  const day = closedDate || openedDate || (lecture && lecture.date) || todayStr();
  return { reopenDate: day, deadline: `${day} 23:59:59 Asia/Karachi`, canReopenToday: day >= todayStr() };
}
const inScope = (x, f) =>
  (!f.department || x.department === f.department) &&
  (!f.session || x.session === f.session) &&
  (!f.shift || x.shift === f.shift);
const studentById = (id) => db().students.find((s) => s.id === id);
const lectureById = (id) => db().lectures.find((l) => l.id === id);
/* Owner 2026-12-19: case-insensitive everywhere EXCEPT passwords.
   Login IDs, rolls, codes, emails and uniqueness all compare
   case-insensitively; password verification stays exact-case. */
const eqCI = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const studentByRoll = (roll) => db().students.find((s) => eqCI(s.collegeRoll, roll));
const isActive = (s) => s && s.active !== false;
const SEMESTER_VALUES = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];
const MARK_STATUSES = ['Present', 'Late', 'Absent'];

/* ---------------- Phase 6: cascading academic rules ---------------- */
/* Owner item: Department / Programme / Semester selectors must not
   allow impossible combinations (e.g. a Computer Science student in
   BS-IT). Programme records carry a `department` (null = belongs to
   every department until the Admin assigns one). The client cascades
   its dropdowns with the same rules; this server copy is the one that
   cannot be bypassed. Unknown programmes and non-standard semester
   strings are not second-guessed. */
function programmeDepartmentOf(programme) {
  const name = String(programme || '').trim().toLowerCase();
  if (!name) return undefined;
  const rec = academicList('programmes').find((p) => String(p.name || '').toLowerCase() === name);
  if (!rec) return undefined;
  return rec.department || null;
}
function semesterMaxForProgramme(programme) {
  return /^ADP/i.test(String(programme || '').trim()) ? 4 : 8;
}
function cascadeError({ department, program, semester }) {
  const prog = String(program || '').trim();
  if (!prog) return null;
  const pd = programmeDepartmentOf(prog);
  /* Phase 7 (S25): a programme whose record carries NO department is
     NOT "valid under every department" (the old null semantics —
     the owner's live defect). It is unassigned, and unassigned
     programmes cannot be used until the Super Admin assigns one. */
  if (pd === null) {
    return `Programme "${prog}" has no department assigned — the Super Admin must assign it in Academic Structure first.`;
  }
  if (pd && department && pd.toLowerCase() !== String(department).trim().toLowerCase()) {
    return `Programme ${prog} belongs to the ${pd} department, not ${department}. Choose a ${department} programme, or change the department.`;
  }
  const max = semesterMaxForProgramme(prog);
  const idx = SEMESTER_VALUES.indexOf(String(semester || '').trim());
  if (idx >= 0 && idx + 1 > max) {
    return `Semester ${semester} does not exist in ${prog} — this programme runs ${max} semesters (1st to ${SEMESTER_VALUES[max - 1]}).`;
  }
  return null;
}

/* Phase 6 (owner item): every subject carries an assigned teacher
   (teacherId, nullable). A non-empty teacherId must reference an
   existing ACTIVE teacher — anything else is a 400 wherever subjects
   are created or edited. Existing subjects simply have no teacherId
   (reads as unassigned) until the Admin sets one. */
function subjectTeacherError(teacherId) {
  if (teacherId === undefined || teacherId === null || String(teacherId).trim() === '') return null;
  const t = db().teachers.find((x) => x.teacherId === String(teacherId).trim());
  if (!t) return `Assigned teacher "${teacherId}" does not exist.`;
  if (t.active === false) return `Teacher ${t.name} (${t.teacherId}) is deactivated and cannot be assigned to a subject.`;
  return null;
}
const subjectTeacherIdOf = (b) => {
  const v = b.teacherId === undefined ? '' : String(b.teacherId).trim();
  return v || null;
};

/* ---------------- Phase 7 (S26): relationship integrity ----------- */
/* Academic entities are RELATED, not just UI-filtered: on every
   write, name references must resolve to real records. Helpers
   return a field-naming error string, or null when the reference
   resolves. (References stay NAME-based for display/history — the
   S18 rename cascade keeps them in step; there is deliberately no
   ID-storage migration in this phase.) */
function academicRecord(kind, name) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return null;
  return academicList(kind).find((r) => String(r.name || '').trim().toLowerCase() === needle) || null;
}
const activeAcademicRecord = (kind, name) => {
  const rec = academicRecord(kind, name);
  return rec && rec.active !== false ? rec : null;
};
/* Student/timetable class scope: department, programme and session
   must each resolve to an existing ACTIVE academic record. Phase
   10A: shift is a managed record too — when a shift value is given
   and shift records exist, it must resolve to an ACTIVE one
   (existing name-strings were seeded as records, so they keep
   working; semester keeps its existing value validation). */
function scopeRefError({ department, program, session, shift }) {
  if (department && !activeAcademicRecord('departments', department)) {
    return `Department "${department}" is not an existing active department — add or reactivate it in Academic Structure first.`;
  }
  if (program && !activeAcademicRecord('programmes', program)) {
    return `Programme "${program}" is not an existing active programme — add or reactivate it in Academic Structure first.`;
  }
  if (session && !activeAcademicRecord('sessions', session)) {
    return `Session "${session}" is not an existing active session — add or reactivate it in Academic Structure first.`;
  }
  if (shift && academicList('shifts').length && !activeAcademicRecord('shifts', shift)) {
    return `Shift "${shift}" is not an existing active shift — add or reactivate it in Academic Structure first.`;
  }
  return null;
}
/* Phase 10A: canonical shift spelling — a value matching a shift
   record case-insensitively is stored with the record's spelling,
   so 'evening' from a CSV lands as 'Evening' and scope joins hold. */
function canonicalShiftName(v) {
  const raw = String(v || '').trim();
  if (!raw) return raw;
  const rec = academicRecord('shifts', raw);
  return rec ? rec.name : raw;
}
/* Subject references: department must exist, a non-empty programme
   must be an existing programme, a non-empty semester must be a
   valid semester value, and the assigned teacher keeps the existing
   subjectTeacherError rule. */
function subjectRefError({ department, programme, semester }) {
  if (department && !academicRecord('departments', department)) {
    return `Department "${department}" does not exist — add it in Academic Structure first.`;
  }
  if (programme && !academicRecord('programmes', programme)) {
    return `Programme "${programme}" does not exist — add it in Academic Structure first.`;
  }
  if (semester && !SEMESTER_VALUES.includes(String(semester).trim())) {
    return `Semester "${semester}" is not a valid semester — use one of ${SEMESTER_VALUES.join(', ')}.`;
  }
  return null;
}
/* Teacher assignment entries: department + session must resolve to
   existing records; every subjects[] entry must be an existing
   subject name. */
function assignmentRefError(assignments) {
  for (const a of assignments || []) {
    if (!academicRecord('departments', a.department)) {
      return `Assignment department "${a.department}" does not exist — assignments must name a real department.`;
    }
    if (!academicRecord('sessions', a.session)) {
      return `Assignment session "${a.session}" does not exist — assignments must name a real session.`;
    }
    if (academicList('shifts').length && !academicRecord('shifts', a.shift)) {
      return `Assignment shift "${a.shift}" does not exist — assignments must name a real shift.`;
    }
    /* Assignment SUBJECTS stay name-based scope labels on purpose:
       they predate the subjects table, the Phase 4 flow deliberately
       extends assignments with subjects that have no subject record
       yet, and scope checks match lectures by subject name —
       requiring a subject record here would break that settled
       workflow (phase4 ad-hoc suite codifies it). */
  }
  return null;
}

/* ---------------- Phase 10A: foundations helpers ------------------- */
/* Subject Catalogue, class groups, rooms, period templates and
   teacher profile fields. Everything here is additive: existing
   records gain defaults in store.migrate(), and no existing flow
   changes meaning. The shapes are deliberately the ones the next
   phases build on — offerings (10B) will reference subject + group,
   teaching assignments (10C) will reference teacher + offering, so
   "Admin/HOD assigns a subject to a teacher" stays a simple
   Teacher -> Subject -> Class-scope -> Save flow. */

const SUBJECT_TYPES = ['Theory', 'Practical', 'Both'];
const ROOM_TYPES = ['Classroom', 'Lab', 'Hall', 'Other'];
const TEMPLATE_DAY_TYPES = ['standard', 'friday', 'examination', 'special'];
const EMPLOYMENT_STATUSES = ['Permanent', 'Contract', 'Visiting', 'Probation'];

/* The programmes a catalogue subject applies to: the Phase 10A
   `programmes[]` set, with the legacy single `programme` string
   folded in (older records / older clients). Empty = applies
   wherever the department offers it. */
function subjectProgrammesOf(x) {
  const set = new Set();
  if (Array.isArray(x && x.programmes)) x.programmes.forEach((v) => { const n = String(v || '').trim(); if (n) set.add(n); });
  const legacy = String((x && x.programme) || '').trim();
  if (legacy) set.add(legacy);
  return [...set];
}

/* Validate/normalise Subject Catalogue fields from a request body.
   `base` is the existing record on edit (fields absent from the body
   keep their stored values). Returns { fields } or { error }.
   OWNER RULE: the catalogue does NOT bind a subject to a semester —
   `typicalSemester` is informational only (the legacy `semester`
   field mirrors it for older screens); the semester a subject is
   actually taught in, per batch/session, belongs to the Subject
   Offering (Phase 10B). Nothing here validates against semester. */
function catalogueFields(b, base, department) {
  const cur = base || {};
  const hours = (key) => {
    if (b[key] === undefined) return { value: cur[key] === undefined ? null : cur[key] };
    if (b[key] === null || String(b[key]).trim() === '') return { value: null };
    const n = Number(b[key]);
    if (!Number.isFinite(n) || n < 0 || n > 30) return { error: `${key} must be a number between 0 and 30 (or left blank).` };
    return { value: n };
  };
  const credit = hours('creditHours'); if (credit.error) return credit;
  const theory = hours('theoryHours'); if (theory.error) return theory;
  const practical = hours('practicalHours'); if (practical.error) return practical;
  let subjectType = cur.subjectType || 'Theory';
  if (b.subjectType !== undefined) {
    subjectType = String(b.subjectType || '').trim() || 'Theory';
    if (!SUBJECT_TYPES.includes(subjectType)) {
      return { error: `Subject type must be one of ${SUBJECT_TYPES.join(', ')}.` };
    }
  }
  let programmes;
  if (b.programmes !== undefined) {
    if (!Array.isArray(b.programmes)) return { error: 'Programmes must be a list of programme names.' };
    programmes = [...new Set(b.programmes.map((v) => String(v || '').trim()).filter(Boolean))];
  } else if (b.programme !== undefined || b.program !== undefined) {
    const one = String(b.programme || b.program || '').trim();
    programmes = one ? [one] : [];
  } else {
    programmes = subjectProgrammesOf(cur);
  }
  /* Phase 4 (shared subjects): `shared` marks a common subject
     (e.g. THQ — Translation of Holy Quran) that ONE catalogue
     record offers across departments. Only a shared subject may
     list programmes of other departments in its applicability;
     a normal subject keeps the strict own-department rule. */
  let shared = cur.shared === true;
  if (b.shared !== undefined) {
    if (typeof b.shared !== 'boolean') return { error: 'Shared must be true or false.' };
    shared = b.shared;
  }
  for (const prog of programmes) {
    if (!academicRecord('programmes', prog)) {
      return { error: `Programme "${prog}" does not exist — add it in Academic Structure first.` };
    }
    const pd = programmeDepartmentOf(prog);
    if (pd && department && pd.toLowerCase() !== String(department).trim().toLowerCase() && !shared) {
      return { error: `Programme ${prog} belongs to the ${pd} department — a ${department} subject cannot list it unless the subject is marked Shared (common subject offered across departments).` };
    }
  }
  let typicalSemester = cur.typicalSemester !== undefined ? cur.typicalSemester : (cur.semester || '');
  if (b.typicalSemester !== undefined) typicalSemester = String(b.typicalSemester || '').trim();
  else if (b.semester !== undefined) typicalSemester = String(b.semester || '').trim();
  if (typicalSemester && !SEMESTER_VALUES.includes(typicalSemester)) {
    return { error: `Typical semester "${typicalSemester}" is not a valid semester — use one of ${SEMESTER_VALUES.join(', ')}, or leave it blank.` };
  }
  return {
    fields: {
      creditHours: credit.value, theoryHours: theory.value, practicalHours: practical.value,
      subjectType, programmes, shared,
      description: b.description !== undefined ? String(b.description || '').trim().slice(0, 500) : (cur.description || ''),
      updatedAt: new Date().toISOString(),
      /* Legacy mirrors kept in sync for older screens/clients. */
      programme: programmes[0] || '', typicalSemester, semester: typicalSemester,
    },
  };
}

/* Resolve a student's class group from groupId (preferred) or a
   group name (CSV import). Empty input = group-less (whole class),
   always valid. A named group must exist, be active, and match the
   student's class scope on every dimension the group defines —
   manual assignment is explicit; roll ranges never auto-assign. */
function resolveStudentGroup({ groupId, groupName, department, program, session, semester, shift }, allowInactiveId) {
  const id = String(groupId || '').trim();
  const name = String(groupName || '').trim();
  if (!id && !name) return { group: null };
  const groups = academicList('groups');
  let group = null;
  if (id) group = groups.find((g) => g.id === id) || null;
  else {
    const matches = groups.filter((g) => String(g.name || '').toLowerCase() === name.toLowerCase() &&
      (!department || String(g.department || '').toLowerCase() === String(department).trim().toLowerCase()));
    group = matches.find((g) => g.active !== false) || matches[0] || null;
  }
  if (!group) return { error: `Class group "${id || name}" does not exist — add it in Academic Structure (Groups) first.` };
  if (group.active === false && group.id !== allowInactiveId) {
    return { error: `Class group "${group.name}" is deactivated and cannot be assigned.` };
  }
  const mismatch = (label, gv, sv) => gv && sv && String(gv).trim().toLowerCase() !== String(sv).trim().toLowerCase()
    ? `Class group "${group.name}" is for ${label} "${gv}", not "${sv}" — pick the group of this student's class.` : null;
  const err = mismatch('department', group.department, department)
    || mismatch('programme', group.programme, program)
    || mismatch('session', group.session, session)
    || mismatch('semester', group.semester, semester)
    || mismatch('shift', group.shift, shift);
  if (err) return { error: err };
  return { group };
}

/* Validate class-group fields (create + edit merge). A group belongs
   to a department and may narrow to programme/session/semester/
   shift; the optional roll range is a hint for bulk assignment —
   a student's manually assigned group always wins (DP-3). */
function groupFields(b, base) {
  const cur = base || {};
  const pick = (key, alt) => (b[key] !== undefined ? String(b[key] ?? '').trim()
    : (alt && b[alt] !== undefined ? String(b[alt] ?? '').trim() : String(cur[key] ?? '').trim()));
  const fields = {
    department: pick('department'), programme: pick('programme', 'program'),
    session: pick('session'), semester: pick('semester'), shift: canonicalShiftName(pick('shift')),
  };
  if (!fields.department) return { error: 'Group department is required.' };
  if (!activeAcademicRecord('departments', fields.department) && fields.department !== cur.department) {
    return { error: `Department "${fields.department}" is not an existing active department — add or reactivate it in Academic Structure first.` };
  }
  if (fields.programme) {
    if (!academicRecord('programmes', fields.programme)) {
      return { error: `Programme "${fields.programme}" does not exist — add it in Academic Structure first.` };
    }
    const pd = programmeDepartmentOf(fields.programme);
    if (pd && pd.toLowerCase() !== fields.department.toLowerCase()) {
      return { error: `Programme ${fields.programme} belongs to the ${pd} department, not ${fields.department}.` };
    }
  }
  if (fields.session && !academicRecord('sessions', fields.session)) {
    return { error: `Session "${fields.session}" does not exist — add it in Academic Structure first.` };
  }
  if (fields.semester && !SEMESTER_VALUES.includes(fields.semester)) {
    return { error: `Semester "${fields.semester}" is not a valid semester — use one of ${SEMESTER_VALUES.join(', ')}.` };
  }
  if (fields.shift && academicList('shifts').length && !academicRecord('shifts', fields.shift)) {
    return { error: `Shift "${fields.shift}" does not exist — add it in Academic Structure (Shifts) first.` };
  }
  const roll = (key) => {
    if (b[key] === undefined) return { value: cur[key] === undefined ? null : cur[key] };
    if (b[key] === null || String(b[key]).trim() === '') return { value: null };
    const n = Number(b[key]);
    if (!Number.isInteger(n) || n < 0) return { error: `${key} must be a whole roll number (or left blank).` };
    return { value: n };
  };
  const from = roll('rollFrom'); if (from.error) return from;
  const to = roll('rollTo'); if (to.error) return to;
  if (from.value !== null && to.value !== null && to.value < from.value) {
    return { error: 'Roll range end cannot be before its start.' };
  }
  fields.rollFrom = from.value; fields.rollTo = to.value;
  return { fields };
}

/* Validate period-template fields. Periods mirror the paper
   timetable: a period number with start/end times, in order, never
   overlapping — so adding a template is as easy as reading the
   printed table across. */
function periodTemplateFields(b, base) {
  const cur = base || {};
  const dayType = b.dayType !== undefined ? String(b.dayType || '').trim() : (cur.dayType || 'standard');
  if (!TEMPLATE_DAY_TYPES.includes(dayType)) {
    return { error: `Day type must be one of ${TEMPLATE_DAY_TYPES.join(', ')}.` };
  }
  const shift = canonicalShiftName(b.shift !== undefined ? b.shift : (cur.shift || ''));
  if (shift && academicList('shifts').length && !academicRecord('shifts', shift)) {
    return { error: `Shift "${shift}" does not exist — add it in Academic Structure (Shifts) first.` };
  }
  const rawPeriods = b.periods !== undefined ? b.periods : cur.periods;
  if (!Array.isArray(rawPeriods) || rawPeriods.length === 0) {
    return { error: 'A period template needs at least one period (number, start and end time).' };
  }
  if (rawPeriods.length > 20) return { error: 'A period template can hold at most 20 periods.' };
  const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  const periods = [];
  for (const [i, raw] of rawPeriods.entries()) {
    const number = Number(raw && raw.number);
    const start = String((raw && raw.start) || '').trim();
    const end = String((raw && raw.end) || '').trim();
    if (!Number.isInteger(number) || number < 1 || number > 30) {
      return { error: `Period ${i + 1}: period number must be a whole number between 1 and 30.` };
    }
    if (!isTime(start) || !isTime(end)) {
      return { error: `Period ${number}: start and end must be 24-hour HH:MM times.` };
    }
    if (end <= start) return { error: `Period ${number}: end time must be after start time.` };
    periods.push({ number, start, end });
  }
  periods.sort((a, b2) => (a.start < b2.start ? -1 : a.start > b2.start ? 1 : a.number - b2.number));
  for (let i = 1; i < periods.length; i++) {
    if (periods[i].start < periods[i - 1].end) {
      return { error: `Periods ${periods[i - 1].number} and ${periods[i].number} overlap — a class cannot be in two periods at once.` };
    }
    if (periods[i].number === periods[i - 1].number) {
      return { error: `Period number ${periods[i].number} is used twice in this template.` };
    }
  }
  return { fields: { dayType, shift, periods } };
}

/* ---------------- University platform: faculties/designations ------ */
/* Faculties live in the main document (db().faculties); a department
   may optionally point at one (department.facultyId, null = none).
   Designations are a configurable settings list. Both are additive:
   nothing existing changes meaning, and a designation label alone
   grants NO access — coordinator/advisor scope comes only from
   teacher.responsibilities assigned by Admin/HOD (see the
   responsibilities section below). */
function facultiesList() {
  if (!Array.isArray(db().faculties)) db().faculties = [];
  return db().faculties;
}
function facultyView(f) {
  const departments = academicList('departments').filter((d) => d.facultyId === f.id);
  return {
    ...f,
    departmentCount: departments.length,
    departments: departments.map((d) => ({ id: d.id, name: d.name, active: d.active !== false })),
  };
}
/* Bootstrap/list shape: Admin/HOD see every faculty (incl.
   deactivated, for management); everyone else only active ones. */
function facultiesView(role) {
  return facultiesList()
    .filter((f) => role === 'admin' || f.active !== false)
    .map(facultyView);
}
/* Resolve a facultyId input: empty/null = no faculty (always valid);
   a given id must name an existing faculty, and a NEWLY set one must
   be active (an unchanged link to a since-deactivated faculty may
   stay — history is never rewritten). */
function facultyRefError(facultyId, currentFacultyId) {
  const id = String(facultyId ?? '').trim();
  if (!id) return null;
  const f = facultiesList().find((x) => x.id === id);
  if (!f) return `Faculty "${id}" does not exist — add it under Faculties first, or leave the department unattached.`;
  if (f.active === false && id !== String(currentFacultyId ?? '').trim()) {
    return `Faculty "${f.name}" is deactivated and cannot take a department — reactivate it first, or choose another faculty.`;
  }
  return null;
}
function designationsList() {
  const raw = db().settings && db().settings.designations;
  const clean = Array.isArray(raw)
    ? [...new Map(raw.map((v) => String(v || '').trim()).filter(Boolean)
      .map((v) => [v.toLowerCase(), v])).values()]
    : [];
  return clean.length ? clean : [...DEFAULT_DESIGNATIONS];
}
/* Flush a main-document mutation before the response vouches for it.
   Returns true when durable (or demo mode); on a stale-instance
   refusal the stored document has already been reloaded by the
   store, so answer 409 and let the caller retry against fresh data
   instead of reporting a success that was discarded. */
async function flushMutation(res) {
  const saved = await store.saveNow();
  if (saved && saved.ok === false && saved.stale) {
    res.status(409).json({ ok: false, error: 'This record was just changed elsewhere — please reload and try again.' });
    return false;
  }
  if (saved && saved.ok === false) {
    /* B12: a failed durable write must never be reported as success. */
    res.status(503).json({ ok: false, error: 'The change could not be saved — please try again. If it repeats, contact the Super Admin.' });
    return false;
  }
  return true;
}
/* B9: RFC 5987 Content-Disposition — ASCII fallback plus UTF-8
   filename* so Urdu/non-ASCII download names survive intact. */
function contentDisposition(filename) {
  const name = String(filename || 'download').replace(/[\r\n"]/g, '');
  const ascii = name.replace(/[^\x20-\x7E]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/* Validate teacher profile fields + department memberships (create
   + edit merge). Memberships are the departments a teacher serves;
   the home department is always a member. Employee ID uniqueness
   is checked by the caller against the other teachers. */
function teacherProfileFields(b, base, homeDepartment) {
  const cur = base || {};
  const text = (key) => (b[key] !== undefined ? String(b[key] ?? '').trim() : String(cur[key] ?? '').trim());
  const fields = {
    employeeId: text('employeeId'), email: text('email'), phone: text('phone'),
    designation: text('designation'), qualification: text('qualification'),
    employmentStatus: text('employmentStatus'),
  };
  /* Phone format (owner 2026-12-11): optional, but when given it must
     be a valid PK mobile and is stored canonical 03XX-XXXXXXX. An
     unchanged legacy value is kept as-is so old records stay editable. */
  if (fields.phone && fields.phone !== String(cur.phone ?? '').trim()) {
    const canon = canonicalPkPhone(fields.phone);
    if (!canon) return { error: PHONE_ERROR };
    fields.phone = canon;
  }
  if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) {
    return { error: `Email "${fields.email}" does not look like a valid email address.` };
  }
  if (fields.employmentStatus && !EMPLOYMENT_STATUSES.includes(fields.employmentStatus)) {
    return { error: `Employment status must be one of ${EMPLOYMENT_STATUSES.join(', ')} (or left blank).` };
  }
  /* University platform: a NEW designation value must come from the
     configurable settings.designations list (stored with the list's
     spelling). An unchanged legacy value — including one the Admin
     has since removed from the list — stays valid, so old records
     never become uneditable. Blank is always allowed. */
  if (fields.designation && fields.designation !== String(cur.designation ?? '').trim()) {
    const match = designationsList().find((d) => d.toLowerCase() === fields.designation.toLowerCase());
    if (!match) {
      return { error: `Designation "${fields.designation}" is not in the configured list (${designationsList().join(', ')}) — add it in Settings first, or choose a listed designation.` };
    }
    fields.designation = match;
  }
  let memberships;
  if (b.departmentMemberships !== undefined) {
    if (!Array.isArray(b.departmentMemberships)) return { error: 'Department memberships must be a list of department names.' };
    memberships = [...new Set(b.departmentMemberships.map((v) => String(v || '').trim()).filter(Boolean))];
  } else {
    memberships = Array.isArray(cur.departmentMemberships) ? [...cur.departmentMemberships] : [];
  }
  for (const dept of memberships) {
    if (!academicRecord('departments', dept)) {
      return { error: `Department membership "${dept}" does not exist — add it in Academic Structure first.` };
    }
  }
  const home = String(homeDepartment || cur.department || '').trim();
  if (home && !memberships.some((d) => d.toLowerCase() === home.toLowerCase())) memberships.unshift(home);
  fields.departmentMemberships = memberships;
  return { fields };
}

/* --------------------- Phase 2: login throttling -------------------- */
/* GAP-002: every credential endpoint (the three logins, student
   activation, student password reset) is throttled per account AND
   per IP, with counters in the shared throttle store (throttle.js) —
   never per-instance memory. A blocked caller gets a clear 429. */
const THROTTLE_ACCOUNT = { limit: 10, windowMs: 10 * 60 * 1000, lockMs: 10 * 60 * 1000 };
const THROTTLE_STUDENT = { limit: 5, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 };
const THROTTLE_IP = { limit: 60, windowMs: 10 * 60 * 1000, lockMs: 5 * 60 * 1000 };

function clientIp(req) {
  /* B13: trust proxy = 1 makes req.ip the trusted-hop client IP. */
  return req.ip || 'unknown';
}

/* Returns true when the request may proceed; otherwise the 429 has
   already been sent. Throttle-store failures fail OPEN with a log
   line in demo mode; when Mongo is expected, throttle.run propagates
   and the caller's route answers 500 via the login handlers' guard —
   see throttleGateSafe. */
async function throttleGate(req, res, accountKey, accountPolicy) {
  const ipKey = `ip:${clientIp(req)}`;
  /* Perf (login): the IP and account checks are independent Mongo
     reads — run them together instead of paying two sequential
     round trips on every login. Same limits, same 429s. */
  const [ip, acct] = await Promise.all([
    throttle.check(ipKey, THROTTLE_IP),
    throttle.check(accountKey, accountPolicy),
  ]);
  if (ip.blocked) {
    res.status(429).json({ ok: false, error: `Too many failed attempts from this network — please wait ${Math.ceil(ip.retryAfterSec / 60)} minute(s) and try again.` });
    return false;
  }
  if (acct.blocked) {
    res.status(429).json({ ok: false, error: `Too many failed attempts for this account — please wait ${Math.ceil(acct.retryAfterSec / 60)} minute(s) and try again.` });
    return false;
  }
  return true;
}
async function throttleFailure(req, accountKey, accountPolicy) {
  await Promise.all([
    throttle.failure(`ip:${clientIp(req)}`, THROTTLE_IP),
    throttle.failure(accountKey, accountPolicy),
  ]);
}

/* Password re-check throttle (security-complete): endpoints where an
   already-signed-in user re-proves his password (change-password,
   MFA setup/send-code/disable/recovery, teacher email change) were
   unthrottled — a hijacked session could brute-force the password
   at full speed. Same shared throttle store, 5 failures / 10 min
   per account (plus the IP policy), cleared on success. */
const THROTTLE_RECHECK = { limit: 5, windowMs: 10 * 60 * 1000, lockMs: 10 * 60 * 1000 };
const recheckKey = (req) => `recheck:${req.actor.role}:${req.actor.id}`;
async function recheckGate(req, res) {
  /* Per-account only: counting these toward the shared IP policy
     could lock a whole college NAT out of login. */
  const acct = await throttle.check(recheckKey(req), THROTTLE_RECHECK);
  if (acct.blocked) {
    res.status(429).json({ ok: false, error: `Too many failed password attempts for this account — please wait ${Math.ceil(acct.retryAfterSec / 60)} minute(s) and try again.` });
    return false;
  }
  return true;
}
async function recheckFailure(req) {
  await throttle.failure(recheckKey(req), THROTTLE_RECHECK);
}
async function recheckSuccess(req) {
  await throttle.success(recheckKey(req));
}

/* Rehash-on-login: after a successful verification against a legacy
   (weaker) hash, transparently upgrade the stored hash to the
   current scrypt parameters. Best-effort persistence via the normal
   document save; a failure here never blocks the login. */
function maybeRehash(record, field, plain) {
  try {
    if (record && needsRehash(record[field])) {
      record[field] = hashPassword(plain);
      store.persist();
    }
  } catch { /* login must not fail on a rehash hiccup */ }
}

/* ----------------- Phase 2: student record privacy ------------------ */
/* A student's password hash and reset-code material must NEVER leave
   the server, in any response, for any role. GC Roll handling stays
   role-dependent exactly as before (admin + the student himself see
   it; teachers do not) — callers pass gcRoll:false where required. */
function safeStudent(s, { gcRoll = true, qr = true } = {}) {
  if (!s) return s;
  const { passwordHash, resetCodeHash, resetCodeExpiresAt, passwordReset, passwordResetToken, photo, cardToken, ...rest } = s;
  /* Student photo (2026-12-12, optional): bytes NEVER ride list/
     bootstrap payloads — only the flag; the image is fetched from
     GET /api/students/:id/photo by authorized viewers. */
  rest.hasPhoto = !!(photo && photo.dataBase64);
  rest.photoUpdatedAt = photo ? (photo.uploadedAt || null) : null;
  if (!gcRoll) {
    delete rest.gcRoll;
    /* Phase 3 (production-readiness): card history (issuance actors,
       reasons, status events) is Admin/HOD + the student himself
       only — teacher payloads (the gcRoll:false shape) carry the
       current card status/version/issuance id, never the history. */
    delete rest.cardHistory;
  }
  /* Normalise the card fields on the way out so every client sees
     the same shape even for a record that predates Phase 3 and has
     not been through store.migrate yet. */
  rest.cardStatus = cardStatusOf(s);
  rest.cardVersion = Number.isFinite(s.cardVersion) && s.cardVersion >= 1 ? s.cardVersion : 1;
  rest.cardIssuanceId = s.cardIssuanceId || null;
  /* Versioned QR payload for rendering the e-card. The raw secret
     token itself never leaves the server as a separate field.
     Bulk teacher-facing responses pass qr:false — a teacher must not
     harvest every student's card secret in one list response; the
     payload is included only for the student himself, Admin/HOD,
     and single-card print/reissue flows. */
  ensureCardFields(s);
  if (qr) rest.qrPayload = qrPayloadOf(s);
  else delete rest.qrPayload;
  return rest;
}


/* Student photo (owner 2026-12-12): OPTIONAL at registration — if the
   teacher has no photo, the student uploads his own from his portal;
   staff can add/replace later. Client compresses to passport size
   (300x375 JPEG); server re-validates by MAGIC BYTES (JPG/PNG only)
   and caps at 512 KB so the free Atlas tier stays safe. Stored on
   the student record; served only via the authorized photo route. */
const STUDENT_PHOTO_MAX_BYTES = 512 * 1024;
function validateStudentPhoto(input) {
  if (!input || typeof input !== 'object') return { error: 'Attach the photo as { fileName, dataBase64 }.' };
  const fileName = String(input.fileName || 'photo.jpg').trim().split(/[\\/]/).pop().slice(0, 120) || 'photo.jpg';
  const raw = String(input.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) return { error: 'Photo data is not valid base64.' };
  let buffer;
  try { buffer = Buffer.from(raw, 'base64'); } catch { return { error: 'Photo data could not be decoded.' }; }
  if (!buffer.length) return { error: 'The attached photo is empty.' };
  if (buffer.length > STUDENT_PHOTO_MAX_BYTES) return { error: `Photo is ${(buffer.length / 1024).toFixed(0)} KB — the limit is 512 KB. Please use a smaller photo.` };
  let mime = null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) mime = 'image/jpeg';
  else if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) mime = 'image/png';
  if (!mime) return { error: 'Only JPG or PNG photos are allowed — this file is neither (checked by content, not just name).' };
  return { fileName, mime, size: buffer.length, dataBase64: buffer.toString('base64') };
}
function studentPhotoRecord(validated, actorId) {
  return { fileName: validated.fileName, mime: validated.mime, size: validated.size, dataBase64: validated.dataBase64, uploadedAt: new Date().toISOString(), uploadedBy: actorId };
}
async function canAccessStudentPhoto(req, st) {
  if (!req.actor || !st) return false;
  if (req.actor.role === 'admin') return true;
  if (req.actor.role === 'student') return req.actor.id === st.id;
  if (req.actor.role === 'teacher') return studentScopeAssigned(req.actor.record, st, await loadTeachingAssignments());
  return false;
}

/* -------- QR card status + versioned QR payload -------- */
/* A student's CURRENT card has a status: Active, Lost or
   Deactivated. Lost/Deactivated cards are refused at scan time.
   VERSIONED QR (owner approved 2026-12-12, supersedes the old
   roll-only payload): the QR payload is
   RS1.<CollegeRoll>.<cardVersion>.<secretToken> — no name, GC Roll,
   phone, JSON or URL. The secret token is stored server-side, never
   printed as text, and ROTATES on every reissue, so a shared
   screenshot or old printed copy stops working after a reissue.
   Existing students were migrated a token automatically (e-card QR
   updates itself; old printed cards need a reprint). Manual roster
   marking by the teacher is unaffected. The QR remains an
   identifier, not identity proof. */
const CARD_STATUSES = ['Active', 'Lost', 'Deactivated'];
function cardStatusOf(s) {
  return s && CARD_STATUSES.includes(s.cardStatus) ? s.cardStatus : 'Active';
}
function newCardIssuanceId() {
  const used = new Set();
  (db().students || []).forEach((x) => {
    if (x.cardIssuanceId) used.add(x.cardIssuanceId);
    (x.cardHistory || []).forEach((h) => { if (h.issuanceId) used.add(h.issuanceId); });
  });
  let id;
  do { id = `CID-${crypto.randomBytes(4).toString('hex').toUpperCase()}`; } while (used.has(id));
  return id;
}
function newCardToken() { return crypto.randomBytes(12).toString('hex'); }
function ensureCardFields(st) {
  if (!Number.isFinite(st.cardVersion) || st.cardVersion < 1) st.cardVersion = 1;
  if (!CARD_STATUSES.includes(st.cardStatus)) st.cardStatus = 'Active';
  if (!st.cardIssuanceId) st.cardIssuanceId = newCardIssuanceId();
  if (!/^[0-9a-f]{24}$/.test(String(st.cardToken || ''))) st.cardToken = newCardToken();
  if (!Array.isArray(st.cardHistory)) st.cardHistory = [];
  return st;
}
function qrPayloadOf(st) {
  ensureCardFields(st);
  return `RS1.${st.collegeRoll}.${st.cardVersion}.${st.cardToken}`;
}
function cardView(st) {
  ensureCardFields(st);
  return {
    status: st.cardStatus,
    version: st.cardVersion,
    issuanceId: st.cardIssuanceId,
    reissuedAt: st.cardReissuedAt || null,
  };
}
/* Issuance history for Admin/HOD: every issue/reissue entry with
   its version, issuance id, status (superseded = 'Reissued'),
   date, actor and reason, plus the status-change events. Legacy
   records whose first issue was never recorded get a truthful
   current-issuance row with no invented date/actor. */
function cardHistoryView(st) {
  ensureCardFields(st);
  const issuances = st.cardHistory
    .filter((h) => h.kind === 'issue' || h.kind === 'reissue')
    .map((h) => ({
      kind: h.kind,
      version: h.version || 1,
      issuanceId: h.issuanceId || null,
      status: h.status || ((h.version || 1) < st.cardVersion ? 'Reissued' : st.cardStatus),
      at: h.at || null,
      byId: h.byId || null,
      byName: h.byName || null,
      reason: h.reason || '',
    }));
  if (!issuances.some((i) => i.version === st.cardVersion)) {
    issuances.push({
      kind: st.cardVersion > 1 ? 'reissue' : 'issue',
      version: st.cardVersion,
      issuanceId: st.cardIssuanceId,
      status: st.cardStatus,
      at: st.cardReissuedAt || null,
      byId: null, byName: null,
      reason: 'Current issuance (original issue date not recorded)',
    });
  }
  const events = st.cardHistory
    .filter((h) => h.kind === 'status')
    .map((h) => ({
      status: h.status, version: h.version || st.cardVersion,
      issuanceId: h.issuanceId || null, at: h.at || null,
      byId: h.byId || null, byName: h.byName || null, reason: h.reason || '',
    }));
  return { issuances, events };
}

/* Phase 8 (Part 2): an admin record's password hash and reset-code
   material must NEVER leave the server either — every admin object
   in a response goes through safeAdmin(). The record's own `role`
   ('superadmin' | 'hod') is part of the safe shape: the client
   labels the account and the Super Admin alone sees the HODs
   section. */
function safeAdmin(a) {
  if (!a) return a;
  /* Phase 2 security (DP-B): MFA material (the email-OTP hash and its
     attempt state, a pending enrolment, the recovery-code hashes —
     and any legacy TOTP secret still on the record) never leaves
     the server either — only the boolean `mfaEnabled` is part of
     the safe shape, so the client can show the account's MFA state. */
  const {
    password, resetCodeHash, resetCodeExpiresAt,
    mfaSecret, mfaPendingSecret, mfaPendingExpiresAt, mfaLastCounter,
    mfaRecoveryHashes, mfaOtp, mfaPendingEmail, mfaLegacyDisabledAt,
    passwordResetOtp, passwordReset, passwordResetToken,
    ...rest
  } = a;
  rest.mfaEnabled = a.mfaEnabled === true;
  return rest;
}
function adminByLoginId(id) {
  return (db().admins || []).find((x) => eqCI(x.loginId || x.id, id)) || null;
}
function adminById(id) {
  return (db().admins || []).find((x) => x.id === id) || null;
}

/* Owner 2026-12-19: an HOD who also teaches sees ONLY his own
   lectures/timetable (Super Admin sees all; HOD stays college-wide
   admin everywhere else). The HOD admin record links to his teacher
   record: explicit teacherId first (Super Admin sets it in HOD
   Management), else a UNIQUE match on email, phone, or name
   (titles like Prof./Dr. ignored). No unique match = no linked
   teacher, so his lecture/timetable lists are honestly empty —
   never another teacher's. */
function normPersonName(n) {
  return String(n || '').toLowerCase().replace(/\b(prof|professor|dr|mr|mrs|ms|miss|sir|madam)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}
function hodLinkedTeacherId(record) {
  if (!record || record.role !== 'hod') return null;
  const teachers = (db().teachers || []).filter((t) => t.active !== false);
  if (record.teacherId) {
    const hit = teachers.find((t) => eqCI(t.teacherId, record.teacherId));
    if (hit) return hit.teacherId;
  }
  const unique = (list) => (list.length === 1 ? list[0].teacherId : null);
  if (record.email) { const r = unique(teachers.filter((t) => t.email && eqCI(t.email, record.email))); if (r) return r; }
  const digits = (v) => String(v || '').replace(/\D/g, '').replace(/^92/, '0');
  if (record.phone) { const r = unique(teachers.filter((t) => t.phone && digits(t.phone) === digits(record.phone))); if (r) return r; }
  const nm = normPersonName(record.name);
  if (nm) { const r = unique(teachers.filter((t) => normPersonName(t.name) === nm)); if (r) return r; }
  return null;
}
const isHodActor = (req) => !!(req.actor && req.actor.role === 'admin' && req.actor.record && req.actor.record.role === 'hod');
/* Forced own-teacher scope: teacher = himself, HOD = linked teacher
   (sentinel when unlinked so nothing leaks), Super Admin = null (all,
   may still filter by ?teacherId=). */
function ownTeacherScope(req) {
  if (!req.actor) return null;
  if (req.actor.role === 'teacher') return req.actor.id;
  if (isHodActor(req)) return hodLinkedTeacherId(req.actor.record) || '__no_linked_teacher__';
  return null;
}
/* Owner 2026-12-19: HOD timetable banane ki access Admin deta hai.
   canManageTimetable per-HOD toggle (default OFF, Super Admin grants
   in HOD Management, audited). Granted HOD = full timetable builder
   (create/edit/validate/publish, all teachers' entries in builder);
   ungranted HOD views only his own timetable and every timetable
   write is refused server-side. Personal My Lectures stay own-only
   either way (ownTeacherScope above). */
function canManageTimetable(req) {
  if (!req.actor) return false;
  const r = req.actor.record || {};
  if (req.actor.role === 'admin') return r.role === 'superadmin' || (r.role === 'hod' && r.canManageTimetable === true);
  if (req.actor.role === 'teacher') return !!(r.permissions && r.permissions.canManageTimetable === true);
  return false;
}
function requireTimetableView(req, res) {
  if (canManageTimetable(req) || (req.actor && req.actor.role === 'admin')) return true;
  res.status(403).json({ ok: false, code: 'TIMETABLE_PERMISSION_REQUIRED',
    error: 'Forbidden — timetable management is only for the Super Admin and the HOD/Teacher granted timetable-incharge access.' });
  return false;
}
function timetableScope(req) {
  return canManageTimetable(req) ? null : ownTeacherScope(req);
}
function requireTimetableManage(req, res) {
  if (canManageTimetable(req)) return true;
  res.status(403).json({ ok: false, code: 'TIMETABLE_PERMISSION_REQUIRED',
    error: 'Forbidden — timetable banane ki access Super Admin deta hai. Ask the Super Admin to enable "Can manage timetable" for your HOD account in HOD Management.' });
  return false;
}

/* Phase 2 security (DP-B): email-OTP MFA helpers (owner 2026-12-11:
   no authenticator app — the second factor is a 6-digit OTP emailed
   to the account's address; mfa.js holds the primitives, mailer.js
   the SMTP transport).

   The live OTP lives on the admin record as
   a.mfaOtp = { hash, purpose, expiresAt, sentAt, attempts } — only
   the scrypt hash, never the code. Purposes: 'login' | 'enrol' |
   'disable' | 'recovery'. One slot: issuing a fresh code replaces
   the old one, so a code can never be replayed after use, expiry,
   the attempt limit, or a resend. */

/* Accounts enrolled under the old authenticator-app (TOTP) MFA are
   migrated safely: TOTP is switched off, the secret material is
   deleted, and the owner is prompted (Settings MFA card) to enrol
   email OTP instead. Login is NEVER blocked by the migration.
   Returns true when a migration happened (caller persists/audits). */
function migrateLegacyMfa(a) {
  if (!a || (!a.mfaSecret && !a.mfaPendingSecret)) return false;
  delete a.mfaSecret; delete a.mfaPendingSecret; delete a.mfaPendingExpiresAt;
  delete a.mfaLastCounter; delete a.mfaRecoveryHashes; delete a.mfaOtp;
  a.mfaEnabled = false;
  a.mfaEnrolledAt = null;
  a.mfaLegacyDisabledAt = new Date().toISOString();
  return true;
}

/* Generate + email a fresh OTP for `purpose`. Resend cooldown: if a
   code for the same purpose was sent under a minute ago and is
   still valid, nothing is re-sent and the caller tells the user to
   wait (the earlier code keeps working). Returns
   { sent, cooldownSeconds, maskedEmail } — throws
   MAIL_NOT_CONFIGURED when SMTP env vars are missing, and any SMTP
   failure propagates so the caller can be honest about it. The code
   itself is never returned, logged, or audit-logged. */
async function issueMfaOtp(a, purpose, emailOverride) {
  const email = String(emailOverride || a.mfaEmail || a.email || '').trim();
  const now = Date.now();
  const live = a.mfaOtp;
  /* A9: cooldown binds purpose AND destination email — a code sent
     to the old address never blocks (or enrols) a new address. */
  if (live && live.purpose === purpose && eqCI(live.email || '', email)
    && new Date(live.expiresAt).getTime() > now
    && now - new Date(live.sentAt).getTime() < mfa.OTP_RESEND_COOLDOWN_MS) {
    return {
      sent: false,
      cooldownSeconds: Math.ceil((mfa.OTP_RESEND_COOLDOWN_MS - (now - new Date(live.sentAt).getTime())) / 1000),
      maskedEmail: mfa.maskEmail(email),
    };
  }
  const code = mfa.generateOtp();
  const what = purpose === 'enrol'
    ? 'confirm turning ON two-factor authentication (MFA) for your RollSync account'
    : purpose === 'login'
      ? 'finish signing in to RollSync'
      : 'confirm this MFA change on your RollSync account';
  await mailer.sendMail({
    to: email,
    subject: 'RollSync OTP code',
    text: [
      `Hello ${a.name || ''},`,
      '',
      `Your RollSync one-time code is: ${code}`,
      '',
      `Use it to ${what}. It works once and expires in 10 minutes.`,
      'If you did not request this code, ignore this email —',
      'your account is safe, and never share this code with anyone.',
      '',
      '— RollSync (Govt. Graduate College Samanabad Faisalabad)',
    ].join('\n'),
  });
  a.mfaOtp = {
    hash: mfa.hashOtp(code),
    purpose,
    email,
    expiresAt: new Date(now + mfa.OTP_TTL_MS).toISOString(),
    sentAt: new Date(now).toISOString(),
    attempts: 0,
  };
  store.persist();
  return { sent: true, cooldownSeconds: 0, maskedEmail: mfa.maskEmail(email) };
}

/* Verify a presented code for `purpose`: the emailed OTP (attempts
   counted; the code dies on success, expiry, or the attempt limit)
   OR a single-use recovery code. Side effects are applied to the
   record here — the caller persists. Returns { ok, recovery }. */
function verifyMfaCode(a, code, purpose) {
  const presented = String(code || '').trim();
  const purposes = Array.isArray(purpose) ? purpose : [purpose];
  const live = a.mfaOtp;
  if (live && purposes.includes(live.purpose) && /^\d{6}$/.test(presented)) {
    if (new Date(live.expiresAt).getTime() <= Date.now()) {
      delete a.mfaOtp;
      return { ok: false, recovery: false, expired: true };
    }
    if (mfa.verifyOtp(presented, live.hash)) {
      delete a.mfaOtp; // single use — replay is impossible
      return { ok: true, recovery: false };
    }
    live.attempts = (live.attempts || 0) + 1;
    if (live.attempts >= mfa.OTP_MAX_ATTEMPTS) delete a.mfaOtp;
    return { ok: false, recovery: false };
  }
  const idx = mfa.matchRecoveryCode(a.mfaRecoveryHashes, presented);
  if (idx >= 0) {
    a.mfaRecoveryHashes.splice(idx, 1);
    if (live && purposes.includes(live.purpose)) delete a.mfaOtp;
    return { ok: true, recovery: true };
  }
  return { ok: false, recovery: false };
}

/* ---------------- Phase 2: teacher assignments ---------------------- */
/* GAP-006 (Spec 2 Parts 5 + 17): a teacher is bound to assigned class
   scopes. An assignment is { department, session, shift, subjects[] };
   an empty subjects list means every subject of that scope. Permission
   toggles gate whole capabilities; assignments gate the data scope. */
const TEACHER_PERMISSION_DEFAULTS = {
  canRegisterStudents: true, canImportStudents: true, canReissueCards: true,
  canApproveLeaves: true, canViewReports: true, canCreateLectures: true,
  /* Phase 7: canExportReports defaults FALSE for NEW teachers (the
     permission normalizer). Existing teachers were migrated in
     store.migrate to !!canViewReports, so their behaviour is
     unchanged until the Super Admin sets the toggle explicitly. */
  canExportReports: false,
  /* Owner 2026-12-19: timetable incharge — only a teacher/HOD the
     Super Admin grants may create/edit/publish the timetable. */
  canManageTimetable: false,
};
function teacherPermissions(t) {
  return { ...TEACHER_PERMISSION_DEFAULTS, ...((t && t.permissions) || {}) };
}
function teacherAssignments(t) {
  return t && Array.isArray(t.assignments) ? t.assignments : [];
}
/* Phase 10C DUAL SCOPE: a teacher's effective scope is the UNION of
   (1) legacy checkbox assignments embedded on the teacher record and
   (2) active Teaching Assignments (teacher x subject offering) whose
   date range covers today. Legacy scopes keep their historic broad
   meaning (department+session+shift, optional subject list); teaching
   assignments are exact (programme/semester/group/subject must match
   whenever the checked scope names them). Nobody loses access in the
   transition — equivalence is suite-tested. Callers that need the
   union preload `teachingAssignments` from the records layer. */
function teachingAssignmentCovers(t, a, scope = {}) {
  if (!t || !a || a.active === false || a.teacherId !== t.teacherId) return false;
  const today = scope.date || todayStr();
  if (a.startDate && today < a.startDate) return false;
  if (a.endDate && today > a.endDate) return false;
  const eq = (x, y) => !y || String(x || '').toLowerCase() === String(y).toLowerCase();
  return eq(a.department, scope.department) && eq(a.session, scope.session)
    && eq(a.shift, scope.shift) && eq(a.programme, scope.programme || scope.program)
    && eq(a.semester, scope.semester)
    && (!scope.groupId || (a.groupId || null) === scope.groupId)
    && (!scope.subject || a.subjectName === scope.subject || a.subjectCode === scope.subject)
    && (!scope.subjectId || a.subjectId === scope.subjectId)
    && (!scope.offeringId || a.offeringId === scope.offeringId);
}
function scopeAssigned(t, scope = {}, teachingAssignments = []) {
  const { department, session, shift, subject } = scope;
  const legacy = teacherAssignments(t).some((a) =>
    a.department === department && a.session === session && a.shift === shift &&
    (!subject || !Array.isArray(a.subjects) || a.subjects.length === 0 || a.subjects.includes(subject)));
  if (legacy) return true;
  if ((teachingAssignments || []).some((a) => teachingAssignmentCovers(t, a, scope))) return true;
  /* Simplified structure (2026-12-16): allocation happens directly in
     Timetable Management, so a PUBLISHED timetable entry naming this
     teacher for this class/subject IS the assignment. Entries created
     before the auto-link existed (offeringId/teachingAssignmentId
     null, no assignment record — e.g. Sir Salman T-104's CIT-601/602
     lectures) must not lock the teacher out of his own lectures. */
  if (!t || !t.teacherId) return false;
  const eq = (x, y) => !y || String(x || '').toLowerCase() === String(y).toLowerCase();
  return (db().timetable || []).some((e) => e.active !== false
    && (!e.status || e.status === 'published')
    && e.teacherId === t.teacherId
    && eq(e.department, scope.department) && eq(e.session, scope.session)
    && eq(e.shift, scope.shift) && eq(e.programme, scope.programme || scope.program)
    && eq(e.semester, scope.semester)
    && (!scope.groupId || !e.groupId || e.groupId === scope.groupId)
    && (!subject || e.subject === subject || e.subjectCode === subject)
    && (!scope.subjectId || !e.subjectId || e.subjectId === scope.subjectId));
}
function studentScopeAssigned(t, student, teachingAssignments = []) {
  return !!student && scopeAssigned(t, {
    department: student.department, programme: student.program, session: student.session,
    semester: student.semester, shift: student.shift, groupId: student.groupId || null,
  }, teachingAssignments);
}
async function loadTeachingAssignments() {
  /* Self-heal legacy timetable entries created before direct
     allocation auto-linking: a published entry naming a teacher is
     his assignment, so create the internal offering/assignment
     records it is missing (invisible to admins, audit source
     'timetable'). Without this, teachers like T-104 saw their
     lectures but every open/mark action refused them. */
  try {
    for (const e of (db().timetable || [])) {
      if (e.active === false || (e.status && e.status !== 'published')) continue;
      if (!e.teacherId || !e.subject || (e.offeringId && e.teachingAssignmentId)) continue;
      const subject = (db().subjects || []).find((s) => s.id === e.subjectId)
        || (db().subjects || []).find((s) => s.name === e.subject);
      if (subject && !e.subjectId) e.subjectId = subject.id;
      if (e.subjectId) await autoLinkTimetableAllocation(e, subject);
    }
  } catch { /* scopeAssigned's timetable fallback still applies */ }
  const [assignments, offerings] = await Promise.all([records.listTeachingAssignments(), records.listOfferings()]);
  const activeOfferings = new Set(offerings.filter((o) => o.active !== false).map((o) => o.id));
  return assignments.filter((a) => a.active !== false && activeOfferings.has(a.offeringId));
}
/* Toggle check for the acting user: the Super Admin is never toggled
   off; a teacher needs the toggle explicitly not-false. */
function actorCan(req, toggle) {
  if (req.actor.role === 'admin') return true;
  if (req.actor.role !== 'teacher') return false;
  return teacherPermissions(req.actor.record)[toggle] !== false;
}
/* For marking/roster endpoints: a teacher may only touch lectures in
   his assigned scopes. Returns true when allowed; otherwise the 403
   has been sent. The Super Admin is unbound (he marks on behalf of a
   chosen teacher, as before). */
async function requireTeacherScope(req, res, scope) {
  if (req.actor.role !== 'teacher') return true;
  const tas = req.teachingAssignments || await loadTeachingAssignments();
  req.teachingAssignments = tas;
  if (scopeAssigned(req.actor.record, scope, tas)) return true;
  res.status(403).json({ ok: false, error: 'This class is not in your assigned classes — ask the Super Admin to update your assignments.' });
  return false;
}
/* Reports/overview/exports gate: staff, and for teachers the
   canViewReports toggle (GAP-006, Spec 2 Part 17). */
function requireReportAccess(req, res) {
  if (!requireStaff(req, res)) return false;
  if (req.actor.role === 'teacher' && !actorCan(req, 'canViewReports')) {
    res.status(403).json({ ok: false, error: 'Report access is disabled for your account — contact the Super Admin.' });
    return false;
  }
  return true;
}

/* Phase 7: export endpoints additionally require the dedicated
   canExportReports toggle for teachers (viewing reports and
   exporting them are separate grants). The Super Admin is never
   toggled. Export HISTORY keeps the plain report-access rule. */
function requireExportAccess(req, res) {
  if (!requireReportAccess(req, res)) return false;
  if (req.actor.role === 'teacher' && !actorCan(req, 'canExportReports')) {
    res.status(403).json({ ok: false, error: 'Exporting reports is disabled for your account — contact the Super Admin.' });
    return false;
  }
  return true;
}

/* ------------------------- Sessions / auth ------------------------- */
/* Login issues an opaque random token. Sessions live in their OWN
   Mongo collection (sessions.js) — NOT inside the main store
   document. They used to live in the document, and that was the root
   cause of the intermittent session bounce: every serverless instance
   holds its own in-memory copy of the whole document and saves the
   WHOLE document back (last-writer-wins), so an instance whose copy
   predated a login destroyed that session in storage with its next
   save — no reload-on-miss could heal a token that no longer existed
   in the database. Now each session is a small independent document:
   creating or deleting one can never be clobbered by a main-document
   save, and requireAuth validates the token with a direct read of the
   sessions collection. The actor is then resolved from the token
   against the main document's records — the X-Actor-* headers the old
   client sent are not trusted. */

/* Returns the token, or null when the session could not be created.
   When Mongo is expected, sessions.create() PROPAGATES backend errors
   (it must never fall back to memory — see sessions.js); the login
   handlers turn the null into a 500, so a login either yields a token
   that is durable in the real sessions store or fails loudly — never
   a phantom token stranded in one instance's memory. */
async function issueSession(role, id, name) {
  try {
    const sess = await sessions.create({ role, id, name });
    return sess.token;
  } catch (err) {
    console.error(`[RollSync] could not create session (${err.message}).`);
    return null;
  }
}

const SESSION_CREATE_FAILED = { ok: false, error: 'Could not create a session — please try again shortly.' };

/* Phase A (item 2): shape a login/session response by client kind.
   Web browser: HttpOnly session cookie + CSRF cookie, NO token in
   JSON (the browser never stores it). Installed app (UA/header):
   token in JSON, Bearer thereafter — unchanged. Legacy header-less
   callers (backup script, tests): token in JSON as before, cookies
   set harmlessly. See cookieAuth.js. */
function respondWithSession(req, res, payload, token) {
  const kind = cookieAuth.clientKind(req);
  let csrfToken = null;
  if (kind !== 'app') csrfToken = cookieAuth.setAuthCookies(req, res, token, sessions.SESSION_TTL_MS);
  if (kind === 'web') return res.json({ ok: true, ...payload, csrfToken });
  return res.json({ ok: true, ...payload, token, ...(csrfToken ? { csrfToken } : {}) });
}


/* Owner entrances (2026-12-17, "ye to login phir ho raha hai"):
   restrictions were client-side only — the server accepted a
   student login from a web browser (verified live 200) and issued
   a session to a second student on a bound mobile before the
   client's post-login auto-bind ran. Now enforced HERE, before any
   session exists:
   - student login/activate: Student app only (web/staff/desktop
     refused); in the Student app the device public key must be
     presented and must not be bound to another student.
   - teacher/admin login: never from the Student app; an explicit
     entrance header (/teacher vs /admin) must match the role.
   Header-less legacy API/test callers keep working. */
function entranceRefusal(req, role) {
  const kind = cookieAuth.appKind(req);
  const entrance = String((req.headers && req.headers['x-rollsync-entrance']) || '').trim().toLowerCase();
  if (role === 'student' && ['web', 'staff', 'desktop'].includes(kind)) {
    return { status: 403, body: { ok: false, code: 'STUDENT_APP_ONLY', error: 'Students cannot sign in on the website — please use the RollSync Student app (download at rollsync.malac.pp.ua/download).' } };
  }
  if (role !== 'student' && kind === 'student') {
    return { status: 403, body: { ok: false, code: 'STAFF_NOT_IN_STUDENT_APP', error: 'Staff cannot sign in to the Student app. Teachers: rollsync.malac.pp.ua/teacher · Admin/HOD: rollsync.malac.pp.ua/admin.' } };
  }
  if (role === 'teacher' && entrance === 'admin') {
    return { status: 403, body: { ok: false, code: 'WRONG_ENTRANCE', error: 'Teacher accounts sign in at rollsync.malac.pp.ua/teacher.' } };
  }
  if (role === 'admin' && entrance === 'teacher') {
    return { status: 403, body: { ok: false, code: 'WRONG_ENTRANCE', error: 'Admin/HOD accounts sign in at rollsync.malac.pp.ua/admin.' } };
  }
  return null;
}
/* Bound-mobile gate at student login: returns a refusal body or
   null. daParsePublicKey/daData/daProxyAlert are hoisted function
   declarations defined with the digital-attendance module below. */
async function boundMobileRefusal(req, student) {
  const kind = cookieAuth.appKind(req);
  const keyInput = (req.body || {}).devicePublicKey;
  if (kind === 'student' && !keyInput) {
    return { status: 403, body: { ok: false, code: 'DEVICE_KEY_REQUIRED', error: 'This app version cannot verify your bound mobile — please update the RollSync Student app and try again.' } };
  }
  if (!keyInput) return null;
  const parsed = daParsePublicKey(keyInput);
  if (!parsed) {
    return { status: 403, body: { ok: false, code: 'DEVICE_KEY_INVALID', error: 'Your mobile could not be verified — please update/reopen the RollSync Student app and try again.' } };
  }
  const sameKey = daData().studentDevices.find((x) => x.publicKeyPem === parsed.pem && x.status !== 'Revoked');
  if (sameKey && sameKey.studentId !== student.id) {
    await daProxyAlert(req, { student, boundDevice: sameKey, code: 'DEVICE_BOUND_OTHER_STUDENT', reason: 'tried to log in on another student\'s bound mobile.' });
    await auditAuth('login-failed', 'student', student.collegeRoll, student.name, 'Student login refused — mobile bound to another student');
    return { status: 409, body: { ok: false, code: 'DEVICE_BOUND_OTHER_STUDENT', error: 'This mobile is already bound to another student. One mobile can be used by only one student — log in on your own mobile, or ask Admin/HOD to unbind/replace the device.' } };
  }
  return null;
}

const DEMO_LOGIN_OFF = {
  ok: false,
  error: 'Demo logins are switched off on this system — please sign in with your own account, or contact the Super Admin.',
};

/* Public endpoints (health + the three logins) must NEVER be gated by
   this middleware. The public routes are registered before the global
   `app.use(requireAuth)` below, so in the plain local routing they are
   matched first and never reach this code at all. This suffix check is
   the second, independent layer: it matches on the END of the request
   path, so it stays correct whatever prefix the hosting layer puts in
   front of the app (Vercel rewrites /api/(.*) to api/index.js; a future
   mount point would shift the prefix again). Matching the end of
   req.originalUrl — not an exact full-path equality — is what makes
   the gate prefix-proof. Both login spellings are public: the
   canonical hyphen form (/api/auth/admin-login) and the slash form
   (/api/auth/admin/login), which are registered as aliases below. */
const PUBLIC_PATH_RE = /\/(?:health|cron\/daily|fingerprint\/(?:events|heartbeat)|auth\/(?:forgot-password\/(?:request|verify|reset)|admin(?:-login|\/login|-reset-request|\/reset-request|-reset-otp-request|\/reset-otp-request|-reset-redeem|\/reset-redeem)|teacher(?:-login|\/login|-reset-otp-request|\/reset-otp-request|-reset-redeem|\/reset-redeem)|student(?:-login|\/login|-activate|\/activate|-reset-password|\/reset-password)))\/?$/;

function isPublicPath(url) {
  const p = String(url || '').split('?')[0];
  return PUBLIC_PATH_RE.test(p);
}

async function requireAuth(req, res, next) {
  if (isPublicPath(req.originalUrl || req.url)) return next();
  const m = /^Bearer\s+(.+)$/.exec(String(req.headers.authorization || ''));
  /* Phase A: Bearer (apps/legacy) or the HttpOnly session cookie
     (web browser). Bearer wins when both are present. */
  const cookieToken = m ? null : cookieAuth.sessionCookieToken(req);
  const token = m ? m[1] : cookieToken;
  req.authVia = m ? 'bearer' : (cookieToken ? 'cookie' : null);
  /* The token is validated against the SESSIONS COLLECTION (a direct
     database read per request — fine at this scale), never against
     this instance's in-memory copy of the main document: that copy may
     be arbitrarily stale, and sessions are not in the document at all
     any more. No reload-on-miss, no spacing limiter — a miss here is a
     genuinely unknown or expired token. */
  let sess = null;
  if (token) {
    try {
      sess = await sessions.get(token);
    } catch (err) {
      /* The session STORE failed (e.g. Mongo unreachable while
         MONGO_URI is set). That is a server problem, not a bad token:
         answer 503 — never a 401 (which would make the client drop a
         possibly-valid session) and never a memory lookup (which
         would strand/validate tokens per-instance). */
      console.error(`[RollSync] session lookup failed (${err.message}).`);
      return res.status(503).json({ ok: false, error: 'Session store unavailable — please try again shortly.' });
    }
  }
  if (!sess) {
    return res.status(401).json({ ok: false, error: 'Not signed in — please log in again.' });
  }
  let record = null;
  if (sess.role === 'admin') record = (db().admins || []).find((a) => a.id === sess.id);
  else if (sess.role === 'teacher') record = db().teachers.find((t) => t.teacherId === sess.id);
  else if (sess.role === 'student') record = db().students.find((s) => s.id === sess.id);
  if (!record) return res.status(401).json({ ok: false, error: 'Session no longer valid — please log in again.' });
  /* GAP-003 belt-and-braces: deactivation revokes sessions at the
     moment it happens, but a token that somehow survives (e.g. issued
     by an instance whose copy predates the deactivation) must still
     die here — a deactivated record ends the session. Phase 8
     (Part 2): this now covers ADMIN records too — a deactivated
     HOD's surviving token dies exactly like a teacher's or a
     student's (admins were exempt before HOD accounts existed,
     when the only admin was the root account itself). */
  if (record.active === false) {
    return res.status(401).json({ ok: false, error: 'Session no longer valid — this account has been deactivated.' });
  }
  /* Phase A (item 1): flipping ENABLE_DEMO_LOGINS off also ends
     sessions issued to a still-unrotated demo credential. */
  if (!demoLogins.demoLoginsEnabled() && demoLogins.stillUsesDemoPassword(sess.role, record)) {
    return res.status(401).json({ ok: false, error: 'Session no longer valid — demo logins are switched off on this system.' });
  }
  /* Phase A (item 2): CSRF double-submit + Origin check applies
     ONLY to cookie-authenticated mutations (ambient auth). Bearer
     requests are not ambient and are exempt. */
  if (req.authVia === 'cookie' && !cookieAuth.csrfOk(req, ALLOWED_ORIGINS)) {
    return res.status(403).json({ ok: false, code: 'CSRF_FAILED', error: 'CSRF check failed — please refresh the page and try again.' });
  }
  req.actor = { role: sess.role, id: sess.id, name: record.name || sess.name, record, token: sess.token };
  /* Cached-session gate: a student session created before the
     entrance rules (or on another client) must not keep working on
     web/staff/desktop, and staff sessions must not work in the
     Student app. Logout stays allowed so the client can clean up. */
  {
    const kind = cookieAuth.appKind(req);
    const p = String(req.originalUrl || req.url || '').split('?')[0];
    if (!/\/auth\/logout\/?$/.test(p)) {
      if (sess.role === 'student' && ['web', 'staff', 'desktop'].includes(kind)) {
        return res.status(403).json({ ok: false, code: 'STUDENT_APP_ONLY', error: 'Students use the RollSync Student app — there is no student login on the website.' });
      }
      if (sess.role !== 'student' && kind === 'student') {
        return res.status(403).json({ ok: false, code: 'STAFF_NOT_IN_STUDENT_APP', error: 'Staff cannot use the Student app. Teachers: /teacher · Admin/HOD: /admin.' });
      }
    }
  }
  /* Phase 7: a teacher flagged mustChangePassword (set on CREATE and
     on Admin password reset) may do nothing with a session except
     change the password, log out, or load the bootstrap — every
     other protected route answers 403 until the flag clears.
     Phase 8 (Part 2): the same gate covers ADMIN accounts — an HOD
     created by the Super Admin, or reset by him, must set his own
     password before the portal opens. */
  if ((sess.role === 'teacher' || sess.role === 'admin' || sess.role === 'student') && record.mustChangePassword === true) {
    const p = String(req.originalUrl || req.url || '').split('?')[0];
    const exempt = /\/(?:auth\/change-password|auth\/logout|auth\/me|bootstrap)\/?$/.test(p);
    if (!exempt) {
      return res.status(403).json({ ok: false, error: 'Password change required', mustChangePassword: true });
    }
  }
  next();
}

function requireAdmin(req, res) {
  if (req.actor && req.actor.role === 'admin') return true;
  res.status(403).json({ ok: false, error: 'Forbidden — only the Super Admin can do this.' });
  return false;
}
/* Phase 8 (Part 2): admin-ACCOUNT management is root-only. An HOD
   holds full college-wide admin rights through requireAdmin; only
   the seeded Super Admin record (role 'superadmin') may create,
   edit, deactivate or reset admin accounts or decide reset
   requests. */
function requireSuperAdmin(req, res) {
  if (req.actor && req.actor.role === 'admin' && req.actor.record && req.actor.record.role === 'superadmin') return true;
  res.status(403).json({ ok: false, error: 'Forbidden — only the Super Admin can manage admin accounts.' });
  return false;
}
function requireStaff(req, res) {
  if (req.actor && (req.actor.role === 'admin' || req.actor.role === 'teacher')) return true;
  res.status(403).json({ ok: false, error: 'Forbidden — staff only.' });
  return false;
}

/* For marking endpoints: a teacher always marks as himself (the token
   decides — any teacherId in the body is ignored); the Super Admin acts
   on behalf of the teacher he explicitly chose in the console. */
function markingTeacherId(req, res) {
  if (req.actor.role === 'teacher') return req.actor.id;
  const tid = String((req.body && req.body.teacherId) || '').trim();
  if (!tid || !db().teachers.some((t) => t.teacherId === tid)) {
    res.status(400).json({ ok: false, error: 'Select a teacher first — the Super Admin marks on behalf of a chosen teacher.' });
    return null;
  }
  return tid;
}

/* Who actually marked: markedBy is always the ACTOR (teacher
   himself, or the Admin/HOD who marked on a teacher's behalf, in
   which case onBehalfOf carries the lecture teacher's id).
   Stats/report/export consumers do not read attendance markedBy
   (they aggregate by lecture teacher), so this attribution change
   moves no number. */
function markingFields(req, teacherId) {
  return {
    markedBy: req.actor.id,
    markedByName: req.actor.name || req.actor.id,
    ...(teacherId && teacherId !== req.actor.id ? { onBehalfOf: teacherId } : {}),
  };
}
async function auditFirstMark(req, lecture, student, newStatus, method, teacherId) {
  await addAudit({
    type: 'attendance-mark', ...auditActor(req),
    studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
    lectureId: lecture.id, ...lectureSnapshot(lecture),
    oldStatus: '', newStatus,
    ...(teacherId && teacherId !== req.actor.id ? { onBehalfOf: teacherId } : {}),
    reason: `Attendance marked ${newStatus} (${method})${teacherId && teacherId !== req.actor.id ? ` on behalf of teacher ${teacherId}` : ''}`,
  });
}

/* Attendance / card audit trail: who did what, when, and (for attendance
   corrections) the old status, new status and the required reason.
   Correction entries also carry a snapshot of the lecture (subject,
   date, teacher) so the log stays meaningful if data changes later. */
async function addAudit(entry) {
  if (!db().counters) db().counters = {};
  db().counters.audit = (db().counters.audit || 0) + 1;
  const e = { id: `AUD-${db().counters.audit}`, at: new Date().toISOString(), ...entry };
  /* Phase 3: the entry is an individual append-only document in the
     audit collection (records layer), not a push into the document. */
  return records.appendAudit(e);
}
const lectureSnapshot = (lec) => (lec ? { subject: lec.subject, date: lec.date, teacherName: lec.teacherName || '' } : {});
const auditActor = (req) => ({ actorRole: req.actor.role, actorId: req.actor.id, actorName: req.actor.name });

/* Phase 6 (§12 full coverage): authentication events are audited too —
   successful AND failed logins for every role, plus logouts. The entry
   carries the role and the identifier that was presented (Teacher ID /
   Admin ID / College Roll) and a plain outcome reason — NEVER the
   password or any credential material. Best-effort by design: an audit
   write must never break a login, so failures are swallowed. */
async function auditAuth(type, role, identifier, name, reason) {
  try {
    await addAudit({
      type, actorRole: role, actorId: identifier || '', actorName: name || '',
      reason: reason || '',
    });
    store.persist();
  } catch { /* audit is evidence, not a login dependency */ }
}

function defaulterThreshold() {
  const t = Number(db().settings && db().settings.defaulterThreshold);
  return Number.isFinite(t) && t > 0 ? t : 75;
}

/* ==================== Phase 5: notifications ======================= */
/* Real in-app notifications (GAP-015). Stored per recipient in the
   main document (`notifications` array): { id, userId, userRole,
   type, title, message, relatedId, read, createdAt }. userId is the
   same identity the session token carries (admin id, teacherId, or
   the student's ST- id), so a user can only ever see his own — the
   API below filters by the token, never by a request parameter.
   Every notification is generated server-side from a real event;
   the text carries no sensitive details (no GC Rolls, no reasons
   beyond what the recipient is entitled to see in the linked
   screen). */
function notificationsList() {
  if (!Array.isArray(db().notifications)) db().notifications = [];
  return db().notifications;
}
function notify({ userId, userRole, type, title, message, relatedId = null, visibleFrom = null, expiresAt = null }) {
  if (!db().counters) db().counters = {};
  db().counters.notification = (db().counters.notification || 0) + 1;
  const n = {
    id: `NTF-${db().counters.notification}`,
    userId, userRole, type, title, message,
    relatedId, read: false, createdAt: new Date().toISOString(),
    /* Phase 5 (announcement expiry): bell announcements carry a
       visibility window; every other notification type leaves
       these null and never expires. */
    visibleFrom, expiresAt,
  };
  notificationsList().push(n);
  store.persist();
  return n;
}
function notifyAdmins(payload) {
  (db().admins || []).forEach((a) => notify({ ...payload, userId: a.id, userRole: 'admin' }));
}
/* Phase 8 (Part 2, Addendum 1): some events are for the root Super
   Admin ONLY — an HOD must never receive (or act on) admin-account
   business such as another HOD's password-reset request. */
function notifySuperAdmins(payload) {
  (db().admins || []).filter((a) => a.role === 'superadmin' && a.active !== false)
    .forEach((a) => notify({ ...payload, userId: a.id, userRole: 'admin' }));
}
function notifyStudent(student, payload) {
  if (student) notify({ ...payload, userId: student.id, userRole: 'student' });
}
/* The teachers Admin has assigned to this student's class scope —
   the same assignment rule that scopes their leave lists. */
async function notifyAssignedTeachers(student, payload) {
  if (!student) return;
  const tas = await loadTeachingAssignments();
  (db().teachers || []).filter((t) => t.active !== false && studentScopeAssigned(t, student, tas))
    .forEach((t) => notify({ ...payload, userId: t.teacherId, userRole: 'teacher' }));
}

/* Phase 8: attendance-shortage alerts — the Phase 5 warning grown
   into TWO tiers, graded by the ONE shared stats service against
   the configured defaulter threshold:
     tier 1 "Shortage"       — below the threshold but above 60
     tier 2 "Urgent warning" — at or below 60
   Exactly-at-threshold is NOT below it (the defaulter boundary), and
   a student with no eligible lectures never alerts. Alert state
   lives on the student record (`attendanceAlert`: { tier,
   lastSentAt }): an alert fires when the student ENTERS a worse
   tier, or — staying in the same tier — at most once per 7 days.
   Improving into a milder tier re-arms silently (no message for
   improving); recovering above the threshold resets the state, so a
   later drop alerts again. Channels: (a) the in-app notification,
   worded per tier; (b) WhatsApp via ZapClaw — ONLY when the Super
   Admin has enabled it AND saved an API key in Settings. A WhatsApp
   failure is audited and logged and NEVER fails the attendance
   request that caused it. Best-effort by design, like Phase 5:
   everything is caught and logged. */
const ALERT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const URGENT_CEILING = 60;
function alertTierFor(agg, threshold) {
  /* A7 exact ratio for both the threshold and the urgent ceiling. */
  if (stats.meetsThreshold(agg.attended, agg.eligible, threshold)) return 0;
  return agg.attended * 100 <= URGENT_CEILING * agg.eligible ? 2 : 1;
}

async function auditWhatsAppAlert(st, tier, templateName, result) {
  try {
    await addAudit({
      type: 'whatsapp-alert', actorRole: 'system', actorId: '', actorName: 'RollSync (automatic)',
      reason: `WhatsApp ${tier === 2 ? 'urgent warning' : 'shortage alert'} to ${st.name} (${st.collegeRoll}) via template ${templateName}: ${result}`,
    });
    store.persist();
  } catch { /* audit is evidence, not an alert dependency */ }
}

async function sendWhatsAppAlert(st, tier, percentage, threshold) {
  const s = db().settings || {};
  if (s.whatsappAlertsEnabled !== true) return; // master switch off — silent
  /* Phase A (item 3): env override wins; stored value may be
     AES-256-GCM ciphertext (decrypted only for use, never shown). */
  const apiKey = secretBox.resolveSecret({ envName: 'ZAPCLAW_API_KEY', stored: s.whatsappZapclawApiKey }).value || '';
  if (!apiKey) return; // not configured — silent; the in-app alert still fired
  const templateName = tier === 2
    ? (s.whatsappWarningTemplate || 'rollsync_attendance_warning')
    : (s.whatsappShortageTemplate || 'rollsync_attendance_shortage');
  if (whatsapp.toWhatsAppDigits(st.phone).length < 10) {
    await auditWhatsAppAlert(st, tier, templateName, 'skipped — no valid phone number on the student record');
    return;
  }
  try {
    await whatsapp.sendTemplateMessage({
      apiKey, to: st.phone, templateName,
      params: [st.name, String(percentage), String(threshold)],
    });
    await auditWhatsAppAlert(st, tier, templateName, `sent — attendance ${percentage}% (threshold ${threshold}%)`);
  } catch (err) {
    console.warn(`[RollSync] WhatsApp alert failed for ${st.collegeRoll} (${err.message}).`);
    await auditWhatsAppAlert(st, tier, templateName, `FAILED — ${err.message}`);
  }
}

async function maybeWarnLowAttendance(studentId) {
  try {
    const st = studentById(studentId);
    if (!st || !isActive(st)) return;
    const data = await dataView();
    const idx = stats.buildIndex(data);
    const agg = stats.studentStats(data, idx, st, data.lectures);
    if (!agg.eligible) return;
    const threshold = defaulterThreshold();
    const tier = alertTierFor(agg, threshold);
    const state = (st.attendanceAlert && typeof st.attendanceAlert === 'object')
      ? st.attendanceAlert : { tier: 0, lastSentAt: null };
    if (tier === 0) {
      /* Recovered above the threshold: reset the state entirely, so
         a later drop alerts fresh. */
      if (state.tier !== 0 || state.lastSentAt) {
        st.attendanceAlert = { tier: 0, lastSentAt: null };
        store.persist();
      }
      return;
    }
    const now = Date.now();
    const lastSentMs = state.lastSentAt ? new Date(state.lastSentAt).getTime() : 0;
    let fire = false;
    if (tier > state.tier) fire = true; // entered a worse tier
    else if (tier === state.tier && now - lastSentMs >= ALERT_WINDOW_MS) fire = true; // weekly reminder
    if (!fire) {
      /* Improved into a milder tier: the state follows the student
         silently (the 7-day clock keeps running from the last real
         send) — no message is sent for improving. */
      if (tier < state.tier) {
        st.attendanceAlert = { tier, lastSentAt: state.lastSentAt };
        store.persist();
      }
      return;
    }
    st.attendanceAlert = { tier, lastSentAt: new Date(now).toISOString() };
    if (tier === 2) {
      notify({
        userId: st.id, userRole: 'student', type: 'low-attendance',
        title: 'URGENT — Low attendance warning',
        message: `Your overall attendance is only ${agg.percentage}% (minimum ${threshold}%). This is a critical level — please attend your upcoming lectures regularly and speak to your teacher.`,
        relatedId: st.id,
      });
    } else {
      notify({
        userId: st.id, userRole: 'student', type: 'low-attendance',
        title: 'Low attendance warning',
        message: `Your overall attendance is ${agg.percentage}% — below the ${threshold}% minimum. Please attend your upcoming lectures regularly.`,
        relatedId: st.id,
      });
    }
    store.persist();
    await sendWhatsAppAlert(st, tier, agg.percentage, threshold);
  } catch (err) {
    console.warn(`[RollSync] low-attendance alert check failed (${err.message}).`);
  }
}

/* --------------------------- Public routes -------------------------- */

/* Reset Demo Data is a development convenience only: it exists when
   no production database is configured (demo mode) or when the
   ALLOW_DEMO_RESET flag is explicitly set (GAP-013 / DP-4). The
   health response carries the same flag so the client hides the
   button exactly when the server would refuse it. */
const demoResetEnabled = () => !process.env.MONGO_URI || process.env.ALLOW_DEMO_RESET === '1';

app.get('/api/health', (req, res) => {
  /* Phase C (items 13-14): health also reports uptime, whether
     email sending is configured (boolean only — no SMTP values)
     and the per-instance error counters, so the daily health
     check and System Health can see failures honestly. */
  const mon = monitoring.status();
  res.json({
    ok: true, app: 'RollSync', date: todayStr(),
    db: store.useMongo() ? 'mongo' : 'demo',
    demoReset: demoResetEnabled(),
    demoLogins: demoLogins.demoLoginsEnabled(),
    uptimeSec: mon.uptimeSec,
    emailConfigured: mailer.isConfigured(),
    monitoring: {
      requests: mon.requests,
      errors5xx: mon.errors5xx,
      lastErrorAt: mon.lastErrorAt,
      webhookConfigured: mon.webhookConfigured,
    },
  });
});

/* App update alert (owner request 2026-12-13): the Android APK and the
   Windows desktop app check this public endpoint on launch and show an
   "Update Available" dialog when their installed version is older.
   RELEASE RULE: bump these values in the SAME push that ships a new
   APK (client/apkAsset.js) / desktop build, so installed apps alert.
   Android compares versionCode; desktop compares version (x.y.z). */
const APP_RELEASE = {
  android: {
    versionCode: 9,
    versionName: '1.0.8',
    downloadUrl: 'https://rollsync.malac.pp.ua/RollSync.apk',
  },
  androidStudent: {
    versionCode: 4,
    versionName: '1.0.3',
    downloadUrl: 'https://rollsync.malac.pp.ua/RollSync-Student.apk',
  },
  desktop: {
    version: '1.0.5',
    downloadUrl: 'https://rollsync.malac.pp.ua/RollSync-Setup.exe',
  },
  notes: 'Your mobile now binds to your account automatically on first login, and location must be ON to use the Student app. Tap Update and RollSync updates itself.',
};

app.get('/api/app/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, ...APP_RELEASE });
});

/* Every login awaits issueSession() BEFORE responding: the session
   write to the sessions collection must be durable first, otherwise
   the client's very next request can hit an instance that has never
   seen the token and bounce straight back to the login screen (the
   intermittent "login nhi ho raha" bug). Because sessions live in
   their own collection, no main-document save is involved here at
   all — nothing another instance does to the main document can
   destroy the token. */

app.post(['/api/auth/teacher-login', '/api/auth/teacher/login'], async (req, res) => {
  const refusal = entranceRefusal(req, 'teacher');
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const { teacherId, password } = req.body || {};
  const id = String(teacherId || '').trim();
  const acctKey = `acct:teacher:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  const t = db().teachers.find((x) => eqCI(x.teacherId, id));
  if (!t || !verifyPassword(password, t.password)) {
    await Promise.all([throttleFailure(req, acctKey, THROTTLE_ACCOUNT),
      auditAuth('login-failed', 'teacher', id, t ? t.name : '', 'Failed teacher login — invalid Teacher ID or password')]);
    return res.status(401).json({ ok: false, error: 'Invalid Teacher ID or password' });
  }
  if (demoLogins.demoLoginBlocked('teacher', t, password)) {
    await auditAuth('login-failed', 'teacher', id, t.name, 'Teacher login refused — demo logins switched off (ENABLE_DEMO_LOGINS=false)');
    return res.status(403).json(DEMO_LOGIN_OFF);
  }
  if (t.active === false) {
    await auditAuth('login-failed', 'teacher', id, t.name, 'Teacher login refused — account deactivated');
    return res.status(403).json({ ok: false, error: 'This teacher account has been deactivated — contact the Super Admin.' });
  }
  maybeRehash(t, 'password', password);
  t.lastLogin = new Date().toISOString();
  store.persist();
  const { password: _pw, passwordResetOtp: _otp, passwordReset: _pr, passwordResetToken: _prt, ...safe } = t;
  /* Perf (login): throttle-clear, audit append and session create
     are independent writes — one parallel batch instead of three
     sequential Atlas round trips. The session is still durable
     before the response (awaited), audit stays best-effort. */
  const [token] = await Promise.all([
    issueSession('teacher', t.teacherId, t.name),
    throttle.success(acctKey),
    auditAuth('login-success', 'teacher', t.teacherId, t.name, 'Teacher signed in'),
  ]);
  if (!token) return res.status(500).json(SESSION_CREATE_FAILED);
  return respondWithSession(req, res, { teacher: safe }, token);
});

/* Admin login (Phase 8, Part 2): authenticates against the ADMINS
   LIST by loginId — the root Super Admin and every HOD the Super
   Admin created. The session role stays 'admin' (full college-wide
   rights); the RECORD's role ('superadmin' | 'hod') is what the
   response returns and what requireSuperAdmin checks. A deactivated
   account is refused only AFTER the password verifies — a wrong
   password always gets the same generic 401, so the response never
   reveals whether a loginId exists or what state it is in. */
app.post(['/api/auth/admin-login', '/api/auth/admin/login'], async (req, res) => {
  const refusal = entranceRefusal(req, 'admin');
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const { adminId, password } = req.body || {};
  const id = String(adminId || '').trim();
  const acctKey = `acct:admin:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  const a = adminByLoginId(id);
  const roleName = a && a.role === 'hod' ? 'HOD' : 'Super Admin';
  if (!a || !verifyPassword(password, a.password)) {
    await Promise.all([throttleFailure(req, acctKey, THROTTLE_ACCOUNT),
      auditAuth('login-failed', 'admin', id, a ? a.name : '', 'Failed admin login — invalid ID or password')]);
    return res.status(401).json({ ok: false, error: 'Invalid Super Admin ID or password' });
  }
  if (demoLogins.demoLoginBlocked('admin', a, password)) {
    await auditAuth('login-failed', 'admin', id, a.name, `${roleName} login refused — demo logins switched off (ENABLE_DEMO_LOGINS=false)`);
    return res.status(403).json(DEMO_LOGIN_OFF);
  }
  if (a.active === false) {
    await auditAuth('login-failed', 'admin', id, a.name, `${roleName} login refused — account deactivated`);
    return res.status(403).json({ ok: false, error: 'This admin account has been deactivated — contact the Super Admin.' });
  }
  /* Phase 2 security (DP-B): opt-in email-OTP MFA for Super Admin /
     HOD (owner 2026-12-11: no authenticator app). The password
     alone never opens an MFA-enabled account: with no code
     presented the server emails a fresh 6-digit OTP (resend
     cooldown applies) and answers mfaRequired; the caller then
     presents it (or a single-use recovery code) as `mfaCode`.
     Asking for the code is not a failure; presenting a WRONG code
     counts toward the same account+IP throttle as a wrong password
     and is audit-logged. Accounts without MFA enabled (including
     every demo account) sign in exactly as before — MFA is never
     forced. A legacy authenticator-app enrolment is migrated off
     here (never a lockout). */
  maybeRehash(a, 'password', password);
  if (migrateLegacyMfa(a)) {
    store.persist();
    await auditAuth('mfa-legacy-disabled', 'admin', a.id, a.name, `${roleName} authenticator-app MFA switched off (email OTP is the MFA method now) — enrol email OTP in Settings`);
  }
  if (a.mfaEnabled === true) {
    const mfaCode = String((req.body && req.body.mfaCode) || '').trim();
    if (!mfaCode) {
      try {
        const issued = await issueMfaOtp(a, 'login');
        await store.saveNow();
        await auditAuth('mfa-otp-sent', 'admin', a.id, a.name, issued.sent
          ? `${roleName} login OTP emailed to ${issued.maskedEmail}`
          : `${roleName} login OTP resend held by cooldown (${issued.cooldownSeconds}s)`);
        return res.status(401).json({
          ok: false, mfaRequired: true, otpSent: issued.sent,
          maskedEmail: issued.maskedEmail, resendAfterSeconds: issued.cooldownSeconds,
          error: issued.sent
            ? `We emailed a 6-digit OTP code to ${issued.maskedEmail} — enter it to finish signing in.`
            : `An OTP code was already emailed to ${issued.maskedEmail} — enter it, or wait ${issued.cooldownSeconds} seconds to resend.`,
        });
      } catch (err) {
        /* Email unavailable must not become a silent bypass: the
           account stays MFA-gated and a recovery code still works. */
        await auditAuth('mfa-failed', 'admin', a.id, a.name, `${roleName} login OTP could not be emailed (${err && err.code === 'MAIL_NOT_CONFIGURED' ? 'email setup pending' : 'SMTP error'})`);
        return res.status(401).json({
          ok: false, mfaRequired: true, otpSent: false,
          maskedEmail: mfa.maskEmail(a.mfaEmail || a.email),
          error: 'The OTP email could not be sent right now — enter one of your recovery codes, or try again shortly.',
        });
      }
    }
    const verdict = verifyMfaCode(a, mfaCode, 'login');
    if (!verdict.ok) {
      store.persist();
      await Promise.all([throttleFailure(req, acctKey, THROTTLE_ACCOUNT),
        auditAuth('mfa-failed', 'admin', a.id, a.name, `${roleName} login refused — invalid or expired email OTP`)]);
      return res.status(401).json({
        ok: false, mfaRequired: true,
        maskedEmail: mfa.maskEmail(a.mfaEmail || a.email),
        error: 'That code is not correct or has expired — check your email and try again, or resend a new code.',
      });
    }
    if (verdict.recovery) {
      await auditAuth('mfa-recovery-used', 'admin', a.id, a.name, `${roleName} signed in with a recovery code (${(a.mfaRecoveryHashes || []).length} recovery code(s) left)`);
    }
    store.persist();
  }
  a.lastLogin = new Date().toISOString();
  store.persist();
  const [token] = await Promise.all([
    issueSession('admin', a.id, a.name),
    throttle.success(acctKey),
    auditAuth('login-success', 'admin', a.id, a.name, `${roleName} signed in`),
  ]);
  if (!token) return res.status(500).json(SESSION_CREATE_FAILED);
  return respondWithSession(req, res, { admin: safeAdmin(a) }, token);
});

/* Student login (Phase 2, GAP-001): College Roll No + PASSWORD. The
   old roll+GC-roll login is gone — the GC Roll is used exactly once,
   as the identity proof in first-time activation below, and never as
   a standing credential. The QR code is never a credential anywhere. */
app.post(['/api/auth/student-login', '/api/auth/student/login'], async (req, res) => {
  const refusal = entranceRefusal(req, 'student');
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const { collegeRoll, password } = req.body || {};
  const roll = String(collegeRoll || '').trim();
  const acctKey = `acct:student:${roll}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_STUDENT))) return;
  const s = studentByRoll(roll);
  if (!s) {
    await Promise.all([throttleFailure(req, acctKey, THROTTLE_STUDENT),
      auditAuth('login-failed', 'student', roll, '', 'Failed student login — College Roll No. not found')]);
    return res.status(401).json({ ok: false, error: 'Invalid College Roll No. or password' });
  }
  /* B11: password first. A wrong password is always the generic 401
     (and throttled) — account state is revealed only after the
     password proves. */
  if (!s.passwordHash || !verifyPassword(password, s.passwordHash)) {
    await Promise.all([throttleFailure(req, acctKey, THROTTLE_STUDENT),
      auditAuth('login-failed', 'student', roll, s.name, 'Failed student login — invalid password')]);
    return res.status(401).json({ ok: false, error: 'Invalid College Roll No. or password' });
  }
  if (!isActive(s)) {
    await auditAuth('login-failed', 'student', roll, s.name, 'Student login refused — account deactivated');
    return res.status(403).json({ ok: false, error: 'This student account has been deactivated — contact the college office or the Super Admin.' });
  }
  if (s.authStatus !== 'active') {
    await auditAuth('login-failed', 'student', roll, s.name, 'Student login refused — account not activated yet');
    return res.status(401).json({ ok: false, error: 'This account is not activated yet — use "First time? Activate your account" with your GC Roll No., or ask your teacher for a reset code, or use Forgot Password with your registered email.' });
  }
  if (demoLogins.demoLoginBlocked('student', s, password)) {
    await auditAuth('login-failed', 'student', roll, s.name, 'Student login refused — demo logins switched off (ENABLE_DEMO_LOGINS=false)');
    return res.status(403).json(DEMO_LOGIN_OFF);
  }
  const boundRefusal = await boundMobileRefusal(req, s);
  if (boundRefusal) return res.status(boundRefusal.status).json(boundRefusal.body);
  maybeRehash(s, 'passwordHash', password);
  const [token] = await Promise.all([
    issueSession('student', s.id, s.name),
    throttle.success(acctKey),
    auditAuth('login-success', 'student', roll, s.name, 'Student signed in'),
  ]);
  if (!token) return res.status(500).json(SESSION_CREATE_FAILED);
  return respondWithSession(req, res, { student: safeStudent(s) }, token);
});

/* First-time activation: the student proves who he is with College
   Roll No + GC Roll No (the pair printed on his college record) and
   sets his own password. One-time by construction — once a password
   exists, this endpoint refuses and the reset flow is the way back.
   Successful activation signs the student in immediately. */
app.post(['/api/auth/student-activate', '/api/auth/student/activate'], async (req, res) => {
  const refusal = entranceRefusal(req, 'student');
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const { collegeRoll, gcRoll, newPassword } = req.body || {};
  const roll = String(collegeRoll || '').trim();
  const acctKey = `acct:activate:${roll}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_STUDENT))) return;
  const s = studentByRoll(roll);
  /* GC Roll optional (owner 2026-12-14): a student whose GC Roll
     has not been issued yet CANNOT activate with an empty GC Roll
     (that would match every such account). He activates with a
     staff-issued reset code or the registered-email OTP instead. */
  if (s && !gcRollValue(s.gcRoll)) {
    await throttleFailure(req, acctKey, THROTTLE_STUDENT);
    return res.status(400).json({ ok: false, error: 'Your GC Roll No. has not been added yet — ask your teacher or the Super Admin for a reset code, or use Forgot Password with your registered email to set your password.' });
  }
  if (!s || !eqCI(gcRollValue(s.gcRoll), gcRollValue(gcRoll)) || !gcRollValue(gcRoll)) {
    await throttleFailure(req, acctKey, THROTTLE_STUDENT);
    return res.status(401).json({ ok: false, error: 'Student not found — check both roll numbers' });
  }
  if (!isActive(s)) {
    return res.status(403).json({ ok: false, error: 'This student account has been deactivated — contact the college office or the Super Admin.' });
  }
  if (s.passwordHash && s.authStatus === 'active' && !s.mustChangePassword) {
    return res.status(400).json({ ok: false, error: 'This account is already activated — log in with your password, or use Forgot Password with a reset code from your teacher.' });
  }
  const pwErr = studentPasswordError(newPassword);
  if (pwErr) return res.status(400).json({ ok: false, error: pwErr });
  const boundRefusal = await boundMobileRefusal(req, s);
  if (boundRefusal) return res.status(boundRefusal.status).json(boundRefusal.body);
  s.passwordHash = hashPassword(newPassword);
  s.authStatus = 'active';
  s.mustChangePassword = false;
  s.activatedAt = new Date().toISOString();
  delete s.resetCodeHash; delete s.resetCodeExpiresAt;
  store.persist();
  await store.saveNow();
  await addAudit({
    type: 'student-activation', actorRole: 'student', actorId: s.id, actorName: s.name,
    studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll,
    reason: 'Student activated his login (College Roll + GC Roll proof) and set a password',
  });
  store.persist();
  await throttle.success(acctKey);
  const token = await issueSession('student', s.id, s.name);
  if (!token) return res.status(500).json(SESSION_CREATE_FAILED);
  return respondWithSession(req, res, { student: safeStudent(s) }, token);
});

/* Password reset with a staff-issued one-time code (DP-3): a teacher
   (for his assigned students) or the Super Admin generates the code in
   the portal; the student enters College Roll + code + new password
   here. The code is single-use, expires after 30 minutes, and using
   it revokes every existing session of that student. */
app.post(['/api/auth/student-reset-password', '/api/auth/student/reset-password'], async (req, res) => {
  const { collegeRoll, code, newPassword } = req.body || {};
  const roll = String(collegeRoll || '').trim();
  const acctKey = `acct:reset:${roll}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_STUDENT))) return;
  const fail = async (status, error) => { await throttleFailure(req, acctKey, THROTTLE_STUDENT); return res.status(status).json({ ok: false, error }); };
  const s = studentByRoll(roll);
  if (!s) return fail(401, 'Invalid College Roll No. or reset code');
  if (!isActive(s)) return res.status(403).json({ ok: false, error: 'This student account has been deactivated — contact the college office or the Super Admin.' });
  if (!s.resetCodeHash || !s.resetCodeExpiresAt) return fail(400, 'No reset code is active for this account — ask your teacher or the Super Admin to issue one.');
  if (new Date(s.resetCodeExpiresAt).getTime() <= Date.now()) {
    delete s.resetCodeHash; delete s.resetCodeExpiresAt; store.persist();
    return fail(400, 'This reset code has expired — ask your teacher or the Super Admin to issue a new one.');
  }
  if (!code || !verifyPassword(String(code).trim(), s.resetCodeHash)) return fail(401, 'Invalid College Roll No. or reset code');
  const pwErr = studentPasswordError(newPassword);
  if (pwErr) return res.status(400).json({ ok: false, error: pwErr });
  s.passwordHash = hashPassword(newPassword);
  s.authStatus = 'active';
  s.mustChangePassword = false;
  delete s.resetCodeHash; delete s.resetCodeExpiresAt;
  store.persist();
  await sessions.removeForUser('student', s.id);
  await store.saveNow();
  await addAudit({
    type: 'student-password-reset', actorRole: 'student', actorId: s.id, actorName: s.name,
    studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll,
    reason: 'Password reset with a staff-issued one-time code; all sessions revoked',
  });
  store.persist();
  await throttle.success(acctKey);
  res.json({ ok: true, message: 'Password updated — log in with your new password.' });
});

/* HOD forgot-password (Phase 8, Part 2 Addendum 1) — mirrors the
   owner's standing rule from his other system: a staff password is
   NEVER reset on request alone; the Super Admin must approve first.
   Step 1 (this route): an admin enters his loginId and a PENDING
   request is recorded for the Super Admin, who is notified in-app.
   The response is IDENTICAL whether the loginId is unknown, belongs
   to the root Super Admin (excluded from this flow by design — its
   recovery stays out-of-band with the owner), is deactivated, or
   already has a pending request: nothing here enumerates accounts.
   Every submission counts toward the account + IP throttle, like
   every other credential endpoint. */
app.post(['/api/auth/admin-reset-request', '/api/auth/admin/reset-request'], async (req, res) => {
  const { loginId } = req.body || {};
  const id = String(loginId || '').trim();
  const acctKey = `acct:admin-reset-req:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  await throttleFailure(req, acctKey, THROTTLE_ACCOUNT);
  const a = adminByLoginId(id);
  if (a && a.role !== 'superadmin' && a.active !== false) {
    if (!Array.isArray(db().adminResetRequests)) db().adminResetRequests = [];
    const alreadyPending = db().adminResetRequests.some((r) => r.adminId === a.id && r.status === 'pending');
    if (!alreadyPending) {
      if (!db().counters) db().counters = {};
      db().counters.adminResetRequest = (db().counters.adminResetRequest || 0) + 1;
      const entry = {
        id: `ARR-${db().counters.adminResetRequest}`,
        loginId: a.loginId || a.id, adminId: a.id, name: a.name,
        status: 'pending', requestedAt: new Date().toISOString(), decidedAt: null, decidedBy: null,
      };
      db().adminResetRequests.push(entry);
      store.persist();
      await store.saveNow();
      await auditAuth('admin-reset-request', 'admin', entry.loginId, a.name, `Password reset requested for HOD ${a.name} (${entry.loginId}) — awaiting Super Admin approval`);
      notifySuperAdmins({
        type: 'admin-reset-request',
        title: 'HOD password reset request',
        message: `${a.name} (${entry.loginId}) has requested a password reset. Approve or reject it in the HODs section — approving shows you a one-time code to hand over.`,
        relatedId: entry.id,
      });
    }
  }
  res.json({ ok: true, message: 'Request received. If this login ID belongs to an HOD account, the Super Admin has been asked to approve it — he will give you a one-time reset code once approved.' });
});

/* HOD forgot-password by EMAIL OTP (owner 2026-12-14: "password
   reset k liye email otp aay" — "hod k liye"). HOD ONLY: the Super
   Admin, teachers and students keep their existing flows. A 6-digit
   OTP is emailed to the address on the HOD's record (the email the
   Super Admin saved, or his MFA email), stored only as a scrypt
   hash in a.passwordResetOtp = { hash, expiresAt, sentAt, attempts },
   valid 10 minutes, single-use, 5 wrong attempts kill it, 60-second
   resend cooldown, and every submission counts toward the account +
   IP throttle — the same machinery as the MFA email OTP.
   The Super Admin approval flow above stays as the FALLBACK (no
   email on record, or email unavailable): it is not removed.
   Responses never enumerate accounts: unknown loginId, the root
   account, a deactivated HOD and an HOD with no email all get the
   same conditional message. The ONE honest exception is global:
   when SMTP is not configured at all, the endpoint says so plainly
   (503, emailSetupPending) so the HOD uses the approval fallback
   instead of waiting for an email that cannot be sent. */
app.post(['/api/auth/admin-reset-otp-request', '/api/auth/admin/reset-otp-request'], async (req, res) => {
  const { loginId } = req.body || {};
  const id = String(loginId || '').trim();
  const acctKey = `acct:admin-reset-otp-req:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  await throttleFailure(req, acctKey, THROTTLE_ACCOUNT);
  if (!mailer.isConfigured()) {
    return res.status(503).json({
      ok: false, emailSetupPending: true,
      error: 'Email OTP is not available yet — email setup is pending on the server. Use "Request Super Admin approval" below instead.',
    });
  }
  const generic = {
    ok: true,
    message: 'If this login ID belongs to an HOD account with an email address on record, a 6-digit OTP code has been emailed to that address. It works once and expires in 5 minutes. If the email does not arrive, use "Request Super Admin approval" below.',
  };
  const a = adminByLoginId(id);
  const email = a ? String(a.email || a.mfaEmail || '').trim() : '';
  if (!a || a.role !== 'hod' || a.active === false || !mfa.isValidEmail(email)) {
    return res.json(generic);
  }
  /* Owner 2026-12-14: OTP goes ONLY to the registered email on
     record — never an address typed at reset time — and the UI
     shows that registered address masked. */
  const masked = mfa.maskEmail(email);
  const sentMessage = {
    ok: true, maskedEmail: masked,
    message: `A 6-digit OTP code has been emailed to your registered email ${masked}. It works once and expires in 5 minutes. If the email does not arrive, use "Request Super Admin approval" below.`,
  };
  const now = Date.now();
  const live = a.passwordResetOtp;
  if (live && new Date(live.expiresAt).getTime() > now
    && now - new Date(live.sentAt).getTime() < mfa.OTP_RESEND_COOLDOWN_MS) {
    await auditAuth('admin-reset-otp-request', 'admin', a.loginId || a.id, a.name, 'HOD password-reset OTP resend held by cooldown (earlier code still valid)');
    return res.json(sentMessage);
  }
  const code = mfa.generateOtp();
  try {
    const mail = passwordReset.resetOtpEmail({ name: a.name, code });
    await mailer.sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html });
  } catch (err) {
    /* Never fake a send: no OTP is stored, the failure is audited,
       and the conditional message already points at the approval
       fallback. The exact SMTP error stays server-side. */
    await auditAuth('admin-reset-otp-failed', 'admin', a.loginId || a.id, a.name, `HOD password-reset OTP could not be emailed (${err && err.code === 'MAIL_NOT_CONFIGURED' ? 'email setup pending' : 'SMTP error'}) — Super Admin approval fallback remains`);
    return res.json(generic);
  }
  a.passwordResetOtp = {
    hash: mfa.hashOtp(code),
    expiresAt: new Date(now + passwordReset.RESET_OTP_TTL_MS).toISOString(),
    sentAt: new Date(now).toISOString(),
    attempts: 0,
  };
  store.persist();
  await store.saveNow();
  await auditAuth('admin-reset-otp-sent', 'admin', a.loginId || a.id, a.name, `HOD password-reset OTP emailed to ${masked}`);
  store.persist();
  return res.json(sentMessage);
});

/* Step 3 (approval itself is a Super-Admin route further below):
   the HOD redeems the one-time code the Super Admin handed him —
   or the email OTP from the route above; both are accepted here.
   The code is the same machinery as the student codes — scrypt hash
   at rest, 30-minute expiry, single use — and redeeming it sets the
   new password, clears mustChangePassword and revokes EVERY session
   of that admin. Failures are generic: unknown loginId, the root
   account and a wrong code are indistinguishable. */
app.post(['/api/auth/admin-reset-redeem', '/api/auth/admin/reset-redeem'], async (req, res) => {
  const { loginId, code, newPassword } = req.body || {};
  const id = String(loginId || '').trim();
  const acctKey = `acct:admin-reset:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  const fail = async (status, error) => { await throttleFailure(req, acctKey, THROTTLE_ACCOUNT); return res.status(status).json({ ok: false, error }); };
  const a = adminByLoginId(id);
  if (!a || a.role === 'superadmin') return fail(401, 'Invalid login ID or reset code');
  if (a.active === false) return res.status(403).json({ ok: false, error: 'This admin account has been deactivated — contact the Super Admin.' });
  /* Phase 2 security (DP-H): a reset staff password must meet the
     staff policy (8+ with a letter and a number). Checked BEFORE
     the code so a weak password never burns an OTP attempt. */
  const pwErr = staffPasswordError(newPassword);
  if (pwErr) return res.status(400).json({ ok: false, error: pwErr });
  const presented = String(code || '').trim();
  const now = Date.now();
  /* Two one-time codes are accepted, either one resets: the email
     OTP (owner 2026-12-14, 10 minutes, attempt-limited) and the
     Super-Admin-approved code (30 minutes, the fallback). Expired
     material is cleared on sight; a wrong guess counts against the
     live OTP's attempt limit and the account/IP throttle. */
  let via = null;
  const otp = a.passwordResetOtp;
  if (otp && new Date(otp.expiresAt).getTime() <= now) {
    delete a.passwordResetOtp; store.persist();
  } else if (otp && mfa.verifyOtp(presented, otp.hash)) {
    via = 'email OTP';
  }
  if (!via && a.resetCodeHash && a.resetCodeExpiresAt
    && new Date(a.resetCodeExpiresAt).getTime() > now
    && presented && verifyPassword(presented, a.resetCodeHash)) {
    via = 'Super-Admin-approved one-time code';
  }
  if (!via) {
    if (a.passwordResetOtp) {
      a.passwordResetOtp.attempts = (a.passwordResetOtp.attempts || 0) + 1;
      if (a.passwordResetOtp.attempts >= mfa.OTP_MAX_ATTEMPTS) delete a.passwordResetOtp;
      store.persist();
    }
    if (a.resetCodeHash && a.resetCodeExpiresAt && new Date(a.resetCodeExpiresAt).getTime() <= now) {
      delete a.resetCodeHash; delete a.resetCodeExpiresAt; store.persist();
      return fail(400, 'This reset code has expired — request a new one from the login screen.');
    }
    if (!otp && !a.resetCodeHash) {
      return fail(400, 'No reset code is active for this account — request an email OTP, or ask the Super Admin to approve a reset request.');
    }
    return fail(401, 'Invalid login ID or reset code');
  }
  a.password = hashPassword(newPassword);
  delete a.resetCodeHash; delete a.resetCodeExpiresAt;
  delete a.passwordResetOtp;
  a.mustChangePassword = false;
  const approved = (db().adminResetRequests || []).find((r) => r.adminId === a.id && r.status === 'approved');
  if (approved) approved.status = 'redeemed';
  store.persist();
  await sessions.removeForUser('admin', a.id);
  await store.saveNow();
  await auditAuth('admin-reset-redeemed', 'admin', a.loginId || a.id, a.name, `HOD password reset with the ${via}; all sessions revoked`);
  store.persist();
  await throttle.success(acctKey);
  res.json({ ok: true, message: 'Password updated — log in with your new password.' });
});

/* Teacher forgot-password by EMAIL OTP (owner 2026-12-14: "teacher
   bhool jay password to" — same email-OTP reset as the HOD). A
   6-digit OTP is emailed to the address on the teacher's record,
   scrypt-hashed at rest in t.passwordResetOtp, 10 minutes,
   single-use, 5-attempt limit, 60-second resend cooldown,
   account+IP throttle. Fallback when there is no email on record
   (or email unavailable): the Super Admin resets the teacher's
   password from Teacher Management, exactly as before.
   Responses never enumerate accounts; SMTP-unconfigured is the one
   honest global exception (503, emailSetupPending). */
app.post(['/api/auth/teacher-reset-otp-request', '/api/auth/teacher/reset-otp-request'], async (req, res) => {
  const { teacherId } = req.body || {};
  const id = String(teacherId || '').trim();
  const acctKey = `acct:teacher-reset-otp-req:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  await throttleFailure(req, acctKey, THROTTLE_ACCOUNT);
  if (!mailer.isConfigured()) {
    return res.status(503).json({
      ok: false, emailSetupPending: true,
      error: 'Email OTP is not available yet — email setup is pending on the server. Ask the Super Admin to reset your password.',
    });
  }
  const generic = {
    ok: true,
    message: 'If this Teacher ID belongs to a teacher account with an email address on record, a 6-digit OTP code has been emailed to that address. It works once and expires in 5 minutes. If the email does not arrive, ask the Super Admin to reset your password.',
  };
  const t = db().teachers.find((x) => x.teacherId === id);
  const email = t ? String(t.email || '').trim() : '';
  if (!t || t.active === false || !mfa.isValidEmail(email)) {
    return res.json(generic);
  }
  const masked = mfa.maskEmail(email);
  const sentMessage = {
    ok: true, maskedEmail: masked,
    message: `A 6-digit OTP code has been emailed to your registered email ${masked}. It works once and expires in 5 minutes. If the email does not arrive, ask the Super Admin to reset your password.`,
  };
  const now = Date.now();
  const live = t.passwordResetOtp;
  if (live && new Date(live.expiresAt).getTime() > now
    && now - new Date(live.sentAt).getTime() < mfa.OTP_RESEND_COOLDOWN_MS) {
    await auditAuth('teacher-reset-otp-request', 'teacher', t.teacherId, t.name, 'Teacher password-reset OTP resend held by cooldown (earlier code still valid)');
    return res.json(sentMessage);
  }
  const code = mfa.generateOtp();
  try {
    const mail = passwordReset.resetOtpEmail({ name: t.name, code });
    await mailer.sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html });
  } catch (err) {
    await auditAuth('teacher-reset-otp-failed', 'teacher', t.teacherId, t.name, `Teacher password-reset OTP could not be emailed (${err && err.code === 'MAIL_NOT_CONFIGURED' ? 'email setup pending' : 'SMTP error'}) — Super Admin reset fallback remains`);
    return res.json(generic);
  }
  t.passwordResetOtp = {
    hash: mfa.hashOtp(code),
    expiresAt: new Date(now + passwordReset.RESET_OTP_TTL_MS).toISOString(),
    sentAt: new Date(now).toISOString(),
    attempts: 0,
  };
  store.persist();
  await store.saveNow();
  await auditAuth('teacher-reset-otp-sent', 'teacher', t.teacherId, t.name, `Teacher password-reset OTP emailed to ${masked}`);
  store.persist();
  return res.json(sentMessage);
});

/* Teacher redeems the email OTP: staff password policy, single use,
   attempt limit, every existing session revoked. */
app.post(['/api/auth/teacher-reset-redeem', '/api/auth/teacher/reset-redeem'], async (req, res) => {
  const { teacherId, code, newPassword } = req.body || {};
  const id = String(teacherId || '').trim();
  const acctKey = `acct:teacher-reset:${id}`;
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  const fail = async (status, error) => { await throttleFailure(req, acctKey, THROTTLE_ACCOUNT); return res.status(status).json({ ok: false, error }); };
  const t = db().teachers.find((x) => x.teacherId === id);
  if (!t) return fail(401, 'Invalid Teacher ID or reset code');
  if (t.active === false) return res.status(403).json({ ok: false, error: 'This teacher account has been deactivated — contact the Super Admin.' });
  const pwErr = staffPasswordError(newPassword);
  if (pwErr) return res.status(400).json({ ok: false, error: pwErr });
  const otp = t.passwordResetOtp;
  if (!otp) return fail(400, 'No reset code is active for this account — request an email OTP from the login screen, or ask the Super Admin to reset your password.');
  if (new Date(otp.expiresAt).getTime() <= Date.now()) {
    delete t.passwordResetOtp; store.persist();
    return fail(400, 'This reset code has expired — request a new one from the login screen.');
  }
  if (!mfa.verifyOtp(String(code || '').trim(), otp.hash)) {
    otp.attempts = (otp.attempts || 0) + 1;
    if (otp.attempts >= mfa.OTP_MAX_ATTEMPTS) delete t.passwordResetOtp;
    store.persist();
    return fail(401, 'Invalid Teacher ID or reset code');
  }
  t.password = hashPassword(newPassword);
  delete t.passwordResetOtp;
  t.mustChangePassword = false;
  store.persist();
  await sessions.removeForUser('teacher', t.teacherId);
  await store.saveNow();
  await auditAuth('teacher-reset-redeemed', 'teacher', t.teacherId, t.name, 'Teacher password reset with the email OTP; all sessions revoked');
  store.persist();
  await throttle.success(acctKey);
  res.json({ ok: true, message: 'Password updated — log in with your new password.' });
});

/* Unified Forgot Password (owner spec 2026-12-14): ONE common
   workflow for Admin (Super Admin + HOD), Teacher and Student —
   supersedes the HOD/Teacher-only scope above; those routes and
   the staff-issued code / Super Admin approval fallbacks stay.
   Step 1 request: registered email → 6-digit OTP emailed ONLY to
   that registered address, 5 minutes, single-use, scrypt-hashed
   in record.passwordReset, resend cooldown, account+IP throttle,
   generic confirmation (no account enumeration; SMTP-unconfigured
   is the one honest global 503). Step 2 verify: OTP checked with
   attempt limit, consumed, and exchanged for a single-use reset
   token (SHA-256 hash in record.passwordResetToken, 5 minutes).
   Step 3 reset: strong-password policy + match + token, then the
   password is set (scrypt), every session revoked, OTP/token
   invalidated, confirmation email sent, all audit-logged. An OTP
   or token is bound to the account(s) owning that registered
   email — it can never reset a different account. */
/* Gap analysis: one registered email = one account, across roles.
   Duplicate emails made forgot-password reset only the first match. */
/* GC Roll is OPTIONAL at registration (owner 2026-12-14: new
   students receive their GC Roll later). Empty is stored as '';
   when present it must be a clean roll value and unique. */
function gcRollValue(raw) { return String(raw ?? '').trim(); }
function gcRollError(v) {
  if (!v) return null;
  if (!/^[0-9A-Za-z-]{1,20}$/.test(v)) return 'GC Roll No. may contain only letters, numbers and hyphens.';
  return null;
}
function gcRollTaken(v, exceptId = null) {
  return !!v && db().students.some((x) => x.id !== exceptId && eqCI(gcRollValue(x.gcRoll), v));
}
function emailTakenByAnother(email, except = {}) {
  const norm = String(email || '').trim().toLowerCase();
  if (!norm) return false;
  const hit = (list, kind) => (list || []).some((r) => (String(r.email || '').trim().toLowerCase() === norm
    || String(r.mfaEmail || '').trim().toLowerCase() === norm)
    && !(except.kind === kind && except.id === (r.id || r.teacherId)));
  return hit(db().admins, 'admin') || hit(db().teachers, 'teacher') || hit(db().students, 'student');
}

function resetAccountsByEmail(email) {
  const norm = String(email || '').trim().toLowerCase();
  if (!mfa.isValidEmail(norm)) return [];
  const out = [];
  for (const a of db().admins || []) {
    const e = String(a.email || a.mfaEmail || '').trim().toLowerCase();
    /* B11: the Super Admin is never reset by email OTP. */
    if (e === norm && a.active !== false && a.role !== 'superadmin') {
      out.push({ role: 'admin', record: a, sessionId: a.id, auditId: a.loginId || a.id, name: a.name });
    }
  }
  for (const t of db().teachers || []) {
    if (String(t.email || '').trim().toLowerCase() === norm && t.active !== false) {
      out.push({ role: 'teacher', record: t, sessionId: t.teacherId, auditId: t.teacherId, name: t.name });
    }
  }
  for (const s of db().students || []) {
    if (String(s.email || '').trim().toLowerCase() === norm && isActive(s)
      && s.passwordHash && s.authStatus === 'active') {
      out.push({ role: 'student', record: s, sessionId: s.id, auditId: s.collegeRoll, name: s.name });
    }
  }
  return out;
}
const resetAcctKey = (email) => `acct:forgot-password:${crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex').slice(0, 24)}`;
const FORGOT_GENERIC = 'If this email address is registered, a 6-digit OTP has been sent to it. It works once and expires in 5 minutes.';

app.post('/api/auth/forgot-password/request', async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const acctKey = resetAcctKey(email);
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  await throttleFailure(req, acctKey, THROTTLE_ACCOUNT);
  if (!mailer.isConfigured()) {
    return res.status(503).json({
      ok: false, emailSetupPending: true,
      error: 'Password reset by email is not available yet — email setup is pending on the server. Contact the Admin (Super Admin / college office) for assisted account recovery.',
    });
  }
  const generic = {
    ok: true, message: FORGOT_GENERIC,
    expiresInSeconds: passwordReset.RESET_OTP_TTL_MS / 1000,
    resendAfterSeconds: passwordReset.RESET_RESEND_COOLDOWN_MS / 1000,
  };
  const matches = resetAccountsByEmail(email);
  const masked = mfa.maskEmail(email);
  if (matches.length > 1) {
    /* B11: one email = one account. A legacy duplicate never gets the
       same OTP copied onto several records. */
    await auditAuth('password-reset-failed', 'system', masked, '', 'Forgot Password refused — email matches multiple accounts (one-email-one-account); no OTP sent');
    return res.json(generic);
  }
  if (!matches.length) {
    await auditAuth('password-reset-requested', 'system', masked, '', 'Forgot Password OTP requested for an unregistered email — generic reply, no email sent');
    return res.json(generic);
  }
  const now = Date.now();
  const cooling = matches.some((m) => m.record.passwordReset
    && new Date(m.record.passwordReset.expiresAt).getTime() > now
    && now - new Date(m.record.passwordReset.sentAt).getTime() < passwordReset.RESET_RESEND_COOLDOWN_MS);
  if (cooling) {
    await auditAuth('password-reset-requested', matches[0].role, matches[0].auditId, matches[0].name, `Forgot Password OTP resend held by cooldown for ${masked} (earlier code still valid)`);
    return res.json(generic);
  }
  const code = passwordReset.generateOtp();
  const mail = passwordReset.resetOtpEmail({ name: matches[0].name, code });
  try {
    await mailer.sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html });
  } catch (err) {
    await auditAuth('password-reset-failed', matches[0].role, matches[0].auditId, matches[0].name, `Forgot Password OTP could not be emailed to ${masked} (${err && err.code === 'MAIL_NOT_CONFIGURED' ? 'email setup pending' : 'SMTP error'}) — assisted recovery fallback remains`);
    return res.json(generic);
  }
  const slot = {
    hash: passwordReset.hashOtp(code),
    expiresAt: new Date(now + passwordReset.RESET_OTP_TTL_MS).toISOString(),
    sentAt: new Date(now).toISOString(),
    attempts: 0,
  };
  for (const m of matches) {
    m.record.passwordReset = { ...slot };
    delete m.record.passwordResetToken;
  }
  store.persist();
  await store.saveNow();
  for (const m of matches) {
    await auditAuth('password-reset-otp-sent', m.role, m.auditId, m.name, `Forgot Password OTP emailed to registered email ${masked}`);
  }
  store.persist();
  return res.json(generic);
});

app.post('/api/auth/forgot-password/verify', async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const otp = String((req.body || {}).otp || '').trim();
  const acctKey = resetAcctKey(email);
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  const fail = async (status, error) => { await throttleFailure(req, acctKey, THROTTLE_ACCOUNT); return res.status(status).json({ ok: false, error }); };
  const matches = resetAccountsByEmail(email).filter((m) => m.record.passwordReset);
  if (!matches.length) return fail(401, 'Invalid or expired OTP code — request a new code and try again.');
  const now = Date.now();
  const live = matches.filter((m) => new Date(m.record.passwordReset.expiresAt).getTime() > now);
  if (!live.length) {
    for (const m of matches) delete m.record.passwordReset;
    store.persist();
    return fail(400, 'This OTP code has expired — request a new code and try again.');
  }
  const hit = live.find((m) => passwordReset.verifyOtp(otp, m.record.passwordReset.hash));
  if (!hit) {
    for (const m of live) {
      m.record.passwordReset.attempts = (m.record.passwordReset.attempts || 0) + 1;
      if (m.record.passwordReset.attempts >= passwordReset.RESET_MAX_ATTEMPTS) delete m.record.passwordReset;
    }
    store.persist();
    await auditAuth('password-reset-failed', live[0].role, live[0].auditId, live[0].name, 'Forgot Password OTP verification failed (invalid code)');
    return fail(401, 'Invalid or expired OTP code — check the code and try again.');
  }
  const token = passwordReset.generateResetToken();
  for (const m of matches) delete m.record.passwordReset;
  hit.record.passwordResetToken = {
    hash: passwordReset.hashResetToken(token),
    expiresAt: new Date(now + passwordReset.RESET_TOKEN_TTL_MS).toISOString(),
    attempts: 0,
  };
  store.persist();
  await store.saveNow();
  await auditAuth('password-reset-otp-verified', hit.role, hit.auditId, hit.name, 'Forgot Password OTP verified; reset token issued');
  store.persist();
  return res.json({
    ok: true, resetToken: token,
    expiresInSeconds: passwordReset.RESET_TOKEN_TTL_MS / 1000,
    message: 'OTP verified — set your new password.',
  });
});

app.post('/api/auth/forgot-password/reset', async (req, res) => {
  const { resetToken, newPassword, confirmPassword } = req.body || {};
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const acctKey = resetAcctKey(email);
  if (!(await throttleGate(req, res, acctKey, THROTTLE_ACCOUNT))) return;
  const fail = async (status, error, extra = {}) => { await throttleFailure(req, acctKey, THROTTLE_ACCOUNT); return res.status(status).json({ ok: false, error, ...extra }); };
  if (newPassword !== confirmPassword) return res.status(400).json({ ok: false, error: 'The two passwords do not match.' });
  const pwErr = passwordReset.resetPasswordError(newPassword);
  if (pwErr) return res.status(400).json({ ok: false, error: pwErr });
  const matches = resetAccountsByEmail(email).filter((m) => m.record.passwordResetToken);
  const now = Date.now();
  const live = matches.filter((m) => new Date(m.record.passwordResetToken.expiresAt).getTime() > now);
  if (!live.length) {
    for (const m of matches) delete m.record.passwordResetToken;
    store.persist();
    return fail(400, 'This password reset session has expired — start again from Forgot Password.', { restart: true });
  }
  const hit = live.find((m) => passwordReset.verifyResetToken(resetToken, m.record.passwordResetToken.hash));
  if (!hit) {
    for (const m of live) {
      m.record.passwordResetToken.attempts = (m.record.passwordResetToken.attempts || 0) + 1;
      if (m.record.passwordResetToken.attempts >= passwordReset.RESET_MAX_ATTEMPTS) delete m.record.passwordResetToken;
    }
    store.persist();
    await auditAuth('password-reset-failed', live[0].role, live[0].auditId, live[0].name, 'Forgot Password reset refused (invalid reset token)');
    return fail(401, 'Invalid password reset session — start again from Forgot Password.', { restart: true });
  }
  const rec = hit.record;
  if (hit.role === 'student') {
    rec.passwordHash = hashPassword(newPassword);
    rec.mustChangePassword = false;
    rec.authStatus = 'active';
  } else {
    rec.password = hashPassword(newPassword);
    rec.mustChangePassword = false;
  }
  delete rec.passwordReset;
  delete rec.passwordResetToken;
  delete rec.passwordResetOtp;
  delete rec.resetCodeHash;
  delete rec.resetCodeExpiresAt;
  store.persist();
  await sessions.removeForUser(hit.role, hit.sessionId);
  await store.saveNow();
  await auditAuth('password-reset-completed', hit.role, hit.auditId, hit.name, 'Password reset via Forgot Password email OTP; all sessions revoked');
  store.persist();
  /* Password-change confirmation email (spec §9) — best-effort: the
     reset itself already succeeded, a mail failure is audited and
     never reported as a failed reset. */
  try {
    const mail = passwordReset.passwordChangedEmail({ name: hit.name });
    await mailer.sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html });
  } catch (err) {
    await auditAuth('password-reset-failed', hit.role, hit.auditId, hit.name, `Password-change confirmation email could not be sent (${err && err.code === 'MAIL_NOT_CONFIGURED' ? 'email setup pending' : 'SMTP error'})`);
  }
  await throttle.success(acctKey);
  return res.json({ ok: true, message: 'Password reset successfully — log in with your new password.' });
});

/* Everything below this line requires a valid session token. */
app.use(requireAuth);

app.post('/api/auth/logout', async (req, res) => {
  // The invalidation (a delete in the sessions collection) must be
  // durable before we confirm it — same serverless reasoning as the
  // logins.
  await auditAuth('logout', req.actor.role, req.actor.id, req.actor.name, `${req.actor.role === 'admin' ? (req.actor.record && req.actor.record.role === 'hod' ? 'HOD' : 'Super Admin') : req.actor.role === 'teacher' ? 'Teacher' : 'Student'} signed out`);
  await sessions.remove(req.actor.token);
  cookieAuth.clearAuthCookies(req, res);
  res.json({ ok: true });
});

/* Teacher/Account Security page (owner 2026-12-19): active
   sessions + login history for the signed-in actor only, and
   logout-other-sessions. Session token hashes never leave server. */
app.get('/api/auth/security', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Not signed in.' });
  const a = req.actor;
  const actorId = a.role === 'teacher' ? a.record.teacherId : a.role === 'student' ? a.record.id : (a.record.loginId || a.record.id);
  const list = (await sessions.listForUser(a.role, actorId)) || [];
  const currentHash = sessions._hashTokenForTest(a.token);
  const now = Date.now();
  const active = list.filter((x) => new Date(x.expiresAt).getTime() > now)
    .sort((x, y) => String(y.lastSeenAt).localeCompare(String(x.lastSeenAt)))
    .map((x) => ({ current: x.token === currentHash || x.token === a.token, createdAt: x.createdAt, lastSeenAt: x.lastSeenAt, expiresAt: x.expiresAt }));
  const auditAll = await records.listAudit().catch(() => []);
  const history = auditAll
    .filter((x) => (x.type === 'login-success' || x.type === 'login-failed')
      && String(x.actorId || '') === String(actorId))
    .slice(-20).reverse()
    .map((x) => ({ type: x.type, at: x.at || x.createdAt, reason: x.reason || '' }));
  res.json({ ok: true, sessions: active, loginHistory: history });
}));
app.post('/api/auth/logout-others', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Not signed in.' });
  const a = req.actor;
  const actorId = a.role === 'teacher' ? a.record.teacherId : a.role === 'student' ? a.record.id : (a.record.loginId || a.record.id);
  await sessions.removeForUser(a.role, actorId, a.token);
  res.json({ ok: true, message: 'All other sessions have been signed out. This session stays signed in.' });
}));

/* Phase A (item 2): session restore for the web client (the token
   lives only in the HttpOnly cookie, so a reload asks the server
   who is signed in). Also used by apps to confirm a Bearer token.
   Never returns the token. Re-issues the CSRF cookie if only it
   was cleared. Exempt from the mustChangePassword gate so the
   client can render that screen. */
app.get('/api/auth/me', (req, res) => {
  const a = req.actor;
  const payload = { ok: true, type: a.role, authVia: req.authVia || null };
  if (a.role === 'admin') payload.admin = safeAdmin(a.record);
  else if (a.role === 'teacher') {
    const { password: _pw, passwordResetOtp: _otp, passwordReset: _pr, passwordResetToken: _prt, ...safe } = a.record;
    payload.teacher = safe;
  } else payload.student = safeStudent(a.record);
  if (req.authVia === 'cookie') payload.csrfToken = cookieAuth.ensureCsrfCookie(req, res, sessions.SESSION_TTL_MS);
  res.json(payload);
});

/* Self-service password change (Teacher / Super Admin / Student).
   The caller must prove the CURRENT password; the new one is stored
   as a scrypt hash and every OTHER session of this user is signed out
   (so a session left open somewhere else dies), while the session
   making the change stays valid. Students change the password they
   set at activation; a student whose login is not activated yet has
   no password to change and is told to activate first. (The Super
   Admin's reset-password endpoint for teachers is separate.) */
app.post('/api/auth/change-password', async (req, res) => {
  const a = req.actor;
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ ok: false, error: 'Enter your current password and a new password.' });
  }
  if (a.role === 'student' && (!a.record.passwordHash || a.record.authStatus !== 'active')) {
    return res.status(400).json({ ok: false, error: 'Your student login is not activated yet — use "First time? Activate your account" on the login screen to set a password first.' });
  }
  if (!(await recheckGate(req, res))) return;
  const stored = a.role === 'student' ? a.record.passwordHash : a.record.password;
  if (!verifyPassword(currentPassword, stored)) {
    await recheckFailure(req);
    return res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
  }
  await recheckSuccess(req);
  /* Phase 2 security (DP-H): staff (Admin/HOD/Teacher) new passwords
     need 8+ characters with a letter and a number; students keep
     the 6-character rule. Existing passwords keep working until
     changed — this check only gates the NEW password. */
  const pwErr = (a.role === 'student' && !a.record.mustChangePassword) ? studentPasswordError(newPassword) : staffPasswordError(newPassword);
  if (pwErr) return res.status(400).json({ ok: false, error: pwErr });
  if (String(newPassword) === String(currentPassword)) {
    return res.status(400).json({ ok: false, error: 'New password must be different from your current password.' });
  }
  if (a.role === 'student') a.record.passwordHash = hashPassword(newPassword);
  else a.record.password = hashPassword(newPassword);
  /* Phase 7: a successful self-service change clears the teacher's
     mustChangePassword flag. Phase 8 (Part 2, Addendum 2): the same
     clearing covers ADMIN accounts — this route is also how the
     Super Admin changes his OWN password (verified against his
     admins-list record above: for non-students `stored` is the
     record's `password` field) and how an HOD replaces a temporary
     password the Super Admin set. */
  if (a.record.mustChangePassword) a.record.mustChangePassword = false;
  store.persist();
  // The password change (main document) and the invalidation of the
  // user's other sessions (sessions collection) must both be durable
  // before we confirm them.
  await sessions.removeForUser(a.role, a.id, a.token);
  await store.saveNow();
  await addAudit({
    type: 'password-change', ...auditActor(req),
    reason: `${a.role === 'student' ? 'Student' : a.role === 'teacher' ? 'Teacher' : a.record && a.record.role === 'hod' ? 'HOD' : 'Super Admin'} changed his own password; other sessions signed out`,
  });
  store.persist();
  res.json({ ok: true });
});

/* ---------------- Phase 2 security: MFA (DP-B) --------------------
   Opt-in email-OTP two-factor authentication for Super Admin + HOD
   accounts (owner 2026-12-11: no authenticator app, no QR code, no
   secret key — a 6-digit OTP is emailed to the account's address).
   Enrolment is per account and self-service only: an admin enrols
   (or disables) MFA for his OWN account, proving his password
   first; nobody can enrol or disable MFA for someone else.
   Enrolment proves control of the mailbox with a test OTP before
   MFA turns on. Enabling MFA signs out every OTHER session of the
   account (a session opened before MFA existed must not survive
   it), and so does disabling. Recovery codes are generated at
   enrolment, shown once, stored only as hashes, and each works
   exactly once. Demo accounts are never forced into MFA.
   When SMTP is not configured the enrolment endpoints answer an
   honest "email setup pending" (503, emailSetupPending) — existing
   logins are unaffected. */

function requireMfaAdmin(req, res) {
  if (req.actor.role !== 'admin') {
    res.status(403).json({ ok: false, error: 'Forbidden — MFA settings are for Super Admin / HOD accounts only.' });
    return null;
  }
  return req.actor.record;
}

app.get('/api/auth/mfa/status', async (req, res) => {
  const a = requireMfaAdmin(req, res); if (!a) return;
  if (migrateLegacyMfa(a)) {
    store.persist();
    await auditAuth('mfa-legacy-disabled', 'admin', a.id, a.name, 'Authenticator-app MFA switched off (email OTP is the MFA method now) — enrol email OTP in Settings');
  }
  res.json({
    ok: true,
    enabled: a.mfaEnabled === true,
    enrolledAt: a.mfaEnrolledAt || null,
    email: a.mfaEmail || a.email || '',
    emailConfigured: mailer.isConfigured(),
    emailStatus: mailer.status(),
    legacyDisabled: Boolean(a.mfaLegacyDisabledAt) && a.mfaEnabled !== true,
    recoveryCodesRemaining: Array.isArray(a.mfaRecoveryHashes) ? a.mfaRecoveryHashes.length : 0,
  });
});

function emailSetupPending(res) {
  return res.status(503).json({
    ok: false, emailSetupPending: true,
    error: mailer.friendlyError(Object.assign(new Error('not configured'), { code: 'MAIL_NOT_CONFIGURED' })),
    emailStatus: mailer.status(),
  });
}

/* Step 1 of enrolment: prove the password, confirm the email
   address, and receive a test OTP on it. The address stays PENDING
   until the OTP comes back — an abandoned setup changes nothing. */
app.post('/api/auth/mfa/setup', async (req, res) => {
  const a = requireMfaAdmin(req, res); if (!a) return;
  migrateLegacyMfa(a);
  if (a.mfaEnabled === true) {
    return res.status(400).json({ ok: false, error: 'MFA is already enabled for this account — disable it first if you want to set it up again.' });
  }
  if (!(await recheckGate(req, res))) return;
  const { password } = req.body || {};
  if (!password || !verifyPassword(password, a.password)) {
    await recheckFailure(req);
    return res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
  }
  await recheckSuccess(req);
  const email = String((req.body || {}).email || a.email || '').trim().toLowerCase();
  if (!mfa.isValidEmail(email)) {
    return res.status(400).json({ ok: false, error: 'Enter a valid email address — the OTP code will be sent there.' });
  }
  if (emailTakenByAnother(email, { kind: 'admin', id: a.id }))
    return res.status(409).json({ ok: false, error: 'This email is already registered to another account.' });
  if (!mailer.isConfigured()) return emailSetupPending(res);
  try {
    const issued = await issueMfaOtp(a, 'enrol', email);
    a.mfaPendingEmail = email;
    store.persist();
    await store.saveNow();
    await auditAuth('mfa-otp-sent', 'admin', a.id, a.name, `MFA enrolment OTP emailed to ${issued.maskedEmail}`);
    res.json({
      ok: true, otpSent: issued.sent, maskedEmail: issued.maskedEmail,
      resendAfterSeconds: issued.cooldownSeconds,
      expiresAt: a.mfaOtp ? a.mfaOtp.expiresAt : null,
    });
  } catch (err) {
    if (err && err.code === 'MAIL_NOT_CONFIGURED') return emailSetupPending(res);
    await auditAuth('mfa-failed', 'admin', a.id, a.name, 'MFA enrolment OTP could not be emailed (SMTP error)');
    return res.status(502).json({ ok: false, error: mailer.friendlyError(err) });
  }
});

/* Step 2: the emailed OTP turns MFA on and fixes the verified
   address on the account. Recovery codes are returned in THIS
   response only — never stored in plaintext, never shown again.
   Other sessions are revoked. */
app.post('/api/auth/mfa/enable', async (req, res) => {
  const a = requireMfaAdmin(req, res); if (!a) return;
  if (a.mfaEnabled === true) {
    return res.status(400).json({ ok: false, error: 'MFA is already enabled for this account.' });
  }
  if (!a.mfaPendingEmail || !a.mfaOtp || a.mfaOtp.purpose !== 'enrol') {
    return res.status(400).json({ ok: false, error: 'This MFA setup has expired — start the setup again.' });
  }
  /* A9: re-check ownership at enable time (another account may have
     claimed the address between setup and enable). */
  if (emailTakenByAnother(a.mfaPendingEmail, { kind: 'admin', id: a.id }))
    return res.status(409).json({ ok: false, error: 'This email is already registered to another account.' });
  const verdict = verifyMfaCode(a, String((req.body || {}).code || '').trim(), 'enrol');
  if (!verdict.ok) {
    store.persist();
    await auditAuth('mfa-failed', 'admin', a.id, a.name, 'MFA enrolment refused — invalid or expired email OTP');
    return res.status(401).json({ ok: false, error: 'That code is not correct or has expired — check your email and try again.' });
  }
  const recovery = mfa.generateRecoveryCodes();
  a.mfaEmail = a.mfaPendingEmail;
  a.email = a.mfaPendingEmail;
  delete a.mfaPendingEmail;
  delete a.mfaLegacyDisabledAt;
  a.mfaEnabled = true;
  a.mfaEnrolledAt = new Date().toISOString();
  a.mfaRecoveryHashes = recovery.hashes;
  store.persist();
  await sessions.removeForUser('admin', a.id, req.actor.token);
  await store.saveNow();
  await addAudit({
    type: 'mfa-enrolled', ...auditActor(req),
    reason: `MFA (email OTP to ${mfa.maskEmail(a.mfaEmail)}) enabled for ${a.name} (${a.loginId || a.id}); recovery codes issued; other sessions signed out`,
  });
  store.persist();
  res.json({ ok: true, enabled: true, email: a.mfaEmail, recoveryCodes: recovery.codes });
});

/* Send an OTP for a sensitive MFA change (disable / new recovery
   codes). Password proof first, so a hijacked session alone cannot
   even trigger the email. */
app.post('/api/auth/mfa/send-code', async (req, res) => {
  const a = requireMfaAdmin(req, res); if (!a) return;
  if (a.mfaEnabled !== true) {
    return res.status(400).json({ ok: false, error: 'MFA is not enabled for this account.' });
  }
  const purpose = String((req.body || {}).purpose || '');
  if (!['disable', 'recovery'].includes(purpose)) {
    return res.status(400).json({ ok: false, error: 'Unknown MFA code purpose.' });
  }
  if (!(await recheckGate(req, res))) return;
  const { password } = req.body || {};
  if (!password || !verifyPassword(password, a.password)) {
    await recheckFailure(req);
    return res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
  }
  await recheckSuccess(req);
  if (!mailer.isConfigured()) return emailSetupPending(res);
  try {
    const issued = await issueMfaOtp(a, purpose);
    await store.saveNow();
    await auditAuth('mfa-otp-sent', 'admin', a.id, a.name, `MFA ${purpose} OTP emailed to ${issued.maskedEmail}`);
    res.json({ ok: true, otpSent: issued.sent, maskedEmail: issued.maskedEmail, resendAfterSeconds: issued.cooldownSeconds });
  } catch (err) {
    if (err && err.code === 'MAIL_NOT_CONFIGURED') return emailSetupPending(res);
    await auditAuth('mfa-failed', 'admin', a.id, a.name, `MFA ${purpose} OTP could not be emailed (SMTP error)`);
    return res.status(502).json({ ok: false, error: `${mailer.friendlyError(err)} You can also use a recovery code.` });
  }
});

/* Disabling needs BOTH the password and an emailed OTP (or a
   recovery code) — a hijacked session alone cannot turn MFA off.
   Other sessions are revoked, exactly as on enrolment. */
app.post('/api/auth/mfa/disable', async (req, res) => {
  const a = requireMfaAdmin(req, res); if (!a) return;
  if (a.mfaEnabled !== true) {
    return res.status(400).json({ ok: false, error: 'MFA is not enabled for this account.' });
  }
  if (!(await recheckGate(req, res))) return;
  const { password, code } = req.body || {};
  if (!password || !verifyPassword(password, a.password)) {
    await recheckFailure(req);
    return res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
  }
  await recheckSuccess(req);
  const verdict = verifyMfaCode(a, String(code || '').trim(), ['disable', 'recovery']);
  if (!verdict.ok) {
    store.persist();
    await auditAuth('mfa-failed', 'admin', a.id, a.name, 'MFA disable refused — invalid or expired email OTP');
    return res.status(401).json({ ok: false, error: 'That code is not correct or has expired — MFA stays enabled.' });
  }
  delete a.mfaRecoveryHashes; delete a.mfaOtp; delete a.mfaPendingEmail;
  delete a.mfaSecret; delete a.mfaPendingSecret; delete a.mfaPendingExpiresAt; delete a.mfaLastCounter;
  a.mfaEnabled = false;
  a.mfaEnrolledAt = null;
  store.persist();
  await sessions.removeForUser('admin', a.id, req.actor.token);
  await store.saveNow();
  await addAudit({
    type: 'mfa-disabled', ...auditActor(req),
    reason: `MFA disabled for ${a.name} (${a.loginId || a.id}) with password + ${verdict.recovery ? 'recovery code' : 'email OTP'}; other sessions signed out`,
  });
  store.persist();
  res.json({ ok: true, enabled: false });
});

/* Fresh recovery codes (the old set stops working immediately).
   Same proof as disabling: password + an emailed OTP (or a
   recovery code from the current set). */
app.post('/api/auth/mfa/recovery-codes', async (req, res) => {
  const a = requireMfaAdmin(req, res); if (!a) return;
  if (a.mfaEnabled !== true) {
    return res.status(400).json({ ok: false, error: 'MFA is not enabled for this account.' });
  }
  if (!(await recheckGate(req, res))) return;
  const { password, code } = req.body || {};
  if (!password || !verifyPassword(password, a.password)) {
    await recheckFailure(req);
    return res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
  }
  await recheckSuccess(req);
  const verdict = verifyMfaCode(a, String(code || '').trim(), ['disable', 'recovery']);
  if (!verdict.ok) {
    store.persist();
    await auditAuth('mfa-failed', 'admin', a.id, a.name, 'Recovery-code regeneration refused — invalid or expired email OTP');
    return res.status(401).json({ ok: false, error: 'That code is not correct or has expired.' });
  }
  const recovery = mfa.generateRecoveryCodes();
  a.mfaRecoveryHashes = recovery.hashes;
  store.persist();
  await store.saveNow();
  await addAudit({
    type: 'mfa-recovery-regenerated', ...auditActor(req),
    reason: `New MFA recovery codes generated for ${a.name} (${a.loginId || a.id}); the previous set no longer works`,
  });
  store.persist();
  res.json({ ok: true, recoveryCodes: recovery.codes });
});

/* ---------------------------- Bootstrap ----------------------------- */
/* Scoped per role: a student receives only his own record; a teacher
   receives only the students in his ASSIGNED class scopes (GAP-006),
   WITHOUT GC Roll numbers (the GC Roll is an activation-time identity
   proof, so it is never broadcast); the Super Admin sees all.
   Password hashes / reset-code material are stripped for every role
   (safeStudent). */
app.get('/api/bootstrap', ah(async (req, res) => {
  const { teachers, subjects, students } = db();
  const a = req.actor;
  /* Phase 3 (GAP-016): dropdown consumers read the database-managed
     academic structure from here; the Super Admin receives the full
     record set, everyone else only active records. Subjects likewise
     arrive complete for the admin, active-only for other roles. */
  const academic = academicView(a.role);
  /* University platform: faculties ride along for every role
     (Admin/HOD see deactivated ones too; others active only), plus
     the configured designation list for profile dropdowns. */
  const faculties = facultiesView(a.role);
  const designations = designationsList();
  if (a.role === 'admin') {
    return res.json({ teachers: teachers.map(({ password, passwordResetOtp, passwordReset, passwordResetToken, ...t }) => t), subjects, students: students.map((s) => safeStudent(s)), academic, faculties, designations });
  }
  if (a.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    return res.json({
      teachers: teachers.map((t) => ({ id: t.id, teacherId: t.teacherId, name: t.name, department: t.department, shift: t.shift })),
      subjects: subjects.filter((x) => x.active !== false),
      students: students.filter((x) => studentScopeAssigned(a.record, x, tas)).map((x) => safeStudent(x, { gcRoll: false, qr: false })),
      academic, faculties, designations,
    });
  }
  return res.json({
    teachers: teachers.map((t) => ({ id: t.id, teacherId: t.teacherId, name: t.name })),
    subjects: subjects.filter((x) => x.active !== false),
    students: students.filter((x) => x.id === a.id).map((x) => safeStudent(x)),
    academic, faculties, designations,
  });
}));

/* --------------------------- Registration --------------------------- */

/* Phase 7: staff student list with server-side filters — search
   (name / College Roll substring), department, session, shift and
   status (active / inactive / all; default active+inactive = all
   records, matching the register table). Teacher callers are
   scope-filtered and never receive GC Rolls, exactly like their
   bootstrap view. */
app.get('/api/students', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const q = req.query || {};
  let list = db().students;
  if (req.actor.role === 'teacher') { const tas = await loadTeachingAssignments(); list = list.filter((s) => studentScopeAssigned(req.actor.record, s, tas)); }
  if (q.search) {
    const needle = String(q.search).toLowerCase();
    list = list.filter((s) => String(s.name || '').toLowerCase().includes(needle) || String(s.collegeRoll || '').toLowerCase().includes(needle));
  }
  if (q.department) list = list.filter((s) => s.department === String(q.department));
  if (q.session) list = list.filter((s) => s.session === String(q.session));
  if (q.shift) list = list.filter((s) => s.shift === String(q.shift));
  if (q.status === 'active') list = list.filter((s) => s.active !== false);
  else if (q.status === 'inactive') list = list.filter((s) => s.active === false);
  /* Phase C (item 10): opt-in server pagination + sorting. No
     page parameters = the full list in the historic order. */
  list = applySort(list, q, {
    name: 'name', collegeRoll: 'collegeRoll', department: 'department',
    session: 'session', semester: 'semester', shift: 'shift',
  });
  const pg = paginate(list, parsePagination(q, { defaultPageSize: 25, maxPageSize: 500 }));
  const forTeacher = req.actor.role === 'teacher';
  res.json({
    ok: true,
    students: pg.items.map((s) => safeStudent(s, { gcRoll: !forTeacher, qr: !forTeacher })),
    total: pg.total, page: pg.page, pageSize: pg.pageSize, totalPages: pg.totalPages,
  });
}));

app.post('/api/students', async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  /* GAP-006: a teacher registers students only when his registration
     toggle is on, and only into his assigned class scopes. */
  /* Owner 2026-12-19: student account creation is Admin Portal
     only — teachers view authorized rosters, never create/delete
     student accounts. Enforced server-side, not just hidden UI. */
  if (req.actor.role === 'teacher') {
    return res.status(403).json({ ok: false, error: 'Student registration is done by the Admin/HOD office only. Teachers can view their class rosters in My Classes.' });
  }
  const required = ['name', 'collegeRoll', 'phone', 'email', 'department', 'session', 'shift'];
  for (const f of required) if (!b[f] || !String(b[f]).trim()) return res.status(400).json({ ok: false, error: `Missing field: ${f}` });
  const studentGcRoll = gcRollValue(b.gcRoll);
  if (gcRollError(studentGcRoll)) return res.status(400).json({ ok: false, error: gcRollError(studentGcRoll) });
  if (gcRollTaken(studentGcRoll)) return res.status(409).json({ ok: false, error: `GC Roll No. ${studentGcRoll} is already registered to another student.` });
  const studentEmail = String(b.email).trim().toLowerCase();
  if (!mfa.isValidEmail(studentEmail)) return res.status(400).json({ ok: false, error: 'Email address does not look valid.' });
  /* Gap analysis: the QR payload embeds the College Roll, so a roll
     with '.', '_' or spaces would generate a card that can never
     scan. Restrict to the scan-safe charset at registration. */
  if (!/^[0-9A-Za-z-]+$/.test(String(b.collegeRoll).trim())) {
    return res.status(400).json({ ok: false, error: 'College Roll No. may contain only letters, numbers and hyphens (it is printed inside the ID-card QR code).' });
  }
  if (emailTakenByAnother(studentEmail)) {
    return res.status(409).json({ ok: false, error: 'This email is already registered to another account. Each person needs a unique email for password-reset OTP.' });
  }
  /* BUG-03 (2026-12-11): duplicate College Roll is a conflict (409),
     matching duplicate offerings/assignments/timetable entries and
     the student-edit roll clash below. No record is created. */
  if (db().students.some((s) => eqCI(s.collegeRoll, b.collegeRoll)))
    return res.status(409).json({ ok: false, error: `A student with College Roll No. ${String(b.collegeRoll).trim()} already exists` });
  const studentPhone = canonicalPkPhone(b.phone);
  if (!studentPhone) return res.status(400).json({ ok: false, error: PHONE_ERROR });
  const st = {
    id: `ST-${++db().counters.student}`,
    name: String(b.name).trim(),
    collegeRoll: String(b.collegeRoll).trim(),
    gcRoll: studentGcRoll,
    phone: studentPhone,
    email: studentEmail,
    department: String(b.department).trim(),
    program: String(b.program || '').trim() || 'BS-IT',
    semester: SEMESTER_VALUES.includes(String(b.semester || '').trim()) ? String(b.semester).trim() : '7th',
    session: String(b.session).trim(),
    shift: canonicalShiftName(b.shift),
    /* Phase 10A: optional class group (filled after validation). */
    groupId: null, groupName: '',
    active: true,
    cardVersion: 1,
    cardStatus: 'Active',
    cardIssuanceId: newCardIssuanceId(), cardToken: newCardToken(),
    /* Temporary password = College Roll No. (owner 2026-12-14):
       hashed like any password; first login forces a new strong
       password (mustChangePassword gate) before the portal opens. */
    authStatus: 'active',
    passwordHash: hashPassword(String(b.collegeRoll).trim()),
    mustChangePassword: true,
    /* Phase 7: enrollment history (lite) opens with the registration
       entry, and the card history with the first issue (version 1). */
    enrollmentHistory: [{
      at: new Date().toISOString(), from: null,
      to: { department: String(b.department).trim(), program: String(b.program || '').trim() || 'BS-IT', semester: SEMESTER_VALUES.includes(String(b.semester || '').trim()) ? String(b.semester).trim() : '7th', session: String(b.session).trim(), shift: String(b.shift).trim() },
      actorId: req.actor.id, actorName: req.actor.name, source: 'register',
    }],
    cardHistory: [{ kind: 'issue', version: 1, issuanceId: null, status: 'Active', at: new Date().toISOString(), byId: req.actor.id, byName: req.actor.name, reason: 'Initial issue' }],
  };
  st.cardHistory[0].issuanceId = st.cardIssuanceId;
  /* Phase 6 cascade: the effective department/programme/semester
     (after defaults) must be a possible combination. */
  const createCascadeErr = cascadeError(st);
  if (createCascadeErr) return res.status(400).json({ ok: false, error: createCascadeErr });
  /* Phase 7 (S26): the scope values must resolve to existing
     ACTIVE academic records. */
  const createRefErr = scopeRefError(st);
  if (createRefErr) return res.status(400).json({ ok: false, error: createRefErr });
  /* Phase 10A: an explicitly assigned class group must exist and
     belong to this student's class scope. */
  const createGroup = resolveStudentGroup({ ...st, groupId: b.groupId, groupName: b.groupName || b.group });
  if (createGroup.error) return res.status(400).json({ ok: false, error: createGroup.error });
  if (createGroup.group) { st.groupId = createGroup.group.id; st.groupName = createGroup.group.name; }
  /* Optional student photo at registration (owner 2026-12-12). */
  if (b.photo) {
    const vp = validateStudentPhoto(b.photo);
    if (vp.error) return res.status(400).json({ ok: false, error: vp.error });
    st.photo = studentPhotoRecord(vp, req.actor.id);
  }
  db().students.push(st);
  /* Phase 6 (§12): student creation is audited, including the first
     issue of the student's QR ID card (version 1 — the card is created
     with the record; reissues are audited separately). */
  await addAudit({
    type: 'student-create', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    reason: `Student registered (${st.department}, ${st.session}, ${st.shift}); QR ID card issued (version 1)`,
  });
  store.persist();
  res.json({ ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher' }), temporaryPassword: st.collegeRoll, temporaryPasswordNote: 'Temporary password is the College Roll No. — the student must set a new strong password at first login.' });
});

/* Bulk CSV import. The client previews and flags rows first; this endpoint
   re-validates every row on the server, imports the valid ones and reports
   each skipped row — duplicates (existing or repeated inside the file) and
   incomplete rows never corrupt the student list. */
app.post('/api/students/bulk', async (req, res) => {
  if (!requireStaff(req, res)) return;
  /* GAP-006: CSV import is a separate teacher toggle, and a teacher
     imports only into his assigned class scopes (other rows are
     reported as skipped, never silently imported). */
  if (req.actor.role === 'teacher') {
    return res.status(403).json({ ok: false, error: 'Student registration and CSV import are done by the Admin/HOD office only.' });
  }
  const rows = Array.isArray(req.body && req.body.students) ? req.body.students : [];
  /* Bulk cap (security-complete): at most 500 rows per request, so
     one call cannot monopolise the instance / bloat the document. */
  if (rows.length > 500) {
    return res.status(400).json({ ok: false, error: `Too many rows — import at most 500 students per request (you sent ${rows.length}). Split the file and import in batches.` });
  }
  /* A10: validate ALL rows first, import ATOMICALLY — one bad row
     imports none. No silent defaults: programme + semester are
     required and must be valid. */
  const required = ['name', 'collegeRoll', 'phone', 'email', 'department', 'session', 'shift'];
  const seen = new Set(db().students.map((s) => String(s.collegeRoll || '').trim().toLowerCase()));
  const seenGc = new Set(db().students.map((s) => gcRollValue(s.gcRoll).toLowerCase()).filter(Boolean));
  const seenEmail = new Set();
  const bulkTeachingAssignments = req.actor.role === 'teacher' ? await loadTeachingAssignments() : [];
  const results = [];
  const prepared = [];
  let imported = 0;
  rows.forEach((b, i) => {
    const row = i + 1;
    const missing = required.filter((f) => !b || !String(b[f] ?? '').trim());
    if (missing.length) {
      results.push({ row, ok: false, error: `Missing field(s): ${missing.join(', ')}` });
      return;
    }
    const roll = String(b.collegeRoll).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/.test(roll)) {
      results.push({ row, collegeRoll: roll, ok: false, error: 'College Roll No. may use letters, numbers and hyphens only (max 30 characters).' });
      return;
    }
    const rowProgram = String(b.program || b.programme || '').trim();
    const rowSemester = String(b.semester || '').trim();
    if (!rowProgram || !rowSemester) {
      results.push({ row, collegeRoll: roll, ok: false, error: 'Missing field(s): program, semester (both are required — no defaults are applied)' });
      return;
    }
    if (!SEMESTER_VALUES.includes(rowSemester)) {
      results.push({ row, collegeRoll: roll, ok: false, error: `Invalid semester "${rowSemester}" — use one of ${SEMESTER_VALUES.join(', ')}.` });
      return;
    }
    if (seen.has(roll.toLowerCase())) {
      /* BUG-03: per-row semantics stay — the import as a whole still
         answers 200 with counts; the duplicate row carries the same
         409 a single create would return. */
      results.push({ row, collegeRoll: roll, ok: false, status: 409, error: `Duplicate College Roll No. ${roll} — already registered or repeated in this file` });
      return;
    }
    if (req.actor.role === 'teacher' && !scopeAssigned(req.actor.record, {
      department: String(b.department).trim(), programme: String(b.program || b.programme || '').trim(),
      session: String(b.session).trim(), semester: String(b.semester || '').trim(), shift: String(b.shift).trim(),
      groupId: String(b.groupId || '').trim() || null,
    }, bulkTeachingAssignments)) {
      results.push({ row, collegeRoll: roll, ok: false, error: 'Outside your assigned classes — skipped' });
      return;
    }
    const rowEmail = String(b.email).trim().toLowerCase();
    if (!mfa.isValidEmail(rowEmail)) {
      results.push({ row, collegeRoll: roll, ok: false, error: `Invalid email "${String(b.email).trim()}"` });
      return;
    }
    if (seenEmail.has(rowEmail) || emailTakenByAnother(rowEmail)) {
      results.push({ row, collegeRoll: roll, ok: false, status: 409, error: `Duplicate email ${rowEmail} — already registered to another account or repeated in this file` });
      return;
    }
    const rowPhone = canonicalPkPhone(b.phone);
    if (!rowPhone) {
      results.push({ row, collegeRoll: roll, ok: false, error: `Invalid phone "${String(b.phone).trim()}" — ${PHONE_ERROR}` });
      return;
    }
    const rowGcRoll = gcRollValue(b.gcRoll);
    if (gcRollError(rowGcRoll)) {
      results.push({ row, collegeRoll: roll, ok: false, error: gcRollError(rowGcRoll) });
      return;
    }
    if (rowGcRoll && seenGc.has(rowGcRoll.toLowerCase())) {
      results.push({ row, collegeRoll: roll, ok: false, status: 409, error: `Duplicate GC Roll No. ${rowGcRoll} — already registered or repeated in this file` });
      return;
    }
    seen.add(roll.toLowerCase());
    seenEmail.add(rowEmail);
    if (rowGcRoll) seenGc.add(rowGcRoll.toLowerCase());
    const st = {
      id: `ST-${++db().counters.student}`,
      name: String(b.name).trim(),
      collegeRoll: roll,
      gcRoll: rowGcRoll,
      phone: rowPhone,
      email: rowEmail,
      department: String(b.department).trim(),
      program: rowProgram,
      semester: rowSemester,
      session: String(b.session).trim(),
      shift: canonicalShiftName(b.shift),
      groupId: null, groupName: '',
      active: true,
      cardVersion: 1,
      cardStatus: 'Active',
      cardIssuanceId: newCardIssuanceId(), cardToken: newCardToken(),
      authStatus: 'active',
      passwordHash: hashPassword(roll),
      mustChangePassword: true,
      enrollmentHistory: [{
        at: new Date().toISOString(), from: null,
        to: { department: String(b.department).trim(), program: rowProgram, semester: rowSemester, session: String(b.session).trim(), shift: String(b.shift).trim() },
        actorId: req.actor.id, actorName: req.actor.name, source: 'register',
      }],
      cardHistory: [{ kind: 'issue', version: 1, issuanceId: null, status: 'Active', at: new Date().toISOString(), byId: req.actor.id, byName: req.actor.name, reason: 'Initial issue' }],
    };
    st.cardHistory[0].issuanceId = st.cardIssuanceId;
    /* Phase 6 cascade: an impossible department/programme/semester
       combination is a per-row rejection, like a duplicate. */
    const rowCascadeErr = cascadeError(st);
    if (rowCascadeErr) {
      results.push({ row, collegeRoll: roll, ok: false, error: rowCascadeErr });
      return;
    }
    /* Phase 7 (S26): unresolved scope references reject the row. */
    const rowRefErr = scopeRefError(st);
    if (rowRefErr) {
      results.push({ row, collegeRoll: roll, ok: false, error: rowRefErr });
      return;
    }
    /* Phase 10A: an optional CSV `group` column names the student's
       class group (matched within his department + class scope). */
    const rowGroup = resolveStudentGroup({ ...st, groupId: b.groupId, groupName: b.groupName || b.group });
    if (rowGroup.error) {
      results.push({ row, collegeRoll: roll, ok: false, error: rowGroup.error });
      return;
    }
    if (rowGroup.group) { st.groupId = rowGroup.group.id; st.groupName = rowGroup.group.name; }
    prepared.push(st);
    results.push({ row, collegeRoll: roll, ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher', qr: req.actor.role !== 'teacher' }) });
  });
  const anyFailed = results.some((r) => !r.ok);
  if (!anyFailed) {
    for (const st of prepared) db().students.push(st);
    imported = prepared.length;
    if (imported) store.persist();
  } else {
    for (const r of results) {
      if (r.ok) { r.ok = false; r.notImported = true; delete r.student; r.error = 'Not imported — the file is imported atomically; fix the failed row(s) and import the whole file again.'; }
    }
  }
  /* Phase 6: the summary separates duplicate rejections from other
     failures, and the whole import operation is audit-logged (§12)
     with its outcome counts — including an import that imported
     nothing, which is exactly the case an auditor wants to see. */
  const rejected = results.filter((r) => !r.ok);
  const duplicates = rejected.filter((r) => /^Duplicate College Roll/.test(r.error || '')).length;
  const failed = rejected.filter((r) => !r.notImported).length - duplicates;
  await addAudit({
    type: 'student-import', ...auditActor(req),
    count: imported,
    reason: anyFailed
      ? `CSV import REFUSED (atomic): 0 imported, ${rejected.length} row(s) failed validation (of ${results.length} submitted)`
      : `CSV import: ${imported} imported, ${duplicates} duplicate(s) skipped, ${failed} failed (of ${results.length} row(s) submitted)`,
  });
  store.persist();
  res.json({ ok: !anyFailed, atomic: true, imported, skipped: results.length - imported, duplicates, failed, results });
});

/* ---------------- Phase 6: class semester promotion ---------------- */
/* Owner item: when a class finishes a semester, staff promote the
   WHOLE class in one action (1st → 2nd, …) and the new semester's
   subjects then apply. Only the students' current semester field
   changes — attendance history, lectures and totals are never
   touched (lectures match students by department/session/shift, not
   semester), and semester reports read the semester from the lecture
   itself (stats.js), so past-semester rows do not move. The final
   semester of a programme (BS: 8th, ADP: 4th — the cascade rule)
   cannot be promoted past. */

/* Workflow gap pass: central Semester Promotion preview — eligibility
   checked and shown BEFORE any change; promotion itself stays the one
   central action (no duplicate promotion elsewhere). */
app.post('/api/classes/promote-semester/preview', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const department = String(b.department || '').trim();
  const programme = String(b.programme || b.program || '').trim();
  const session = String(b.session || '').trim();
  const shift = String(b.shift || '').trim();
  const fromSemester = String(b.fromSemester || '').trim();
  for (const [f, v] of [['department', department], ['programme', programme], ['session', session], ['shift', shift], ['fromSemester', fromSemester]]) {
    if (!v) return res.status(400).json({ ok: false, error: `Missing field: ${f}` });
  }
  const fromIdx = SEMESTER_VALUES.indexOf(fromSemester);
  if (fromIdx < 0) return res.status(400).json({ ok: false, error: `Invalid semester "${fromSemester}".` });
  if (req.actor.role === 'teacher' && !scopeAssigned(req.actor.record, { department, programme, session, semester: fromSemester, shift }, await loadTeachingAssignments())) {
    return res.status(403).json({ ok: false, error: 'You can only promote classes assigned to you.' });
  }
  const max = semesterMaxForProgramme(programme);
  const isFinal = fromIdx + 1 >= max;
  const inClass = db().students.filter((st) => st.department === department && st.program === programme && st.session === session && st.shift === shift && (st.semester || '7th') === fromSemester);
  const eligible = inClass.filter((st) => st.active !== false);
  res.json({ ok: true, department, programme, session, shift, fromSemester,
    toSemester: isFinal ? null : SEMESTER_VALUES[fromIdx + 1], isFinal,
    eligibleCount: isFinal ? 0 : eligible.length,
    ineligible: [
      ...(isFinal ? [{ reason: `${programme} ends at the ${SEMESTER_VALUES[max - 1]} semester — final-semester class cannot be promoted.` }] : []),
      ...inClass.filter((st) => st.active === false).map((st) => ({ collegeRoll: st.collegeRoll, name: st.name, reason: 'Deactivated student — not promoted.' })),
    ],
    students: eligible.map((st) => ({ collegeRoll: st.collegeRoll, name: st.name })),
    historyNote: 'Attendance history, lectures and percentages are never changed by promotion.' });
}));

app.post('/api/classes/promote-semester', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const department = String(b.department || '').trim();
  const programme = String(b.programme || b.program || '').trim();
  const session = String(b.session || '').trim();
  const shift = String(b.shift || '').trim();
  const fromSemester = String(b.fromSemester || '').trim();
  for (const [f, v] of [['department', department], ['programme', programme], ['session', session], ['shift', shift], ['fromSemester', fromSemester]]) {
    if (!v) return res.status(400).json({ ok: false, error: `Missing field: ${f}` });
  }
  const fromIdx = SEMESTER_VALUES.indexOf(fromSemester);
  if (fromIdx < 0) return res.status(400).json({ ok: false, error: `Invalid semester "${fromSemester}".` });
  const max = semesterMaxForProgramme(programme);
  if (fromIdx + 1 >= max) {
    return res.status(400).json({ ok: false, error: `${programme} ends at the ${SEMESTER_VALUES[max - 1]} semester — a class in its final semester cannot be promoted further.` });
  }
  const toSemester = SEMESTER_VALUES[fromIdx + 1];
  /* A teacher promotes only a class inside his assignments
     (department + session + shift — assignments carry no programme,
     so the programme is the caller's selection within that scope). */
  if (req.actor.role === 'teacher' && !scopeAssigned(req.actor.record, { department, programme, session, semester: fromSemester, shift }, await loadTeachingAssignments())) {
    return res.status(403).json({ ok: false, error: 'You can only promote classes assigned to you.' });
  }
  const targets = db().students.filter((s) => s.active !== false &&
    s.department === department && s.program === programme && s.session === session &&
    s.shift === shift && (s.semester || '7th') === fromSemester);
  for (const s of targets) {
    /* Phase 7: every promoted student gains an enrollment-history
       entry (the semester change is an enrollment event). */
    if (!Array.isArray(s.enrollmentHistory)) s.enrollmentHistory = [];
    s.enrollmentHistory.push({
      at: new Date().toISOString(),
      from: { department: s.department, program: s.program, semester: fromSemester, session: s.session, shift: s.shift },
      to: { department: s.department, program: s.program, semester: toSemester, session: s.session, shift: s.shift },
      actorId: req.actor.id, actorName: req.actor.name, source: 'promotion',
    });
    s.semester = toSemester;
  }
  await addAudit({
    type: 'class-semester-promotion', ...auditActor(req), count: targets.length,
    reason: `Class promoted ${fromSemester} → ${toSemester}: ${department} / ${programme} / ${session} / ${shift} — ${targets.length} active student(s)`,
  });
  store.persist();
  res.json({ ok: true, promotedCount: targets.length, fromSemester, toSemester });
}));

/* Phase 6 (Spec 2 Part 4): downloadable sample CSV template for the
   bulk import — the exact headers the importer accepts plus two
   example rows. Staff-gated; a teacher additionally needs his CSV
   import toggle, exactly like the import itself. */
app.get('/api/students/import-template', (req, res) => {
  if (!requireStaff(req, res)) return;
  if (req.actor.role === 'teacher') {
    return res.status(403).json({ ok: false, error: 'Student registration and CSV import are done by the Admin/HOD office only.' });
  }
  const lines = [
    'name,collegeRoll,gcRoll,phone,email,department,program,semester,session,shift,group',
    'Example Student One,233001,113601,0300-1111111,student.one@example.com,Information Technology,BS-IT,1st,2024-2028,Morning,',
    'Example Student Two,233002,113602,0300-2222222,student.two@example.com,Computer Science,BS-CS,3rd,2023-2027,Evening,1-3',
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition('rollsync-student-import-template.csv'));
  res.send(`\uFEFF${lines.join('\r\n')}`);
});

/* Phase 6: the import ERROR REPORT — a downloadable CSV of exactly
   the rows an import rejected, with the file row number and the
   reason for each. The client posts the rejected rows it collected
   (preview-flagged rows + server-skipped rows); the file itself is
   generated here, server-side, with the same CSV safety rules as the
   report exports (UTF-8 BOM, formula-injection guard). */
app.post('/api/students/import-error-report', (req, res) => {
  if (!requireStaff(req, res)) return;
  if (req.actor.role === 'teacher') {
    return res.status(403).json({ ok: false, error: 'Student registration and CSV import are done by the Admin/HOD office only.' });
  }
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ ok: false, error: 'No rejected rows to report.' });
  if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'Too many rows for one error report.' });
  const cols = ['name', 'collegeRoll', 'gcRoll', 'phone', 'department', 'program', 'semester', 'session', 'shift', 'group'];
  const header = ['Row', 'Name', 'College Roll No.', 'GC Roll No.', 'Phone', 'Department', 'Program', 'Semester', 'Session', 'Shift', 'Group', 'Reason'];
  const lines = [header.map(exportLib.csvEscape).join(',')];
  for (const r of rows) {
    const v = (r && r.values) || {};
    const cells = [String(r && r.row != null ? r.row : ''), ...cols.map((c) => String(v[c] ?? '')), String((r && r.error) || '')];
    lines.push(cells.map((c) => exportLib.csvEscape(exportLib.guardCell(c))).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition('rollsync-import-error-report.csv'));
  res.send(`\uFEFF${lines.join('\r\n')}`);
});

/* GAP-012 (DP-4): there is deliberately NO permanent student-delete
   route. Spec 1 §6/§11 forbid destroying academic history — a student
   who leaves is DEACTIVATED (below), which keeps his record, QR card
   history, attendance and leave records intact. DELETE requests to
   /api/students/:id therefore 404 like any unknown route. */

/* Super Admin only: deactivate a student. The record and all history stay;
   a deactivated student is clearly labelled and cannot be marked present
   or absent, and his QR card no longer marks attendance. GAP-003:
   deactivation also revokes the student's existing sessions at once,
   and the login refuses him — he is fully locked out, not just hidden. */
/* B3: deactivation PERIODS are kept forever, so stats exclude the
   lectures held while the student was deactivated even after a later
   reactivation. Boundaries are PKT business dates; the deactivation
   day itself still counts, the reactivation day counts again. */
function openDeactivationPeriod(st) {
  if (!Array.isArray(st.deactivationPeriods)) st.deactivationPeriods = [];
  if (!st.deactivationPeriods.some((p) => !p.to)) st.deactivationPeriods.push({ from: todayStr(), to: null });
}
function closeDeactivationPeriod(st) {
  if (!Array.isArray(st.deactivationPeriods)) st.deactivationPeriods = [];
  const open = [...st.deactivationPeriods].reverse().find((p) => !p.to);
  if (open) open.to = todayStr();
  else if (st.deactivatedAt) st.deactivationPeriods.push({ from: String(st.deactivatedAt).slice(0, 10), to: todayStr() });
}
app.post('/api/students/:id/deactivate', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  st.active = false;
  st.deactivatedAt = new Date().toISOString();
  openDeactivationPeriod(st);
  await addAudit({
    type: 'student-deactivate', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    reason: (req.body && req.body.reason) || '',
  });
  store.persist();
  await sessions.removeForUser('student', st.id);
  await store.saveNow();
  res.json({ ok: true, student: safeStudent(st) });
});

/* Super Admin only: reactivate a previously deactivated student. */
app.post('/api/students/:id/reactivate', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  closeDeactivationPeriod(st);
  st.active = true;
  delete st.deactivatedAt;
  await addAudit({
    type: 'student-reactivate', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
  });
  store.persist();
  res.json({ ok: true, student: safeStudent(st) });
}));

/* Owner 2026-12-12: mistaken registration delete, WITH APPROVAL
   ("agr koi galti ho jay student register me to delete kr sake" +
   "us k liye approval chahiye ho"). Teacher/HOD taps Delete → a
   delete REQUEST goes to the Super Admin (notification + pending
   section in Student Register). Approve deletes ONLY when the
   student has NO attendance history; with history the approval is
   blocked and Deactivate is the guidance (history preserved).
   Reject closes the request, student stays. The Super Admin, being
   the approver, deletes directly with confirmation. Every step is
   audit-logged. */
function deleteRequestsList() {
  if (!Array.isArray(db().studentDeleteRequests)) db().studentDeleteRequests = [];
  return db().studentDeleteRequests;
}
async function studentAttendanceCount(studentId) {
  const rows = await records.attendanceForStudent(studentId);
  return rows.length;
}
/* Guarded delete (2026-12-17): attendance is not the only history —
   leave/dispute/device records also block student deletion. */
async function studentLinkedCounts(studentId) {
  return {
    attendance: await studentAttendanceCount(studentId),
    leaves: (db().leaves || []).filter((l) => l.studentId === studentId).length,
    disputes: (db().disputes || []).filter((d) => d.studentId === studentId).length,
    'registered devices': (db().studentDevices || []).filter((d) => d.studentId === studentId && d.status !== 'Revoked').length,
  };
}
async function performStudentDelete(st, req, via) {
  /* B1: recheck linked history HERE (not only in callers) so a stale
     approval can never delete a student who gained history since.
     History is never deleted: leaves/disputes stay; notifications
     are ARCHIVED, not removed. */
  const linked = await studentLinkedCounts(st.id);
  if (Object.values(linked).some((v) => v > 0)) {
    const err = new Error('This student has linked history, so deletion is blocked — use Deactivate instead.');
    err.status = 409; err.dependencies = linked;
    throw err;
  }
  const snapshot = { id: st.id, name: st.name, collegeRoll: st.collegeRoll, gcRoll: st.gcRoll, department: st.department, program: st.program, session: st.session, semester: st.semester, shift: st.shift };
  const studentsBefore = db().students;
  db().students = db().students.filter((x) => x.id !== st.id);
  let archivedNotifications = 0;
  (db().notifications || []).forEach((n) => {
    if (n.userId === st.id && n.userRole === 'student' && !n.archivedAt) { n.archivedAt = new Date().toISOString(); archivedNotifications++; }
  });
  await sessions.removeForUser('student', st.id);
  await addAudit({
    type: 'student-delete', ...auditActor(req),
    studentId: snapshot.id, studentName: snapshot.name, collegeRoll: snapshot.collegeRoll,
    reason: `Student deleted (${via}) — mistaken registration, no attendance history; ${archivedNotifications} notification(s) archived. ${JSON.stringify(snapshot)}`,
  });
  store.persist();
  const saved = await store.saveNow();
  if (saved && saved.ok === false) {
    db().students = studentsBefore;
    (db().notifications || []).forEach((n) => { if (n.userId === st.id && n.userRole === 'student') delete n.archivedAt; });
    const err = new Error('The deletion could not be saved — the student record was kept. Please try again.');
    err.status = saved.stale ? 409 : 503;
    throw err;
  }
  return snapshot;
}
const HISTORY_BLOCK = 'This student has attendance history, so deletion is blocked to preserve the record — use Deactivate instead.';

app.post('/api/students/:id/delete-request', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (req.actor.role === 'teacher' && !studentScopeAssigned(req.actor.record, st, await loadTeachingAssignments())) {
    return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
  }
  const existing = deleteRequestsList().find((r) => r.studentId === st.id && r.status === 'Pending');
  if (existing) return res.json({ ok: true, request: existing, alreadyPending: true });
  if (!db().counters) db().counters = {};
  db().counters.studentDeleteRequest = (db().counters.studentDeleteRequest || 0) + 1;
  const request = {
    id: `SDR-${db().counters.studentDeleteRequest}`,
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    department: st.department, program: st.program, session: st.session, shift: st.shift,
    reason: String((req.body && req.body.reason) || '').trim(),
    requestedById: req.actor.id, requestedByName: req.actor.name, requestedByRole: req.actor.role,
    status: 'Pending', createdAt: new Date().toISOString(), decidedByName: '', decidedAt: null,
  };
  deleteRequestsList().unshift(request);
  await addAudit({
    type: 'student-delete-request', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    reason: `Delete approval requested${request.reason ? `: ${request.reason}` : ''}`,
  });
  notifySuperAdmins({
    type: 'student-delete-request', relatedId: request.id,
    title: 'Student delete approval required',
    message: `${req.actor.name} has requested approval to delete student "${st.name}" (College Roll ${st.collegeRoll}). See pending requests in Student Register.`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, request });
}));

app.get('/api/student-delete-requests', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const isSuper = req.actor.record && req.actor.record.role === 'superadmin';
  res.json({ ok: true, isSuperAdmin: !!isSuper, requests: deleteRequestsList().slice(0, 50) });
}));

app.post('/api/student-delete-requests/:id/approve', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!req.actor.record || req.actor.record.role !== 'superadmin') {
    return res.status(403).json({ ok: false, error: 'Only the Super Admin can approve deletions.' });
  }
  const request = deleteRequestsList().find((r) => r.id === req.params.id);
  if (!request) return res.status(404).json({ ok: false, error: 'Delete request not found' });
  if (request.status !== 'Pending') return res.status(409).json({ ok: false, error: `This request is already ${request.status}.` });
  const st = studentById(request.studentId);
  if (!st) {
    request.status = 'Approved'; request.decidedByName = req.actor.name; request.decidedAt = new Date().toISOString();
    store.persist();
    return res.json({ ok: true, request, alreadyGone: true });
  }
  const linked = await studentLinkedCounts(st.id);
  if (Object.values(linked).some((v) => v > 0)) {
    return res.status(409).json({ ok: false, error: HISTORY_BLOCK, historyBlocked: true, dependencies: linked });
  }
  try {
    await performStudentDelete(st, req, `approved request ${request.id} by ${request.requestedByName}`);
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message, historyBlocked: err.status === 409, dependencies: err.dependencies });
  }
  request.status = 'Approved'; request.decidedByName = req.actor.name; request.decidedAt = new Date().toISOString();
  await addAudit({
    type: 'student-delete-approved', ...auditActor(req),
    studentId: request.studentId, studentName: request.studentName, collegeRoll: request.collegeRoll,
    reason: `Delete request ${request.id} approved (requested by ${request.requestedByName})`,
  });
  notify({
    userId: request.requestedById, userRole: request.requestedByRole, type: 'student-delete-decision', relatedId: request.id,
    title: 'Delete request approved',
    message: `Student "${request.studentName}" (College Roll ${request.collegeRoll}) has been deleted — approved by the Super Admin.`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, request });
}));

app.post('/api/student-delete-requests/:id/reject', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!req.actor.record || req.actor.record.role !== 'superadmin') {
    return res.status(403).json({ ok: false, error: 'Only the Super Admin can approve deletions.' });
  }
  const request = deleteRequestsList().find((r) => r.id === req.params.id);
  if (!request) return res.status(404).json({ ok: false, error: 'Delete request not found' });
  if (request.status !== 'Pending') return res.status(409).json({ ok: false, error: `This request is already ${request.status}.` });
  request.status = 'Rejected'; request.decidedByName = req.actor.name; request.decidedAt = new Date().toISOString();
  await addAudit({
    type: 'student-delete-rejected', ...auditActor(req),
    studentId: request.studentId, studentName: request.studentName, collegeRoll: request.collegeRoll,
    reason: `Delete request ${request.id} rejected (requested by ${request.requestedByName}) — student record kept`,
  });
  notify({
    userId: request.requestedById, userRole: request.requestedByRole, type: 'student-delete-decision', relatedId: request.id,
    title: 'Delete request rejected',
    message: `The Super Admin rejected the delete request for student "${request.studentName}" (College Roll ${request.collegeRoll}) — the student record remains.`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, request });
}));

/* Super Admin direct delete (he is the approver) — same history guard. */
app.delete('/api/students/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!req.actor.record || req.actor.record.role !== 'superadmin') {
    return res.status(403).json({ ok: false, error: 'Only the Super Admin can delete directly — send a delete request; deletion happens after approval.' });
  }
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (req.body && req.body.confirmName !== undefined
    && String(req.body.confirmName).trim().toLowerCase() !== String(st.name).trim().toLowerCase()) {
    return res.status(400).json({ ok: false, error: `Confirmation name does not match "${st.name}" — nothing was deleted.` });
  }
  const linked = await studentLinkedCounts(st.id);
  if (Object.values(linked).some((v) => v > 0)) {
    return res.status(409).json({ ok: false, error: HISTORY_BLOCK, historyBlocked: true, dependencies: linked });
  }
  let snapshot;
  try { snapshot = await performStudentDelete(st, req, 'Super Admin direct'); }
  catch (err) { return res.status(err.status || 500).json({ ok: false, error: err.message, historyBlocked: err.status === 409, dependencies: err.dependencies }); }
  res.json({ ok: true, deleted: snapshot });
}));

/* Super Admin / authorized Teacher: reissue a student's QR ID card (lost or
   damaged card). The card version and secret QR token rotate, so the
   old card / shared screenshots stop working at scan time.
   GAP-006: a teacher needs his reissue toggle AND the student in his
   assigned classes. */
app.post('/api/students/:id/reissue-card', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (req.actor.role === 'teacher') {
    if (!actorCan(req, 'canReissueCards')) {
      return res.status(403).json({ ok: false, error: 'Card reissue is disabled for your account — contact the Super Admin.' });
    }
    if (!studentScopeAssigned(req.actor.record, st, await loadTeachingAssignments())) {
      return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
    }
  }
  ensureCardFields(st);
  /* Phase 3: the previous issuance is marked superseded
     ('Reissued') in the history, a NEW version + unique issuance
     identifier is created, and the current card becomes Active
     again (a reissue after Lost/Deactivated is exactly how the
     student gets a working card back). Attendance history is
     untouched. The secret QR token rotates with the version, so
     old printed copies and shared screenshots are rejected. */
  const previousVersion = st.cardVersion;
  const previousIssuanceId = st.cardIssuanceId;
  st.cardHistory.forEach((h) => {
    if ((h.kind === 'issue' || h.kind === 'reissue') && (h.version || 1) === previousVersion) {
      h.status = 'Reissued';
      if (!h.issuanceId) h.issuanceId = previousIssuanceId;
    }
  });
  if (!st.cardHistory.some((h) => (h.kind === 'issue' || h.kind === 'reissue') && (h.version || 1) === previousVersion)) {
    st.cardHistory.push({
      kind: previousVersion > 1 ? 'reissue' : 'issue', version: previousVersion,
      issuanceId: previousIssuanceId, status: 'Reissued',
      at: st.cardReissuedAt || null, byId: null, byName: null,
      reason: 'Superseded by reissue (original issue date not recorded)',
    });
  }
  st.cardVersion = previousVersion + 1;
  st.cardIssuanceId = newCardIssuanceId();
  st.cardToken = newCardToken();
  st.cardStatus = 'Active';
  st.cardReissuedAt = new Date().toISOString();
  /* Phase 7 (G-20): the reissue is recorded on the student's card
     history with the reason SUPPLIED by the caller (a sensible
     default when none is given). */
  const reissueReason = String((req.body && req.body.reason) || '').trim() || 'Reissue requested';
  st.cardHistory.push({ kind: 'reissue', version: st.cardVersion, issuanceId: st.cardIssuanceId, status: 'Active', at: st.cardReissuedAt, byId: req.actor.id, byName: req.actor.name, reason: reissueReason });
  await addAudit({
    type: 'card-reissue', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    reason: `Card reissued (version ${previousVersion} ${previousIssuanceId} superseded/Reissued -> version ${st.cardVersion} ${st.cardIssuanceId}, status Active): ${reissueReason}`,
  });
  notifyStudent(st, {
    type: 'card-reissued',
    title: 'QR ID card reissued',
    message: `Your QR ID card was reissued (version ${st.cardVersion}, ${st.cardIssuanceId}) and is Active. Your old card and any shared screenshots will no longer scan — print the fresh card from My QR ID Card.`,
    relatedId: st.id,
  });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher' }), cardVersion: st.cardVersion, cardStatus: st.cardStatus, cardIssuanceId: st.cardIssuanceId });
}));

/* Phase 3 (production-readiness): Admin/HOD sets the CURRENT card
   status — Lost, Deactivated, or back to Active (reactivate).
   Teachers and students cannot change it (403). A Lost or
   Deactivated card is refused by the scan endpoint below; manual
   roster marking by the teacher stays available (the student may
   be present without his card). Every change is recorded in the
   card history, audit-logged, and notified to the student. */
app.post('/api/students/:id/card-status', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  const status = String((req.body && req.body.status) || '').trim();
  if (!CARD_STATUSES.includes(status)) {
    return res.status(400).json({ ok: false, error: `Invalid card status "${status}" — use Active, Lost or Deactivated.` });
  }
  ensureCardFields(st);
  if (st.cardStatus === status) {
    return res.status(409).json({ ok: false, error: `${st.name}'s card (version ${st.cardVersion}, ${st.cardIssuanceId}) is already ${status}.` });
  }
  const previous = st.cardStatus;
  const reason = String((req.body && req.body.reason) || '').trim()
    || (status === 'Lost' ? 'Card reported lost' : status === 'Deactivated' ? 'Card deactivated by Admin/HOD' : 'Card reactivated by Admin/HOD');
  st.cardStatus = status;
  st.cardHistory.forEach((h) => {
    if ((h.kind === 'issue' || h.kind === 'reissue') && (h.version || 1) === st.cardVersion) {
      h.status = status;
      if (!h.issuanceId) h.issuanceId = st.cardIssuanceId;
    }
  });
  st.cardHistory.push({
    kind: 'status', status, version: st.cardVersion, issuanceId: st.cardIssuanceId,
    at: new Date().toISOString(), byId: req.actor.id, byName: req.actor.name, reason,
  });
  await addAudit({
    type: 'card-status', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    reason: `Card status ${previous} -> ${status} (version ${st.cardVersion}, ${st.cardIssuanceId}): ${reason}`,
  });
  notifyStudent(st, {
    type: 'card-status',
    title: `QR ID card ${status === 'Active' ? 'reactivated' : status.toLowerCase()}`,
    message: status === 'Active'
      ? `Your QR ID card (version ${st.cardVersion}, ${st.cardIssuanceId}) is Active again and will scan normally.`
      : `Your QR ID card (version ${st.cardVersion}, ${st.cardIssuanceId}) is now ${status} and will not mark attendance when scanned. Contact the Admin/HOD office.`,
    relatedId: st.id,
  });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, student: safeStudent(st), card: cardView(st) });
}));

/* Phase 3: card status/version/issuance + history. Admin/HOD see
   the full issuance + status-event history; the student himself
   sees his current card only; teachers and other students are
   refused here (card PRINT for a teacher is the separate
   single-student route below). */
/* ID cards PDF (owner 2026-12-15): HOD/Admin save student data and
   download print-ready ID cards — bulk (all/filtered by department,
   programme, session, semester, shift, group) or single (?ids=).
   8 CR80 cards per A4 page with cut guides, existing design, photo
   and secret QR. Admin/HOD only; every download audit-logged. */
app.get('/api/students/cards/pdf', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const q = req.query || {};
  let list = (db().students || []).slice();
  const ids = String(q.ids || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (ids.length) list = list.filter((st) => ids.includes(st.id));
  const match = (field, val) => !val || String(field ?? '') === String(val);
  list = list.filter((st) => match(st.department, q.department) && match(st.program, q.program)
    && match(st.session, q.session) && match(st.semester, q.semester)
    && match(st.shift, q.shift) && match(st.group, q.group));
  if (q.activeOnly === '1') list = list.filter((st) => st.active !== false);
  list.sort((a, b) => String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }));
  if (list.length > 500) {
    return res.status(400).json({ ok: false, error: `${list.length} students match — please narrow the filters (maximum 500 cards per PDF).` });
  }
  const { buildIdCardsPdf } = require('./idCardsPdf');
  const subtitle = [q.department, q.program, q.session, q.semester ? `Semester ${q.semester}` : '', q.shift, q.group]
    .filter(Boolean).join(' · ') || 'All students';
  const buf = await buildIdCardsPdf(
    list.map((st) => ({ ...st, qrPayload: qrPayloadOf(st) })),
    { subtitle: `${subtitle} — ${list.length} card(s)` },
  );
  await addAudit({
    type: 'cards-pdf-download', ...auditActor(req),
    count: list.length,
    reason: `ID cards PDF downloaded (${list.length} card(s), ${subtitle})`,
  });
  store.persist();
  const fname = `RollSync-ID-Cards-${subtitle}`.replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 80);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition(`${fname}.pdf`));
  res.send(buf);
}));

app.get('/api/students/:id/card', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (req.actor.role === 'admin') {
    return res.json({ ok: true, studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll, student: safeStudent(st), card: cardView(st), ...cardHistoryView(st) });
  }
  if (req.actor.role === 'student' && req.actor.id === st.id) {
    return res.json({ ok: true, studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll, student: safeStudent(st), card: cardView(st) });
  }
  return res.status(403).json({ ok: false, error: 'Forbidden — card history is Admin/HOD only; a student can view his own current card.' });
}));

/* Single-card print (security-complete): bulk teacher responses no
   longer carry qrPayload, so printing/viewing ONE card goes through
   this route — Admin/HOD any student, a teacher only his assigned
   students (audit-logged, no GC Roll, no history), a student only
   himself. */
app.get('/api/students/:id/card-print', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (req.actor.role === 'admin') {
    return res.json({ ok: true, student: safeStudent(st), card: cardView(st) });
  }
  if (req.actor.role === 'student' && req.actor.id === st.id) {
    return res.json({ ok: true, student: safeStudent(st), card: cardView(st) });
  }
  if (req.actor.role === 'teacher') {
    if (!studentScopeAssigned(req.actor.record, st, await loadTeachingAssignments())) {
      return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
    }
    await addAudit({
      type: 'card-access', ...auditActor(req),
      studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
      reason: `Teacher viewed/printed QR ID card for ${st.name} (${st.collegeRoll})`,
    });
    store.persist();
    return res.json({ ok: true, student: safeStudent(st, { gcRoll: false }), card: cardView(st) });
  }
  return res.status(403).json({ ok: false, error: 'Forbidden — you cannot view this student card.' });
}));


/* Student photo (owner 2026-12-12, OPTIONAL): student uploads/replaces
   his OWN photo from his portal; Admin/HOD any student; teacher only
   assigned-scope students. GET same authorization. Audit-logged. */
app.get('/api/students/:id/photo', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (!(await canAccessStudentPhoto(req, st))) return res.status(403).json({ ok: false, error: 'Forbidden — you cannot view this student photo.' });
  if (!st.photo || !st.photo.dataBase64) return res.status(404).json({ ok: false, error: 'No photo on record for this student.' });
  res.json({ ok: true, mime: st.photo.mime, size: st.photo.size, uploadedAt: st.photo.uploadedAt, dataUrl: `data:${st.photo.mime};base64,${st.photo.dataBase64}` });
}));
app.post('/api/students/:id/photo', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (!(await canAccessStudentPhoto(req, st))) return res.status(403).json({ ok: false, error: 'Forbidden — you cannot change this student photo.' });
  const vp = validateStudentPhoto((req.body || {}).photo || req.body);
  if (vp.error) return res.status(400).json({ ok: false, error: vp.error });
  st.photo = studentPhotoRecord(vp, req.actor.id);
  await addAudit({ type: 'student-photo-upload', ...auditActor(req), studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll, reason: `Student photo ${req.actor.role === 'student' ? 'uploaded by student himself' : 'uploaded by staff'} (${vp.mime}, ${vp.size} bytes)` });
  store.persist();
  res.json({ ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher', qr: req.actor.role !== 'teacher' }) });
}));
app.delete('/api/students/:id/photo', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (!(await canAccessStudentPhoto(req, st))) return res.status(403).json({ ok: false, error: 'Forbidden — you cannot change this student photo.' });
  if (st.photo) {
    delete st.photo;
    await addAudit({ type: 'student-photo-remove', ...auditActor(req), studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll, reason: 'Student photo removed' });
    store.persist();
  }
  res.json({ ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher', qr: req.actor.role !== 'teacher' }) });
}));

/* Staff-issued student password reset code (DP-3): the Super Admin, or
   a teacher for a student in his assigned classes, generates a
   one-time 6-digit code. The PLAINTEXT code is returned exactly once
   (this response) so staff can hand it to the student; only its
   scrypt hash is stored, it expires after 30 minutes, and using it
   revokes the student's sessions (see /api/auth/student-reset-password). */
app.post('/api/students/:id/issue-reset-code', async (req, res) => {
  if (!requireStaff(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (req.actor.role === 'teacher' && !studentScopeAssigned(req.actor.record, st, await loadTeachingAssignments())) {
    return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
  }
  if (!isActive(st)) return res.status(400).json({ ok: false, error: 'This student is deactivated — reactivate the account before issuing a reset code.' });
  const code = String(crypto.randomInt(100000, 1000000));
  st.resetCodeHash = hashPassword(code);
  st.resetCodeExpiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  store.persist();
  await store.saveNow();
  await addAudit({
    type: 'student-reset-code-issued', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    reason: 'One-time password reset code issued (expires in 30 minutes)',
  });
  store.persist();
  res.json({ ok: true, code, expiresAt: st.resetCodeExpiresAt, studentName: st.name, collegeRoll: st.collegeRoll });
});

/* ---------------- Phase 8 (Part 2): HOD admin accounts ------------
   The Super Admin (and ONLY the Super Admin — requireSuperAdmin)
   manages admin accounts: HODs are created here with role 'hod'
   forced (a request body can never mint another superadmin), and
   the root Super Admin record can never be a target of edit /
   reset / deactivation through any route. There is deliberately
   NO delete route for admins — deactivation is the only removal,
   exactly like teachers and students. Every action is audited with
   the target named; passwords and codes never appear in a response
   (safeAdmin) or in the audit trail. */
function adminTargetOr404(req, res) {
  const t = adminById(req.params.id);
  if (!t) { res.status(404).json({ ok: false, error: 'Admin account not found' }); return null; }
  return t;
}
function refuseRootTarget(res, t) {
  if (t.role === 'superadmin') {
    res.status(403).json({ ok: false, error: 'The root Super Admin account cannot be changed from here.' });
    return true;
  }
  return false;
}
function activeDepartmentExists(name) {
  return ((db().academic && db().academic.departments) || []).some((d) => d.name === name && d.active !== false);
}

app.get('/api/admins', (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  res.json({ ok: true, admins: (db().admins || []).map(safeAdmin) });
});

app.post('/api/admins', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const loginId = String(b.loginId || '').trim();
  const department = String(b.department || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: 'Missing field: name' });
  if (!loginId) return res.status(400).json({ ok: false, error: 'Missing field: loginId' });
  const hodPwErr = staffPasswordError(b.password);
  if (hodPwErr) return res.status(400).json({ ok: false, error: hodPwErr });
  if (!department || !activeDepartmentExists(department)) {
    return res.status(400).json({ ok: false, error: 'Choose a valid department — the HOD\'s home department must be an active department in Academic Structure.' });
  }
  if (adminByLoginId(loginId)) return res.status(400).json({ ok: false, error: 'An admin with this Login ID already exists' });
  const hodPhone = String(b.phone || '').trim() ? canonicalPkPhone(b.phone) : '';
  if (String(b.phone || '').trim() && !hodPhone) return res.status(400).json({ ok: false, error: PHONE_ERROR });
  const hodEmail = String(b.email || '').trim().toLowerCase();
  if (!hodEmail) return res.status(400).json({ ok: false, error: 'Missing field: email — the HOD email is required for password-reset OTP.' });
  if (!mfa.isValidEmail(hodEmail)) return res.status(400).json({ ok: false, error: 'Email address does not look valid.' });
  const initialSecret = String(b.password);
  const linkedTeacherId = String(b.teacherId || '').trim();
  if (linkedTeacherId && !(db().teachers || []).some((t) => eqCI(t.teacherId, linkedTeacherId))) {
    return res.status(400).json({ ok: false, error: 'Linked teacher not found — choose an existing teacher record or leave it blank.' });
  }
  const a = {
    id: loginId, loginId, name, role: 'hod', department, phone: hodPhone, email: hodEmail,
    teacherId: linkedTeacherId ? (db().teachers.find((t) => eqCI(t.teacherId, linkedTeacherId)) || {}).teacherId : null,
    canManageTimetable: b.canManageTimetable === true,
    password: hashPassword(initialSecret),
    active: true, mustChangePassword: true,
    createdAt: new Date().toISOString(), lastLogin: null,
  };
  db().admins.push(a);
  await addAudit({
    type: 'admin-create', ...auditActor(req),
    reason: `HOD account created: ${a.name} (${a.loginId}), home department ${a.department} — full admin rights; must set his own password at first login`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, admin: safeAdmin(a) });
});

app.put('/api/admins/:id', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const t = adminTargetOr404(req, res); if (!t) return;
  if (refuseRootTarget(res, t)) return;
  const b = req.body || {};
  const next = { ...t };
  const changed = [];
  if (b.name !== undefined) {
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ ok: false, error: 'Name cannot be empty.' });
    if (name !== t.name) { next.name = name; changed.push('name'); }
  }
  if (b.department !== undefined) {
    const department = String(b.department || '').trim();
    if (!activeDepartmentExists(department)) {
      return res.status(400).json({ ok: false, error: 'Choose a valid department — it must be an active department in Academic Structure.' });
    }
    if (department !== t.department) { next.department = department; changed.push('department'); }
  }
  if (b.phone !== undefined) {
    const rawPhone = String(b.phone || '').trim();
    const canon = rawPhone ? canonicalPkPhone(rawPhone) : '';
    if (rawPhone && !canon) return res.status(400).json({ ok: false, error: PHONE_ERROR });
    if (canon !== String(t.phone || '')) { next.phone = canon; changed.push('phone'); }
  }
  if (b.teacherId !== undefined) {
    const tid = String(b.teacherId || '').trim();
    if (tid && !(db().teachers || []).some((t) => eqCI(t.teacherId, tid))) {
      return res.status(400).json({ ok: false, error: 'Linked teacher not found — choose an existing teacher record or leave it blank.' });
    }
    const resolved = tid ? (db().teachers.find((t) => eqCI(t.teacherId, tid)) || {}).teacherId : null;
    if (resolved !== (t.teacherId || null)) { next.teacherId = resolved; changed.push('linked teacher'); }
  }
  if (b.canManageTimetable !== undefined) {
    const grant = b.canManageTimetable === true;
    if (grant !== (t.canManageTimetable === true)) {
      next.canManageTimetable = grant;
      changed.push(grant ? 'timetable access GRANTED (can create/edit/publish timetable)' : 'timetable access REVOKED');
    }
  }
  if (b.email !== undefined) {
    const email = String(b.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ ok: false, error: 'Email is required — it cannot be removed (password-reset OTP is sent there).' });
    if (!mfa.isValidEmail(email)) return res.status(400).json({ ok: false, error: 'Email address does not look valid.' });
    if (emailTakenByAnother(email, { kind: 'admin', id: t.id }))
      return res.status(409).json({ ok: false, error: 'This email is already registered to another account.' });
    if (email !== String(t.email || '')) { next.email = email; changed.push('email'); }
  }
  Object.assign(t, next);
  if (changed.includes('email')) { delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken; }
  await addAudit({
    type: 'admin-edit', ...auditActor(req),
    reason: `HOD account edited: ${t.name} (${t.loginId || t.id})${changed.length ? ` — changed: ${changed.join(', ')}` : ' — no changes'}`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, admin: safeAdmin(t) });
});

/* Direct reset by the Super Admin (the alternative to the approved
   forgot-password flow): the new password is temporary — the HOD
   must replace it at next login — and every existing session of
   that admin dies immediately. */
app.post('/api/admins/:id/reset-password', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const t = adminTargetOr404(req, res); if (!t) return;
  if (refuseRootTarget(res, t)) return;
  const password = req.body && req.body.password;
  if (!password || !String(password).trim()) return res.status(400).json({ ok: false, error: 'New password is required' });
  const resetPwErr = staffPasswordError(password);
  if (resetPwErr) return res.status(400).json({ ok: false, error: resetPwErr });
  const newSecret = String(password);
  t.password = hashPassword(newSecret);
  t.mustChangePassword = true;
  delete t.resetCodeHash; delete t.resetCodeExpiresAt; delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken;
  await addAudit({
    type: 'admin-reset', ...auditActor(req),
    reason: `HOD password reset by Super Admin: ${t.name} (${t.loginId || t.id}) — all sessions signed out; must set his own password at next login`,
  });
  store.persist();
  await sessions.removeForUser('admin', t.id);
  await store.saveNow();
  res.json({ ok: true, loginId: t.loginId || t.id });
});

app.post('/api/admins/:id/deactivate', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const t = adminTargetOr404(req, res); if (!t) return;
  if (refuseRootTarget(res, t)) return;
  t.active = false;
  delete t.resetCodeHash; delete t.resetCodeExpiresAt; delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken;
  await addAudit({
    type: 'admin-deactivate', ...auditActor(req),
    reason: `HOD account deactivated: ${t.name} (${t.loginId || t.id}) — all sessions signed out; login refused until reactivated`,
  });
  store.persist();
  await sessions.removeForUser('admin', t.id);
  await store.saveNow();
  res.json({ ok: true, admin: safeAdmin(t) });
});

app.post('/api/admins/:id/reactivate', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const t = adminTargetOr404(req, res); if (!t) return;
  if (refuseRootTarget(res, t)) return;
  t.active = true;
  await addAudit({
    type: 'admin-reactivate', ...auditActor(req),
    reason: `HOD account reactivated: ${t.name} (${t.loginId || t.id})`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, admin: safeAdmin(t) });
});

/* Forgot-password decisions (Addendum 1): the Super Admin reviews
   pending HOD reset requests in the HODs section. Approving issues
   the one-time code — its PLAINTEXT is returned exactly once, in
   this response, for the Super Admin to hand to the HOD; only the
   scrypt hash is stored, it expires after 30 minutes, and redeeming
   it revokes every session of that admin. */
app.get('/api/admin-reset-requests', (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const list = [...(db().adminResetRequests || [])].reverse();
  res.json({ ok: true, requests: list });
});

app.post('/api/admin-reset-requests/:id/approve', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const r = (db().adminResetRequests || []).find((x) => x.id === req.params.id);
  if (!r) return res.status(404).json({ ok: false, error: 'Reset request not found' });
  if (r.status !== 'pending') return res.status(400).json({ ok: false, error: `This request is already ${r.status}.` });
  const t = adminById(r.adminId);
  if (!t || t.role === 'superadmin' || t.active === false) {
    return res.status(400).json({ ok: false, error: 'The account for this request can no longer be reset this way.' });
  }
  const code = String(crypto.randomInt(100000, 1000000));
  t.resetCodeHash = hashPassword(code);
  t.resetCodeExpiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  r.status = 'approved';
  r.decidedAt = new Date().toISOString();
  r.decidedBy = req.actor.id;
  store.persist();
  await store.saveNow();
  await addAudit({
    type: 'admin-reset-approved', ...auditActor(req),
    reason: `HOD password reset request approved for ${t.name} (${t.loginId || t.id}) — one-time code issued (expires in 30 minutes)`,
  });
  store.persist();
  res.json({ ok: true, code, expiresAt: t.resetCodeExpiresAt, loginId: t.loginId || t.id, name: t.name });
});

app.post('/api/admin-reset-requests/:id/reject', async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const r = (db().adminResetRequests || []).find((x) => x.id === req.params.id);
  if (!r) return res.status(404).json({ ok: false, error: 'Reset request not found' });
  if (r.status !== 'pending') return res.status(400).json({ ok: false, error: `This request is already ${r.status}.` });
  r.status = 'rejected';
  r.decidedAt = new Date().toISOString();
  r.decidedBy = req.actor.id;
  await addAudit({
    type: 'admin-reset-rejected', ...auditActor(req),
    reason: `HOD password reset request rejected for ${r.name} (${r.loginId})`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, request: r });
});

/* Teacher creation is a Super Admin action. The password is stored
   only as a scrypt hash. Phase 2 (GAP-006/GAP-019): the record also
   carries assignments + permission toggles + an active flag; initial
   values may be supplied in the body, otherwise the teacher starts
   active with default toggles and no assignments (the Super Admin
   assigns classes in Teacher Management before the teacher can mark). */
app.post('/api/teachers', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const required = ['name', 'teacherId', 'department', 'shift', 'password', 'email'];
  for (const f of required) if (!b[f] || !String(b[f]).trim()) return res.status(400).json({ ok: false, error: `Missing field: ${f}` });
  /* Phase 2 security (DP-H): staff policy at creation (this route
     previously had no password check at all). */
  const teacherPwErr = staffPasswordError(b.password);
  if (teacherPwErr) return res.status(400).json({ ok: false, error: teacherPwErr });
  if (db().teachers.some((t) => eqCI(t.teacherId, b.teacherId)))
    return res.status(400).json({ ok: false, error: 'A teacher with this Teacher ID already exists' });
  const assignments = validAssignments(b.assignments);
  if (assignments === null) return res.status(400).json({ ok: false, error: 'Invalid assignments — each assignment needs a department, session and shift.' });
  const createAssignRefErr = assignmentRefError(assignments);
  if (createAssignRefErr) return res.status(400).json({ ok: false, error: createAssignRefErr });
  /* Phase 10A: profile fields + department memberships. */
  const profile = teacherProfileFields(b, null, String(b.department).trim());
  if (profile.error) return res.status(400).json({ ok: false, error: profile.error });
  if (emailTakenByAnother(profile.fields.email)) {
    return res.status(409).json({ ok: false, error: 'This email is already registered to another account. Each person needs a unique email for password-reset OTP.' });
  }
  if (profile.fields.employeeId && db().teachers.some((x) => String(x.employeeId || '').toLowerCase() === profile.fields.employeeId.toLowerCase()))
    return res.status(409).json({ ok: false, error: `Employee ID "${profile.fields.employeeId}" is already used by another teacher.` });
  const t = {
    id: String(b.teacherId).trim(),
    teacherId: String(b.teacherId).trim(),
    name: String(b.name).trim(),
    department: String(b.department).trim(),
    shift: canonicalShiftName(b.shift),
    ...profile.fields,
    password: hashPassword(String(b.password)),
    active: true,
    lastLogin: null,
    /* Phase 7: a newly created teacher must set his own password at
       first login (see the requireAuth guard). */
    mustChangePassword: true,
    assignments,
    /* University platform: responsibilities are assigned only via
       POST /api/teachers/:id/responsibilities (Admin/HOD) — never
       from the create/edit body, and never implied by designation. */
    responsibilities: [],
    permissions: { ...TEACHER_PERMISSION_DEFAULTS, ...(b.permissions && typeof b.permissions === 'object' ? pickPermissions(b.permissions) : {}) },
  };
  db().teachers.push(t);
  await addAudit({
    type: 'teacher-create', ...auditActor(req),
    reason: `Teacher account created: ${t.name} (${t.teacherId})`,
  });
  store.persist();
  const { password: _pw, passwordResetOtp: _otp, passwordReset: _pr, passwordResetToken: _prt, ...safe } = t;
  res.json({ ok: true, teacher: safe });
}));

/* Validate/normalise an assignments array from a request body.
   Returns null when the shape is invalid. */
function validAssignments(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const a of input) {
    if (!a || !String(a.department || '').trim() || !String(a.session || '').trim() || !String(a.shift || '').trim()) return null;
    out.push({
      department: String(a.department).trim(),
      session: String(a.session).trim(),
      shift: canonicalShiftName(a.shift),
      subjects: Array.isArray(a.subjects) ? a.subjects.map((x) => String(x).trim()).filter(Boolean) : [],
    });
  }
  return out;
}
function pickPermissions(input) {
  const out = {};
  for (const k of Object.keys(TEACHER_PERMISSION_DEFAULTS)) {
    if (typeof input[k] === 'boolean') out[k] = input[k];
  }
  return out;
}

/* Super Admin: update a teacher — profile fields, assignments,
   permission toggles, and activation state (GAP-006/GAP-019).
   Deactivation revokes the teacher's sessions immediately and is
   audited as its own event; assignment/toggle changes are audited
   with a summary of what changed. */
app.put('/api/teachers/:id', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = db().teachers.find((x) => x.id === req.params.id || x.teacherId === req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  const b = req.body || {};
  /* B6: validate into `next`; assign only after every check passes. */
  const next = { ...t };
  const changed = [];
  if (b.name !== undefined && String(b.name).trim() && String(b.name).trim() !== t.name) { next.name = String(b.name).trim(); changed.push('name'); }
  if (b.department !== undefined && String(b.department).trim() && String(b.department).trim() !== t.department) { next.department = String(b.department).trim(); changed.push('department'); }
  if (b.shift !== undefined && String(b.shift).trim() && canonicalShiftName(b.shift) !== t.shift) { next.shift = canonicalShiftName(b.shift); changed.push('shift'); }
  /* Phase 10A: profile fields + memberships (home department after
     any department change above is always kept as a member). */
  if (b.email !== undefined && !String(b.email || '').trim()) {
    return res.status(400).json({ ok: false, error: 'Email is required — it cannot be removed (password-reset OTP is sent there).' });
  }
  if (['employeeId', 'email', 'phone', 'designation', 'qualification', 'employmentStatus', 'departmentMemberships'].some((f) => b[f] !== undefined)) {
    const profile = teacherProfileFields(b, t, next.department);
    if (profile.error) return res.status(400).json({ ok: false, error: profile.error });
    if (profile.fields.employeeId && db().teachers.some((x) => x.teacherId !== t.teacherId && String(x.employeeId || '').toLowerCase() === profile.fields.employeeId.toLowerCase()))
      return res.status(409).json({ ok: false, error: `Employee ID "${profile.fields.employeeId}" is already used by another teacher.` });
    if (profile.fields.email && emailTakenByAnother(profile.fields.email, { kind: 'teacher', id: t.teacherId }))
      return res.status(409).json({ ok: false, error: 'This email is already registered to another account.' });
    for (const f of Object.keys(profile.fields)) {
      if (JSON.stringify(profile.fields[f]) !== JSON.stringify(t[f] ?? (f === 'departmentMemberships' ? [] : ''))) {
        next[f] = profile.fields[f]; changed.push(f);
      }
    }
  } else if (b.department !== undefined && Array.isArray(t.departmentMemberships)
      && !t.departmentMemberships.some((d) => d.toLowerCase() === next.department.toLowerCase())) {
    next.departmentMemberships = [next.department, ...t.departmentMemberships];
    changed.push('departmentMemberships');
  }
  if (b.assignments !== undefined) {
    const assignments = validAssignments(b.assignments);
    if (assignments === null) return res.status(400).json({ ok: false, error: 'Invalid assignments — each assignment needs a department, session and shift.' });
    const assignRefErr = assignmentRefError(assignments);
    if (assignRefErr) return res.status(400).json({ ok: false, error: assignRefErr });
    if (JSON.stringify(assignments) !== JSON.stringify(t.assignments || [])) { next.assignments = assignments; changed.push('assignments'); }
  }
  if (b.permissions !== undefined && b.permissions && typeof b.permissions === 'object') {
    const nextPerms = { ...teacherPermissions(t), ...pickPermissions(b.permissions) };
    if (JSON.stringify(nextPerms) !== JSON.stringify(teacherPermissions(t))) { next.permissions = nextPerms; changed.push('permissions'); }
  }
  let activationEvent = null;
  if (b.active !== undefined && typeof b.active === 'boolean' && b.active !== (t.active !== false)) {
    next.active = b.active;
    activationEvent = b.active ? 'teacher-reactivate' : 'teacher-deactivate';
  }
  Object.assign(t, next);
  if (changed.includes('email')) { delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken; }
  if (activationEvent === 'teacher-deactivate') {
    delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken;
    await addAudit({
      type: 'teacher-deactivate', ...auditActor(req),
      reason: `Teacher deactivated: ${t.name} (${t.teacherId}) — sessions revoked; login, scanning, marking and leave decisions blocked`,
    });
    store.persist();
    await sessions.removeForUser('teacher', t.teacherId);
    await store.saveNow();
  } else {
    if (activationEvent === 'teacher-reactivate') {
      await addAudit({ type: 'teacher-reactivate', ...auditActor(req), reason: `Teacher reactivated: ${t.name} (${t.teacherId})` });
    }
    if (changed.length) {
      await addAudit({
        type: 'teacher-update', ...auditActor(req),
        reason: `Teacher updated: ${t.name} (${t.teacherId}) — changed: ${changed.join(', ')}`,
      });
    }
    store.persist();
  }
  const { password: _pw, passwordResetOtp: _otp, passwordReset: _pr, passwordResetToken: _prt, ...safe } = t;
  res.json({ ok: true, teacher: safe });
});

/* --------------------- Super Admin: teacher control -------------------- */

app.get('/api/admin/teachers', (req, res) => {
  if (!requireAdmin(req, res)) return;
  /* Phase 7 filters: search (name / Teacher ID substring),
     department (exact), status (active / inactive / all). */
  const q = req.query || {};
  let list = db().teachers;
  if (q.search) {
    const needle = String(q.search).toLowerCase();
    list = list.filter((t) => String(t.name || '').toLowerCase().includes(needle) || String(t.teacherId || '').toLowerCase().includes(needle));
  }
  if (q.department) list = list.filter((t) => t.department === String(q.department));
  if (q.status === 'active') list = list.filter((t) => t.active !== false);
  else if (q.status === 'inactive') list = list.filter((t) => t.active === false);
  res.json({ ok: true, teachers: list.map(({ password, passwordResetOtp, passwordReset, passwordResetToken, ...t }) => t) });
});

/* Phase 7 (G-11): there is deliberately NO teacher-delete route.
   The old DELETE /api/teachers/:id permanently destroyed the record
   (unaudited) and orphaned the teacher's lectures, timetable entries
   and subject assignments. Deactivation (PUT {active:false}) is the
   only removal path — the record, its history and its snapshots all
   survive. DELETE requests therefore 404 like any unknown route. */

app.post('/api/teachers/:id/reset-password', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = db().teachers.find((x) => x.id === req.params.id || x.teacherId === req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  const password = req.body && req.body.password;
  if (!password || !String(password).trim()) return res.status(400).json({ ok: false, error: 'New password is required' });
  const teacherResetPwErr = staffPasswordError(password);
  if (teacherResetPwErr) return res.status(400).json({ ok: false, error: teacherResetPwErr });
  t.password = hashPassword(String(password));
  delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken;
  /* Phase 7: an Admin-set password is temporary — the teacher must
     replace it with his own at next login. */
  t.mustChangePassword = true;
  await addAudit({
    type: 'teacher-password-reset', ...auditActor(req),
    reason: `Teacher password reset by Super Admin: ${t.name} (${t.teacherId}) — all sessions signed out`,
  });
  store.persist();
  // A reset replaces the credential, so every session the teacher
  // holds (authenticated under the old password) is signed out in the
  // sessions collection before we confirm.
  await sessions.removeForUser('teacher', t.teacherId);
  await store.saveNow();
  res.json({ ok: true, teacherId: t.teacherId });
});

/* ---------------- Phase 7: teacher reassignment (G-02/G-03) ------- */
/* Scope coverage for reassignment uses the SAME rule as marking:
   an assignment matching department+session+shift, whose subjects[]
   (when non-empty) includes the lecture/entry subject. */
const teacherCoversScope = (t, scope, tas = []) => !!t && scopeAssigned(t, scope, tas);
const findTeacher = (id) => db().teachers.find((x) => x.id === id || x.teacherId === id);

app.get('/api/teachers/:id/future-counts', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = findTeacher(req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  const today = todayStr();
  const lectures = (await records.listLectures())
    .filter((l) => l.teacherId === t.teacherId && lectureStatus(l) === 'Scheduled' && l.date >= today).length;
  const timetableEntries = timetableList()
    .filter((e) => e.teacherId === t.teacherId && e.active !== false && (!e.effectiveTo || e.effectiveTo >= today)).length;
  res.json({ ok: true, lectures, timetableEntries });
}));

/* B6/B7: relink teaching assignment to the NEW teacher (find or
   auto-create via the timetable auto-link), clash-check the new
   teacher, and move live session ownership on reassign. */
async function relinkAssignmentFor(scopeLike, to) {
  const probe = { ...scopeLike, teacherId: to.teacherId, teacherName: to.name, teachingAssignmentId: null };
  const subject = (scopeLike.subjectId ? db().subjects.find((x) => x.id === scopeLike.subjectId) : null)
    || db().subjects.find((x) => eqCI(x.name, scopeLike.subject)) || null;
  if (subject && !probe.subjectId) probe.subjectId = subject.id;
  await autoLinkTimetableAllocation(probe, subject);
  return { offeringId: probe.offeringId || scopeLike.offeringId || null, teachingAssignmentId: probe.teachingAssignmentId || null };
}
function updateSessionOwners(lectureId, to) {
  const d = db();
  (d.attendanceSessions || []).forEach((s) => { if (s.lectureId === lectureId) { s.teacherId = to.teacherId; s.teacherName = to.name; } });
  (d.digitalSessions || []).forEach((s) => { if (s.lectureId === lectureId) { s.teacherId = to.teacherId; } });
  (d.fingerprintSessions || []).forEach((s) => { if (s.lectureId === lectureId) { s.teacherId = to.teacherId; s.teacherName = to.name; } });
}
function timetableTeacherClash(entry, toTeacherId) {
  return timetableList().find((e) => e.id !== entry.id && e.active !== false && e.status !== 'archived'
    && e.teacherId === toTeacherId && e.day === entry.day
    && e.effectiveFrom <= entry.effectiveTo && entry.effectiveFrom <= e.effectiveTo
    && e.startTime < entry.endTime && entry.startTime < e.endTime
    && !groupsDisjoint(e, entry)) || null;
}
app.post('/api/teachers/:id/reassign-future', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const from = findTeacher(req.params.id);
  if (!from) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  const toId = String((req.body || {}).toTeacherId || '').trim();
  const to = db().teachers.find((x) => x.teacherId === toId);
  if (!to) return res.status(400).json({ ok: false, error: `Target teacher "${toId}" does not exist.` });
  if (to.active === false) return res.status(400).json({ ok: false, error: `Teacher ${to.name} (${to.teacherId}) is deactivated and cannot receive lectures.` });
  if (to.teacherId === from.teacherId) return res.status(400).json({ ok: false, error: 'Target teacher is the same teacher.' });
  const today = todayStr();
  const reassignTeachingAssignments = await loadTeachingAssignments();
  let movedLectures = 0; let skippedLectures = 0;
  for (const l of await records.listLectures()) {
    if (l.teacherId !== from.teacherId || lectureStatus(l) !== 'Scheduled' || l.date < today) continue;
    if (!teacherCoversScope(to, { department: l.department, programme: l.programme, session: l.session, semester: l.semester, shift: l.shift, groupId: l.groupId || null, subject: l.subject, offeringId: l.offeringId || null }, reassignTeachingAssignments)) { skippedLectures++; continue; }
    const clash = (await lectureSlotConflicts({ ...l, teacherId: to.teacherId, teacherName: to.name }, l.id)).some((c) => c.type === 'teacher-clash');
    if (clash) { skippedLectures++; continue; }
    try {
      const link = await relinkAssignmentFor(l, to);
      await records.updateLecture(l.id, { teacherId: to.teacherId, teacherName: to.name, ...link });
      updateSessionOwners(l.id, to);
      movedLectures++;
    } catch (err) {
      if (err && err.code === 11000) skippedLectures++; // another lecture owns that key for the target
      else throw err;
    }
  }
  let movedEntries = 0; let skippedEntries = 0;
  for (const e of timetableList()) {
    if (e.teacherId !== from.teacherId || e.active === false || (e.effectiveTo && e.effectiveTo < today)) continue;
    if (!teacherCoversScope(to, { department: e.department, programme: e.programme, session: e.session, semester: e.semester, shift: e.shift, groupId: e.groupId || null, subject: e.subject, offeringId: e.offeringId || null }, reassignTeachingAssignments)) { skippedEntries++; continue; }
    if (timetableTeacherClash(e, to.teacherId)) { skippedEntries++; continue; }
    const link = await relinkAssignmentFor(e, to);
    e.teacherId = to.teacherId; e.teacherName = to.name;
    e.offeringId = link.offeringId; e.teachingAssignmentId = link.teachingAssignmentId;
    movedEntries++;
  }
  await addAudit({
    type: 'teacher-reassign-future', ...auditActor(req),
    reason: `Future work reassigned ${from.name} (${from.teacherId}) → ${to.name} (${to.teacherId}): ${movedLectures} lecture(s) + ${movedEntries} timetable entr(ies) moved; ${skippedLectures} lecture(s) + ${skippedEntries} entr(ies) skipped (target not assigned to their class/subject)`,
    count: movedLectures + movedEntries,
  });
  store.persist();
  res.json({ ok: true, movedLectures, movedEntries, skippedLectures, skippedEntries });
}));

app.post('/api/admin/reset-demo', async (req, res) => {
  /* GAP-013 (DP-4): in production this route does not exist — the
     gate runs BEFORE the admin check so the answer is a plain 404,
     exactly like any unknown route. */
  if (!demoResetEnabled()) return res.status(404).json({ ok: false, error: 'Not found' });
  /* Wiping all data is root-only: an HOD's college-wide admin rights
     do not include demo reset. */
  if (!requireSuperAdmin(req, res)) return;
  /* Phase A: with demo logins switched off, demo reset (which
     recreates the published credentials and hands back a session)
     is refused too. */
  if (!demoLogins.demoLoginsEnabled()) return res.status(403).json(DEMO_LOGIN_OFF);
  const adminRecord = req.actor.record;
  store.reset();
  /* Phase 3: the record collections are reset to the seed's records
     too (a no-op in document mode, where the arrays ARE the store). */
  await records.replaceAll({ lectures: db().lectures, attendance: db().attendance, audit: db().audit, offerings: db().offerings || [], teachingAssignments: db().teachingAssignments || [] });
  /* Phase 7 sweep (G-17): the demo reset itself is a sensitive
     write — it leaves one audit entry in the fresh data saying so. */
  await addAudit({
    type: 'demo-reset', actorRole: 'admin', actorId: adminRecord.id, actorName: adminRecord.name,
    reason: 'Demo data reset to the original seed by the Super Admin',
  });
  // The reset wipes ALL sessions (including the caller's) from the
  // sessions collection — then hands back a fresh token for the same
  // Super Admin so his console keeps working.
  await sessions.clear();
  const token = await issueSession('admin', adminRecord.id, adminRecord.name);
  if (!token) return res.status(500).json(SESSION_CREATE_FAILED);
  // The wiped main document must be durable before the client starts
  // working against the fresh seed (the fresh session is already
  // durable — it lives in the sessions collection, not this document).
  await store.saveNow();
  const { password: _pw, ...safe } = (db().admins || [])[0] || adminRecord;
  return respondWithSession(req, res, { message: 'Demo data has been reset to the original seed.', admin: { ...safe, role: 'superadmin' } }, token);
});

/* Phase 9A (Final Audit §3): subject creation is Admin-only on EVERY
   path. The Register-tab path used to accept any staff token while
   Academic Structure required Admin — that inconsistency is closed:
   teachers see their assigned subjects but cannot create/edit them. */
app.post('/api/subjects', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ ok: false, error: 'Subject name is required.' });
  const name = String(b.name).trim();
  const department = String(b.department || '').trim();
  const code = String(b.code || '').trim();
  const programme = String(b.programme || b.program || '').trim();
  const semester = String(b.semester || '').trim();
  const session = String(b.session || '').trim();
  /* Phase 3 (GAP-016): subjects are database-managed records — a
     duplicate name within a department, or a duplicate code within
     its department+programme+semester context, is rejected. */
  const nameClash = subjectNameClash(name, department, b.shared === true, null);
  if (nameClash)
    return res.status(409).json({ ok: false, error: subjectNameClashError(nameClash, name, department) });
  if (code && subjectCodeClash({ department, code, programme, programmes: Array.isArray(b.programmes) ? b.programmes : undefined, shared: b.shared === true }, null))
    return res.status(409).json({ ok: false, error: `Subject code "${code}" is already used in this department for an overlapping programme.` });
  const teacherErr = subjectTeacherError(b.teacherId);
  if (teacherErr) return res.status(400).json({ ok: false, error: teacherErr });
  /* Phase 7 (S26): subject references must resolve. Phase 10A: the
     semester on a catalogue subject is the TYPICAL semester only
     (informational) — validated as a semester value when present,
     never a binding constraint. */
  const subRefErr = subjectRefError({ department, programme, semester });
  if (subRefErr) return res.status(400).json({ ok: false, error: subRefErr });
  const catalogue = catalogueFields(b, null, department);
  if (catalogue.error) return res.status(400).json({ ok: false, error: catalogue.error });
  const sub = { id: `SUB-${++db().counters.subject}`, name, department, code, session, active: true, teacherId: subjectTeacherIdOf(b), ...catalogue.fields };
  db().subjects.push(sub);
  /* Phase 7 (G-17): subject creation via this Register path is
     audited as 'subject-create', consistent with the Academic
     Structure path's 'academic-create'. */
  await addAudit({ type: 'subject-create', ...auditActor(req), reason: `Subject created: ${name} (${department})${sub && sub.shared ? ' — shared/common subject' : ''}` });
  store.persist();
  res.json({ ok: true, subject: sub });
}));

/* Admin/HOD redesign (2026-12-19): dedicated Subject Catalogue API.
   The catalogue page reads ONLY subject records from here — never
   students. Server-side search/filter/sort/pagination + summary.
   HOD is college-wide full admin (owner rule), so requireAdmin
   covers HOD; teachers/students are refused server-side. */
app.get('/api/subjects', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const all = db().subjects || [];
  const q = String(req.query.search || '').trim().toLowerCase();
  const type = String(req.query.type || '').trim();
  const status = String(req.query.status || '').trim();
  let rows = all.filter((x) =>
    (!q || `${x.name || ''} ${x.code || ''}`.toLowerCase().includes(q)) &&
    (!type || (x.subjectType || 'Theory') === type) &&
    (!status || (status === 'active' ? x.active !== false : x.active === false)));
  const sort = ['name', 'code', 'creditHours'].includes(req.query.sort) ? req.query.sort : 'name';
  const dir = req.query.order === 'desc' ? -1 : 1;
  rows = [...rows].sort((a, b) => dir * (sort === 'creditHours'
    ? (Number(a.creditHours) || 0) - (Number(b.creditHours) || 0)
    : String(a[sort] || '').localeCompare(String(b[sort] || ''))));
  const pageSize = Math.min(100, Math.max(5, parseInt(req.query.pageSize, 10) || 25));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const total = rows.length;
  res.json({ ok: true, total, page, pageSize,
    summary: { total: all.length, active: all.filter((x) => x.active !== false).length,
      inactive: all.filter((x) => x.active === false).length,
      theory: all.filter((x) => (x.subjectType || 'Theory') === 'Theory').length,
      practicalLab: all.filter((x) => ['Practical', 'Lab', 'Both'].includes(x.subjectType)).length },
    subjects: rows.slice((page - 1) * pageSize, page * pageSize) });
}));

/* Archive/restore: referenced subjects are never hard-deleted here;
   archiving keeps history/timetable references intact. */
app.post('/api/subjects/:id/archive', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const sub = (db().subjects || []).find((x) => x.id === req.params.id);
  if (!sub) return res.status(404).json({ ok: false, error: 'Subject not found.' });
  const archive = !(req.body && req.body.restore === true);
  let forced = null;
  if (archive && sub.active !== false) {
    const deps = await activeDependants('subjects', sub);
    if (Object.keys(deps).length) {
      const force = req.body && req.body.force === true;
      const reason = String((req.body && req.body.reason) || '').trim();
      if (!force || !reason) return dependantsRefusal(res, 'Subject', sub.name, deps);
      forced = { deps, reason };
    }
  }
  sub.active = !archive;
  sub.archivedAt = archive ? new Date().toISOString() : null;
  sub.updatedAt = new Date().toISOString();
  await addAudit({ type: archive ? 'subject-archive' : 'subject-restore', ...auditActor(req),
    reason: `Subject ${archive ? 'archived' : 'restored'}: ${sub.name}${sub.code ? ` (${sub.code})` : ''}${forced ? ` — FORCED with dependants ${JSON.stringify(forced.deps)}: ${forced.reason}` : ''}` });
  store.persist();
  res.json({ ok: true, subject: sub });
}));

/* Promotion history for the dedicated Student Promotion page —
   read from the append-only audit trail. */
app.get('/api/classes/promotion-history', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const all = await records.listAudit().catch(() => []);
  const rows = (all || []).filter((r) => r.type === 'class-semester-promotion').slice(-50).reverse();
  res.json({ ok: true, history: (rows || []).map((r) => ({ id: r.id, at: r.at, actorName: r.actorName || '', count: r.count ?? null, reason: r.reason || '' })) });
}));

/* ----------------------------- Settings ----------------------------- */

/* Phase 5: Settings carries the defaulter threshold AND the two
   attendance-policy toggles. The toggles are read by exactly one
   place — stats.policyOf — so dashboards, the student portal,
   Reports Center and exports all follow the same policy. Both
   default TRUE, which is the behaviour the system has always had. */
/* Phase 8: the WhatsApp alert configuration as a client may see it.
   The ZapClaw API key itself is NEVER part of this view — only
   whether one is saved (`whatsappConfigured`). */
function whatsappSettingsView() {
  const s = db().settings || {};
  /* Phase A (item 3): status only — the key itself (plaintext or
     ciphertext) is never part of this view. `whatsappKeySource`
     says where the effective key comes from; `settingsEncryption`
     is honest when no SETTINGS_ENCRYPTION_KEY is configured. */
  const resolved = secretBox.resolveSecret({ envName: 'ZAPCLAW_API_KEY', stored: s.whatsappZapclawApiKey });
  return {
    whatsappAlertsEnabled: s.whatsappAlertsEnabled === true,
    whatsappConfigured: !!resolved.value,
    whatsappKeyEncrypted: secretBox.isEncrypted(s.whatsappZapclawApiKey),
    whatsappKeySource: resolved.source,
    settingsEncryption: secretBox.encryptionStatus(),
    whatsappShortageTemplate: s.whatsappShortageTemplate || 'rollsync_attendance_shortage',
    whatsappWarningTemplate: s.whatsappWarningTemplate || 'rollsync_attendance_warning',
  };
}

function settingsView() {
  const policy = stats.policyOf(db());
  return {
    defaulterThreshold: defaulterThreshold(),
    lateCountsAsAttended: policy.lateCountsAsAttended,
    excludeApprovedLeave: policy.excludeApprovedLeave,
    workloadWarningAssignments: Number.isFinite(Number((db().settings || {}).workloadWarningAssignments)) ? Number(db().settings.workloadWarningAssignments) : 6,
    /* University platform: the configurable designation list. */
    designations: designationsList(),
    /* Dynamic QR late policy (effective value; null = Late marking
       disabled). dqLateAfterMinutes is hoisted from the Dynamic QR
       section below. */
    lateAfterMinutes: dqLateAfterMinutes(),
    teachingWeeks: teachingWeeks(),
    lectureUnitsPerCreditHour: lectureUnitsPerCreditHour(),
    ...whatsappSettingsView(),
  };
}

/* Master architecture (2026-12-15): read-only data-integrity scan —
   duplicate identifiers, orphan references, duplicate attendance.
   Admin/HOD only; changes nothing, returns counts + few examples. */
app.get('/api/admin/integrity', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const d = db();
  const dup = (rows, key) => {
    const seen = new Map(); const bad = [];
    for (const r of rows || []) {
      const v = String((r && r[key]) || '').trim().toLowerCase();
      if (!v) continue;
      if (seen.has(v)) bad.push(v); else seen.set(v, 1);
    }
    return [...new Set(bad)];
  };
  const checks = [];
  /* Owner 2026-12-17: every issue carries its SOLUTION — what to
     do next — never just a bare failure count. */
  const add = (name, examples, solution) => checks.push({
    name, count: examples.length, examples: examples.slice(0, 5),
    solution: solution || 'Open the record, correct the duplicate/missing link, or deactivate the mistaken record. If it has no linked history, Delete (type-name confirmation) removes it safely.',
  });
  add('Duplicate College Roll numbers', dup(d.students, 'collegeRoll'));
  add('Duplicate GC Roll numbers (when present)', dup(d.students, 'gcRoll'));
  add('Duplicate teacher employee IDs', dup(d.teachers, 'teacherId'));
  add('Duplicate registered emails (students)', dup(d.students, 'email'));
  add('Duplicate registered emails (teachers)', dup(d.teachers, 'email'));
  add('Duplicate subject codes in same department', (() => {
    const seen = new Map(); const bad = [];
    for (const sub of d.subjects || []) {
      const code = String(sub.code || '').trim().toLowerCase();
      if (!code) continue;
      const k = `${String(sub.department || '').toLowerCase()}|${code}`;
      if (seen.has(k)) bad.push(code); else seen.set(k, 1);
    }
    return [...new Set(bad)];
  })());
  add('Duplicate subject names (university-wide catalogue)', dup(d.subjects, 'name'),
    'One subject = one catalogue record. Rename or deactivate the duplicate; use the single record in every timetable.');
  add('Duplicate subject codes (university-wide)', dup(d.subjects, 'code'),
    'Give each subject a unique code in Subject Catalogue, or clear the code on the mistaken duplicate.');
  add('Duplicate teacher Employee IDs', dup(d.teachers, 'employeeId'));
  add('Duplicate HOD login IDs', dup(d.admins, 'loginId'));
  add('Duplicate emails across all accounts (student/teacher/HOD)', (() => {
    const seen = new Map(); const bad = [];
    for (const r of [...(d.students || []), ...(d.teachers || []), ...(d.admins || [])]) {
      const v = String((r && r.email) || '').trim().toLowerCase();
      if (!v) continue;
      if (seen.has(v)) bad.push(v); else seen.set(v, 1);
    }
    return [...new Set(bad)];
  })(), 'Each person needs a unique email for password-reset OTP. Correct the email on one of the accounts (Edit).');
  add('Students with more than one active primary device', (() => {
    const byStudent = new Map();
    for (const dev of d.studentDevices || []) {
      if (!dev.primary || dev.status === 'Revoked' || dev.status === 'Suspended') continue;
      byStudent.set(dev.studentId, (byStudent.get(dev.studentId) || 0) + 1);
    }
    return [...byStudent.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  })(), 'One student = one bound mobile. In Student Devices, revoke the extra device; replacement needs Admin/HOD approval.');
  add('Same device key bound to multiple students', (() => {
    const seen = new Map(); const bad = [];
    for (const dev of d.studentDevices || []) {
      if (dev.status === 'Revoked') continue;
      const k = String(dev.publicKeyFingerprint || dev.publicKeyPem || '').trim();
      if (!k) continue;
      if (seen.has(k) && seen.get(k) !== dev.studentId) bad.push(dev.studentId); else seen.set(k, dev.studentId);
    }
    return [...new Set(bad)];
  })(), 'A mobile can belong to one student only. Revoke the wrong binding in Student Devices, then register the correct mobile.');
  const deptNames = new Set(((d.academic && d.academic.departments) || []).map((x) => x.name));
  add('Students pointing at a missing department',
    (d.students || []).filter((st) => st.department && deptNames.size && !deptNames.has(st.department)).map((st) => st.collegeRoll));
  add('Teachers pointing at a missing department',
    (d.teachers || []).filter((t) => t.department && deptNames.size && !deptNames.has(t.department)).map((t) => t.teacherId));
  const subjectNames = new Set((d.subjects || []).map((x) => x.name));
  add('Timetable entries pointing at a missing subject',
    (d.timetable || []).filter((e) => e.subject && subjectNames.size && !subjectNames.has(e.subject)).map((e) => e.subject));
  const teacherIds = new Set((d.teachers || []).map((t) => t.teacherId));
  add('Timetable entries pointing at a missing teacher',
    (d.timetable || []).filter((e) => e.teacherId && !teacherIds.has(e.teacherId)).map((e) => e.teacherId));
  try {
    const lectures = await records.listLectures({});
    const attendance = await records.listAttendance({});
    const lectureIds = new Set((lectures || []).map((l) => l.id));
    const studentIds = new Set((d.students || []).map((st) => st.id));
    add('Attendance records pointing at a missing lecture',
      (attendance || []).filter((a) => a.lectureId && !lectureIds.has(a.lectureId)).map((a) => a.lectureId));
    add('Attendance records pointing at a missing student',
      (attendance || []).filter((a) => a.studentId && studentIds.size && !studentIds.has(a.studentId)).map((a) => a.studentId));
    const seenPair = new Map(); const dupPairs = [];
    for (const a of attendance || []) {
      const k = `${a.lectureId}|${a.studentId}`;
      if (seenPair.has(k)) dupPairs.push(k); else seenPair.set(k, 1);
    }
    add('Duplicate attendance (same student + lecture)', [...new Set(dupPairs)],
      'Attendance history is never auto-deleted. Use Attendance Corrections with a reason; the audit log keeps both states.');
    add('Duplicate lecture identity (same class/subject/teacher/date/slot)', (() => {
      const seen = new Map(); const bad = [];
      for (const l of lectures || []) {
        const k = records.lectureKeyOf(l);
        if (seen.has(k)) bad.push(k); else seen.set(k, 1);
      }
      return [...new Set(bad)];
    })(), 'Two lectures share one identity. Cancel the mistaken duplicate lecture with a reason; marked attendance stays in history.');
    add('Lectures sharing a no-slot identity (same class/subject/teacher/date, different slots)', (() => {
      /* Identity v3 is an OWNER decision (not done here): until then a
         no-slot marking lookup that matches several lectures is
         refused rather than guessed. This check lists the ambiguity. */
      const byBase = new Map();
      for (const l of lectures || []) {
        const base = records.lectureBaseKeyOf(l);
        if (!byBase.has(base)) byBase.set(base, new Set());
        byBase.get(base).add(records.lectureKeyOf(l));
      }
      return [...byBase.entries()].filter(([, keys]) => keys.size > 1).map(([base]) => base);
    })(), 'Same subject twice in one day: mark from My Lectures (the exact lecture) instead of the class roster. A permanent identity-v3 migration needs the owner approval first.');
    add('Timetable entries pointing at a missing room', (() => {
      const roomIds = new Set((((d.academic || {}).rooms) || []).map((r) => r.id));
      return (d.timetable || []).filter((e) => e.roomId && roomIds.size && !roomIds.has(e.roomId)).map((e) => e.roomId);
    })(), 'Edit the timetable entry and pick an existing room from Academic Setup (Rooms).');
    add('Timetable entries pointing at a missing class group', (() => {
      const groupIds = new Set((((d.academic || {}).groups) || []).map((g) => g.id));
      return (d.timetable || []).filter((e) => e.groupId && groupIds.size && !groupIds.has(e.groupId)).map((e) => e.groupId);
    })(), 'Edit the timetable entry and pick an existing class group, or clear the group for the whole class.');
  } catch (ex) {
    checks.push({ name: 'Attendance record checks', count: 1, examples: [String(ex.message || ex).slice(0, 80)] });
  }
  res.json({ ok: checks.every((c) => c.count === 0), checks, checkedAt: new Date().toISOString() });
}));

app.get('/api/settings', (req, res) => {
  if (!requireStaff(req, res)) return;
  res.json({ ok: true, ...settingsView() });
});

app.post('/api/settings', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const hasThreshold = b.defaulterThreshold !== undefined;
  const hasLate = b.lateCountsAsAttended !== undefined;
  const hasLeave = b.excludeApprovedLeave !== undefined;
  /* Phase 8: WhatsApp alert fields. `whatsappZapclawApiKey` is
     write-only: a non-empty string SAVES the key, an explicit null
     CLEARS it, and omitting the field leaves it untouched. The key
     value itself never appears in any response or audit entry. */
  const hasWaEnabled = b.whatsappAlertsEnabled !== undefined;
  const hasWaKey = b.whatsappZapclawApiKey !== undefined;
  const hasWaShortage = b.whatsappShortageTemplate !== undefined;
  const hasWaWarning = b.whatsappWarningTemplate !== undefined;
  const hasWorkload = b.workloadWarningAssignments !== undefined;
  const hasDesignations = b.designations !== undefined;
  /* Dynamic QR: minutes after lecture start (or session start) at
     which a scan counts Late; explicit null disables Late marking. */
  const hasLateAfter = b.lateAfterMinutes !== undefined;
  const hasDigital = b.digitalAttendance !== undefined;
  const hasTeachingWeeks = b.teachingWeeks !== undefined;
  const hasUnitsPerCredit = b.lectureUnitsPerCreditHour !== undefined;
  if (!hasThreshold && !hasLate && !hasLeave && !hasWaEnabled && !hasWaKey && !hasWaShortage && !hasWaWarning && !hasWorkload && !hasLateAfter && !hasDesignations && !hasDigital && !hasTeachingWeeks && !hasUnitsPerCredit) {
    return res.status(400).json({ ok: false, error: 'Nothing to update — send defaulterThreshold, lateCountsAsAttended, excludeApprovedLeave, workloadWarningAssignments, lateAfterMinutes, designations and/or the WhatsApp alert fields.' });
  }
  if (!db().settings) db().settings = {};
  const changes = [];
  if (hasThreshold) {
    const t = Number(b.defaulterThreshold);
    if (!Number.isFinite(t) || t < 1 || t > 100) return res.status(400).json({ ok: false, error: 'Defaulter threshold must be a number between 1 and 100.' });
    if (t !== defaulterThreshold()) changes.push(`defaulterThreshold: ${defaulterThreshold()} → ${t}`);
    db().settings.defaulterThreshold = t;
  }
  for (const key of ['lateCountsAsAttended', 'excludeApprovedLeave']) {
    if (b[key] === undefined) continue;
    if (typeof b[key] !== 'boolean') return res.status(400).json({ ok: false, error: `${key} must be true or false.` });
    const before = stats.policyOf(db())[key];
    if (b[key] !== before) changes.push(`${key}: ${before} → ${b[key]}`);
    db().settings[key] = b[key];
  }
  if (hasWaEnabled) {
    if (typeof b.whatsappAlertsEnabled !== 'boolean') return res.status(400).json({ ok: false, error: 'whatsappAlertsEnabled must be true or false.' });
    if (b.whatsappAlertsEnabled !== (db().settings.whatsappAlertsEnabled === true)) {
      changes.push(`whatsappAlertsEnabled: ${db().settings.whatsappAlertsEnabled === true} → ${b.whatsappAlertsEnabled}`);
    }
    db().settings.whatsappAlertsEnabled = b.whatsappAlertsEnabled;
  }
  /* Phase A (item 3) migrate-on-save: a legacy plaintext key is
     encrypted the first time settings are saved after a
     SETTINGS_ENCRYPTION_KEY is configured. No-op without a key. */
  if (!hasWaKey && db().settings.whatsappZapclawApiKey
    && !secretBox.isEncrypted(db().settings.whatsappZapclawApiKey)) {
    const migrated = secretBox.migrateStoredSecret(db().settings.whatsappZapclawApiKey);
    if (migrated !== db().settings.whatsappZapclawApiKey) {
      db().settings.whatsappZapclawApiKey = migrated;
      changes.push('WhatsApp API key encrypted at rest (AES-256-GCM)');
    }
  }
  if (hasWaKey) {
    if (b.whatsappZapclawApiKey === null) {
      if (db().settings.whatsappZapclawApiKey) changes.push('WhatsApp API key cleared');
      delete db().settings.whatsappZapclawApiKey;
    } else {
      const key = String(b.whatsappZapclawApiKey || '').trim();
      if (!key) return res.status(400).json({ ok: false, error: 'WhatsApp API key must not be empty — omit the field to keep the saved key, or send null to clear it.' });
      if (key.length > 512) return res.status(400).json({ ok: false, error: 'WhatsApp API key is too long.' });
      changes.push(db().settings.whatsappZapclawApiKey ? 'WhatsApp API key replaced' : 'WhatsApp API key saved');
      /* Encrypted at rest when a key is configured; plaintext only
         in the honest not-configured state (status says so). */
      db().settings.whatsappZapclawApiKey = secretBox.protectForStorage(key);
    }
  }
  for (const key of ['whatsappShortageTemplate', 'whatsappWarningTemplate']) {
    if (b[key] === undefined) continue;
    const name = String(b[key] || '').trim();
    if (!/^[a-z0-9_]{1,512}$/.test(name)) return res.status(400).json({ ok: false, error: `${key} must be a valid template name (lowercase letters, numbers and underscores).` });
    if (name !== db().settings[key]) changes.push(`${key}: ${db().settings[key] || '(default)'} → ${name}`);
    db().settings[key] = name;
  }
  if (hasWorkload) {
    const n = Number(b.workloadWarningAssignments);
    if (!Number.isInteger(n) || n < 1 || n > 100) return res.status(400).json({ ok: false, error: 'Workload warning threshold must be a whole number between 1 and 100 active teaching assignments.' });
    if (n !== settingsView().workloadWarningAssignments) changes.push(`workloadWarningAssignments: ${settingsView().workloadWarningAssignments} → ${n}`);
    db().settings.workloadWarningAssignments = n;
  }
  if (hasLateAfter) {
    if (b.lateAfterMinutes === null) {
      if (dqLateAfterMinutes() !== null) changes.push(`lateAfterMinutes: ${dqLateAfterMinutes()} → disabled`);
      db().settings.lateAfterMinutes = null;
    } else {
      const n = Number(b.lateAfterMinutes);
      if (!Number.isInteger(n) || n < 0 || n > 240) return res.status(400).json({ ok: false, error: 'Late-after minutes must be a whole number between 0 and 240, or null to disable Late marking.' });
      if (n !== dqLateAfterMinutes()) changes.push(`lateAfterMinutes: ${dqLateAfterMinutes()} → ${n}`);
      db().settings.lateAfterMinutes = n;
    }
  }
  if (hasDesignations) {
    /* University platform: replace the designation list wholesale.
       Removing a value that teachers still carry is allowed — those
       records keep the legacy value (readable/editable); only NEW
       designation values are validated against the list. */
    if (!Array.isArray(b.designations)) return res.status(400).json({ ok: false, error: 'Designations must be a list of designation names.' });
    const clean = [...new Map(b.designations.map((v) => String(v ?? '').trim()).filter(Boolean)
      .map((v) => [v.toLowerCase(), v])).values()];
    if (!clean.length) return res.status(400).json({ ok: false, error: 'Designations cannot be empty — send at least one designation name.' });
    if (clean.length > 50) return res.status(400).json({ ok: false, error: 'Designations can hold at most 50 values.' });
    if (clean.some((v) => v.length > 80)) return res.status(400).json({ ok: false, error: 'Each designation must be at most 80 characters.' });
    if (JSON.stringify(clean) !== JSON.stringify(designationsList())) {
      changes.push(`designations: ${designationsList().length} value(s) → ${clean.length} value(s) (${clean.join(', ')})`);
    }
    db().settings.designations = clean;
  }
  if (hasTeachingWeeks) {
    const n = Number(b.teachingWeeks);
    if (!Number.isInteger(n) || n < 1 || n > 52) return res.status(400).json({ ok: false, error: 'Teaching weeks must be a whole number between 1 and 52.' });
    if (n !== teachingWeeks()) changes.push(`teachingWeeks: ${teachingWeeks()} → ${n}`);
    db().settings.teachingWeeks = n;
  }
  if (hasUnitsPerCredit) {
    const n = Number(b.lectureUnitsPerCreditHour);
    if (!Number.isInteger(n) || n < 1 || n > 52) return res.status(400).json({ ok: false, error: 'Lecture units per credit hour must be a whole number between 1 and 52.' });
    if (n !== lectureUnitsPerCreditHour()) changes.push(`lectureUnitsPerCreditHour: ${lectureUnitsPerCreditHour()} → ${n}`);
    db().settings.lectureUnitsPerCreditHour = n;
  }
  if (hasDigital) {
    const v = b.digitalAttendance;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return res.status(400).json({ ok: false, error: 'digitalAttendance must be an object.' });
    const cur = (db().settings.digitalAttendance && typeof db().settings.digitalAttendance === 'object') ? db().settings.digitalAttendance : {};
    const next = { ...cur };
    if (v.participationChallenges !== undefined) {
      const n = Number(v.participationChallenges);
      if (!Number.isInteger(n) || n < 0 || n > 5) return res.status(400).json({ ok: false, error: 'Participation challenges must be a whole number between 0 and 5.' });
      next.participationChallenges = n;
    }
    if (v.challengeExpirySeconds !== undefined) {
      const n = Number(v.challengeExpirySeconds);
      if (!Number.isInteger(n) || n < 30 || n > 900) return res.status(400).json({ ok: false, error: 'Challenge expiry must be between 30 and 900 seconds.' });
      next.challengeExpirySeconds = n;
    }
    if (v.attestationPolicy !== undefined) {
      if (!['limited-allowed', 'required'].includes(v.attestationPolicy)) return res.status(400).json({ ok: false, error: 'Attestation policy must be limited-allowed or required.' });
      next.attestationPolicy = v.attestationPolicy;
    }
    if (v.countsAsPresent !== undefined) {
      if (typeof v.countsAsPresent !== 'boolean') return res.status(400).json({ ok: false, error: 'countsAsPresent must be true or false.' });
      next.countsAsPresent = v.countsAsPresent;
    }
    if (v.geofence !== undefined) {
      if (!v.geofence || typeof v.geofence !== 'object' || Array.isArray(v.geofence)) return res.status(400).json({ ok: false, error: 'digitalAttendance.geofence must be an object.' });
      const g = { ...((cur.geofence && typeof cur.geofence === 'object') ? cur.geofence : {}) };
      /* Phase B audit — owner GPS policy is a hard ceiling, not a
         suggestion: Practical indoor policy: usable accuracy <= 150 m and a fix no
         older than 30 s, everywhere. Settings may only TIGHTEN
         those numbers; loosening is refused plainly (and daSettings
         clamps legacy stored values the same way). */
      const GEO_CAPS = { normalAccuracyM: 150, maxFixAgeSeconds: 30 };
      for (const key of ['normalAccuracyM', 'pendingAccuracyM', 'maxFixAgeSeconds', 'maxSpeedMps']) {
        if (v.geofence[key] === undefined) continue;
        const n = Number(v.geofence[key]);
        if (!Number.isFinite(n) || n <= 0 || n > 1000) return res.status(400).json({ ok: false, error: `geofence.${key} must be a positive number.` });
        if (GEO_CAPS[key] && n > GEO_CAPS[key]) return res.status(400).json({ ok: false, error: `geofence.${key} cannot exceed ${GEO_CAPS[key]} — the classroom GPS policy (usable accuracy <= 150 m, fix age <= 30 s) can only be tightened, never loosened.` });
        g[key] = n;
      }
      next.geofence = g;
    }
    if (v.checkInWindow !== undefined) {
      if (!v.checkInWindow || typeof v.checkInWindow !== 'object' || Array.isArray(v.checkInWindow)) return res.status(400).json({ ok: false, error: 'digitalAttendance.checkInWindow must be an object.' });
      const w = { ...((cur.checkInWindow && typeof cur.checkInWindow === 'object') ? cur.checkInWindow : {}) };
      for (const key of ['openBeforeMinutes', 'closeAfterMinutes']) {
        if (v.checkInWindow[key] === undefined) continue;
        const n = Number(v.checkInWindow[key]);
        if (!Number.isFinite(n) || n < 0 || n > 240) return res.status(400).json({ ok: false, error: `checkInWindow.${key} must be between 0 and 240.` });
        w[key] = n;
      }
      next.checkInWindow = w;
    }
    if (JSON.stringify(next) !== JSON.stringify(cur)) changes.push(`digitalAttendance: ${JSON.stringify(cur)} → ${JSON.stringify(next)}`);
    db().settings.digitalAttendance = next;
  }
  if (changes.length) {
    await addAudit({ type: 'settings-change', ...auditActor(req), reason: `Settings changed — ${changes.join('; ')}` });
  }
  store.persist();
  res.json({ ok: true, ...settingsView() });
}));


/* ===== Credit-hour lecture planning (owner 2026-12-19) =====
   1 credit hour = 16 lecture units per semester by default;
   teaching weeks default 16. Both Admin-configurable in Settings.
   A session may occupy consecutive periods: explicit lectureUnits
   on the entry wins, otherwise duration/50min rounded (50m=1,
   100m practical=2). Only Closed/completed lectures count as
   completed units — cancelled/scheduled/open never do. */
function teachingWeeks() { const n = Number((db().settings || {}).teachingWeeks); return Number.isInteger(n) && n >= 1 && n <= 52 ? n : 16; }
function lectureUnitsPerCreditHour() { const n = Number((db().settings || {}).lectureUnitsPerCreditHour); return Number.isInteger(n) && n >= 1 && n <= 52 ? n : 16; }
const requiredLectureUnits = (creditHours) => (Number.isFinite(Number(creditHours)) && Number(creditHours) > 0 ? Math.round(Number(creditHours) * lectureUnitsPerCreditHour()) : null);
function entryLectureUnits(e) {
  const explicit = Number(e && e.lectureUnits);
  if (Number.isInteger(explicit) && explicit >= 1 && explicit <= 8) return explicit;
  const mins = (t) => { const m = /^(\d{2}):(\d{2})$/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const a = mins(e && e.startTime); const b = mins(e && e.endTime);
  if (a === null || b === null || b <= a) return 1;
  return Math.max(1, Math.min(8, Math.round((b - a) / 50)));
}
const lectureUnitsOf = (l) => entryLectureUnits(l);
async function creditHourPlan(q = {}) {
  const weeks = teachingWeeks();
  let entries = timetableList().filter((e) => e.active !== false && e.status !== 'archived');
  for (const f of ['session', 'semester', 'shift', 'department', 'programme', 'teacherId']) {
    if (q[f]) entries = entries.filter((e) => ttSame(e[f], q[f]));
  }
  const lectures = await records.listLectures({});
  const groups = new Map();
  for (const e of entries) {
    const k = [e.department, e.programme, e.session, e.semester, e.shift, e.groupId || '', e.subjectId || e.subject].join('|');
    if (!groups.has(k)) {
      const subj = (e.subjectId && (db().subjects || []).find((x) => x.id === e.subjectId))
        || (db().subjects || []).find((x) => x.name === e.subject) || {};
      groups.set(k, { department: e.department, programme: e.programme, session: e.session, semester: e.semester,
        shift: e.shift, groupId: e.groupId || null, groupName: e.groupName || '', subjectId: e.subjectId || subj.id || null,
        subject: e.subject, subjectCode: e.subjectCode || subj.code || '', creditHours: subj.creditHours ?? null,
        lectureType: e.lectureType || 'Theory', teachers: new Set(), rooms: new Set(), entryIds: [],
        weeklyUnits: 0, publishedWeeklyUnits: 0, draftWeeklyUnits: 0, completedUnits: 0, cancelledUnits: 0 });
    }
    const g = groups.get(k); const u = entryLectureUnits(e);
    g.weeklyUnits += u; if (entryPublished(e)) g.publishedWeeklyUnits += u; else g.draftWeeklyUnits += u;
    g.teachers.add(e.teacherName || e.teacherId); if (e.room) g.rooms.add(e.room); g.entryIds.push(e.id);
  }
  for (const l of lectures || []) {
    for (const g of groups.values()) {
      if (!(ttSame(l.department, g.department) && ttSame(l.programme, g.programme) && ttSame(l.session, g.session)
        && ttSame(l.semester, g.semester) && ttSame(l.shift, g.shift) && (l.groupId || null) === g.groupId
        && (g.subjectId ? l.subjectId === g.subjectId : ttSame(l.subject, g.subject)))) continue;
      if (lectureStatus(l) === 'Closed' || l.status === 'Completed') g.completedUnits += lectureUnitsOf(l);
      else if (lectureStatus(l) === 'Cancelled') g.cancelledUnits += lectureUnitsOf(l);
    }
  }
  const rows = [...groups.values()].map((g) => {
    const required = requiredLectureUnits(g.creditHours);
    const scheduled = g.weeklyUnits * weeks;
    const weeklyTarget = required === null ? null : Math.round((required / weeks) * 100) / 100;
    const warning = required === null ? 'Credit hours not recorded for this subject — set them in Subject Catalogue.'
      : scheduled < required ? `Scheduled lecture units are below the required semester target (${scheduled} of ${required}).`
      : scheduled > required ? `Scheduled lecture units exceed the required semester target (${scheduled} of ${required}).` : null;
    return { ...g, teachers: [...g.teachers], rooms: [...g.rooms], requiredUnits: required,
      scheduledUnits: scheduled, weeklyTarget, remainingUnits: required === null ? null : Math.max(0, required - g.completedUnits),
      progressPercent: required ? Math.round((g.completedUnits / required) * 1000) / 10 : null,
      shortfallUnits: required === null ? null : Math.max(0, required - scheduled),
      excessUnits: required === null ? null : Math.max(0, scheduled - required), warning };
  }).sort((a, b) => `${a.programme}|${a.semester}|${a.subject}`.localeCompare(`${b.programme}|${b.semester}|${b.subject}`));
  const workloadMap = new Map(); const roomMap = new Map();
  for (const e of entries) {
    const u = entryLectureUnits(e);
    const w = workloadMap.get(e.teacherId) || { teacherId: e.teacherId, teacherName: e.teacherName || e.teacherId, weeklyUnits: 0, entries: 0, classes: new Set(), subjects: new Set() };
    w.weeklyUnits += u; w.entries++; w.classes.add(`${e.programme} Sem ${e.semester} ${e.shift}`); w.subjects.add(e.subject); workloadMap.set(e.teacherId, w);
    if (e.room) { const r = roomMap.get(e.room) || { room: e.room, weeklyUnits: 0, entries: 0 }; r.weeklyUnits += u; r.entries++; roomMap.set(e.room, r); }
  }
  return { teachingWeeks: weeks, lectureUnitsPerCreditHour: lectureUnitsPerCreditHour(), rows,
    shortfall: rows.filter((r) => r.shortfallUnits > 0), excess: rows.filter((r) => r.excessUnits > 0),
    workload: [...workloadMap.values()].map((w) => ({ ...w, classes: [...w.classes], subjects: [...w.subjects] })).sort((a, b) => b.weeklyUnits - a.weeklyUnits),
    roomUtilization: [...roomMap.values()].sort((a, b) => b.weeklyUnits - a.weeklyUnits) };
}

/* ================= Phase 4: timetable & lecture lifecycle ================= */
/* GAP-009 + GAP-010. A TIMETABLE entry is the recurring weekly rule
   (Admin-managed, stored in the main document); a LECTURE is an actual
   instance in the records layer, generated from an entry or created
   ad hoc by the marking flow. Lecture lifecycle:
     Scheduled → Open → Closed        (+ Cancelled from Scheduled/Open)
   Attendance is accepted only while a lecture is Open. A Closed
   lecture reopens by its teacher the same day until 23:59 PKT
   (Admin/HOD anytime), with a reason. Cancelled
   and not-yet-held Scheduled lectures never count in attendance
   percentages (see stats.js). */

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LECTURE_STATUSES = ['Scheduled', 'Open', 'Closed', 'Cancelled'];
/* A record created before the lifecycle existed carries no status: it
   was held and marked under the old flow, so it reads as Closed. */
const lectureStatus = (l) => (l && LECTURE_STATUSES.includes(l.status) ? l.status : 'Closed');
/* A6 lazy auto-close: an Open lecture closes at
   min(endTime + grace, 23:59:59 PKT on the opened day) — checked
   lazily on mark/scan/check-in paths (no cron dependency). Grace:
   settings.autoCloseGraceMinutes, default 30, bounded 0..240.
   Settled guard: a lecture deliberately opened/reopened AFTER
   end+grace (Open = live now, same-day reopen) runs to 23:59:59 of
   the opened day instead of closing under the teacher. */
function autoCloseDeadline(lecture) {
  const openedDay = pktDateOf(lecture.reopenedAt || lecture.openedAt) || lecture.date || todayStr();
  const dayEnd = new Date(`${openedDay}T23:59:59+05:00`).getTime();
  if (!lecture.endTime || !/^\d{2}:\d{2}/.test(lecture.endTime)) return dayEnd;
  const graceRaw = Number((db().settings || {}).autoCloseGraceMinutes);
  const grace = Number.isFinite(graceRaw) ? Math.min(240, Math.max(0, graceRaw)) : 30;
  const endGrace = new Date(`${lecture.date}T${lecture.endTime.slice(0, 5)}:00+05:00`).getTime() + grace * 60000;
  const lastOpened = Date.parse(lecture.reopenedAt || lecture.openedAt || '');
  if (Number.isFinite(lastOpened) && lastOpened > endGrace) return dayEnd;
  return Math.min(endGrace, dayEnd);
}
async function maybeAutoCloseLecture(req, lecture) {
  if (!lecture || lectureStatus(lecture) !== 'Open') return lecture;
  if (Date.now() <= autoCloseDeadline(lecture)) return lecture;
  const updated = await records.updateLecture(lecture.id, {
    status: 'Closed', closedBy: 'system', closedByName: 'Auto-close',
    closedAt: new Date().toISOString(), autoClosed: true,
  });
  /* Close every live session kind for the lecture. (GPS session
     REOPEN is Phase 2 — not touched here.) */
  const d = db();
  (d.digitalSessions || []).forEach((s) => { if (s.lectureId === lecture.id && s.status === 'Open') { s.status = 'Closed'; s.closedAt = new Date().toISOString(); s.closedBy = 'system'; } });
  (d.attendanceSessions || []).forEach((s) => { if (s.lectureId === lecture.id && s.status === 'Active') { s.status = 'Ended'; s.endedAt = new Date().toISOString(); s.endedBy = 'system'; } });
  (d.fingerprintSessions || []).forEach((s) => { if (s.lectureId === lecture.id && s.status === 'Active') { s.status = 'Ended'; s.endedAt = new Date().toISOString(); s.endedBy = 'system'; } });
  await addAudit({ type: 'lecture-auto-close', actorRole: 'system', actorId: 'system', actorName: 'Auto-close',
    lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: `Lecture auto-closed: ${lecture.subject} (${lecture.date}) passed its end time + grace / opened-day deadline; digital, Dynamic QR and fingerprint sessions closed.` });
  if (typeof backfillLeaveForLecture === 'function') await backfillLeaveForLecture(updated);
  store.persist();
  return updated;
}
/* B5 shared marking transition for card / fingerprint / Dynamic QR /
   digital check-in: NEVER overwrites Leave; Absent -> Present/Late
   transitions; the original method/time are preserved on the record
   and in the audit. Returns { outcome, record }. */
async function applyMarkingTransition({ req, lecture, student, existing, newStatus, method, extra = {}, reason }) {
  if (existing && existing.status === 'Leave') return { outcome: 'leave-protected', record: existing };
  if (existing && existing.status === newStatus) return { outcome: 'already', record: existing };
  if (existing) {
    const record = await records.updateAttendance(existing.id, {
      status: newStatus, method, attendanceSource: method, markedAt: new Date().toISOString(), ...extra,
      originalMethod: existing.originalMethod || existing.method || 'Unknown',
      originalMarkedAt: existing.originalMarkedAt || existing.markedAt || null,
      originalStatus: existing.originalStatus || existing.status,
    });
    await addAudit({ type: 'attendance-correction', ...(req ? auditActor(req) : { actorRole: 'system', actorId: 'system', actorName: 'System' }),
      studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      lectureId: lecture.id, ...lectureSnapshot(lecture),
      oldStatus: existing.status, newStatus,
      originalMethod: record.originalMethod, originalMarkedAt: record.originalMarkedAt,
      reason: reason || `Attendance changed from ${existing.status} to ${newStatus} (${method})` });
    return { outcome: 'updated', record };
  }
  const { record, inserted } = await records.insertAttendance({
    id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id,
    status: newStatus, method, attendanceSource: method, markedAt: new Date().toISOString(), ...extra,
  });
  return { outcome: inserted ? 'inserted' : 'already', record };
}
const dayNameOf = (dateStr) => DAY_NAMES[new Date(`${dateStr}T12:00:00Z`).getUTCDay()];
const isDateStr = (s) => {
  /* A5: strict calendar date — 2026-02-31 must not roll over to March. */
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const isTimeStr = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ''));
const addDays = (dateStr, n) => { const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const GENERATION_HORIZON_DAYS = 30;

function timetableList() {
  if (!Array.isArray(db().timetable)) db().timetable = [];
  /* Phase 10D: legacy entries (pre-builder) are published revision 1. */
  for (const e of db().timetable) {
    if (!e.status) e.status = 'published';
    if (!Number.isFinite(Number(e.revision))) e.revision = 1;
    if (!Array.isArray(e.revisions)) e.revisions = [];
    if (!e.lectureType) e.lectureType = 'Theory';
    if (e.period === undefined) e.period = null;
  }
  return db().timetable;
}
const entryPublished = (e) => !e.status || e.status === 'published';
function timetablePublications() {
  if (!Array.isArray(db().timetablePublications)) db().timetablePublications = [];
  return db().timetablePublications;
}

/* Validate a timetable entry body (create + edit). Returns { entry }
   or { status, error }. Every rule is enforced here, on the server:
   field presence, semester/time/date sanity, end after start,
   effective range order, teacher exists and is active, subject exists
   and is active, and — among ACTIVE entries whose effective ranges
   overlap — duplicate, teacher-conflict and class-conflict checks. */
/* Phase 10C group partitions: the college timetable runs disjoint
   groups (1-3 beside 4-6, or 1 beside 2-3 beside 4-6) in parallel.
   Two grouped entries conflict only when their groups overlap; a
   whole-class entry overlaps every group. Numeric ranges are parsed;
   differently-named non-numeric groups are distinct student sets. */
function groupRange(name) {
  const m = /^(\d+)\s*-\s*(\d+)$/.exec(String(name || '').trim());
  if (m) { const a = Number(m[1]); const b = Number(m[2]); return [Math.min(a, b), Math.max(a, b)]; }
  const one = /^(\d+)$/.exec(String(name || '').trim());
  return one ? [Number(one[1]), Number(one[1])] : null;
}
function groupsDisjoint(a, b) {
  /* A1: the split-class exemption applies ONLY inside one exact class
     (same department + programme + session + semester + shift). Two
     grouped entries of DIFFERENT classes are never exempted from
     teacher/room conflict checks by their group names. */
  const prog = (x) => x.programme || x.program || '';
  if (!eqCI(a.department, b.department) || !eqCI(prog(a), prog(b))
    || !eqCI(a.session, b.session) || !eqCI(a.semester, b.semester)
    || !eqCI(a.shift, b.shift)) return false;
  if (!a.groupId || !b.groupId || a.groupId === b.groupId) return false;
  const ra = groupRange(a.groupName); const rb = groupRange(b.groupName);
  if (ra && rb) return ra[1] < rb[0] || rb[1] < ra[0];
  return true;
}

/* Simplified academic structure (2026-12-16): Subject Offerings and
   Teaching Assignments are no longer admin-facing modules. Teacher
   allocation happens directly inside Timetable Management — the
   admin picks subject + teacher + room on the entry itself. The
   internal offering/assignment records (which teacher scope,
   reports and historical attendance reference) are resolved or
   created silently here, invisible to the admin. Legacy records
   are preserved untouched; nothing is deleted. */
async function autoLinkTimetableAllocation(entry, subject) {
  if (!db().counters) db().counters = {};
  const now = new Date().toISOString();
  if (!entry.offeringId) {
    const all = await records.listOfferings();
    const match = all.find((o) => o.active !== false && o.subjectId === entry.subjectId
      && o.department === entry.department && o.programme === entry.programme
      && o.session === entry.session && o.semester === entry.semester
      && o.shift === entry.shift && (o.groupId || null) === (entry.groupId || null));
    if (match) entry.offeringId = match.id;
    else {
      db().counters.offering = (db().counters.offering || 0) + 1;
      const doc = {
        id: `OFF-${db().counters.offering}`,
        department: entry.department, programme: entry.programme,
        session: entry.session, semester: entry.semester, shift: entry.shift,
        academicYear: '', effectiveFrom: null, effectiveTo: null,
        subjectId: entry.subjectId, subjectName: entry.subject,
        subjectCode: entry.subjectCode || '', subjectType: (subject && subject.subjectType) || 'Theory',
        subjectShared: true, subjectDepartment: (subject && subject.department) || '',
        groupId: entry.groupId || null, groupName: entry.groupName || '',
        status: 'Active', active: true, autoCreated: true, source: 'timetable',
        createdAt: now, updatedAt: now, createdBy: 'timetable', createdByName: 'Timetable Management',
      };
      const { offering } = await records.createOffering(doc);
      entry.offeringId = offering.id;
    }
  }
  if (!entry.teachingAssignmentId) {
    const all = await records.listTeachingAssignments();
    const match = all.find((a) => a.active !== false && a.teacherId === entry.teacherId
      && a.offeringId === entry.offeringId);
    if (match) entry.teachingAssignmentId = match.id;
    else {
      db().counters.teachingAssignment = (db().counters.teachingAssignment || 0) + 1;
      const doc = {
        id: `TA-${db().counters.teachingAssignment}`,
        teacherId: entry.teacherId, teacherName: entry.teacherName,
        offeringId: entry.offeringId,
        subjectId: entry.subjectId, subjectName: entry.subject,
        subjectCode: entry.subjectCode || '', subjectType: (subject && subject.subjectType) || 'Theory',
        department: entry.department, programme: entry.programme,
        session: entry.session, semester: entry.semester, shift: entry.shift,
        groupId: entry.groupId || null, groupName: entry.groupName || '',
        startDate: null, endDate: null, status: 'Active', active: true,
        assignmentRole: 'Lead Teacher', autoCreated: true, source: 'timetable',
        createdAt: now, updatedAt: now, createdBy: 'timetable', createdByName: 'Timetable Management',
      };
      const { assignment } = await records.createTeachingAssignment(doc);
      entry.teachingAssignmentId = assignment.id;
    }
  }
  store.persist();
}

/* Phase B audit — classroom identity is the room RECORD ID, not its
   label. Two rooms can share a label in legacy data ("24" in two
   blocks); matching by name alone silently merged them for room
   conflicts and GPS geofences. Resolution rules, everywhere:
   - an explicit roomId must name a real room record (active, unless
     the record being edited already pointed at it);
   - a bare room NAME resolves to an ID only when exactly one active
     room carries it; several matches = ambiguous, refused plainly
     (never "first match wins");
   - a name with no room record stays a legacy free-text room
     (roomId null) so old entries keep working; it can conflict by
     name with other legacy entries but can never match a GPS
     geofence (fail-closed — see daGeofenceForLecture). */
function resolveRoomRef(input, opts = {}) {
  const roomId = String((input && (input.roomId || input.classroomId)) || '').trim() || null;
  const roomName = String((input && input.room) || '').trim();
  const rooms = academicList('rooms');
  if (roomId) {
    const rec = rooms.find((r) => r.id === roomId) || null;
    if (!rec) return { error: `Classroom "${roomId}" does not exist — pick a room from Academic Setup (Rooms) first.` };
    if (rec.active === false && opts.allowInactiveId !== roomId) {
      return { error: `Classroom "${rec.name}" is deactivated and cannot be scheduled.` };
    }
    return { roomId: rec.id, room: rec.name };
  }
  if (!roomName) return { roomId: null, room: '' };
  const matches = rooms.filter((r) => r.active !== false
    && String(r.name || '').trim().toLowerCase() === roomName.toLowerCase());
  if (matches.length > 1) {
    return { error: `Room "${roomName}" is ambiguous — ${matches.length} classrooms carry that name (${matches.map((r) => r.id).join(', ')}). Pick the exact classroom so conflicts and GPS matching use its unique ID.` };
  }
  if (matches.length === 1) return { roomId: matches[0].id, room: matches[0].name };
  return { roomId: null, room: roomName };
}
/* Same physical classroom? IDs decide when both sides have one
   (different IDs = different classrooms even if labels collide);
   the name comparison is only the legacy fallback when at least
   one side predates room IDs. */
function sameClassroom(a, b) {
  if (a.roomId && b.roomId) return a.roomId === b.roomId;
  const an = String(a.room || '').trim().toLowerCase();
  const bn = String(b.room || '').trim().toLowerCase();
  return !!an && an === bn;
}

async function validateTimetable(b, selfId, opts = {}) {
  const entry = {
    department: String(b.department || '').trim(),
    programme: String(b.programme || b.program || '').trim(),
    session: String(b.session || '').trim(),
    semester: String(b.semester || '').trim(),
    shift: canonicalShiftName(b.shift),
    subject: String(b.subject || '').trim(),
    teacherId: String(b.teacherId || '').trim(),
    day: '',
    startTime: String(b.startTime || '').trim(),
    endTime: String(b.endTime || '').trim(),
    room: String(b.room || '').trim(),
    roomId: String(b.roomId || b.classroomId || '').trim() || null,
    groupId: String(b.groupId || '').trim() || null,
    groupName: String(b.groupName || '').trim(),
    offeringId: String(b.offeringId || '').trim() || null,
    teachingAssignmentId: String(b.teachingAssignmentId || '').trim() || null,
    subjectId: String(b.subjectId || '').trim() || null,
    subjectCode: String(b.subjectCode || '').trim(),
    effectiveFrom: String(b.effectiveFrom || '').trim(),
    effectiveTo: String(b.effectiveTo || '').trim(),
    period: b.period === '' || b.period == null ? null : Number(b.period),
    lectureType: String(b.lectureType || 'Theory').trim(),
    lectureUnits: b.lectureUnits === '' || b.lectureUnits == null ? null : Number(b.lectureUnits),
    status: String(b.status || '').trim().toLowerCase(),
  };
  const dayRaw = String(b.day || '').trim().toLowerCase();
  entry.day = DAY_NAMES.find((d) => d.toLowerCase() === dayRaw) || '';
  for (const f of ['department', 'programme', 'session', 'semester', 'shift', 'subject', 'teacherId', 'day', 'startTime', 'endTime', 'effectiveFrom', 'effectiveTo']) {
    if (!entry[f]) return { status: 400, error: `Missing field: ${f}` };
  }
  if (!SEMESTER_VALUES.includes(entry.semester)) {
    return { status: 400, error: `Invalid semester "${entry.semester}" — use one of ${SEMESTER_VALUES.join(', ')}.` };
  }
  /* Phase 6 cascade: programme must belong to the department and the
     semester must exist in the programme — except when an EDIT leaves
     a pre-existing entry's combination exactly as it was. */
  const selfEntry = selfId ? timetableList().find((e) => e.id === selfId) : null;
  if (selfEntry && selfEntry.demoData) { entry.demoData = true; entry.demoSource = selfEntry.demoSource || 'college-timetable-2026'; }
  const comboUnchanged = selfEntry && selfEntry.department === entry.department &&
    selfEntry.programme === entry.programme && selfEntry.semester === entry.semester;
  if (!comboUnchanged) {
    const ttCascadeErr = cascadeError({ department: entry.department, program: entry.programme, semester: entry.semester });
    if (ttCascadeErr) return { status: 400, error: ttCascadeErr };
    /* Phase 7 (S26): department / programme / session must resolve
       to existing ACTIVE academic records (same legacy exception:
       an edit leaving the combination untouched skips this). */
    const ttRefErr = scopeRefError({ department: entry.department, program: entry.programme, session: entry.session, shift: entry.shift });
    if (ttRefErr) return { status: 400, error: ttRefErr };
  }
  if (!isTimeStr(entry.startTime) || !isTimeStr(entry.endTime)) {
    return { status: 400, error: 'Start and end times must be in 24-hour HH:MM format.' };
  }
  if (entry.endTime <= entry.startTime) return { status: 400, error: 'End time must be after start time.' };
  if (!isDateStr(entry.effectiveFrom) || !isDateStr(entry.effectiveTo)) {
    return { status: 400, error: 'Effective From / To must be valid dates (YYYY-MM-DD).' };
  }
  if (entry.effectiveTo < entry.effectiveFrom) return { status: 400, error: 'Effective To date cannot be before Effective From date.' };
  if (entry.period !== null && (!Number.isInteger(entry.period) || entry.period < 1 || entry.period > 20)) {
    return { status: 400, error: 'Period must be a whole number between 1 and 20.' };
  }
  if (!['Theory', 'Practical', 'Lab', 'Tutorial'].includes(entry.lectureType)) {
    return { status: 400, error: 'Lecture type must be Theory, Practical, Lab or Tutorial.' };
  }
  if (entry.lectureUnits !== null && (!Number.isInteger(entry.lectureUnits) || entry.lectureUnits < 1 || entry.lectureUnits > 8)) {
    return { status: 400, error: 'Lecture units must be a whole number between 1 and 8.' };
  }
  if (entry.status && !['draft', 'published', 'archived'].includes(entry.status)) {
    return { status: 400, error: 'Status must be draft, published or archived.' };
  }
  const teacher = db().teachers.find((t) => t.teacherId === entry.teacherId);
  if (!teacher) return { status: 400, error: `Teacher "${entry.teacherId}" does not exist.` };
  if (teacher.active === false) return { status: 400, error: `Teacher ${teacher.name} (${teacher.teacherId}) is deactivated and cannot be assigned timetable entries.` };
  entry.teacherName = teacher.name;
  const subject = (entry.subjectId ? db().subjects.find((x) => x.id === entry.subjectId) : null)
    || db().subjects.find((x) => x.name === entry.subject && x.department === entry.department)
    || db().subjects.find((x) => x.name === entry.subject);
  if (!subject) return { status: 400, error: `Subject "${entry.subject}" does not exist — add it under Subjects / Academic Structure first.` };
  if (subject.active === false) return { status: 400, error: `Subject "${entry.subject}" is deactivated and cannot be scheduled.` };
  entry.subjectId = subject.id;
  entry.subjectCode = subject.code || entry.subjectCode || '';
  /* Phase B: bind the classroom by unique ID (ambiguous name refused). */
  const roomRef = resolveRoomRef(entry, { allowInactiveId: selfEntry ? selfEntry.roomId : null });
  if (roomRef.error) return { status: 400, error: roomRef.error };
  entry.roomId = roomRef.roomId; entry.room = roomRef.room;
  /* Phase 10C: optional exact group / offering / teaching assignment.
     When supplied they must all agree with the entry scope — a
     timetable entry can never point at another class's offering. */
  if (entry.groupId) {
    const group = academicList('groups').find((g) => g.id === entry.groupId) || null;
    if (!group) return { status: 400, error: `Class group "${entry.groupId}" does not exist — add it in Academic Structure (Groups) first.` };
    if (group.active === false && (!selfEntry || selfEntry.groupId !== group.id)) {
      return { status: 400, error: `Class group "${group.name}" is deactivated and cannot be scheduled.` };
    }
    const mismatch = (label, gv, sv) => gv && String(gv).toLowerCase() !== String(sv).toLowerCase()
      ? `Class group "${group.name}" is for ${label} "${gv}", not "${sv}".` : null;
    const gErr = mismatch('department', group.department, entry.department)
      || mismatch('programme', group.programme, entry.programme)
      || mismatch('session', group.session, entry.session)
      || mismatch('semester', group.semester, entry.semester)
      || mismatch('shift', group.shift, entry.shift);
    if (gErr) return { status: 400, error: gErr };
    entry.groupName = group.name;
  } else entry.groupName = '';
  if (entry.offeringId) {
    const offering = await records.getOfferingById(entry.offeringId);
    if (!offering) return { status: 400, error: 'That subject offering does not exist.' };
    if (offering.active === false && (!selfEntry || selfEntry.offeringId !== offering.id)) {
      return { status: 400, error: `Offering "${offering.subjectName}" is inactive and cannot be scheduled.` };
    }
    const same = (x, y) => String(x || '').toLowerCase() === String(y || '').toLowerCase();
    if (!same(offering.department, entry.department) || !same(offering.programme, entry.programme)
      || !same(offering.session, entry.session) || !same(offering.semester, entry.semester)
      || !same(offering.shift, entry.shift) || (offering.groupId || null) !== (entry.groupId || null)
      || offering.subjectId !== entry.subjectId) {
      return { status: 400, error: 'This timetable entry does not match the selected subject offering (subject + exact class scope + group must agree).' };
    }
  }
  if (entry.teachingAssignmentId) {
    const assignment = await records.getTeachingAssignmentById(entry.teachingAssignmentId);
    if (!assignment) return { status: 400, error: 'That teaching assignment does not exist.' };
    if (assignment.active === false && (!selfEntry || selfEntry.teachingAssignmentId !== assignment.id)) {
      return { status: 400, error: 'That teaching assignment is inactive and cannot be scheduled.' };
    }
    if (assignment.teacherId !== entry.teacherId || (entry.offeringId && assignment.offeringId !== entry.offeringId)) {
      return { status: 400, error: 'This timetable entry does not match the selected teaching assignment (teacher + offering must agree).' };
    }
    if (!entry.offeringId) entry.offeringId = assignment.offeringId;
    /* Phase 10D: scheduling must sit inside the assignment's dates
       (no overlap at all = outside; partial overlap is allowed so a
       term entry can outlive a mid-term assignment change, which the
       next revision then fixes). */
    const aFrom = assignment.startDate || assignment.effectiveFrom || '';
    const aTo = assignment.endDate || assignment.effectiveTo || '';
    if ((aFrom && entry.effectiveTo < aFrom) || (aTo && entry.effectiveFrom > aTo)) {
      return { status: 400, error: `This entry (${entry.effectiveFrom} → ${entry.effectiveTo}) is outside the teaching assignment dates (${aFrom || '…'} → ${aTo || '…'}).` };
    }
  }
  /* Simplified structure: no offering/assignment is required from
     the admin. Internal records are auto-linked AFTER conflict
     checks pass (below), so a refused entry leaves nothing behind.
     The pendingAssignment caller (legacy assign-and-schedule) still
     guarantees its own record in the same request. */
  const warning = null;
  const pendingPair = opts.pendingAssignment
    && opts.pendingAssignment.teacherId === entry.teacherId
    && opts.pendingAssignment.offeringId === entry.offeringId;
  /* Copy-as-draft: conflicts are allowed into the DRAFT and flagged
     by validation; publishing stays blocked until resolved. */
  if (opts.skipConflicts) {
    if (!pendingPair) await autoLinkTimetableAllocation(entry, subject);
    return { entry, warning };
  }
  const overlapping = timetableList().filter((e) => e.id !== selfId && e.active !== false && e.status !== 'archived' &&
    e.day === entry.day &&
    e.effectiveFrom <= entry.effectiveTo && entry.effectiveFrom <= e.effectiveTo &&
    e.startTime < entry.endTime && entry.startTime < e.endTime);
  const dup = overlapping.find((e) => e.department === entry.department && e.programme === entry.programme && e.session === entry.session && e.shift === entry.shift &&
    e.semester === entry.semester && (e.groupId || null) === (entry.groupId || null) && e.subject === entry.subject && e.teacherId === entry.teacherId &&
    e.startTime === entry.startTime && e.endTime === entry.endTime);
  if (dup) return { status: 409, error: 'Duplicate timetable entry — this class, subject, teacher, day and time already exists.' };
  /* Split class (same class scope, disjoint groups — owner's
     printed timetable has one teacher/room for groups 1-3 and 4-6
     in the same period) is parallel by design; every other
     teacher overlap is a conflict. */
  const splitClass = (e) => groupsDisjoint(e, entry);
  const tClash = overlapping.find((e) => e.teacherId === entry.teacherId && !splitClass(e));
  if (tClash) return { status: 409, error: `Teacher conflict — ${entry.teacherName} already has "${tClash.subject}" on ${entry.day} ${tClash.startTime}–${tClash.endTime} within that period.` };
  const cClash = overlapping.find((e) => e.department === entry.department && e.programme === entry.programme && e.session === entry.session && e.shift === entry.shift && e.semester === entry.semester && !groupsDisjoint(e, entry));
  if (cClash) return { status: 409, error: `Class conflict — this class already has "${cClash.subject}" on ${entry.day} ${cClash.startTime}–${cClash.endTime} within that period.` };
  /* Phase 7 (G-21): room conflicts — the same non-empty room cannot
     host two entries at the same time on the same day within
     overlapping effective ranges (the `overlapping` set above is
     already exactly that intersection). Entries with no room never
     conflict on room. */
  if (entry.room || entry.roomId) {
    /* Split class sharing its room (owner's printed timetable:
       groups 1-3 and 4-6 of the SAME class in Room 30 at the same
       period) is not a room double-booking; any other overlap is. */
    const rClash = overlapping.find((e) => sameClassroom(e, entry) && !splitClass(e));
    if (rClash) {
      const rTeacher = db().teachers.find((t) => t.teacherId === rClash.teacherId);
      return { status: 409, error: `Room conflict — Room ${entry.room} is already booked on ${entry.day} ${rClash.startTime}–${rClash.endTime} for "${rClash.subject}" (${rClash.department} / ${rClash.session} / ${rClash.shift}, teacher ${rTeacher ? rTeacher.name : rClash.teacherId}) within that period.` };
    }
  }
  if (!pendingPair) await autoLinkTimetableAllocation(entry, subject);
  return { entry, warning };
}

/* Generate (or refresh) the actual lecture instances of one timetable
   entry, from today up to a 30-day horizon inside its effective range.
   IDEMPOTENT, keyed by (timetableId + date) with the composite lecture
   key as backstop: re-running creates nothing twice. A lecture that
   has attendance, or has left the Scheduled state, is NEVER modified
   or removed. A still-Scheduled lecture with no attendance is
   refreshed when the entry's times/room/teacher change, and removed
   when it no longer matches the entry (day moved, range shrunk, entry
   deactivated) — it was never held, so nothing of record is lost. */
/* Phase 7 (G-01): the Admin-managed holiday list (main document).
   Generation skips active-holiday dates entirely. */
function holidaysList() {
  if (!Array.isArray(db().holidays)) db().holidays = [];
  return db().holidays;
}
const activeHolidayDates = () => new Set(holidaysList().filter((h) => h.active !== false).map((h) => h.date));

async function generateLecturesForEntry(entry, shared = null) {
  const result = { created: 0, updated: 0, removed: 0, skipped: 0, existing: 0, createdTomorrow: 0, skippedHolidays: 0 };
  const today = todayStr();
  const holidayDates = activeHolidayDates();
  const all = shared ? shared.all : await records.listLectures();
  const attendance = shared ? shared.attendance : await records.listAttendance();
  const attCount = shared ? shared.attCount : new Map();
  if (!shared) attendance.forEach((a) => attCount.set(a.lectureId, (attCount.get(a.lectureId) || 0) + 1));
  const hasAttendance = (id) => (attCount.get(id) || 0) > 0;
  const byEntryDate = new Map(all.filter((l) => l.timetableId === entry.id).map((l) => [l.date, l]));
  const byKey = shared ? shared.byKey : new Map(all.map((l) => [records.lectureKeyOf(l), l]));

  if (entry.active !== false && entryPublished(entry)) {
    const from = entry.effectiveFrom > today ? entry.effectiveFrom : today;
    const horizon = addDays(today, GENERATION_HORIZON_DAYS);
    const to = entry.effectiveTo < horizon ? entry.effectiveTo : horizon;
    /* Phase 7 (G-22): remember how far this entry has been generated
       through, so the generation-on-read extension (GET /api/timetable
       and GET /api/lectures/mine) can top up only the entries whose
       horizon has fallen behind today+30. */
    entry.generatedUntil = to;
    for (let date = from; date <= to; date = addDays(date, 1)) {
      if (dayNameOf(date) !== entry.day) continue;
      /* Phase 7 (G-01): no lectures are generated on holidays. */
      if (holidayDates.has(date)) { result.skippedHolidays++; continue; }
      const mine = byEntryDate.get(date);
      if (mine) {
        if (lectureStatus(mine) !== 'Scheduled' || hasAttendance(mine.id)) { result.skipped++; continue; }
        const patch = {};
        const fields = {
          department: entry.department, session: entry.session, shift: entry.shift,
          programme: entry.programme, semester: entry.semester, subject: entry.subject,
          subjectId: entry.subjectId || null, subjectCode: entry.subjectCode || '',
          groupId: entry.groupId || null, groupName: entry.groupName || '',
          offeringId: entry.offeringId || null, teachingAssignmentId: entry.teachingAssignmentId || null,
          period: entry.period ?? null, lectureType: entry.lectureType || 'Theory', lectureUnits: entryLectureUnits(entry),
          teacherId: entry.teacherId, teacherName: entry.teacherName,
          startTime: entry.startTime, endTime: entry.endTime, room: entry.room || null, roomId: entry.roomId || null,
          ...(entry.demoData ? { demoData: true, demoSource: entry.demoSource || 'college-timetable-2026' } : {}),
        };
        for (const [k, v] of Object.entries(fields)) if (String(mine[k] ?? '') !== String(v ?? '')) patch[k] = v;
        if (!Object.keys(patch).length) { result.existing++; continue; }
        try {
          await records.updateLecture(mine.id, patch);
          result.updated++;
        } catch (err) {
          if (err && err.code === 11000) result.skipped++; // another lecture owns that key now
          else throw err;
        }
        continue;
      }
      const keyFields = { date, department: entry.department, session: entry.session, shift: entry.shift, subject: entry.subject, teacherId: entry.teacherId, groupId: entry.groupId || null, period: entry.period ?? null, startTime: entry.startTime };
      if (byKey.has(records.lectureKeyOf(keyFields))) { result.existing++; continue; }
      const doc = {
        id: `LEC-${++db().counters.lecture}`,
        ...keyFields,
        teacherName: entry.teacherName,
        programme: entry.programme, semester: entry.semester,
        subjectId: entry.subjectId || null, subjectCode: entry.subjectCode || '',
        groupId: entry.groupId || null, groupName: entry.groupName || '',
        offeringId: entry.offeringId || null, teachingAssignmentId: entry.teachingAssignmentId || null,
        period: entry.period ?? null, lectureType: entry.lectureType || 'Theory', lectureUnits: entryLectureUnits(entry),
        ...(entry.demoData ? { demoData: true, demoSource: entry.demoSource || 'college-timetable-2026' } : {}),
        timetableId: entry.id, startTime: entry.startTime, endTime: entry.endTime, room: entry.room || null, roomId: entry.roomId || null,
        status: 'Scheduled',
        openedBy: null, openedAt: null, closedBy: null, closedAt: null,
        closeSummary: null, cancelReason: null, reopenHistory: [],
      };
      const { lecture, created } = await records.createLecture(doc);
      if (created) {
        if (shared) shared.all.push(lecture);
        result.created++;
        if (date === addDays(today, 1)) result.createdTomorrow++;
        byKey.set(records.lectureKeyOf(lecture), lecture);
        await backfillLeaveForLecture(lecture);
      } else {
        result.existing++;
      }
    }
  }

  /* Cleanup: generated lectures that no longer match the entry (or
     whose entry was deactivated) are removed — only while they are
     still Scheduled, in the future, and carry no attendance at all. */
  for (const l of all) {
    if (l.timetableId !== entry.id) continue;
    if (lectureStatus(l) !== 'Scheduled' || hasAttendance(l.id) || l.date < today) continue;
    const stillValid = entry.active !== false && entryPublished(entry) &&
      l.date >= entry.effectiveFrom && l.date <= entry.effectiveTo && dayNameOf(l.date) === entry.day;
    if (!stillValid) {
      await records.removeLecture(l.id);
      if (shared) {
        const ix = shared.all.findIndex((x) => x.id === l.id);
        if (ix >= 0) shared.all.splice(ix, 1);
        shared.byKey.delete(records.lectureKeyOf(l));
      }
      result.removed++;
    }
  }
  return result;
}

/* Generation runs are audit-logged as one summary entry (not one per
   lecture) whenever they changed anything. */
async function runGeneration(req, entry, shared = null, opts = {}) {
  const g = await generateLecturesForEntry(entry, shared);
  /* Phase 5: when this run scheduled lectures for TOMORROW, the
     assigned teacher gets one summary notification (a count, never
     one per lecture). */
  if (g.createdTomorrow > 0 && opts.notify !== false) {
    const tomorrow = addDays(todayStr(), 1);
    notify({
      userId: entry.teacherId, userRole: 'teacher', type: 'lecture-generated',
      title: 'Lectures scheduled for tomorrow',
      message: `${g.createdTomorrow} ${entry.subject} lecture(s) for ${entry.department} (${entry.shift}) were scheduled for tomorrow, ${tomorrow}. See My Lectures.`,
      relatedId: entry.id,
    });
  }
  if ((g.created || g.updated || g.removed) && opts.audit !== false) {
    await addAudit({
      type: 'lecture-generate', ...auditActor(req),
      reason: `Lectures generated from timetable entry ${entry.id} (${entry.subject} — ${entry.day} ${entry.startTime}–${entry.endTime}): ${g.created} created, ${g.updated} updated, ${g.removed} removed, ${g.skipped} left untouched`,
    });
  }
  store.persist(); // generatedUntil moved even when nothing was created
  return g;
}

/* Phase 7 (G-22): generation-on-read horizon extension. There is no
   cron; instead, the two read paths staff actually open (the Admin
   timetable list and My Lectures) quietly top up any ACTIVE entry
   whose generatedUntil has fallen behind today+30 by re-running its
   (idempotent) generation. Cheap: entries already at the horizon
   are skipped with one date comparison, and generation itself is a
   no-op when nothing is missing. A failure here must never fail the
   read, so it is best-effort. */
/* Batch generation with ONE shared lecture/attendance preload —
   with the full college timetable loaded this is hundreds of
   entries, and per-entry full scans would make it unusable.
   Idempotent by construction (generateLecturesForEntry): re-running
   over already-generated entries creates nothing twice. A failed
   entry is retried ONCE, then reported in `failures` (the cron
   caller alerts Admin/HOD); one bad entry never stops the batch. */
async function generateForEntries(req, entries) {
  const [all, attendance] = await Promise.all([records.listLectures(), records.listAttendance()]);
  const attCount = new Map();
  attendance.forEach((a) => attCount.set(a.lectureId, (attCount.get(a.lectureId) || 0) + 1));
  const shared = { all, attendance, attCount, byKey: new Map(all.map((l) => [records.lectureKeyOf(l), l])) };
  const totals = { created: 0, updated: 0, removed: 0, skipped: 0, existing: 0 };
  const failures = [];
  for (const entry of entries) {
    let g = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 2 && !g; attempt++) {
      try { g = await runGeneration(req, entry, shared, { audit: false, notify: false }); }
      catch (err) { lastErr = err; }
    }
    if (!g) {
      failures.push({ entryId: entry.id, subject: entry.subject, error: lastErr ? lastErr.message : 'unknown error' });
      continue;
    }
    for (const k of Object.keys(totals)) totals[k] += g[k] || 0;
  }
  return { totals, failures };
}

async function extendGenerationHorizon(req) {
  try {
    const horizon = addDays(todayStr(), GENERATION_HORIZON_DAYS);
    const stale = timetableList().filter((entry) => entry.active !== false && entryPublished(entry)
      && !(entry.generatedUntil && entry.generatedUntil >= horizon));
    if (!stale.length) return;
    const { totals } = await generateForEntries(req, stale);
    if (totals.created || totals.updated || totals.removed) {
      await addAudit({
        type: 'lecture-generate', ...auditActor(req),
        reason: `Lectures generated (horizon extension for ${stale.length} timetable entr${stale.length === 1 ? 'y' : 'ies'}): ${totals.created} created, ${totals.updated} updated, ${totals.removed} removed`,
      });
      store.persist();
    }
  } catch (err) {
    console.warn(`[RollSync] generation-on-read extension failed (${err.message}).`);
  }
}

app.get('/api/timetable', ah(async (req, res) => {
  if (!requireTimetableView(req, res)) return;
  await extendGenerationHorizon(req); // Phase 7 (G-22) — see helper
  /* Phase 6: optional exact-match filters — the weekly grid views
     (by teacher / by class) read their slice through these. */
  const q = req.query || {};
  const hodOwn = timetableScope(req); // HOD: own timetable only (owner 2026-12-19)
  let list = timetableList();
  if (hodOwn) list = list.filter((e) => e.teacherId === hodOwn);
  for (const f of ['teacherId', 'department', 'programme', 'session', 'semester', 'shift']) {
    if (q[f]) list = list.filter((e) => String(e[f] || '') === String(q[f]));
  }
  const approvalQueue = timetableList().filter((e) => e.active !== false && e.status === 'draft' && e.approvalStatus === 'pending' && (!hodOwn || e.teacherId === hodOwn));
  res.json({ ok: true, timetable: list, publications: timetablePublications().slice(-20).reverse(),
    scope: { hodOwnOnly: isHodActor(req) && !canManageTimetable(req), canManageTimetable: canManageTimetable(req), teacherId: hodOwn },
    draftCount: timetableList().filter((e) => e.active !== false && !entryPublished(e) && (!hodOwn || e.teacherId === hodOwn)).length,
    approvalRequired: timetableApprovalRequired(),
    approvalQueue: { pending: approvalQueue, pendingCount: approvalQueue.length,
      approvedCount: timetableList().filter((e) => e.active !== false && e.status === 'draft' && e.approvalStatus === 'approved').length,
      rejectedCount: timetableList().filter((e) => e.active !== false && e.status === 'draft' && e.approvalStatus === 'rejected').length } });
}));

/* Phase 10D: published timetable for the signed-in teacher/student.
   Drafts are NEVER visible here — only Admin/HOD see drafts. */
app.get('/api/timetable/mine', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Not signed in.' });
  const todayMine = todayStr();
  const published = timetableList().filter((e) => e.active !== false && entryPublished(e) && e.status !== 'archived'
    && (!e.effectiveFrom || e.effectiveFrom <= todayMine) && (!e.effectiveTo || e.effectiveTo >= todayMine));
  let list = [];
  if (req.actor.role === 'teacher') {
    list = published.filter((e) => e.teacherId === req.actor.id);
  } else if (req.actor.role === 'student') {
    const st = req.actor.record || {};
    const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
    list = published.filter((e) => same(e.department, st.department)
      && same(e.programme, st.programme || st.program) && same(e.session, st.session)
      && same(e.semester, st.semester) && same(e.shift, st.shift)
      && (!e.groupId || e.groupId === st.groupId));
  } else if (req.actor.role === 'admin') {
    const hodOwn = ownTeacherScope(req) /* personal view: own always */;
    list = hodOwn ? published.filter((e) => e.teacherId === hodOwn) : published;
  }
  const order = { Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6, Sunday: 7 };
  /* Period fix (owner 2026-12-19): entries saved without a period
     number derive it from the matching period template (same
     shift + start/end times) — real configured data, never
     invented. Still missing = period null, UI says Not recorded. */
  const templates = ((db().academic || {}).periodTemplates || []).filter((t) => t.active !== false);
  const withPeriod = list.map((e) => {
    if (e.period) return e;
    for (const t of templates) {
      if (t.shift && e.shift && t.shift !== e.shift) continue;
      const hit = (t.periods || []).find((x) => (x.start || x.startTime) === e.startTime && (x.end || x.endTime) === e.endTime);
      if (hit) return { ...e, period: hit.number || hit.period || null, periodSource: 'period-template' };
    }
    return { ...e, period: null };
  });
  const sorted = withPeriod.slice().sort((a, b) => (order[a.day] - order[b.day]) || String(a.startTime).localeCompare(String(b.startTime)));
  const enriched = sorted.map((e) => ({ ...e, lectureUnits: entryLectureUnits(e) }));
  res.json({ ok: true, timetable: enriched, periodTemplates: templates,
    teachingWeeks: teachingWeeks(), lectureUnitsPerCreditHour: lectureUnitsPerCreditHour() });
}));

/* Phase 10D draft → publish. Publishes the named draft entries (or
   every active draft when no ids are sent): each is re-validated,
   lectures generate, affected teachers get ONE in-app notification
   each, and a publication record + audit entry are preserved. */

/* Workflow gap pass: archive timetable entries (draft/published ->
   archived). Archived entries leave student/teacher views and lecture
   generation; history/revisions are preserved, nothing is deleted. */
app.post('/api/timetable/archive', ah(async (req, res) => {
  invalidateDataView();
  if (!requireTimetableManage(req, res)) return;
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  if (!ids || !ids.length) return res.status(400).json({ ok: false, error: 'Choose timetable entries to archive.' });
  const targets = timetableList().filter((e) => ids.includes(e.id) && e.status !== 'archived');
  if (!targets.length) return res.status(400).json({ ok: false, error: 'No archivable timetable entries found.' });
  const now = new Date().toISOString();
  for (const e of targets) {
    e.revisions = Array.isArray(e.revisions) ? e.revisions : [];
    e.revisions.push({ at: now, by: req.actor.name || req.actor.id, change: `Archived (was ${e.status || 'published'})`, reason: String(req.body.reason || '').trim() || 'Archived from Timetable Management' });
    e.status = 'archived'; e.archivedAt = now; e.archivedBy = req.actor.name || req.actor.id;
  }
  await addAudit({ type: 'timetable-archive', ...auditActor(req),
    reason: `Timetable archived: ${targets.length} entr${targets.length === 1 ? 'y' : 'ies'} (${targets.slice(0, 8).map((e) => `${e.subject} ${e.day} ${e.startTime}`).join('; ')})` });
  store.persist();
  res.json({ ok: true, archived: targets.length });
}));

/* ===== Phase B (feature 7): timetable approval queue =====
   Draft -> submit for approval (pending) -> approve / reject with
   reason + approver recorded -> publish. A pending or rejected
   entry can NEVER publish. Backward compatibility: entries that
   predate the queue (approvalStatus null, incl. already-published
   ones) and never-submitted drafts keep publishing exactly as
   before, so the existing Admin/HOD workflow does not break; set
   TIMETABLE_APPROVAL_REQUIRED=true to make approval mandatory for
   every draft publish (owner decision, off by default). Editing a
   submitted/approved/rejected entry resets it to not-submitted —
   approval never silently covers changed content. */
const timetableApprovalRequired = () => String(process.env.TIMETABLE_APPROVAL_REQUIRED ?? '').trim().toLowerCase() === 'true';
function approvalHistoryPush(entry, action, req, reason) {
  if (!Array.isArray(entry.approvalHistory)) entry.approvalHistory = [];
  entry.approvalHistory.push({ action, by: req.actor.name || req.actor.id, byId: req.actor.id, at: new Date().toISOString(), reason: reason || null });
}
app.post('/api/timetable/submit-approval', ah(async (req, res) => {
  invalidateDataView();
  if (!requireTimetableManage(req, res)) return;
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  if (!ids || !ids.length) return res.status(400).json({ ok: false, error: 'Choose draft timetable entries to submit for approval.' });
  const targets = timetableList().filter((e) => ids.includes(e.id));
  if (targets.length !== ids.length) return res.status(404).json({ ok: false, error: 'Some timetable entries were not found.' });
  const bad = targets.find((e) => e.active === false || e.status !== 'draft');
  if (bad) return res.status(409).json({ ok: false, error: `Entry ${bad.id} (${bad.subject}) is not an active draft — only drafts go through approval.` });
  const already = targets.find((e) => e.approvalStatus === 'pending');
  if (already) return res.status(409).json({ ok: false, error: `Entry ${already.id} (${already.subject}) is already pending approval.` });
  const now = new Date().toISOString();
  for (const e of targets) {
    e.approvalStatus = 'pending';
    e.approvalSubmittedBy = req.actor.name || req.actor.id;
    e.approvalSubmittedById = req.actor.id;
    e.approvalSubmittedAt = now;
    e.approvalDecidedBy = null; e.approvalDecidedById = null; e.approvalDecidedAt = null; e.approvalDecisionReason = null;
    approvalHistoryPush(e, 'submitted', req, String((req.body && req.body.reason) || '').trim() || null);
  }
  await addAudit({ type: 'timetable-approval-submit', ...auditActor(req),
    reason: `Timetable submitted for approval: ${targets.length} entr${targets.length === 1 ? 'y' : 'ies'} (${targets.slice(0, 8).map((e) => `${e.subject} ${e.day} ${e.startTime}`).join('; ')})` });
  notifyAdmins({ type: 'timetable-approval-pending', title: 'Timetable approval pending',
    message: `${targets.length} timetable entr${targets.length === 1 ? 'y is' : 'ies are'} waiting for approval in Timetable Management.`,
    relatedId: targets[0].id });
  store.persist();
  res.json({ ok: true, submitted: targets.length, entries: targets });
}));

app.post('/api/timetable/approval-decision', ah(async (req, res) => {
  invalidateDataView();
  if (!requireTimetableManage(req, res)) return;
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  const action = String((req.body && req.body.action) || '').trim().toLowerCase();
  const reason = String((req.body && req.body.reason) || '').trim();
  if (!ids || !ids.length) return res.status(400).json({ ok: false, error: 'Choose pending timetable entries to decide.' });
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ ok: false, error: 'Action must be approve or reject.' });
  if (action === 'reject' && !reason) return res.status(400).json({ ok: false, error: 'A reason is required when rejecting a timetable entry — the submitter must know what to fix.' });
  const targets = timetableList().filter((e) => ids.includes(e.id));
  if (targets.length !== ids.length) return res.status(404).json({ ok: false, error: 'Some timetable entries were not found.' });
  const bad = targets.find((e) => e.approvalStatus !== 'pending' || e.status !== 'draft' || e.active === false);
  if (bad) return res.status(409).json({ ok: false, error: `Entry ${bad.id} (${bad.subject}) is not pending approval (current: ${bad.approvalStatus || 'not submitted'}).` });
  if (action === 'approve') {
    /* Approval means "fit to publish": re-validate every entry and
       refuse on critical conflicts, exactly like publish does. */
    for (const e of targets) {
      const v = await validateTimetable({ ...e, status: 'published' }, e.id);
      if (v.error) return res.status(v.status).json({ ok: false, error: `Cannot approve ${e.id} (${e.subject}, ${e.day} ${e.startTime}): ${v.error}` });
    }
    const conflicts = ttConflictScan(timetableList())
      .filter((c) => c.severity === 'critical'
        && ((c.entryId && targets.some((d) => d.id === c.entryId)) || (c.entryIds || []).some((id) => targets.some((d) => d.id === id))));
    if (conflicts.length) {
      return res.status(409).json({ ok: false, error: `Cannot approve — ${conflicts.length} critical conflict(s): ${conflicts.slice(0, 3).map((c) => c.message).join(' ')}`, conflicts });
    }
  }
  const now = new Date().toISOString();
  const submitters = new Set();
  for (const e of targets) {
    e.approvalStatus = action === 'approve' ? 'approved' : 'rejected';
    e.approvalDecidedBy = req.actor.name || req.actor.id;
    e.approvalDecidedById = req.actor.id;
    e.approvalDecidedAt = now;
    e.approvalDecisionReason = reason || null;
    approvalHistoryPush(e, action === 'approve' ? 'approved' : 'rejected', req, reason || null);
    if (e.approvalSubmittedById) submitters.add(e.approvalSubmittedById);
  }
  await addAudit({ type: `timetable-approval-${action}`, ...auditActor(req),
    reason: `Timetable ${action === 'approve' ? 'approved' : 'rejected'}: ${targets.length} entr${targets.length === 1 ? 'y' : 'ies'} (${targets.slice(0, 8).map((e) => `${e.subject} ${e.day} ${e.startTime}`).join('; ')})${reason ? ` — ${reason}` : ''}` });
  for (const submitterId of submitters) {
    if (submitterId === req.actor.id) continue;
    notify({ userId: submitterId, userRole: 'admin', type: 'timetable-approval-decided',
      title: `Timetable ${action === 'approve' ? 'approved' : 'rejected'}`,
      message: `${targets.length} timetable entr${targets.length === 1 ? 'y was' : 'ies were'} ${action === 'approve' ? 'approved and can now be published' : 'rejected'}${reason ? `: ${reason}` : ''}.`,
      relatedId: targets[0].id });
  }
  store.persist();
  res.json({ ok: true, decided: targets.length, approvalStatus: action === 'approve' ? 'approved' : 'rejected', entries: targets });
}));

app.post('/api/timetable/publish', ah(async (req, res) => {
  invalidateDataView();
  if (!requireTimetableManage(req, res)) return;
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  let drafts = timetableList().filter((e) => e.active !== false && (e.status || 'published') === 'draft'
    && (!ids || ids.includes(e.id)));
  /* Phase B approval gate: pending/rejected never publishes. An
     explicit selection containing one is refused whole (nothing
     half-publishes); publish-all skips them and reports the skip.
     With TIMETABLE_APPROVAL_REQUIRED=true, only approved drafts
     publish at all. Legacy/never-submitted drafts are unaffected
     while the flag is off (backward compatibility). */
  const approvalBlocked = (e) => e.approvalStatus === 'pending' || e.approvalStatus === 'rejected'
    || (timetableApprovalRequired() && e.approvalStatus !== 'approved');
  const blocked = drafts.filter(approvalBlocked);
  let skippedApproval = 0;
  if (blocked.length && ids) {
    return res.status(409).json({ ok: false, code: 'APPROVAL_REQUIRED',
      error: `Cannot publish — ${blocked.length} entr${blocked.length === 1 ? 'y is' : 'ies are'} ${blocked[0].approvalStatus === 'rejected' ? 'rejected' : blocked[0].approvalStatus === 'pending' ? 'still pending approval' : 'not approved'} (${blocked.slice(0, 5).map((e) => `${e.id} ${e.subject}`).join('; ')}). Approve ${blocked.length === 1 ? 'it' : 'them'} in the approval queue first.`,
      blockedIds: blocked.map((e) => e.id) });
  }
  if (blocked.length) { skippedApproval = blocked.length; drafts = drafts.filter((e) => !approvalBlocked(e)); }
  if (!drafts.length) return res.status(400).json({ ok: false, error: skippedApproval
    ? 'No publishable draft timetable entries — the drafts are pending approval, rejected, or not approved.'
    : 'No draft timetable entries to publish.' });
  for (const e of drafts) {
    const v = await validateTimetable({ ...e, status: 'published' }, e.id);
    if (v.error) return res.status(v.status).json({ ok: false, error: `Cannot publish ${e.id} (${e.subject}, ${e.day} ${e.startTime}): ${v.error}` });
  }
  /* Critical conflicts block publication (teacher/room/group clash,
     duplicate, missing teacher, invalid time) — understandable
     messages, nothing is published half-way. */
  const publishConflicts = ttConflictScan(timetableList())
    .filter((c) => c.severity === 'critical'
      && ((c.entryId && drafts.some((d) => d.id === c.entryId)) || (c.entryIds || []).some((id) => drafts.some((d) => d.id === id))));
  if (publishConflicts.length) {
    return res.status(409).json({ ok: false, error: `Cannot publish — ${publishConflicts.length} critical conflict(s): ${publishConflicts.slice(0, 3).map((c) => c.message).join(' ')}`, conflicts: publishConflicts });
  }
  const now = new Date().toISOString();
  for (const e of drafts) {
    e.status = 'published';
    e.publishedAt = now;
    e.publishedBy = req.actor.name || req.actor.id;
  }
  if (!db().counters) db().counters = {};
  db().counters.timetablePublication = (db().counters.timetablePublication || 0) + 1;
  const scopeKeys = [...new Set(drafts.map(ttScopeKey))];
  const version = timetablePublications().filter((p) => (p.scopeKeys || []).some((k) => scopeKeys.includes(k))).length + 1;
  const publication = {
    id: `PUB-${db().counters.timetablePublication}`, at: now,
    by: req.actor.name || req.actor.id, byId: req.actor.id,
    entryIds: drafts.map((e) => e.id), count: drafts.length,
    scopeKeys, version,
    reason: String((req.body && req.body.reason) || '').trim() || null,
    approvedBy: String((req.body && req.body.approvedBy) || '').trim()
      || ([...new Set(drafts.map((e) => e.approvalDecidedBy).filter(Boolean))].join(', ') || null),
    approvals: drafts.map((e) => ({ entryId: e.id, approvalStatus: e.approvalStatus || null,
      submittedBy: e.approvalSubmittedBy || null, decidedBy: e.approvalDecidedBy || null,
      decidedAt: e.approvalDecidedAt || null, decisionReason: e.approvalDecisionReason || null })),
  };
  timetablePublications().push(publication);
  await addAudit({
    type: 'timetable-publish', ...auditActor(req),
    reason: `Timetable published (${publication.id}): ${drafts.length} entr${drafts.length === 1 ? 'y' : 'ies'} — ${drafts.slice(0, 8).map((e) => `${e.subject} ${e.day} ${e.startTime}`).join('; ')}${drafts.length > 8 ? '; …' : ''}`,
  });
  store.persist();
  const gen = { created: 0, updated: 0, removed: 0, skipped: 0, existing: 0 };
  const byTeacher = new Map();
  for (const e of drafts) {
    const g = await runGeneration(req, e, null, { notify: false });
    for (const k of Object.keys(gen)) gen[k] += g[k] || 0;
    if (!byTeacher.has(e.teacherId)) byTeacher.set(e.teacherId, []);
    byTeacher.get(e.teacherId).push(e);
  }
  for (const [teacherId, list] of byTeacher) {
    notify({
      userId: teacherId, userRole: 'teacher', type: 'timetable-published',
      title: 'Timetable published',
      message: `${list.length} timetable entr${list.length === 1 ? 'y was' : 'ies were'} published for you: ${list.slice(0, 5).map((e) => `${e.subject} (${e.day} ${e.startTime}–${e.endTime})`).join('; ')}${list.length > 5 ? '; …' : ''}. See My Timetable / My Lectures.`,
      relatedId: publication.id,
    });
  }
  /* Automatic distribution: every active student of the published
     semester/section/group is notified and sees the sheet in their
     own portal — no manual download or request needed. */
  const notifiedStudents = new Set();
  for (const e of drafts) {
    for (const st of (db().students || [])) {
      if (st.active === false || notifiedStudents.has(st.id)) continue;
      if (ttSame(st.department, e.department) && ttSame(st.programme || st.program, e.programme)
        && ttSame(st.session, e.session) && ttSame(st.semester, e.semester) && ttSame(st.shift, e.shift)
        && (!e.groupId || e.groupId === st.groupId)) {
        notifiedStudents.add(st.id);
        notify({ userId: st.id, userRole: 'student', type: 'timetable-published',
          title: 'Timetable published',
          message: `Your Semester ${e.semester} (${e.shift}) timetable has been published (version ${version}). See My Timetable.`,
          relatedId: publication.id });
      }
    }
  }
  store.persist();
  if (!(await flushMutation(res))) return;
  const plan = await creditHourPlan({});
  const creditWarnings = plan.rows.filter((r) => r.warning && drafts.some((d) => r.entryIds.includes(d.id)))
    .map((r) => ({ severity: 'warning', type: r.shortfallUnits > 0 ? 'credit-hour-shortage' : 'credit-hour-excess',
      message: `Credit-hour ${r.shortfallUnits > 0 ? 'shortage' : 'excess'}: ${r.subjectCode || r.subject} requires ${r.requiredUnits} lecture units but ${r.scheduledUnits} are scheduled (${r.weeklyUnits}/week × ${plan.teachingWeeks} weeks).` }));
  res.json({ ok: true, publication, published: drafts.length, generation: gen, notifiedStudents: notifiedStudents.size, skippedApproval, creditWarnings });
}));

app.post('/api/timetable', ah(async (req, res) => {
  if (!requireTimetableManage(req, res)) return;
  const v = await validateTimetable(req.body || {}, null);
  if (v.error) return res.status(v.status).json({ ok: false, error: v.error });
  if (!db().counters) db().counters = {};
  db().counters.timetable = (db().counters.timetable || 0) + 1;
  const entry = { id: `TT-${db().counters.timetable}`, ...v.entry,
    status: v.entry.status || 'published', revision: 1, revisions: [],
    approvalStatus: (v.entry.status || 'published') === 'draft' ? 'not-submitted' : null,
    approvalHistory: [], approvalSubmittedBy: null, approvalSubmittedById: null, approvalSubmittedAt: null,
    approvalDecidedBy: null, approvalDecidedById: null, approvalDecidedAt: null, approvalDecisionReason: null,
    publishedAt: (v.entry.status || 'published') === 'published' ? new Date().toISOString() : null,
    publishedBy: (v.entry.status || 'published') === 'published' ? (req.actor.name || req.actor.id) : null,
    active: true, createdAt: new Date().toISOString() };
  timetableList().push(entry);
  await addAudit({
    type: 'timetable-create', ...auditActor(req),
    reason: `Timetable entry created: ${entry.subject} — ${entry.department} / ${entry.programme} / ${entry.session} / ${entry.semester} / ${entry.shift}, ${entry.day} ${entry.startTime}–${entry.endTime}${entry.room ? `, Room ${entry.room}` : ''}, teacher ${entry.teacherName} (${entry.teacherId}), ${entry.effectiveFrom} → ${entry.effectiveTo}`,
  });
  store.persist();
  const generation = await runGeneration(req, entry);
  res.json({ ok: true, entry, generation, warning: v.warning || null });
}));

app.put('/api/timetable/:id', ah(async (req, res) => {
  if (!requireTimetableManage(req, res)) return;
  const entry = timetableList().find((e) => e.id === req.params.id);
  if (!entry) return res.status(404).json({ ok: false, error: 'Timetable entry not found' });
  const v = await validateTimetable(req.body || {}, entry.id);
  if (v.error) return res.status(v.status).json({ ok: false, error: v.error });
  const changed = [];
  for (const f of ['department', 'programme', 'session', 'semester', 'shift', 'subject', 'subjectId', 'subjectCode', 'groupId', 'groupName', 'offeringId', 'teachingAssignmentId', 'teacherId', 'teacherName', 'day', 'startTime', 'endTime', 'room', 'roomId', 'effectiveFrom', 'effectiveTo', 'period', 'lectureType']) {
    if (String(entry[f] ?? '') !== String(v.entry[f] ?? '')) changed.push(f);
  }
  /* Phase 10D revision history: editing a PUBLISHED entry snapshots
     the previous revision before applying the change. Draft edits
     are free. Status never changes through PUT (publish endpoint). */
  const wasPublished = entryPublished(entry);
  if (wasPublished && changed.length) {
    const { revisions, ...snapshot } = entry;
    entry.revisions = [...(revisions || []), { ...snapshot, supersededAt: new Date().toISOString(), supersededBy: req.actor.name || req.actor.id, reason: String((req.body && req.body.reason) || '').trim() || null }];
    entry.revision = (Number(entry.revision) || 1) + 1;
  }
  const keepStatus = entry.status;
  const keepApproval = { approvalStatus: entry.approvalStatus ?? null, approvalHistory: entry.approvalHistory || [],
    approvalSubmittedBy: entry.approvalSubmittedBy || null, approvalSubmittedById: entry.approvalSubmittedById || null,
    approvalSubmittedAt: entry.approvalSubmittedAt || null, approvalDecidedBy: entry.approvalDecidedBy || null,
    approvalDecidedById: entry.approvalDecidedById || null, approvalDecidedAt: entry.approvalDecidedAt || null,
    approvalDecisionReason: entry.approvalDecisionReason || null };
  Object.assign(entry, v.entry);
  entry.status = keepStatus;
  Object.assign(entry, keepApproval);
  /* Phase B: changed content voids a pending/approved/rejected
     decision — it must be submitted and decided again. */
  if (changed.length && ['pending', 'approved', 'rejected'].includes(entry.approvalStatus)) {
    approvalHistoryPush(entry, 'reset-by-edit', req, `Edited (${changed.join(', ')}) after ${entry.approvalStatus} — approval reset`);
    entry.approvalStatus = 'not-submitted';
    entry.approvalDecidedBy = null; entry.approvalDecidedById = null;
    entry.approvalDecidedAt = null; entry.approvalDecisionReason = null;
  }
  if (changed.length) {
    await addAudit({
      type: wasPublished ? 'timetable-revision' : 'timetable-update', ...auditActor(req),
      reason: `Timetable entry ${entry.id} ${wasPublished ? `revised to revision ${entry.revision}` : 'updated'} (${changed.join(', ')}): ${entry.subject} — ${entry.day} ${entry.startTime}–${entry.endTime}, teacher ${entry.teacherName}`,
    });
    store.persist();
  }
  const generation = await runGeneration(req, entry);
  if (wasPublished && changed.length) {
    notify({ userId: entry.teacherId, userRole: 'teacher', type: 'timetable-revised',
      title: 'Timetable updated',
      message: `${entry.subject} (${entry.day} ${entry.startTime}–${entry.endTime}) was revised (revision ${entry.revision}). See My Timetable.`,
      relatedId: entry.id });
  }
  res.json({ ok: true, entry, generation, changed: changed.length > 0, warning: v.warning || null });
}));

/* B8: ACTIVE/future dependants only (history never blocks). */
async function activeDependants(kind, rec) {
  const today = todayStr();
  const deps = {};
  const add = (k, n) => { if (n > 0) deps[k] = n; };
  const meta = ACADEMIC_KINDS[kind];
  const fieldOf = { departments: 'department', programmes: 'programme', sessions: 'session', semesters: 'semester', shifts: 'shift' };
  if (meta && meta.studentField) add('active students', db().students.filter((x) => isActive(x) && eqCI(x[meta.studentField], rec.name)).length);
  if (kind === 'groups') add('active students', db().students.filter((x) => isActive(x) && x.groupId === rec.id).length);
  const lectures = await records.listLectures();
  const future = lectures.filter((l) => l.date >= today && ['Scheduled', 'Open'].includes(lectureStatus(l)));
  if (fieldOf[kind]) add('future lectures', future.filter((l) => eqCI(l[fieldOf[kind]], rec.name)).length);
  if (kind === 'subjects') add('future lectures', future.filter((l) => l.subjectId === rec.id || eqCI(l.subject, rec.name)).length);
  if (kind === 'groups') add('future lectures', future.filter((l) => l.groupId === rec.id).length);
  if (kind === 'rooms') add('future lectures', future.filter((l) => l.roomId === rec.id).length);
  const tt = timetableList().filter((e) => e.active !== false && e.status !== 'archived' && (!e.effectiveTo || e.effectiveTo >= today));
  if (fieldOf[kind]) add('active timetable entries', tt.filter((e) => eqCI(e[fieldOf[kind]], rec.name)).length);
  if (kind === 'subjects') add('active timetable entries', tt.filter((e) => e.subjectId === rec.id || eqCI(e.subject, rec.name)).length);
  if (kind === 'groups') add('active timetable entries', tt.filter((e) => e.groupId === rec.id).length);
  if (kind === 'rooms') add('active timetable entries', tt.filter((e) => e.roomId === rec.id).length);
  const offerings = (await records.listOfferings()).filter((o) => o.active !== false);
  if (fieldOf[kind]) add('active offerings', offerings.filter((o) => eqCI(o[fieldOf[kind]], rec.name)).length);
  if (kind === 'subjects') add('active offerings', offerings.filter((o) => o.subjectId === rec.id).length);
  if (kind === 'groups') add('active offerings', offerings.filter((o) => o.groupId === rec.id).length);
  const tas = (await records.listTeachingAssignments()).filter((a) => a.active !== false);
  if (fieldOf[kind]) add('active teaching assignments', tas.filter((a) => eqCI(a[fieldOf[kind]], rec.name)).length);
  if (kind === 'subjects') add('active teaching assignments', tas.filter((a) => a.subjectId === rec.id).length);
  if (kind === 'departments') {
    add('active teachers', db().teachers.filter((t) => t.active !== false && eqCI(t.department, rec.name)).length);
    add('active programmes', academicList('programmes').filter((p) => p.active !== false && eqCI(p.department, rec.name)).length);
    add('active subjects', db().subjects.filter((s) => s.active !== false && eqCI(s.department, rec.name)).length);
  }
  if (kind === 'shifts') add('active teachers', db().teachers.filter((t) => t.active !== false && eqCI(t.shift, rec.name)).length);
  return deps;
}
function dependantsRefusal(res, label, name, deps) {
  const list = Object.entries(deps).map(([k, v]) => `${v} ${k}`);
  return res.status(409).json({ ok: false, dependants: deps, dependantsList: list,
    error: `Cannot deactivate ${label} "${name}" — it still has ${list.join(', ')}. Reassign/remove them first, or send force with a reason to deactivate anyway.` });
}
for (const action of ['deactivate', 'reactivate']) {
  app.post(`/api/timetable/:id/${action}`, ah(async (req, res) => {
    if (!requireTimetableManage(req, res)) return;
    const entry = timetableList().find((e) => e.id === req.params.id);
    if (!entry) return res.status(404).json({ ok: false, error: 'Timetable entry not found' });
    const target = action === 'reactivate';
    if ((entry.active !== false) === target) return res.json({ ok: true, entry, changed: false });
    if (target) {
      /* Gap analysis F2: reactivation must re-run conflict
         validation — deactivate A, create overlapping B, reactivate
         A previously double-booked teacher/class/room. */
      const v = await validateTimetable(entry, entry.id);
      if (v.error) return res.status(v.status).json({ ok: false, error: `Cannot reactivate: ${v.error}` });
    }
    entry.active = target;
    await addAudit({
      type: `timetable-${action}`, ...auditActor(req),
      reason: `Timetable entry ${entry.id} ${action}d: ${entry.subject} — ${entry.day} ${entry.startTime}–${entry.endTime} (${entry.teacherName})`,
    });
    store.persist();
    const generation = await runGeneration(req, entry);
    res.json({ ok: true, entry, generation, changed: true });
  }));
}

/* Re-run generation for one entry (extends the 30-day horizon as time
   passes, without editing the entry). */
app.post('/api/timetable/:id/generate', ah(async (req, res) => {
  if (!requireTimetableManage(req, res)) return;
  const entry = timetableList().find((e) => e.id === req.params.id);
  if (!entry) return res.status(404).json({ ok: false, error: 'Timetable entry not found' });
  const generation = await runGeneration(req, entry);
  res.json({ ok: true, entry, generation });
}));



/* ===== Semester-wise Timetable Generator & distribution =====
   A semester timetable "document" is a derived view over the same
   timetable entries (no duplicate storage): grouped by session +
   semester + shift (+ department/programme when filtered), laid out
   like the college's printed sheet — programme rows, period columns
   with configurable times, subject-code (group) teacher cells,
   separate Friday timing row. Publishing distributes automatically:
   matching students + teachers are notified and read it from their
   own portal (drafts never reach them). */
const ttScopeKey = (e) => [e.session, e.semester, e.shift].join('|');
const ttSame = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

function ttConflictScan(entries) {
  const conflicts = [];
  const active = entries.filter((e) => e.active !== false && e.status !== 'archived');
  for (const e of active) {
    if (!e.teacherId) conflicts.push({ severity: 'critical', type: 'missing-teacher', entryId: e.id, message: `${e.subject} (${e.day} ${e.startTime}) has no teacher assigned.` });
    if (!e.room) conflicts.push({ severity: 'warning', type: 'missing-room', entryId: e.id, message: `${e.subject} (${e.day} ${e.startTime}, ${e.programme} Sem ${e.semester}) has no room assigned.` });
    if (!e.startTime || !e.endTime || e.endTime <= e.startTime) conflicts.push({ severity: 'critical', type: 'invalid-time', entryId: e.id, message: `${e.subject} on ${e.day} has an invalid lecture time (${e.startTime || '?'}–${e.endTime || '?'}).` });
    if (e.offeringId && !e.teachingAssignmentId) conflicts.push({ severity: 'warning', type: 'unassigned-offering', entryId: e.id, message: `${e.subject} (${e.programme} Sem ${e.semester}) is scheduled without a linked teaching assignment.` });
  }
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]; const b = active[j];
      if (a.day !== b.day) continue;
      if (!(a.effectiveFrom <= b.effectiveTo && b.effectiveFrom <= a.effectiveTo)) continue;
      if (!(a.startTime < b.endTime && b.startTime < a.endTime)) continue;
      const when = `${a.day} ${a.startTime}–${a.endTime}`;
      if (a.department === b.department && a.programme === b.programme && a.session === b.session
        && a.semester === b.semester && a.shift === b.shift && (a.groupId || null) === (b.groupId || null)
        && a.subject === b.subject && a.teacherId === b.teacherId && a.startTime === b.startTime) {
        conflicts.push({ severity: 'critical', type: 'duplicate', entryIds: [a.id, b.id], message: `Duplicate scheduled lecture: ${a.subject} for ${a.programme} Semester ${a.semester} on ${when}.` });
        continue;
      }
      const split = groupsDisjoint(a, b);
      if (a.teacherId && a.teacherId === b.teacherId && !split) {
        conflicts.push({ severity: 'critical', type: 'teacher-clash', entryIds: [a.id, b.id], message: `Teacher ${a.teacherName || a.teacherId} is already assigned to ${a.subject} (${a.programme} Sem ${a.semester}) during this period (${when}); ${b.subject} (${b.programme} Sem ${b.semester}) clashes.` });
      }
      if ((a.room || a.roomId) && sameClassroom(a, b) && !split) {
        conflicts.push({ severity: 'critical', type: 'room-clash', entryIds: [a.id, b.id], message: `Room ${a.room} is already occupied on ${when} by ${a.subject} (${a.programme} Sem ${a.semester}); ${b.subject} (${b.programme} Sem ${b.semester}) clashes.` });
      }
      if (a.department === b.department && a.programme === b.programme && a.session === b.session
        && a.semester === b.semester && a.shift === b.shift && !split) {
        conflicts.push({ severity: 'critical', type: 'group-clash', entryIds: [a.id, b.id], message: `Semester ${a.semester}, ${a.programme} (${a.shift})${a.groupName ? ` Group ${a.groupName}` : ''} has another lecture at this time (${when}): ${a.subject} and ${b.subject}.` });
      }
    }
  }
  return conflicts;
}

function ttPeriodsFor(shift, friday) {
  const templates = academicList('periodTemplates').filter((t) => t.active !== false);
  const hit = templates.find((t) => ttSame(t.shift, shift) && t.dayType === (friday ? 'friday' : 'standard'))
    || templates.find((t) => ttSame(t.shift, shift));
  return hit ? (hit.periods || []) : [];
}

function ttSemesterSheet(entries, meta) {
  const periods = ttPeriodsFor(meta.shift, false);
  const fridayPeriods = ttPeriodsFor(meta.shift, true);
  const periodOf = (e) => {
    if (e.period) return Number(e.period);
    const hit = periods.find((p) => p.start === e.startTime) || fridayPeriods.find((p) => p.start === e.startTime);
    return hit ? Number(hit.number) : null;
  };
  const rowMap = new Map();
  for (const e of entries) {
    const k = [e.department, e.programme].join('|');
    if (!rowMap.has(k)) rowMap.set(k, { department: e.department, programme: e.programme, rooms: {}, cells: {} });
    const row = rowMap.get(k);
    if (e.room) row.rooms[e.room] = (row.rooms[e.room] || 0) + 1;
    const p = periodOf(e);
    const cellKey = p === null ? 'custom' : String(p);
    if (!row.cells[cellKey]) row.cells[cellKey] = [];
    row.cells[cellKey].push({
      entryId: e.id, day: e.day, subject: e.subject, subjectCode: e.subjectCode || e.subject,
      groupName: e.groupName || '', teacherName: e.teacherName || e.teacherId, room: e.room || '',
      startTime: e.startTime, endTime: e.endTime, lectureType: e.lectureType || 'Theory', status: e.status,
    });
  }
  const rows = [...rowMap.values()].sort((a, b) => `${a.programme}`.localeCompare(`${b.programme}`))
    .map((r) => ({ ...r, room: Object.entries(r.rooms).sort((x, y) => y[1] - x[1])[0]?.[0] || '', rooms: undefined }));
  /* Official sheet (owner spec): SUBJECT rows x period columns.
     One row per subject+teacher+class; cells carry the day so the
     Mon-Sat day selector can filter without another request. */
  const subjMap = new Map();
  for (const e of entries) {
    const k = [e.subjectCode || e.subject, e.subject, e.teacherId, e.department, e.programme].join('|');
    if (!subjMap.has(k)) {
      const subj = (db().subjects || []).find((x) => (e.subjectId && x.id === e.subjectId) || x.name === e.subject) || {};
      subjMap.set(k, { subject: e.subject, subjectCode: e.subjectCode || subj.code || e.subject,
        creditHours: subj.creditHours ?? null, lectureType: e.lectureType || 'Theory',
        teacherId: e.teacherId, teacherName: e.teacherName || e.teacherId,
        department: e.department, programme: e.programme, room: e.room || '', cells: {} });
    }
    const row = subjMap.get(k);
    const per = periodOf(e);
    const ck = per === null ? 'custom' : String(per);
    if (!row.cells[ck]) row.cells[ck] = [];
    row.cells[ck].push({ entryId: e.id, day: e.day, room: e.room || '', startTime: e.startTime, endTime: e.endTime, status: e.status });
  }
  const subjectRows = [...subjMap.values()].sort((a, b) => `${a.programme}|${a.subjectCode}`.localeCompare(`${b.programme}|${b.subjectCode}`));
  const pubs = timetablePublications().filter((p) => (p.scopeKeys || []).includes(ttScopeKey(meta)));
  const latest = pubs[pubs.length - 1] || null;
  return {
    college: 'Govt. Graduate College Samanabad Faisalabad',
    session: meta.session, semester: meta.semester, shift: meta.shift,
    department: meta.department || '', programme: meta.programme || '',
    status: meta.status || 'published',
    version: latest ? latest.version : null,
    publishedAt: latest ? latest.at : null,
    publishedBy: latest ? latest.by : null,
    approvedBy: latest ? (latest.approvedBy || null) : null,
    periods, fridayPeriods, rows, subjectRows, day: meta.day || '',
    entryCount: entries.length,
  };
}

function ttFilterEntries(q, { publishedOnly = false } = {}) {
  /* B6: archived entries are out unless explicitly requested. */
  let list = timetableList().filter((e) => e.active !== false && (q.status === 'archived' || e.status !== 'archived'));
  if (publishedOnly) list = list.filter(entryPublished);
  for (const f of ['session', 'semester', 'shift', 'department', 'programme', 'teacherId', 'day', 'room']) {
    if (q[f]) list = list.filter((e) => ttSame(e[f], q[f]));
  }
  if (q.group) list = list.filter((e) => ttSame(e.groupName, q.group) || e.groupId === q.group);
  if (q.status) list = list.filter((e) => (e.status === 'archived' ? 'archived' : entryPublished(e) ? 'published' : 'draft') === q.status);
  if (q.faculty) {
    const deptNames = academicList('departments').filter((d) => d.facultyId === q.faculty || ttSame(d.facultyName, q.faculty)).map((d) => d.name);
    list = list.filter((e) => deptNames.some((n) => ttSame(n, e.department)));
  }
  return list;
}


/* Semester Lecture Planning (Admin/HOD, college-wide): credit-hour
   targets vs scheduled/completed units + workload/utilization. */
app.get('/api/timetable/credit-plan', ah(async (req, res) => {
  if (!requireTimetableView(req, res)) return;
  const q = { ...(req.query || {}) }; const hodOwn = timetableScope(req); if (hodOwn) q.teacherId = hodOwn;
  res.json({ ok: true, ...(await creditHourPlan(q)) });
}));
app.get('/api/timetable/credit-plan/export', ah(async (req, res) => {
  if (!requireTimetableView(req, res)) return;
  const q = { ...(req.query || {}) }; const hodOwn = timetableScope(req); if (hodOwn) q.teacherId = hodOwn;
  const plan = await creditHourPlan(q);
  const report = String(req.query.report || 'allocation');
  const format = String(req.query.format || 'csv').toLowerCase();
  let head; let lines; let title;
  if (report === 'workload') { title = 'Teacher Workload Report'; head = ['Teacher ID', 'Teacher', 'Weekly Lecture Units', 'Entries', 'Classes', 'Subjects'];
    lines = plan.workload.map((w) => [w.teacherId, w.teacherName, w.weeklyUnits, w.entries, w.classes.join('; '), w.subjects.join('; ')]); }
  else if (report === 'utilization') { title = 'Classroom Utilization Report'; head = ['Room', 'Weekly Lecture Units', 'Entries'];
    lines = plan.roomUtilization.map((r) => [r.room, r.weeklyUnits, r.entries]); }
  else { title = report === 'shortfall' ? 'Semester Lecture Shortfall Report' : report === 'completion' ? 'Credit-Hour Completion Report' : 'Subject-wise Lecture Allocation Report';
    head = ['Department', 'Programme', 'Session', 'Semester', 'Shift', 'Group', 'Subject Code', 'Subject', 'Credit Hours', 'Required Units', 'Weekly Units', 'Scheduled Units', 'Completed Units', 'Remaining Units', 'Progress %', 'Teachers', 'Rooms', 'Warning'];
    const rows = report === 'shortfall' ? plan.shortfall : plan.rows;
    lines = rows.map((r) => [r.department, r.programme, r.session, r.semester, r.shift, r.groupName || 'Whole class', r.subjectCode, r.subject, r.creditHours ?? '', r.requiredUnits ?? '', r.weeklyUnits, r.scheduledUnits, r.completedUnits, r.remainingUnits ?? '', r.progressPercent ?? '', r.teachers.join('; '), r.rooms.join('; '), r.warning || '']); }
  const fname = `RollSync-${title.replace(/[^A-Za-z0-9]+/g, '-')}`;
  if (format === 'pdf') {
    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', contentDisposition(`${fname}.pdf`));
    doc.pipe(res);
    doc.fontSize(15).font('Helvetica-Bold').text(title, { align: 'center' });
    doc.fontSize(10).font('Helvetica').text(`Teaching weeks: ${plan.teachingWeeks} · 1 credit hour = ${plan.lectureUnitsPerCreditHour} lecture units`, { align: 'center' });
    doc.moveDown(0.6).fontSize(8.5);
    doc.font('Helvetica-Bold').text(head.join(' | '));
    doc.font('Helvetica');
    for (const l of lines) doc.text(l.join(' | '));
    if (!lines.length) doc.text('No records.');
    doc.end(); return;
  }
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`${fname}.csv`));
  res.send('\ufeff' + [[title], [`Teaching weeks ${plan.teachingWeeks}; 1 credit hour = ${plan.lectureUnitsPerCreditHour} lecture units`], head, ...lines].map((l) => l.map(esc).join(',')).join('\r\n'));
}));

/* Admin/HOD Timetable Management dashboard. */
app.get('/api/timetable/management', ah(async (req, res) => {
  if (!requireTimetableView(req, res)) return;
  const q = { ...(req.query || {}) };
  const hodOwn = timetableScope(req); // HOD: own timetable only
  if (hodOwn) q.teacherId = hodOwn;
  const all = timetableList().filter((e) => e.active !== false && (!hodOwn || e.teacherId === hodOwn));
  const filtered = ttFilterEntries(q);
  const conflicts = ttConflictScan(filtered);
  const [offerings, assignments] = await Promise.all([records.listOfferings(), records.listTeachingAssignments()]);
  const assignedOfferingIds = new Set(assignments.filter((a) => a.active !== false).map((a) => a.offeringId));
  const scheduledOfferingIds = new Set(all.map((e) => e.offeringId).filter(Boolean));
  const unassigned = offerings.filter((o) => o.active !== false && !assignedOfferingIds.has(o.id));
  const unscheduled = offerings.filter((o) => o.active !== false && assignedOfferingIds.has(o.id) && !scheduledOfferingIds.has(o.id));
  const docMap = new Map();
  for (const e of filtered) {
    const k = ttScopeKey(e);
    if (!docMap.has(k)) docMap.set(k, { session: e.session, semester: e.semester, shift: e.shift, entries: 0, published: 0, draft: 0, programmes: new Set(), teachers: new Set(), updatedAt: '' });
    const d = docMap.get(k);
    d.entries++; if (entryPublished(e)) d.published++; else if (e.status === 'draft') d.draft++;
    d.programmes.add(e.programme); d.teachers.add(e.teacherId);
    const at = e.publishedAt || e.createdAt || '';
    if (at > d.updatedAt) d.updatedAt = at;
  }
  const documents = [...docMap.values()].map((d) => {
    const pubs = timetablePublications().filter((p) => (p.scopeKeys || []).includes(ttScopeKey(d)));
    const latest = pubs[pubs.length - 1] || null;
    return { session: d.session, semester: d.semester, shift: d.shift, entries: d.entries,
      published: d.published, draft: d.draft, programmes: [...d.programmes], teacherCount: d.teachers.size,
      status: d.draft && d.published ? 'mixed' : d.draft ? 'draft' : 'published',
      version: latest ? latest.version : null, publishedAt: latest ? latest.at : null, updatedAt: d.updatedAt };
  }).sort((a, b) => `${b.updatedAt}`.localeCompare(`${a.updatedAt}`));
  res.json({ ok: true,
    stats: {
      publishedTimetables: documents.filter((d) => d.published > 0).length,
      draftTimetables: documents.filter((d) => d.draft > 0).length,
      activeSemesters: new Set(all.filter(entryPublished).map((e) => `${e.session}|${e.semester}`)).size,
      scheduledLectures: all.filter(entryPublished).length,
      draftEntries: all.filter((e) => (e.status || 'published') === 'draft').length,
      archivedEntries: all.filter((e) => e.status === 'archived').length,
      teacherConflicts: conflicts.filter((c) => c.type === 'teacher-clash').length,
      roomConflicts: conflicts.filter((c) => c.type === 'room-clash').length,
      groupConflicts: conflicts.filter((c) => c.type === 'group-clash').length,
      criticalConflicts: conflicts.filter((c) => c.severity === 'critical').length,
      unassignedOfferings: unassigned.length,
      unscheduledOfferings: unscheduled.length,
    },
    documents, conflicts: conflicts.slice(0, 100),
    unassignedOfferings: unassigned.slice(0, 50).map((o) => ({ id: o.id, subject: o.subjectName, programme: o.programme, semester: o.semester, session: o.session, shift: o.shift })),
    recentPublications: timetablePublications().slice(-10).reverse(),
    creditPlan: await creditHourPlan(q),
    scope: { hodOwnOnly: isHodActor(req), teacherId: hodOwn },
  });
}));

/* Validate a set of entries (drafts by default) before publishing. */
app.post('/api/timetable/validate', ah(async (req, res) => {
  if (!requireTimetableManage(req, res)) return;
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  const scope = (req.body && req.body.scope) || {};
  let entries = ttFilterEntries(scope);
  if (ids) entries = timetableList().filter((e) => ids.includes(e.id));
  else if (!Object.keys(scope).length) entries = entries.filter((e) => !entryPublished(e));
  /* Conflicts are judged against the whole active timetable, not
     only the selected slice — a draft can clash with a published
     entry of another class. */
  const focusIds = new Set(entries.map((e) => e.id));
  const conflicts = ttConflictScan(timetableList())
    .filter((c) => (c.entryId && focusIds.has(c.entryId)) || (c.entryIds || []).some((id) => focusIds.has(id)));
  const plan = await creditHourPlan(scope);
  const focusEntryIds = new Set(entries.map((e) => e.id));
  const creditWarnings = plan.rows.filter((r) => r.warning && (!focusEntryIds.size || r.entryIds.some((id) => focusEntryIds.has(id))))
    .map((r) => ({ severity: 'warning', type: r.shortfallUnits > 0 ? 'credit-hour-shortage' : 'credit-hour-excess',
      message: `Credit-hour ${r.shortfallUnits > 0 ? 'shortage' : 'excess'}: ${r.subjectCode || r.subject} requires ${r.requiredUnits} lecture units but ${r.scheduledUnits} are scheduled (${r.weeklyUnits}/week × ${plan.teachingWeeks} weeks).` }));
  res.json({ ok: true, checked: entries.length, conflicts: [...conflicts, ...creditWarnings], creditWarnings,
    critical: conflicts.filter((c) => c.severity === 'critical').length,
    canPublish: !conflicts.some((c) => c.severity === 'critical') });
}));

/* Copy a previous timetable into a new semester/session as DRAFTS. */
app.post('/api/timetable/copy', ah(async (req, res) => {
  invalidateDataView();
  if (!requireTimetableManage(req, res)) return;
  const from = (req.body && req.body.from) || {};
  const to = (req.body && req.body.to) || {};
  if (!from.session || !from.semester || !from.shift) return res.status(400).json({ ok: false, error: 'Choose the source timetable (session, semester, shift) to copy from.' });
  if (!to.session || !to.semester) return res.status(400).json({ ok: false, error: 'Choose the target session and semester.' });
  const source = ttFilterEntries(from, { publishedOnly: true });
  if (!source.length) return res.status(400).json({ ok: false, error: 'No published entries found in the source timetable.' });
  const effectiveFrom = String(req.body.effectiveFrom || todayStr());
  const effectiveTo = String(req.body.effectiveTo || addDays(effectiveFrom, 120));
  if (!isDateStr(effectiveFrom) || !isDateStr(effectiveTo) || effectiveTo < effectiveFrom)
    return res.status(400).json({ ok: false, error: 'Copy effective dates must be real calendar dates, From on or before To.' });
  let created = 0; const skipped = []; const groupWarnings = [];
  for (const e of source) {
    /* B6: map the group to the target scope's same-name group; report
       (never silently drop) when no such group exists there. */
    let groupId = null;
    if (e.groupId || e.groupName) {
      const targetScope = { department: to.department || e.department, programme: to.programme || e.programme,
        session: to.session, semester: to.semester, shift: to.shift || e.shift };
      const g = academicList('groups').find((x) => x.active !== false && eqCI(x.name, e.groupName)
        && eqCI(x.department, targetScope.department) && eqCI(x.programme, targetScope.programme)
        && eqCI(x.session, targetScope.session) && eqCI(x.semester, targetScope.semester) && eqCI(x.shift, targetScope.shift));
      if (g) groupId = g.id;
      else groupWarnings.push({ subject: e.subject, day: e.day, groupName: e.groupName || '', reason: `No group "${e.groupName || ''}" exists in the target class — copied as whole-class; create the group and edit the draft if needed.` });
    }
    const body = { ...e, session: to.session, semester: to.semester, shift: to.shift || e.shift,
      department: to.department || e.department, programme: to.programme || e.programme,
      groupId, groupName: groupId ? e.groupName : '', offeringId: null, teachingAssignmentId: null,
      effectiveFrom, effectiveTo, status: 'draft' };
    const v = await validateTimetable(body, null, { skipConflicts: true });
    if (v.error) { skipped.push({ subject: e.subject, day: e.day, reason: v.error }); continue; }
    if (!db().counters) db().counters = {};
    db().counters.timetable = (db().counters.timetable || 0) + 1;
    timetableList().push({ id: `TT-${db().counters.timetable}`, ...v.entry, status: 'draft',
      revision: 1, revisions: [], publishedAt: null, publishedBy: null, active: true,
      createdAt: new Date().toISOString(), copiedFrom: e.id });
    created++;
  }
  await addAudit({ type: 'timetable-copy', ...auditActor(req),
    reason: `Timetable copied as draft: ${from.session} Sem ${from.semester} ${from.shift} → ${to.session} Sem ${to.semester} ${to.shift || from.shift}: ${created} draft entries created, ${skipped.length} skipped (validation).` });
  store.persist();
  res.json({ ok: true, created, skipped, groupWarnings });
}));

/* Printable semester sheet. Students/teachers only ever get their
   own scope; Admin/HOD may request any (incl. draft preview). */
function ttSheetForActor(req, q) {
  const meta = { session: String(q.session || ''), semester: String(q.semester || ''), shift: String(q.shift || ''),
    department: String(q.department || ''), programme: String(q.programme || ''), status: String(q.status || 'published'),
    day: ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].includes(String(q.day || '')) ? String(q.day) : '' };
  let entries;
  if (req.actor.role === 'admin') {
    const hodOwn = timetableScope(req);
    entries = ttFilterEntries({ ...meta, status: meta.status === 'all' ? '' : meta.status, ...(hodOwn ? { teacherId: hodOwn } : {}) });
  } else if (req.actor.role === 'student') {
    const st = req.actor.record || {};
    meta.session = st.session; meta.semester = st.semester; meta.shift = st.shift; meta.status = 'published';
    entries = ttFilterEntries(meta, { publishedOnly: true })
      .filter((e) => ttSame(e.department, st.department) && ttSame(e.programme, st.programme || st.program)
        && (!e.groupId || e.groupId === st.groupId));
  } else if (req.actor.role === 'teacher') {
    meta.status = 'published';
    entries = ttFilterEntries(meta, { publishedOnly: true }).filter((e) => e.teacherId === req.actor.id);
    if (!meta.session && entries[0]) { meta.session = entries[0].session; meta.semester = entries[0].semester; meta.shift = entries[0].shift; }
  } else return null;
  if (meta.day) entries = entries.filter((e) => e.day === meta.day);
  if (!meta.session || !meta.semester || !meta.shift) return { error: 'Session, semester and shift are required.' };
  return { sheet: ttSemesterSheet(entries, meta), entries };
}

app.get('/api/timetable/semester', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Not signed in.' });
  const r = ttSheetForActor(req, req.query || {});
  if (!r) return res.status(403).json({ ok: false, error: 'Not allowed.' });
  if (r.error) return res.status(400).json({ ok: false, error: r.error });
  res.json({ ok: true, sheet: r.sheet });
}));

app.get('/api/timetable/semester/export', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Not signed in.' });
  const r = ttSheetForActor(req, req.query || {});
  if (!r) return res.status(403).json({ ok: false, error: 'Not allowed.' });
  if (r.error) return res.status(400).json({ ok: false, error: r.error });
  const { sheet } = r;
  const format = String(req.query.format || 'csv').toLowerCase();
  const fname = `RollSync-Timetable-${sheet.session}-Sem${sheet.semester}-${sheet.shift}`.replace(/[^A-Za-z0-9-]+/g, '-');
  const cellText = (lines) => (lines || []).map((c) => `${c.subjectCode} ${c.teacherName}`).join('\n');
  const subjCell = (lines) => (lines || []).map((c) => `${c.day.slice(0, 3)} ${c.startTime}–${c.endTime}${c.room ? ` Room ${c.room}` : ''}`).join('\n');
  if (format === 'pdf') {
    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', contentDisposition(`${fname}.pdf`));
    doc.pipe(res);
    doc.fontSize(15).font('Helvetica-Bold').text(sheet.college.toUpperCase(), { align: 'center' });
    doc.fontSize(11).text(`${sheet.programme || 'BS'} — Semester ${sheet.semester} (${sheet.shift}) · Session ${sheet.session}${sheet.version ? ` · Version ${sheet.version}` : ''}${sheet.publishedAt ? ` · Published ${String(sheet.publishedAt).slice(0, 10)}` : ''}`, { align: 'center' });
    doc.moveDown(0.6);
    const cols = [{ label: 'No.', w: 30 }, { label: 'Programme', w: 110 }, { label: 'Room', w: 45 },
      ...sheet.periods.map((p) => ({ label: `${p.start}–${p.end}\nPeriod ${p.number}`, w: 0, period: p }))];
    const usable = doc.page.width - 56;
    const flex = Math.max(80, (usable - cols.reduce((s, c) => s + c.w, 0)) / Math.max(1, sheet.periods.length));
    cols.forEach((c) => { if (!c.w) c.w = flex; });
    const drawRow = (cells, bold) => {
      const y = doc.y; let x = 28; let h = 0;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5);
      cells.forEach((text, i) => { h = Math.max(h, doc.heightOfString(String(text || ''), { width: cols[i].w - 6 }) + 6); });
      if (y + h > doc.page.height - 40) { doc.addPage(); }
      const yy = doc.y;
      cells.forEach((text, i) => {
        doc.rect(x, yy, cols[i].w, h).stroke('#94a3b8');
        doc.text(String(text || ''), x + 3, yy + 3, { width: cols[i].w - 6 });
        x += cols[i].w;
      });
      doc.y = yy + h;
    };
    if (sheet.day) {
      doc.fontSize(11).font('Helvetica-Bold').text(`${sheet.day} — subject-wise timetable`, { align: 'center' }); doc.moveDown(0.4);
      cols[1].label = 'Subject'; cols[2].label = 'Class / Teacher';
      drawRow(cols.map((c) => c.label), true);
      (sheet.subjectRows || []).forEach((row, i) => drawRow([String(i + 1),
        `${row.subjectCode} — ${row.subject}${row.creditHours ? ` (${row.creditHours} Cr Hr)` : ''}`,
        `${row.programme} · ${row.teacherName}`,
        ...sheet.periods.map((p) => subjCell(row.cells[String(p.number)]))], false));
    } else {
      drawRow(cols.map((c) => c.label), true);
      sheet.rows.forEach((row, i) => drawRow([String(i + 1), row.programme, row.room,
        ...sheet.periods.map((p) => cellText(row.cells[String(p.number)]))], false));
    }
    if (sheet.fridayPeriods.length) {
      drawRow(['', 'FRIDAY TIMING', '', ...sheet.periods.map((p, i) => {
        const f = sheet.fridayPeriods[i];
        return f ? `${f.start}–${f.end}` : '';
      })], true);
    }
    doc.moveDown(0.8).fontSize(9).font('Helvetica');
    if (sheet.publishedBy) doc.text(`Prepared / published by: ${sheet.publishedBy}`);
    if (sheet.approvedBy) doc.text(`Approved by: ${sheet.approvedBy}`);
    doc.text('Generated by RollSync from the published timetable records.');
    doc.end();
    return;
  }
  if (format === 'xlsx' || format === 'excel') {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Timetable');
    ws.addRow([sheet.college]);
    ws.addRow([`Semester ${sheet.semester} (${sheet.shift})`, `Session ${sheet.session}`, sheet.version ? `Version ${sheet.version}` : '', sheet.publishedAt ? `Published ${String(sheet.publishedAt).slice(0, 10)}` : '']);
    ws.addRow(['No.', 'Programme', 'Department', 'Room', ...sheet.periods.map((p) => `Period ${p.number} (${p.start}-${p.end})`)]);
    sheet.rows.forEach((row, i) => ws.addRow([i + 1, row.programme, row.department, row.room,
      ...sheet.periods.map((p) => cellText(row.cells[String(p.number)]))]));
    if (sheet.fridayPeriods.length) {
      ws.addRow(['', 'FRIDAY TIMING', '', '', ...sheet.periods.map((p, i) => sheet.fridayPeriods[i] ? `${sheet.fridayPeriods[i].start}-${sheet.fridayPeriods[i].end}` : '')]);
    }
    ws.columns.forEach((c, i) => { c.width = i < 4 ? 16 : 26; });
    ws.eachRow((row) => { row.alignment = { wrapText: true, vertical: 'top' }; });
    const buf = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', contentDisposition(`${fname}.xlsx`));
    res.send(Buffer.from(buf));
    return;
  }
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  if (sheet.day) {
    const dayLines = [
      [sheet.college], [`Semester ${sheet.semester} (${sheet.shift})`, `Session ${sheet.session}`, sheet.day, sheet.version ? `Version ${sheet.version}` : ''],
      ['No.', 'Subject Code', 'Subject', 'Credit Hours', 'Programme', 'Teacher', ...sheet.periods.map((p) => `Period ${p.number} (${p.start}-${p.end})`)],
      ...(sheet.subjectRows || []).map((row, i) => [i + 1, row.subjectCode, row.subject, row.creditHours ?? '', row.programme, row.teacherName,
        ...sheet.periods.map((p) => subjCell(row.cells[String(p.number)]))]),
      ['', 'FRIDAY TIMING', '', '', '', '', ...sheet.periods.map((p, i) => sheet.fridayPeriods[i] ? `${sheet.fridayPeriods[i].start}-${sheet.fridayPeriods[i].end}` : '')],
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`${fname}-${sheet.day}.csv`));
    return res.send('\ufeff' + dayLines.map((l) => l.map(esc).join(',')).join('\r\n'));
  }
  const lines = [
    [sheet.college], [`Semester ${sheet.semester} (${sheet.shift})`, `Session ${sheet.session}`, sheet.version ? `Version ${sheet.version}` : '', sheet.publishedAt ? `Published ${String(sheet.publishedAt).slice(0, 10)}` : ''],
    ['No.', 'Programme', 'Department', 'Room', ...sheet.periods.map((p) => `Period ${p.number} (${p.start}-${p.end})`)],
    ...sheet.rows.map((row, i) => [i + 1, row.programme, row.department, row.room,
      ...sheet.periods.map((p) => cellText(row.cells[String(p.number)]))]),
    ['', 'FRIDAY TIMING', '', '', ...sheet.periods.map((p, i) => sheet.fridayPeriods[i] ? `${sheet.fridayPeriods[i].start}-${sheet.fridayPeriods[i].end}` : '')],
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`${fname}.csv`));
  res.send('\ufeff' + lines.map((l) => l.map(esc).join(',')).join('\r\n'));
}));

/* ================= Phase 5: background cron ===================== */
/* Daily maintenance, invoked by Vercel Cron (vercel.json `crons`,
   19:30 UTC = 00:30 PKT) — or manually with the same secret.
   Protected by the CRON_SECRET environment variable (Vercel sends
   it as `Authorization: Bearer <CRON_SECRET>`; `x-cron-secret`
   also works). The secret is NEVER committed; when the env var is
   unset the endpoint answers 503 and does nothing — it is never
   open. Honest free-tier limits: Vercel Hobby cron runs at most
   once per day per job and the exact minute is not guaranteed
   (it can drift within the hour), so generation-on-read remains
   the fallback that keeps lectures topped up between runs.
   The job: (1) idempotent lecture generation from every published
   timetable entry (retry once per entry, Admin/HOD in-app alert
   on failure — no external messages, WhatsApp untouched),
   (2) news sweep (scheduled publish + expiry auto-archive),
   (3) announcement expiry is visibility-based; the count of
   expired bell announcements is reported, records/audit retained. */
async function runDailyMaintenance() {
  const systemReq = { actor: { role: 'system', id: '', name: 'RollSync (automatic)' } };
  const entries = timetableList().filter((e) => e.active !== false && entryPublished(e));
  const { totals, failures } = await generateForEntries(systemReq, entries);
  const news = await sweepNews();
  const expiredAnnouncements = notificationsList()
    .filter((n) => n.type === 'admin-announcement' && !notificationVisible(n)
      && n.expiresAt && String(n.expiresAt) <= new Date().toISOString()).length;
  const report = {
    entries: entries.length, generation: totals, failures,
    news, expiredAnnouncements, at: new Date().toISOString(),
  };
  await addAudit({
    type: 'cron-daily', actorRole: 'system', actorId: '', actorName: 'RollSync (automatic)',
    reason: `Daily maintenance: ${entries.length} published timetable entr${entries.length === 1 ? 'y' : 'ies'}, lectures ${totals.created} created / ${totals.updated} updated / ${totals.removed} removed, ${failures.length} failure(s), news ${news.publishedDue} published / ${news.autoArchived} auto-archived`,
  });
  if (failures.length) {
    notifyAdmins({
      type: 'cron-failure',
      title: 'Lecture generation needs attention',
      message: `Daily lecture generation failed for ${failures.length} timetable entr${failures.length === 1 ? 'y' : 'ies'} after a retry: ${failures.slice(0, 5).map((f) => `${f.subject} (${f.entryId})`).join(', ')}. Generation-on-read still covers the timetable screens; please check the entries.`,
      relatedId: null,
    });
    await addAudit({
      type: 'cron-failure', actorRole: 'system', actorId: '', actorName: 'RollSync (automatic)',
      reason: `Daily lecture generation failures (Admin/HOD alerted in-app): ${failures.map((f) => `${f.entryId} ${f.subject}: ${f.error}`).join('; ')}`,
    });
  }
  store.persist();
  return report;
}
async function cronDailyHandler(req, res) {
  const secret = String(process.env.CRON_SECRET || '');
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Cron is not configured — set the CRON_SECRET environment variable to enable daily maintenance.' });
  }
  const auth = String(req.headers.authorization || '');
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : String(req.headers['x-cron-secret'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ ok: false, error: 'Invalid cron secret.' });
  }
  const report = await runDailyMaintenance();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, ...report });
}
app.get('/api/cron/daily', ah(cronDailyHandler));
app.post('/api/cron/daily', ah(cronDailyHandler));

/* ============ Phase 10D+: Teacher Attendance (HOD marks teachers) ============
   Owner: "HOD teacher ki attendance lgay". One record per teacher per
   day (unique teacherId+date in the records layer). Only Admin/HOD
   mark or edit; a teacher reads only his own; students have no
   access. Changing a PAST date requires a reason; every mark/change
   is audit-logged with who/when. */
const TEACHER_ATT_STATUSES = ['Present', 'Absent', 'Late', 'Leave'];
const teacherAttSummary = (records) => {
  const c = { Present: 0, Absent: 0, Late: 0, Leave: 0, total: records.length };
  for (const r of records) if (c[r.status] !== undefined) c[r.status] += 1;
  const eligible = c.total - c.Leave;
  c.percentage = eligible > 0 ? Math.round(((c.Present + c.Late) / eligible) * 1000) / 10 : null;
  return c;
};

app.get('/api/teacher-attendance', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const all = await records.listTeacherAttendance();
  if (req.query.all === '1') return res.json({ ok: true, records: all });
  const date = String(req.query.date || todayStr());
  if (!isDateStr(date)) return res.status(400).json({ ok: false, error: 'Date must be YYYY-MM-DD.' });
  const byTeacher = new Map(all.filter((r) => r.date === date).map((r) => [r.teacherId, r]));
  const teachers = db().teachers.filter((t) => t.active !== false).map((t) => {
    const rec = byTeacher.get(t.teacherId) || null;
    return {
      teacherId: t.teacherId, name: t.name, department: t.department || '',
      status: rec ? rec.status : null, remarks: rec ? rec.remarks || '' : '',
      markedBy: rec ? rec.markedByName || rec.markedBy || null : null,
      markedAt: rec ? rec.updatedAt || rec.markedAt || null : null,
    };
  });
  res.json({ ok: true, date, teachers, summary: teacherAttSummary(all.filter((r) => r.date === date)) });
}));

app.post('/api/teacher-attendance', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const date = String(b.date || todayStr());
  if (!isDateStr(date)) return res.status(400).json({ ok: false, error: 'Date must be YYYY-MM-DD.' });
  if (date > todayStr()) return res.status(400).json({ ok: false, error: 'Teacher attendance cannot be marked for a future date.' });
  const marks = Array.isArray(b.marks) ? b.marks : [];
  if (!marks.length) return res.status(400).json({ ok: false, error: 'No marks sent.' });
  const reason = String(b.reason || '').trim();
  const isPast = date < todayStr();
  let created = 0; let updated = 0; const changes = [];
  for (const m of marks) {
    const teacherId = String(m.teacherId || '').trim();
    const status = String(m.status || '').trim();
    if (!TEACHER_ATT_STATUSES.includes(status)) {
      return res.status(400).json({ ok: false, error: `Invalid status "${status}" for ${teacherId} — use Present, Absent, Late or Leave.` });
    }
    const teacher = db().teachers.find((t) => t.teacherId === teacherId);
    if (!teacher) return res.status(400).json({ ok: false, error: `Teacher "${teacherId}" does not exist.` });
    if (teacher.active === false) return res.status(400).json({ ok: false, error: `Teacher ${teacher.name} (${teacherId}) is deactivated.` });
    const remarks = String(m.remarks || '').trim().slice(0, 300);
    const existing = await records.getTeacherAttendance(teacherId, date);
    const now = new Date().toISOString();
    if (!existing) {
      if (!db().counters) db().counters = {};
      db().counters.teacherAttendance = (db().counters.teacherAttendance || 0) + 1;
      const doc = {
        id: `TATT-${db().counters.teacherAttendance}`, teacherId, teacherName: teacher.name,
        department: teacher.department || '', date, status, remarks,
        markedBy: req.actor.id, markedByName: req.actor.name || req.actor.id, markedAt: now,
        updatedAt: now, history: [],
      };
      const r = await records.createTeacherAttendance(doc);
      if (r.created) { created += 1; changes.push(`${teacher.name} (${teacherId}): ${status}`); }
      else if (r.record.status !== status || (r.record.remarks || '') !== remarks) {
        if (isPast && !reason) return res.status(400).json({ ok: false, error: 'Changing teacher attendance for a past date requires a reason.' });
        await records.updateTeacherAttendance(r.record.id, {
          status, remarks, updatedAt: now,
          history: [...(r.record.history || []), { from: r.record.status, to: status, by: req.actor.name || req.actor.id, at: now, reason }],
        });
        updated += 1; changes.push(`${teacher.name} (${teacherId}): ${r.record.status} → ${status}`);
      }
    } else if (existing.status !== status || (existing.remarks || '') !== remarks) {
      if (isPast && !reason) return res.status(400).json({ ok: false, error: 'Changing teacher attendance for a past date requires a reason.' });
      await records.updateTeacherAttendance(existing.id, {
        status, remarks, updatedAt: now,
        history: [...(existing.history || []), { from: existing.status, to: status, by: req.actor.name || req.actor.id, at: now, reason }],
      });
      updated += 1; changes.push(`${teacher.name} (${teacherId}): ${existing.status} → ${status}`);
    }
  }
  if (changes.length) {
    await addAudit({
      type: 'teacher-attendance-mark', ...auditActor(req),
      reason: `Teacher attendance ${date}: ${changes.join('; ')}${reason ? ` — reason: ${reason}` : ''}`,
    });
    store.persist();
  }
  res.json({ ok: true, date, created, updated, changed: changes.length });
}));

app.get('/api/teacher-attendance/mine', ah(async (req, res) => {
  if (!req.actor || req.actor.role !== 'teacher') {
    return res.status(403).json({ ok: false, error: 'Only a teacher can view his own teacher attendance.' });
  }
  const month = String(req.query.month || todayStr().slice(0, 7));
  const all = (await records.listTeacherAttendance()).filter((r) => r.teacherId === req.actor.id);
  const monthRecords = all.filter((r) => r.date.startsWith(month)).sort((a, b) => a.date.localeCompare(b.date));
  res.json({ ok: true, month, records: monthRecords, summary: teacherAttSummary(monthRecords) });
}));

app.get('/api/teacher-attendance/summary', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const month = String(req.query.month || todayStr().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ ok: false, error: 'Month must be YYYY-MM.' });
  const all = (await records.listTeacherAttendance()).filter((r) => r.date.startsWith(month));
  const rows = db().teachers.filter((t) => t.active !== false).map((t) => ({
    teacherId: t.teacherId, name: t.name, department: t.department || '',
    ...teacherAttSummary(all.filter((r) => r.teacherId === t.teacherId)),
  }));
  res.json({ ok: true, month, rows });
}));

app.get('/api/teacher-attendance/export', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const month = String(req.query.month || todayStr().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ ok: false, error: 'Month must be YYYY-MM.' });
  const all = (await records.listTeacherAttendance()).filter((r) => r.date.startsWith(month))
    .sort((a, b) => a.date.localeCompare(b.date) || a.teacherName.localeCompare(b.teacherName));
  /* Formula-injection guard (same as report exports): a remarks /
     name cell starting with = + - @ must not execute in Excel. */
  const esc = (v) => `"${String(exportLib.guardCell(String(v ?? ''))).replace(/"/g, '""')}"`;
  const lines = ['Date,Teacher ID,Teacher,Department,Status,Remarks,Marked By'];
  for (const r of all) lines.push([r.date, r.teacherId, r.teacherName, r.department, r.status, r.remarks || '', r.markedByName || r.markedBy || ''].map(esc).join(','));
  await addAudit({ type: 'teacher-attendance-export', ...auditActor(req), reason: `Teacher attendance exported for ${month} (${all.length} records)` });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`rollsync-teacher-attendance-${month}.csv`));
  res.send('﻿' + lines.join('\n'));
}));

/* ------------------- Phase 7: holidays (G-01) --------------------- */
/* Admin-managed holiday list in the main document. Staff read it
   (Admin sees active + inactive; teachers active only). Creating an
   ACTIVE holiday auto-cancels that date's Scheduled lectures that
   have NO attendance records (lectures already marked or already
   held are history and stay), each audited as a lecture-cancel with
   reason 'Holiday'. Generation skips holiday dates (see
   generateLecturesForEntry). */
app.get('/api/holidays', (req, res) => {
  if (!requireStaff(req, res)) return;
  const list = holidaysList().filter((h) => req.actor.role === 'admin' || h.active !== false)
    .slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  res.json({ ok: true, holidays: list });
});

/* B6 holiday sweep: activating cancels untouched Scheduled lectures
   on the date; deactivating/deleting regenerates published entries
   so lectures can exist again. */
async function holidaySweepCancel(req, holiday) {
  let autoCancelled = 0;
  for (const l of await records.listLectures()) {
    if (l.date !== holiday.date || lectureStatus(l) !== 'Scheduled') continue;
    const recs = await records.attendanceForLecture(l.id);
    if (recs.length) continue;
    await records.updateLecture(l.id, {
      status: 'Cancelled', cancelReason: 'Holiday', cancelledBy: req.actor.id, cancelledAt: new Date().toISOString(),
    });
    autoCancelled++;
    await addAudit({ type: 'lecture-cancel', ...auditActor(req), lectureId: l.id, ...lectureSnapshot(l), reason: 'Holiday' });
  }
  return autoCancelled;
}
async function holidayRegenerate(date) {
  if (date < todayStr()) return 0;
  let created = 0;
  for (const e of timetableList()) {
    if (e.active === false || e.status === 'archived' || !entryPublished(e)) continue;
    if (e.effectiveFrom > date || e.effectiveTo < date || dayNameOf(date) !== e.day) continue;
    const out = await generateLecturesForEntry(e);
    created += out.created || 0;
  }
  return created;
}
app.post('/api/holidays', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const date = String(b.date || '').trim();
  const name = String(b.name || '').trim();
  if (!date || !name) return res.status(400).json({ ok: false, error: 'Holiday date and name are required.' });
  if (!isDateStr(date)) return res.status(400).json({ ok: false, error: 'Holiday date must be a valid date (YYYY-MM-DD).' });
  if (holidaysList().some((h) => h.date === date && h.active !== false)) {
    return res.status(409).json({ ok: false, error: `An active holiday already exists on ${date}.` });
  }
  if (!db().counters) db().counters = {};
  db().counters.holiday = (db().counters.holiday || 0) + 1;
  const holiday = { id: `HOL-${db().counters.holiday}`, date, name, active: true };
  holidaysList().push(holiday);
  const autoCancelled = await holidaySweepCancel(req, holiday);
  await addAudit({
    type: 'holiday-create', ...auditActor(req), count: autoCancelled,
    reason: `Holiday created: ${name} on ${date} — ${autoCancelled} untouched Scheduled lecture(s) auto-cancelled`,
  });
  store.persist();
  res.json({ ok: true, holiday, autoCancelled });
}));

app.put('/api/holidays/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const holiday = holidaysList().find((h) => h.id === req.params.id);
  if (!holiday) return res.status(404).json({ ok: false, error: 'Holiday not found' });
  const b = req.body || {};
  const wasActive = holiday.active !== false;
  if (b.name !== undefined && String(b.name).trim()) holiday.name = String(b.name).trim();
  if (b.active !== undefined && typeof b.active === 'boolean') holiday.active = b.active;
  let autoCancelled = 0; let regenerated = 0;
  if (!wasActive && holiday.active !== false) autoCancelled = await holidaySweepCancel(req, holiday);
  if (wasActive && holiday.active === false) regenerated = await holidayRegenerate(holiday.date);
  await addAudit({
    type: 'holiday-update', ...auditActor(req), count: autoCancelled + regenerated,
    reason: `Holiday updated: ${holiday.name} on ${holiday.date} — active: ${holiday.active !== false}${autoCancelled ? `; ${autoCancelled} untouched Scheduled lecture(s) auto-cancelled` : ''}${regenerated ? `; ${regenerated} lecture(s) regenerated` : ''}`,
  });
  store.persist();
  res.json({ ok: true, holiday, autoCancelled, regenerated });
}));

app.delete('/api/holidays/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const holiday = holidaysList().find((h) => h.id === req.params.id);
  if (!holiday) return res.status(404).json({ ok: false, error: 'Holiday not found' });
  const typed = String((req.body && req.body.confirmName) || '').trim();
  if (typed.toLowerCase() !== String(holiday.name).trim().toLowerCase()) {
    return res.status(400).json({ ok: false, error: `Type the exact name "${holiday.name}" to confirm deletion.` });
  }
  const cancelled = (await records.listLectures()).filter((l) => l.date === holiday.date && l.cancelReason === 'Holiday').length;
  if (cancelled > 0) {
    return res.status(409).json({ ok: false, deleteBlocked: true, dependencies: { 'lectures cancelled for this holiday': cancelled },
      error: `Cannot delete holiday "${holiday.name}" — ${cancelled} lecture(s) were cancelled because of it. Use Deactivate instead.` });
  }
  const wasActive = holiday.active !== false;
  db().holidays = holidaysList().filter((h) => h.id !== holiday.id);
  const regenerated = wasActive ? await holidayRegenerate(holiday.date) : 0;
  await addAudit({ type: 'holiday-delete', ...auditActor(req), reason: `Holiday deleted (mistaken record): ${holiday.name} on ${holiday.date}${regenerated ? `; ${regenerated} lecture(s) regenerated` : ''}` });
  store.persist(); await store.saveNow();
  res.json({ ok: true, deleted: { id: holiday.id, name: holiday.name, date: holiday.date }, regenerated });
}));

/* ------------------------- Lecture lifecycle ------------------------ */

/* My Lectures: the signed-in teacher's assigned lectures (today and
   upcoming by default). The Super Admin may pass ?teacherId= or see
   all. Each row carries its lifecycle status and marking progress. */
app.get('/api/lectures/mine', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  /* Phase 7 (G-22): generation-on-read — top up stale horizons
     before reading (system-attributed; see extendGenerationHorizon). */
  await extendGenerationHorizon({ actor: { role: 'admin', id: 'system', name: 'System (generation-on-read)' } });
  const teacherId = ownTeacherScope(req) || String(req.query.teacherId || '');
  const today = todayStr();
  /* Phase 7 filters: status keeps its existing comma-list meaning;
     when a single exact status is given it behaves the same. Plus
     date (exact), department, session, shift. */
  const statuses = String(req.query.status || 'Scheduled,Open').split(',').map((s) => s.trim()).filter(Boolean);
  const includePast = req.query.all === '1';
  let lectures = (await records.listLectures())
    .filter((l) => (!teacherId || l.teacherId === teacherId) && statuses.includes(lectureStatus(l)) && (includePast || l.date >= today))
    .filter((l) => (!req.query.date || l.date === String(req.query.date)) &&
      (!req.query.department || l.department === String(req.query.department)) &&
      (!req.query.session || l.session === String(req.query.session)) &&
      (!req.query.shift || l.shift === String(req.query.shift)))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1
      : String(a.startTime || '').localeCompare(String(b.startTime || '')) || a.subject.localeCompare(b.subject)));
  /* Phase 7 (G-19): optional limit (default none — the shape is
     unchanged); when supplied it is capped at 1000.
     Phase C (item 10): page/pageSize/sort/order opt-in on top of
     that (limit still means "first N"). Pagination slices BEFORE
     the marked/total enrichment, so a page costs one page of
     attendance lookups, not the whole list. */
  lectures = applySort(lectures, req.query, {
    date: 'date', subject: 'subject', startTime: 'startTime',
    department: 'department', teacherName: 'teacherName',
  });
  const lecPg = paginate(lectures, parsePagination(req.query, { defaultPageSize: 50, maxPageSize: 1000 }));
  lectures = lecPg.items;
  const out = [];
  for (const l of lectures) {
    const recs = await records.attendanceForLecture(l.id);
    const total = db().students.filter((x) => stats.sameScope(l, x)).length;
    const counts = { present: 0, late: 0, absent: 0, leave: 0 };
    recs.forEach((r) => { const k = String(r.status || '').toLowerCase(); if (k in counts) counts[k]++; });
    out.push({ ...l, status: lectureStatus(l), marked: recs.length, total, counts, notMarked: Math.max(0, total - recs.length), editDeadline: attendanceEditDeadline(l), reopenDeadline: lectureReopenDeadline(l) });
  }
  const allMine = (await records.listLectures()).filter((l) => !teacherId || l.teacherId === teacherId);
  const summary = {
    today: allMine.filter((l) => l.date === today && lectureStatus(l) !== 'Cancelled').length,
    upcoming: allMine.filter((l) => l.date > today && lectureStatus(l) === 'Scheduled').length,
    openSessions: allMine.filter((l) => lectureStatus(l) === 'Open').length,
    completed: allMine.filter((l) => lectureStatus(l) === 'Closed').length,
    cancelled: allMine.filter((l) => lectureStatus(l) === 'Cancelled').length,
    pendingRequests: (db().attendanceCorrectionRequests || []).filter((r) => r.status === 'Pending' && (!teacherId || r.teacherId === teacherId)).length
      + (db().lectureRescheduleRequests || []).filter((r) => r.status === 'Pending' && (!teacherId || r.teacherId === teacherId)).length,
  };
  res.json({ ok: true, lectures: out, summary, total: lecPg.total, page: lecPg.page, pageSize: lecPg.pageSize, totalPages: lecPg.totalPages,
    scope: { hodOwnOnly: isHodActor(req), teacherId: teacherId || null, linked: !isHodActor(req) || teacherId !== '__no_linked_teacher__' } });
}));

/* Load a lecture for a lifecycle action and authorise the actor: the
   Super Admin may act on any lecture; a teacher only on a lecture
   assigned to him, inside his assigned class scopes. */
async function loadLectureForAction(req, res) {
  const lecture = await records.getLectureById(req.params.id);
  if (!lecture) { res.status(404).json({ ok: false, error: 'Lecture not found' }); return null; }
  if (req.actor.role === 'teacher') {
    if (lecture.teacherId !== req.actor.id) {
      res.status(403).json({ ok: false, error: 'This lecture is not assigned to you.' });
      return null;
    }
    if (!scopeAssigned(req.actor.record, { department: lecture.department, programme: lecture.programme, session: lecture.session, semester: lecture.semester, shift: lecture.shift, groupId: lecture.groupId || null, subject: lecture.subject, offeringId: lecture.offeringId || null, date: lecture.date }, await loadTeachingAssignments())) {
      res.status(403).json({ ok: false, error: 'This class is not in your assigned classes — ask the Super Admin to update your assignments.' });
      return null;
    }
  }
  return lecture;
}

app.post('/api/lectures/:id/open', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const lecture = await loadLectureForAction(req, res);
  if (!lecture) return;
  const status = lectureStatus(lecture);
  if (status === 'Open') {
    const automaticAttendance = await daEnsureAutomaticSession(req, lecture, { teacherLocation: (req.body || {}).teacherLocation || null, radiusM: daParseRadius((req.body || {}).radiusM).radiusM });
    return res.json({ ok: true, lecture, alreadyOpen: true, automaticAttendance });
  }
  if (status === 'Closed') return res.status(409).json({ ok: false, code: 'LECTURE_CLOSED', error: 'Lecture is closed — use Reopen (same day until 11:59 PM) or submit an Attendance Correction Request for Admin/HOD approval.' });
  if (status === 'Cancelled') return res.status(409).json({ ok: false, error: 'Lecture cancelled — it cannot be opened.' });
  const updated = await records.updateLecture(lecture.id, {
    status: 'Open', openedBy: req.actor.id, openedByName: req.actor.name, openedAt: new Date().toISOString(),
  });
  await addAudit({
    type: 'lecture-open', ...auditActor(req),
    lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: `Lecture opened: ${lecture.subject} (${lecture.date})`,
  });
  /* Automatic attendance (owner): opening/starting the lecture is
     the trigger — backend creates the GPS session from the
     teacher's foreground location (10 m radius) and notifies the
     enrolled students. No separate teacher step. */
  const automaticAttendance = await daEnsureAutomaticSession(req, updated, { teacherLocation: (req.body || {}).teacherLocation || null, radiusM: daParseRadius((req.body || {}).radiusM).radiusM });
  store.persist();
  res.json({ ok: true, lecture: updated, automaticAttendance });
}));

app.post('/api/lectures/:id/close', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const lecture = await loadLectureForAction(req, res);
  if (!lecture) return;
  const status = lectureStatus(lecture);
  if (status === 'Scheduled') return res.status(409).json({ ok: false, error: 'Lecture is not open — open it before closing.' });
  if (status === 'Closed') return res.status(409).json({ ok: false, error: 'Lecture already closed.' });
  if (status === 'Cancelled') return res.status(409).json({ ok: false, error: 'Lecture cancelled — it cannot be closed.' });
  const b = req.body || {};
  const roster = await rosterFor(lecture);
  const unmarked = roster.filter((s) => !s.status && isActive(s));
  /* Closing over unmarked students is a deliberate act: the caller must
     either run the Mark-All-Unmarked-Absent flow as part of the close
     (markRemainingAbsent) or explicitly confirm closing as-is. */
  if (unmarked.length && !b.markRemainingAbsent && !b.confirm) {
    return res.status(400).json({
      ok: false, needsConfirmation: true, unmarked: unmarked.length,
      error: `${unmarked.length} student(s) are not marked yet. Confirm closing — either mark them Absent as part of this close, or close the lecture leaving them unmarked.`,
    });
  }
  let markedAbsent = 0;
  if (unmarked.length && b.markRemainingAbsent) {
    for (const st of unmarked) {
      const { inserted } = await records.insertAttendance({
        id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: st.id, status: 'Absent', ...markingFields(req, lecture.teacherId),
        method: 'Manual', attendanceSource: 'Manual', markedAt: new Date().toISOString(),
      });
      if (inserted) markedAbsent++;
    }
    if (markedAbsent) {
      await addAudit({
        type: 'mark-all-absent', ...auditActor(req),
        lectureId: lecture.id, ...lectureSnapshot(lecture), count: markedAbsent,
        reason: `Lecture closed — ${markedAbsent} unmarked student(s) marked Absent`,
      });
    }
  }
  const recs = await records.attendanceForLecture(lecture.id);
  const byStudent = new Map(recs.map((r) => [r.studentId, r.status]));
  const counts = { present: 0, late: 0, absent: 0, leave: 0, notMarked: 0, total: roster.length };
  roster.forEach((s) => {
    const st = byStudent.get(s.id);
    if (st === 'Present') counts.present++;
    else if (st === 'Late') counts.late++;
    else if (st === 'Absent') counts.absent++;
    else if (st === 'Leave') counts.leave++;
    else counts.notMarked++;
  });
  const updated = await records.updateLecture(lecture.id, {
    status: 'Closed', closedBy: req.actor.id, closedByName: req.actor.name,
    closedAt: new Date().toISOString(), closeSummary: counts,
  });
  await addAudit({
    type: 'lecture-close', ...auditActor(req),
    lectureId: lecture.id, ...lectureSnapshot(lecture), count: counts.total,
    reason: `Lecture closed: ${lecture.subject} (${lecture.date}) — Present ${counts.present}, Late ${counts.late}, Absent ${counts.absent}, Leave ${counts.leave}, Not Marked ${counts.notMarked}`,
  });
  store.persist();
  /* Phase 5: closure finalises the register — anyone this lecture
     pushed below the threshold gets his (single, unstacked) warning. */
  for (const s of roster) { if (isActive(s)) await maybeWarnLowAttendance(s.id); }
  await backfillLeaveForLecture(updated);
  const automaticAttendance = await daCloseAutomaticSession(req, updated);
  res.json({ ok: true, lecture: updated, counts, markedAbsent, automaticAttendance });
}));

app.post('/api/lectures/:id/cancel', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const lecture = await records.getLectureById(req.params.id);
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found' });
  const reason = String((req.body || {}).reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required to cancel a lecture.' });
  const status = lectureStatus(lecture);
  if (status === 'Closed') return res.status(409).json({ ok: false, error: 'A closed lecture cannot be cancelled.' });
  if (status === 'Cancelled') return res.status(409).json({ ok: false, error: 'Lecture already cancelled.' });
  const updated = await records.updateLecture(lecture.id, {
    status: 'Cancelled', cancelReason: reason, cancelledBy: req.actor.id, cancelledAt: new Date().toISOString(),
  });
  await addAudit({
    type: 'lecture-cancel', ...auditActor(req),
    lectureId: lecture.id, ...lectureSnapshot(lecture), reason,
  });
  store.persist();
  res.json({ ok: true, lecture: updated });
}));

app.post('/api/lectures/:id/reopen', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const lecture = await loadLectureForAction(req, res);
  if (!lecture) return;
  if (req.actor.role === 'teacher' && !lectureReopenDeadline(lecture).canReopenToday) {
    return res.status(403).json({ ok: false, code: 'REOPEN_DEADLINE_PASSED', error: `Reopen time ended at ${lectureReopenDeadline(lecture).deadline}. A closed lecture can only be reopened the same day until 11:59 PM — submit an Attendance Correction Request for Admin/HOD approval.` });
  }
  const reason = String((req.body || {}).reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required to reopen a closed lecture.' });
  const status = lectureStatus(lecture);
  if (status === 'Open') return res.status(409).json({ ok: false, error: 'Lecture is already open.' });
  if (status === 'Scheduled') return res.status(409).json({ ok: false, error: 'This lecture has not been held yet — open it instead of reopening.' });
  if (status === 'Cancelled') return res.status(409).json({ ok: false, error: 'A cancelled lecture cannot be reopened.' });
  const history = [...(Array.isArray(lecture.reopenHistory) ? lecture.reopenHistory : []),
    { by: req.actor.id, byName: req.actor.name, at: new Date().toISOString(), reason, previousClosedAt: lecture.closedAt || null }];
  const updated = await records.updateLecture(lecture.id, {
    status: 'Open', reopenHistory: history, reopenedBy: req.actor.id, reopenedAt: new Date().toISOString(),
  });
  await addAudit({
    type: 'lecture-reopen', ...auditActor(req),
    lectureId: lecture.id, ...lectureSnapshot(lecture), reason,
  });
  const automaticAttendance = await daEnsureAutomaticSession(req, updated, { teacherLocation: (req.body || {}).teacherLocation || null, radiusM: daParseRadius((req.body || {}).radiusM).radiusM });
  store.persist();
  res.json({ ok: true, lecture: updated, automaticAttendance });
}));

/* Phase 7 (G-02): reassign ONE lecture to another teacher. Admin
   only; only a Scheduled or Open lecture can move (a held/closed or
   cancelled lecture's teacher is history). The new teacher must
   exist, be active, and be ASSIGNED to the lecture's class scope
   (subject included when his assignment names subjects). */
app.post('/api/lectures/:id/reassign', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const lecture = await records.getLectureById(req.params.id);
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found' });
  const status = lectureStatus(lecture);
  if (status !== 'Scheduled' && status !== 'Open') {
    return res.status(409).json({ ok: false, error: `A ${status.toLowerCase()} lecture cannot be reassigned — only Scheduled or Open lectures can change teacher.` });
  }
  const toId = String((req.body || {}).teacherId || '').trim();
  const to = db().teachers.find((x) => x.teacherId === toId);
  if (!to) return res.status(400).json({ ok: false, error: `Teacher "${toId}" does not exist.` });
  if (to.active === false) return res.status(400).json({ ok: false, error: `Teacher ${to.name} (${to.teacherId}) is deactivated and cannot be assigned lectures.` });
  if (!teacherCoversScope(to, { department: lecture.department, programme: lecture.programme, session: lecture.session, semester: lecture.semester, shift: lecture.shift, groupId: lecture.groupId || null, subject: lecture.subject, offeringId: lecture.offeringId || null, date: lecture.date }, await loadTeachingAssignments())) {
    return res.status(400).json({ ok: false, error: `Teacher ${to.name} (${to.teacherId}) is not assigned to this class (${lecture.department}, ${lecture.session}, ${lecture.shift}${lecture.subject ? `, ${lecture.subject}` : ''}) — update his assignments first, or choose another teacher.` });
  }
  const clash = (await lectureSlotConflicts({ ...lecture, teacherId: to.teacherId, teacherName: to.name }, lecture.id))
    .filter((c) => c.type === 'teacher-clash');
  if (clash.length) return res.status(409).json({ ok: false, error: `Cannot reassign — ${clash.map((c) => c.message).join(' ')}`, conflicts: clash });
  const oldName = lecture.teacherName || lecture.teacherId;
  let updated;
  try {
    const link = await relinkAssignmentFor(lecture, to);
    updated = await records.updateLecture(lecture.id, { teacherId: to.teacherId, teacherName: to.name, ...link });
    updateSessionOwners(lecture.id, to);
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ ok: false, error: 'Another lecture with the same class, subject, date and teacher already exists — this lecture cannot be moved.' });
    throw err;
  }
  await addAudit({
    type: 'lecture-reassign', ...auditActor(req),
    lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: `Lecture reassigned: ${lecture.subject} (${lecture.date}) — ${oldName} → ${to.name} (${to.teacherId})`,
  });
  store.persist();
  res.json({ ok: true, lecture: updated });
}));

/* ===== Phase B (features 8 + 9): makeup lectures, rescheduling,
   teacher leave self-service and lecture rescheduling requests =====
   - Makeup: staff create a one-off Scheduled lecture (teacher only
     for his own assigned class; Admin/HOD for a chosen teacher).
   - Reschedule (direct): Admin/HOD move a Scheduled lecture.
     Teachers do not move lectures directly — they file a
     rescheduling REQUEST and Admin/HOD decide (feature 9), so the
     timetable never changes under students without a decision.
   - Teacher leave: teacher applies for himself; Admin/HOD decide
     with a coverage/substitute note; approval marks teacher
     attendance Leave for dates not already marked otherwise.
   Every path conflict-checks (teacher / class / classroom-by-ID),
   audit-logs, and notifies the affected teacher + class students.
   History is preserved: a rescheduled lecture keeps its original
   slot in rescheduleHistory; nothing is deleted. */

async function lectureSlotConflicts(candidate, excludeId = null) {
  const conflicts = [];
  if (!candidate.date || !candidate.startTime || !candidate.endTime) return conflicts;
  const lectures = await records.listLectures();
  for (const l of lectures) {
    if (l.id === excludeId || l.date !== candidate.date) continue;
    if (lectureStatus(l) === 'Cancelled') continue;
    if (!l.startTime || !l.endTime) continue;
    if (!(l.startTime < candidate.endTime && candidate.startTime < l.endTime)) continue;
    const split = groupsDisjoint(l, candidate);
    const when = `${candidate.date} ${l.startTime}–${l.endTime}`;
    if (l.teacherId === candidate.teacherId && !split) {
      conflicts.push({ type: 'teacher-clash', lectureId: l.id,
        message: `Teacher conflict — ${candidate.teacherName || candidate.teacherId} already has "${l.subject}" on ${when}.` });
    }
    if (l.department === candidate.department && (l.programme || '') === (candidate.programme || '')
      && l.session === candidate.session && (l.semester || '') === (candidate.semester || '')
      && l.shift === candidate.shift && !split) {
      conflicts.push({ type: 'class-clash', lectureId: l.id,
        message: `Class conflict — this class already has "${l.subject}" on ${when}.` });
    }
    if ((candidate.room || candidate.roomId) && sameClassroom(l, candidate) && !split) {
      conflicts.push({ type: 'room-clash', lectureId: l.id,
        message: `Room conflict — Room ${candidate.room || candidate.roomId} is already booked on ${when} for "${l.subject}" (${l.teacherName || l.teacherId}).` });
    }
  }
  return conflicts;
}
function notifyLectureClass(lecture, payload) {
  for (const st of (db().students || [])) {
    if (st.active === false || !stats.sameScope(lecture, st)) continue;
    notify({ userId: st.id, userRole: 'student', ...payload, relatedId: lecture.id });
  }
}
function slotFieldsError(b) {
  const date = String(b.date || '').trim();
  const startTime = String(b.startTime || '').trim();
  const endTime = String(b.endTime || '').trim();
  if (!isDateStr(date)) return { error: 'Date must be a valid date (YYYY-MM-DD).' };
  if (!isTimeStr(startTime) || !isTimeStr(endTime)) return { error: 'Start and end times must be in 24-hour HH:MM format.' };
  if (endTime <= startTime) return { error: 'End time must be after start time.' };
  return { date, startTime, endTime };
}

/* Create a makeup lecture. Body: either basedOnLectureId (scope,
   subject, teacher, group copied from that lecture) or explicit
   scope fields; plus date/startTime/endTime/room|roomId/reason. */
app.post('/api/lectures/makeup', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required for a makeup lecture (for example: lecture missed due to a holiday).' });
  const slot = slotFieldsError(b);
  if (slot.error) return res.status(400).json({ ok: false, error: slot.error });
  if (slot.date < todayStr()) return res.status(400).json({ ok: false, error: 'A makeup lecture cannot be scheduled in the past — choose today or a future date.' });
  let base = null;
  if (b.basedOnLectureId) {
    base = await records.getLectureById(String(b.basedOnLectureId));
    if (!base) return res.status(404).json({ ok: false, error: 'The lecture this makeup is based on was not found.' });
  }
  const teacherId = req.actor.role === 'teacher' ? req.actor.id
    : String(b.teacherId || (base && base.teacherId) || '').trim();
  const teacher = db().teachers.find((t) => t.teacherId === teacherId);
  if (!teacher) return res.status(400).json({ ok: false, error: `Teacher "${teacherId}" does not exist — choose the makeup teacher.` });
  if (teacher.active === false) return res.status(400).json({ ok: false, error: `Teacher ${teacher.name} (${teacherId}) is deactivated and cannot take a makeup lecture.` });
  const scope = {
    department: String(b.department || (base && base.department) || '').trim(),
    programme: String(b.programme || b.program || (base && base.programme) || '').trim(),
    session: String(b.session || (base && base.session) || '').trim(),
    semester: String(b.semester || (base && base.semester) || '').trim(),
    shift: canonicalShiftName(b.shift || (base && base.shift) || ''),
    subject: String(b.subject || (base && base.subject) || '').trim(),
    groupId: String(b.groupId || (base && base.groupId) || '').trim() || null,
    groupName: String(b.groupName || (base && base.groupName) || '').trim(),
  };
  for (const f of ['department', 'session', 'shift', 'subject']) {
    if (!scope[f]) return res.status(400).json({ ok: false, error: `Missing field: ${f} — base the makeup on an existing lecture or send the full class scope.` });
  }
  if (req.actor.role === 'teacher') {
    if (base && base.teacherId !== req.actor.id) {
      return res.status(403).json({ ok: false, error: 'That lecture belongs to another teacher — a makeup for it is created by that teacher or the Admin/HOD.' });
    }
    if (!scopeAssigned(req.actor.record, { ...scope, date: slot.date }, await loadTeachingAssignments())) {
      return res.status(403).json({ ok: false, error: 'This class is not in your assigned classes — ask the Super Admin to update your assignments.' });
    }
    if (!actorCan(req, 'canCreateLectures')) {
      return res.status(403).json({ ok: false, error: 'Creating lectures directly is switched off for your account — ask the Admin/HOD to schedule the makeup.' });
    }
  }
  const roomRef = resolveRoomRef({ roomId: b.roomId || b.classroomId, room: b.room !== undefined ? b.room : (base && base.room) });
  if (roomRef.error) return res.status(400).json({ ok: false, error: roomRef.error });
  const subject = (base && base.subjectId ? db().subjects.find((x) => x.id === base.subjectId) : null)
    || db().subjects.find((x) => x.name === scope.subject) || null;
  const candidate = {
    ...scope, teacherId, teacherName: teacher.name,
    date: slot.date, startTime: slot.startTime, endTime: slot.endTime,
    room: roomRef.room || null, roomId: roomRef.roomId,
  };
  const conflicts = await lectureSlotConflicts(candidate);
  if (conflicts.length) {
    return res.status(409).json({ ok: false, error: `Cannot schedule the makeup — ${conflicts.map((c) => c.message).join(' ')}`, conflicts });
  }
  const doc = {
    id: `LEC-${++db().counters.lecture}`,
    ...candidate,
    subjectId: subject ? subject.id : (base && base.subjectId) || null,
    subjectCode: (subject && subject.code) || (base && base.subjectCode) || '',
    offeringId: (base && base.offeringId) || null,
    teachingAssignmentId: (base && base.teachingAssignmentId) || null,
    period: null, lectureType: (base && base.lectureType) || 'Theory',
    timetableId: null, kind: 'makeup',
    makeupOf: base ? base.id : null, makeupReason: reason,
    status: 'Scheduled', openedBy: null, openedAt: null, closedBy: null, closedAt: null,
    closeSummary: null, cancelReason: null, reopenHistory: [], rescheduleHistory: [],
    createdBy: req.actor.id, createdByName: req.actor.name || req.actor.id, createdAt: new Date().toISOString(),
  };
  let lecture;
  try {
    const created = await records.createLecture(doc);
    if (!created.created) {
      return res.status(409).json({ ok: false, error: 'A lecture for this class, subject, teacher, date and time slot already exists. Choose another time slot, or reschedule the existing lecture.' });
    }
    lecture = created.lecture;
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ ok: false, error: 'A lecture for this class, subject, teacher and date already exists.' });
    throw err;
  }
  await backfillLeaveForLecture(lecture);
  await addAudit({ type: 'lecture-makeup-create', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: `Makeup lecture created: ${lecture.subject} on ${lecture.date} ${lecture.startTime}–${lecture.endTime}${lecture.room ? `, Room ${lecture.room}` : ''} for ${teacher.name} (${teacherId})${base ? ` (based on ${base.id}, ${base.date})` : ''} — ${reason}` });
  if (teacherId !== req.actor.id) {
    notify({ userId: teacherId, userRole: 'teacher', type: 'lecture-makeup', title: 'Makeup lecture scheduled',
      message: `A makeup ${lecture.subject} lecture is scheduled on ${lecture.date} ${lecture.startTime}–${lecture.endTime}${lecture.room ? ` in Room ${lecture.room}` : ''}. See My Lectures.`, relatedId: lecture.id });
  }
  notifyLectureClass(lecture, { type: 'lecture-makeup', title: 'Makeup lecture scheduled',
    message: `A makeup ${lecture.subject} lecture is scheduled on ${lecture.date} ${lecture.startTime}–${lecture.endTime}${lecture.room ? ` in Room ${lecture.room}` : ''}.` });
  store.persist();
  res.json({ ok: true, lecture });
}));

/* Shared reschedule engine (direct Admin action + approved teacher
   request). Returns { lecture } or { status, error, conflicts }. */
async function performLectureReschedule(req, lecture, slot, roomRef, reason) {
  if (!isDateStr(slot.date) || slot.date < todayStr())
    return { status: 400, error: 'A lecture cannot be rescheduled into the past — choose today or a future date.' };
  const status = lectureStatus(lecture);
  if (status !== 'Scheduled') {
    return { status: 409, error: `A ${status.toLowerCase()} lecture cannot be rescheduled — only a Scheduled lecture can move.` };
  }
  const recs = await records.attendanceForLecture(lecture.id);
  if (recs.length) return { status: 409, error: 'This lecture already has attendance records — it cannot be moved.' };
  const candidate = { ...lecture, date: slot.date, startTime: slot.startTime, endTime: slot.endTime,
    room: roomRef.room || null, roomId: roomRef.roomId };
  const conflicts = await lectureSlotConflicts(candidate, lecture.id);
  if (conflicts.length) {
    return { status: 409, error: `Cannot reschedule — ${conflicts.map((c) => c.message).join(' ')}`, conflicts };
  }
  const history = [...(Array.isArray(lecture.rescheduleHistory) ? lecture.rescheduleHistory : []),
    { from: { date: lecture.date, startTime: lecture.startTime || null, endTime: lecture.endTime || null, room: lecture.room || null, roomId: lecture.roomId || null },
      to: { date: slot.date, startTime: slot.startTime, endTime: slot.endTime, room: roomRef.room || null, roomId: roomRef.roomId },
      by: req.actor.id, byName: req.actor.name || req.actor.id, at: new Date().toISOString(), reason }];
  let updated;
  try {
    updated = await records.updateLecture(lecture.id, {
      date: slot.date, startTime: slot.startTime, endTime: slot.endTime,
      room: roomRef.room || null, roomId: roomRef.roomId, rescheduleHistory: history,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return { status: 409, error: 'Another lecture for this class, subject, teacher and date already exists — this lecture cannot move to that date.' };
    }
    throw err;
  }
  await backfillLeaveForLecture(updated);
  await addAudit({ type: 'lecture-reschedule', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(updated),
    reason: `Lecture rescheduled: ${lecture.subject} ${lecture.date} ${lecture.startTime || ''}–${lecture.endTime || ''} → ${slot.date} ${slot.startTime}–${slot.endTime}${roomRef.room ? `, Room ${roomRef.room}` : ''} — ${reason}` });
  if (lecture.teacherId !== req.actor.id) {
    notify({ userId: lecture.teacherId, userRole: 'teacher', type: 'lecture-rescheduled', title: 'Lecture rescheduled',
      message: `Your ${lecture.subject} lecture moved from ${lecture.date} to ${slot.date} ${slot.startTime}–${slot.endTime}${roomRef.room ? ` in Room ${roomRef.room}` : ''}. See My Lectures.`, relatedId: lecture.id });
  }
  notifyLectureClass(updated, { type: 'lecture-rescheduled', title: 'Lecture rescheduled',
    message: `The ${lecture.subject} lecture moved from ${lecture.date} to ${slot.date} ${slot.startTime}–${slot.endTime}${roomRef.room ? ` in Room ${roomRef.room}` : ''}.` });
  store.persist();
  return { lecture: updated };
}

/* Direct reschedule — Admin/HOD only. Teachers use the request
   flow below so a move is always decided, never silent. */
app.post('/api/lectures/:id/reschedule', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const lecture = await records.getLectureById(req.params.id);
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found' });
  const b = req.body || {};
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required to reschedule a lecture.' });
  const slot = slotFieldsError({ date: b.date || lecture.date, startTime: b.startTime || lecture.startTime, endTime: b.endTime || lecture.endTime });
  if (slot.error) return res.status(400).json({ ok: false, error: slot.error });
  const roomRef = resolveRoomRef({ roomId: b.roomId || b.classroomId, room: b.room !== undefined ? b.room : lecture.room },
    { allowInactiveId: lecture.roomId || null });
  if (roomRef.error) return res.status(400).json({ ok: false, error: roomRef.error });
  const out = await performLectureReschedule(req, lecture, slot, roomRef, reason);
  if (out.error) return res.status(out.status).json({ ok: false, error: out.error, conflicts: out.conflicts || undefined });
  res.json({ ok: true, lecture: out.lecture });
}));

/* ---- Teacher leave self-service (feature 9) ---- */
function teacherLeavesList() {
  if (!Array.isArray(db().teacherLeaves)) db().teacherLeaves = [];
  return db().teacherLeaves;
}
function rescheduleRequestsList() {
  if (!Array.isArray(db().lectureRescheduleRequests)) db().lectureRescheduleRequests = [];
  return db().lectureRescheduleRequests;
}
const TEACHER_LEAVE_TYPES = ['Sick Leave', 'Casual Leave', 'Emergency Leave', 'Other'];

app.get('/api/teacher-leaves', ah(async (req, res) => {
  if (req.actor.role === 'teacher') {
    return res.json({ ok: true, leaves: teacherLeavesList().filter((l) => l.teacherId === req.actor.id).slice().reverse() });
  }
  if (!requireAdmin(req, res)) return;
  const q = req.query || {};
  let list = teacherLeavesList().slice().reverse();
  if (q.status) list = list.filter((l) => l.status === String(q.status));
  if (q.teacherId) list = list.filter((l) => l.teacherId === String(q.teacherId));
  res.json({ ok: true, leaves: list });
}));

app.post('/api/teacher-leaves', ah(async (req, res) => {
  invalidateDataView();
  if (!req.actor || req.actor.role !== 'teacher') {
    return res.status(403).json({ ok: false, error: 'Only a teacher can apply for his own leave.' });
  }
  const b = req.body || {};
  const teacher = req.actor.record;
  const fromDate = String(b.fromDate || '').trim();
  const toDate = String(b.toDate || '').trim();
  const reason = String(b.reason || '').trim();
  if (!isDateStr(fromDate) || !isDateStr(toDate)) return res.status(400).json({ ok: false, error: 'From and To dates must be valid dates (YYYY-MM-DD).' });
  if (toDate < fromDate) return res.status(400).json({ ok: false, error: 'To Date cannot be before From Date.' });
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required for leave.' });
  const conflict = teacherLeavesList().find((l) => l.teacherId === teacher.teacherId
    && (l.status === 'Pending' || l.status === 'Approved')
    && l.fromDate <= toDate && fromDate <= l.toDate);
  if (conflict) {
    return res.status(409).json({ ok: false, error: `These dates overlap your ${conflict.status.toLowerCase()} leave application from ${conflict.fromDate} to ${conflict.toDate}.`, conflict: { id: conflict.id, status: conflict.status, fromDate: conflict.fromDate, toDate: conflict.toDate } });
  }
  let substitute = null;
  const substituteTeacherId = String(b.substituteTeacherId || '').trim() || null;
  if (substituteTeacherId) {
    substitute = db().teachers.find((t) => t.teacherId === substituteTeacherId) || null;
    if (!substitute) return res.status(400).json({ ok: false, error: `Substitute teacher "${substituteTeacherId}" does not exist.` });
    if (substitute.teacherId === teacher.teacherId) return res.status(400).json({ ok: false, error: 'You cannot name yourself as your own substitute.' });
    if (substitute.active === false) return res.status(400).json({ ok: false, error: `Substitute teacher ${substitute.name} is deactivated.` });
  }
  /* Affected lectures are computed server-side from the teacher's
     own Scheduled/Open lectures in the range — never trusted from
     the client — so the approver sees the real coverage need. */
  const affected = (await records.listLectures())
    .filter((l) => l.teacherId === teacher.teacherId && l.date >= fromDate && l.date <= toDate
      && ['Scheduled', 'Open'].includes(lectureStatus(l)))
    .map((l) => ({ lectureId: l.id, subject: l.subject, date: l.date, startTime: l.startTime || null, endTime: l.endTime || null, room: l.room || null }));
  if (!db().counters) db().counters = {};
  db().counters.teacherLeave = (db().counters.teacherLeave || 0) + 1;
  const leave = {
    id: `TLV-${db().counters.teacherLeave}`,
    teacherId: teacher.teacherId, teacherName: teacher.name, department: teacher.department || '',
    leaveType: TEACHER_LEAVE_TYPES.includes(b.leaveType) ? b.leaveType : 'Other',
    fromDate, toDate,
    totalDays: Math.round((new Date(`${toDate}T12:00:00Z`) - new Date(`${fromDate}T12:00:00Z`)) / 86400000) + 1,
    reason, coverageNote: String(b.coverageNote || '').trim().slice(0, 500),
    substituteTeacherId, substituteTeacherName: substitute ? substitute.name : '',
    affectedLectures: affected,
    status: 'Pending', appliedOn: todayStr(), appliedAt: new Date().toISOString(),
    decidedBy: '', decidedById: '', decidedAt: '', decisionReason: '', decisionHistory: [],
  };
  teacherLeavesList().push(leave);
  await addAudit({ type: 'teacher-leave-submitted', ...auditActor(req),
    reason: `Teacher leave applied: ${teacher.name} (${teacher.teacherId}) ${leave.leaveType} ${fromDate} to ${toDate} (${affected.length} lecture(s) affected)` });
  notifyAdmins({ type: 'teacher-leave-submitted', title: 'Teacher leave application',
    message: `${teacher.name} (${teacher.teacherId}) applied for ${leave.leaveType} from ${fromDate} to ${toDate}. ${affected.length} lecture(s) are affected.`,
    relatedId: leave.id });
  store.persist();
  res.json({ ok: true, leave });
}));

app.post('/api/teacher-leaves/:id/withdraw', ah(async (req, res) => {
  invalidateDataView();
  if (!req.actor || req.actor.role !== 'teacher') return res.status(403).json({ ok: false, error: 'Only the teacher can withdraw his own leave application.' });
  const leave = teacherLeavesList().find((l) => l.id === req.params.id && l.teacherId === req.actor.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave application not found.' });
  if (leave.status !== 'Pending') return res.status(409).json({ ok: false, error: `This leave has already been ${leave.status.toLowerCase()} — only a pending application can be withdrawn.` });
  leave.status = 'Withdrawn'; leave.withdrawnAt = new Date().toISOString();
  await addAudit({ type: 'teacher-leave-withdraw', ...auditActor(req),
    reason: `Teacher leave withdrawn: ${leave.teacherName} (${leave.teacherId}) ${leave.fromDate} to ${leave.toDate}` });
  notifyAdmins({ type: 'teacher-leave-withdrawn', title: 'Teacher leave withdrawn',
    message: `${leave.teacherName} (${leave.teacherId}) withdrew his leave application (${leave.fromDate} to ${leave.toDate}).`, relatedId: leave.id });
  store.persist();
  res.json({ ok: true, leave });
}));

app.post('/api/teacher-leaves/:id/decision', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const leave = teacherLeavesList().find((l) => l.id === req.params.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave application not found.' });
  if (leave.status !== 'Pending') return res.status(409).json({ ok: false, error: `This leave has already been ${leave.status.toLowerCase()} — it cannot be decided again.` });
  const b = req.body || {};
  const decision = String(b.status || '').trim();
  if (!['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Decision must be Approved or Rejected.' });
  const reason = String(b.reason || '').trim();
  if (decision === 'Rejected' && !reason) return res.status(400).json({ ok: false, error: 'Remarks are required when rejecting a teacher leave application — tell the teacher why.' });
  /* The approver may set/adjust coverage at decision time. */
  if (b.coverageNote !== undefined) leave.coverageNote = String(b.coverageNote || '').trim().slice(0, 500);
  if (b.substituteTeacherId !== undefined) {
    const subId = String(b.substituteTeacherId || '').trim() || null;
    if (subId) {
      const sub = db().teachers.find((t) => t.teacherId === subId) || null;
      if (!sub) return res.status(400).json({ ok: false, error: `Substitute teacher "${subId}" does not exist.` });
      if (sub.teacherId === leave.teacherId) return res.status(400).json({ ok: false, error: 'The teacher cannot be his own substitute.' });
      if (sub.active === false) return res.status(400).json({ ok: false, error: `Substitute teacher ${sub.name} is deactivated.` });
      leave.substituteTeacherId = sub.teacherId; leave.substituteTeacherName = sub.name;
    } else { leave.substituteTeacherId = null; leave.substituteTeacherName = ''; }
  }
  leave.status = decision;
  leave.decidedBy = req.actor.name || req.actor.id;
  leave.decidedById = req.actor.id;
  leave.decidedAt = new Date().toISOString();
  leave.decisionReason = reason;
  if (!Array.isArray(leave.decisionHistory)) leave.decisionHistory = [];
  leave.decisionHistory.push({ decision, by: leave.decidedBy, byId: req.actor.id, at: leave.decidedAt, reason });
  /* Approval marks teacher attendance Leave for each date in range
     that is not already marked Present/Late/Absent — an existing
     mark is history and is never silently overwritten; those dates
     are reported back so the office can reconcile them openly. */
  const markedLeaveDates = []; const skippedDates = [];
  if (decision === 'Approved') {
    const teacher = db().teachers.find((t) => t.teacherId === leave.teacherId) || {};
    for (let date = leave.fromDate; date <= leave.toDate; date = addDays(date, 1)) {
      const existing = await records.getTeacherAttendance(leave.teacherId, date);
      if (existing && existing.status !== 'Leave') { skippedDates.push({ date, status: existing.status }); continue; }
      if (existing) { markedLeaveDates.push(date); continue; }
      if (!db().counters) db().counters = {};
      db().counters.teacherAttendance = (db().counters.teacherAttendance || 0) + 1;
      const now = new Date().toISOString();
      await records.createTeacherAttendance({
        id: `TATT-${db().counters.teacherAttendance}`, teacherId: leave.teacherId,
        teacherName: leave.teacherName, department: teacher.department || leave.department || '',
        date, status: 'Leave', remarks: `Approved teacher leave ${leave.id}`,
        markedBy: req.actor.id, markedByName: req.actor.name || req.actor.id, markedAt: now, updatedAt: now, history: [],
      });
      markedLeaveDates.push(date);
    }
  }
  await addAudit({ type: 'teacher-leave-decision', ...auditActor(req),
    reason: `Teacher leave ${decision.toLowerCase()}: ${leave.teacherName} (${leave.teacherId}) ${leave.fromDate} to ${leave.toDate}${leave.substituteTeacherName ? ` — substitute ${leave.substituteTeacherName} (${leave.substituteTeacherId})` : ''}${leave.coverageNote ? ` — coverage: ${leave.coverageNote}` : ''}${reason ? ` — ${reason}` : ''}${skippedDates.length ? ` — already-marked dates left unchanged: ${skippedDates.map((x) => `${x.date} (${x.status})`).join(', ')}` : ''}` });
  notify({ userId: leave.teacherId, userRole: 'teacher', type: 'teacher-leave-decided',
    title: `Leave ${decision.toLowerCase()}`,
    message: `Your ${leave.leaveType} application (${leave.fromDate} to ${leave.toDate}) was ${decision.toLowerCase()} by ${leave.decidedBy}.${reason ? ` ${reason}` : ''}${leave.coverageNote ? ` Coverage: ${leave.coverageNote}` : ''}`,
    relatedId: leave.id });
  if (decision === 'Approved' && leave.substituteTeacherId) {
    notify({ userId: leave.substituteTeacherId, userRole: 'teacher', type: 'teacher-leave-coverage',
      title: 'Lecture coverage requested',
      message: `You are named as substitute for ${leave.teacherName} (${leave.fromDate} to ${leave.toDate}). ${leave.coverageNote || 'Please coordinate with the Admin/HOD office.'}`,
      relatedId: leave.id });
  }
  store.persist();
  res.json({ ok: true, leave, markedLeaveDates, skippedDates });
}));

/* ---- Lecture rescheduling requests (feature 9) ---- */
app.get('/api/lecture-reschedule-requests', ah(async (req, res) => {
  if (req.actor.role === 'teacher') {
    return res.json({ ok: true, requests: rescheduleRequestsList().filter((r) => r.teacherId === req.actor.id).slice().reverse() });
  }
  if (!requireAdmin(req, res)) return;
  const q = req.query || {};
  let list = rescheduleRequestsList().slice().reverse();
  if (q.status) list = list.filter((r) => r.status === String(q.status));
  res.json({ ok: true, requests: list });
}));

app.post('/api/lecture-reschedule-requests', ah(async (req, res) => {
  invalidateDataView();
  if (!req.actor || req.actor.role !== 'teacher') {
    return res.status(403).json({ ok: false, error: 'Only a teacher files a lecture rescheduling request — Admin/HOD reschedule directly from Lectures.' });
  }
  const b = req.body || {};
  const lecture = await records.getLectureById(String(b.lectureId || ''));
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found.' });
  if (lecture.teacherId !== req.actor.id) return res.status(403).json({ ok: false, error: 'This lecture is not assigned to you.' });
  if (lectureStatus(lecture) !== 'Scheduled') {
    return res.status(409).json({ ok: false, error: `A ${lectureStatus(lecture).toLowerCase()} lecture cannot be rescheduled — only a Scheduled lecture can move.` });
  }
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required for a rescheduling request.' });
  const slot = slotFieldsError({ date: b.date || lecture.date, startTime: b.startTime || lecture.startTime, endTime: b.endTime || lecture.endTime });
  if (slot.error) return res.status(400).json({ ok: false, error: slot.error });
  const roomRef = resolveRoomRef({ roomId: b.roomId || b.classroomId, room: b.room !== undefined ? b.room : lecture.room },
    { allowInactiveId: lecture.roomId || null });
  if (roomRef.error) return res.status(400).json({ ok: false, error: roomRef.error });
  if (slot.date === lecture.date && slot.startTime === lecture.startTime && slot.endTime === lecture.endTime
    && (roomRef.roomId || null) === (lecture.roomId || null) && (roomRef.room || null) === (lecture.room || null)) {
    return res.status(400).json({ ok: false, error: 'The proposed slot is the same as the current slot — choose a different date, time or room.' });
  }
  const dup = rescheduleRequestsList().find((r) => r.lectureId === lecture.id && r.status === 'Pending');
  if (dup) return res.status(409).json({ ok: false, error: 'A rescheduling request for this lecture is already pending — withdraw it before filing another.', request: dup });
  const candidate = { ...lecture, date: slot.date, startTime: slot.startTime, endTime: slot.endTime, room: roomRef.room || null, roomId: roomRef.roomId };
  const conflicts = await lectureSlotConflicts(candidate, lecture.id);
  if (conflicts.length) {
    return res.status(409).json({ ok: false, error: `The proposed slot clashes — ${conflicts.map((c) => c.message).join(' ')} Choose another slot.`, conflicts });
  }
  if (!db().counters) db().counters = {};
  db().counters.rescheduleRequest = (db().counters.rescheduleRequest || 0) + 1;
  const request = {
    id: `RSR-${db().counters.rescheduleRequest}`,
    lectureId: lecture.id, subject: lecture.subject,
    teacherId: req.actor.id, teacherName: req.actor.name || req.actor.id,
    from: { date: lecture.date, startTime: lecture.startTime || null, endTime: lecture.endTime || null, room: lecture.room || null, roomId: lecture.roomId || null },
    to: { date: slot.date, startTime: slot.startTime, endTime: slot.endTime, room: roomRef.room || null, roomId: roomRef.roomId },
    reason, status: 'Pending', requestedAt: new Date().toISOString(),
    decidedBy: '', decidedById: '', decidedAt: '', decisionReason: '',
  };
  rescheduleRequestsList().push(request);
  await addAudit({ type: 'lecture-reschedule-request', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: `Rescheduling requested: ${lecture.subject} ${lecture.date} ${lecture.startTime || ''}–${lecture.endTime || ''} → ${slot.date} ${slot.startTime}–${slot.endTime}${roomRef.room ? `, Room ${roomRef.room}` : ''} — ${reason}` });
  notifyAdmins({ type: 'lecture-reschedule-request', title: 'Lecture rescheduling request',
    message: `${request.teacherName} asked to move ${lecture.subject} from ${lecture.date} to ${slot.date} ${slot.startTime}–${slot.endTime}. Decide it in Leave Requests / Lectures.`,
    relatedId: request.id });
  store.persist();
  res.json({ ok: true, request });
}));

app.post('/api/lecture-reschedule-requests/:id/withdraw', ah(async (req, res) => {
  invalidateDataView();
  if (!req.actor || req.actor.role !== 'teacher') return res.status(403).json({ ok: false, error: 'Only the teacher can withdraw his own rescheduling request.' });
  const request = rescheduleRequestsList().find((r) => r.id === req.params.id && r.teacherId === req.actor.id);
  if (!request) return res.status(404).json({ ok: false, error: 'Rescheduling request not found.' });
  if (request.status !== 'Pending') return res.status(409).json({ ok: false, error: `This request has already been ${request.status.toLowerCase()} — only a pending request can be withdrawn.` });
  request.status = 'Withdrawn'; request.withdrawnAt = new Date().toISOString();
  await addAudit({ type: 'lecture-reschedule-withdraw', ...auditActor(req), lectureId: request.lectureId,
    reason: `Rescheduling request withdrawn: ${request.subject} (${request.from.date} → ${request.to.date})` });
  store.persist();
  res.json({ ok: true, request });
}));

app.post('/api/lecture-reschedule-requests/:id/decision', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const request = rescheduleRequestsList().find((r) => r.id === req.params.id);
  if (!request) return res.status(404).json({ ok: false, error: 'Rescheduling request not found.' });
  if (request.status !== 'Pending') return res.status(409).json({ ok: false, error: `This request has already been ${request.status.toLowerCase()} — it cannot be decided again.` });
  const b = req.body || {};
  const decision = String(b.status || '').trim();
  if (!['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Decision must be Approved or Rejected.' });
  const reason = String(b.reason || '').trim();
  if (decision === 'Rejected' && !reason) return res.status(400).json({ ok: false, error: 'Remarks are required when rejecting a rescheduling request — tell the teacher why.' });
  let lecture = null;
  if (decision === 'Approved') {
    lecture = await records.getLectureById(request.lectureId);
    if (!lecture) return res.status(404).json({ ok: false, error: 'The lecture no longer exists — the request cannot be approved.' });
    /* Conflicts are re-checked at decision time: the slot may have
       been taken since the request was filed. A clash leaves the
       request Pending (409) rather than forcing the move. */
    const out = await performLectureReschedule(req, lecture,
      { date: request.to.date, startTime: request.to.startTime, endTime: request.to.endTime },
      { room: request.to.room || '', roomId: request.to.roomId || null },
      reason || request.reason);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error, conflicts: out.conflicts || undefined });
    lecture = out.lecture;
  }
  request.status = decision;
  request.decidedBy = req.actor.name || req.actor.id;
  request.decidedById = req.actor.id;
  request.decidedAt = new Date().toISOString();
  request.decisionReason = reason;
  await addAudit({ type: 'lecture-reschedule-decision', ...auditActor(req), lectureId: request.lectureId,
    reason: `Rescheduling request ${decision.toLowerCase()}: ${request.subject} ${request.from.date} → ${request.to.date} ${request.to.startTime}–${request.to.endTime}${reason ? ` — ${reason}` : ''}` });
  notify({ userId: request.teacherId, userRole: 'teacher', type: 'lecture-reschedule-decided',
    title: `Rescheduling ${decision.toLowerCase()}`,
    message: `Your request to move ${request.subject} to ${request.to.date} ${request.to.startTime}–${request.to.endTime} was ${decision.toLowerCase()} by ${request.decidedBy}.${reason ? ` ${reason}` : ''}`,
    relatedId: request.id });
  store.persist();
  res.json({ ok: true, request, lecture });
}));

/* ----------------------------- Lectures ----------------------------- */

function approvedLeaveFor(studentId, date) {
  return db().leaves.find((l) => l.studentId === studentId && l.status === 'Approved' && l.fromDate <= date && date <= l.toDate) || null;
}
function approvedLeaveCovers(studentId, date) {
  return !!approvedLeaveFor(studentId, date);
}

/* When a lecture comes into existence, students of that class who are on
   APPROVED leave for that date immediately get their Leave record — the
   approval may have happened before the lecture was ever opened. */
async function backfillLeaveForLecture(lecture) {
  /* B2: Leave rows are synthesized only for a lecture that was
     actually held (Closed, or already marked). A Scheduled/Open
     lecture gets its Leave rows when it closes — stats already
     exclude approved-leave dates meanwhile. */
  if (!lecture || lectureStatus(lecture) === 'Cancelled') return;
  if (lectureStatus(lecture) !== 'Closed'
    && !(await records.attendanceForLecture(lecture.id)).length) return;
  const eligible = db().students.filter(
    (x) => x.department === lecture.department && x.session === lecture.session && x.shift === lecture.shift && isActive(x)
  );
  for (const st of eligible) {
    const leave = approvedLeaveFor(st.id, lecture.date);
    if (!leave) continue;
    /* insertAttendance resolves a (lecture, student) conflict to the
       existing record — the same "already exists" outcome the old
       array scan produced, now backed by the unique index. The
       record is stamped with the leave that created it (Phase 5):
       if that leave's approval is later overridden to Rejected, the
       reversal removes exactly these synthesized records. */
    await records.insertAttendance({ id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: st.id, status: 'Leave', leaveId: leave.id, leaveOrigin: 'created', method: 'Leave', attendanceSource: 'Leave', markedAt: new Date().toISOString() });
  }
}

/* Find-or-create against the records layer: the composite key
   (date + department + session + shift + subject + teacherId) is the
   lecture's identity, backed by a unique index in Mongo mode, so two
   simultaneous first-marks converge on ONE lecture record. */
async function findOrCreateLecture(fields) {
  const { date, department, session, shift, subject, teacherId } = fields;
  const existing = await records.findLectureByKey({ date, department, session, shift, subject, teacherId, groupId: fields.groupId || null });
  if (existing) return existing;
  const t = db().teachers.find((x) => x.teacherId === teacherId);
  const doc = {
    id: `LEC-${++db().counters.lecture}`,
    date, department, session, shift, subject,
    programme: fields.programme || null, semester: fields.semester || null,
    groupId: fields.groupId || null, groupName: fields.groupName || '',
    offeringId: fields.offeringId || null, teachingAssignmentId: fields.teachingAssignmentId || null,
    teacherId, teacherName: t ? t.name : '',
    /* Phase 4: an ad-hoc ("instant") lecture — created already Open by
       the marking flow itself, with no timetable origin. */
    timetableId: null, startTime: null, endTime: null, room: null,
    status: 'Open', openedBy: teacherId, openedAt: new Date().toISOString(),
    closedBy: null, closedAt: null, closeSummary: null, cancelReason: null, reopenHistory: [],
  };
  const { lecture, created } = await records.createLecture(doc);
  if (created) await backfillLeaveForLecture(lecture);
  return lecture;
}

async function rosterFor(lecture) {
  const recs = await records.attendanceForLecture(lecture.id);
  const byStudent = new Map(recs.map((a) => [a.studentId, a]));
  return db().students
    .filter((x) => stats.sameScope(lecture, x) || byStudent.has(x.id))
    .map((x) => {
      const rec = byStudent.get(x.id);
      return { ...x, status: rec ? rec.status : null };
    });
}

/* Phase 4: resolve the EXISTING lecture a marking request applies to
   (never creates one). With a lectureId the lecture must exist, belong
   to the marking teacher, and sit inside his assigned scopes. Without
   one, the lecture is found by its composite key after the usual
   assignment check on the request's own scope fields. Returns
   { lecture } (null when none exists yet) or { failed: true } after
   sending an error response. */
/* No-slot ambiguity: several lectures share the base identity (same
   subject twice in a day). Refuse rather than guess which one the
   teacher means — identity-v3 migration is an owner decision. */
async function ambiguousNoSlotLectures(key) {
  const base = records.lectureBaseKeyOf({ ...key, groupId: key.groupId || '' });
  const matches = (await records.listLectures()).filter((l) => records.lectureBaseKeyOf(l) === base);
  const slots = new Set(matches.map((l) => records.lectureKeyOf(l)));
  return slots.size > 1 ? matches : [];
}
const AMBIGUOUS_MSG = 'This subject has more than one lecture today — open the exact lecture from My Lectures and mark there.';
async function findMarkingLecture(req, res, b, teacherId) {
  if (b.lectureId) {
    const lecture = await records.getLectureById(String(b.lectureId));
    if (!lecture) { res.status(404).json({ ok: false, error: 'Lecture not found' }); return { failed: true }; }
    if (lecture.teacherId !== teacherId) {
      res.status(403).json({ ok: false, error: 'This lecture belongs to another teacher.' });
      return { failed: true };
    }
    if (!(await requireTeacherScope(req, res, { department: lecture.department, programme: lecture.programme, session: lecture.session, semester: lecture.semester, shift: lecture.shift, groupId: lecture.groupId || null, subject: lecture.subject, offeringId: lecture.offeringId || null, date: lecture.date }))) return { failed: true };
    return { lecture };
  }
  if (!(await requireTeacherScope(req, res, { department: b.department, programme: b.programme || b.program, session: b.session, semester: b.semester, shift: b.shift, groupId: b.groupId || null, subject: b.subject, offeringId: b.offeringId || null, date: b.date }))) return { failed: true };
  const key = {
    date: b.date || todayStr(), department: b.department, session: b.session, shift: b.shift, subject: b.subject, teacherId,
    groupId: b.groupId || null,
  };
  if ((await ambiguousNoSlotLectures(key)).length) {
    res.status(409).json({ ok: false, code: 'AMBIGUOUS_LECTURE', error: AMBIGUOUS_MSG });
    return { failed: true };
  }
  const lecture = await records.findLectureByKey(key);
  return { lecture: lecture || null };
}

/* Create the ad-hoc ("instant") lecture for a marking request that has
   no lecture yet. Gated by the teacher's canCreateLectures toggle
   (Phase 4) — the Super Admin, marking on a teacher's behalf, is never
   toggled. The lecture is born Open (the teacher is holding it now). */
async function createInstantLecture(req, res, b, teacherId) {
  /* A5: an instant lecture is for TODAY (Asia/Karachi). A future date
     is refused; a past date is a backdate — Admin/HOD only, with an
     explicit reason, audited. Teachers cannot backdate. */
  const date = b.date || todayStr();
  if (!isDateStr(date)) {
    res.status(400).json({ ok: false, error: 'Lecture date must be a real calendar date (YYYY-MM-DD).' });
    return null;
  }
  if (date > todayStr()) {
    res.status(400).json({ ok: false, error: 'A lecture cannot be created for a future date — schedule it in the timetable, or create a makeup lecture.' });
    return null;
  }
  const backdateReason = String(b.backdateReason || '').trim();
  if (date < todayStr()) {
    if (req.actor.role === 'teacher') {
      res.status(403).json({ ok: false, error: 'Attendance for a past date cannot be created by a teacher — ask the Admin/HOD to backdate it with a reason.' });
      return null;
    }
    if (!backdateReason) {
      res.status(400).json({ ok: false, error: 'A backdate reason is required to create attendance for a past date.' });
      return null;
    }
  }
  if (req.actor.role === 'teacher' && !actorCan(req, 'canCreateLectures')) {
    res.status(403).json({ ok: false, error: 'Creating lectures directly is switched off for your account — mark attendance from a scheduled lecture in My Lectures, or ask the Super Admin.' });
    return null;
  }
  const lecture = await findOrCreateLecture({
    date, department: b.department, session: b.session, shift: b.shift, subject: b.subject, teacherId,
    programme: b.programme || b.program || null, semester: b.semester || null,
    groupId: b.groupId || null, groupName: b.groupName || '',
    offeringId: b.offeringId || null, teachingAssignmentId: b.teachingAssignmentId || null,
  });
  if (date < todayStr() && lecture) {
    await addAudit({ type: 'lecture-backdate-create', ...auditActor(req), lectureId: lecture.id,
      ...lectureSnapshot(lecture), reason: `Backdated instant lecture for ${date}: ${backdateReason}` });
  }
  return lecture;
}

/* The lifecycle gate shared by scan / mark-all-absent (and the
   new-record path of /mark): attendance is accepted only while the
   lecture is Open. Returns true when marking may proceed. */
function requireLectureOpen(res, lecture) {
  const status = lectureStatus(lecture);
  if (status === 'Open') return true;
  if (status === 'Scheduled') res.status(409).json({ ok: false, error: 'Lecture is not open — open the lecture before marking attendance.' });
  else if (status === 'Closed') res.status(409).json({ ok: false, error: 'Lecture closed — attendance can no longer be marked.' });
  else res.status(409).json({ ok: false, error: 'Lecture cancelled — attendance cannot be marked.' });
  return false;
}

/* Roster rows never carry password material; teachers additionally
   never receive GC Roll numbers (an activation-time identity proof). */
async function scopeRosterForActor(lecture, actorRole) {
  const roster = await rosterFor(lecture);
  if (actorRole === 'teacher') return roster.map((x) => safeStudent(x, { gcRoll: false, qr: false }));
  return roster.map((x) => safeStudent(x));
}

// Roster for one lecture (teacher selects Department + Session + Shift + Subject).
app.post('/api/lectures/roster', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  /* Phase 4: opening a specific lecture (from My Lectures) — the
     lecture's own scope drives the assignment check, and the response
     carries its lifecycle status so the marking screen can gate its
     controls. Viewing a roster never changes the lecture. */
  if (b.lectureId) {
    const lecture = await records.getLectureById(String(b.lectureId));
    if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found' });
    if (req.actor.role === 'teacher' && lecture.teacherId !== req.actor.id)
      return res.status(403).json({ ok: false, error: 'This lecture belongs to another teacher.' });
    if (!(await requireTeacherScope(req, res, { department: lecture.department, programme: lecture.programme, session: lecture.session, semester: lecture.semester, shift: lecture.shift, groupId: lecture.groupId || null, subject: lecture.subject, offeringId: lecture.offeringId || null, date: lecture.date }))) return;
    return res.json({ ok: true, lecture, roster: await scopeRosterForActor(lecture, req.actor.role) });
  }
  const teacherId = markingTeacherId(req, res);
  if (!teacherId) return;
  /* GAP-006: a teacher opens only lectures in his assigned scopes. */
  if (!(await requireTeacherScope(req, res, { department: b.department, programme: b.programme || b.program, session: b.session, semester: b.semester, shift: b.shift, groupId: b.groupId || null, subject: b.subject, offeringId: b.offeringId || null, date: b.date }))) return;
  const date = b.date || todayStr();
  if ((await ambiguousNoSlotLectures({ date, department: b.department, session: b.session, shift: b.shift, subject: b.subject, teacherId, groupId: b.groupId || null })).length)
    return res.status(409).json({ ok: false, code: 'AMBIGUOUS_LECTURE', error: AMBIGUOUS_MSG });
  const existing = await records.findLectureByKey({ date, department: b.department, session: b.session, shift: b.shift, subject: b.subject, teacherId, groupId: b.groupId || null });
  const scopeStudents = db().students.filter((x) => stats.sameScope({
    department: b.department, programme: b.programme || b.program || null,
    session: b.session, semester: b.semester || null, shift: b.shift, groupId: b.groupId || null,
  }, x));
  if (!existing) {
    const roster = scopeStudents.map((x) => ({ ...x, status: null }));
    return res.json({ ok: true, lecture: null, roster: req.actor.role === 'teacher' ? roster.map((x) => safeStudent(x, { gcRoll: false, qr: false })) : roster.map((x) => safeStudent(x)) });
  }
  res.json({ ok: true, lecture: existing, roster: await scopeRosterForActor(existing, req.actor.role) });
}));

app.post('/api/attendance/mark', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const teacherId = markingTeacherId(req, res);
  if (!teacherId) return;
  const b = req.body || {};
  /* Phase 4: resolve the lecture first (by id or composite key) — the
     student/class checks run against the lecture's own scope, and a
     NEW instant lecture is created only after every check passes. */
  const found = await findMarkingLecture(req, res, b, teacherId);
  if (found.failed) return;
  let lecture = found.lecture;
  const student = studentById(b.studentId);
  if (!student) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (!isActive(student))
    return res.status(400).json({ ok: false, error: `${student.name} is deactivated and cannot be marked. Ask the Super Admin to reactivate the student first.` });
  const scopeOf = lecture || { ...b, programme: b.programme || b.program || null, semester: b.semester || null, groupId: b.groupId || null };
  if (!stats.sameScope(scopeOf, student))
    return res.status(400).json({ ok: false, error: 'This student is not in the selected class (Department + Session + Shift)' });
  const newStatus = b.status || 'Present';
  if (!MARK_STATUSES.includes(newStatus))
    return res.status(400).json({ ok: false, error: `Invalid attendance status "${newStatus}" — use Present, Late or Absent.` });
  if (!lecture) {
    lecture = await createInstantLecture(req, res, b, teacherId);
    if (!lecture) return;
  }
  lecture = await maybeAutoCloseLecture(req, lecture);
  const status = lectureStatus(lecture);
  const existing = await records.findAttendance(lecture.id, student.id);
  /* Lifecycle gate (Phase 4): a Scheduled lecture must be opened first;
     a Cancelled lecture never takes attendance; a Closed lecture takes
     no NEW marks — only the correction of an existing record, and only
     by the Super Admin or the lecture's assigned teacher (which the
     resolution above has already enforced: a teacher reaches this
     point only for his own lectures). */
  if (status === 'Scheduled')
    return res.status(409).json({ ok: false, error: 'Lecture is not open — open the lecture before marking attendance.' });
  if (status === 'Cancelled')
    return res.status(409).json({ ok: false, error: 'Lecture cancelled — attendance cannot be marked.' });
  if (status === 'Closed' && !existing && !attendanceEditDeadline(lecture).editableToday)
    return res.status(409).json({ ok: false, error: 'Lecture closed — attendance can no longer be marked.' });
  if (teacherEditLocked(req, lecture) && (!existing || existing.status !== newStatus))
    return res.status(403).json({ ok: false, code: 'SAME_DAY_DEADLINE_PASSED', error: `Same-day editing ended at ${attendanceEditDeadline(lecture).deadline}. Submit an Attendance Correction Request for Admin/HOD approval.` });
  if (existing) {
    if (existing.status === newStatus) {
      // Same status again — no second record, no change.
      return res.json({ ok: true, lecture, record: existing, studentName: student.name, alreadyMarked: true });
    }
    // Changing attendance that is already marked is a CORRECTION: a reason
    // is required and the change is written to the audit log. On a Closed
    // lecture the entry is flagged as a closed-lecture correction.
    const reason = String(b.reason || '').trim();
    if (!reason)
      return res.status(400).json({ ok: false, error: 'A reason is required to change attendance that is already marked.' });
    const oldStatus = existing.status;
    const record = await records.updateAttendance(existing.id, { status: newStatus,
      originalMethod: existing.originalMethod || existing.method || 'Unknown',
      originalMarkedAt: existing.originalMarkedAt || existing.markedAt || null,
      originalStatus: existing.originalStatus || existing.status });
    await addAudit({
      type: 'attendance-correction', ...auditActor(req),
      studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      lectureId: lecture.id, ...lectureSnapshot(lecture), oldStatus, newStatus, reason,
      ...(status === 'Closed' ? { closedLectureCorrection: true } : {}),
    });
    /* Phase 5: the student hears about corrections to his record,
       and the change may have pushed him below the threshold. */
    notifyStudent(student, {
      type: 'attendance-corrected',
      title: 'Attendance corrected',
      message: `Your attendance for ${lecture.subject} (${lecture.date}) was changed from ${oldStatus} to ${newStatus}.`,
      relatedId: lecture.id,
    });
    await maybeWarnLowAttendance(student.id);
    store.persist();
    return res.json({ ok: true, lecture, record, studentName: student.name, corrected: true });
  }
  /* First mark. The (lectureId, studentId) unique index is the last
     line of defence (GAP-004): a simultaneous duplicate request loses
     the insert race and lands here with inserted:false — answered as
     "already marked" with the winning record, never a 500 and never
     a second record. */
  const { record, inserted } = await records.insertAttendance({
    id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id, status: newStatus, ...markingFields(req, teacherId),
    /* Phase 7 (G-10): every record is born with its method + time. */
    method: 'Manual', attendanceSource: 'Manual', markedAt: new Date().toISOString(),
  });
  store.persist();
  if (!inserted) {
    return res.json({ ok: true, lecture, record, studentName: student.name, alreadyMarked: true });
  }
  /* First marks are audit-logged too (security-complete), not only
     corrections: old '' -> new status, actor, lecture, student. */
  await auditFirstMark(req, lecture, student, newStatus, 'Manual', teacherId);
  store.persist();
  await maybeWarnLowAttendance(student.id);
  res.json({ ok: true, lecture, record, studentName: student.name });
}));

/* QR scan marking. Versioned QR payload (owner approved 2026-12-12):
   RS1.<CollegeRoll>.<cardVersion>.<secretToken>. The server validates
   the version + secret token against the student's CURRENT card, so
   old versions, shared screenshots after a reissue, and tampered
   codes are rejected. Legacy roll-only cards are rejected with a
   reprint message. Manual roster marking stays available. A second
   scan in the same lecture reports "already marked". */
app.post('/api/attendance/scan', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const teacherId = markingTeacherId(req, res);
  if (!teacherId) return;
  const b = req.body || {};
  const found = await findMarkingLecture(req, res, b, teacherId);
  if (found.failed) return;
  let lecture = found.lecture;
  const payload = String(b.roll ?? b.text ?? '').trim();
  const m = payload.match(/^RS1\.([0-9A-Za-z-]+)\.(\d+)\.([0-9a-f]{24})$/);
  if (!m) {
    /* Legacy roll-only / multi-field cards no longer scan. */
    const legacyRoll = (payload.match(/College Roll No:\s*([0-9A-Za-z-]+)/) || [])[1] || payload;
    const legacyStudent = legacyRoll ? studentByRoll(legacyRoll) : null;
    if (legacyStudent)
      return res.status(400).json({ ok: false, error: `This is an old QR card for ${legacyStudent.name} — it no longer scans. Please use the latest card from My QR ID Card (reprint it), or ask the teacher to mark attendance manually.` });
    return res.status(404).json({ ok: false, error: `QR code not recognised — no student with College Roll No. "${payload || '?'}" is registered. Attendance not marked.` });
  }
  const [, roll, versionStr, token] = m;
  const student = studentByRoll(roll);
  if (!student)
    return res.status(404).json({ ok: false, error: `QR code not recognised — no student with College Roll No. "${roll}" is registered. Attendance not marked.` });
  ensureCardFields(student);
  const tokenOk = Number(versionStr) === student.cardVersion
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(student.cardToken));
  if (!tokenOk)
    return res.status(400).json({ ok: false, error: `This QR card for ${student.name} is no longer valid (old version or invalid code) — attendance not marked. Use the latest card, or ask the Admin/HOD to reissue it.` });
  if (!isActive(student))
    return res.status(400).json({ ok: false, error: `${student.name} (College Roll ${student.collegeRoll}) is deactivated — attendance cannot be marked for this student.` });
  /* A Lost or Deactivated card never marks attendance, even with a
     valid current-version token. */
  const scanCardStatus = cardStatusOf(student);
  if (scanCardStatus !== 'Active')
    return res.status(400).json({
      ok: false, cardStatus: scanCardStatus,
      error: `${student.name}'s QR ID card is ${scanCardStatus} (version ${student.cardVersion || 1}${student.cardIssuanceId ? `, ${student.cardIssuanceId}` : ''}) — attendance not marked. ${scanCardStatus === 'Lost' ? 'If the card is found, ask the Admin/HOD to reactivate it, or reissue a new card.' : 'Ask the Admin/HOD to reactivate or reissue the card.'}`,
    });
  const scopeOf = lecture || { ...b, programme: b.programme || b.program || null, semester: b.semester || null, groupId: b.groupId || null };
  if (!stats.sameScope(scopeOf, student))
    return res.status(400).json({ ok: false, error: `${student.name} is not in the selected class (Department + Session + Shift) — scan refused.` });
  if (!lecture) {
    lecture = await createInstantLecture(req, res, b, teacherId);
    if (!lecture) return;
  }
  lecture = await maybeAutoCloseLecture(req, lecture);
  /* Phase 4: a scan is a mark — accepted only while the lecture is
     Open (a scan-correction on a Closed lecture is refused too; use
     the manual correction flow with a reason instead). */
  if (!requireLectureOpen(res, lecture)) return;
  let rec = await records.findAttendance(lecture.id, student.id);
  if (rec && rec.status === 'Present') {
    return res.json({ ok: true, alreadyMarked: true, lecture, record: rec, studentName: student.name, message: `${student.name} is already marked present for this lecture.` });
  }
  if (rec && rec.status === 'Leave') {
    return res.status(409).json({ ok: false, error: `Approved leave is recorded for ${student.name} in this lecture — the QR card scan does not overwrite it. Ask the Admin/HOD if this is wrong.` });
  }
  if (rec) {
    const oldStatus = rec.status;
    const out = await applyMarkingTransition({ req, lecture, student, existing: rec, newStatus: 'Present', method: 'QR', reason: 'Student presented QR card in the lecture (scan)' });
    rec = out.record;
    notifyStudent(student, {
      type: 'attendance-corrected',
      title: 'Attendance corrected',
      message: `Your attendance for ${lecture.subject} (${lecture.date}) was changed from ${oldStatus} to Present.`,
      relatedId: lecture.id,
    });
    await maybeWarnLowAttendance(student.id);
    store.persist();
    return res.json({ ok: true, corrected: true, lecture, record: rec, studentName: student.name });
  }
  const scanMethod = String(b.method || '').trim() === 'Photo' ? 'Photo' : 'QR';
  const { record, inserted } = await records.insertAttendance({
    id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id, status: 'Present', ...markingFields(req, teacherId),
    /* Phase 7 (G-10): a scan is 'Photo' only when the client says
       the card was read from a photo; otherwise it is a QR scan. */
    method: scanMethod, attendanceSource: 'QR', markedAt: new Date().toISOString(),
  });
  store.persist();
  if (!inserted) {
    return res.json({ ok: true, alreadyMarked: true, lecture, record, studentName: student.name, message: `${student.name} is already marked present for this lecture.` });
  }
  await auditFirstMark(req, lecture, student, 'Present', scanMethod, teacherId);
  store.persist();
  await maybeWarnLowAttendance(student.id);
  res.json({ ok: true, lecture, record, studentName: student.name });
}));

app.post('/api/attendance/mark-all-absent', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const teacherId = markingTeacherId(req, res);
  if (!teacherId) return;
  const b = req.body || {};
  const found = await findMarkingLecture(req, res, b, teacherId);
  if (found.failed) return;
  let lecture = found.lecture;
  if (!lecture) {
    lecture = await createInstantLecture(req, res, b, teacherId);
    if (!lecture) return;
  }
  lecture = await maybeAutoCloseLecture(req, lecture);
  /* Phase 4: this endpoint no longer closes the lecture — closing is
     the explicit Close action. It stays usable only while the lecture
     is Open, exactly like every other marking operation. */
  if (!requireLectureOpen(res, lecture)) return;
  let marked = 0;
  const newlyAbsent = [];
  const roster = await rosterFor(lecture);
  for (const st of roster) {
    if (!st.status && isActive(st)) {
      const { inserted } = await records.insertAttendance({ id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: st.id, status: 'Absent', ...markingFields(req, teacherId), method: 'Manual', attendanceSource: 'Manual', markedAt: new Date().toISOString() });
      if (inserted) { marked++; newlyAbsent.push(st.id); }
    }
  }
  if (marked > 0) {
    await addAudit({
      type: 'mark-all-absent', ...auditActor(req),
      lectureId: lecture.id, ...lectureSnapshot(lecture), count: marked,
      reason: `Mark All Unmarked Absent — ${marked} unmarked student(s) marked Absent`,
    });
  }
  store.persist();
  for (const sid of newlyAbsent) await maybeWarnLowAttendance(sid);
  res.json({ ok: true, lecture, marked });
}));



/* ===== Owner spec 2026-12-19: daily attendance register, same-day
   editing, after-date correction approval, monthly register =====
   One central published timetable already drives student/teacher/
   HOD/Admin views (timetable/mine, timetable, semester sheet with
   Friday timings). Settled overrides preserved: HOD college-wide,
   radius centres on opener teacher device, QR alongside in lecture. */
function correctionRequestsList() {
  if (!Array.isArray(db().attendanceCorrectionRequests)) db().attendanceCorrectionRequests = [];
  return db().attendanceCorrectionRequests;
}
async function registerPayload(req, lecture) {
  const recs = await records.attendanceForLecture(lecture.id);
  const byStudent = new Map(recs.map((r) => [r.studentId, r]));
  const decisions = (db().attendanceDecisions || []);
  const roster = db().students
    .filter((x) => stats.sameScope(lecture, x) || byStudent.has(x.id))
    .sort((a, b) => String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }));
  const rows = roster.map((x, i) => {
    const rec = byStudent.get(x.id) || null;
    const dec = decisions.filter((d) => d.lectureId === lecture.id && d.studentId === x.id).slice(-1)[0] || null;
    const safe = safeStudent(x, req.actor.role === 'teacher' ? { gcRoll: false, qr: false } : {});
    return {
      no: i + 1, studentId: x.id, collegeRoll: x.collegeRoll, name: x.name,
      group: x.groupName || lecture.groupName || 'Whole class', active: isActive(x),
      status: rec ? rec.status : 'Unmarked',
      checkInTime: rec ? (rec.markedAt || null) : null,
      source: rec ? (rec.attendanceSource || rec.method || 'Manual') : null,
      verification: rec
        ? (rec.attendanceSource === 'Verified Digital Attendance' || rec.method === 'Digital Check-in' ? 'Digitally Verified'
          : rec.correctedByApproval ? 'Approved Correction'
          : rec.status === 'Leave' ? ((db().leaves || []).some((l) => l.studentId === x.id && l.status === 'Approved' && l.fromDate <= lecture.date && lecture.date <= l.toDate) ? 'Approved Leave' : 'Leave Recorded by Teacher')
          : 'Manual Teacher Entry')
        : (dec ? dec.status || dec.decision || 'Pending Verification' : 'Not Attempted'),
      remarks: rec ? (rec.remarks || '') : '',
      attendanceId: rec ? rec.id : null,
      student: safe,
    };
  });
  const summary = { total: rows.length, present: 0, late: 0, absent: 0, leave: 0, excused: 0, pending: 0, notMarked: 0 };
  rows.forEach((r) => {
    if (r.status === 'Present') summary.present++;
    else if (r.status === 'Late') summary.late++;
    else if (r.status === 'Absent') summary.absent++;
    else if (r.status === 'Leave') summary.leave++;
    else if (r.status === 'Excused') summary.excused++;
    else summary.notMarked++;
    if (/Pending|Uncertain|Exception/.test(r.verification)) summary.pending++;
  });
  const audit = await records.listAudit().catch(() => []);
  const history = audit
    .filter((a) => a.lectureId === lecture.id && /attendance|mark/.test(String(a.type || '')))
    .slice(-100).reverse()
    .map((a) => ({ type: a.type, at: a.at || a.createdAt || null, by: a.actorName || a.byName || a.actorId || '', studentName: a.studentName || '', oldStatus: a.oldStatus || '', newStatus: a.newStatus || '', reason: a.reason || '' }));
  const dl = attendanceEditDeadline(lecture);
  return {
    lecture: { ...lecture, status: lectureStatus(lecture) },
    header: {
      institution: (db().settings && db().settings.institutionName) || 'Govt. Graduate College Samanabad, Faisalabad',
      department: lecture.department, programme: lecture.programme || '', semester: lecture.semester || '',
      session: lecture.session, shift: lecture.shift, subject: lecture.subject, subjectCode: lecture.subjectCode || '',
      teacher: lecture.teacherName || lecture.teacherId, date: lecture.date,
      day: new Date(`${lecture.date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Asia/Karachi' }),
      period: lecture.period || null, startTime: lecture.startTime || '', endTime: lecture.endTime || '',
      room: lecture.room || '', group: lecture.groupName || 'Whole class', status: lectureStatus(lecture),
    },
    summary, rows, history,
    editDeadline: dl,
    canEdit: req.actor.role === 'admin' || (req.actor.role === 'teacher' && lecture.teacherId === req.actor.id && dl.editableToday && lectureStatus(lecture) !== 'Cancelled' && lectureStatus(lecture) !== 'Scheduled'),
  };
}
async function loadRegisterLecture(req, res) {
  if (!requireStaff(req, res)) return null;
  const lecture = await records.getLectureById(req.params.id);
  if (!lecture) { res.status(404).json({ ok: false, error: 'Lecture not found' }); return null; }
  if (req.actor.role === 'teacher' && lecture.teacherId !== req.actor.id) {
    res.status(403).json({ ok: false, error: 'This lecture belongs to another teacher.' }); return null;
  }
  return lecture;
}
app.get('/api/lectures/:id/register', ah(async (req, res) => {
  const lecture = await loadRegisterLecture(req, res); if (!lecture) return;
  res.json({ ok: true, ...(await registerPayload(req, lecture)) });
}));
app.post('/api/lectures/:id/register/edit', ah(async (req, res) => {
  invalidateDataView();
  const lecture = await loadRegisterLecture(req, res); if (!lecture) return;
  const b = req.body || {};
  const student = studentById(String(b.studentId || ''));
  if (!student) return res.status(404).json({ ok: false, error: 'Student not found' });
  if (!stats.sameScope(lecture, student)) return res.status(400).json({ ok: false, error: 'This student is not in this lecture class.' });
  const newStatus = String(b.status || '').trim();
  if (![...MARK_STATUSES, 'Leave', 'Excused'].includes(newStatus)) return res.status(400).json({ ok: false, error: 'Status must be Present, Late, Absent, Leave or Excused.' });
  const leaveType = String(b.leaveType || '').trim().slice(0, 60);
  const reason = (newStatus === 'Leave' && leaveType ? `Leave (${leaveType}): ` : '') + String(b.reason || '').trim();
  if (!String(b.reason || '').trim()) return res.status(400).json({ ok: false, error: 'A reason is required for every register change.' });
  if (lectureStatus(lecture) === 'Cancelled') return res.status(409).json({ ok: false, error: 'Cancelled lecture register is read-only.' });
  if (lectureStatus(lecture) === 'Scheduled') return res.status(409).json({ ok: false, error: 'Open the lecture before editing its register.' });
  if (teacherEditLocked(req, lecture))
    return res.status(403).json({ ok: false, code: 'SAME_DAY_DEADLINE_PASSED', error: `Same-day editing ended at ${attendanceEditDeadline(lecture).deadline}. Submit an Attendance Correction Request.` });
  const existing = await records.findAttendance(lecture.id, student.id);
  const oldStatus = existing ? existing.status : 'Unmarked';
  let record;
  if (existing) record = await records.updateAttendance(existing.id, { status: newStatus, remarks: reason });
  else {
    const ins = await records.insertAttendance({
      id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id, status: newStatus,
      ...markingFields(req, lecture.teacherId), method: 'Manual', attendanceSource: 'Manual', markedAt: new Date().toISOString(), remarks: reason,
    });
    record = ins.record;
  }
  await addAudit({
    type: 'attendance-correction', ...auditActor(req), attendanceId: record.id,
    studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
    lectureId: lecture.id, ...lectureSnapshot(lecture), oldStatus, newStatus, reason,
    source: 'Daily Register same-day edit',
  });
  notifyStudent(student, { type: 'attendance-corrected', title: 'Attendance corrected', message: `Your attendance for ${lecture.subject} (${lecture.date}) was changed from ${oldStatus} to ${newStatus}.`, relatedId: lecture.id });
  store.persist();
  res.json({ ok: true, record, oldStatus, newStatus, ...(await registerPayload(req, lecture)) });
}));
app.post('/api/attendance-correction-requests', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const lecture = await records.getLectureById(String(b.lectureId || ''));
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found' });
  if (req.actor.role === 'teacher' && lecture.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This lecture belongs to another teacher.' });
  const student = studentById(String(b.studentId || ''));
  if (!student || !stats.sameScope(lecture, student)) return res.status(400).json({ ok: false, error: 'Student is not in this lecture class.' });
  const requestedStatus = String(b.requestedStatus || '').trim();
  if (![...MARK_STATUSES, 'Leave', 'Excused'].includes(requestedStatus)) return res.status(400).json({ ok: false, error: 'Requested status must be Present, Late, Absent, Leave or Excused.' });
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required.' });
  const existing = await records.findAttendance(lecture.id, student.id);
  const currentStatus = existing ? existing.status : 'Unmarked';
  if (requestedStatus === currentStatus) return res.status(400).json({ ok: false, error: `Record already shows ${currentStatus}.` });
  if (correctionRequestsList().some((r) => r.lectureId === lecture.id && r.studentId === student.id && r.status === 'Pending'))
    return res.status(409).json({ ok: false, error: 'A pending correction request already exists for this record.' });
  if (!db().counters) db().counters = {};
  db().counters.attendanceCorrection = (db().counters.attendanceCorrection || 0) + 1;
  const request = {
    id: `ACR-${db().counters.attendanceCorrection}`, lectureId: lecture.id, studentId: student.id,
    studentName: student.name, collegeRoll: student.collegeRoll, subject: lecture.subject, date: lecture.date,
    teacherId: lecture.teacherId, teacherName: lecture.teacherName || '', department: lecture.department,
    session: lecture.session, shift: lecture.shift, currentStatus, requestedStatus, reason,
    evidence: String(b.evidence || '').slice(0, 500), status: 'Pending',
    requestedBy: req.actor.id, requestedByName: req.actor.name, requestedByRole: req.actor.role,
    createdAt: new Date().toISOString(), decidedBy: '', decidedAt: null, decisionRemarks: '',
  };
  correctionRequestsList().push(request);
  await addAudit({ type: 'attendance-correction-requested', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture), studentId: student.id, studentName: student.name, oldStatus: currentStatus, newStatus: requestedStatus, reason });
  notifyAdmins({ type: 'attendance-correction-request', title: 'Attendance correction request', message: `${req.actor.name} requested ${student.name} (${lecture.subject}, ${lecture.date}): ${currentStatus} → ${requestedStatus}.`, relatedId: request.id });
  store.persist();
  res.json({ ok: true, request });
}));
app.get('/api/attendance-correction-requests', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  let list = correctionRequestsList();
  if (req.actor.role === 'teacher') list = list.filter((r) => r.teacherId === req.actor.id || r.requestedBy === req.actor.id);
  res.json({ ok: true, requests: [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) });
}));
app.post('/api/attendance-correction-requests/:id/decision', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return; // Admin/HOD college-wide (owner settled)
  const request = correctionRequestsList().find((r) => r.id === req.params.id);
  if (!request) return res.status(404).json({ ok: false, error: 'Correction request not found' });
  if (request.status !== 'Pending') return res.status(409).json({ ok: false, error: `Already ${request.status.toLowerCase()}.` });
  if (request.requestedBy === req.actor.id && req.actor.record && req.actor.record.role === 'hod')
    return res.status(403).json({ ok: false, error: 'You requested this correction — the Super Admin must decide it.' });
  const decision = String((req.body || {}).decision || '');
  if (!['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Decision must be Approved or Rejected.' });
  const remarks = String((req.body || {}).remarks || '').trim();
  if (decision === 'Rejected' && !remarks) return res.status(400).json({ ok: false, error: 'Remarks are required when rejecting.' });
  const lecture = await records.getLectureById(request.lectureId);
  const student = studentById(request.studentId);
  if (decision === 'Approved') {
    if (!lecture || !student) return res.status(409).json({ ok: false, error: 'Lecture or student no longer exists.' });
    const existing = await records.findAttendance(lecture.id, student.id);
    const oldStatus = existing ? existing.status : 'Unmarked';
    let record;
    if (existing) record = await records.updateAttendance(existing.id, { status: request.requestedStatus, correctedByApproval: request.id, remarks: request.reason });
    else {
      const ins = await records.insertAttendance({
        id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id, status: request.requestedStatus,
        markedBy: req.actor.id, markedByName: req.actor.name, method: 'Manual', attendanceSource: 'Approved Correction',
        markedAt: new Date().toISOString(), correctedByApproval: request.id, remarks: request.reason,
      });
      record = ins.record;
    }
    request.originalStatus = oldStatus; request.appliedAttendanceId = record.id;
    await addAudit({
      type: 'attendance-correction', ...auditActor(req), attendanceId: record.id,
      studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      lectureId: lecture.id, ...lectureSnapshot(lecture), oldStatus, newStatus: request.requestedStatus,
      reason: `Correction request ${request.id} approved: ${request.reason}${remarks ? ` — ${remarks}` : ''}`,
      source: 'Approved Correction',
    });
    notifyStudent(student, { type: 'attendance-corrected', title: 'Attendance corrected', message: `Your attendance for ${lecture.subject} (${lecture.date}) was changed from ${oldStatus} to ${request.requestedStatus}.`, relatedId: lecture.id });
    await maybeWarnLowAttendance(student.id);
  }
  request.status = decision; request.decidedBy = req.actor.name; request.decidedById = req.actor.id;
  request.decidedAt = new Date().toISOString(); request.decisionRemarks = remarks;
  store.persist();
  res.json({ ok: true, request });
}));

/* Student-wise Daily Register matrix (owner 2026-12-19): rows =
   students, columns Lecture 1..N of the chosen date, P/L/A/LV cells.
   Persistent: any previous date reads the same saved records. */
app.get('/api/reports/daily-register', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const date = String(req.query.date || todayStr());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: 'Date must be YYYY-MM-DD.' });
  const teacherId = ownTeacherScope(req) || String(req.query.teacherId || '');
  const lectures = (await records.listLectures())
    .filter((l) => l.date === date && ['Open', 'Closed'].includes(lectureStatus(l)) && (!teacherId || l.teacherId === teacherId))
    .sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')) || (a.period || 0) - (b.period || 0));
  const recsByLecture = new Map();
  for (const l of lectures) recsByLecture.set(l.id, new Map((await records.attendanceForLecture(l.id)).map((r) => [r.studentId, r.status])));
  const code = (st) => st === 'Present' ? 'P' : st === 'Late' ? 'L' : st === 'Absent' ? 'A' : (st === 'Leave' || st === 'Excused') ? 'LV' : 'U';
  const studentIds = new Set();
  lectures.forEach((l) => db().students.filter((x) => stats.sameScope(l, x)).forEach((x) => studentIds.add(x.id)));
  const rows = db().students.filter((x) => studentIds.has(x.id))
    .sort((a, b) => String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }))
    .map((x) => {
      const cells = lectures.map((l) => (stats.sameScope(l, x) ? code(recsByLecture.get(l.id).get(x.id) || 'Unmarked') : null));
      const held = cells.filter(Boolean);
      return { studentId: x.id, collegeRoll: x.collegeRoll, name: x.name, cells,
        present: held.filter((c) => c === 'P').length, late: held.filter((c) => c === 'L').length,
        absent: held.filter((c) => c === 'A').length, leave: held.filter((c) => c === 'LV').length };
    });
  const columns = lectures.map((l, i) => ({ lectureId: l.id, label: `Lecture ${i + 1}`, subject: l.subject, subjectCode: l.subjectCode || '', period: l.period || null, startTime: l.startTime || '', endTime: l.endTime || '', room: l.room || '', status: lectureStatus(l) }));
  if (String(req.query.format || '') === 'csv') {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['Roll No', 'Student Name', ...columns.map((c) => `${c.label} ${c.subject} ${c.startTime}`), 'Present', 'Late', 'Absent', 'Leave'].map(esc).join(',')];
    rows.forEach((r) => lines.push([r.collegeRoll, r.name, ...r.cells.map((c) => c || '—'), r.present, r.late, r.absent, r.leave].map(esc).join(',')));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`daily-register-${date}.csv`));
    return res.send(`\ufeff${lines.join('\n')}`);
  }
  res.json({ ok: true, date, columns, rows });
}));

app.get('/api/reports/monthly-register', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const month = String(req.query.month || todayStr().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ ok: false, error: 'Month must be YYYY-MM.' });
  const teacherId = ownTeacherScope(req) || String(req.query.teacherId || '');
  const lectures = (await records.listLectures())
    .filter((l) => l.date.startsWith(month) && ['Open', 'Closed'].includes(lectureStatus(l))
      && (!teacherId || l.teacherId === teacherId)
      && (!req.query.subject || l.subject === String(req.query.subject))
      && (!req.query.department || l.department === String(req.query.department))
      && (!req.query.session || l.session === String(req.query.session))
      && (!req.query.shift || l.shift === String(req.query.shift))
      && (!req.query.semester || String(l.semester || '') === String(req.query.semester)))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.startTime || '').localeCompare(String(b.startTime || '')));
  const recsByLecture = new Map();
  for (const l of lectures) recsByLecture.set(l.id, new Map((await records.attendanceForLecture(l.id)).map((r) => [r.studentId, r.status])));
  const studentIds = new Set();
  lectures.forEach((l) => db().students.filter((x) => stats.sameScope(l, x)).forEach((x) => studentIds.add(x.id)));
  const policy = stats.policyOf(db());
  const rows = db().students.filter((x) => studentIds.has(x.id))
    .sort((a, b) => String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }))
    .map((x) => {
      const cells = lectures.map((l) => (stats.sameScope(l, x) ? (recsByLecture.get(l.id).get(x.id) || 'Unmarked') : null));
      const held = cells.filter(Boolean);
      const present = held.filter((c) => c === 'Present').length;
      const late = held.filter((c) => c === 'Late').length;
      const absent = held.filter((c) => c === 'Absent').length;
      const leave = held.filter((c) => c === 'Leave' || c === 'Excused').length;
      const eligible = held.length - (policy && policy.leaveCountsInDenominator ? 0 : leave);
      const pct = eligible > 0 ? Math.round(((present + late) / eligible) * 1000) / 10 : null;
      return { studentId: x.id, collegeRoll: x.collegeRoll, name: x.name, cells, present, late, absent, leave, held: held.length, percentage: pct };
    });
  const columns = lectures.map((l) => ({ lectureId: l.id, date: l.date, subject: l.subject, subjectCode: l.subjectCode || '', period: l.period || null, startTime: l.startTime || '', status: lectureStatus(l) }));
  if (String(req.query.format || '') === 'csv') {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['Roll No', 'Student Name', ...columns.map((c) => `${c.date} ${c.subject}`), 'Present', 'Late', 'Absent', 'Leave', 'Percentage'].map(esc).join(',')];
    rows.forEach((r) => lines.push([r.collegeRoll, r.name, ...r.cells.map((c) => c || '—'), r.present, r.late, r.absent, r.leave, r.percentage == null ? '' : `${r.percentage}%`].map(esc).join(',')));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`monthly-register-${month}.csv`));
    return res.send(`\ufeff${lines.join('\n')}`);
  }
  res.json({ ok: true, month, columns, rows });
}));


/* ================= Fingerprint attendance (hardware-independent) =====
   Owner spec 2026-12-15. NO reader model/SDK confirmed yet, so this
   is the hardware-independent layer only, behind the
   FINGERPRINT_ATTENDANCE_ENABLED flag (default OFF). QR attendance
   stays fully active; it is disabled only after real hardware
   testing + owner approval. RollSync NEVER stores fingerprint
   images/templates — only the reader's biometric_user_id mapping.
   A Local Scanner Service (vendor adapter, see
   server/src/fingerprintAdapter.js) sends verified identification
   results to POST /api/fingerprint/events with device credentials. */
const fpEnabled = () => String(process.env.FINGERPRINT_ATTENDANCE_ENABLED || '').toLowerCase() === 'true';
const FP_ENROLLMENT_STATES = ['Not Enrolled', 'Enrollment Pending', 'Enrolled', 'Enrollment Failed', 'Enrollment Revoked'];
function fpData() {
  const d = db();
  if (!Array.isArray(d.fingerprintDevices)) d.fingerprintDevices = [];
  if (!Array.isArray(d.fingerprintEnrollments)) d.fingerprintEnrollments = [];
  if (!Array.isArray(d.fingerprintSessions)) d.fingerprintSessions = [];
  if (!Array.isArray(d.fingerprintEvents)) d.fingerprintEvents = [];
  if (!d.counters) d.counters = {};
  return d;
}
const fpHashSecret = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const fpDeviceView = (dev) => dev && ({
  id: dev.id, name: dev.name, location: dev.location || '', department: dev.department || '',
  active: dev.active !== false, credentialRevoked: dev.credentialRevoked === true,
  lastSeenAt: dev.lastSeenAt || null, lastEventAt: dev.lastEventAt || null,
  createdAt: dev.createdAt, createdBy: dev.createdBy || '',
});
const fpEnrollmentView = (e) => e && ({
  studentId: e.studentId, biometricUserId: e.biometricUserId || '', status: e.status,
  enrolledAt: e.enrolledAt || null, updatedAt: e.updatedAt || null, updatedBy: e.updatedBy || '',
});
function fpRequireEnabled(res) {
  if (fpEnabled()) return true;
  res.status(503).json({ ok: false, fingerprintEnabled: false, error: 'Fingerprint attendance is not enabled yet — it activates after a compatible reader is connected and tested. QR attendance remains active.' });
  return false;
}
/* Device authentication: unique revocable credential, stored hashed.
   Headers: x-device-id + x-device-secret (HTTPS in production). */
function fpAuthenticateDevice(req, res) {
  const deviceId = String(req.headers['x-device-id'] || (req.body && req.body.deviceId) || '').trim();
  const secret = String(req.headers['x-device-secret'] || '').trim();
  const dev = fpData().fingerprintDevices.find((x) => x.id === deviceId);
  if (!dev || !secret || dev.credentialRevoked || !dev.credentialHash
    || !crypto.timingSafeEqual(Buffer.from(fpHashSecret(secret)), Buffer.from(dev.credentialHash))) {
    res.status(401).json({ ok: false, error: 'Invalid or revoked device credential.' });
    return null;
  }
  if (dev.active === false) {
    res.status(403).json({ ok: false, error: 'This fingerprint reader is deactivated.' });
    return null;
  }
  return dev;
}

app.get('/api/fingerprint/status', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const d = fpData();
  const out = { ok: true, fingerprintEnabled: fpEnabled(), qrAttendanceActive: true };
  if (req.actor.role === 'student') {
    const e = d.fingerprintEnrollments.find((x) => x.studentId === req.actor.id);
    out.enrollment = e ? { status: e.status, enrolledAt: e.enrolledAt || null } : { status: 'Not Enrolled' };
  }
  if (req.actor.role === 'admin') {
    out.devices = d.fingerprintDevices.map(fpDeviceView);
    out.enrollmentCounts = FP_ENROLLMENT_STATES.reduce((acc, s) => ({ ...acc, [s]: d.fingerprintEnrollments.filter((e) => e.status === s).length }), {});
  }
  res.json(out);
}));

/* ---- Admin: device management ---- */
app.get('/api/fingerprint/devices', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ ok: true, fingerprintEnabled: fpEnabled(), devices: fpData().fingerprintDevices.map(fpDeviceView) });
}));
app.post('/api/fingerprint/devices', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: 'Device name is required (e.g. "IT Lab Reader 1").' });
  const d = fpData();
  d.counters.fingerprintDevice = (d.counters.fingerprintDevice || 0) + 1;
  const secret = crypto.randomBytes(24).toString('hex');
  const dev = {
    id: `FPD-${d.counters.fingerprintDevice}`, name,
    location: String(b.location || '').trim().slice(0, 120),
    department: String(b.department || '').trim().slice(0, 120),
    active: true, credentialRevoked: false, credentialHash: fpHashSecret(secret),
    lastSeenAt: null, lastEventAt: null,
    createdAt: new Date().toISOString(), createdBy: req.actor.id,
  };
  d.fingerprintDevices.push(dev);
  await addAudit({ type: 'fingerprint-device-registered', ...auditActor(req), reason: `Fingerprint reader registered: ${dev.name} (${dev.id})${dev.location ? ` at ${dev.location}` : ''}` });
  store.persist();
  /* The secret is shown ONCE — only its hash is stored. */
  res.json({ ok: true, device: fpDeviceView(dev), deviceSecret: secret, note: 'Save this device secret now — it is shown only once and stored hashed.' });
}));
app.post('/api/fingerprint/devices/:id/:action', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const dev = fpData().fingerprintDevices.find((x) => x.id === req.params.id);
  if (!dev) return res.status(404).json({ ok: false, error: 'Device not found.' });
  const action = req.params.action;
  let secret = null;
  if (action === 'activate') dev.active = true;
  else if (action === 'deactivate') dev.active = false;
  else if (action === 'revoke-credential') { dev.credentialRevoked = true; dev.credentialHash = null; }
  else if (action === 'rotate-credential') {
    secret = crypto.randomBytes(24).toString('hex');
    dev.credentialHash = fpHashSecret(secret); dev.credentialRevoked = false;
  } else return res.status(400).json({ ok: false, error: 'Unknown device action.' });
  await addAudit({ type: `fingerprint-device-${action}`, ...auditActor(req), reason: `Fingerprint reader ${dev.name} (${dev.id}): ${action}` });
  store.persist();
  res.json({ ok: true, device: fpDeviceView(dev), ...(secret ? { deviceSecret: secret, note: 'Save this device secret now — it is shown only once.' } : {}) });
}));

/* ---- Admin: enrollment mapping (no templates/images ever) ---- */
app.get('/api/fingerprint/enrollments', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const list = fpData().fingerprintEnrollments.map((e) => {
    const st = studentById(e.studentId);
    return { ...fpEnrollmentView(e), studentName: st ? st.name : '', collegeRoll: st ? st.collegeRoll : '' };
  });
  res.json({ ok: true, enrollments: list });
}));
app.post('/api/fingerprint/enrollments', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const student = studentById(String(b.studentId || ''));
  if (!student) return res.status(404).json({ ok: false, error: 'Student not found.' });
  const status = String(b.status || 'Enrolled');
  if (!FP_ENROLLMENT_STATES.includes(status)) return res.status(400).json({ ok: false, error: `Invalid enrollment status — use: ${FP_ENROLLMENT_STATES.join(', ')}.` });
  const biometricUserId = String(b.biometricUserId || '').trim().slice(0, 64);
  if (status === 'Enrolled' && !biometricUserId)
    return res.status(400).json({ ok: false, error: 'The reader biometric user ID is required to mark a student Enrolled.' });
  const d = fpData();
  if (biometricUserId) {
    const clash = d.fingerprintEnrollments.find((e) => e.biometricUserId === biometricUserId && e.studentId !== student.id && e.status === 'Enrolled');
    if (clash) return res.status(409).json({ ok: false, error: 'This biometric user ID is already mapped to another enrolled student. Revoke that enrollment first.' });
  }
  let e = d.fingerprintEnrollments.find((x) => x.studentId === student.id);
  if (!e) { e = { studentId: student.id }; d.fingerprintEnrollments.push(e); }
  e.biometricUserId = status === 'Enrollment Revoked' ? '' : biometricUserId;
  e.status = status;
  e.enrolledAt = status === 'Enrolled' ? new Date().toISOString() : (e.enrolledAt || null);
  e.updatedAt = new Date().toISOString(); e.updatedBy = req.actor.id;
  await addAudit({ type: 'fingerprint-enrollment', ...auditActor(req), studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, reason: `Fingerprint enrollment ${status} for ${student.name} (${student.collegeRoll})` });
  store.persist();
  res.json({ ok: true, enrollment: fpEnrollmentView(e) });
}));

/* ---- Teacher/Admin: fingerprint attendance session ---- */
app.post('/api/fingerprint/sessions', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  if (!fpRequireEnabled(res)) return;
  const b = req.body || {};
  const lecture = await records.getLectureById(String(b.lectureId || ''));
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found — open a lecture first.' });
  if (req.actor.role === 'teacher' && lecture.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This lecture belongs to another teacher.' });
  if (lectureStatus(lecture) !== 'Open')
    return res.status(409).json({ ok: false, error: 'Lecture is not open — open the lecture before starting fingerprint attendance.' });
  const d = fpData();
  const dev = d.fingerprintDevices.find((x) => x.id === String(b.deviceId || ''));
  if (!dev) return res.status(404).json({ ok: false, error: 'Select a registered fingerprint reader.' });
  if (dev.active === false || dev.credentialRevoked)
    return res.status(409).json({ ok: false, error: 'This reader is deactivated or its credential is revoked.' });
  const existing = d.fingerprintSessions.find((s) => s.lectureId === lecture.id && s.status === 'Active');
  if (existing) return res.json({ ok: true, session: existing, alreadyActive: true });
  d.counters.fingerprintSession = (d.counters.fingerprintSession || 0) + 1;
  const session = {
    id: `FPS-${d.counters.fingerprintSession}`, lectureId: lecture.id, deviceId: dev.id,
    teacherId: lecture.teacherId, startedBy: req.actor.id, status: 'Active',
    startedAt: new Date().toISOString(), endedAt: null,
  };
  d.fingerprintSessions.push(session);
  await addAudit({ type: 'fingerprint-session-start', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture), reason: `Fingerprint attendance started for ${lecture.subject} (${lecture.date}) on reader ${dev.name}` });
  store.persist();
  res.json({ ok: true, session, lecture, device: fpDeviceView(dev) });
}));
app.post('/api/fingerprint/sessions/:id/end', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const session = fpData().fingerprintSessions.find((s) => s.id === req.params.id);
  if (!session) return res.status(404).json({ ok: false, error: 'Session not found.' });
  if (req.actor.role === 'teacher' && session.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This session belongs to another teacher.' });
  session.status = 'Ended'; session.endedAt = new Date().toISOString();
  await addAudit({ type: 'fingerprint-session-end', ...auditActor(req), lectureId: session.lectureId, reason: `Fingerprint attendance session ${session.id} ended` });
  store.persist();
  res.json({ ok: true, session });
}));
app.get('/api/fingerprint/sessions/:id', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const d = fpData();
  const session = d.fingerprintSessions.find((s) => s.id === req.params.id);
  if (!session) return res.status(404).json({ ok: false, error: 'Session not found.' });
  const lecture = await records.getLectureById(session.lectureId);
  const events = d.fingerprintEvents.filter((e) => e.sessionId === session.id);
  const dev = d.fingerprintDevices.find((x) => x.id === session.deviceId);
  res.json({
    ok: true, session, lecture, device: fpDeviceView(dev),
    counts: {
      scanned: events.filter((e) => e.result === 'marked').length,
      present: events.filter((e) => e.result === 'marked' && e.attendanceStatus === 'Present').length,
      late: events.filter((e) => e.result === 'marked' && e.attendanceStatus === 'Late').length,
      duplicates: events.filter((e) => e.result === 'duplicate').length,
      rejected: events.filter((e) => e.result === 'rejected').length,
    },
    recent: events.slice(-20).reverse().map((e) => ({ at: e.at, result: e.result, studentName: e.studentName || '', collegeRoll: e.collegeRoll || '', attendanceStatus: e.attendanceStatus || '', reason: e.reason || '' })),
  });
}));

/* ---- Device: heartbeat + identification event ---- */
app.post('/api/fingerprint/heartbeat', ah(async (req, res) => {
  const dev = fpAuthenticateDevice(req, res);
  if (!dev) return;
  dev.lastSeenAt = new Date().toISOString();
  store.persist();
  res.json({ ok: true, fingerprintEnabled: fpEnabled(), serverTime: dev.lastSeenAt });
}));
app.post('/api/fingerprint/events', ah(async (req, res) => {
  if (!fpRequireEnabled(res)) return;
  const dev = fpAuthenticateDevice(req, res);
  if (!dev) return;
  const b = req.body || {};
  const d = fpData();
  const eventId = String(b.eventId || '').trim().slice(0, 80);
  if (!eventId) return res.status(400).json({ ok: false, error: 'eventId is required (unique per scan).' });
  /* Idempotency: a re-sent event never creates a second record. */
  const prior = d.fingerprintEvents.find((e) => e.eventId === eventId);
  if (prior) return res.json({ ok: true, alreadyProcessed: true, result: prior.result, studentName: prior.studentName || '', attendanceStatus: prior.attendanceStatus || '' });
  /* Replay protection: event timestamp must be fresh (±5 minutes). */
  const ts = Date.parse(b.timestamp || '');
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000)
    return res.status(400).json({ ok: false, error: 'Event timestamp is missing or stale — check the scanner PC clock and retry.' });
  if (b.verified !== true)
    return res.status(400).json({ ok: false, error: 'Unverified identification results are rejected.' });
  const logEvent = (result, extra = {}) => {
    d.fingerprintEvents.push({ eventId, deviceId: dev.id, sessionId: String(b.sessionId || ''), result, at: new Date().toISOString(), ...extra });
    if (d.fingerprintEvents.length > 5000) d.fingerprintEvents = d.fingerprintEvents.slice(-5000);
    dev.lastSeenAt = new Date().toISOString(); dev.lastEventAt = dev.lastSeenAt;
  };
  const reject = async (status, error, extra = {}) => {
    logEvent('rejected', { reason: error, ...extra });
    await addAudit({ type: 'fingerprint-event-rejected', actorRole: 'device', actorId: dev.id, actorName: dev.name, reason: error });
    store.persist();
    return res.status(status).json({ ok: false, error });
  };
  const session = d.fingerprintSessions.find((s) => s.id === String(b.sessionId || ''));
  if (!session || session.status !== 'Active') return reject(409, 'Attendance session is not active — ask the teacher to start fingerprint attendance.');
  if (session.deviceId !== dev.id) return reject(403, 'This reader is not assigned to the active session.');
  let lecture = await records.getLectureById(session.lectureId);
  if (lecture) lecture = await maybeAutoCloseLecture(req, lecture);
  if (!lecture || lectureStatus(lecture) !== 'Open') return reject(409, 'Lecture is closed — attendance can no longer be marked.');
  const biometricUserId = String(b.biometricUserId || '').trim();
  const enrollment = d.fingerprintEnrollments.find((e) => e.biometricUserId === biometricUserId && e.status === 'Enrolled');
  if (!enrollment) return reject(404, 'Unknown fingerprint — this student is not enrolled.');
  const student = studentById(enrollment.studentId);
  if (!student || !isActive(student)) return reject(400, 'Student account is inactive — attendance not marked.');
  if (!stats.sameScope(lecture, student)) return reject(400, 'Student is not enrolled in this class — attendance not marked.', { studentName: student.name, collegeRoll: student.collegeRoll });
  const existing = await records.findAttendance(lecture.id, student.id);
  if (existing && (existing.status === 'Present' || existing.status === 'Late')) {
    logEvent('duplicate', { studentName: student.name, collegeRoll: student.collegeRoll, attendanceStatus: existing.status });
    store.persist();
    return res.json({ ok: true, duplicate: true, studentName: student.name, collegeRoll: student.collegeRoll, attendanceStatus: existing.status, message: `${student.name} is already marked ${existing.status} for this lecture.` });
  }
  if (existing && existing.status === 'Leave')
    return reject(409, 'Approved leave exists for this lecture — fingerprint scan does not overwrite it.', { studentName: student.name, collegeRoll: student.collegeRoll });
  /* Late rule: configurable minutes after lecture start (settings). */
  const lateAfter = Number((db().settings || {}).fingerprintLateAfterMinutes);
  let attendanceStatus = 'Present';
  const start = lecture.startTime && /^\d{2}:\d{2}/.test(lecture.startTime)
    ? new Date(`${lecture.date}T${lecture.startTime.slice(0, 5)}:00+05:00`) : null;
  if (start && Number.isFinite(lateAfter) && lateAfter >= 0 && Date.now() > start.getTime() + lateAfter * 60000) attendanceStatus = 'Late';
  const fpOut = await applyMarkingTransition({ req: null, lecture, student, existing,
    newStatus: attendanceStatus, method: 'Fingerprint',
    extra: { markedBy: session.teacherId, markedByName: lecture.teacherName || session.teacherId, scannerEventId: eventId, deviceId: dev.id },
    reason: `Fingerprint scan in the lecture (${existing ? `${existing.status} -> ${attendanceStatus}` : attendanceStatus})` });
  const record = fpOut.record; const inserted = fpOut.outcome !== 'already';
  if (!inserted) {
    logEvent('duplicate', { studentName: student.name, collegeRoll: student.collegeRoll, attendanceStatus: record.status });
    store.persist();
    return res.json({ ok: true, duplicate: true, studentName: student.name, collegeRoll: student.collegeRoll, attendanceStatus: record.status });
  }
  logEvent('marked', { studentName: student.name, collegeRoll: student.collegeRoll, attendanceStatus });
  await addAudit({ type: 'attendance-mark', actorRole: 'device', actorId: dev.id, actorName: dev.name, studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, lectureId: lecture.id, ...lectureSnapshot(lecture), oldStatus: '', newStatus: attendanceStatus, reason: `Attendance marked ${attendanceStatus} (Fingerprint) for ${lecture.subject}` });
  store.persist();
  await maybeWarnLowAttendance(student.id);
  res.json({ ok: true, marked: true, studentName: student.name, collegeRoll: student.collegeRoll, attendanceStatus, record });
}));


/* ================= Dynamic QR attendance =================
   Owner-selected method (2026-12-15): the teacher's screen shows a
   QR that ROTATES every 10 seconds (owner 2026-12-17); students scan it with their own
   signed-in student account and mark THEMSELVES present for that
   lecture. The token is a shared classroom token (not consumed by
   one scan — every enrolled student scans the same code), signed
   with HMAC-SHA256 so it cannot be forged, and bound to ONE
   attendance session for ONE lecture on ONE date, so a screenshot
   dies within seconds and can never mark another lecture/day.

   Flag: DYNAMIC_QR_ATTENDANCE_ENABLED — ON by default (the owner
   selected this method); only an explicit 'false' disables it, in
   which case every endpoint below answers 503 and the existing
   QR-card / manual / fingerprint flows are untouched.

   Token: DQ1.<base64url(JSON {sessionId, window})>.<base64url(sig)>
   where window = floor(serverNowMs / 10000) and sig is
   HMAC-SHA256(payloadPart, secret). A token is accepted in its own
   window, plus a 3-second clock grace into the next window
   (scan started just before rotation); older/future windows are
   rejected as expired/invalid. Secret: DYNAMIC_QR_SECRET env
   (recommended in production so every instance agrees), else
   derived from CRON_SECRET, else a random secret generated once
   and persisted in the main document (dynamicQrSecret). */
const dqEnabled = () => String(process.env.DYNAMIC_QR_ATTENDANCE_ENABLED ?? '').trim().toLowerCase() !== 'false';
const DQ_REFRESH_SECONDS = 10;
const DQ_GRACE_SECONDS = 3;
function dqData() {
  const d = db();
  if (!Array.isArray(d.attendanceSessions)) d.attendanceSessions = [];
  if (!d.counters) d.counters = {};
  return d;
}
function dqSecret() {
  const env = String(process.env.DYNAMIC_QR_SECRET || '').trim();
  if (env) return env;
  const cron = String(process.env.CRON_SECRET || '').trim();
  if (cron) return crypto.createHash('sha256').update(`rollsync-dynamic-qr:${cron}`).digest('hex');
  const d = db();
  if (!d.dynamicQrSecret) { d.dynamicQrSecret = crypto.randomBytes(32).toString('hex'); store.persist(); }
  return d.dynamicQrSecret;
}
const dqWindowOf = (nowMs) => Math.floor(nowMs / (DQ_REFRESH_SECONDS * 1000));
function dqMakeToken(sessionId, nowMs) {
  const window = dqWindowOf(nowMs);
  const payload = Buffer.from(JSON.stringify({ sessionId, window })).toString('base64url');
  const sig = crypto.createHmac('sha256', dqSecret()).update(payload).digest('base64url');
  return { token: `DQ1.${payload}.${sig}`, window };
}
/* Returns { sessionId, window } or null. Signature is compared in
   constant time; the token itself is never logged or audited. */
function dqParseToken(token) {
  const m = /^DQ1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(token || '').trim());
  if (!m) return null;
  const expected = crypto.createHmac('sha256', dqSecret()).update(m[1]).digest('base64url');
  const a = Buffer.from(m[2]); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return null; }
  if (!payload || typeof payload.sessionId !== 'string' || !Number.isInteger(payload.window)) return null;
  return payload;
}
/* Late policy: settings.lateAfterMinutes (admin-configurable via
   POST /api/settings; null disables Late marking), falling back to
   the fingerprint layer's fingerprintLateAfterMinutes when set,
   else a 10-minute default. Minutes are counted from the lecture
   startTime when the lecture has one, else from session start. */
function dqLateAfterMinutes() {
  const s = db().settings || {};
  if ('lateAfterMinutes' in s) {
    if (s.lateAfterMinutes === null) return null;
    const n = Number(s.lateAfterMinutes);
    return Number.isFinite(n) && n >= 0 ? n : 10;
  }
  const fp = Number(s.fingerprintLateAfterMinutes);
  return Number.isFinite(fp) && fp >= 0 ? fp : 10;
}
function dqAttendanceStatus(lecture, session, nowMs) {
  const lateAfter = dqLateAfterMinutes();
  if (lateAfter === null) return 'Present';
  let startMs = null;
  if (lecture.startTime && /^\d{2}:\d{2}/.test(lecture.startTime)) {
    startMs = new Date(`${lecture.date}T${lecture.startTime.slice(0, 5)}:00+05:00`).getTime();
  } else if (session.startedAt) {
    startMs = Date.parse(session.startedAt);
  }
  return startMs && Number.isFinite(startMs) && nowMs > startMs + lateAfter * 60000 ? 'Late' : 'Present';
}
function dqRequireEnabled(res) {
  if (dqEnabled()) return true;
  res.status(503).json({ ok: false, dynamicQrEnabled: false, error: 'Dynamic QR attendance is switched off — use the QR ID card scan or manual marking.' });
  return false;
}
const dqSessionView = (s) => s && ({
  id: s.id, lectureId: s.lectureId, date: s.date, teacherId: s.teacherId, teacherName: s.teacherName || '',
  subject: s.subject, subjectName: s.subject, subjectId: s.subjectId || null, scope: s.scope || {},
  classLabel: [s.scope && s.scope.department, s.scope && s.scope.programme, s.scope && s.scope.session, s.scope && s.scope.semester ? `Sem ${s.scope.semester}` : '', s.scope && s.scope.shift, s.scope && s.scope.groupName].filter(Boolean).join(' · '),
  status: s.status, startedAt: s.startedAt, endedAt: s.endedAt || null,
  startedBy: s.startedBy || '', endedBy: s.endedBy || null,
  stats: { marked: (s.stats && s.stats.marked) || 0, duplicates: (s.stats && s.stats.duplicates) || 0, invalid: (s.stats && s.stats.invalid) || 0 },
});
const dqLectureView = (l) => l && ({
  id: l.id, subject: l.subject, subjectId: l.subjectId || null, date: l.date,
  teacherId: l.teacherId, teacherName: l.teacherName || '',
  department: l.department, programme: l.programme || null, session: l.session,
  semester: l.semester || null, shift: l.shift, groupId: l.groupId || null,
  startTime: l.startTime || null, endTime: l.endTime || null, room: l.room || null,
  status: lectureStatus(l),
});
function dqPushRecent(session, entry) {
  if (!Array.isArray(session.recentScans)) session.recentScans = [];
  session.recentScans.push(entry);
  if (session.recentScans.length > 50) session.recentScans = session.recentScans.slice(-50);
}
/* Load a session for token/end/status: staff only; a teacher only
   his own session (the lecture's teacher), Admin/HOD any. */
function dqSessionForActor(req, res, id) {
  if (!requireStaff(req, res)) return null;
  const session = dqData().attendanceSessions.find((s) => s.id === String(id || ''));
  if (!session) { res.status(404).json({ ok: false, error: 'Dynamic QR session not found.' }); return null; }
  if (req.actor.role === 'teacher' && session.teacherId !== req.actor.id) {
    res.status(403).json({ ok: false, error: 'This Dynamic QR session belongs to another teacher.' });
    return null;
  }
  return session;
}

app.get('/api/dynamic-qr/status', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  res.json({
    ok: true, dynamicQrEnabled: dqEnabled(),
    refreshSeconds: DQ_REFRESH_SECONDS, graceSeconds: DQ_GRACE_SECONDS,
    lateAfterMinutes: dqLateAfterMinutes(),
  });
}));

/* Start (or resume) the ONE Dynamic QR session for a lecture.
   Teacher: assigned-only (his lecture, inside his assigned class
   scopes — same checks as lecture open). Admin/HOD: any lecture.
   The lecture must already be Open (any date — owner rule: Open = live now) (open it first via
   POST /api/lectures/:id/open — this endpoint never auto-opens).
   One session per lecture EVER: a duplicate start returns the
   existing Active session; an Ended session is never reused. */
app.post('/api/dynamic-qr/sessions', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  if (!dqRequireEnabled(res)) return;
  const b = req.body || {};
  const lecture = await records.getLectureById(String(b.lectureId || ''));
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found — open a lecture first.' });
  if (req.actor.role === 'teacher') {
    if (lecture.teacherId !== req.actor.id)
      return res.status(403).json({ ok: false, error: 'This lecture is not assigned to you.' });
    if (!scopeAssigned(req.actor.record, { department: lecture.department, programme: lecture.programme, session: lecture.session, semester: lecture.semester, shift: lecture.shift, groupId: lecture.groupId || null, subject: lecture.subject, offeringId: lecture.offeringId || null, date: lecture.date }, await loadTeachingAssignments()))
      return res.status(403).json({ ok: false, error: 'This class is not in your assigned classes — ask the Super Admin to update your assignments.' });
  }
  /* Owner rule (2026-12-17): teacher Open = attendance live now, any
     date (future/makeup/early lecture included) — same as Digital
     Check-in. No today-only restriction. */
  const d = dqData();
  const existing = d.attendanceSessions.find((s) => s.lectureId === lecture.id);
  if (existing && existing.status === 'Active')
    return res.json({ ok: true, session: dqSessionView(existing), lecture: dqLectureView(lecture), alreadyActive: true });
  if (existing)
    return res.status(409).json({ ok: false, code: 'SESSION_ENDED', session: dqSessionView(existing), error: 'The Dynamic QR session for this lecture has already ended — it cannot be restarted. Mark remaining students manually.' });
  if (lectureStatus(lecture) !== 'Open')
    return res.status(409).json({ ok: false, code: 'LECTURE_NOT_OPEN', error: 'Lecture is not open — open the lecture before starting Dynamic QR attendance.' });
  d.counters.attendanceSession = (d.counters.attendanceSession || 0) + 1;
  const session = {
    id: `DQS-${d.counters.attendanceSession}`, lectureId: lecture.id, date: lecture.date,
    teacherId: lecture.teacherId, teacherName: lecture.teacherName || '',
    subject: lecture.subject, subjectId: lecture.subjectId || null,
    scope: {
      department: lecture.department, programme: lecture.programme || null,
      session: lecture.session, semester: lecture.semester || null,
      shift: lecture.shift, groupId: lecture.groupId || null, groupName: lecture.groupName || '',
    },
    status: 'Active', startedAt: new Date().toISOString(), endedAt: null,
    startedBy: req.actor.id, endedBy: null,
    stats: { marked: 0, duplicates: 0, invalid: 0 }, recentScans: [],
  };
  d.attendanceSessions.push(session);
  await addAudit({ type: 'dynamic-qr-session-start', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture), reason: `Dynamic QR attendance started for ${lecture.subject} (${lecture.date})` });
  store.persist();
  res.json({ ok: true, session: dqSessionView(session), lecture: dqLectureView(lecture) });
}));

/* The rotating classroom token for the teacher's display. Poll this
   (or re-fetch when countdownSeconds hits 0); each response carries
   serverNow/expiresAt so the client countdown never trusts the
   device clock. */
app.get('/api/dynamic-qr/sessions/:id/token', ah(async (req, res) => {
  if (!dqRequireEnabled(res)) return;
  const session = dqSessionForActor(req, res, req.params.id);
  if (!session) return;
  if (session.status !== 'Active')
    return res.status(409).json({ ok: false, code: 'SESSION_ENDED', error: 'This Dynamic QR session has ended — the QR code is no longer valid.' });
  const lecture = await records.getLectureById(session.lectureId);
  if (!lecture || lectureStatus(lecture) !== 'Open')
    return res.status(409).json({ ok: false, code: 'LECTURE_NOT_OPEN', error: 'Lecture is not open — Dynamic QR attendance is closed for this lecture.' });
  const nowMs = Date.now();
  const { token, window } = dqMakeToken(session.id, nowMs);
  const expiresAtMs = (window + 1) * DQ_REFRESH_SECONDS * 1000;
  session.lastTokenWindow = window;
  store.persist();
  res.json({
    ok: true, token, sessionId: session.id, lectureId: session.lectureId,
    subject: session.subject, date: session.date,
    refreshSeconds: DQ_REFRESH_SECONDS, graceSeconds: DQ_GRACE_SECONDS, window,
    serverNow: new Date(nowMs).toISOString(), expiresAt: new Date(expiresAtMs).toISOString(),
    countdownSeconds: Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000)),
  });
}));

/* End the session: every outstanding token dies immediately
   (scan checks session status, not just the signature). */
app.post('/api/dynamic-qr/sessions/:id/end', ah(async (req, res) => {
  invalidateDataView();
  if (!dqRequireEnabled(res)) return;
  const session = dqSessionForActor(req, res, req.params.id);
  if (!session) return;
  if (session.status === 'Ended')
    return res.json({ ok: true, session: dqSessionView(session), alreadyEnded: true });
  session.status = 'Ended'; session.endedAt = new Date().toISOString(); session.endedBy = req.actor.id;
  await addAudit({ type: 'dynamic-qr-session-end', ...auditActor(req), lectureId: session.lectureId, subject: session.subject, date: session.date, reason: `Dynamic QR attendance session ${session.id} ended for ${session.subject} (${session.date})` });
  store.persist();
  res.json({ ok: true, session: dqSessionView(session) });
}));

/* Live counts for the teacher display / admin monitoring. */
app.get('/api/dynamic-qr/sessions/:id/status', ah(async (req, res) => {
  if (!dqRequireEnabled(res)) return;
  const session = dqSessionForActor(req, res, req.params.id);
  if (!session) return;
  const lecture = await records.getLectureById(session.lectureId);
  const roster = lecture ? await rosterFor(lecture) : [];
  const counts = { present: 0, late: 0, absent: 0, leave: 0, remaining: 0, marked: 0, total: 0 };
  roster.forEach((s) => {
    if (!isActive(s) && !s.status) return;
    counts.total++;
    if (s.status === 'Present') counts.present++;
    else if (s.status === 'Late') counts.late++;
    else if (s.status === 'Absent') counts.absent++;
    else if (s.status === 'Leave') counts.leave++;
    else counts.remaining++;
  });
  counts.marked = counts.present + counts.late;
  res.json({
    ok: true, session: dqSessionView(session), lecture: dqLectureView(lecture), counts,
    warnings: { duplicates: (session.stats && session.stats.duplicates) || 0, invalid: (session.stats && session.stats.invalid) || 0 },
    recentScans: (session.recentScans || []).slice(-20).reverse(),
  });
}));

/* Admin/HOD monitoring list: filter by date / teacherId / status,
   with per-session marked + failed-scan (invalid/duplicate) stats. */
app.get('/api/dynamic-qr/sessions', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!dqRequireEnabled(res)) return;
  const q = req.query || {};
  let list = dqData().attendanceSessions.slice().reverse();
  if (q.date) list = list.filter((s) => s.date === String(q.date));
  const teacherId = String(q.teacherId || q.teacher || '');
  if (teacherId) list = list.filter((s) => s.teacherId === teacherId);
  if (q.status) list = list.filter((s) => String(s.status).toLowerCase() === String(q.status).toLowerCase());
  const total = list.length;
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
  const failedScans = list.reduce((acc, s) => { acc.duplicate += (s.stats && s.stats.duplicates) || 0; acc.invalid += (s.stats && s.stats.invalid) || 0; return acc; }, { duplicate: 0, invalid: 0, expired: 0 });
  failedScans.total = failedScans.duplicate + failedScans.invalid;
  res.json({ ok: true, sessions: list.slice(0, limit).map(dqSessionView), total, failedScans });
}));

/* Student scan. Authenticated student only (the global auth gate
   already 401s signed-out callers); the student marks only himself
   — identity comes from the session token, never the body.
   Per-student rate limit (in-memory per instance, like the general
   limiter): 60 attempts/min, 20 invalid attempts/min. */
const dqScanBuckets = new Map(); // studentId -> { count, invalid, windowStart }
function dqScanBucket(studentId) {
  const now = Date.now();
  let bucket = dqScanBuckets.get(studentId);
  if (!bucket || now - bucket.windowStart >= 60000) {
    bucket = { count: 0, invalid: 0, windowStart: now };
    dqScanBuckets.set(studentId, bucket);
    if (dqScanBuckets.size > 10000) {
      for (const [k, v] of dqScanBuckets) if (now - v.windowStart >= 60000) dqScanBuckets.delete(k);
    }
  }
  return bucket;
}
app.post('/api/dynamic-qr/scan', ah(async (req, res) => {
  invalidateDataView();
  if (!dqRequireEnabled(res)) return;
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required — sign in with your student account to mark attendance.' });
  if (req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can scan the Dynamic QR code to mark his own attendance.' });
  const student = req.actor.record;
  const bucket = dqScanBucket(student.id);
  if (bucket.count >= 60 || bucket.invalid >= 20)
    return res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: 'Too many scan attempts — please wait a minute and try again.' });
  bucket.count++;
  const nowMs = Date.now();
  /* Invalid attempts are audited (actor + reason category only —
     NEVER the token) and counted on the session when it is known. */
  const reject = async (status, code, error, session = null) => {
    bucket.invalid++;
    if (session) {
      session.stats = session.stats || { marked: 0, duplicates: 0, invalid: 0 };
      session.stats.invalid++;
      dqPushRecent(session, { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, status: '', result: 'invalid', reason: code, at: new Date(nowMs).toISOString() });
    }
    await addAudit({
      type: 'dynamic-qr-scan-rejected', ...auditActor(req),
      studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      ...(session ? { lectureId: session.lectureId, subject: session.subject, date: session.date } : {}),
      reason: `Dynamic QR scan rejected (${code}): ${error}`,
    });
    store.persist();
    return res.status(status).json({ ok: false, code, error });
  };
  const payload = dqParseToken((req.body || {}).token);
  if (!payload) return reject(400, 'INVALID_TOKEN', 'This QR code is not valid — scan the current code shown by your teacher.');
  const curWindow = dqWindowOf(nowMs);
  const inGrace = payload.window === curWindow - 1 && (nowMs % (DQ_REFRESH_SECONDS * 1000)) < DQ_GRACE_SECONDS * 1000;
  if (payload.window > curWindow) return reject(400, 'INVALID_TOKEN', 'This QR code is not valid — scan the current code shown by your teacher.');
  const session = dqData().attendanceSessions.find((s) => s.id === payload.sessionId) || null;
  if (payload.window !== curWindow && !inGrace)
    return reject(410, 'TOKEN_EXPIRED', 'This QR code has expired — scan the current code shown by your teacher.', session);
  if (!session) return reject(404, 'SESSION_NOT_FOUND', 'This attendance session no longer exists — ask your teacher to restart Dynamic QR attendance.');
  if (session.status !== 'Active')
    return reject(409, 'SESSION_ENDED', 'Dynamic QR attendance for this lecture has ended — ask your teacher to mark you manually.', session);
  let lecture = await records.getLectureById(session.lectureId);
  if (lecture) lecture = await maybeAutoCloseLecture(req, lecture);
  if (!lecture || lectureStatus(lecture) !== 'Open')
    return reject(409, 'LECTURE_NOT_OPEN', 'This lecture is not open — attendance can no longer be marked by QR.', session);
  if (!isActive(student))
    return reject(400, 'STUDENT_INACTIVE', 'Your student account is deactivated — attendance cannot be marked.', session);
  if (!stats.sameScope(lecture, student))
    return reject(403, 'NOT_IN_CLASS', `You are not enrolled in this class (${lecture.subject}, ${lecture.department} ${lecture.session} ${lecture.shift}) — attendance not marked.`, session);

  const markedView = (record, extra = {}) => ({
    ok: true, sessionId: session.id, lectureId: lecture.id,
    subject: lecture.subject, date: lecture.date, status: record.status,
    time: record.markedAt || null, markedAt: record.markedAt || null,
    studentName: student.name, collegeRoll: student.collegeRoll, record, ...extra,
  });
  const existing = await records.findAttendance(lecture.id, student.id);
  if (existing && (existing.status === 'Present' || existing.status === 'Late')) {
    session.stats = session.stats || { marked: 0, duplicates: 0, invalid: 0 };
    session.stats.duplicates++;
    dqPushRecent(session, { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, status: existing.status, result: 'duplicate', at: new Date(nowMs).toISOString() });
    store.persist();
    return res.json(markedView(existing, { alreadyMarked: true, message: `You are already marked ${existing.status} for ${lecture.subject} today.` }));
  }
  if (existing && existing.status === 'Leave')
    return reject(409, 'ON_LEAVE', 'Approved leave is recorded for this lecture — the QR scan does not overwrite it. Ask your teacher if this is wrong.', session);
  const attendanceStatus = dqAttendanceStatus(lecture, session, nowMs);
  if (existing) {
    /* Marked Absent earlier and the student is now in class scanning
       — correct it, audited, exactly like the QR-card scan flow. */
    const oldStatus = existing.status;
    const dqOut = await applyMarkingTransition({ req, lecture, student, existing, newStatus: attendanceStatus, method: 'Dynamic QR',
      extra: { source: 'Dynamic QR', dynamicQrSessionId: session.id }, reason: 'Student scanned the Dynamic QR code in the lecture' });
    const record = dqOut.record;
    session.stats = session.stats || { marked: 0, duplicates: 0, invalid: 0 };
    session.stats.marked++;
    dqPushRecent(session, { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, status: attendanceStatus, result: 'marked', at: new Date(nowMs).toISOString() });
    notifyStudent(student, {
      type: 'attendance-corrected', title: 'Attendance corrected',
      message: `Your attendance for ${lecture.subject} (${lecture.date}) was changed from ${oldStatus} to ${attendanceStatus}.`,
      relatedId: lecture.id,
    });
    store.persist();
    await maybeWarnLowAttendance(student.id);
    return res.json(markedView(record, { marked: true, corrected: true }));
  }
  /* First mark. The (lectureId, studentId) unique constraint is the
     last line of defence: simultaneous duplicate scans converge on
     ONE record — the loser is answered "already marked". */
  const { record, inserted } = await records.insertAttendance({
    id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id,
    status: attendanceStatus, ...markingFields(req, null),
    method: 'Dynamic QR', attendanceSource: 'Dynamic QR', source: 'Dynamic QR',
    dynamicQrSessionId: session.id, markedAt: new Date(nowMs).toISOString(),
  });
  session.stats = session.stats || { marked: 0, duplicates: 0, invalid: 0 };
  if (!inserted) {
    session.stats.duplicates++;
    dqPushRecent(session, { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, status: record.status, result: 'duplicate', at: new Date(nowMs).toISOString() });
    store.persist();
    return res.json(markedView(record, { alreadyMarked: true, message: `You are already marked ${record.status} for ${lecture.subject} today.` }));
  }
  session.stats.marked++;
  dqPushRecent(session, { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, status: attendanceStatus, result: 'marked', at: new Date(nowMs).toISOString() });
  await auditFirstMark(req, lecture, student, attendanceStatus, 'Dynamic QR', null);
  store.persist();
  await maybeWarnLowAttendance(student.id);
  res.json(markedView(record, { marked: true }));
}));


/* ================= Verified Digital Attendance =================
   Device-bound student check-in (owner spec, 26 sections).
   Student's registered device signs a one-time server challenge;
   the backend decision engine validates account, enrollment,
   device, signature, session and duplicates, then records a
   decision: Pending / Digitally Verified / No Check-in /
   Rejected / Exception / Under Review.

   HONEST BOUNDARY: this verifies account + registered device +
   signed challenge. It does NOT prove physical classroom
   presence and is never advertised as fraud-proof.

   Flag: VERIFIED_DIGITAL_ATTENDANCE_ENABLED — OFF unless
   explicitly 'true' (pilot + owner activation, spec Phase
   11/12). While OFF every endpoint answers 503 and Dynamic QR
   + QR ID cards remain the active attendance methods.
   Historical QR records are preserved untouched. */
const attestation = require('./attestation');
const daEnabled = () => String(process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED ?? '').trim().toLowerCase() === 'true';
const DA_DEVICE_STATUSES = ['Pending', 'Active', 'Limited Trust', 'Revoked', 'Suspended'];
const DA_DECISIONS = ['Pending', 'Digitally Verified', 'Outside Geofence', 'Rejected', 'No Check-in', 'Exception', 'Under Review', 'Exception Under Review'];
function daData() {
  const d = db();
  for (const k of ['studentDevices', 'deviceRecoveryRequests', 'digitalSessions', 'attendanceChallenges', 'attendanceCheckIns', 'attendanceDecisions', 'deviceSecurityEvents', 'classroomGeofences']) {
    if (!Array.isArray(d[k])) d[k] = [];
  }
  if (!d.counters) d.counters = {};
  /* Phase B privacy: raw student coordinates are never retained.
     Older builds kept dev.lastCheckInLocation for the movement
     check; purge it on sight (the movement check now uses only
     classroom-centre distance + time, no student fix). */
  for (const dev of d.studentDevices) {
    if (dev && dev.lastCheckInLocation !== undefined) delete dev.lastCheckInLocation;
  }
  return d;
}
function daSettings() {
  const s = (db().settings && db().settings.digitalAttendance) || {};
  return {
    participationChallenges: Math.min(5, Math.max(0, Number(s.participationChallenges) || 0)),
    challengeExpirySeconds: Math.min(900, Math.max(30, Number(s.challengeExpirySeconds) || 120)),
    attestationPolicy: s.attestationPolicy === 'required' ? 'required' : 'limited-allowed',
    countsAsPresent: s.countsAsPresent !== false,
    geofence: {
      /* Practical indoor GPS (owner 2026-12-17): a fix is usable up
         to 150 m accuracy; the distance decision caps the accuracy
         allowance (see daEvaluateGeofence) so a coarse fix cannot
         verify someone far away. Fix age stays <= 30 s. */
      normalAccuracyM: Math.min(150, Math.max(1, Number(s.geofence && s.geofence.normalAccuracyM) || 150)),
      pendingAccuracyM: Math.min(200, Math.max(2, Number(s.geofence && s.geofence.pendingAccuracyM) || 25)),
      maxFixAgeSeconds: Math.min(30, Math.max(5, Number(s.geofence && s.geofence.maxFixAgeSeconds) || 30)),
      maxSpeedMps: Math.min(300, Math.max(5, Number(s.geofence && s.geofence.maxSpeedMps) || 60)),
    },
    checkInWindow: {
      openBeforeMinutes: Math.min(120, Math.max(0, Number(s.checkInWindow && s.checkInWindow.openBeforeMinutes) || 5)),
      closeAfterMinutes: Math.min(240, Math.max(1, Number(s.checkInWindow && s.checkInWindow.closeAfterMinutes) || 15)),
    },
  };
}
function daRequireEnabled(res) {
  if (daEnabled()) return true;
  res.status(503).json({ ok: false, digitalAttendanceEnabled: false, error: 'Verified Digital Attendance is not enabled yet — it activates after a pilot and owner approval. Dynamic QR and QR ID card attendance remain active.' });
  return false;
}
const daKeyFingerprint = (pem) => crypto.createHash('sha256').update(String(pem || '')).digest('hex').slice(0, 16);
const daDeviceView = (dev) => dev && ({
  id: dev.id, studentId: dev.studentId, studentName: dev.studentName || '', collegeRoll: dev.collegeRoll || '',
  platform: dev.platform, label: dev.label || '', status: dev.status, primary: dev.primary === true,
  keyFingerprint: daKeyFingerprint(dev.publicKeyPem), appVersion: dev.appVersion || '',
  attestationTier: dev.attestationTier || 'Limited Trust',
  registeredAt: dev.registeredAt, lastAuthenticatedAt: dev.lastAuthenticatedAt || null,
  revokedAt: dev.revokedAt || null, revocationReason: dev.revocationReason || '',
});
const daActiveDevice = (studentId) => daData().studentDevices.find((x) => x.studentId === studentId && x.primary && (x.status === 'Active' || x.status === 'Limited Trust')) || null;
async function daSecurityEvent(req, type, fields = {}) {
  const d = daData();
  d.counters.deviceSecurityEvent = (d.counters.deviceSecurityEvent || 0) + 1;
  d.deviceSecurityEvents.push({ id: `DSE-${d.counters.deviceSecurityEvent}`, type, at: new Date().toISOString(), actorRole: req && req.actor ? req.actor.role : '', actorId: req && req.actor ? req.actor.id : '', ...fields });
  if (d.deviceSecurityEvents.length > 5000) d.deviceSecurityEvents = d.deviceSecurityEvents.slice(-5000);
  await addAudit({ type: `digital-attendance-${type}`, ...(req && req.actor ? auditActor(req) : { actorRole: 'system', actorId: '', actorName: '' }), studentId: fields.studentId || '', studentName: fields.studentName || '', collegeRoll: fields.collegeRoll || '', reason: fields.reason || type });
}

/* Proxy alert (owner): bound-mobile misuse -> teacher + Admin/HOD
   notification with student name/roll, bound student, time, reason.
   Throttled 10 min per student+code+bound student (no spam, no
   false alert on normal login/register/check-in). Audit via
   daSecurityEvent type proxy-alert. */
async function daProxyAlert(req, { student, boundDevice = null, code, reason, lecture = null }) {
  try {
    if (!student) return;
    const boundStudent = boundDevice ? (db().students || []).find((x) => x.id === boundDevice.studentId) : null;
    const boundName = boundStudent ? boundStudent.name : (boundDevice ? boundDevice.studentName || '' : '');
    const boundRoll = boundStudent ? boundStudent.collegeRoll : (boundDevice ? boundDevice.collegeRoll || '' : '');
    const key = `${student.id}:${code}:${boundDevice ? boundDevice.studentId : ''}`;
    const d = daData();
    const recent = (d.deviceSecurityEvents || []).some((e) => e.type === 'proxy-alert' && e.proxyKey === key
      && Date.now() - Date.parse(e.at) < 10 * 60 * 1000);
    const timePk = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
    const message = `Proxy alert: ${student.name} (${student.collegeRoll}) ${reason}`
      + (boundName ? ` Mobile is bound to ${boundName} (${boundRoll}).` : '')
      + (lecture ? ` Lecture: ${lecture.subject} (${lecture.date}).` : '')
      + ` Time: ${timePk} PKT. Attendance was refused.`;
    await daSecurityEvent(req, 'proxy-alert', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      deviceId: boundDevice ? boundDevice.id : '', lectureId: lecture ? lecture.id : '', proxyKey: key, proxyCode: code,
      boundStudentName: boundName, boundCollegeRoll: boundRoll, reason: message });
    if (recent) return;
    const payload = { type: 'proxy-alert', title: `Proxy alert — ${student.name}`, message, relatedId: boundDevice ? boundDevice.id : student.id };
    notifyAdmins(payload);
    await notifyAssignedTeachers(student, payload);
    if (lecture && lecture.teacherId) {
      const already = notificationsList().some((n) => n.type === 'proxy-alert' && n.userId === lecture.teacherId && n.message === message);
      if (!already) notify({ ...payload, userId: lecture.teacherId, userRole: 'teacher' });
    }
    store.persist();
  } catch (e) { console.error('proxy alert failed', e && e.message); }
}

/* Parse an ECDSA P-256 / Ed25519 public key (PEM or base64 SPKI DER).
   Returns { pem, keyObject } or null. Private keys never reach us. */
function daParsePublicKey(input) {
  const raw = String(input || '').trim();
  if (!raw || raw.length > 4096) return null;
  try {
    const keyObject = raw.includes('BEGIN PUBLIC KEY')
      ? crypto.createPublicKey(raw)
      : crypto.createPublicKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'spki' });
    if (!['ec', 'ed25519'].includes(keyObject.asymmetricKeyType)) return null;
    if (keyObject.asymmetricKeyType === 'ec' && (keyObject.asymmetricKeyDetails && keyObject.asymmetricKeyDetails.namedCurve) !== 'prime256v1') return null;
    return { pem: keyObject.export({ type: 'spki', format: 'pem' }), keyObject };
  } catch { return null; }
}
function daVerifySignature(publicKeyPem, message, signatureB64) {
  try {
    const keyObject = crypto.createPublicKey(publicKeyPem);
    const sig = Buffer.from(String(signatureB64 || ''), 'base64');
    if (!sig.length || sig.length > 512) return false;
    if (keyObject.asymmetricKeyType === 'ed25519') return crypto.verify(null, Buffer.from(message), keyObject, sig);
    return crypto.verify('sha256', Buffer.from(message), { key: keyObject, dsaEncoding: 'der' }, sig);
  } catch { return false; }
}
const daChallengeMessage = (c) => `rollsync-digital-checkin:v1:${c.id}:${c.studentId}:${c.deviceId}:${c.lectureId}:${c.sessionId}:${c.nonce}:${c.expiresAt}`;
/* Phase B: the check-in signature binds the submitted location.
   The device signs challengeMessage + ':loc:' + SHA-256(canonical
   location), so a signed challenge cannot be paired with a
   different (spoofed/swapped) fix by anyone relaying it, and a
   no-location check-in is explicitly signed as such. Canonical
   form is shared verbatim with the client (DigitalAttendance.jsx):
   loc:v1:<lat 7dp>:<lng 7dp>:<accuracy 1dp>:<capturedAt>:<mock 0/1>
   or loc:v1:none. The digest is verified, never stored with coords. */
function daCanonicalLocation(location) {
  if (!location || !Number.isFinite(Number(location.latitude)) || !Number.isFinite(Number(location.longitude))) return 'loc:v1:none';
  const acc = Number.isFinite(Number(location.accuracyM)) ? Number(location.accuracyM).toFixed(1) : 'nan';
  return `loc:v1:${Number(location.latitude).toFixed(7)}:${Number(location.longitude).toFixed(7)}:${acc}:${String(location.capturedAt || '')}:${location.mock === true ? 1 : 0}`;
}
const daLocationDigest = (location) => crypto.createHash('sha256').update(daCanonicalLocation(location)).digest('hex');
const daCheckInMessage = (challenge, location) => `${daChallengeMessage(challenge)}:loc:${daLocationDigest(location)}`;
/* Phase B duplicate/concurrent check-in guard (app level): one
   in-flight check-in per student per instance, serialised, so two
   simultaneous submissions (double-tap, retry storm, two tabs)
   cannot both pass the idempotency/decision checks. Cross-instance
   DB uniqueness needs the collections migration in
   migrationPlan.js — owner approval pending, not run here. The
   official attendance record already has a DB unique index on
   (lectureId, studentId) in records.js. */
const daCheckInLocks = new Map();
function daWithCheckInLock(studentId, fn) {
  const prev = daCheckInLocks.get(studentId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  daCheckInLocks.set(studentId, tail);
  tail.then(() => { if (daCheckInLocks.get(studentId) === tail) daCheckInLocks.delete(studentId); });
  return run;
}

/* ---- Status (any signed-in role; honest flag state) ---- */
app.get('/api/digital-attendance/status', ah(async (req, res) => {
  if (!req.actor) return res.status(401).json({ ok: false, error: 'Login required.' });
  const out = {
    ok: true, digitalAttendanceEnabled: daEnabled(), automaticAttendance: daEnabled(), centreSource: 'teacher-location', radiusM: 10, radiusOptions: DA_RADIUS_OPTIONS,
    dynamicQrActive: dqEnabled(), qrCardsActive: true,
    attestation: { playIntegrityConfigured: attestation.playIntegrityConfigured(), appAttestConfigured: attestation.appAttestConfigured(),
      status: (attestation.playIntegrityConfigured() || attestation.appAttestConfigured()) ? 'configured-unverified' : 'not-configured',
      note: 'Play Integrity / App Attest are not configured yet — devices are Limited Trust and attestation is never claimed as proof of presence.' },
    settings: daSettings(),
    note: 'Verified Digital Attendance verifies the student account and registered device. It does not by itself prove physical classroom presence.',
  };
  if (req.actor.role === 'student') {
    const dev = daActiveDevice(req.actor.id);
    out.myDevice = dev ? daDeviceView(dev) : null;
    out.myDevices = daData().studentDevices.filter((x) => x.studentId === req.actor.id).map(daDeviceView);
  }
  res.json(out);
}));

/* ---- Device registration (student, own account only) ----
   First device: becomes Active primary after key validation.
   Replacement while a primary exists: NOT automatic — creates a
   recovery request for Admin/HOD review (spec §6/§17); the old
   device is revoked only when the replacement is approved. */
/* Atomic one-active enforcement (app level): registrations are
   serialised so two concurrent requests cannot both pass the
   same-key / existing-primary checks. */
let daRegisterChain = Promise.resolve();
function daRegisterLock(req, res, next) {
  let release;
  const mine = new Promise((r) => { release = r; });
  const prev = daRegisterChain;
  daRegisterChain = prev.then(() => mine);
  prev.then(() => { res.once('finish', release); res.once('close', release); next(); });
}
app.post('/api/digital-attendance/devices/register', daRegisterLock, ah(async (req, res) => {
  invalidateDataView();
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can register his attendance device.' });
  const student = req.actor.record;
  if (!isActive(student)) return res.status(400).json({ ok: false, error: 'Your student account is deactivated.' });
  const b = req.body || {};
  const platform = ['android', 'ios', 'web'].includes(String(b.platform || '').toLowerCase()) ? String(b.platform).toLowerCase() : null;
  if (!platform) return res.status(400).json({ ok: false, error: 'Platform must be android, ios or web.' });
  const parsed = daParsePublicKey(b.publicKey);
  if (!parsed) return res.status(400).json({ ok: false, error: 'A valid ECDSA P-256 or Ed25519 public key is required (PEM or base64 SPKI).' });
  /* Registration challenge: the Student app must prove it holds
     the private key by signing the registration message. Legacy
     header-less callers (tests) are unchanged. */
  if (cookieAuth.appKind(req) === 'student') {
    const msg = `rollsync-device-register:v1:${String(b.publicKey).trim()}`;
    if (!daVerifySignature(parsed.pem, msg, b.signature)) {
      return res.status(403).json({ ok: false, code: 'DEVICE_SIGNATURE_INVALID', error: 'This mobile could not prove it holds its device key — reopen the Student app and try again.' });
    }
  }
  const d = daData();
  const sameKey = d.studentDevices.find((x) => x.publicKeyPem === parsed.pem && x.status !== 'Revoked');
  if (sameKey && sameKey.studentId !== student.id) {
    await daProxyAlert(req, { student, boundDevice: sameKey, code: 'DEVICE_BOUND_OTHER_STUDENT', reason: 'tried to log in / register on another student\'s bound mobile.' });
    return res.status(409).json({ ok: false, code: 'DEVICE_BOUND_OTHER_STUDENT', error: 'This mobile is already bound to another student — one mobile can be used by only one student for attendance. Use your own registered mobile, or ask Admin/HOD for an approved device replacement.' });
  }
  if (sameKey) return res.json({ ok: true, device: daDeviceView(sameKey), alreadyRegistered: true });
  const existing = daActiveDevice(student.id);
  d.counters.studentDevice = (d.counters.studentDevice || 0) + 1;
  const dev = {
    id: `SDV-${d.counters.studentDevice}`, studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
    platform, label: String(b.label || '').slice(0, 80), publicKeyPem: parsed.pem,
    status: existing ? 'Pending' : 'Active', primary: !existing,
    appVersion: String(b.appVersion || '').slice(0, 40), attestationTier: 'Limited Trust',
    registeredAt: new Date().toISOString(), lastAuthenticatedAt: null, revokedAt: null, revocationReason: '',
  };
  d.studentDevices.push(dev);
  if (existing) {
    d.counters.deviceRecovery = (d.counters.deviceRecovery || 0) + 1;
    const recovery = {
      id: `DRR-${d.counters.deviceRecovery}`, studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      oldDeviceId: existing.id, newDeviceId: dev.id, reason: String(b.reason || 'New device registration').slice(0, 300),
      status: 'Pending', requestedAt: new Date().toISOString(), reviewedBy: '', reviewedAt: null, reviewComment: '',
    };
    d.deviceRecoveryRequests.push(recovery);
    await daSecurityEvent(req, 'device-replacement-requested', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: dev.id, reason: `Device replacement requested for ${student.name} (${student.collegeRoll}) — pending Admin/HOD review; current device stays active.` });
    await notifyAssignedTeachers(student, { type: 'device-replacement', title: 'Device replacement requested', message: `${student.name} (${student.collegeRoll}) requested a new attendance device. Approve or reject it from your Dashboard / My Classes.`, relatedId: recovery.id });
    notifyStudent(student, { type: 'device-replacement', title: 'Device replacement requested', message: 'A new attendance device was requested for your account. It becomes active only after review; your current device stays active until then.', relatedId: recovery.id });
    store.persist();
    return res.status(202).json({ ok: true, device: daDeviceView(dev), recoveryRequest: recovery, pendingReview: true, message: 'New device recorded as Pending — an Admin/HOD must approve the replacement before it can mark attendance.' });
  }
  await daSecurityEvent(req, 'device-registered', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: dev.id, reason: `Attendance device registered for ${student.name} (${student.collegeRoll}) on ${platform}.` });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, device: daDeviceView(dev) });
}));

/* Student revokes own device; Admin/HOD revokes any (reason kept). */
app.post('/api/digital-attendance/devices/:id/revoke', ah(async (req, res) => {
  invalidateDataView();
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  const dev = daData().studentDevices.find((x) => x.id === String(req.params.id || ''));
  if (!dev) return res.status(404).json({ ok: false, error: 'Device not found.' });
  const ownStudent = req.actor && req.actor.role === 'student' && req.actor.id === dev.studentId;
  if (!ownStudent && !requireAdmin(req, res)) return;
  if (dev.status === 'Revoked') return res.json({ ok: true, device: daDeviceView(dev), alreadyRevoked: true });
  dev.status = 'Revoked'; dev.primary = false; dev.revokedAt = new Date().toISOString();
  dev.revocationReason = String((req.body || {}).reason || 'Revoked').slice(0, 300);
  await daSecurityEvent(req, 'device-revoked', { studentId: dev.studentId, studentName: dev.studentName, collegeRoll: dev.collegeRoll, deviceId: dev.id, reason: `Attendance device ${dev.id} revoked for ${dev.studentName} (${dev.collegeRoll}): ${dev.revocationReason}` });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, device: daDeviceView(dev) });
}));

/* Admin/HOD device control: suspend / re-activate a bound device.
   Suspended or revoked devices can never check in. */
app.post('/api/digital-attendance/devices/:id/:action(suspend|activate)', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const dev = daData().studentDevices.find((x) => x.id === String(req.params.id || ''));
  if (!dev) return res.status(404).json({ ok: false, error: 'Device not found.' });
  const action = req.params.action;
  if (action === 'suspend') {
    if (dev.status === 'Revoked') return res.status(409).json({ ok: false, error: 'This device is revoked and cannot be suspended.' });
    dev.status = 'Suspended';
  } else {
    if (dev.status === 'Revoked') return res.status(409).json({ ok: false, error: 'A revoked device cannot be re-activated — the student must register again with Admin/HOD approval.' });
    if (dev.primary && daData().studentDevices.some((x) => x.id !== dev.id && x.studentId === dev.studentId && x.primary && (x.status === 'Active' || x.status === 'Limited Trust')))
      return res.status(409).json({ ok: false, error: 'Another primary device is already active for this student.' });
    dev.status = dev.primary ? 'Active' : 'Pending';
  }
  await daSecurityEvent(req, `device-${action === 'suspend' ? 'suspended' : 'activated'}`, { studentId: dev.studentId, studentName: dev.studentName, collegeRoll: dev.collegeRoll, deviceId: dev.id, reason: `Attendance device ${dev.id} ${action === 'suspend' ? 'suspended' : 're-activated'} for ${dev.studentName} (${dev.collegeRoll}) by Admin/HOD.` });
  const student = db().students.find((x) => x.id === dev.studentId);
  if (student) notifyStudent(student, { type: 'device-control', title: action === 'suspend' ? 'Attendance device suspended' : 'Attendance device re-activated',
    message: action === 'suspend' ? 'Your registered attendance device was suspended by Admin/HOD and cannot check in. Contact the Admin/HOD office.' : 'Your registered attendance device is active again.', relatedId: dev.id });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, device: daDeviceView(dev) });
}));

/* Admin/HOD: device dashboard + recovery review. */
app.get('/api/digital-attendance/devices', ah(async (req, res) => {
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  if (!requireAdmin(req, res)) return;
  const d = daData();
  const counts = DA_DEVICE_STATUSES.reduce((acc, s) => ({ ...acc, [s]: d.studentDevices.filter((x) => x.status === s).length }), {});
  res.json({
    ok: true, counts, total: d.studentDevices.length,
    devices: d.studentDevices.slice(-500).reverse().map(daDeviceView),
    recoveryRequests: d.deviceRecoveryRequests.slice(-200).reverse().map((r) => ({ ...r, oldDevice: daDeviceView(d.studentDevices.find((x) => x.id === r.oldDeviceId)), newDevice: daDeviceView(d.studentDevices.find((x) => x.id === r.newDeviceId)) })),
    securityEvents: d.deviceSecurityEvents.slice(-100).reverse(),
    proxyAlerts: d.deviceSecurityEvents.filter((e) => e.type === 'proxy-alert').slice(-50).reverse(),
    decisions: DA_DECISIONS.reduce((acc, s) => ({ ...acc, [s]: d.attendanceDecisions.filter((x) => x.status === s).length }), {}),
  });
}));

/* Student Security & Devices (owner 2026-12-19): own devices,
   replacement/lost requests and security activity. A request never
   activates a second device — Admin/HOD approval does that. */
app.get('/api/digital-attendance/my-device', ah(async (req, res) => {
  if (!req.actor || req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Students only.' });
  const d = daData();
  res.json({ ok: true,
    devices: d.studentDevices.filter((x) => x.studentId === req.actor.id).slice().reverse().map(daDeviceView),
    activeDevice: daDeviceView(daActiveDevice(req.actor.id)),
    replacementRequests: d.deviceRecoveryRequests.filter((x) => x.studentId === req.actor.id).slice().reverse(),
    securityActivity: d.deviceSecurityEvents.filter((x) => x.studentId === req.actor.id).slice(-30).reverse()
      .map((x) => ({ id: x.id, type: x.type, at: x.at, reason: x.reason || '' })) });
}));
app.post('/api/digital-attendance/my-device/request', ah(async (req, res) => {
  invalidateDataView();
  if (!req.actor || req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Students only.' });
  const student = req.actor.record;
  const kind = String((req.body || {}).kind || 'replacement').toLowerCase();
  if (!['replacement', 'lost'].includes(kind)) return res.status(400).json({ ok: false, error: 'Request kind must be replacement or lost.' });
  const category = ['Lost', 'Stolen', 'Damaged', 'New Mobile', 'Factory Reset', 'Other'].includes(String((req.body || {}).category || ''))
    ? String(req.body.category) : (kind === 'lost' ? 'Lost' : 'Other');
  const explanation = String((req.body || {}).explanation || '').trim().slice(0, 500);
  if (explanation.length < 5) return res.status(400).json({ ok: false, error: 'Please write a short explanation for Admin/HOD review.' });
  const d = daData();
  if (d.deviceRecoveryRequests.some((x) => x.studentId === student.id && x.status === 'Pending' && x.requestKind === kind))
    return res.status(409).json({ ok: false, error: 'You already have a pending request of this type — Admin/HOD review is in progress.' });
  const active = daActiveDevice(student.id);
  const pendingDev = d.studentDevices.find((x) => x.studentId === student.id && x.status === 'Pending');
  d.counters.deviceRecovery = (d.counters.deviceRecovery || 0) + 1;
  const recovery = { id: `DRR-${d.counters.deviceRecovery}`, studentId: student.id, studentName: student.name,
    collegeRoll: student.collegeRoll, oldDeviceId: active ? active.id : null,
    newDeviceId: pendingDev ? pendingDev.id : null, requestKind: kind, category,
    reason: `${category}: ${explanation}`, status: 'Pending', requestedAt: new Date().toISOString(),
    reviewedBy: '', reviewedAt: null, reviewComment: '' };
  d.deviceRecoveryRequests.push(recovery);
  await daSecurityEvent(req, kind === 'lost' ? 'device-lost-reported' : 'device-replacement-requested',
    { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: active ? active.id : '',
      reason: `${kind === 'lost' ? 'Lost device reported' : 'Device replacement requested'} by ${student.name} (${student.collegeRoll}) — ${category}. Pending Admin/HOD review.` });
  notifyAdmins({ type: 'device-replacement', title: kind === 'lost' ? 'Lost device reported' : 'Device replacement requested',
    message: `${student.name} (${student.collegeRoll}) ${kind === 'lost' ? 'reported his attendance device lost' : 'requested a device replacement'} (${category}). Review it in Digital Check-in & Devices.`,
    relatedId: recovery.id });
  store.persist();
  res.status(202).json({ ok: true, request: recovery,
    message: kind === 'lost'
      ? 'Lost device reported to Admin/HOD. It stays bound until Admin/HOD revokes/replaces it — contact the office if urgent.'
      : 'Replacement request sent. Log in on the new mobile so it is recorded as Pending; it becomes active only after Admin/HOD approval.' });
}));


/* Owner 2026-12-19: assigned teacher may approve/reject new-device
   replacement for students in own assigned classes only; Admin/HOD all. */
async function canReviewDeviceRequest(req, student) {
  if (req.actor && req.actor.role === 'admin') return true;
  if (!req.actor || req.actor.role !== 'teacher' || !student) return false;
  return studentScopeAssigned(req.actor.record, student, await loadTeachingAssignments());
}
app.get('/api/digital-attendance/device-requests', ah(async (req, res) => {
  if (!req.actor || !['admin','teacher'].includes(req.actor.role)) return res.status(403).json({ ok:false, error:'Forbidden.' });
  const d = daData();
  const tas = req.actor.role === 'teacher' ? await loadTeachingAssignments() : [];
  const inScope = (studentId) => {
    if (req.actor.role === 'admin') return true;
    const st = db().students.find((x) => x.id === studentId);
    return !!st && studentScopeAssigned(req.actor.record, st, tas);
  };
  const pendingDevices = d.studentDevices.filter((x) => x.status === 'Pending' && inScope(x.studentId)).map(daDeviceView);
  const requests = d.deviceRecoveryRequests.filter((r) => r.status === 'Pending' && inScope(r.studentId));
  res.json({ ok:true, pendingDevices, requests });
}));

/* Admin/HOD: approve/reject a Pending replacement device directly
   (covers Pending devices whose recovery request is missing). Atomic:
   old primary revoked + new device Active primary in one save. */
app.post('/api/digital-attendance/devices/:id/replacement/:action', ah(async (req, res) => {
  invalidateDataView();
  const action = String(req.params.action || '');
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ ok: false, error: 'Action must be approve or reject.' });
  const d = daData();
  const newDev = d.studentDevices.find((x) => x.id === String(req.params.id || ''));
  if (!newDev) return res.status(404).json({ ok: false, error: 'Device not found.' });
  if (newDev.status !== 'Pending') return res.status(409).json({ ok: false, error: `This device is ${newDev.status}, not Pending.` });
  if (!(await canReviewDeviceRequest(req, db().students.find((x) => x.id === newDev.studentId)))) return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes — only the assigned teacher, Admin or HOD can approve this device.' });
  let recovery = d.deviceRecoveryRequests.find((r) => r.newDeviceId === newDev.id && r.status === 'Pending');
  if (!recovery) {
    d.counters.deviceRecovery = (d.counters.deviceRecovery || 0) + 1;
    recovery = { id: `DRR-${d.counters.deviceRecovery}`, studentId: newDev.studentId, studentName: newDev.studentName, collegeRoll: newDev.collegeRoll, oldDeviceId: (daActiveDevice(newDev.studentId) || {}).id || null, newDeviceId: newDev.id, reason: 'Pending device reviewed by Admin/HOD', status: 'Pending', requestedAt: newDev.registeredAt || new Date().toISOString(), reviewedBy: '', reviewedAt: null, reviewComment: '' };
    d.deviceRecoveryRequests.push(recovery);
  }
  recovery.status = action === 'approve' ? 'Approved' : 'Rejected';
  recovery.reviewedBy = req.actor.id; recovery.reviewedAt = new Date().toISOString();
  const oldDev = d.studentDevices.find((x) => x.id === recovery.oldDeviceId) || daActiveDevice(newDev.studentId);
  if (action === 'approve') {
    if (oldDev && oldDev.id !== newDev.id && oldDev.status !== 'Revoked') { oldDev.status = 'Revoked'; oldDev.primary = false; oldDev.revokedAt = new Date().toISOString(); oldDev.revocationReason = 'Replaced after approved device replacement'; }
    newDev.status = 'Active'; newDev.primary = true;
  } else { newDev.status = 'Revoked'; newDev.primary = false; newDev.revokedAt = new Date().toISOString(); newDev.revocationReason = 'Replacement request rejected'; }
  await daSecurityEvent(req, `device-recovery-${action}d`, { studentId: newDev.studentId, studentName: newDev.studentName, collegeRoll: newDev.collegeRoll, deviceId: newDev.id, reason: `Device replacement ${recovery.status.toLowerCase()} for ${newDev.studentName} (${newDev.collegeRoll}).` });
  const student = db().students.find((x) => x.id === newDev.studentId);
  if (student) notifyStudent(student, { type: 'device-recovery', title: `Device replacement ${recovery.status}`, message: action === 'approve' ? 'Your new attendance device is now active. The old device can no longer mark attendance.' : 'Your device replacement request was rejected. Your current device stays active.', relatedId: recovery.id });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, recoveryRequest: recovery, device: daDeviceView(newDev) });
}));
app.post('/api/digital-attendance/recovery/:id/:action', ah(async (req, res) => {
  invalidateDataView();
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  const action = String(req.params.action || '');
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ ok: false, error: 'Action must be approve or reject.' });
  const d = daData();
  const recovery = d.deviceRecoveryRequests.find((x) => x.id === String(req.params.id || ''));
  if (!recovery) return res.status(404).json({ ok: false, error: 'Recovery request not found.' });
  if (recovery.status !== 'Pending') return res.status(409).json({ ok: false, error: `This request is already ${recovery.status}.` });
  if (!(await canReviewDeviceRequest(req, db().students.find((x) => x.id === recovery.studentId)))) return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes — only the assigned teacher, Admin or HOD can approve this device.' });
  recovery.status = action === 'approve' ? 'Approved' : 'Rejected';
  recovery.reviewedBy = req.actor.id; recovery.reviewedAt = new Date().toISOString();
  recovery.reviewComment = String((req.body || {}).comment || '').slice(0, 300);
  const newDev = d.studentDevices.find((x) => x.id === recovery.newDeviceId);
  const oldDev = d.studentDevices.find((x) => x.id === recovery.oldDeviceId);
  if (action === 'approve') {
    if (oldDev && oldDev.status !== 'Revoked') { oldDev.status = 'Revoked'; oldDev.primary = false; oldDev.revokedAt = new Date().toISOString(); oldDev.revocationReason = 'Replaced after approved recovery'; }
    if (newDev) { newDev.status = 'Active'; newDev.primary = true; }
  } else if (newDev && newDev.status === 'Pending') {
    newDev.status = 'Revoked'; newDev.primary = false; newDev.revokedAt = new Date().toISOString(); newDev.revocationReason = 'Replacement request rejected';
  }
  await daSecurityEvent(req, `device-recovery-${action}d`, { studentId: recovery.studentId, studentName: recovery.studentName, collegeRoll: recovery.collegeRoll, deviceId: recovery.newDeviceId, reason: `Device recovery ${recovery.status.toLowerCase()} for ${recovery.studentName} (${recovery.collegeRoll}).` });
  const student = db().students.find((s) => s.id === recovery.studentId);
  if (student) notifyStudent(student, { type: 'device-recovery', title: `Device replacement ${recovery.status}`, message: action === 'approve' ? 'Your new attendance device is now active. The old device can no longer mark attendance.' : 'Your device replacement request was rejected. Your current device stays active.', relatedId: recovery.id });
  store.persist();
  if (!(await flushMutation(res))) return;
  res.json({ ok: true, recoveryRequest: recovery, device: newDev ? daDeviceView(newDev) : null });
}));


/* ---- GPS classroom geofence (owner addendum) ----
   Admin-configured classroom coordinates; the student app reads
   FOREGROUND location only at check-in (no background tracking).
   Server computes geodesic (haversine) distance. Owner policy
   (practical indoor, 2026-12-17): usable accuracy <= 150 m,
   fix age <= 30 s, distance within radius + capped allowance,
   against the teacher-location centre (primary) or the fence bound to the
   lecture's unique classroom ID. No fence / ambiguous fence /
   missing, stale or poor fix = Pending, never Verified.
   Mock-location / impossible movement flags go to Under Review.
   Minimal retention: decisions store distance + accuracy + result
   only; raw student coordinates are never stored anywhere (the
   movement check keeps only the previous classroom centre id +
   time). Honest limitation: GPS indoors is imprecise
   and spoofable on some devices — evidence, not proof of presence.
   Same feature flag: OFF until real-device classroom testing. */
const DA_GEO_SOURCES = ['gps-capture', 'manual-map-pin'];
const DA_GEO_VERIFICATION = ['Pending Verification', 'Configured', 'Admin Verified', 'Inactive'];
const daGeofenceView = (g) => g && ({
  id: g.id, name: g.name, building: g.building || '', buildingId: g.buildingId || '',
  floor: g.floor || '', room: g.room || '', roomNumber: g.roomNumber || g.room || '', roomId: g.roomId || null,
  latitude: g.latitude, longitude: g.longitude, radiusM: g.radiusM,
  accuracyM: g.accuracyM ?? null,
  /* Honest source label: a manually placed pin is never called
     GPS-verified. */
  source: g.source || 'manual-map-pin',
  sourceLabel: (g.source === 'gps-capture') ? 'GPS capture at classroom centre' : 'Admin Verified Manual Map Pin',
  verificationStatus: g.status === 'Inactive' ? 'Inactive' : (g.verificationStatus || 'Configured'),
  configuredBy: g.configuredBy || g.createdBy || '', verifiedBy: g.verifiedBy || '',
  department: g.department || '', policy: g.policy, status: g.status,
  history: Array.isArray(g.history) ? g.history.slice(-20) : [],
  createdAt: g.createdAt, updatedAt: g.updatedAt || null,
});
function daGeofenceHistory(fence, actorId, action, reason) {
  if (!Array.isArray(fence.history)) fence.history = [];
  fence.history.push({ at: new Date().toISOString(), by: actorId || '', action, reason: String(reason || '').slice(0, 300) });
  if (fence.history.length > 50) fence.history = fence.history.slice(-50);
}
function daHaversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000; const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(lat2 - lat1); const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
/* Phase B audit — classroom matching is by UNIQUE CLASSROOM ID
   only (lecture.roomId, or the classroom the teacher bound when
   starting the session). The old room-NAME match and the
   department fallback are removed: a department-wide fence could
   "verify" a student in the wrong room, and a shared room label
   picked whichever fence came first. No ID, no fence, or several
   active fences for one classroom = not configured / ambiguous,
   and the decision fails closed to Pending — never Verified. */
function daClassroomIdFor(lecture, session) {
  return (session && (session.classroomId || session.roomId)) || (lecture && lecture.roomId) || null;
}
/* Hall upgrade (owner 2026-12-17): teacher-selectable radius at
   lecture start / location update. 10 m = normal classroom
   (default); 20/30/50 m = large room / hall / big hall with
   100-200 students. Whitelist only — a teacher cannot set an
   arbitrary huge radius. Backend enforces D+A <= chosen radius. */
const DA_RADIUS_OPTIONS = [10, 20, 30, 50];
function daParseRadius(v, current) {
  if (v === undefined || v === null || v === '') return { radiusM: DA_RADIUS_OPTIONS.includes(Number(current)) ? Number(current) : 10 };
  const n = Number(v);
  if (!DA_RADIUS_OPTIONS.includes(n)) return { error: `Radius must be one of ${DA_RADIUS_OPTIONS.join(', ')} metres (10 = classroom, 20 = large room, 30 = hall, 50 = big hall).` };
  return { radiusM: n };
}
const daSessionRadius = (session) => (DA_RADIUS_OPTIONS.includes(Number(session && session.radiusM)) ? Number(session.radiusM) : 10);
function daGeofenceForLecture(lecture, session) {
  /* Owner change: the 10 m radius is created from the TEACHER's
     foreground location when the lecture starts. That session
     centre is the primary geofence; a pre-configured classroom
     centre is fallback only (teacher location unavailable/poor). */
  const tc = session && session.geofenceCentre;
  if (tc && Number.isFinite(tc.latitude) && Number.isFinite(tc.longitude)) {
    return { classroomId: daClassroomIdFor(lecture, session), source: 'teacher-location',
      fence: { id: `teacher-centre:${session.id}`, name: 'Teacher location (lecture start)', room: session.room || (lecture && lecture.room) || null,
        roomId: daClassroomIdFor(lecture, session), latitude: tc.latitude, longitude: tc.longitude,
        radiusM: daSessionRadius(session), accuracyM: Number(tc.accuracyM) || 0, policy: 'required', status: 'Active', source: 'teacher-location' } };
  }
  const classroomId = daClassroomIdFor(lecture, session);
  if (!classroomId) return { fence: null, classroomId: null };
  const active = daData().classroomGeofences.filter((g) => g.status === 'Active' && g.roomId === classroomId);
  if (active.length > 1) return { fence: null, classroomId, ambiguous: active.map((g) => g.id) };
  if (active.length === 1) return { fence: active[0], classroomId, source: 'classroom-fallback' };
  /* Academic Setup classroom centre pin, matched by the same ID. */
  const room = academicList('rooms').find((r) => r.id === classroomId && r.active !== false
    && Number.isFinite(r.latitude) && Number.isFinite(r.longitude));
  if (room) {
    return { classroomId, source: 'classroom-fallback', fence: { id: room.id, name: room.name, room: room.name, roomId: room.id,
      latitude: room.latitude, longitude: room.longitude, radiusM: (session && session.radiusM) ? daSessionRadius(session) : (room.radiusM || 10), policy: 'required', status: 'Active' } };
  }
  return { fence: null, classroomId };
}
function daFenceCentreById(id) {
  if (!id) return null;
  const g = daData().classroomGeofences.find((x) => x.id === id);
  if (g && Number.isFinite(g.latitude) && Number.isFinite(g.longitude)) return { latitude: g.latitude, longitude: g.longitude };
  const room = academicList('rooms').find((r) => r.id === id);
  if (room && Number.isFinite(room.latitude) && Number.isFinite(room.longitude)) return { latitude: room.latitude, longitude: room.longitude };
  return null;
}
/* Evaluate one foreground fix against the owner GPS policy:
   Verified ('inside') iff a unique classroom fence exists AND the
   fix is fresh (<= 30 s), accuracy usable (<= 150 m) and
   distance within radius + capped indoor allowance. Everything else — no fence,
   ambiguous fence, missing/invalid/stale fix, poor accuracy,
   boundary overlap — is Pending (or Outside/Review where the fix
   positively proves it). There is no path from "not configured"
   to Verified. */
function daEvaluateGeofence(lecture, dev, location, session) {
  const settings = daSettings().geofence;
  const { fence, classroomId, ambiguous } = daGeofenceForLecture(lecture, session);
  if (ambiguous) return { result: 'ambiguous', classroomId, reason: `Several active geofences are configured for this classroom (${ambiguous.join(', ')}) — Pending until the Admin/HOD keeps exactly one.` };
  if (!fence) return { result: 'not-configured', classroomId, source: 'none', reason: (session && session.centreReason)
    ? `${session.centreReason} No classroom-centre fallback is configured either — Pending. Ask your teacher to retry/update the lecture location.`
    : 'Teacher lecture location was not captured and no classroom-centre fallback is configured — Pending. Ask your teacher to update the lecture location.' };
  const base = { geofenceId: fence.id, classroomId, radiusM: fence.radiusM, source: fence.source || 'classroom-fallback' };
  if (!location || !Number.isFinite(Number(location.latitude)) || !Number.isFinite(Number(location.longitude)))
    return { ...base, result: 'missing', reason: 'Location was not provided at check-in — Pending.' };
  const lat = Number(location.latitude); const lng = Number(location.longitude);
  const accuracyM = Number(location.accuracyM);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180 || !Number.isFinite(accuracyM) || accuracyM < 0)
    return { ...base, result: 'inconclusive', reason: 'Location fix was invalid — Pending.' };
  const capturedAt = Date.parse(location.capturedAt || '');
  if (!Number.isFinite(capturedAt) || Date.now() - capturedAt > settings.maxFixAgeSeconds * 1000 || capturedAt - Date.now() > 60000)
    return { ...base, result: 'stale', accuracyM: Math.round(accuracyM), reason: `Location fix is stale (older than ${settings.maxFixAgeSeconds} s) — a fresh foreground location is required. Pending.` };
  const distanceM = Math.round(daHaversineM(lat, lng, fence.latitude, fence.longitude));
  const out = { ...base, distanceM, accuracyM: Math.round(accuracyM) };
  if (location.mock === true)
    return { ...out, result: 'review', reason: 'Mock location flagged by the device — sent for review.' };
  /* Impossible-movement check WITHOUT storing the student fix:
     only the previous classroom centre + time are kept on the
     device record (admin-configured coordinates, not the
     student's). Centre-to-centre distance is a lower bound on
     travel, so this only flags clearly impossible jumps. */
  const last = dev && dev.lastCheckIn;
  if (last && last.geofenceId && last.geofenceId !== fence.id && !String(fence.id).startsWith('teacher-centre:')) {
    const prevCentre = daFenceCentreById(last.geofenceId);
    if (prevCentre) {
      const movedM = daHaversineM(fence.latitude, fence.longitude, prevCentre.latitude, prevCentre.longitude);
      const seconds = Math.max(1, (Date.now() - Date.parse(last.at)) / 1000);
      if (movedM / seconds > settings.maxSpeedMps && movedM > 500)
        return { ...out, result: 'review', reason: 'Impossible movement since the last check-in — sent for review.' };
    }
  }
  if (accuracyM > settings.normalAccuracyM)
    return { ...out, result: 'pending', reason: `GPS accuracy ${Math.round(accuracyM)} m is too poor to use (over ${settings.normalAccuracyM} m) — Pending. Move near a window and tap Check In again, or scan the teacher QR.` };
  /* Indoor-practical decision: allow for GPS error on both phones,
     capped so coarse accuracy cannot verify someone far away.
     Effective radius = lecture radius + capped allowances (max +40 m). */
  const allowanceM = Math.min(40, Math.min(accuracyM, 25) + Math.min(Number(fence.accuracyM) || 0, 25));
  const effectiveRadiusM = fence.radiusM + allowanceM;
  if (distanceM <= effectiveRadiusM)
    return { ...out, result: 'inside', reason: `Location-based attendance verified (${distanceM} m from the lecture centre, within the ${fence.radiusM} m radius plus indoor GPS allowance).` };
  if (distanceM - Math.min(accuracyM, 75) > effectiveRadiusM)
    return { ...out, result: 'outside', reason: `Outside Geofence (${distanceM} m from the lecture centre, radius ${fence.radiusM} m).` };
  return { ...out, result: 'pending', reason: `Location is near the boundary (${distanceM} m from centre, GPS accuracy ${Math.round(accuracyM)} m) — Pending. Tap Check In again.` };
}

app.get('/api/digital-attendance/geofences', ah(async (req, res) => {
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  if (!requireAdmin(req, res)) return;
  const fences = daData().classroomGeofences;
  const classrooms = academicList('rooms').filter((r) => r.active !== false).map((r) => {
    const activeFence = fences.find((g) => g.status === 'Active' && g.roomId === r.id) || null;
    const centreConfigured = Number.isFinite(r.latitude) && Number.isFinite(r.longitude);
    return { id: r.id, name: r.name, centreConfigured, radiusM: r.radiusM || 10,
      activeGeofenceId: activeFence ? activeFence.id : null,
      fallbackConfigured: centreConfigured || !!activeFence };
  });
  const decisions = daData().attendanceDecisions || [];
  const exceptions = decisions.filter((x) => ['Pending', 'Outside Geofence', 'Exception', 'Exception Under Review', 'Under Review'].includes(x.status));
  res.json({ ok: true, geofences: fences.map(daGeofenceView), classrooms,
    unconfiguredClassrooms: classrooms.filter((c) => !c.fallbackConfigured),
    monitoring: {
      totalClassrooms: classrooms.length,
      configuredGeofences: classrooms.filter((c) => c.fallbackConfigured).length,
      missingGeofences: classrooms.filter((c) => !c.fallbackConfigured).length,
      pendingVerification: fences.filter((g) => g.status === 'Active' && (g.verificationStatus || 'Configured') === 'Pending Verification').length,
      inactiveGeofences: fences.filter((g) => g.status === 'Inactive').length,
      gpsExceptions: exceptions.length,
      recentExceptions: exceptions.slice(-10).reverse().map((x) => ({ id: x.id, studentName: x.studentName, collegeRoll: x.collegeRoll, subject: x.subject, date: x.date, status: x.status, reason: x.geofence ? (x.geofence.reason || '') : '', decidedAt: x.decidedAt || null })),
    },
    settings: daSettings().geofence, centreSource: 'teacher-location', radiusM: 10,
    note: 'Primary centre is the teacher location at lecture start (10 m radius). Classroom centres here are fallback only.' });
}));
app.post('/api/digital-attendance/geofences', ah(async (req, res) => {
  invalidateDataView();
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const latitude = Number(b.latitude); const longitude = Number(b.longitude);
  const radiusM = b.radiusM === undefined || b.radiusM === '' ? 10 : Number(b.radiusM);
  if (!name) return res.status(400).json({ ok: false, error: 'Classroom name is required.' });
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return res.status(400).json({ ok: false, error: 'Latitude must be between -90 and 90.' });
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return res.status(400).json({ ok: false, error: 'Longitude must be between -180 and 180.' });
  if (!Number.isFinite(radiusM) || radiusM < 3 || radiusM > 500) return res.status(400).json({ ok: false, error: 'Radius must be between 3 and 500 metres (default 10).' });
  const policy = ['required', 'optional'].includes(String(b.policy || '')) ? String(b.policy) : 'required';
  /* Phase B: a fence binds to ONE classroom by unique ID. A fence
     without a classroom ID could never match honestly (the old
     name/department matching is removed), so it is refused here
     instead of silently never verifying. Legacy fences keep
     working only after an Admin binds them via PUT roomId. */
  const roomRef = resolveRoomRef({ roomId: b.roomId || b.classroomId, room: b.room });
  if (roomRef.error) return res.status(400).json({ ok: false, error: roomRef.error });
  if (!roomRef.roomId) return res.status(400).json({ ok: false, error: 'Choose the exact classroom (roomId) for this geofence — GPS matching uses the unique classroom ID, never the room name or department alone. Add the room in Academic Setup first if it is missing.' });
  const d = daData();
  const status = b.status === 'Inactive' ? 'Inactive' : 'Active';
  if (status === 'Active' && d.classroomGeofences.some((g) => g.status === 'Active' && g.roomId === roomRef.roomId)) {
    return res.status(409).json({ ok: false, error: `Classroom ${roomRef.room} already has an active geofence — deactivate or edit that one instead of creating a second (two active fences for one classroom would make every check-in ambiguous).` });
  }
  d.counters.classroomGeofence = (d.counters.classroomGeofence || 0) + 1;
  const source = DA_GEO_SOURCES.includes(String(b.source || '')) ? String(b.source) : 'manual-map-pin';
  const verificationStatus = DA_GEO_VERIFICATION.includes(String(b.verificationStatus || ''))
    ? String(b.verificationStatus) : (source === 'manual-map-pin' ? 'Admin Verified' : 'Configured');
  const fence = {
    id: `GEO-${d.counters.classroomGeofence}`, name: name.slice(0, 120),
    building: String(b.building || '').slice(0, 80), buildingId: String(b.buildingId || '').slice(0, 40),
    floor: String(b.floor || '').slice(0, 40),
    room: roomRef.room, roomNumber: String(b.roomNumber || roomRef.room || '').slice(0, 40),
    roomId: roomRef.roomId, latitude, longitude, radiusM,
    accuracyM: Number.isFinite(Number(b.accuracyM)) && b.accuracyM !== '' && b.accuracyM != null ? Math.round(Number(b.accuracyM) * 10) / 10 : null,
    source, verificationStatus,
    configuredBy: req.actor.id, verifiedBy: verificationStatus === 'Admin Verified' ? req.actor.id : '',
    department: String(b.department || '').slice(0, 120), policy,
    status, history: [],
    createdAt: new Date().toISOString(), updatedAt: null, createdBy: req.actor.id,
  };
  daGeofenceHistory(fence, req.actor.id, 'created', String(b.reason || (source === 'gps-capture' ? 'GPS capture at classroom centre' : 'Admin Verified Manual Map Pin')));
  d.classroomGeofences.push(fence);
  await addAudit({ type: 'digital-attendance-geofence-create', ...auditActor(req), reason: `Classroom geofence created: ${fence.name} (classroom ${fence.room} ${fence.roomId}, radius ${radiusM} m, policy ${policy})` });
  store.persist();
  res.json({ ok: true, geofence: daGeofenceView(fence) });
}));
app.post('/api/digital-attendance/geofences/:id/:action', ah(async (req, res) => {
  invalidateDataView();
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  if (!requireAdmin(req, res)) return;
  const action = String(req.params.action || '');
  if (!['activate', 'deactivate'].includes(action)) return res.status(400).json({ ok: false, error: 'Action must be activate or deactivate.' });
  const fence = daData().classroomGeofences.find((g) => g.id === String(req.params.id || ''));
  if (!fence) return res.status(404).json({ ok: false, error: 'Geofence not found.' });
  if (action === 'activate' && fence.roomId
    && daData().classroomGeofences.some((g) => g.id !== fence.id && g.status === 'Active' && g.roomId === fence.roomId)) {
    return res.status(409).json({ ok: false, error: 'Another active geofence already covers this classroom — deactivate that one first.' });
  }
  fence.status = action === 'activate' ? 'Active' : 'Inactive';
  if (action === 'activate' && fence.verificationStatus === 'Inactive') fence.verificationStatus = 'Configured';
  daGeofenceHistory(fence, req.actor.id, action, String((req.body || {}).reason || ''));
  fence.updatedAt = new Date().toISOString();
  await addAudit({ type: `digital-attendance-geofence-${action}`, ...auditActor(req), reason: `Classroom geofence ${fence.name} ${fence.status.toLowerCase()}.` });
  store.persist();
  res.json({ ok: true, geofence: daGeofenceView(fence) });
}));


/* ---- Lecture digital session (teacher assigned-only / Admin) ---- */
const daSessionView = (s) => s && ({
  id: s.id, lectureId: s.lectureId, date: s.date, teacherId: s.teacherId, subject: s.subject,
  status: s.status, startedAt: s.startedAt, closedAt: s.closedAt || null, scope: s.scope || {},
  classroomId: s.classroomId || null, room: s.room || null,
  /* Centre coordinates are never exposed in API views — only the
     source/status/accuracy the teacher needs to retry. */
  centreSource: s.centreSource || (s.geofenceCentre ? 'teacher-location' : 'none'),
  centreStatus: s.centreStatus || (s.geofenceCentre ? 'ready' : 'pending'),
  centreAccuracyM: s.centreAccuracyM ?? null, centreUpdatedAt: s.centreUpdatedAt || null,
  centreReason: s.centreReason || '', radiusM: daSessionRadius(s), radiusOptions: DA_RADIUS_OPTIONS, automatic: s.automatic === true,
});

/* ---- Automatic session from teacher start (owner) ----
   Teacher opens/starts the lecture -> backend creates the GPS
   session and notifies enrolled students. The student still taps
   Check In himself (owner correction — nothing marks itself on
   app open); the tap submits a fresh foreground fix and the
   backend verifies it against the 10 m radius around the
   TEACHER's location captured at lecture start. A pre-configured
   classroom centre is fallback only. */
function daValidateTeacherCentre(req, lecture, location, radiusM = 10) {
  if (!req.actor || req.actor.role !== 'teacher' || lecture.teacherId !== req.actor.id) {
    return { ok: false, code: 'NO_TEACHER_LOCATION', reason: 'Teacher lecture location was not captured (only the assigned teacher starting the lecture can set the attendance centre).' };
  }
  if (!location || !Number.isFinite(Number(location.latitude)) || !Number.isFinite(Number(location.longitude))) {
    return { ok: false, code: 'TEACHER_LOCATION_UNAVAILABLE', reason: 'Teacher location unavailable — allow foreground location permission in the classroom and retry/update the lecture location.' };
  }
  const latitude = Number(location.latitude); const longitude = Number(location.longitude);
  const accuracyM = Number(location.accuracyM);
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || !Number.isFinite(accuracyM) || accuracyM < 0) {
    return { ok: false, code: 'TEACHER_LOCATION_INVALID', reason: 'Teacher location fix was invalid — retry in the classroom with GPS on.' };
  }
  const capturedAt = Date.parse(location.capturedAt || '');
  if (!Number.isFinite(capturedAt) || Date.now() - capturedAt > 30000 || capturedAt - Date.now() > 60000) {
    return { ok: false, code: 'TEACHER_LOCATION_STALE', accuracyM: Math.round(accuracyM), reason: 'Teacher location fix is stale (older than 30 s) — retry/update the lecture location.' };
  }
  if (accuracyM > 150) {
    return { ok: false, code: 'TEACHER_LOCATION_POOR', accuracyM: Math.round(accuracyM),
      reason: `Teacher GPS accuracy ${Math.round(accuracyM)} m is too poor to use (over 150 m), so check-ins stay Pending. Move near a window, wait a few seconds and update the lecture location, or use the QR on this screen.` };
  }
  return { ok: true, centre: { latitude, longitude, accuracyM: Math.round(accuracyM * 10) / 10,
    capturedAt: new Date(capturedAt).toISOString(), radiusM, source: 'teacher-location' } };
}
function daApplyTeacherCentre(session, verdict) {
  if (verdict.ok) {
    session.geofenceCentre = verdict.centre;
    session.centreSource = 'teacher-location'; session.centreStatus = 'ready';
    session.centreAccuracyM = verdict.centre.accuracyM; session.centreReason = '';
  } else {
    /* Never keep a stale/poor centre as if it were reliable. */
    session.geofenceCentre = null;
    session.centreSource = 'none'; session.centreStatus = 'pending';
    session.centreAccuracyM = verdict.accuracyM ?? null; session.centreReason = verdict.reason;
  }
  session.centreUpdatedAt = new Date().toISOString();
}
function daSessionGeofenceState(lecture, session) {
  const g = daGeofenceForLecture(lecture, session);
  return { geofenceConfigured: !!g.fence, centreSource: g.fence ? (g.source || 'classroom-fallback') : 'none',
    ambiguous: !!g.ambiguous, radiusM: daSessionRadius(session), radiusOptions: DA_RADIUS_OPTIONS };
}
function daNotifySessionStudents(lecture, session, payload) {
  let notified = 0;
  for (const st of (db().students || [])) {
    if (st.active === false || !stats.sameScope(lecture, st)) continue;
    notify({ userId: st.id, userRole: 'student', ...payload, relatedId: session.id });
    notified++;
  }
  return notified;
}
const daSessionLocks = new Map();
function daWithSessionLock(lectureId, fn) {
  const prev = daSessionLocks.get(lectureId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  daSessionLocks.set(lectureId, tail);
  tail.then(() => { if (daSessionLocks.get(lectureId) === tail) daSessionLocks.delete(lectureId); });
  return run;
}
async function daEnsureAutomaticSession(req, lecture, opts = {}) {
  /* Owner rule: teacher Open = attendance live NOW, even if the
     lecture was scheduled for another date/time (early/makeup/test).
     Previously a future-dated lecture opened silently with NO session
     and students saw no Check In. */
  if (!daEnabled() || !lecture || lectureStatus(lecture) !== 'Open') return null;
  return daWithSessionLock(lecture.id, async () => {
    const d = daData();
    const existing = d.digitalSessions.find((x) => x.lectureId === lecture.id);
    if (existing && existing.status === 'Open') {
      /* Teacher retrying the start with a fresh location updates
         the centre (audited) instead of creating a second session. */
      let updated = false;
      if (opts.radiusM !== undefined && opts.radiusM !== daSessionRadius(existing)) {
        const oldRadius = daSessionRadius(existing);
        existing.radiusM = opts.radiusM; updated = true;
        await addAudit({ type: 'digital-attendance-radius-update', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
          reason: `Attendance radius changed for ${lecture.subject} (${lecture.date}): ${oldRadius} m -> ${opts.radiusM} m (teacher-selected${opts.radiusM > 10 ? ', hall/large class' : ', classroom'}).` });
      }
      if (opts.teacherLocation) {
        const verdict = daValidateTeacherCentre(req, lecture, opts.teacherLocation, daSessionRadius(existing));
        daApplyTeacherCentre(existing, verdict); updated = true;
        await addAudit({ type: 'digital-attendance-centre-update', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
          reason: verdict.ok
            ? `Teacher location centre updated for ${lecture.subject} (${lecture.date}) — ${daSessionRadius(existing)} m radius, accuracy ${verdict.centre.accuracyM} m.`
            : `Teacher location centre update failed for ${lecture.subject} (${lecture.date}): ${verdict.reason}` });
        if (verdict.ok) daNotifySessionStudents(lecture, existing, { type: 'automatic-attendance',
          title: 'Lecture location updated — tap Check In',
          message: `${lecture.subject} lecture location is ready. Open RollSync and tap Check In inside the classroom; attendance is recorded only after the server verifies your location.` });
      }
      if (opts.classroomId && opts.classroomId !== existing.classroomId) {
        existing.classroomId = opts.classroomId; existing.room = opts.room || existing.room; updated = true;
      }
      store.persist();
      const state = daSessionGeofenceState(lecture, existing);
      return { session: daSessionView(existing), alreadyOpen: true, created: false, centreUpdated: updated, ...state,
        warning: state.geofenceConfigured ? '' : (existing.centreReason || 'Lecture location is not ready — student check-ins will stay Pending until the teacher retries/updates the location or a classroom fallback is configured.') };
    }
    if (existing) return { session: daSessionView(existing), closed: true, created: false, ...daSessionGeofenceState(lecture, existing),
      warning: 'The automatic attendance session for this lecture has already closed.' };
    d.counters.digitalSession = (d.counters.digitalSession || 0) + 1;
    const session = {
      id: `DAS-${d.counters.digitalSession}`, lectureId: lecture.id, date: lecture.date,
      teacherId: lecture.teacherId, subject: lecture.subject,
      classroomId: opts.classroomId || lecture.roomId || null, room: opts.room || lecture.room || null,
      scope: { department: lecture.department, programme: lecture.programme || null, session: lecture.session, semester: lecture.semester || null, shift: lecture.shift, groupId: lecture.groupId || null },
      status: 'Open', startedAt: new Date().toISOString(), closedAt: null,
      startedBy: req.actor ? req.actor.id : '', automatic: true,
      geofenceCentre: null, centreSource: 'none', centreStatus: 'pending', centreAccuracyM: null, centreReason: '', centreUpdatedAt: null,
      radiusM: DA_RADIUS_OPTIONS.includes(Number(opts.radiusM)) ? Number(opts.radiusM) : 10,
    };
    const verdict = daValidateTeacherCentre(req, lecture, opts.teacherLocation || null, session.radiusM);
    daApplyTeacherCentre(session, verdict);
    d.digitalSessions.push(session);
    await addAudit({ type: 'digital-attendance-session-start', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
      reason: verdict.ok
        ? `Automatic GPS attendance started for ${lecture.subject} (${lecture.date}) — ${session.radiusM} m radius from teacher location (accuracy ${verdict.centre.accuracyM} m). Students tap Check In; backend verifies.`
        : `Automatic GPS attendance session created for ${lecture.subject} (${lecture.date}) but centre pending: ${verdict.reason}` });
    const state = daSessionGeofenceState(lecture, session);
    const notified = daNotifySessionStudents(lecture, session, { type: 'automatic-attendance',
      title: 'Lecture started — tap Check In',
      message: `${lecture.subject} lecture has started${session.room ? ` in Room ${session.room}` : ''}. Open the RollSync Student app inside the classroom and tap Check In. Your foreground location is read only for that tap (no background tracking) and attendance is recorded only after the server verifies you are within ${session.radiusM} m of the teacher's lecture location.` });
    if (!state.geofenceConfigured) {
      notifyAdmins({ type: 'geofence-not-configured', title: 'Lecture GPS centre pending',
        message: `${lecture.subject} (${lecture.date}) started without a reliable teacher location and no classroom-centre fallback is configured. Student check-ins will stay Pending. Ask the teacher to retry/update the lecture location in Digital Check-in, or configure the classroom centre in Student Devices / Academic Setup.`,
        relatedId: session.id });
    }
    store.persist();
    return { session: daSessionView(session), created: true, notified, ...state,
      warning: state.geofenceConfigured ? '' : (session.centreReason || 'Lecture location is not ready — student check-ins will stay Pending.') };
  });
}
async function daCloseAutomaticSession(req, lecture) {
  if (!daEnabled() || !lecture) return null;
  const session = daData().digitalSessions.find((x) => x.lectureId === lecture.id && x.status === 'Open');
  if (!session) return null;
  session.status = 'Closed'; session.closedAt = new Date().toISOString(); session.closedBy = req.actor ? req.actor.id : '';
  await addAudit({ type: 'digital-attendance-session-close', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: `Automatic GPS attendance session ${session.id} closed with the lecture (${lecture.subject}, ${lecture.date}). Pending decisions stay Pending for review.` });
  store.persist();
  return { session: daSessionView(session), counts: daSessionCounts(session.id) };
}

function daSessionCounts(sessionId) {
  const list = daData().attendanceDecisions.filter((x) => x.sessionId === sessionId);
  return DA_DECISIONS.reduce((acc, s) => ({ ...acc, [s]: list.filter((x) => x.status === s).length }), { total: list.length });
}
app.post('/api/digital-attendance/sessions', ah(async (req, res) => {
  invalidateDataView();
  if (!daRequireEnabled(res)) return;
  if (!requireStaff(req, res)) return;
  const lecture = await records.getLectureById(String((req.body || {}).lectureId || ''));
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found — open a lecture first.' });
  if (req.actor.role === 'teacher' && lecture.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This lecture is not assigned to you.' });
  if (lectureStatus(lecture) !== 'Open')
    return res.status(409).json({ ok: false, code: 'LECTURE_NOT_OPEN', error: 'Lecture is not open — open the lecture before starting digital attendance.' });
  let classroomId = lecture.roomId || null;
  let sessionRoom = lecture.room || null;
  if ((req.body || {}).roomId || (req.body || {}).classroomId || (req.body || {}).room) {
    const roomRef = resolveRoomRef({ roomId: (req.body || {}).roomId || (req.body || {}).classroomId, room: (req.body || {}).room });
    if (roomRef.error) return res.status(400).json({ ok: false, error: roomRef.error });
    if (!roomRef.roomId) return res.status(400).json({ ok: false, error: 'Choose the exact classroom (roomId) for the fallback centre.' });
    classroomId = roomRef.roomId; sessionRoom = roomRef.room;
  }
  const radiusParsed = daParseRadius((req.body || {}).radiusM);
  if (radiusParsed.error) return res.status(400).json({ ok: false, error: radiusParsed.error });
  const out = await daEnsureAutomaticSession(req, lecture, {
    classroomId, room: sessionRoom, teacherLocation: (req.body || {}).teacherLocation || null, radiusM: radiusParsed.radiusM,
  });
  if (!out) return res.status(409).json({ ok: false, error: 'Automatic attendance session could not be started for this lecture.' });
  if (out.closed) return res.status(409).json({ ok: false, code: 'SESSION_CLOSED', session: out.session, error: 'The digital attendance session for this lecture has already closed — it cannot be restarted.' });
  res.json({ ok: true, session: out.session, counts: daSessionCounts(out.session.id),
    alreadyOpen: !!out.alreadyOpen, geofenceConfigured: out.geofenceConfigured,
    centreSource: out.centreSource, warning: out.warning || '' });
}));
/* Teacher retry/update of the 10 m centre while lecture is active. */
app.post('/api/digital-attendance/sessions/:id/centre', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  if (!daRequireEnabled(res)) return;
  const session = daData().digitalSessions.find((x) => x.id === String(req.params.id || ''));
  if (!session) return res.status(404).json({ ok: false, error: 'Digital attendance session not found.' });
  if (req.actor.role === 'teacher' && session.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This session belongs to another teacher.' });
  if (session.status !== 'Open') return res.status(409).json({ ok: false, error: 'This attendance session is closed — the lecture location can no longer be updated.' });
  const lecture = await records.getLectureById(session.lectureId);
  if (!lecture || lectureStatus(lecture) !== 'Open') return res.status(409).json({ ok: false, error: 'This lecture is not open.' });
  const radiusParsed = daParseRadius((req.body || {}).radiusM, session.radiusM);
  if (radiusParsed.error) return res.status(400).json({ ok: false, error: radiusParsed.error });
  if (radiusParsed.radiusM !== daSessionRadius(session)) {
    const oldRadius = daSessionRadius(session);
    session.radiusM = radiusParsed.radiusM;
    await addAudit({ type: 'digital-attendance-radius-update', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
      reason: `Attendance radius changed for ${lecture.subject} (${lecture.date}): ${oldRadius} m -> ${session.radiusM} m (teacher-selected${session.radiusM > 10 ? ', hall/large class' : ', classroom'}).` });
  }
  const verdict = daValidateTeacherCentre(req, lecture, (req.body || {}).teacherLocation || (req.body || {}).location || null, daSessionRadius(session));
  daApplyTeacherCentre(session, verdict);
  await addAudit({ type: 'digital-attendance-centre-update', ...auditActor(req), lectureId: lecture.id, ...lectureSnapshot(lecture),
    reason: verdict.ok
      ? `Teacher location centre updated for ${lecture.subject} (${lecture.date}) — ${daSessionRadius(session)} m radius, accuracy ${verdict.centre.accuracyM} m.`
      : `Teacher location centre update failed for ${lecture.subject} (${lecture.date}): ${verdict.reason}` });
  const state = daSessionGeofenceState(lecture, session);
  if (verdict.ok) daNotifySessionStudents(lecture, session, { type: 'automatic-attendance',
    title: 'Lecture location updated — tap Check In',
    message: `${lecture.subject} lecture location is ready. Open RollSync and tap Check In inside the classroom; attendance is recorded only after the server verifies your location.` });
  store.persist();
  if (!verdict.ok) return res.status(422).json({ ok: false, code: verdict.code, error: verdict.reason,
    session: daSessionView(session), geofenceConfigured: state.geofenceConfigured, centreSource: state.centreSource });
  res.json({ ok: true, session: daSessionView(session), geofenceConfigured: state.geofenceConfigured,
    centreSource: state.centreSource, message: `Lecture location updated — students can now tap Check In within the ${daSessionRadius(session)} m radius.` });
}));
app.post('/api/digital-attendance/sessions/:id/close', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  if (!daRequireEnabled(res)) return;
  const session = daData().digitalSessions.find((s) => s.id === String(req.params.id || ''));
  if (!session) return res.status(404).json({ ok: false, error: 'Digital attendance session not found.' });
  if (req.actor.role === 'teacher' && session.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This session belongs to another teacher.' });
  if (session.status === 'Closed') return res.json({ ok: true, session: daSessionView(session), counts: daSessionCounts(session.id), alreadyClosed: true });
  session.status = 'Closed'; session.closedAt = new Date().toISOString(); session.closedBy = req.actor.id;
  /* Pending decisions stay Pending for review — never auto-fraud/absent. */
  await addAudit({ type: 'digital-attendance-session-close', ...auditActor(req), lectureId: session.lectureId, subject: session.subject, date: session.date, reason: `Verified Digital Attendance session ${session.id} closed for ${session.subject} (${session.date})` });
  store.persist();
  res.json({ ok: true, session: daSessionView(session), counts: daSessionCounts(session.id) });
}));
app.get('/api/digital-attendance/sessions/:id/status', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  if (!daRequireEnabled(res)) return;
  const session = daData().digitalSessions.find((s) => s.id === String(req.params.id || ''));
  if (!session) return res.status(404).json({ ok: false, error: 'Digital attendance session not found.' });
  if (req.actor.role === 'teacher' && session.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This session belongs to another teacher.' });
  const decisions = daData().attendanceDecisions.filter((x) => x.sessionId === session.id)
    .map((x) => ({ id: x.id, studentId: x.studentId, studentName: x.studentName, collegeRoll: x.collegeRoll, status: x.status, attendanceStatus: x.attendanceStatus || '', evidence: x.evidence, decidedAt: x.decidedAt,
      geofence: x.geofence ? { result: x.geofence.result, distanceM: x.geofence.distanceM, accuracyM: x.geofence.accuracyM, source: x.geofence.source || null, reason: x.geofence.reason } : null }));
  /* Live teacher dashboard: every enrolled student, including
     No Check-in, so the teacher sees the whole class at a glance. */
  const lecture = await records.getLectureById(session.lectureId);
  const byStudent = new Map(decisions.map((x) => [x.studentId, x]));
  const roster = lecture ? (db().students || [])
    .filter((st) => st.active !== false && stats.sameScope(lecture, st))
    .map((st) => {
      const d = byStudent.get(st.id);
      return { studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
        status: d ? d.status : 'No Check-in', attendanceStatus: d ? d.attendanceStatus : '',
        decidedAt: d ? d.decidedAt : null };
    }) : [];
  const counts = daSessionCounts(session.id);
  counts.expected = roster.length;
  counts['No Check-in'] = roster.filter((x) => x.status === 'No Check-in').length;
  res.json({ ok: true, session: daSessionView(session), counts, decisions, roster });
}));

/* ---- Student: eligible lectures + check-in challenge ---- */
app.get('/api/digital-attendance/eligible', ah(async (req, res) => {
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can view his check-in lectures.' });
  const student = req.actor.record;
  const d = daData();
  const lectures = [];
  /* Self-heal: a lecture the teacher already Opened (e.g. before this
     fix, or future-dated) may have no GPS session — create it now
     (centre Pending until teacher updates location) so Check In
     appears in the student app instead of an empty screen. */
  for (const lec of await records.listLectures()) {
    if (lectureStatus(lec) !== 'Open' || !stats.sameScope(lec, student)) continue;
    if (!d.digitalSessions.some((x) => x.lectureId === lec.id && x.status === 'Open'))
      await daEnsureAutomaticSession(req, lec, {});
  }
  for (const session of d.digitalSessions.filter((s) => s.status === 'Open')) {
    const lecture = await records.getLectureById(session.lectureId);
    if (!lecture || lectureStatus(lecture) !== 'Open' || !stats.sameScope(lecture, student)) continue;
    const decision = d.attendanceDecisions.find((x) => x.lectureId === lecture.id && x.studentId === student.id);
    lectures.push({
      sessionId: session.id, lectureId: lecture.id, subject: lecture.subject, date: lecture.date,
      teacherName: lecture.teacherName || '', startTime: lecture.startTime || null, endTime: lecture.endTime || null,
      room: lecture.room || null, decision: decision ? decision.status : null,
      attendanceStatus: decision ? (decision.attendanceStatus || '') : '',
      decisionReason: decision && decision.geofence ? (decision.geofence.reason || '') : '',
      centreSource: daSessionGeofenceState(lecture, session).centreSource,
      geofenceConfigured: daSessionGeofenceState(lecture, session).geofenceConfigured,
      centreStatus: session.centreStatus || '', centreUpdatedAt: session.centreUpdatedAt || null, radiusM: daSessionRadius(session),
      checkInAvailable: (!decision || decision.status === 'Pending') && daCheckInWindow(lecture).state === 'open',
      window: daCheckInWindow(lecture), decisionId: decision ? decision.id : null,
    });
  }
  const dev = daActiveDevice(student.id);
  res.json({ ok: true, lectures, device: dev ? daDeviceView(dev) : null });
}));

/* Step 1: server issues a one-time challenge bound to student +
   device + lecture + session. Step 2: app signs it with the
   device key and submits. Idempotency key makes retries safe. */
app.post('/api/digital-attendance/check-in/challenge', ah(async (req, res) => {
  invalidateDataView();
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can check in.' });
  const student = req.actor.record;
  if (!isActive(student)) return res.status(400).json({ ok: false, error: 'Your student account is deactivated.' });
  /* One student <-> one bound mobile: if this phone's key belongs
     to another student, refuse plainly (shared-phone proxy guard). */
  if ((req.body || {}).devicePublicKey) {
    const parsedKey = daParsePublicKey((req.body || {}).devicePublicKey);
    if (parsedKey) {
      const bound = daData().studentDevices.find((x) => x.publicKeyPem === parsedKey.pem && x.status !== 'Revoked');
      if (bound && bound.studentId !== student.id) {
        await daProxyAlert(req, { student, boundDevice: bound, code: 'DEVICE_BOUND_OTHER_STUDENT', reason: 'tried to check in from another student\'s bound mobile.' });
        return res.status(403).json({ ok: false, code: 'DEVICE_BOUND_OTHER_STUDENT', error: 'This mobile is bound to another student — you cannot check in from this mobile. Use your own registered mobile.' });
      }
    }
  }
  const dev = daActiveDevice(student.id);
  if (!dev) {
    const mine = daData().studentDevices.filter((x) => x.studentId === student.id);
    if (mine.some((x) => x.status === 'Suspended')) {
      await daProxyAlert(req, { student, boundDevice: mine.find((x) => x.status === 'Suspended'), code: 'DEVICE_SUSPENDED', reason: 'tried to check in from a suspended device.' });
      return res.status(403).json({ ok: false, code: 'DEVICE_SUSPENDED', error: 'Your registered attendance device is suspended by Admin/HOD and cannot check in. Contact the Admin/HOD office.' });
    }
    if (mine.some((x) => x.status === 'Pending'))
      return res.status(409).json({ ok: false, code: 'DEVICE_PENDING', error: 'Your new device is Pending Admin/HOD approval — it cannot check in yet. Your previous device stays active until approval.' });
    if (mine.length && mine.every((x) => x.status === 'Revoked')) {
      await daProxyAlert(req, { student, boundDevice: mine[0], code: 'DEVICE_REVOKED', reason: 'tried to check in from a revoked device.' });
      return res.status(403).json({ ok: false, code: 'DEVICE_REVOKED', error: 'Your attendance device was revoked and cannot check in. Register again with Admin/HOD approval.' });
    }
    return res.status(409).json({ ok: false, code: 'NO_DEVICE', error: 'No active attendance device is registered for your account — register this mobile first (one student, one bound mobile).' });
  }
  const session = daData().digitalSessions.find((s) => s.id === String((req.body || {}).sessionId || ''));
  if (!session || session.status !== 'Open')
    return res.status(409).json({ ok: false, code: 'SESSION_NOT_OPEN', error: 'This attendance session is not open.' });
  const lecture = await records.getLectureById(session.lectureId);
  if (!lecture || lectureStatus(lecture) !== 'Open')
    return res.status(409).json({ ok: false, code: 'LECTURE_NOT_OPEN', error: 'This lecture is not open.' });
  if (!stats.sameScope(lecture, student))
    return res.status(403).json({ ok: false, code: 'NOT_IN_CLASS', error: 'You are not enrolled in this class — check-in not available.' });
  const win = daCheckInWindow(lecture);
  if (win.state === 'not-open')
    return res.status(409).json({ ok: false, code: 'CHECKIN_NOT_OPEN', opensAt: win.opensAt, error: 'Check-in has not opened yet for this lecture.' });
  if (win.state === 'closed')
    return res.status(409).json({ ok: false, code: 'CHECKIN_CLOSED', closesAt: win.closesAt, error: 'Normal check-in for this lecture has closed — ask your teacher about a review request.' });
  const d = daData();
  const decided = d.attendanceDecisions.find((x) => x.lectureId === lecture.id && x.studentId === student.id && x.status === 'Digitally Verified');
  if (decided) return res.json({ ok: true, alreadyVerified: true, decision: decided.status, subject: lecture.subject, date: lecture.date });
  d.counters.attendanceChallenge = (d.counters.attendanceChallenge || 0) + 1;
  const expiresAt = new Date(Date.now() + daSettings().challengeExpirySeconds * 1000).toISOString();
  const challenge = {
    id: `DCH-${d.counters.attendanceChallenge}`, kind: 'check-in',
    studentId: student.id, deviceId: dev.id, lectureId: lecture.id, sessionId: session.id,
    nonce: crypto.randomBytes(24).toString('base64url'), expiresAt,
    consumedAt: null, createdAt: new Date().toISOString(),
  };
  d.attendanceChallenges.push(challenge);
  store.persist();
  res.json({ ok: true, challengeId: challenge.id, message: daChallengeMessage(challenge), expiresAt, subject: lecture.subject, date: lecture.date,
    signing: 'Sign message + ":loc:" + SHA-256 hex of the canonical location (loc:v1:<lat 7dp>:<lng 7dp>:<accuracy 1dp>:<capturedAt>:<mock 0/1>, or loc:v1:none when no location).' });
}));

app.post('/api/digital-attendance/check-in', ah(async (req, res) => {
  invalidateDataView();
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can check in.' });
  /* Serialise this student's check-ins (see daWithCheckInLock). */
  return daWithCheckInLock(req.actor.id, () => daHandleCheckIn(req, res));
}));
async function daHandleCheckIn(req, res) {
  const student = req.actor.record;
  const b = req.body || {};
  const idempotencyKey = String(b.idempotencyKey || '').slice(0, 128);
  const d = daData();
  if (idempotencyKey) {
    const prior = d.attendanceCheckIns.find((x) => x.studentId === student.id && x.idempotencyKey === idempotencyKey);
    if (prior) {
      const decision = d.attendanceDecisions.find((x) => x.id === prior.decisionId);
      return res.json({ ok: true, idempotentReplay: true, decision: decision ? decision.status : prior.validationStatus,
        attendanceStatus: decision ? (decision.attendanceStatus || '') : '', checkInId: prior.id, correlationId: prior.id,
        message: decision && decision.status === 'Digitally Verified' ? 'Attendance confirmed — you are marked ' + (decision.attendanceStatus || 'Present') + '.'
          : `Check-in already received — decision: ${decision ? decision.status : prior.validationStatus}. No duplicate was created.` });
    }
  }
  const challenge = d.attendanceChallenges.find((x) => x.id === String(b.challengeId || ''));
  const reject = async (status, code, error) => {
    if (['CHALLENGE_REPLAYED', 'DEVICE_NOT_ACTIVE', 'BAD_SIGNATURE'].includes(code)) {
      const dev0 = challenge ? d.studentDevices.find((x) => x.id === challenge.deviceId) : null;
      const lec0 = challenge ? await records.getLectureById(challenge.lectureId).catch(() => null) : null;
      await daProxyAlert(req, { student, boundDevice: dev0, code, lecture: lec0,
        reason: code === 'CHALLENGE_REPLAYED' ? 'replayed a used check-in challenge (possible proxy attempt).'
          : code === 'BAD_SIGNATURE' ? 'failed device authentication at check-in (possible proxy attempt).'
          : 'tried to check in from a revoked/suspended device.' });
    }
    await daSecurityEvent(req, 'check-in-rejected', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: challenge ? challenge.deviceId : '', lectureId: challenge ? challenge.lectureId : '', reason: `Digital check-in rejected (${code}) for ${student.name} (${student.collegeRoll})` });
    store.persist();
    return res.status(status).json({ ok: false, code, error, decision: 'Rejected' });
  };
  if (!challenge || challenge.studentId !== student.id) return reject(400, 'INVALID_CHALLENGE', 'This check-in challenge is not valid — tap Check In again.');
  if (challenge.consumedAt) return reject(409, 'CHALLENGE_REPLAYED', 'This check-in challenge was already used — tap Check In again.');
  if (Date.parse(challenge.expiresAt) < Date.now()) return reject(410, 'CHALLENGE_EXPIRED', 'This check-in challenge expired — tap Check In again.');
  const dev = d.studentDevices.find((x) => x.id === challenge.deviceId);
  if (!dev || dev.studentId !== student.id || dev.status === 'Revoked' || dev.status === 'Suspended' || !dev.primary)
    return reject(403, 'DEVICE_NOT_ACTIVE', 'Your registered attendance device is not active — contact the Admin/HOD office.');
  const session = d.digitalSessions.find((s) => s.id === challenge.sessionId);
  if (!session || session.status !== 'Open')
    return reject(409, 'SESSION_NOT_OPEN', 'This attendance session is not open.');
  let lecture = await records.getLectureById(challenge.lectureId);
  if (lecture) lecture = await maybeAutoCloseLecture(req, lecture);
  if (!lecture || lectureStatus(lecture) !== 'Open' || !stats.sameScope(lecture, student))
    return reject(403, 'NOT_ELIGIBLE', 'You are not eligible for attendance in this lecture.');
  /* The signature must cover THIS location (or its explicit
     absence) — a challenge signed for one fix cannot be replayed
     with another. Legacy unbound signatures are refused: the
     feature is still flag-OFF, so no live client breaks. */
  if (!daVerifySignature(dev.publicKeyPem, daCheckInMessage(challenge, b.location || null), b.signature))
    return reject(401, 'BAD_SIGNATURE', 'Device authentication failed — this is not your bound mobile, or the device key changed. Check in from your own registered mobile.');
  const geo = daEvaluateGeofence(lecture, dev, b.location || null, session);
  challenge.consumedAt = new Date().toISOString();
  /* Privacy: store only which classroom fence + when (for the
     impossible-movement check). Raw coordinates are never kept. */
  if (geo.geofenceId) dev.lastCheckIn = { geofenceId: geo.geofenceId, classroomId: geo.classroomId || null, at: new Date().toISOString() };
  delete dev.lastCheckInLocation;
  dev.lastAuthenticatedAt = new Date().toISOString();
  if (b.appVersion) dev.appVersion = String(b.appVersion).slice(0, 40);
  const att = await attestation.verifyAttestation(dev.platform, b.attestation || {}, challenge.nonce);
  if (att.status === 'rejected') return reject(401, 'ATTESTATION_REJECTED', 'App verification failed — check-in was not accepted.');
  const settings = daSettings();
  const needsParticipation = settings.participationChallenges > 0;
  const attestationBlocks = settings.attestationPolicy === 'required' && att.status !== 'accepted';
  /* FAIL-CLOSED (Phase B regression): Digitally Verified requires
     a positively-inside GPS result. Not-configured, ambiguous,
     missing, stale, poor-accuracy and boundary results are all
     Pending — the previous code let 'not-configured' fall through
     to Verified. */
  let decisionStatus = 'Pending';
  if (geo.result === 'outside') decisionStatus = 'Outside Geofence';
  else if (geo.result === 'review') decisionStatus = 'Exception Under Review';
  else if (geo.result === 'inside' && !needsParticipation && !attestationBlocks) decisionStatus = 'Digitally Verified';
  const attestationEvidence = att.status === 'not-configured'
    ? 'App Attestation: not configured (Limited Trust — not proof of presence)'
    : `App Attestation (${att.status}, ${att.tier})`;
  const evidence = `Digital Check-in + Device Authentication + ${attestationEvidence}${needsParticipation ? ' + Participation Challenge (pending)' : ''} + GPS Geofence (${geo.result}${geo.distanceM !== undefined ? `, ${geo.distanceM} m` : ''})`;
  let decision = d.attendanceDecisions.find((x) => x.lectureId === lecture.id && x.studentId === student.id);
  if (decision && decision.status === 'Digitally Verified') {
    store.persist();
    return res.json({ ok: true, alreadyVerified: true, decision: decision.status, subject: lecture.subject, date: lecture.date });
  }
  if (!decision) {
    d.counters.attendanceDecision = (d.counters.attendanceDecision || 0) + 1;
    decision = { id: `DAD-${d.counters.attendanceDecision}`, studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, lectureId: lecture.id, sessionId: session.id, deviceId: dev.id, subject: lecture.subject, date: lecture.date, createdAt: new Date().toISOString() };
    d.attendanceDecisions.push(decision);
  }
  decision.status = decisionStatus; decision.evidence = evidence; decision.decidedAt = new Date().toISOString();
  decision.geofence = { result: geo.result, distanceM: geo.distanceM ?? null, accuracyM: geo.accuracyM ?? null, geofenceId: geo.geofenceId || null, classroomId: geo.classroomId || null, source: geo.source || null, reason: geo.reason };
  decision.participationRequired = needsParticipation ? settings.participationChallenges : 0;
  decision.participationDone = decision.participationDone || 0;
  d.counters.attendanceCheckIn = (d.counters.attendanceCheckIn || 0) + 1;
  const checkIn = {
    id: `DCI-${d.counters.attendanceCheckIn}`, studentId: student.id, lectureId: lecture.id, sessionId: session.id,
    deviceId: dev.id, challengeId: challenge.id, decisionId: decision.id,
    idempotencyKey, submittedAt: new Date().toISOString(),
    deviceAuthResult: 'verified', attestationResult: att.status, attestationTier: att.tier,
    validationStatus: decisionStatus, geofenceResult: geo.result,
    /* Acquisition diagnostics only (counts/duration/best accuracy)
       — never the student's coordinates. */
    diagnostics: (b.diagnostics && typeof b.diagnostics === 'object') ? {
      readings: Math.min(200, Math.max(0, Number(b.diagnostics.readings) || 0)),
      durationMs: Math.min(120000, Math.max(0, Number(b.diagnostics.durationMs) || 0)),
      bestAccuracyM: Number.isFinite(Number(b.diagnostics.bestAccuracyM)) ? Math.round(Number(b.diagnostics.bestAccuracyM) * 10) / 10 : null,
    } : null,
  };
  d.attendanceCheckIns.push(checkIn);
  /* Official attendance record only on Digitally Verified (policy
     countsAsPresent) — Pending never silently marks Present, and
     approved Leave is never overwritten. */
  let attendanceStatus = '';
  if (decisionStatus === 'Digitally Verified' && settings.countsAsPresent) {
    const existing = await records.findAttendance(lecture.id, student.id);
    attendanceStatus = dqAttendanceStatus(lecture, session, Date.now());
    if (existing && existing.status === 'Leave') {
      decision.status = 'Exception Under Review'; decision.evidence += ' — approved leave on record, not overwritten';
      attendanceStatus = 'Leave';
    } else if (existing && (existing.status === 'Present' || existing.status === 'Late')) {
      attendanceStatus = existing.status;
    } else if (existing) {
      await applyMarkingTransition({ req, lecture, student, existing, newStatus: attendanceStatus, method: 'Verified Digital Attendance',
        extra: { source: 'Verified Digital Attendance', digitalSessionId: session.id }, reason: 'GPS Digital Check-in verified in the lecture' });
    } else {
      const { record } = await records.insertAttendance({
        id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id,
        status: attendanceStatus, ...markingFields(req, null),
        method: 'Verified Digital Attendance', attendanceSource: 'Verified Digital Attendance', source: 'Verified Digital Attendance',
        digitalSessionId: session.id, markedAt: new Date().toISOString(),
      });
      attendanceStatus = record.status;
    }
    decision.attendanceStatus = attendanceStatus;
  }
  await daSecurityEvent(req, 'check-in', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: dev.id, lectureId: lecture.id, reason: `Digital check-in ${decision.status} for ${student.name} (${student.collegeRoll}) in ${lecture.subject} (${lecture.date}). Evidence: ${evidence}` });
  store.persist();
  if (decision.status === 'Digitally Verified') await maybeWarnLowAttendance(student.id);
  res.json({
    ok: true, decision: decision.status, attendanceStatus, subject: lecture.subject, date: lecture.date,
    checkInId: checkIn.id, evidence,
    geofence: decision.geofence,
    message: decision.status === 'Digitally Verified'
      ? `Location-based attendance verified — attendance recorded for ${lecture.subject}.`
      : decision.status === 'Outside Geofence'
        ? geo.reason
        : decision.status === 'Exception Under Review'
          ? `Check-in received — ${geo.reason}`
          : `Check-in submitted — Pending. ${geo.reason}`,
  });
}

/* Status reconciliation after a network timeout: the app asks the
   server what actually happened for its idempotency key / session
   BEFORE retrying, so a lost response can never double-mark. */
app.get('/api/digital-attendance/check-in/status', ah(async (req, res) => {
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can view his check-in status.' });
  const d = daData();
  const key = String(req.query.idempotencyKey || '').slice(0, 128);
  const sessionId = String(req.query.sessionId || '');
  let checkIn = key ? d.attendanceCheckIns.find((x) => x.studentId === req.actor.id && x.idempotencyKey === key) : null;
  if (!checkIn && sessionId) checkIn = [...d.attendanceCheckIns].reverse().find((x) => x.studentId === req.actor.id && x.sessionId === sessionId) || null;
  if (!checkIn) return res.json({ ok: true, found: false, message: 'No check-in was received by the server for this attempt yet — it is safe to tap Check In again.' });
  const decision = d.attendanceDecisions.find((x) => x.id === checkIn.decisionId) || null;
  res.json({ ok: true, found: true, checkInId: checkIn.id, correlationId: checkIn.id,
    decision: decision ? decision.status : checkIn.validationStatus,
    attendanceStatus: decision ? (decision.attendanceStatus || '') : '',
    submittedAt: checkIn.submittedAt,
    message: decision && decision.status === 'Digitally Verified'
      ? `Attendance confirmed — you are marked ${decision.attendanceStatus || 'Present'}.`
      : `Your check-in was received — decision: ${decision ? decision.status : checkIn.validationStatus}. Do not submit repeatedly.` });
}));

/* Participation challenge: unpredictable in-session confirmation.
   Teacher/Admin issues for a Pending decision; student signs. */
app.post('/api/digital-attendance/participation/issue', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  if (!daRequireEnabled(res)) return;
  const d = daData();
  const decision = d.attendanceDecisions.find((x) => x.id === String((req.body || {}).decisionId || ''));
  if (!decision || decision.status !== 'Pending')
    return res.status(409).json({ ok: false, error: 'Participation challenges are issued only for Pending decisions.' });
  const session = d.digitalSessions.find((s) => s.id === decision.sessionId);
  if (!session || session.status !== 'Open') return res.status(409).json({ ok: false, error: 'This attendance session is not open.' });
  if (req.actor.role === 'teacher' && session.teacherId !== req.actor.id)
    return res.status(403).json({ ok: false, error: 'This session belongs to another teacher.' });
  d.counters.attendanceChallenge = (d.counters.attendanceChallenge || 0) + 1;
  const challenge = {
    id: `DCH-${d.counters.attendanceChallenge}`, kind: 'participation', decisionId: decision.id,
    studentId: decision.studentId, deviceId: decision.deviceId, lectureId: decision.lectureId, sessionId: decision.sessionId,
    nonce: crypto.randomBytes(24).toString('base64url'),
    expiresAt: new Date(Date.now() + daSettings().challengeExpirySeconds * 1000).toISOString(),
    consumedAt: null, createdAt: new Date().toISOString(),
  };
  d.attendanceChallenges.push(challenge);
  const student = db().students.find((s) => s.id === decision.studentId);
  if (student) notifyStudent(student, { type: 'participation-challenge', title: 'Additional confirmation required', message: `Open RollSync and confirm your attendance for ${decision.subject}.`, relatedId: challenge.id });
  store.persist();
  res.json({ ok: true, challengeId: challenge.id, expiresAt: challenge.expiresAt });
}));
app.get('/api/digital-attendance/participation/pending', ah(async (req, res) => {
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can view his confirmation challenges.' });
  const now = Date.now();
  const list = daData().attendanceChallenges
    .filter((c) => c.kind === 'participation' && c.studentId === req.actor.id && !c.consumedAt && Date.parse(c.expiresAt) > now)
    .map((c) => ({ challengeId: c.id, message: daChallengeMessage(c), expiresAt: c.expiresAt, lectureId: c.lectureId }));
  res.json({ ok: true, challenges: list });
}));
app.post('/api/digital-attendance/participation/respond', ah(async (req, res) => {
  invalidateDataView();
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can respond.' });
  const student = req.actor.record;
  const d = daData();
  const challenge = d.attendanceChallenges.find((x) => x.id === String((req.body || {}).challengeId || '') && x.kind === 'participation');
  if (!challenge || challenge.studentId !== student.id) return res.status(400).json({ ok: false, code: 'INVALID_CHALLENGE', error: 'This confirmation challenge is not valid.' });
  if (challenge.consumedAt) return res.status(409).json({ ok: false, code: 'CHALLENGE_REPLAYED', error: 'This confirmation was already submitted.' });
  if (Date.parse(challenge.expiresAt) < Date.now()) return res.status(410).json({ ok: false, code: 'CHALLENGE_EXPIRED', error: 'This confirmation challenge expired — your attendance stays Pending for review.' });
  const dev = d.studentDevices.find((x) => x.id === challenge.deviceId);
  if (!dev || dev.status === 'Revoked' || !dev.primary) return res.status(403).json({ ok: false, code: 'DEVICE_NOT_ACTIVE', error: 'Your registered attendance device is not active.' });
  if (!daVerifySignature(dev.publicKeyPem, daChallengeMessage(challenge), (req.body || {}).signature)) {
    await daSecurityEvent(req, 'participation-rejected', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: dev.id, lectureId: challenge.lectureId, reason: `Participation confirmation rejected (BAD_SIGNATURE) for ${student.name} (${student.collegeRoll})` });
    store.persist();
    return res.status(401).json({ ok: false, code: 'BAD_SIGNATURE', error: 'Device authentication failed.' });
  }
  challenge.consumedAt = new Date().toISOString();
  const decision = d.attendanceDecisions.find((x) => x.id === challenge.decisionId);
  if (!decision) { store.persist(); return res.status(404).json({ ok: false, error: 'Attendance decision not found.' }); }
  decision.participationDone = (decision.participationDone || 0) + 1;
  const settings = daSettings();
  /* Phase B: a participation confirmation never overrides GPS.
     It only completes a decision whose geofence result was
     already positively 'inside'; a Pending caused by missing /
     not-configured / poor GPS stays Pending for review. */
  const gpsInside = decision.geofence && decision.geofence.result === 'inside';
  if (decision.status === 'Pending' && decision.participationDone >= (decision.participationRequired || 0)
    && gpsInside
    && !(settings.attestationPolicy === 'required')) {
    decision.status = 'Digitally Verified'; decision.decidedAt = new Date().toISOString();
    decision.evidence = String(decision.evidence || '').replace('Participation Challenge (pending)', 'Participation Challenge (completed)');
    const lecture = await records.getLectureById(decision.lectureId);
    if (lecture && settings.countsAsPresent) {
      const existing = await records.findAttendance(lecture.id, student.id);
      const status = dqAttendanceStatus(lecture, { startedAt: decision.createdAt }, Date.now());
      if (existing && existing.status === 'Leave') { decision.status = 'Exception Under Review'; }
      else if (existing && existing.status !== 'Present' && existing.status !== 'Late') {
        await records.updateAttendance(existing.id, { status, method: 'Verified Digital Attendance', attendanceSource: 'Verified Digital Attendance', source: 'Verified Digital Attendance', digitalSessionId: decision.sessionId, markedAt: new Date().toISOString() });
        decision.attendanceStatus = status;
      } else if (!existing) {
        await records.insertAttendance({ id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: student.id, status, ...markingFields(req, null), method: 'Verified Digital Attendance', attendanceSource: 'Verified Digital Attendance', source: 'Verified Digital Attendance', digitalSessionId: decision.sessionId, markedAt: new Date().toISOString() });
        decision.attendanceStatus = status;
      }
    }
  }
  await daSecurityEvent(req, 'participation-response', { studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll, deviceId: dev.id, lectureId: decision.lectureId, reason: `Participation confirmation received for ${student.name} (${student.collegeRoll}) — decision ${decision.status}.` });
  store.persist();
  res.json({ ok: true, decision: decision.status, attendanceStatus: decision.attendanceStatus || '' });
}));

/* Admin/HOD decision review: Pending/Exception/Under Review can be
   moved with a reason (audited); Digitally Verified is not silently
   rewritten here — corrections use the existing workflow. */
app.post('/api/digital-attendance/decisions/:id/review', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  if (!daRequireEnabled(res)) return;
  const decision = daData().attendanceDecisions.find((x) => x.id === String(req.params.id || ''));
  if (!decision) return res.status(404).json({ ok: false, error: 'Attendance decision not found.' });
  const next = String((req.body || {}).status || '');
  const reason = String((req.body || {}).reason || '').trim();
  if (!['Under Review', 'Exception', 'Exception Under Review', 'Outside Geofence', 'Rejected', 'No Check-in'].includes(next))
    return res.status(400).json({ ok: false, error: 'Review status must be Exception Under Review, Outside Geofence, Rejected or No Check-in.' });
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required.' });
  const old = decision.status;
  decision.status = next; decision.decidedAt = new Date().toISOString();
  decision.reviewReason = reason.slice(0, 300); decision.reviewedBy = req.actor.id;
  await daSecurityEvent(req, 'decision-review', { studentId: decision.studentId, studentName: decision.studentName, collegeRoll: decision.collegeRoll, lectureId: decision.lectureId, reason: `Digital attendance decision for ${decision.studentName} (${decision.collegeRoll}) changed ${old} → ${next}: ${reason}` });
  store.persist();
  res.json({ ok: true, decision: { id: decision.id, status: decision.status } });
}));



/* Check-in timing window (server time): opens openBeforeMinutes
   (default 5) before lecture start, normal check-in closes
   closeAfterMinutes (default 15) after start. Lectures without a
   start time rely on the open session. Late/exception cases go
   through the review-request workflow, never silent acceptance. */
function daCheckInWindow(lecture) {
  /* Teacher has Opened the lecture = check-in is live until the
     teacher closes it, regardless of scheduled date/time. */
  if (lectureStatus(lecture) === 'Open') return { state: 'open' };
  const w = daSettings().checkInWindow;
  if (!lecture.startTime || !/^\d{2}:\d{2}/.test(lecture.startTime)) return { state: 'open' };
  const startMs = new Date(`${lecture.date}T${lecture.startTime.slice(0, 5)}:00+05:00`).getTime();
  if (!Number.isFinite(startMs)) return { state: 'open' };
  const now = Date.now();
  const opensAt = startMs - w.openBeforeMinutes * 60000;
  const closesAt = startMs + w.closeAfterMinutes * 60000;
  if (now < opensAt) return { state: 'not-open', opensAt: new Date(opensAt).toISOString(), closesAt: new Date(closesAt).toISOString() };
  if (now > closesAt) return { state: 'closed', opensAt: new Date(opensAt).toISOString(), closesAt: new Date(closesAt).toISOString() };
  return { state: 'open', opensAt: new Date(opensAt).toISOString(), closesAt: new Date(closesAt).toISOString() };
}

/* Edit a geofence (centre/radius/policy) — reason required, audited. */
app.put('/api/digital-attendance/geofences/:id', ah(async (req, res) => {
  invalidateDataView();
  /* Setup (device registration / geofence configuration) is allowed while the GPS flag is OFF, so the pilot can be prepared; check-in/sessions stay gated. */
  if (!requireAdmin(req, res)) return;
  const fence = daData().classroomGeofences.find((g) => g.id === String(req.params.id || ''));
  if (!fence) return res.status(404).json({ ok: false, error: 'Geofence not found.' });
  const b = req.body || {};
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required to change a classroom geofence.' });
  const changes = [];
  for (const key of ['name', 'building', 'buildingId', 'floor', 'room', 'roomNumber', 'department']) {
    if (b[key] === undefined) continue;
    const v = String(b[key]).slice(0, 120);
    if (v !== fence[key]) { changes.push(`${key}: ${fence[key] || '—'} → ${v || '—'}`); fence[key] = v; }
  }
  for (const key of ['latitude', 'longitude']) {
    if (b[key] === undefined) continue;
    const v = Number(b[key]);
    const limit = key === 'latitude' ? 90 : 180;
    if (!Number.isFinite(v) || v < -limit || v > limit) return res.status(400).json({ ok: false, error: `${key} is out of range.` });
    if (v !== fence[key]) { changes.push(`${key}: ${fence[key]} → ${v}`); fence[key] = v; }
  }
  if (b.radiusM !== undefined) {
    const v = Number(b.radiusM);
    if (!Number.isFinite(v) || v < 3 || v > 500) return res.status(400).json({ ok: false, error: 'Radius must be between 3 and 500 metres.' });
    if (v !== fence.radiusM) { changes.push(`radiusM: ${fence.radiusM} → ${v}`); fence.radiusM = v; }
  }
  if (b.policy !== undefined) {
    if (!['required', 'optional'].includes(String(b.policy))) return res.status(400).json({ ok: false, error: 'Policy must be required or optional.' });
    if (b.policy !== fence.policy) { changes.push(`policy: ${fence.policy} → ${b.policy}`); fence.policy = b.policy; }
  }
  if (b.roomId !== undefined || b.classroomId !== undefined) {
    const roomRef = resolveRoomRef({ roomId: b.roomId || b.classroomId, room: b.room });
    if (roomRef.error) return res.status(400).json({ ok: false, error: roomRef.error });
    if (!roomRef.roomId) return res.status(400).json({ ok: false, error: 'Choose the exact classroom (roomId) — a geofence without a classroom ID cannot match any lecture.' });
    if (fence.status === 'Active' && daData().classroomGeofences.some((g) => g.id !== fence.id && g.status === 'Active' && g.roomId === roomRef.roomId)) {
      return res.status(409).json({ ok: false, error: 'Another active geofence already covers that classroom — deactivate that one first.' });
    }
    if (roomRef.roomId !== (fence.roomId || null)) { changes.push(`classroom: ${fence.room || '—'} (${fence.roomId || 'unbound'}) → ${roomRef.room} (${roomRef.roomId})`); fence.roomId = roomRef.roomId; fence.room = roomRef.room; }
  }
  if (b.source !== undefined && DA_GEO_SOURCES.includes(String(b.source)) && b.source !== fence.source) { changes.push(`source: ${fence.source || 'manual-map-pin'} → ${b.source}`); fence.source = String(b.source); }
  if (b.verificationStatus !== undefined && DA_GEO_VERIFICATION.includes(String(b.verificationStatus)) && b.verificationStatus !== fence.verificationStatus) {
    changes.push(`verification: ${fence.verificationStatus || 'Configured'} → ${b.verificationStatus}`);
    fence.verificationStatus = String(b.verificationStatus);
    if (fence.verificationStatus === 'Admin Verified') fence.verifiedBy = req.actor.id;
  }
  if (b.accuracyM !== undefined) fence.accuracyM = Number.isFinite(Number(b.accuracyM)) ? Math.round(Number(b.accuracyM) * 10) / 10 : null;
  fence.configuredBy = fence.configuredBy || fence.createdBy || req.actor.id;
  daGeofenceHistory(fence, req.actor.id, 'updated', `${changes.join('; ') || 'no field changes'} — ${reason}`);
  fence.updatedAt = new Date().toISOString();
  await addAudit({ type: 'digital-attendance-geofence-update', ...auditActor(req), reason: `Classroom geofence ${fence.name} changed (${changes.join('; ') || 'no field changes'}): ${reason}` });
  store.persist();
  res.json({ ok: true, geofence: daGeofenceView(fence), changes });
}));

/* Review-request workflow: student asks for review of a Pending /
   Outside Geofence / Exception decision with a reason; Admin/HOD
   approves (→ Digitally Verified + attendance record) or rejects
   (decision stands). Every step audited, student notified. */
app.post('/api/digital-attendance/decisions/:id/review-request', ah(async (req, res) => {
  invalidateDataView();
  if (!daRequireEnabled(res)) return;
  if (!req.actor || req.actor.role !== 'student')
    return res.status(403).json({ ok: false, code: 'STUDENT_ONLY', error: 'Only a signed-in student can request a review.' });
  const decision = daData().attendanceDecisions.find((x) => x.id === String(req.params.id || ''));
  if (!decision || decision.studentId !== req.actor.id)
    return res.status(404).json({ ok: false, error: 'Attendance decision not found.' });
  if (!['Pending', 'Outside Geofence', 'Exception', 'Under Review', 'Exception Under Review', 'Rejected', 'No Check-in'].includes(decision.status))
    return res.status(409).json({ ok: false, error: `A ${decision.status} decision does not need a review request.` });
  const reason = String((req.body || {}).reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'Please give a reason for the review request.' });
  if (decision.reviewRequest && decision.reviewRequest.status === 'Pending')
    return res.json({ ok: true, alreadyRequested: true, reviewRequest: decision.reviewRequest });
  decision.reviewRequest = { status: 'Pending', reason: reason.slice(0, 500), requestedAt: new Date().toISOString(), reviewedBy: '', reviewedAt: null, reviewComment: '' };
  const before = decision.status;
  decision.status = 'Exception Under Review';
  await daSecurityEvent(req, 'review-requested', { studentId: decision.studentId, studentName: decision.studentName, collegeRoll: decision.collegeRoll, lectureId: decision.lectureId, reason: `Review requested by ${decision.studentName} (${decision.collegeRoll}) for ${decision.subject} (${decision.date}), was ${before}: ${reason}` });
  store.persist();
  res.json({ ok: true, decision: decision.status, reviewRequest: decision.reviewRequest });
}));
app.get('/api/digital-attendance/review-requests', ah(async (req, res) => {
  if (!daRequireEnabled(res)) return;
  if (!requireAdmin(req, res)) return;
  const list = daData().attendanceDecisions
    .filter((x) => x.reviewRequest && x.reviewRequest.status === 'Pending')
    .map((x) => ({ id: x.id, studentId: x.studentId, studentName: x.studentName, collegeRoll: x.collegeRoll, subject: x.subject, date: x.date, status: x.status, evidence: x.evidence, geofence: x.geofence || null, reviewRequest: x.reviewRequest }));
  res.json({ ok: true, reviewRequests: list });
}));
app.post('/api/digital-attendance/decisions/:id/review-request/:action', ah(async (req, res) => {
  invalidateDataView();
  if (!daRequireEnabled(res)) return;
  if (!requireAdmin(req, res)) return;
  const action = String(req.params.action || '');
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ ok: false, error: 'Action must be approve or reject.' });
  const decision = daData().attendanceDecisions.find((x) => x.id === String(req.params.id || ''));
  if (!decision || !decision.reviewRequest || decision.reviewRequest.status !== 'Pending')
    return res.status(409).json({ ok: false, error: 'No pending review request for this decision.' });
  decision.reviewRequest.status = action === 'approve' ? 'Approved' : 'Rejected';
  decision.reviewRequest.reviewedBy = req.actor.id;
  decision.reviewRequest.reviewedAt = new Date().toISOString();
  decision.reviewRequest.reviewComment = String((req.body || {}).comment || '').slice(0, 300);
  if (action === 'approve') {
    decision.status = 'Digitally Verified';
    decision.evidence = `${decision.evidence || ''} + Review approved by Admin/HOD`;
    decision.decidedAt = new Date().toISOString();
    const lecture = await records.getLectureById(decision.lectureId);
    if (lecture && daSettings().countsAsPresent) {
      const existing = await records.findAttendance(lecture.id, decision.studentId);
      const status = dqAttendanceStatus(lecture, { startedAt: decision.createdAt }, Date.now());
      if (existing && existing.status === 'Leave') decision.status = 'Exception Under Review';
      else if (existing && existing.status !== 'Present' && existing.status !== 'Late') {
        await records.updateAttendance(existing.id, { status, method: 'Verified Digital Attendance (review approved)', attendanceSource: 'Verified Digital Attendance', source: 'Verified Digital Attendance', digitalSessionId: decision.sessionId, markedAt: new Date().toISOString() });
        decision.attendanceStatus = status;
      } else if (!existing) {
        await records.insertAttendance({ id: `ATT-${++db().counters.attendance}`, lectureId: lecture.id, studentId: decision.studentId, status, ...markingFields(req, null), method: 'Verified Digital Attendance (review approved)', attendanceSource: 'Verified Digital Attendance', source: 'Verified Digital Attendance', digitalSessionId: decision.sessionId, markedAt: new Date().toISOString() });
        decision.attendanceStatus = status;
      }
    }
  }
  await daSecurityEvent(req, `review-${action}d`, { studentId: decision.studentId, studentName: decision.studentName, collegeRoll: decision.collegeRoll, lectureId: decision.lectureId, reason: `Review request ${decision.reviewRequest.status.toLowerCase()} for ${decision.studentName} (${decision.collegeRoll}) in ${decision.subject} (${decision.date}) — decision ${decision.status}.` });
  const student = db().students.find((s) => s.id === decision.studentId);
  if (student) notifyStudent(student, { type: 'attendance-review', title: `Attendance review ${decision.reviewRequest.status}`, message: action === 'approve' ? `Your attendance for ${decision.subject} (${decision.date}) is now verified.` : `Your review request for ${decision.subject} (${decision.date}) was not approved.`, relatedId: decision.id });
  store.persist();
  res.json({ ok: true, decision: { id: decision.id, status: decision.status, attendanceStatus: decision.attendanceStatus || '' }, reviewRequest: decision.reviewRequest });
}));


/* Audit log — Super Admin only. */
app.get('/api/audit', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  /* Phase 3: entries are individual documents in the audit
     collection; newest first, exactly as the document array read.
     Phase 7 (G-19/G-07): limit+offset pagination (default limit
     500) with a `total`, plus actor / from / to filters — actor
     matches the actorId exactly OR the actorName as a substring.
     The legacy `audit` field keeps the page of entries. */
  let list = (await records.listAudit()).slice().reverse();
  const q = req.query || {};
  if (q.actor) {
    const needle = String(q.actor);
    const lower = needle.toLowerCase();
    list = list.filter((e) => e.actorId === needle || String(e.actorName || '').toLowerCase().includes(lower));
  }
  if (q.from) list = list.filter((e) => String(e.at || '').slice(0, 10) >= String(q.from));
  if (q.to) list = list.filter((e) => String(e.at || '').slice(0, 10) <= String(q.to));
  if (q.type) list = list.filter((e) => e.type === String(q.type));
  /* Phase C (item 10): page/pageSize + sort/order alongside the
     legacy limit/offset (default stays newest-first, 500 rows). */
  list = applySort(list, q, { at: 'at', actorName: 'actorName', type: 'type' });
  const pg = paginate(list, parsePagination(q, { defaultPageSize: 500, maxPageSize: 5000 })
    || { page: 1, pageSize: 500, limit: 500, offset: 0 });
  res.json({
    ok: true, audit: pg.items, entries: pg.items, total: pg.total,
    page: pg.page, pageSize: pg.pageSize, totalPages: pg.totalPages,
  });
}));

/* Phase 9A (Final Audit §2/§8): audit-log CSV export — Admin-only
   (HOD included via requireAdmin; teachers/students refused). Same
   filters as GET /api/audit (actor/from/to/type), same CSV
   conventions as the report exports (UTF-8 BOM, RFC escaping,
   formula-injection guard via exports.guardCell/csvEscape). The
   export itself is audit-logged BEFORE the file is built, so the
   exported file contains its own export entry. */
app.get('/api/audit/export', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const q = req.query || {};
  await addAudit({
    type: 'audit-export', ...auditActor(req),
    reason: `Audit log exported (CSV)${q.actor || q.from || q.to || q.type ? ` with filters actor=${q.actor || ''} from=${q.from || ''} to=${q.to || ''} type=${q.type || ''}` : ' (no filters)'}`,
  });
  let list = (await records.listAudit()).slice().reverse();
  if (q.actor) {
    const needle = String(q.actor);
    const lower = needle.toLowerCase();
    list = list.filter((e) => e.actorId === needle || String(e.actorName || '').toLowerCase().includes(lower));
  }
  if (q.from) list = list.filter((e) => String(e.at || '').slice(0, 10) >= String(q.from));
  if (q.to) list = list.filter((e) => String(e.at || '').slice(0, 10) <= String(q.to));
  if (q.type) list = list.filter((e) => e.type === String(q.type));
  const headers = ['ID', 'When (UTC)', 'Type', 'Actor Role', 'Actor ID', 'Actor Name', 'Student', 'College Roll', 'Subject', 'Lecture Date', 'Old Status', 'New Status', 'Decision', 'Count', 'Reason'];
  const rows = list.map((e) => [
    e.id || '', e.at || '', e.type || '', e.actorRole || '', e.actorId || '', e.actorName || '',
    e.studentName || '', e.collegeRoll || '', e.subject || '', e.date || '',
    e.oldStatus || '', e.newStatus || '', e.decision || '',
    e.count != null ? e.count : '', e.reason || '',
  ]);
  const lines = [headers.map(exportLib.csvEscape).join(',')];
  rows.forEach((r) => lines.push(r.map((c) => exportLib.csvEscape(exportLib.guardCell(c))).join(',')));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`rollsync-audit-log-${todayStr()}.csv`));
  res.send(`\uFEFF${lines.join('\r\n')}`);
}));

/* Phase 9A (Final Audit §9): backup status reporting. The scheduled
   backup tool (server/scripts/backup.js) reports each run's outcome
   here with the Admin credentials it already uses, so a failure is
   no longer silent: the outcome is stored on the document, shown in
   System Health (GET /api/admin/storage), audit-logged, and a
   FAILURE raises an in-app notification to every admin (Super Admin
   + HODs). Admin-only — the report carries no snapshot content, only
   status metadata. */
app.post('/api/admin/backup-status', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const status = b.status === 'success' ? 'success' : b.status === 'failure' ? 'failure' : null;
  if (!status) return res.status(400).json({ ok: false, error: 'status must be "success" or "failure".' });
  const nowIso = new Date().toISOString();
  const prev = db().backupStatus || {};
  const error = status === 'failure' ? String(b.error || 'Backup failed (no detail reported).').slice(0, 500) : '';
  db().backupStatus = {
    lastAt: nowIso,
    lastStatus: status,
    lastMethod: String(b.method || '').slice(0, 40),
    /* Phase 2 security (DP-D): whether that snapshot was encrypted
       at rest (AES-256-GCM) — reported by the backup tool, shown in
       System Health so an unencrypted run is visible, not silent. */
    lastEncrypted: b.encrypted === true,
    lastError: error,
    lastSuccessAt: status === 'success' ? nowIso : (prev.lastSuccessAt || null),
    reportedBy: req.actor.name || req.actor.id,
  };
  /* Phase 2 security: a short backup HISTORY (newest first, capped
     at 30 runs) alongside the Phase 9A last-status — System Health
     lists recent runs instead of only the latest one. */
  if (!Array.isArray(db().backupHistory)) db().backupHistory = [];
  db().backupHistory.unshift({
    at: nowIso, status,
    method: String(b.method || '').slice(0, 40),
    encrypted: b.encrypted === true,
    error,
  });
  db().backupHistory = db().backupHistory.slice(0, 30);
  await addAudit({
    type: status === 'success' ? 'backup-completed' : 'backup-failed', ...auditActor(req),
    reason: status === 'success'
      ? `Scheduled backup completed${b.method ? ` (${String(b.method).slice(0, 40)})` : ''}`
      : `Scheduled backup FAILED: ${error}`,
  });
  if (status === 'failure') {
    notifyAdmins({
      type: 'backup-failed',
      title: 'Backup failed',
      message: `The scheduled RollSync backup failed: ${error} Check the backup job and System Health.`,
      relatedId: null,
    });
  }
  store.persist();
  res.json({ ok: true, backupStatus: db().backupStatus });
}));

/* ----------------------------- Overview ----------------------------- */
/* Staff only. All percentages come from the shared stats helper, so the
   overview, defaulters, student summary and reports always agree.
   A teacher's overview is scoped to his own lectures. */
/* Phase 10A: dashboard class-wise attendance (+ subject-wise inside
   each class). Admin/HOD see every class; a teacher sees only his
   assigned classes and, within them, his assigned subjects (empty
   subject list = all subjects of that class). Students get nothing.
   All numbers from stats.classWiseAttendance — the one policy. */
async function classAttendancePayload(req, data, preloadedTas = null, prebuiltIdx = null) {
  const teacher = req.actor.role === 'teacher' ? req.actor.record : null;
  const dashboardTeachingAssignments = teacher ? (preloadedTas || await loadTeachingAssignments()) : [];
  const result = stats.classWiseAttendance(data, {
    idx: prebuiltIdx,
    threshold: defaulterThreshold(),
    studentVisible: teacher ? (s) => studentScopeAssigned(teacher, s, dashboardTeachingAssignments) : null,
    subjectVisible: teacher
      ? (s, subject) => scopeAssigned(teacher, { department: s.department, programme: s.program, session: s.session, semester: s.semester, shift: s.shift, groupId: s.groupId || null, subject }, dashboardTeachingAssignments)
      : null,
  });
  const teacherWise = stats.teacherWiseAttendance(data, {
    idx: prebuiltIdx,
    threshold: defaulterThreshold(),
    teacherVisible: teacher ? (id) => id === req.actor.id : null,
  });
  return { ...result, teachers: teacherWise.teachers };
}

app.get('/api/dashboard/class-attendance', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const data = await dataView();
  res.json({ ok: true, ...(await classAttendancePayload(req, data)) });
}));

function overviewPayload(data, { f, subject = '', teacherId = '', from = '', to = '', idx: prebuiltIdx = null }) {
  const idx = prebuiltIdx || stats.buildIndex(data);
  const policy = stats.policyOf(data);
  const students = data.students.filter((x) => inScope(x, f));
  /* Phase 7 (G-08): optional from/to range — when present, the
     lecture set behind overall / byDepartment / bySubject is
     restricted to lectures inside it. The 'today' block always
     stays literal today, range or not. */
  const lecturesAll = data.lectures.filter((l) => inScope(l, f) && (!subject || l.subject === subject) && (!teacherId || l.teacherId === teacherId));
  const lectures = (from || to)
    ? lecturesAll.filter((l) => (!from || l.date >= from) && (!to || l.date <= to))
    : lecturesAll;
  const today = todayStr();
  const todayLectures = lecturesAll.filter((l) => l.date === today);

  /* Dashboard scaling (2026-12-11): ONE pass over each student's
     eligible rows (scope-bucketed) feeds overall + today +
     byDepartment + bySubject. Previously every aggregate re-scanned
     every student × every lecture — at 2,000 students that was the
     bulk of the 6.2 s dashboard. Numbers are identical: attended =
     Present + Late (when the policy counts Late), total = eligible. */
  const blank = () => ({ present: 0, total: 0 });
  const overallAgg = blank(); const todayAgg = blank();
  const deptAgg = new Map(); const subjectAgg = new Map();
  const rowIndex = stats.makeRowIndex(lecturesAll);
  const inRange = (l) => (!from || l.date >= from) && (!to || l.date <= to);
  students.forEach((x) => {
    stats.studentRowsIndexed(idx, x, rowIndex).forEach((r) => {
      const attended = r.status === 'Present' || (r.status === 'Late' && policy.lateCountsAsAttended) ? 1 : 0;
      if (r.lecture.date === today) { todayAgg.present += attended; todayAgg.total++; }
      if (!inRange(r.lecture)) return;
      overallAgg.present += attended; overallAgg.total++;
      if (!deptAgg.has(r.lecture.department)) deptAgg.set(r.lecture.department, blank());
      const d = deptAgg.get(r.lecture.department); d.present += attended; d.total++;
      if (!subjectAgg.has(r.lecture.subject)) subjectAgg.set(r.lecture.subject, blank());
      const s = subjectAgg.get(r.lecture.subject); s.present += attended; s.total++;
    });
  });
  const finish = (a) => ({ present: a.present, total: a.total, percentage: stats.pct(a.present, a.total) });
  const groupSummary = (keyFn, keys, aggMap) => {
    const lectureCounts = new Map();
    lectures.forEach((l) => lectureCounts.set(keyFn(l), (lectureCounts.get(keyFn(l)) || 0) + 1));
    return keys.map((key) => {
      const agg = aggMap.get(key) || blank();
      return { name: key, lectures: lectureCounts.get(key) || 0, present: agg.present, total: agg.total, percentage: stats.pct(agg.present, agg.total) };
    }).filter((x) => x.lectures > 0);
  };

  /* Phase 7 (G-08): filtered counts — with a department filter,
     teachers count when their home department matches OR they hold
     an assignment in it, and subjects count by their department.
     With a subject filter, subjects = the subjects matching ALL
     given filters. No department filter → the historic totals. */
  const teachersCount = f.department
    ? data.teachers.filter((t) => t.department === f.department ||
        (t.assignments || []).some((a) => a.department === f.department)).length
    : data.teachers.length;
  const subjectsCount = (f.department || subject)
    ? data.subjects.filter((x) => (!f.department || x.department === f.department) && (!subject || x.name === subject)).length
    : data.subjects.length;
  return {
    counts: {
      students: students.length,
      teachers: teachersCount,
      subjects: subjectsCount,
      lectures: lectures.length,
      todayLectures: todayLectures.length,
    },
    overall: finish(overallAgg),
    today: finish(todayAgg),
    byDepartment: groupSummary((l) => l.department, [...new Set(data.lectures.map((l) => l.department))], deptAgg),
    bySubject: groupSummary((l) => l.subject, [...new Set(data.lectures.map((l) => l.subject))], subjectAgg),
  };
}
app.get('/api/overview', ah(async (req, res) => {
  /* Dashboard data feed, already scoped to the teacher's own lectures
     by the token — not part of the canViewReports toggle. */
  if (!requireStaff(req, res)) return;
  const data = await dataView();
  const f = { department: req.query.department || '', session: req.query.session || '', shift: req.query.shift || '' };
  res.json({
    ok: true,
    ...overviewPayload(data, {
      f,
      subject: req.query.subject || '',
      teacherId: req.actor.role === 'teacher' ? req.actor.id : '',
      from: String(req.query.from || ''),
      to: String(req.query.to || ''),
    }),
  });
}));

/* Perf (2026-12-10): ONE dashboard request instead of thirteen.
   The staff dashboard used to fire overview x2, class-attendance,
   absent-today, register(today), register x5 (chart series), leaves,
   audit (whole log!), news — each paying serverless + session +
   Atlas latency, queued six-at-a-time by the browser; the sections
   at the bottom (Latest News, College Overview) filled in last,
   20-30 s later on a cold start (owner's screen recording). This
   endpoint assembles the same payloads from ONE dataView load.
   Scoping/permissions mirror the individual endpoints exactly:
   teacher = own lectures/classes, audit activity admin-only,
   absent-today honours the canViewReports toggle. */
app.get('/api/dashboard/home', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  /* Perf (login): the audit feed and (for teachers) teaching
     assignments are independent of the lectures/attendance load —
     start all three together instead of paying sequential Atlas
     round trips after login. */
  const recentAuditPromise = req.actor.role === 'admin' ? records.listRecentAudit(3) : Promise.resolve([]);
  const tasPromise = req.actor.role === 'teacher' ? loadTeachingAssignments() : Promise.resolve([]);
  const data = await dataView();
  const isTeacher = req.actor.role === 'teacher';
  const teacherId = isTeacher ? req.actor.id : '';
  const today = todayStr();
  const attByLecture = new Map();
  data.attendance.forEach((a) => {
    if (!attByLecture.has(a.lectureId)) attByLecture.set(a.lectureId, []);
    attByLecture.get(a.lectureId).push(a);
  });
  /* Dashboard scaling (2026-12-11): today's lectures used to embed
     the FULL roster (every student object) per lecture — the bulk of
     the 1.14 MB payload at 2,000 students. The dashboard only renders
     counts (marked/total, present, distinct students), so the server
     now sends those counts, computed with the exact roster rule
     (sameScope students + anyone holding a record in the lecture).
     Full rosters still come from /api/reports/register where the
     marking screens need them. */
  const studentsByScope = new Map();
  const studentMap = new Map();
  data.students.forEach((x) => {
    studentMap.set(x.id, x);
    const k = stats.scopeKey(x);
    if (!studentsByScope.has(k)) studentsByScope.set(k, []);
    studentsByScope.get(k).push(x);
  });
  const todayStudentIds = new Set();
  let presentToday = 0;
  const progressOf = (lecture) => {
    const recs = attByLecture.get(lecture.id) || [];
    const byStudent = new Map(recs.map((a) => [a.studentId, a]));
    const bucket = studentsByScope.get(stats.scopeKey(lecture)) || [];
    const inBucket = new Set(bucket.map((x) => x.id));
    let total = 0; let marked = 0; let present = 0;
    const visit = (x) => {
      total++;
      todayStudentIds.add(x.id);
      const rec = byStudent.get(x.id);
      if (rec && rec.status) {
        marked++;
        if (rec.status === 'Present' || rec.status === 'Late') { present++; presentToday++; }
      }
    };
    bucket.forEach((x) => { if (stats.sameScope(lecture, x) || byStudent.has(x.id)) visit(x); });
    byStudent.forEach((rec, sid) => {
      if (inBucket.has(sid)) return;
      const x = studentMap.get(sid);
      if (x) visit(x);
    });
    return { rosterTotal: total, rosterMarked: marked, rosterPresent: present };
  };
  const todayLectures = data.lectures
    .filter((l) => l.date === today && (!teacherId || l.teacherId === teacherId))
    .sort((a, b) => a.subject.localeCompare(b.subject))
    .map((l) => ({ ...l, ...progressOf(l) }));
  const todaySummary = { classStudents: todayStudentIds.size, presentToday };
  const canReports = !isTeacher || actorCan(req, 'canViewReports');
  let absentToday = null;
  if (canReports) {
    const ids = new Set(todayLectures.map((l) => l.id));
    const seen = new Set();
    data.attendance.forEach((a) => {
      if (ids.has(a.lectureId) && a.status === 'Absent') seen.add(a.studentId);
    });
    absentToday = seen.size;
  }
  /* Daily present-% series (week Mon-Fri + month-to-date), computed
     here from the same load — replaces one register request per day. */
  const lecturesByDate = new Map();
  data.lectures.forEach((l) => {
    if (teacherId && l.teacherId !== teacherId) return;
    if (!lecturesByDate.has(l.date)) lecturesByDate.set(l.date, []);
    lecturesByDate.get(l.date).push(l);
  });
  const seriesFor = (dates) => dates.map((date) => {
    let present = 0; let marked = 0;
    (lecturesByDate.get(date) || []).forEach((l) => {
      (attByLecture.get(l.id) || []).forEach((a) => {
        if (a.status) { marked++; if (a.status === 'Present' || a.status === 'Late') present++; }
      });
    });
    return { date, present, marked, pct: marked ? Math.round((present / marked) * 1000) / 10 : null };
  }).filter((d) => d.marked > 0);
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const todayDate = new Date(`${today}T12:00:00Z`);
  const monday = new Date(todayDate); monday.setUTCDate(todayDate.getUTCDate() - ((todayDate.getUTCDay() + 6) % 7));
  const weekDates = [];
  for (let i = 0; i < 5; i++) {
    const d = new Date(monday); d.setUTCDate(monday.getUTCDate() + i);
    if (fmt(d) <= today) weekDates.push(fmt(d));
  }
  const monthDates = [];
  for (let day = 1; day <= todayDate.getUTCDate(); day++) {
    monthDates.push(fmt(new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), day))));
  }
  const role = req.actor.role;
  const newsItems = (role === 'admin' ? newsList() : newsList().filter((n) => newsVisibleTo(role, n)));
  const news = newsSorted(newsItems).map(newsView).filter((n) => !n.archived && !n.expired && !n.scheduled).slice(0, 3);
  let leaves = db().leaves || [];
  if (isTeacher) {
    const tas = await tasPromise;
    leaves = leaves.filter((l) => studentScopeAssigned(req.actor.record, studentById(l.studentId), tas))
      .map((l) => (({ gcRoll, ...rest }) => rest)(l));
  }
  const recentLeaves = leaves.slice()
    .sort((a, b) => String(b.signedAt || b.appliedOn || '').localeCompare(String(a.signedAt || a.appliedOn || '')))
    .slice(0, 4);
  const recentAudit = await recentAuditPromise;
  /* One shared attendance index for overview + class/teacher views
     (each used to rebuild the 60k-record map at college scale). */
  const sharedIdx = stats.buildIndex(data);
  res.json({
    ok: true,
    overview: overviewPayload(data, { f: { department: '', session: '', shift: '' }, teacherId, idx: sharedIdx }),
    classAttendance: await classAttendancePayload(req, data, isTeacher ? await tasPromise : null, sharedIdx),
    absentToday,
    todayLectures,
    todaySummary,
    series: { week: seriesFor(weekDates), month: seriesFor(monthDates) },
    news,
    activity: { leaves: recentLeaves, audit: recentAudit },
  });
}));

/* ------------------------------ Reports ----------------------------- */

app.get('/api/reports/register', ah(async (req, res) => {
  /* Operational register (dashboard + My Lectures), already scoped to
     the teacher's own lectures by the token — not part of the
     canViewReports toggle, which gates the Reports Center + exports. */
  if (!requireStaff(req, res)) return;
  const date = req.query.date || todayStr();
  const f = { department: req.query.department || '', session: req.query.session || '', shift: req.query.shift || '' };
  const subject = req.query.subject || '';
  const teacherId = ownTeacherScope(req) || '';
  const lectures = (await records.listLectures())
    .filter((l) => l.date === date && inScope(l, f) && (!subject || l.subject === subject) && (!teacherId || l.teacherId === teacherId))
    .sort((a, b) => a.subject.localeCompare(b.subject));
  const out = await Promise.all(lectures.map(async (l) => ({ ...l, roster: await scopeRosterForActor(l, req.actor.role) })));
  res.json({ ok: true, date, lectures: out });
}));

/* Phase 2 security verification: the defaulter/absent lists used to
   embed the RAW student record — password hash and GC Roll included —
   in a response teachers can read. Callers now pass the actor role
   and every embedded student goes through safeStudent (hash always
   stripped; GC Roll admin-only, exactly like bootstrap/summary). */
async function scopedStudentPercentages(data, f, subject, teacherId, actorRole) {
  const idx = stats.buildIndex(data);
  const policy = stats.policyOf(data);
  const rowIndex = stats.makeRowIndex(data.lectures.filter(
    (l) => (!subject || l.subject === subject) && (!teacherId || l.teacherId === teacherId)
  ));
  return data.students.filter((x) => inScope(x, f)).map((x) => {
    /* sameScope filter preserves this endpoint's historic lecture set
       exactly (it pre-filtered by sameScope before the scaling fix). */
    const agg = stats.summarise(stats.studentRowsIndexed(idx, x, rowIndex).filter((r) => stats.sameScope(r.lecture, x)), policy);
    return {
      student: safeStudent(x, { gcRoll: actorRole !== 'teacher', qr: actorRole !== 'teacher' }), present: agg.present, late: agg.late, absent: agg.absent, leave: agg.leave,
      notMarked: agg.notMarked, total: agg.eligible, attended: agg.attended, percentage: agg.percentage,
    };
  });
}

app.get('/api/reports/defaulters', ah(async (req, res) => {
  if (!requireReportAccess(req, res)) return;
  const f = { department: req.query.department || '', session: req.query.session || '', shift: req.query.shift || '' };
  const subject = req.query.subject || '';
  const teacherId = req.actor.role === 'teacher' ? req.actor.id : '';
  const threshold = defaulterThreshold();
  const data = await dataView();
  const list = (await scopedStudentPercentages(data, f, subject, teacherId, req.actor.role))
    .filter((x) => stats.belowThreshold(x.attended, x.total, threshold))
    .sort((a, b) => a.percentage - b.percentage);
  res.json({ ok: true, defaulters: list, threshold });
}));

app.get('/api/reports/absent-today', ah(async (req, res) => {
  if (!requireReportAccess(req, res)) return;
  const today = todayStr();
  const f = { department: req.query.department || '', session: req.query.session || '', shift: req.query.shift || '' };
  const teacherId = req.actor.role === 'teacher' ? req.actor.id : '';
  const data = await dataView();
  const todayLectures = data.lectures.filter((l) => l.date === today && inScope(l, f) && (!teacherId || l.teacherId === teacherId));
  const ids = new Set(todayLectures.map((l) => l.id));
  const byId = new Map(todayLectures.map((l) => [l.id, l]));
  const absentRecs = data.attendance.filter((a) => ids.has(a.lectureId) && a.status === 'Absent');
  const seen = new Map();
  absentRecs.forEach((a) => {
    const st = studentById(a.studentId);
    if (st && !seen.has(st.id)) seen.set(st.id, { student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher', qr: req.actor.role !== 'teacher' }), subject: (byId.get(a.lectureId) || {}).subject || '' });
  });
  res.json({ ok: true, date: today, absent: [...seen.values()] });
}));

/* Range report behind the Reports Center: detailed rows (one per student
   per eligible lecture, "Not Marked" rows synthesised), per-student
   summary, teacher-wise and monthly aggregates — all filters combined
   server-side. Teachers are scoped to their own lectures by the token. */
app.get('/api/reports/query', ah(async (req, res) => {
  if (!requireReportAccess(req, res)) return;
  const actorTeacherId = req.actor.role === 'teacher' ? req.actor.id : null;
  const filters = {
    from: req.query.from || '', to: req.query.to || '',
    department: req.query.department || '', session: req.query.session || '',
    semester: req.query.semester || '', shift: req.query.shift || '',
    subject: req.query.subject || '', teacherId: req.query.teacherId || '',
    status: req.query.status || '', collegeRoll: req.query.collegeRoll || '',
    threshold: defaulterThreshold(),
    /* Phase C (item 10): detailed-row pagination/sort/search —
       only applied when page parameters are present. */
    page: req.query.page, pageSize: req.query.pageSize,
    sort: req.query.sort, order: req.query.order, search: req.query.search,
  };
  const result = stats.runReportQuery(await dataView(), filters, actorTeacherId);
  const { allRows, ...pub } = result; // allRows is an internal aggregate input — not sent twice
  res.json({ ok: true, ...pub });
}));

/* ------------------------------ Exports ----------------------------- */
/* Server-side, so role scoping applies: staff only (a student token
   gets 403), teachers export only their own lectures' data. Every
   download is written to the export history. */

function exportFiltersFrom(req) {
  return {
    from: req.query.from || '', to: req.query.to || '',
    department: req.query.department || '', session: req.query.session || '',
    semester: req.query.semester || '', shift: req.query.shift || '',
    subject: req.query.subject || '', teacherId: req.query.teacherId || '',
    status: req.query.status || '', collegeRoll: req.query.collegeRoll || '',
    threshold: defaulterThreshold(),
  };
}

app.get('/api/exports/preview', ah(async (req, res) => {
  if (!requireExportAccess(req, res)) return;
  const type = String(req.query.type || 'summary');
  const actorTeacherId = req.actor.role === 'teacher' ? req.actor.id : null;
  const prepared = exportLib.prepareExport(await dataView(), type, exportFiltersFrom(req), actorTeacherId);
  if (!prepared) return res.status(400).json({ ok: false, error: `Unknown export type "${type}"` });
  res.json({ ok: true, type, count: prepared.count, sample: prepared.sample, headers: prepared.headers, filename: prepared.filename, filtersLine: prepared.filtersLine });
}));

app.get('/api/exports/download', async (req, res) => {
  if (!requireExportAccess(req, res)) return;
  const type = String(req.query.type || 'summary');
  const format = String(req.query.format || 'csv').toLowerCase();
  if (!['csv', 'xlsx', 'pdf'].includes(format)) return res.status(400).json({ ok: false, error: `Unknown export format "${format}"` });
  const actorTeacherId = req.actor.role === 'teacher' ? req.actor.id : null;
  const prepared = exportLib.prepareExport(await dataView(), type, exportFiltersFrom(req), actorTeacherId);
  if (!prepared) return res.status(400).json({ ok: false, error: `Unknown export type "${type}"` });

  if (!Array.isArray(db().exports)) db().exports = [];
  if (!db().counters) db().counters = {};
  db().counters.export = (db().counters.export || 0) + 1;
  db().exports.push({
    id: `EXP-${db().counters.export}`,
    at: new Date().toISOString(),
    byRole: req.actor.role, byId: req.actor.id, byName: req.actor.name,
    type, format, filters: prepared.filtersLine, rowCount: prepared.count,
  });
  /* Phase 7 sweep (G-17): downloads are also written to the audit
     log (the export history above remains the detailed record). */
  await addAudit({
    type: 'export', ...auditActor(req), count: prepared.count,
    reason: `Report exported: ${type} (${format}) — ${prepared.count} row(s); ${prepared.filtersLine}`,
  });
  store.persist();

  const filename = `${prepared.filename}.${format}`;
  try {
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', contentDisposition(`${filename}`));
      return res.send(exportLib.csvBuffer(prepared));
    }
    if (format === 'xlsx') {
      const buf = await exportLib.xlsxBuffer(prepared);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', contentDisposition(`${filename}`));
      return res.send(buf);
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', contentDisposition(`${filename}`));
    return exportLib.pdfToResponse(prepared, res, {
      byName: req.actor.name, byRole: req.actor.role,
      at: new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi' }),
    });
  } catch (err) {
    if (!res.headersSent) return res.status(500).json({ ok: false, error: `Export failed: ${err.message}` });
    res.end();
  }
});

app.get('/api/exports/history', (req, res) => {
  if (!requireReportAccess(req, res)) return;
  const all = Array.isArray(db().exports) ? [...db().exports].reverse() : [];
  const list = req.actor.role === 'admin' ? all : all.filter((e) => e.byId === req.actor.id && e.byRole === req.actor.role);
  res.json({ ok: true, history: list.slice(0, 200) });
});

/* --------------------------- Student view --------------------------- */

/* Phase 7 (G-05): the student's own Profile write — the ONLY field a
   student may change himself is his contact phone. Academic fields
   are read-only for students (staff edit them via PUT
   /api/students/:id). Validated, persisted and audited. */
app.put('/api/student/profile', ah(async (req, res) => {
  if (req.actor.role !== 'student') {
    return res.status(403).json({ ok: false, error: 'Forbidden — only a student can edit his own profile.' });
  }
  const s = studentById(req.actor.id);
  if (!s) return res.status(404).json({ ok: false, error: 'Student not found' });
  const body = req.body || {};
  const changes = [];
  if (body.phone !== undefined) {
    const rawPhone = String(body.phone || '').trim();
    if (!rawPhone) return res.status(400).json({ ok: false, error: 'Phone is required.' });
    const phone = canonicalPkPhone(rawPhone);
    if (!phone) return res.status(400).json({ ok: false, error: PHONE_ERROR });
    if (phone !== s.phone) { changes.push({ field: 'phone', from: s.phone ?? '', to: phone }); s.phone = phone; }
  }
  if (body.email !== undefined) {
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ ok: false, error: 'Email is required.' });
    if (!mfa.isValidEmail(email)) return res.status(400).json({ ok: false, error: 'Email address does not look valid.' });
    if (emailTakenByAnother(email, { kind: 'student', id: s.id })) return res.status(409).json({ ok: false, error: 'This email is already registered to another account.' });
    if (email !== String(s.email || '')) { changes.push({ field: 'email', from: s.email ?? '', to: email }); s.email = email; }
  }
  if (!changes.length) return res.json({ ok: true, student: safeStudent(s), unchanged: true });
  store.persist();
  await store.saveNow();
  await addAudit({
    type: 'student-profile-update', ...auditActor(req),
    studentId: s.id, collegeRoll: s.collegeRoll,
    changes,
    reason: `Student updated his own ${changes.map((c) => c.field).join(' and ')} from his Profile screen`,
  });
  store.persist();
  res.json({ ok: true, student: safeStudent(s) });
}));

/* Teacher's own profile write — email + phone (owner 2026-12-14:
   email collected from everyone; existing teachers without an
   email add it here, never locked out). Email is where the
   password-reset OTP goes, so it cannot be cleared once set. */
app.put('/api/teacher/profile', ah(async (req, res) => {
  if (req.actor.role !== 'teacher') {
    return res.status(403).json({ ok: false, error: 'Forbidden — only a teacher can edit his own profile.' });
  }
  const t = req.actor.record;
  const body = req.body || {};
  const changes = [];
  if (body.email !== undefined) {
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ ok: false, error: 'Email is required.' });
    if (!mfa.isValidEmail(email)) return res.status(400).json({ ok: false, error: 'Email address does not look valid.' });
    if (email !== String(t.email || '')) {
      /* The email receives password-reset OTPs, so changing it
         (including setting it the first time) requires proving the
         current password — a hijacked session alone must not be
         able to redirect account recovery. Throttled like every
         other password re-check; the change is audit-logged below. */
      if (!(await recheckGate(req, res))) return;
      const presented = body.currentPassword !== undefined ? body.currentPassword : body.password;
      if (!presented || !verifyPassword(presented, t.password)) {
        await recheckFailure(req);
        return res.status(403).json({ ok: false, error: 'Enter your current password to change your email address.' });
      }
      await recheckSuccess(req);
      changes.push({ field: 'email', from: t.email ?? '', to: email }); t.email = email; delete t.passwordResetOtp; delete t.passwordReset; delete t.passwordResetToken;
    }
  }
  if (body.phone !== undefined) {
    const rawPhone = String(body.phone || '').trim();
    const canon = rawPhone ? canonicalPkPhone(rawPhone) : '';
    if (rawPhone && !canon) return res.status(400).json({ ok: false, error: PHONE_ERROR });
    if (canon !== String(t.phone || '')) { changes.push({ field: 'phone', from: t.phone ?? '', to: canon }); t.phone = canon; }
  }
  const { password: _pw, passwordResetOtp: _otp, passwordReset: _pr, passwordResetToken: _prt, ...safe } = t;
  if (!changes.length) return res.json({ ok: true, teacher: safe, unchanged: true });
  store.persist();
  await store.saveNow();
  await addAudit({
    type: 'teacher-profile-update', ...auditActor(req),
    changes,
    reason: `Teacher updated his own ${changes.map((c) => c.field).join(' and ')} from My Account`,
  });
  store.persist();
  res.json({ ok: true, teacher: safe });
}));

app.get('/api/student/:id/summary', ah(async (req, res) => {
  // A student may read only his own summary; staff may read any.
  if (req.actor.role === 'student' && req.actor.id !== req.params.id) {
    return res.status(403).json({ ok: false, error: 'Forbidden — students can only view their own attendance.' });
  }
  const s = studentById(req.params.id);
  if (!s) return res.status(404).json({ ok: false, error: 'Student not found' });
  /* GAP-006: a teacher reads summaries only for students in his
     assigned classes. GAP-008: the response to a teacher must not
     carry the student's GC Roll (an activation identity proof) or
     any password material — the leak this endpoint used to have. */
  if (req.actor.role === 'teacher' && !studentScopeAssigned(req.actor.record, s, await loadTeachingAssignments())) {
    return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
  }
  const forTeacher = req.actor.role === 'teacher';
  const data = await dataView();
  const idx = stats.buildIndex(data);
  const attendedLectureIds = new Set(data.attendance.filter((a) => a.studentId === s.id).map((a) => a.lectureId));
  const lectures = data.lectures
    .filter((l) => stats.sameScope(l, s) || attendedLectureIds.has(l.id))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  const recMap = new Map();
  data.attendance.forEach((a) => { if (a.studentId === s.id) recMap.set(a.lectureId, a); });
  const recOf = (lecId) => recMap.get(lecId);
  /* Phase 7 (G-15): every row also carries the lecture's lifecycle
     status as `lectureStatus`. A Cancelled lecture is NOT presented
     as a student status — its `status` is null and the client
     renders the row from lectureStatus instead. (Previously the
     lecture's own status field was overwritten by the student's
     record status; the lifecycle value now travels separately.) */
  const withStatus = lectures.map((l) => {
    const ls = lectureStatus(l);
    return {
      ...l,
      lectureStatus: ls,
      status: ls === 'Cancelled' ? null : ((recOf(l.id) || {}).status || 'Not Marked'),
    };
  });

  const agg = stats.studentStats(data, idx, s, lectures);
  const overall = {
    present: agg.present, late: agg.late, absent: agg.absent, leave: agg.leave,
    notMarked: agg.notMarked, attended: agg.attended, total: agg.eligible, percentage: agg.percentage,
  };

  const subjects = [...new Set(lectures.map((l) => l.subject))].map((name) => {
    const sub = stats.studentStats(data, idx, s, lectures.filter((l) => l.subject === name));
    return {
      name, present: sub.present, late: sub.late, absent: sub.absent, leave: sub.leave,
      attended: sub.attended, total: sub.eligible, percentage: sub.percentage,
    };
  });

  const today = todayStr();
  /* Phase 7 filters (from / to / subject / status) apply to the
     HISTORY list only — overall and subjectWise stay whole. The
     status filter matches the student's record status (or
     'Cancelled' for cancelled lectures, via lectureStatus). */
  const q = req.query || {};
  const history = withStatus.filter((l) =>
    (!q.from || l.date >= String(q.from)) &&
    (!q.to || l.date <= String(q.to)) &&
    (!q.subject || l.subject === String(q.subject)) &&
    (!q.status || (String(q.status) === 'Cancelled' ? l.lectureStatus === 'Cancelled' : l.status === String(q.status))));
  res.json({
    ok: true,
    student: safeStudent(s, { gcRoll: !forTeacher, qr: !forTeacher }),
    /* Phase 7 (G-15): the CONFIGURED defaulter threshold, so the
       portal's warning chips never hardcode 75. */
    threshold: defaulterThreshold(),
    overall,
    subjects,
    todayLectures: withStatus.filter((l) => l.date === today),
    history,
    leaves: data.leaves.filter((l) => l.studentId === s.id)
      .map((l) => (forTeacher ? (({ gcRoll, ...rest }) => rest)(l) : l)),
    /* Phase 5: the active calculation policy (so the portal can label
       Late correctly) and the student's own correction requests. */
    policy: stats.policyOf(data),
    disputes: disputesList().filter((d) => d.studentId === s.id)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
  });
}));


/* Student My Academics (owner 2026-12-19): own enrollment only,
   subjects from published timetable/offerings, credit-hour units
   (required = creditHours x unitsPerCreditHour, completed = Closed
   lectures only). Identity derived from session, never client ID. */
app.get('/api/student/academics', ah(async (req, res) => {
  if (!req.actor || req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Students only.' });
  const st = req.actor.record;
  const plan = await creditHourPlan({ department: st.department, programme: st.program, session: st.session, semester: st.semester, shift: st.shift });
  const rows = plan.rows.filter((r) => !r.groupId || r.groupId === st.groupId);
  const bySubject = new Map(rows.map((r) => [r.subjectId || r.subject, r]));
  const offerings = (await records.listOfferings()).filter((o) => o.active !== false
    && ttSame(o.department, st.department) && ttSame(o.programme, st.program)
    && ttSame(o.session, st.session) && ttSame(o.semester, st.semester) && ttSame(o.shift, st.shift)
    && (!o.groupId || o.groupId === st.groupId));
  for (const o of offerings) {
    const key = o.subjectId || o.subjectName;
    if (bySubject.has(key)) continue;
    const subj = (db().subjects || []).find((x) => x.id === o.subjectId) || {};
    const required = requiredLectureUnits(subj.creditHours);
    bySubject.set(key, { subjectId: o.subjectId || null, subject: o.subjectName, subjectCode: o.subjectCode || subj.code || '',
      creditHours: subj.creditHours ?? null, lectureType: subj.subjectType || 'Theory', teachers: [], rooms: [],
      weeklyUnits: 0, requiredUnits: required, scheduledUnits: 0, completedUnits: 0,
      remainingUnits: required, progressPercent: required ? 0 : null, groupName: o.groupName || '' });
  }
  /* Fallback: subjects the student actually has lectures for
     (class scope), so My Academics is never empty when teaching
     exists even before a timetable entry is published. */
  for (const l of await records.listLectures({})) {
    if (!stats.sameScope(l, st)) continue;
    const key = l.subjectId || l.subject;
    if (!key) continue;
    if (!bySubject.has(key)) {
      const subj = (db().subjects || []).find((x) => x.id === l.subjectId)
        || (db().subjects || []).find((x) => x.name === l.subject) || {};
      const required = requiredLectureUnits(subj.creditHours);
      bySubject.set(key, { subjectId: l.subjectId || subj.id || null, subject: l.subject,
        subjectCode: l.subjectCode || subj.code || '', creditHours: subj.creditHours ?? null,
        lectureType: subj.subjectType || 'Theory', teachers: [], rooms: [], weeklyUnits: 0,
        requiredUnits: required, scheduledUnits: 0, completedUnits: 0,
        remainingUnits: required, progressPercent: required ? 0 : null, groupName: '' });
    }
    const row = bySubject.get(key);
    if (l.teacherName && !row.teachers.includes(l.teacherName)) row.teachers.push(l.teacherName);
    if (lectureStatus(l) === 'Closed' && !row.entryIds) {
      row.completedUnits = (row.completedUnits || 0) + lectureUnitsOf(l);
      if (row.requiredUnits != null) {
        row.remainingUnits = Math.max(0, row.requiredUnits - row.completedUnits);
        row.progressPercent = row.requiredUnits ? Math.round((row.completedUnits / row.requiredUnits) * 1000) / 10 : null;
      }
    }
  }
  const subjects = [...bySubject.values()].map((r) => {
    const subj = (db().subjects || []).find((x) => x.id === r.subjectId) || {};
    return { subjectId: r.subjectId, subject: r.subject, subjectCode: r.subjectCode || '',
      creditHours: r.creditHours ?? null, subjectType: subj.subjectType || r.lectureType || 'Theory',
      teachers: r.teachers || [], rooms: r.rooms || [], weeklyUnits: r.weeklyUnits || 0,
      requiredUnits: r.requiredUnits ?? null, scheduledUnits: r.scheduledUnits || 0,
      completedUnits: r.completedUnits || 0, remainingUnits: r.remainingUnits ?? null,
      progressPercent: r.progressPercent ?? null, warning: r.warning || null };
  }).sort((a, b) => String(a.subject).localeCompare(String(b.subject)));
  const semRec = academicList('semesters').find((x) => ttSame(x.name, st.semester) || ttSame(x.number, st.semester)) || {};
  const sesRec = academicList('sessions').find((x) => ttSame(x.name, st.session)) || {};
  res.json({ ok: true,
    enrollment: { studentId: st.id, collegeRoll: st.collegeRoll, gcRoll: st.gcRoll || '', name: st.name,
      department: st.department, program: st.program, session: st.session, semester: st.semester,
      shift: st.shift, groupName: st.groupName || '', active: st.active !== false },
    semester: { name: st.semester, startDate: semRec.startDate || sesRec.startDate || null,
      endDate: semRec.endDate || sesRec.endDate || null, teachingWeeks: plan.teachingWeeks,
      lectureUnitsPerCreditHour: plan.lectureUnitsPerCreditHour,
      totalCreditHours: subjects.reduce((a, x) => a + (Number(x.creditHours) || 0), 0),
      subjectCount: subjects.length },
    subjects });
}));

/* ------------------------------- Leaves ----------------------------- */

/* Phase 5 (leave document upload, G-16 second half): a student may
   attach ONE supporting document (medical certificate etc.) to a
   leave application — PDF/JPG/PNG, at most 5 MB. Type is verified
   server-side by MAGIC BYTES, never by extension or claimed MIME
   alone, and the extension must agree with the real type. Bytes
   live in the records layer's leavedocuments collection (own
   Mongo collection; no new paid service). Honest caps: 5 MB per
   file, one file per application, 20 documents per student — the
   free Atlas tier is 512 MB total, shared with all college data,
   so documents are deliberately small and few. Download is
   authorized staff (Admin/HOD, assigned teacher) + the owning
   student only; upload and every access are audit-logged. */
const LEAVE_DOC_MAX_BYTES = 5 * 1024 * 1024;
const LEAVE_DOC_MAX_PER_STUDENT = 20;
function validateLeaveDocument(input) {
  if (!input || typeof input !== 'object') return { error: 'Attach the document as { fileName, dataBase64 }.' };
  const fileName = String(input.fileName || '').trim().split(/[\\/]/).pop().slice(0, 120);
  if (!fileName) return { error: 'Document file name is required.' };
  const raw = String(input.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) return { error: 'Document data is not valid base64.' };
  let buffer;
  try { buffer = Buffer.from(raw, 'base64'); } catch { return { error: 'Document data could not be decoded.' }; }
  if (!buffer.length) return { error: 'The attached document is empty.' };
  if (buffer.length > LEAVE_DOC_MAX_BYTES) {
    return { error: `Document is ${(buffer.length / 1048576).toFixed(1)} MB — the limit is 5 MB. Please compress the scan/photo and try again.` };
  }
  const head = buffer.subarray(0, 8);
  let mime = null; let exts = [];
  if (head.subarray(0, 5).equals(Buffer.from('%PDF-'))) { mime = 'application/pdf'; exts = ['.pdf']; }
  else if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) { mime = 'image/jpeg'; exts = ['.jpg', '.jpeg']; }
  else if (head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) { mime = 'image/png'; exts = ['.png']; }
  if (!mime) return { error: 'Only PDF, JPG or PNG documents are allowed — this file is none of those (checked by content, not just name).' };
  const ext = (fileName.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  if (!exts.includes(ext)) {
    return { error: `The file content is ${mime} but the name ends in "${ext || '(no extension)'}" — rename it to ${exts.join(' or ')} so staff can open it safely.` };
  }
  return { fileName, mime, size: buffer.length, buffer, dataBase64: buffer.toString('base64') };
}
const leaveDocumentMeta = (doc) => (doc ? {
  id: doc.id, fileName: doc.fileName, mime: doc.mime, size: doc.size, uploadedAt: doc.uploadedAt,
} : null);
async function attachLeaveDocument(req, leave, validated) {
  if (!db().counters) db().counters = {};
  db().counters.leaveDocument = (db().counters.leaveDocument || 0) + 1;
  const doc = await records.saveLeaveDocument({
    id: `LDOC-${db().counters.leaveDocument}`,
    leaveId: leave.id, studentId: leave.studentId,
    fileName: validated.fileName, mime: validated.mime, size: validated.size,
    dataBase64: validated.dataBase64,
    uploadedAt: new Date().toISOString(), uploadedBy: req.actor.id,
  });
  leave.document = leaveDocumentMeta(doc);
  await addAudit({
    type: 'leave-document-upload', ...auditActor(req),
    leaveId: leave.id, studentId: leave.studentId, studentName: leave.studentName, collegeRoll: leave.collegeRoll,
    reason: `Leave document attached: ${validated.fileName} (${validated.mime}, ${validated.size} bytes) on leave ${leave.id}`,
  });
  store.persist();
  return doc;
}

app.get('/api/leaves', ah(async (req, res) => {
  /* Phase 7 filters (status / from / to / studentId) apply AFTER
     the role scoping below — a caller can only ever narrow his own
     view. `from`/`to` match leaves whose range overlaps the window. */
  const q = req.query || {};
  const applyFilters = (list) => list.filter((l) =>
    (!q.status || l.status === String(q.status)) &&
    (!q.studentId || l.studentId === String(q.studentId)) &&
    (!q.from || l.toDate >= String(q.from)) &&
    (!q.to || l.fromDate <= String(q.to)));
  if (req.actor.role === 'student') {
    return res.json({ ok: true, leaves: applyFilters(db().leaves.filter((l) => l.studentId === req.actor.id)) });
  }
  /* GAP-007: a teacher sees only the leave applications of students
     in his assigned classes (and without their GC Rolls); the Super
     Admin sees all. */
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    const mine = db().leaves.filter((l) => studentScopeAssigned(req.actor.record, studentById(l.studentId), tas));
    return res.json({ ok: true, leaves: applyFilters(mine).map((l) => (({ gcRoll, ...rest }) => rest)(l)) });
  }
  res.json({ ok: true, leaves: applyFilters(db().leaves) });
}));

/* Phase 7 (G-16): a student may WITHDRAW his own still-Pending
   application. It leaves the blocking set ({Pending, Approved}) the
   moment it is withdrawn, so the same dates can be applied for
   again. Decided applications cannot be withdrawn (409). */
app.post('/api/leaves/:id/withdraw', ah(async (req, res) => {
  if (req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Only students can withdraw their own leave applications.' });
  const leave = db().leaves.find((l) => l.id === req.params.id && l.studentId === req.actor.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave not found' });
  if (leave.status !== 'Pending') {
    return res.status(409).json({ ok: false, error: `This leave has already been ${leave.status.toLowerCase()} — only a pending application can be withdrawn.` });
  }
  leave.status = 'Withdrawn';
  leave.withdrawnAt = new Date().toISOString();
  await addAudit({
    type: 'leave-withdraw', ...auditActor(req),
    leaveId: leave.id,
    studentId: leave.studentId, studentName: leave.studentName, collegeRoll: leave.collegeRoll,
    reason: `Leave application withdrawn by the student (${leave.fromDate} to ${leave.toDate})`,
  });
  const payload = {
    type: 'leave-withdrawn',
    title: 'Leave application withdrawn',
    message: `${leave.studentName} (College Roll ${leave.collegeRoll}) withdrew his ${leave.leaveType || 'leave'} application (${leave.fromDate} to ${leave.toDate}).`,
    relatedId: leave.id,
  };
  notifyAdmins(payload);
  await notifyAssignedTeachers(studentById(leave.studentId), payload);
  store.persist();
  res.json({ ok: true, leave });
}));

const LEAVE_TYPES = ['Sick Leave', 'Casual Leave', 'Emergency Leave', 'Other'];
const LEAVE_REASONS = ['Fever / Illness', 'Medical Appointment', 'Family Function', 'Family Emergency', 'Personal Work', 'Other'];

/* The leave letter's semester line ("7th Semester") derived from the
   student record's own semester value ("7th"). */
const semesterLabelOf = (s) => {
  const sem = String((s && s.semester) || '').trim();
  if (!sem) return '';
  return /semester/i.test(sem) ? sem : `${sem} Semester`;
};

app.post('/api/leaves', ah(async (req, res) => {
  // Only a student can apply, and only for himself — the record comes
  // from the session token, never from the request body.
  if (req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Only students can submit leave applications.' });
  const b = req.body || {};
  const s = req.actor.record;
  if (!b.fromDate || !b.toDate || !b.reason) return res.status(400).json({ ok: false, error: 'Fill all leave fields' });
  /* B2: strict calendar dates, bounded range, capped text. */
  if (!isDateStr(b.fromDate) || !isDateStr(b.toDate))
    return res.status(400).json({ ok: false, error: 'Leave dates must be real calendar dates (YYYY-MM-DD).' });
  if (b.toDate < b.fromDate) return res.status(400).json({ ok: false, error: 'To Date cannot be before From Date' });
  if ((new Date(b.toDate) - new Date(b.fromDate)) / 86400000 > 365)
    return res.status(400).json({ ok: false, error: 'A leave application cannot span more than 366 days — please speak to the college office.' });
  if (String(b.reason).trim().length > 200 || String(b.reasonDetail || '').trim().length > 2000)
    return res.status(400).json({ ok: false, error: 'Leave reason is too long (reason max 200 characters, detail max 2000).' });
  if (b.leaveType !== undefined && b.leaveType !== '' && !LEAVE_TYPES.includes(b.leaveType))
    return res.status(400).json({ ok: false, error: `Invalid leave type — use one of: ${LEAVE_TYPES.join(', ')}.` });
  /* Phase 5 (Spec 2 Part 12): overlapping applications are refused —
     a new application may not overlap one of the student's own
     Pending or Approved applications. Rejected (or otherwise closed)
     applications never block a fresh one. */
  const conflict = db().leaves.find((l) => l.studentId === s.id &&
    (l.status === 'Pending' || l.status === 'Approved') &&
    l.fromDate <= b.toDate && b.fromDate <= l.toDate);
  if (conflict) {
    return res.status(409).json({
      ok: false,
      error: `These dates overlap your ${conflict.status.toLowerCase()} leave application from ${conflict.fromDate} to ${conflict.toDate}. Please choose different dates, or speak to the college office about the earlier application.`,
      conflict: { id: conflict.id, status: conflict.status, fromDate: conflict.fromDate, toDate: conflict.toDate },
    });
  }
  /* Phase 5: optional supporting document — validated BEFORE the
     application is created, so a bad file never leaves a
     half-submitted leave behind. */
  let leaveDoc = null;
  if (b.document !== undefined && b.document !== null) {
    leaveDoc = validateLeaveDocument(b.document);
    if (leaveDoc.error) return res.status(400).json({ ok: false, error: leaveDoc.error });
    if ((await records.countLeaveDocumentsForStudent(s.id)) >= LEAVE_DOC_MAX_PER_STUDENT) {
      return res.status(400).json({ ok: false, error: `You already have ${LEAVE_DOC_MAX_PER_STUDENT} leave documents on record — please contact the college office before attaching more.` });
    }
  }
  const rawContact = b.contact ? String(b.contact).trim() : '';
  const contact = rawContact ? canonicalPkPhone(rawContact) : (canonicalPkPhone(s.phone) || s.phone || '');
  if (rawContact && !contact) return res.status(400).json({ ok: false, error: `Contact number: ${PHONE_ERROR}` });
  // Total days, inclusive of both the first and the last day.
  const totalDays = Math.round((new Date(b.toDate) - new Date(b.fromDate)) / 86400000) + 1;
  const leave = {
    id: `LV-${++db().counters.leave}`,
    studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll, gcRoll: s.gcRoll,
    /* Phase 5 (Spec 2 Part 12): the academic fields are LOADED FROM
       THE STUDENT'S PROFILE on the server — whatever the client sends
       for them is ignored, so an application can never claim another
       class's department/session/semester. (Leaves stored before
       this change keep the values they were submitted with.) */
    department: s.department,
    programme: s.program || '',
    session: s.session,
    shift: s.shift,
    semester: semesterLabelOf(s),
    leaveType: LEAVE_TYPES.includes(b.leaveType) ? b.leaveType : 'Other',
    fromDate: b.fromDate, toDate: b.toDate, totalDays,
    reason: LEAVE_REASONS.includes(b.reason) ? b.reason : String(b.reason).trim(),
    reasonDetail: b.reasonDetail ? String(b.reasonDetail).trim() : '',
    contact,
    status: 'Pending', decidedBy: '', decidedAt: '', decisionReason: '', decisionHistory: [],
    appliedOn: todayStr(),
    // Online submission: the application date above is set by the server at
    // submission time (never typed by the student), and the student's full
    // name is applied as his electronic signature with this timestamp.
    signedBy: s.name, signedAt: new Date().toISOString(),
    document: null,
  };
  db().leaves.push(leave);
  if (leaveDoc) {
    try {
      await attachLeaveDocument(req, leave, leaveDoc);
    } catch (err) {
      db().leaves = db().leaves.filter((l) => l.id !== leave.id);
      console.error(`[RollSync] leave document save failed (${err.message}).`);
      return res.status(500).json({ ok: false, error: 'The document could not be saved — please try submitting again.' });
    }
  }
  await addAudit({
    type: 'leave-submitted', ...auditActor(req),
    leaveId: leave.id, studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll,
    reason: `Leave application submitted: ${leave.leaveType} from ${leave.fromDate} to ${leave.toDate}${leave.document ? ' (with supporting document)' : ''}`,
  });
  store.persist();
  /* Phase 5: the Super Admin and the student's assigned teachers are
     notified of the new application. */
  const submittedMsg = {
    type: 'leave-submitted',
    title: 'New leave application',
    message: `${s.name} (College Roll ${s.collegeRoll}) applied for ${leave.leaveType} from ${leave.fromDate} to ${leave.toDate}.`,
    relatedId: leave.id,
  };
  notifyAdmins(submittedMsg);
  await notifyAssignedTeachers(s, submittedMsg);
  res.json({ ok: true, leave });
}));

/* Phase 5: attach (or replace) the document on an own still-Pending
   application — e.g. the certificate arrives after applying. */
app.post('/api/leaves/:id/document', ah(async (req, res) => {
  if (req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Only students can attach a document to their own leave application.' });
  const leave = db().leaves.find((l) => l.id === req.params.id && l.studentId === req.actor.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave not found' });
  if (leave.status !== 'Pending') {
    return res.status(409).json({ ok: false, error: `This leave has already been ${leave.status.toLowerCase()} — its document can no longer be changed.` });
  }
  const validated = validateLeaveDocument((req.body || {}).document || req.body);
  if (validated.error) return res.status(400).json({ ok: false, error: validated.error });
  if (!leave.document && (await records.countLeaveDocumentsForStudent(req.actor.id)) >= LEAVE_DOC_MAX_PER_STUDENT) {
    return res.status(400).json({ ok: false, error: `You already have ${LEAVE_DOC_MAX_PER_STUDENT} leave documents on record — please contact the college office before attaching more.` });
  }
  await attachLeaveDocument(req, leave, validated);
  res.json({ ok: true, leave });
}));

/* Phase 5: download/view the attachment. Admin/HOD, the owning
   student, or a teacher assigned to the student's class — nobody
   else (403, and the file's existence is not confirmed to others
   beyond that). Every access is audit-logged. */
app.get('/api/leaves/:id/document', ah(async (req, res) => {
  const leave = db().leaves.find((l) => l.id === req.params.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave not found' });
  const role = req.actor.role;
  let allowed = role === 'admin' || (role === 'student' && leave.studentId === req.actor.id);
  if (!allowed && role === 'teacher') {
    allowed = studentScopeAssigned(req.actor.record, studentById(leave.studentId), await loadTeachingAssignments());
  }
  if (!allowed) return res.status(403).json({ ok: false, error: 'You are not authorized to view this leave document.' });
  const doc = await records.getLeaveDocumentByLeaveId(leave.id);
  if (!doc) return res.status(404).json({ ok: false, error: 'No document is attached to this leave application.' });
  await addAudit({
    type: 'leave-document-access', ...auditActor(req),
    leaveId: leave.id, studentId: leave.studentId, studentName: leave.studentName, collegeRoll: leave.collegeRoll,
    reason: `Leave document viewed/downloaded: ${doc.fileName} on leave ${leave.id}`,
  });
  store.persist();
  const buffer = Buffer.from(doc.dataBase64, 'base64');
  res.setHeader('Content-Type', doc.mime);
  res.setHeader('Content-Length', buffer.length);
  res.setHeader('Content-Disposition', contentDisposition(doc.fileName));
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buffer);
}));

/* Lectures a leave decision can touch: the student's own class scope,
   inside the leave's date range, never Cancelled (a cancelled lecture
   is not an attendance session). */
async function leaveLecturesFor(st, leave) {
  return (await records.listLectures()).filter((l) => stats.sameScope(l, st) &&
    l.date >= leave.fromDate && l.date <= leave.toDate && lectureStatus(l) !== 'Cancelled');
}

/* Approval effects — shared by the decision endpoint and the Admin
   override, so both paths behave identically: an Absent recorded
   before the approval becomes Leave (audit-logged), a missing record
   is synthesized as Leave. Every record the approval touches is
   STAMPED with the leave's id and how it came to be ('created' /
   'converted') — the stamp is what lets a later override back to
   Rejected reverse exactly these effects and nothing else. Present
   records are never touched. */
async function applyLeaveApprovalEffects(req, leave) {
  const st = studentById(leave.studentId);
  if (!st) return;
  for (const l of await leaveLecturesFor(st, leave)) {
    const rec = await records.findAttendance(l.id, st.id);
    if (!rec) {
      /* B2: no synthesized row for a not-yet-held lecture. */
      if (lectureStatus(l) !== 'Closed') continue;
      await records.insertAttendance({ id: `ATT-${++db().counters.attendance}`, lectureId: l.id, studentId: st.id, status: 'Leave', leaveId: leave.id, leaveOrigin: 'created', method: 'Leave', attendanceSource: 'Leave', markedAt: new Date().toISOString() });
    } else if (rec.status === 'Absent') {
      // An Absent recorded before the approval becomes Leave, and
      // the conversion is written to the audit log.
      await records.updateAttendance(rec.id, { status: 'Leave', leaveId: leave.id, leaveOrigin: 'converted' });
      await addAudit({
        type: 'leave-conversion', ...auditActor(req),
        studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
        lectureId: l.id, ...lectureSnapshot(l), oldStatus: 'Absent', newStatus: 'Leave', reason: 'Approved leave',
      });
    }
  }
}

/* Reversal — an Admin override of an approval back to Rejected. Only
   records STAMPED with this leave's id and still showing Leave are
   touched: synthesized records are removed, converted records return
   to Absent, and every adjustment is audit-logged. A record changed
   since (e.g. corrected to Present) is never touched, and neither is
   a Cancelled lecture (excluded by leaveLecturesFor). Records from
   before stamping existed carry no leaveId and are left alone —
   their provenance cannot be proven. */
async function reverseLeaveApprovalEffects(req, leave) {
  const st = studentById(leave.studentId);
  if (!st) return;
  for (const l of await leaveLecturesFor(st, leave)) {
    const rec = await records.findAttendance(l.id, st.id);
    if (!rec || rec.leaveId !== leave.id || rec.status !== 'Leave') continue;
    if (rec.leaveOrigin === 'created') {
      await records.removeAttendance(rec.id);
      await addAudit({
        type: 'leave-reversal', ...auditActor(req),
        studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
        lectureId: l.id, ...lectureSnapshot(l), oldStatus: 'Leave', newStatus: 'Not Marked',
        reason: `Leave ${leave.id} approval overridden to Rejected — the Leave record the approval created was removed`,
      });
    } else {
      await records.updateAttendance(rec.id, { status: 'Absent', leaveId: null, leaveOrigin: null });
      await addAudit({
        type: 'leave-reversal', ...auditActor(req),
        studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
        lectureId: l.id, ...lectureSnapshot(l), oldStatus: 'Leave', newStatus: 'Absent',
        reason: `Leave ${leave.id} approval overridden to Rejected — the record the approval converted was restored to Absent`,
      });
    }
  }
}

app.post('/api/leaves/:id/decision', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const leave = db().leaves.find((l) => l.id === req.params.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave not found' });
  /* GAP-007: a teacher decides only his assigned students' leaves,
     and only when his leave-approval toggle is on (Spec 2 Part 12:
     the approver is the authorized teacher of the student's class). */
  if (req.actor.role === 'teacher') {
    if (!actorCan(req, 'canApproveLeaves')) {
      return res.status(403).json({ ok: false, error: 'Leave approval is disabled for your account — contact the Super Admin.' });
    }
    if (!studentScopeAssigned(req.actor.record, studentById(leave.studentId), await loadTeachingAssignments())) {
      return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
    }
  }
  /* Double-decision guard: an already-decided application cannot be
     decided again — the ONLY way to change a decision is the Super
     Admin's override below, with its mandatory reason and history. */
  if (leave.status !== 'Pending') {
    return res.status(409).json({ ok: false, error: `This leave has already been ${leave.status.toLowerCase()} — it cannot be decided again.` });
  }
  const decision = req.body && req.body.status;
  if (!['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Invalid decision' });
  /* Phase 9A (Final Audit §7): rejection remarks are mandatory —
     the student must be told why. Mirrors dispute rejection.
     Approval remarks stay optional. */
  const decisionReason = String((req.body && req.body.reason) || '').trim();
  if (decisionReason.length > 1000) return res.status(400).json({ ok: false, error: 'Remarks are too long (max 1000 characters).' });
  if (decision === 'Rejected' && !decisionReason) {
    return res.status(400).json({ ok: false, error: 'Remarks are required when rejecting a leave application — tell the student why.' });
  }
  if (!Array.isArray(leave.decisionHistory)) leave.decisionHistory = [];
  leave.status = decision;
  leave.decidedBy = req.actor.name; // from the token — never the request body
  leave.decidedAt = new Date().toISOString();
  leave.decisionReason = decisionReason;
  await addAudit({
    type: 'leave-decision', ...auditActor(req),
    leaveId: leave.id, decision,
    studentId: leave.studentId, studentName: leave.studentName, collegeRoll: leave.collegeRoll,
    reason: `Leave ${decision.toLowerCase()} (${leave.fromDate} to ${leave.toDate})`,
  });
  if (decision === 'Approved') await applyLeaveApprovalEffects(req, leave);
  /* Phase 5: the student is notified of the decision, and a rejection
     may have pushed him below the attendance threshold. */
  notifyStudent(studentById(leave.studentId), {
    type: 'leave-decided',
    title: `Leave ${decision.toLowerCase()}`,
    message: `Your ${leave.leaveType || 'leave'} application (${leave.fromDate} to ${leave.toDate}) was ${decision.toLowerCase()} by ${req.actor.name}.`,
    relatedId: leave.id,
  });
  await maybeWarnLowAttendance(leave.studentId);
  store.persist();
  res.json({ ok: true, leave });
}));

/* Phase 5: the formal Admin override. The Super Admin — and only the
   Super Admin — may change an already-made decision, and only with
   a mandatory reason. The previous decision is preserved on the
   record's decisionHistory (original first, then every override);
   status/decidedBy/decisionReason always reflect the LATEST
   decision, and the attendance effects follow it: overriding to
   Approved applies the conversion, overriding to Rejected reverses
   it. Teachers keep the double-decision 409 above — this endpoint
   is the single exception path. */
app.post('/api/leaves/:id/override', ah(async (req, res) => {
  invalidateDataView();
  if (!requireAdmin(req, res)) return;
  const leave = db().leaves.find((l) => l.id === req.params.id);
  if (!leave) return res.status(404).json({ ok: false, error: 'Leave not found' });
  const decision = req.body && req.body.status;
  if (!['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Invalid decision' });
  const reason = String((req.body && req.body.reason) || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required to override a leave decision.' });
  if (leave.status === 'Pending') {
    return res.status(400).json({ ok: false, error: 'This leave is still pending — decide it with the normal Approve / Reject action. Override is only for changing a decision already made.' });
  }
  if (!['Approved', 'Rejected'].includes(leave.status)) {
    return res.status(400).json({ ok: false, error: `A leave in status "${leave.status}" cannot be overridden.` });
  }
  if (decision === leave.status) {
    return res.status(409).json({ ok: false, error: `This leave is already ${leave.status.toLowerCase()} — an override must change the decision.` });
  }
  if (!Array.isArray(leave.decisionHistory)) leave.decisionHistory = [];
  const previous = leave.status;
  leave.decisionHistory.push({
    decidedBy: leave.decidedBy || '', decision: previous,
    reason: leave.decisionReason || '', at: leave.decidedAt || '',
  });
  leave.status = decision;
  leave.decidedBy = req.actor.name;
  leave.decidedAt = new Date().toISOString();
  leave.decisionReason = reason;
  await addAudit({
    type: 'leave-override', ...auditActor(req),
    leaveId: leave.id, decision,
    studentId: leave.studentId, studentName: leave.studentName, collegeRoll: leave.collegeRoll,
    oldDecision: previous, newDecision: decision,
    reason: `Leave decision overridden (${previous} → ${decision}): ${reason}`,
  });
  if (decision === 'Approved') await applyLeaveApprovalEffects(req, leave);
  else await reverseLeaveApprovalEffects(req, leave);
  notifyStudent(studentById(leave.studentId), {
    type: 'leave-decided',
    title: `Leave decision changed — now ${decision.toLowerCase()}`,
    message: `The decision on your ${leave.leaveType || 'leave'} application (${leave.fromDate} to ${leave.toDate}) was changed to ${decision.toLowerCase()} by the Super Admin. Reason: ${reason}`,
    relatedId: leave.id,
  });
  await maybeWarnLowAttendance(leave.studentId);
  store.persist();
  res.json({ ok: true, leave });
}));

/* ---------------- Phase 5: notifications API ---------------------- */
/* Every route is scoped to the CALLER's own identity from the
   session token — there is no parameter that could name another
   user. Marking a notification that is not yours answers 404, so
   the existence of other users' notifications is never revealed. */
/* Phase 5: a bell announcement is visible only inside its window
   (visibleFrom … expiresAt; date-only values span whole college
   days, like news expiry). Expired announcements disappear from
   the bell and the unread count; the record and its audit entry
   are retained. */
function notificationVisible(n) {
  const today = todayStr();
  const from = n.visibleFrom ? String(n.visibleFrom) : '';
  if (from) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { if (today < from) return false; }
    else if (Date.now() < Date.parse(from)) return false;
  }
  const until = n.expiresAt ? String(n.expiresAt) : '';
  if (until) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(until)) { if (today > until) return false; }
    else if (Date.now() > Date.parse(until)) return false;
  }
  return true;
}
function ownNotifications(req) {
  return notificationsList()
    .filter((n) => n.userId === req.actor.id && n.userRole === req.actor.role && !n.archivedAt && notificationVisible(n))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1
      : (parseInt(String(b.id).split('-')[1], 10) || 0) - (parseInt(String(a.id).split('-')[1], 10) || 0)));
}

app.get('/api/notifications', (req, res) => {
  const all = ownNotifications(req);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({
    ok: true,
    notifications: all.slice(offset, offset + limit),
    total: all.length,
    unread: all.filter((n) => !n.read).length,
  });
});

app.get('/api/notifications/unread-count', (req, res) => {
  const unread = notificationsList().filter((n) => n.userId === req.actor.id && n.userRole === req.actor.role && !n.read && !n.archivedAt && notificationVisible(n)).length;
  res.json({ ok: true, unread });
});

app.post('/api/notifications/:id/read', (req, res) => {
  const n = notificationsList().find((x) => x.id === req.params.id && x.userId === req.actor.id && x.userRole === req.actor.role && notificationVisible(x));
  if (!n) return res.status(404).json({ ok: false, error: 'Notification not found' });
  n.read = true;
  store.persist();
  res.json({ ok: true, notification: n });
});

app.post('/api/notifications/read-all', (req, res) => {
  let updated = 0;
  notificationsList().forEach((n) => {
    if (n.userId === req.actor.id && n.userRole === req.actor.role && !n.read && notificationVisible(n)) { n.read = true; updated++; }
  });
  if (updated) store.persist();
  res.json({ ok: true, updated });
});

/* Admin announcement: a real fan-out — one notification per
   recipient in the chosen audience, generated here on the server.
   (Announcements go to teachers and/or students; the Super Admin
   posts them, he does not receive his own.) */
app.post('/api/notifications/announce', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const audience = ['all', 'teachers', 'students'].includes(b.audience) ? b.audience : null;
  if (!audience) return res.status(400).json({ ok: false, error: 'Audience must be one of: all, teachers, students.' });
  const message = String(b.message || '').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'Announcement message is required.' });
  const title = String(b.title || '').trim() || 'Announcement';
  /* Phase 5: optional start/expiry for the bell announcement.
     Default expiry is 30 days — announcements auto-expire from
     the bell (audit retained) instead of living forever. */
  const sched = (value, label) => {
    const raw = value == null ? '' : String(value).trim();
    if (!raw) return { value: null };
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      if (Number.isNaN(Date.parse(`${raw}T12:00:00Z`))) return { error: `${label} is not a valid date.` };
      return { value: raw };
    }
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) return { error: `${label} is not a valid date.` };
    return { value: new Date(t).toISOString() };
  };
  const start = sched(b.startsAt, 'Announcement start date');
  if (start.error) return res.status(400).json({ ok: false, error: start.error });
  const expiry = sched(b.expiresAt, 'Announcement expiry date');
  if (expiry.error) return res.status(400).json({ ok: false, error: expiry.error });
  const visibleFrom = start.value;
  const expiresAt = expiry.value || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  if (visibleFrom && String(expiresAt) <= String(visibleFrom)) {
    return res.status(400).json({ ok: false, error: 'Announcement expiry must be after its start date.' });
  }
  let sent = 0;
  if (audience === 'all' || audience === 'teachers') {
    (db().teachers || []).filter((t) => t.active !== false)
      .forEach((t) => { notify({ userId: t.teacherId, userRole: 'teacher', type: 'admin-announcement', title, message, relatedId: null, visibleFrom, expiresAt }); sent++; });
  }
  if (audience === 'all' || audience === 'students') {
    (db().students || []).filter((s) => isActive(s))
      .forEach((s) => { notify({ userId: s.id, userRole: 'student', type: 'admin-announcement', title, message, relatedId: null, visibleFrom, expiresAt }); sent++; });
  }
  /* Phase 7 (G-17): announcements are audited like every other
     sensitive write — audience + recipient count (the message text
     itself is not copied into the log). */
  await addAudit({
    type: 'announcement', ...auditActor(req), count: sent,
    reason: `Announcement posted to ${audience} — ${sent} recipient(s)${visibleFrom ? `, visible from ${visibleFrom}` : ''}, expires ${expiresAt}`,
  });
  store.persist();
  res.json({ ok: true, sent, visibleFrom, expiresAt });
}));

/* ------------------------- News section ---------------------------- */
/* College news / notices / events, published by the Super Admin or
   an HOD (requireAdmin covers both) and read by everyone the item's
   audience includes. Stored in the main document (`news` array —
   low churn, like notifications/disputes; production starts with
   ZERO items, nothing is seeded).
     audience 'All'      → students + teachers + admins
     audience 'Students' → students only
     audience 'Teachers' → teachers only
     audience 'Staff'    → teachers + admins/HODs (internal)
   Archived or expired items are hidden from readers; admins still
   receive them (flagged) for the manage view. On publish, the
   audience is notified in-app (type 'news') — for 'All'/'Students'
   that means EVERY active student (owner's instruction: "all
   students ko news alert b jay"), never a subset. Editing never
   re-notifies. Every mutation is audit-logged with the title only
   (the body is never copied into the log). */
const NEWS_CATEGORIES = ['Notice', 'Event', 'Holiday', 'Examination', 'General'];
const NEWS_AUDIENCES = ['All', 'Students', 'Teachers', 'Staff'];
function newsList() {
  if (!Array.isArray(db().news)) db().news = [];
  return db().news;
}
function newsExpired(item) {
  if (!item.expiresAt) return false;
  const v = String(item.expiresAt);
  /* A date-only expiry stays visible through that whole college day. */
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return todayStr() > v;
  const t = Date.parse(v);
  return Number.isFinite(t) && Date.now() > t;
}
/* Phase 5: optional start date — a scheduled item stays hidden
   from readers (and un-alerted) until its start arrives; the
   sweep below then publishes + alerts it exactly once. */
function newsStarted(item) {
  if (!item.startsAt) return true;
  const v = String(item.startsAt);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return todayStr() >= v;
  const t = Date.parse(v);
  return !Number.isFinite(t) || Date.now() >= t;
}
function newsVisibleTo(role, item) {
  if (item.archived || newsExpired(item) || !newsStarted(item)) return false;
  if (item.audience === 'All') return true;
  if (item.audience === 'Students') return role === 'student';
  if (item.audience === 'Teachers') return role === 'teacher';
  if (item.audience === 'Staff') return role === 'teacher' || role === 'admin';
  return false;
}
const newsView = (item) => ({ ...item, expired: newsExpired(item), scheduled: !newsStarted(item) });
const newsSorted = (items) => items.slice().sort((a, b) =>
  (Number(!!b.pinned) - Number(!!a.pinned))
  || String(b.publishedAt || b.createdAt || '').localeCompare(String(a.publishedAt || a.createdAt || '')));

/* Shared create/edit validation. `partial` (edit) validates only the
   fields actually sent; a sent expiresAt of ''/null clears it.
   Returns { error } or { fields }. */
function newsFields(b, partial) {
  const fields = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  if (!partial || has('title')) {
    const title = String(b.title || '').trim();
    if (!title) return { error: 'News title is required.' };
    if (title.length > 200) return { error: 'News title is too long (200 characters maximum).' };
    fields.title = title;
  }
  if (!partial || has('body')) {
    const body = String(b.body || '').trim();
    if (!body) return { error: 'News text is required.' };
    if (body.length > 5000) return { error: 'News text is too long (5000 characters maximum).' };
    fields.body = body;
  }
  if (!partial || has('category')) {
    const category = String(b.category || 'General').trim();
    if (!NEWS_CATEGORIES.includes(category)) {
      return { error: `Category must be one of: ${NEWS_CATEGORIES.join(', ')}.` };
    }
    fields.category = category;
  }
  if (!partial || has('audience')) {
    const audience = String(b.audience || 'All').trim();
    if (!NEWS_AUDIENCES.includes(audience)) {
      return { error: `Audience must be one of: ${NEWS_AUDIENCES.join(', ')}.` };
    }
    fields.audience = audience;
  }
  if (!partial || has('pinned')) fields.pinned = b.pinned === true;
  if (!partial || has('expiresAt')) {
    const raw = b.expiresAt == null ? '' : String(b.expiresAt).trim();
    if (!raw) fields.expiresAt = null;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      if (Number.isNaN(Date.parse(`${raw}T12:00:00Z`))) return { error: 'Expiry date is not a valid date.' };
      if (raw < todayStr()) return { error: 'Expiry date must be today or in the future.' };
      fields.expiresAt = raw;
    } else {
      const t = Date.parse(raw);
      if (!Number.isFinite(t)) return { error: 'Expiry date is not a valid date.' };
      if (t <= Date.now()) return { error: 'Expiry date must be in the future.' };
      fields.expiresAt = new Date(t).toISOString();
    }
  }
  if (!partial || has('startsAt')) {
    const raw = b.startsAt == null ? '' : String(b.startsAt).trim();
    if (!raw) fields.startsAt = null;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      if (Number.isNaN(Date.parse(`${raw}T12:00:00Z`))) return { error: 'Start date is not a valid date.' };
      fields.startsAt = raw;
    } else {
      const t = Date.parse(raw);
      if (!Number.isFinite(t)) return { error: 'Start date is not a valid date.' };
      fields.startsAt = new Date(t).toISOString();
    }
  }
  if (fields.startsAt && fields.expiresAt && String(fields.expiresAt) < String(fields.startsAt)) {
    return { error: 'Expiry date cannot be before the start date.' };
  }
  return { fields };
}

/* Publish alert fan-out, shared by immediate publish and the
   scheduled-publish sweep. Returns the recipient count. */
function notifyNewsAudience(item) {
  const excerpt = item.body.length > 140 ? `${item.body.slice(0, 140)}…` : item.body;
  const payload = { type: 'news', title: item.title, message: `${item.category} — ${excerpt}`, relatedId: item.id };
  let sent = 0;
  if (item.audience === 'All' || item.audience === 'Students') {
    (db().students || []).filter((s) => isActive(s))
      .forEach((s) => { notify({ ...payload, userId: s.id, userRole: 'student' }); sent++; });
  }
  if (item.audience === 'All' || item.audience === 'Teachers' || item.audience === 'Staff') {
    (db().teachers || []).filter((t) => t.active !== false)
      .forEach((t) => { notify({ ...payload, userId: t.teacherId, userRole: 'teacher' }); sent++; });
  }
  if (item.audience === 'All' || item.audience === 'Staff') {
    (db().admins || []).filter((a) => a.active !== false && a.id !== item.authorId)
      .forEach((a) => { notify({ ...payload, userId: a.id, userRole: 'admin' }); sent++; });
  }
  return sent;
}

/* Phase 5 sweep (daily cron + on news read, generation-on-read
   style): expired items auto-archive; scheduled items whose start
   arrived publish + alert exactly once (notifiedAt stamp; legacy
   items without the stamp are never re-alerted). Audit actor is
   the system. Returns what changed. */
async function sweepNews() {
  const result = { autoArchived: 0, publishedDue: 0, notified: 0 };
  for (const item of newsList()) {
    if (!item.archived && newsExpired(item)) {
      item.archived = true;
      item.autoArchivedAt = new Date().toISOString();
      item.updatedAt = item.autoArchivedAt;
      result.autoArchived++;
      await addAudit({
        type: 'news-auto-archive', actorRole: 'system', actorId: '', actorName: 'RollSync (automatic)',
        reason: `News auto-archived after expiry: "${item.title}" (expired ${item.expiresAt})`,
      });
    } else if (!item.archived && item.startsAt && item.notifiedAt === null && newsStarted(item) && !newsExpired(item)) {
      const sent = notifyNewsAudience(item);
      item.notifiedAt = new Date().toISOString();
      item.publishedAt = item.notifiedAt;
      item.updatedAt = item.notifiedAt;
      result.publishedDue++;
      result.notified += sent;
      await addAudit({
        type: 'news-publish-due', actorRole: 'system', actorId: '', actorName: 'RollSync (automatic)', count: sent,
        reason: `Scheduled news published: "${item.title}" (${item.category}, audience: ${item.audience}) — ${sent} alert(s) sent`,
      });
    }
  }
  if (result.autoArchived || result.publishedDue) store.persist();
  return result;
}

app.get('/api/news', ah(async (req, res) => {
  await sweepNews();
  const role = req.actor.role;
  /* Admins manage the section, so they receive EVERY item —
     archived and expired included, each flagged — and the client
     separates the live list from the archived/expired section.
     Everyone else receives only live items their audience includes. */
  const items = role === 'admin'
    ? newsList()
    : newsList().filter((n) => newsVisibleTo(role, n));
  res.json({ ok: true, news: newsSorted(items).map(newsView) });
}));

app.post('/api/news', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { error, fields } = newsFields(req.body || {}, false);
  if (error) return res.status(400).json({ ok: false, error });
  if (!db().counters) db().counters = {};
  db().counters.news = (db().counters.news || 0) + 1;
  const now = new Date().toISOString();
  const item = {
    id: `NEWS-${db().counters.news}`,
    ...fields,
    publishedAt: now,
    authorId: req.actor.id,
    authorName: req.actor.name,
    authorRole: (req.actor.record && req.actor.record.role) || req.actor.role,
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
  /* Phase 5: a future start date schedules the item — hidden and
     un-alerted until the sweep publishes it (notifiedAt stays
     null as the sweep's exactly-once stamp). */
  const scheduled = !newsStarted(item);
  item.notifiedAt = scheduled ? null : now;
  newsList().push(item);
  /* Publish alert: the whole audience, in-app. 'All'/'Students'
     reach EVERY active student (owner's instruction); internal
     'Teachers'/'Staff' items never alert students, who cannot open
     them. The author is not notified of his own post. */
  const sent = scheduled ? 0 : notifyNewsAudience(item);
  await addAudit({
    type: 'news-create', ...auditActor(req), count: sent,
    reason: scheduled
      ? `News scheduled: "${item.title}" (${item.category}, audience: ${item.audience}) — starts ${item.startsAt}`
      : `News published: "${item.title}" (${item.category}, audience: ${item.audience}${item.pinned ? ', pinned' : ''}) — ${sent} alert(s) sent`,
  });
  store.persist();
  res.json({ ok: true, news: newsView(item), notified: sent, scheduled });
}));

app.put('/api/news/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const item = newsList().find((n) => n.id === req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: 'News item not found' });
  const { error, fields } = newsFields(req.body || {}, true);
  if (error) return res.status(400).json({ ok: false, error });
  Object.assign(item, fields, { updatedAt: new Date().toISOString() });
  await addAudit({
    type: 'news-edit', ...auditActor(req),
    reason: `News edited: "${item.title}" (${item.category}, audience: ${item.audience})`,
  });
  store.persist();
  res.json({ ok: true, news: newsView(item) });
}));

app.post('/api/news/:id/archive', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const item = newsList().find((n) => n.id === req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: 'News item not found' });
  item.archived = true;
  item.updatedAt = new Date().toISOString();
  await addAudit({ type: 'news-archive', ...auditActor(req), reason: `News archived: "${item.title}"` });
  store.persist();
  res.json({ ok: true, news: newsView(item) });
}));

app.post('/api/news/:id/unarchive', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const item = newsList().find((n) => n.id === req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: 'News item not found' });
  item.archived = false;
  item.updatedAt = new Date().toISOString();
  await addAudit({ type: 'news-unarchive', ...auditActor(req), reason: `News unarchived: "${item.title}"` });
  store.persist();
  res.json({ ok: true, news: newsView(item) });
}));

/* Hard delete is acceptable for news (it is not attendance or audit
   data) — but the deletion itself is audit-logged with the title. */
app.delete('/api/news/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const idx = newsList().findIndex((n) => n.id === req.params.id);
  if (idx < 0) return res.status(404).json({ ok: false, error: 'News item not found' });
  const [item] = newsList().splice(idx, 1);
  await addAudit({ type: 'news-delete', ...auditActor(req), reason: `News deleted: "${item.title}"` });
  store.persist();
  res.json({ ok: true, deleted: item.id });
}));

/* ------------- Phase 5: student attendance disputes ---------------- */
/* Spec 2 Part 6: a student who believes a record is wrong files a
   correction REQUEST — he can never edit attendance himself. The
   request goes to the lecture's teacher and the Super Admin; the
   decider applies the change through the ordinary correction
   mechanics (audit-logged, student notified) or rejects it with
   remarks. One OPEN dispute per attendance record. */
function disputesList() {
  if (!Array.isArray(db().disputes)) db().disputes = [];
  return db().disputes;
}

app.post('/api/disputes', ah(async (req, res) => {
  if (req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Only students can file a correction request.' });
  const b = req.body || {};
  const lectureId = String(b.lectureId || '').trim();
  if (!lectureId) return res.status(400).json({ ok: false, error: 'Select the lecture whose record you want corrected.' });
  const lecture = await records.getLectureById(lectureId);
  if (!lecture) return res.status(404).json({ ok: false, error: 'Lecture not found' });
  const record = await records.findAttendance(lecture.id, req.actor.id);
  if (!record) return res.status(400).json({ ok: false, error: 'You have no attendance record in this lecture — there is nothing to dispute.' });
  const requestedStatus = String(b.requestedStatus || '').trim();
  if (!MARK_STATUSES.includes(requestedStatus)) {
    return res.status(400).json({ ok: false, error: `Requested status must be one of ${MARK_STATUSES.join(', ')}.` });
  }
  if (requestedStatus === record.status) {
    return res.status(400).json({ ok: false, error: `Your record for this lecture is already ${record.status}.` });
  }
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required — explain what is wrong with the record.' });
  if (disputesList().some((d) => d.attendanceId === record.id && d.status === 'Pending')) {
    return res.status(409).json({ ok: false, error: 'You already have an open correction request for this record — please wait for its decision.' });
  }
  if (!db().counters) db().counters = {};
  db().counters.dispute = (db().counters.dispute || 0) + 1;
  const s = req.actor.record;
  const dispute = {
    id: `DSP-${db().counters.dispute}`,
    studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll,
    lectureId: lecture.id, attendanceId: record.id,
    subject: lecture.subject, date: lecture.date,
    teacherId: lecture.teacherId, teacherName: lecture.teacherName || '',
    department: lecture.department, session: lecture.session, shift: lecture.shift,
    currentStatus: record.status, requestedStatus, reason,
    status: 'Pending', decidedBy: '', decisionRemarks: '',
    createdAt: new Date().toISOString(), decidedAt: null,
  };
  disputesList().push(dispute);
  await addAudit({
    type: 'dispute-filed', ...auditActor(req),
    disputeId: dispute.id, studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll,
    lectureId: lecture.id, ...lectureSnapshot(lecture),
    oldStatus: record.status, newStatus: requestedStatus,
    reason: `Correction request filed for ${lecture.subject} (${lecture.date}): ${record.status} -> ${requestedStatus} — ${reason}`,
  });
  store.persist();
  const payload = {
    type: 'attendance-dispute',
    title: 'Attendance correction request',
    message: `${s.name} (College Roll ${s.collegeRoll}) requested a correction for ${lecture.subject} (${lecture.date}): ${record.status} → ${requestedStatus}.`,
    relatedId: dispute.id,
  };
  notifyAdmins(payload);
  const teacher = (db().teachers || []).find((t) => t.teacherId === lecture.teacherId);
  if (teacher && teacher.active !== false) notify({ ...payload, userId: teacher.teacherId, userRole: 'teacher' });
  res.json({ ok: true, dispute });
}));

app.get('/api/disputes', (req, res) => {
  let list = disputesList();
  if (req.actor.role === 'student') list = list.filter((d) => d.studentId === req.actor.id);
  else if (req.actor.role === 'teacher') list = list.filter((d) => d.teacherId === req.actor.id);
  else if (req.actor.role !== 'admin') return res.status(403).json({ ok: false, error: 'Forbidden.' });
  res.json({ ok: true, disputes: [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) });
});

app.post('/api/disputes/:id/decision', ah(async (req, res) => {
  invalidateDataView();
  if (!requireStaff(req, res)) return;
  const dispute = disputesList().find((d) => d.id === req.params.id);
  if (!dispute) return res.status(404).json({ ok: false, error: 'Correction request not found' });
  /* The lecture's own teacher (inside his assigned scopes) or the
     Super Admin decides — nobody else. */
  if (req.actor.role === 'teacher') {
    if (dispute.teacherId !== req.actor.id) {
      return res.status(403).json({ ok: false, error: 'This request belongs to another teacher\u2019s lecture.' });
    }
    if (!scopeAssigned(req.actor.record, { department: dispute.department, session: dispute.session, shift: dispute.shift, subject: dispute.subject }, await loadTeachingAssignments())) {
      return res.status(403).json({ ok: false, error: 'This class is not in your assigned classes.' });
    }
  }
  if (dispute.status !== 'Pending') {
    return res.status(409).json({ ok: false, error: `This request has already been ${dispute.status.toLowerCase()}.` });
  }
  const decision = req.body && req.body.decision;
  if (!['Accepted', 'Rejected'].includes(decision)) return res.status(400).json({ ok: false, error: 'Invalid decision' });
  const remarks = String((req.body && req.body.remarks) || '').trim();
  if (decision === 'Rejected' && !remarks) {
    return res.status(400).json({ ok: false, error: 'Remarks are required when rejecting a correction request — tell the student why.' });
  }
  /* A4: validate EVERYTHING before mutating the dispute — a refused
     decision must leave the request Pending, never half-decided. */
  const student = studentById(dispute.studentId);
  let lecture = null; let record = null;
  if (decision === 'Accepted') {
    lecture = await records.getLectureById(dispute.lectureId);
    record = await records.findAttendance(dispute.lectureId, dispute.studentId);
    if (!record) return res.status(409).json({ ok: false, error: 'The attendance record no longer exists — the request cannot be applied.' });
  }
  dispute.originalStatus = record ? record.status : (dispute.originalStatus || dispute.currentStatus || null);
  dispute.status = decision;
  dispute.decidedBy = req.actor.name;
  dispute.decidedById = req.actor.id;
  dispute.decisionRemarks = remarks;
  dispute.decidedAt = new Date().toISOString();
  if (decision === 'Accepted') {
    if (record.status !== dispute.requestedStatus) {
      const oldStatus = record.status;
      await records.updateAttendance(record.id, { status: dispute.requestedStatus });
      await addAudit({
        type: 'attendance-correction', ...auditActor(req),
        studentId: dispute.studentId, studentName: dispute.studentName, collegeRoll: dispute.collegeRoll,
        lectureId: dispute.lectureId, ...(lecture ? lectureSnapshot(lecture) : {}),
        oldStatus, newStatus: dispute.requestedStatus,
        reason: `Correction request ${dispute.id} accepted: ${dispute.reason}`,
        ...(lecture && lectureStatus(lecture) === 'Closed' ? { closedLectureCorrection: true } : {}),
      });
      notifyStudent(student, {
        type: 'attendance-corrected',
        title: 'Attendance corrected',
        message: `Your correction request was accepted — your attendance for ${dispute.subject} (${dispute.date}) was changed from ${oldStatus} to ${dispute.requestedStatus}.`,
        relatedId: dispute.lectureId,
      });
    } else {
      notifyStudent(student, {
        type: 'attendance-corrected',
        title: 'Correction request accepted',
        message: `Your correction request for ${dispute.subject} (${dispute.date}) was accepted — the record already shows ${dispute.requestedStatus}.`,
        relatedId: dispute.lectureId,
      });
    }
    await maybeWarnLowAttendance(dispute.studentId);
  } else {
    await addAudit({
      type: 'dispute-rejected', ...auditActor(req),
      studentId: dispute.studentId, studentName: dispute.studentName, collegeRoll: dispute.collegeRoll,
      lectureId: dispute.lectureId, oldStatus: dispute.originalStatus, newStatus: dispute.requestedStatus,
      reason: `Correction request ${dispute.id} rejected: ${remarks}`,
    });
    notifyStudent(student, {
      type: 'dispute-decided',
      title: 'Correction request rejected',
      message: `Your correction request for ${dispute.subject} (${dispute.date}) was rejected by ${req.actor.name}. Remarks: ${remarks}`,
      relatedId: dispute.lectureId,
    });
  }
  store.persist();
  res.json({ ok: true, dispute });
}));

/* --------------------- Phase 3: student edit ----------------------- */
/* GAP-011: the Super Admin edits a student's record — name, College
   Roll (unique; a conflict is a clear 409), GC Roll, phone,
   department, programme, session, semester, shift and active /
   enrollment status. Every academic-field change is audit-logged
   field-by-field (old → new). Attendance history is NOT touched:
   records reference the student's id and keep their own snapshots,
   so a profile edit never rewrites the past. */
app.put('/api/students/:id', ah(async (req, res) => {
  /* Owner 2026-12-12: "teacher b edit kr sake" — a teacher edits
     students in his assigned classes (audit-logged like admin edits);
     deactivate/reactivate stays Super Admin/HOD only, so a teacher
     edit that tries to flip `active` is refused. */
  if (!requireStaff(req, res)) return;
  const st = studentById(req.params.id);
  if (!st) return res.status(404).json({ ok: false, error: 'Student not found' });
  const b = req.body || {};
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    if (!studentScopeAssigned(req.actor.record, st, tas)) {
      return res.status(403).json({ ok: false, error: 'This student is not in your assigned classes.' });
    }
    if (typeof b.active === 'boolean' && b.active !== (st.active !== false)) {
      return res.status(403).json({ ok: false, error: 'Only the Super Admin can deactivate or reactivate a student.' });
    }
    /* Identity fields are Admin-only (security-complete): College
       Roll is the student's login id and GC Roll is his activation
       proof — a teacher edit must never rewrite either. Sending the
       unchanged value (full-form clients) is fine. Checked BEFORE
       any mutation, like the destination check below. */
    if (b.collegeRoll !== undefined && String(b.collegeRoll).trim() !== String(st.collegeRoll)) {
      return res.status(403).json({ ok: false, error: 'Only the Super Admin can change a student\u2019s College Roll No.' });
    }
    if (b.gcRoll !== undefined && String(b.gcRoll).trim() !== '' && String(b.gcRoll).trim() !== String(st.gcRoll)) {
      return res.status(403).json({ ok: false, error: 'Only the Super Admin can change a student\u2019s GC Roll No.' });
    }
    /* Destination scope: if the edit moves the student (department /
       programme / session / semester / shift / group), the
       DESTINATION must also be inside the teacher's assigned
       classes — a teacher cannot move a student out of his scope
       (or into a class he does not teach). */
    const destProgramRaw = b.program !== undefined ? b.program : b.programme;
    const destination = {
      department: b.department !== undefined ? String(b.department).trim() : st.department,
      program: destProgramRaw !== undefined ? String(destProgramRaw).trim() : st.program,
      session: b.session !== undefined ? String(b.session).trim() : st.session,
      semester: b.semester !== undefined ? String(b.semester).trim() : st.semester,
      shift: b.shift !== undefined ? canonicalShiftName(b.shift) : st.shift,
      groupId: b.groupId !== undefined ? (String(b.groupId || '').trim() || null) : (st.groupId || null),
    };
    if (b.groupId !== undefined || b.groupName !== undefined || b.group !== undefined) {
      const resolvedDest = resolveStudentGroup({
        groupId: b.groupId, groupName: b.groupName || b.group,
        department: destination.department, program: destination.program,
        session: destination.session, semester: destination.semester, shift: destination.shift,
      }, st.groupId);
      if (resolvedDest.error) return res.status(400).json({ ok: false, error: resolvedDest.error });
      destination.groupId = resolvedDest.group ? resolvedDest.group.id : null;
    }
    const scopeMoved = destination.department !== st.department || destination.program !== st.program
      || destination.session !== st.session || destination.semester !== st.semester
      || destination.shift !== st.shift || destination.groupId !== (st.groupId || null)
      || b.groupName !== undefined || b.group !== undefined;
    if (scopeMoved && !studentScopeAssigned(req.actor.record, destination, tas)) {
      return res.status(403).json({ ok: false, error: 'You can only move a student to a class in your assigned classes — ask the Super Admin for this change.' });
    }
  }
  /* Phase 6 cascade: an edit that CHANGES the department/programme/
     semester combination must land on a possible one. An edit that
     leaves a pre-existing (legacy) combination untouched is allowed —
     old records are never made uneditable by the new rule. */
  const nextProgramRaw = b.program !== undefined ? b.program : b.programme;
  const nextCombo = {
    department: b.department !== undefined ? String(b.department).trim() : st.department,
    program: nextProgramRaw !== undefined ? String(nextProgramRaw).trim() : st.program,
    semester: b.semester !== undefined ? String(b.semester).trim() : st.semester,
  };
  if (nextCombo.department !== st.department || nextCombo.program !== st.program || nextCombo.semester !== st.semester) {
    const editCascadeErr = cascadeError(nextCombo);
    if (editCascadeErr) return res.status(400).json({ ok: false, error: editCascadeErr });
    /* Phase 7 (S26): a changed combination must also resolve to
       existing ACTIVE academic records (legacy exception preserved:
       an untouched combination is never re-validated). Session /
       shift changes are checked the same way below. */
    const editRefErr = scopeRefError(nextCombo);
    if (editRefErr) return res.status(400).json({ ok: false, error: editRefErr });
  } else if ((b.session !== undefined && String(b.session).trim() !== st.session) || (b.shift !== undefined && String(b.shift).trim() !== st.shift)) {
    const editRefErr = scopeRefError({ department: st.department, program: st.program, session: b.session !== undefined ? String(b.session).trim() : st.session, shift: b.shift !== undefined ? canonicalShiftName(b.shift) : st.shift });
    if (editRefErr) return res.status(400).json({ ok: false, error: editRefErr });
  }
  /* B4: validate into `next` first — a later failure (group, photo,
     email) must never leave a half-applied edit on the live record. */
  const next = { ...st };
  const changes = [];
  const fields = [
    ['name', b.name], ['collegeRoll', b.collegeRoll], ['gcRoll', b.gcRoll], ['phone', b.phone], ['email', b.email !== undefined ? String(b.email).trim().toLowerCase() : undefined],
    ['department', b.department], ['program', b.program !== undefined ? b.program : b.programme],
    ['session', b.session], ['semester', b.semester], ['shift', b.shift !== undefined ? canonicalShiftName(b.shift) : undefined],
  ];
  for (const [field, raw] of fields) {
    if (raw === undefined) continue;
    /* Teacher clients do not receive the GC Roll, so their edit form
       sends it empty — that means "unchanged", never a change. */
    if (req.actor.role === 'teacher' && (field === 'gcRoll' || field === 'collegeRoll') && String(raw).trim() === '') continue;
    const v = String(raw).trim();
    if (!v && field !== 'gcRoll') return res.status(400).json({ ok: false, error: `Field "${field}" cannot be empty.` });
    if (field === 'gcRoll') {
      if (gcRollError(v)) return res.status(400).json({ ok: false, error: gcRollError(v) });
      if (gcRollTaken(v, st.id)) return res.status(409).json({ ok: false, error: `GC Roll No. ${v} is already registered to another student.` });
    }
    if (field === 'phone' && v !== String(st.phone ?? '')) {
      const canon = canonicalPkPhone(v);
      if (!canon) return res.status(400).json({ ok: false, error: PHONE_ERROR });
      if (canon !== String(st.phone ?? '')) { changes.push({ field, from: st.phone ?? '', to: canon }); next.phone = canon; }
      continue;
    }
    if (field === 'email' && !mfa.isValidEmail(v)) {
      return res.status(400).json({ ok: false, error: 'Email address does not look valid.' });
    }
    if (field === 'email' && emailTakenByAnother(v, { kind: 'student', id: st.id })) {
      return res.status(409).json({ ok: false, error: 'This email is already registered to another account.' });
    }
    if (field === 'collegeRoll' && !/^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/.test(v)) {
      return res.status(400).json({ ok: false, error: 'College Roll No. may use letters, numbers and hyphens only (max 30 characters).' });
    }
    if (field === 'semester' && !SEMESTER_VALUES.includes(v)) {
      return res.status(400).json({ ok: false, error: `Invalid semester "${v}" — use one of ${SEMESTER_VALUES.join(', ')}.` });
    }
    if (field === 'collegeRoll' && v !== st.collegeRoll && db().students.some((x) => x.id !== st.id && eqCI(x.collegeRoll, v))) {
      return res.status(409).json({ ok: false, error: `College Roll No. ${v} is already registered to another student.` });
    }
    if (v !== String(st[field] ?? '')) { changes.push({ field, from: st[field] ?? '', to: v }); next[field] = v; }
  }
  /* Phase 10A: class-group assignment (explicit; empty clears it).
     Validated against the student's resulting class scope; keeping
     an already-assigned group that was later deactivated is allowed
     (history), assigning a deactivated one afresh is not. */
  if (b.groupId !== undefined || b.groupName !== undefined || b.group !== undefined) {
    const resolved = resolveStudentGroup({
      groupId: b.groupId, groupName: b.groupName || b.group,
      department: next.department, program: next.program, session: next.session, semester: next.semester, shift: next.shift,
    }, st.groupId);
    if (resolved.error) return res.status(400).json({ ok: false, error: resolved.error });
    const nextId = resolved.group ? resolved.group.id : null;
    const nextName = resolved.group ? resolved.group.name : '';
    if (nextId !== (st.groupId ?? null)) {
      changes.push({ field: 'group', from: st.groupName || '', to: nextName });
      next.groupId = nextId; next.groupName = nextName;
    }
  }
  /* Optional photo replace/remove from the edit form (2026-12-12). */
  if (b.photo) {
    const vp = validateStudentPhoto(b.photo);
    if (vp.error) return res.status(400).json({ ok: false, error: vp.error });
    next.photo = studentPhotoRecord(vp, req.actor.id);
    changes.push({ field: 'photo', from: '', to: 'updated' });
  } else if (b.photoRemove === true && st.photo) {
    delete next.photo;
    changes.push({ field: 'photo', from: 'present', to: 'removed' });
  }
  let deactivated = false;
  if (b.active !== undefined && typeof b.active === 'boolean' && b.active !== (st.active !== false)) {
    changes.push({ field: 'active', from: st.active !== false, to: b.active });
    next.active = b.active;
    if (b.active) { closeDeactivationPeriod(next); delete next.deactivatedAt; }
    else { next.deactivatedAt = new Date().toISOString(); openDeactivationPeriod(next); deactivated = true; }
  }
  if (!changes.length) return res.json({ ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher', qr: req.actor.role !== 'teacher' }), changed: false });
  /* Phase 7: an edit that moves any of the five enrollment scope
     fields appends an enrollment-history entry (from = the values
     before this edit, reconstructed from the change list). */
  /* All validation passed — apply atomically, then audit. */
  Object.assign(st, next);
  if (b.photoRemove === true) delete st.photo;
  const SCOPE_FIELDS = ['department', 'program', 'semester', 'session', 'shift'];
  if (changes.some((c) => SCOPE_FIELDS.includes(c.field))) {
    if (!Array.isArray(st.enrollmentHistory)) st.enrollmentHistory = [];
    const fromScope = { department: st.department, program: st.program, semester: st.semester, session: st.session, shift: st.shift };
    for (const c of changes) if (SCOPE_FIELDS.includes(c.field)) fromScope[c.field] = c.from;
    st.enrollmentHistory.push({
      at: new Date().toISOString(), from: fromScope,
      to: { department: st.department, program: st.program, semester: st.semester, session: st.session, shift: st.shift },
      actorId: req.actor.id, actorName: req.actor.name, source: 'edit',
    });
  }
  await addAudit({
    type: 'student-edit', ...auditActor(req),
    studentId: st.id, studentName: st.name, collegeRoll: st.collegeRoll,
    changes,
    reason: `Student record edited: ${changes.map((c) => `${c.field}: ${c.from} → ${c.to}`).join('; ')}`,
  });
  store.persist();
  /* Identity-affecting (a roll change is the student's login id, an
     active flip is a lockout): flush before responding, and a
     deactivation revokes sessions exactly like the dedicated route. */
  if (deactivated) await sessions.removeForUser('student', st.id);
  await store.saveNow();
  res.json({ ok: true, student: safeStudent(st, { gcRoll: req.actor.role !== 'teacher', qr: req.actor.role !== 'teacher' }), changed: true });
}));

/* ================= Phase 10B: Subject Offerings ===================== */
/* An offering binds ONE catalogue subject to ONE class scope for one
   batch: department + programme + session + semester + shift
   (+ optional class group), with academic year, effective dates and
   status. The catalogue subject itself is never bound to a semester
   (owner rule): the same subject may be offered in the 2nd semester
   to the 2022 batch and in the 1st or 3rd to the next batch — two
   offerings, one catalogue record, neither disturbs the other.
   Offerings live in their own collection via the records layer
   (document array in demo/rollback mode), with a database-level
   unique active key; overlapping-period duplicates are refused
   here with a clear 409. Writes are Admin/HOD (requireAdmin);
   teachers and students read only offerings relevant to them. */

const offeringClassLabel = (o) => [
  o.programme, o.session, o.semester ? `${o.semester} Sem` : '', o.shift,
  o.groupName ? `Group ${o.groupName}` : '',
].filter(Boolean).join(' · ');

function offeringView(o, teachersByOffering = null) {
  const sub = (db().subjects || []).find((x) => x.id === o.subjectId) || null;
  const grp = o.groupId ? academicList('groups').find((g) => g.id === o.groupId) : null;
  return {
    ...o,
    /* Phase 10F: who teaches this offering (active teaching
       assignments) — powers Student My Subjects. Names only. */
    teachers: teachersByOffering ? (teachersByOffering.get(o.id) || []) : [],
    subjectName: sub ? sub.name : (o.subjectName || ''),
    subjectCode: sub ? (sub.code || '') : (o.subjectCode || ''),
    subjectType: sub ? (sub.subjectType || 'Theory') : (o.subjectType || 'Theory'),
    subjectShared: sub ? sub.shared === true : o.subjectShared === true,
    subjectDepartment: sub ? sub.department : (o.subjectDepartment || o.department),
    groupName: grp ? grp.name : (o.groupName || ''),
    classLabel: offeringClassLabel({ ...o, groupName: grp ? grp.name : o.groupName }),
    subjectLabel: (() => {
      const name = sub ? sub.name : (o.subjectName || '');
      const code = sub ? (sub.code || '') : (o.subjectCode || '');
      return code && code !== name ? `${code} — ${name}` : name;
    })(),
  };
}

/* Validate/normalise offering fields (create + edit merge). Returns
   { fields } or { error, status }. Canonical academic spellings are
   stored, so scope joins hold however the value was typed. */
function offeringFields(b, base) {
  const cur = base || {};
  const pick = (key, alt) => (b[key] !== undefined ? String(b[key] ?? '').trim()
    : (alt && b[alt] !== undefined ? String(b[alt] ?? '').trim() : String(cur[key] ?? '').trim()));
  const canon = (kind, v) => { const r = v ? academicRecord(kind, v) : null; return r ? r.name : v; };
  const fields = {
    department: canon('departments', pick('department')),
    programme: canon('programmes', pick('programme', 'program')),
    session: canon('sessions', pick('session')),
    semester: pick('semester'),
    shift: canonicalShiftName(pick('shift')),
    academicYear: pick('academicYear'),
    effectiveFrom: pick('effectiveFrom') || null,
    effectiveTo: pick('effectiveTo') || null,
  };
  for (const [key, label] of [['department', 'Department'], ['programme', 'Programme'], ['session', 'Session'], ['semester', 'Semester'], ['shift', 'Shift']]) {
    if (!fields[key]) return { error: `${label} is required — an offering belongs to one exact class.` };
  }
  if (!SEMESTER_VALUES.includes(fields.semester)) {
    return { error: `Semester "${fields.semester}" is not a valid semester — use one of ${SEMESTER_VALUES.join(', ')}.` };
  }
  /* References must resolve. A value being CHANGED (or newly set)
     must name an ACTIVE record; an unchanged value whose record was
     later deactivated may stay — history is never rewritten. */
  const refCheck = (kind, label, value, curValue) => {
    if (!academicRecord(kind, value)) return `${label} "${value}" does not exist — add it in Academic Structure first.`;
    if (value !== curValue && !activeAcademicRecord(kind, value)) {
      return `${label} "${value}" is deactivated — reactivate it in Academic Structure or choose another.`;
    }
    return null;
  };
  const refErr = refCheck('departments', 'Department', fields.department, cur.department)
    || refCheck('programmes', 'Programme', fields.programme, cur.programme)
    || refCheck('sessions', 'Session', fields.session, cur.session)
    || (academicList('shifts').length ? refCheck('shifts', 'Shift', fields.shift, cur.shift) : null);
  if (refErr) return { error: refErr };
  const cascErr = cascadeError({ department: fields.department, program: fields.programme, semester: fields.semester });
  if (cascErr) return { error: cascErr };
  /* Catalogue subject: by id (the UI), or by name within the
     department (API convenience). */
  let subject = null;
  const subjectIdIn = b.subjectId !== undefined ? String(b.subjectId ?? '').trim() : (cur.subjectId || '');
  const subjectNameIn = b.subjectName !== undefined ? String(b.subjectName ?? '').trim()
    : (b.subject !== undefined ? String(b.subject ?? '').trim() : '');
  if (subjectIdIn) subject = (db().subjects || []).find((x) => x.id === subjectIdIn) || null;
  else if (subjectNameIn) {
    subject = (db().subjects || []).find((x) => x.name.toLowerCase() === subjectNameIn.toLowerCase() && x.department === fields.department)
      || (db().subjects || []).find((x) => x.name.toLowerCase() === subjectNameIn.toLowerCase()) || null;
  }
  if (!subject) return { error: 'Choose a subject from the catalogue — add it first with "+ Add new subject" if it is not there yet.' };
  const subjectChanged = !base || subject.id !== cur.subjectId;
  if (subjectChanged && subject.active === false) {
    return { error: `Subject "${subject.name}" is deactivated and cannot be offered — reactivate it in Academic Structure first.` };
  }
  const applicable = subjectProgrammesOf(subject);
  const programmeApplies = applicable.some((p) => p.toLowerCase() === fields.programme.toLowerCase());
  /* Phase 4 (shared subjects): ONE catalogue record marked Shared
     (common subject, e.g. THQ) may be offered to classes of ANY
     department — restricted only by its programme applicability
     when one is listed (empty = every programme). A normal subject
     stays inside its own department: cross-department offerings
     are refused with the way forward named. */
  if (subject.department !== fields.department && subject.shared !== true) {
    return { error: `Subject "${subject.name}" belongs to the ${subject.department} department and is not marked Shared — it cannot be offered to a ${fields.department} class. Mark it Shared (common subject) in Academic Structure → Subjects, or create a ${fields.department} subject.` };
  }
  if (applicable.length && !programmeApplies) {
    return { error: `Subject "${subject.name}" applies to ${applicable.join(', ')} — not to ${fields.programme}. Update its programme applicability in the catalogue, or choose another subject.` };
  }
  fields.subjectId = subject.id;
  fields.subjectName = subject.name;
  fields.subjectCode = subject.code || '';
  fields.subjectType = subject.subjectType || 'Theory';
  fields.subjectShared = subject.shared === true;
  fields.subjectDepartment = subject.department;
  /* Optional class group: must belong to this exact class scope on
     every dimension the group defines. */
  const groupIdIn = b.groupId !== undefined ? String(b.groupId ?? '').trim() : (cur.groupId || '');
  if (!groupIdIn) { fields.groupId = null; fields.groupName = ''; }
  else {
    const group = academicList('groups').find((g) => g.id === groupIdIn) || null;
    if (!group) return { error: `Class group "${groupIdIn}" does not exist — add it in Academic Structure (Groups) first.` };
    if (group.active === false && group.id !== cur.groupId) {
      return { error: `Class group "${group.name}" is deactivated and cannot take a new offering.` };
    }
    const mismatch = (label, gv, sv) => gv && String(gv).toLowerCase() !== String(sv).toLowerCase()
      ? `Class group "${group.name}" is for ${label} "${gv}", not "${sv}" — pick a group of this class.` : null;
    const gErr = mismatch('department', group.department, fields.department)
      || mismatch('programme', group.programme, fields.programme)
      || mismatch('session', group.session, fields.session)
      || mismatch('semester', group.semester, fields.semester)
      || mismatch('shift', group.shift, fields.shift);
    if (gErr) return { error: gErr };
    fields.groupId = group.id;
    fields.groupName = group.name;
  }
  if (fields.academicYear && !/^\d{4}(-\d{2,4})?$/.test(fields.academicYear)) {
    return { error: `Academic year "${fields.academicYear}" should look like 2026 or 2026-27.` };
  }
  for (const [key, label] of [['effectiveFrom', 'Effective start date'], ['effectiveTo', 'Effective end date']]) {
    if (fields[key] && !isDateStr(fields[key])) return { error: `${label} must be a valid date (YYYY-MM-DD).` };
  }
  if (fields.effectiveFrom && fields.effectiveTo && fields.effectiveTo < fields.effectiveFrom) {
    return { error: 'Effective end date cannot be before the start date.' };
  }
  let status = cur.status || 'Active';
  if (b.status !== undefined) status = String(b.status || '').trim();
  else if (b.active !== undefined) status = b.active === false ? 'Inactive' : 'Active';
  if (!['Active', 'Inactive'].includes(status)) return { error: 'Offering status must be Active or Inactive.' };
  fields.status = status;
  fields.active = status === 'Active';
  return { fields };
}

/* Duplicate prevention: another ACTIVE offering of the same subject
   in the same class scope whose effective period overlaps. A
   different semester, session or group is a different offering —
   explicitly allowed (owner's aagey-peeche rule). */
async function offeringDuplicate(fields, selfId) {
  if (fields.active === false) return null;
  const overlaps = (a, b2) => (!a.effectiveFrom || !b2.effectiveTo || a.effectiveFrom <= b2.effectiveTo)
    && (!b2.effectiveFrom || !a.effectiveTo || b2.effectiveFrom <= a.effectiveTo);
  const all = await records.listOfferings();
  return all.find((o) => o.id !== selfId && o.active !== false
    && o.subjectId === fields.subjectId
    && o.department === fields.department && o.programme === fields.programme
    && o.session === fields.session && o.semester === fields.semester
    && o.shift === fields.shift && (o.groupId || null) === (fields.groupId || null)
    && overlaps(o, fields)) || null;
}
const offeringDuplicateError = (fields) => ({
  ok: false,
  error: `"${fields.subjectName}" is already offered to ${offeringClassLabel(fields)} for an overlapping period — edit that offering instead of adding a duplicate. (A different semester, session or group is allowed.)`,
});

/* Who may read which offerings: Admin/HOD everything; a teacher the
   active offerings inside his assigned scopes; a student the active
   offerings of his own class (whole-class or his group). */
function offeringVisibleTo(req, o, teachingAssignments = []) {
  if (req.actor.role === 'admin') return true;
  if (o.active === false) return false;
  if (req.actor.role === 'teacher') {
    return scopeAssigned(req.actor.record, {
      department: o.department, programme: o.programme, session: o.session, semester: o.semester,
      shift: o.shift, groupId: o.groupId || null, subject: o.subjectName, subjectId: o.subjectId, offeringId: o.id,
    }, teachingAssignments);
  }
  const st = req.actor.record;
  return st.department === o.department && st.program === o.programme
    && st.session === o.session && st.semester === o.semester && st.shift === o.shift
    && (!o.groupId || o.groupId === st.groupId);
}

app.get('/api/offerings', ah(async (req, res) => {
  const q = req.query || {};
  const offeringTeachingAssignments = req.actor.role === 'teacher' ? await loadTeachingAssignments() : [];
  let list = (await records.listOfferings()).filter((o) => offeringVisibleTo(req, o, offeringTeachingAssignments));
  const eq = (v, f) => !f || String(v || '').toLowerCase() === String(f).toLowerCase();
  list = list.filter((o) =>
    eq(o.department, q.department) && eq(o.programme, q.programme || q.program)
    && eq(o.session, q.session) && eq(o.semester, q.semester) && eq(o.shift, q.shift)
    && eq(o.groupId, q.groupId) && eq(o.subjectId, q.subjectId)
    && (!q.status || (q.status === 'Inactive' ? o.active === false : o.active !== false)));
  if (q.search) {
    const needle = String(q.search).toLowerCase();
    list = list.filter((o) => `${o.subjectName} ${o.subjectCode || ''} ${offeringClassLabel(o)}`.toLowerCase().includes(needle));
  }
  list.sort((a, b2) => offeringClassLabel(a).localeCompare(offeringClassLabel(b2))
    || String(a.subjectName).localeCompare(String(b2.subjectName)));
  const teachersByOffering = new Map();
  for (const a of await records.listTeachingAssignments()) {
    if (a.active === false) continue;
    if (!teachersByOffering.has(a.offeringId)) teachersByOffering.set(a.offeringId, []);
    const teacher = (db().teachers || []).find((t) => t.teacherId === a.teacherId);
    teachersByOffering.get(a.offeringId).push({ teacherId: a.teacherId, teacherName: teacher ? teacher.name : (a.teacherName || '') });
  }
  res.json({ ok: true, offerings: list.map((o) => offeringView(o, teachersByOffering)) });
}));

/* Migration dry-run (DP-6 direction): what WOULD be derived from the
   legacy teacher checkbox assignments + catalogue fields, and why
   nothing is created automatically. Legacy scopes carry no
   programme/semester/group/academic-year — deriving those would
   invent academic facts, so candidates are reported with their
   blockers and the Admin adds real offerings through the form. */
app.get('/api/offerings/migration-preview', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const candidates = [];
  const seen = new Set();
  const studentsIn = (dept, session, shift) => (db().students || [])
    .filter((s) => s.department === dept && s.session === session && s.shift === shift);
  for (const t of db().teachers || []) {
    for (const a of t.assignments || []) {
      const subjects = Array.isArray(a.subjects) ? a.subjects : [];
      if (!subjects.length) {
        candidates.push({
          source: 'teacher-assignment', teacherId: t.teacherId, teacherName: t.name,
          department: a.department, session: a.session, shift: a.shift, subjectName: '(all subjects of the class)',
          blockers: ['Legacy scope ticks no subjects ("all subjects") — which subjects are actually offered is not recorded.'],
        });
        continue;
      }
      for (const subjectName of subjects) {
        const key = `${subjectName}|${a.department}|${a.session}|${a.shift}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sub = (db().subjects || []).find((x) => x.name === subjectName && x.department === a.department)
          || (db().subjects || []).find((x) => x.name === subjectName) || null;
        const studs = studentsIn(a.department, a.session, a.shift);
        const programmes = [...new Set(studs.map((s) => s.program).filter(Boolean))];
        const semesters = [...new Set(studs.map((s) => s.semester).filter(Boolean))];
        const blockers = [
          'Legacy assignment carries no programme/semester — inferred from current students only, not recorded fact.',
          'Academic year and effective dates are not recorded anywhere.',
        ];
        if (!sub) blockers.push('No catalogue subject record with this name.');
        else if (sub.active === false) blockers.push('Catalogue subject is deactivated.');
        else if (sub.department !== a.department) blockers.push(`Catalogue subject belongs to ${sub.department}, not ${a.department}.`);
        if (programmes.length !== 1) blockers.push(`Programme cannot be derived uniquely (${programmes.length ? programmes.join(', ') : 'no students in scope'}).`);
        if (semesters.length !== 1) blockers.push(`Semester cannot be derived uniquely (${semesters.length ? semesters.join(', ') : 'no students in scope'}).`);
        candidates.push({
          source: 'teacher-assignment', teacherId: t.teacherId, teacherName: t.name,
          department: a.department, session: a.session, shift: a.shift, subjectName,
          subjectId: sub ? sub.id : null,
          inferredProgramme: programmes.length === 1 ? programmes[0] : null,
          inferredSemester: semesters.length === 1 ? semesters[0] : null,
          blockers,
        });
      }
    }
  }
  res.json({
    ok: true,
    applied: false,
    wouldCreate: 0,
    existingOfferings: (await records.listOfferings()).length,
    candidates,
    note: 'Dry-run only — nothing was created. Legacy scopes do not record programme, semester, group, academic year or effective dates, so deriving offerings would invent academic facts. Add real offerings with the Subject Offerings form; each candidate above shows what the legacy data suggests.',
  });
}));

app.post('/api/offerings', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const parsed = offeringFields(req.body || {}, null);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  const dup = await offeringDuplicate(parsed.fields, null);
  if (dup) return res.status(409).json(offeringDuplicateError(parsed.fields));
  if (!db().counters) db().counters = {};
  db().counters.offering = (db().counters.offering || 0) + 1;
  const now = new Date().toISOString();
  const doc = {
    id: `OFF-${db().counters.offering}`, ...parsed.fields,
    createdAt: now, updatedAt: now,
    createdBy: req.actor.id, createdByName: req.actor.name,
  };
  const { offering, created } = await records.createOffering(doc);
  if (!created) return res.status(409).json(offeringDuplicateError(parsed.fields));
  await addAudit({
    type: 'offering-create', ...auditActor(req),
    reason: `Subject offering created: ${doc.subjectName}${doc.subjectCode ? ` (${doc.subjectCode})` : ''} — ${offeringClassLabel(doc)}`,
  });
  store.persist();
  res.json({ ok: true, offering: offeringView(offering) });
}));

app.put('/api/offerings/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const cur = await records.getOfferingById(req.params.id);
  if (!cur) return res.status(404).json({ ok: false, error: 'Subject offering not found.' });
  const parsed = offeringFields(req.body || {}, cur);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  const dup = await offeringDuplicate(parsed.fields, cur.id);
  if (dup) return res.status(409).json(offeringDuplicateError(parsed.fields));
  const changes = Object.entries(parsed.fields)
    .filter(([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify(cur[k] ?? null))
    .map(([k, v]) => `${k}: ${cur[k] ?? ''} → ${v ?? ''}`);
  if (!changes.length) return res.json({ ok: true, offering: offeringView(cur), changed: false });
  let updated;
  try {
    updated = await records.updateOffering(cur.id, { ...parsed.fields, updatedAt: new Date().toISOString() });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json(offeringDuplicateError(parsed.fields));
    throw err;
  }
  await addAudit({
    type: 'offering-update', ...auditActor(req),
    reason: `Subject offering updated: ${updated.subjectName} — ${offeringClassLabel(updated)} (${changes.join('; ')})`,
  });
  store.persist();
  res.json({ ok: true, offering: offeringView(updated), changed: true });
}));

for (const action of ['deactivate', 'reactivate']) {
  app.post(`/api/offerings/:id/${action}`, ah(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const cur = await records.getOfferingById(req.params.id);
    if (!cur) return res.status(404).json({ ok: false, error: 'Subject offering not found.' });
    const targetActive = action === 'reactivate';
    if ((cur.active !== false) === targetActive) {
      return res.json({ ok: true, offering: offeringView(cur), changed: false });
    }
    if (targetActive) {
      const dup = await offeringDuplicate({ ...cur, active: true }, cur.id);
      if (dup) return res.status(409).json(offeringDuplicateError(cur));
    }
    let updated;
    try {
      updated = await records.updateOffering(cur.id, {
        active: targetActive, status: targetActive ? 'Active' : 'Inactive',
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err && err.code === 11000) return res.status(409).json(offeringDuplicateError(cur));
      throw err;
    }
    await addAudit({
      type: `offering-${action}`, ...auditActor(req),
      reason: `Subject offering ${action}d: ${updated.subjectName} — ${offeringClassLabel(updated)} (history preserved)`,
    });
    store.persist();
    res.json({ ok: true, offering: offeringView(updated), changed: true });
  }));
}


/* ================= Phase 10C: Teaching Assignments ================= */
/* Teacher -> Subject Offering -> dates -> Save. The offering already
   carries subject + exact class scope, so the assignment derives
   department/programme/session/semester/shift/group from it and can
   never disagree with the offering. Legacy checkbox scopes remain a
   parallel grant (dual operation); effective scope is the union. */

function teachingAssignmentView(a) {
  const teacher = (db().teachers || []).find((t) => t.teacherId === a.teacherId) || null;
  const grp = a.groupId ? academicList('groups').find((g) => g.id === a.groupId) : null;
  const view = {
    ...a,
    teacherName: teacher ? teacher.name : (a.teacherName || ''),
    groupName: grp ? grp.name : (a.groupName || ''),
  };
  view.classLabel = offeringClassLabel(view);
  view.subjectLabel = view.subjectCode && view.subjectCode !== view.subjectName
    ? `${view.subjectCode} — ${view.subjectName}` : view.subjectName;
  return view;
}

async function teachingAssignmentFields(b, base) {
  const cur = base || {};
  const teacherId = b.teacherId !== undefined ? String(b.teacherId ?? '').trim() : (cur.teacherId || '');
  const offeringId = b.offeringId !== undefined ? String(b.offeringId ?? '').trim() : (cur.offeringId || '');
  if (!teacherId) return { error: 'Choose a teacher first.' };
  if (!offeringId) return { error: 'Choose a subject offering (subject + class) first.' };
  const teacher = (db().teachers || []).find((t) => t.teacherId === teacherId || t.id === teacherId) || null;
  if (!teacher) return { error: `Teacher "${teacherId}" does not exist.` };
  if (teacher.active === false && teacher.teacherId !== cur.teacherId) {
    return { error: `Teacher ${teacher.name} (${teacher.teacherId}) is deactivated and cannot be assigned.` };
  }
  const offering = await records.getOfferingById(offeringId);
  if (!offering) return { error: 'That subject offering does not exist — add it under Subject Offerings first.' };
  if (offering.active === false && offering.id !== cur.offeringId) {
    return { error: `Offering "${offering.subjectName}" for ${offeringClassLabel(offering)} is inactive and cannot take a new teacher assignment.` };
  }
  const memberships = [...new Set([teacher.department, ...(teacher.departmentMemberships || [])].filter(Boolean))];
  if (!memberships.some((d) => d.toLowerCase() === String(offering.department).toLowerCase())) {
    return { error: `${teacher.name} is not a member of the ${offering.department} department (memberships: ${memberships.join(', ') || 'none'}) — add the department membership in Faculty Management first, or choose another teacher.` };
  }
  const startDate = b.startDate !== undefined ? (String(b.startDate ?? '').trim() || null) : (cur.startDate || null);
  const endDate = b.endDate !== undefined ? (String(b.endDate ?? '').trim() || null) : (cur.endDate || null);
  if (startDate && !isDateStr(startDate)) return { error: 'Start date must be a valid date (YYYY-MM-DD).' };
  if (endDate && !isDateStr(endDate)) return { error: 'End date must be a valid date (YYYY-MM-DD).' };
  if (startDate && endDate && endDate < startDate) return { error: 'End date cannot be before the start date.' };
  let status = cur.status || 'Active';
  if (b.status !== undefined) status = String(b.status || '').trim();
  else if (b.active !== undefined) status = b.active === false ? 'Inactive' : 'Active';
  if (!['Active', 'Inactive'].includes(status)) return { error: 'Teaching assignment status must be Active or Inactive.' };
  /* Co-teaching (workflow gap pass): a second teacher on the same
     offering is a Co-teacher; duplicate rule is per teacher+offering,
     so co-teaching never creates an accidental duplicate. */
  let assignmentRole = cur.assignmentRole || 'Lead Teacher';
  if (b.assignmentRole !== undefined) assignmentRole = String(b.assignmentRole || '').trim();
  if (!['Lead Teacher', 'Co-teacher'].includes(assignmentRole)) return { error: 'Assignment role must be Lead Teacher or Co-teacher.' };
  const ov = offeringView(offering);
  return {
    teacher, offering,
    fields: {
      teacherId: teacher.teacherId, teacherName: teacher.name,
      offeringId: offering.id,
      subjectId: offering.subjectId, subjectName: ov.subjectName,
      subjectCode: ov.subjectCode || '', subjectType: ov.subjectType || 'Theory',
      department: offering.department, programme: offering.programme,
      session: offering.session, semester: offering.semester, shift: offering.shift,
      groupId: offering.groupId || null, groupName: ov.groupName || '',
      startDate, endDate, status, active: status === 'Active', assignmentRole,
    },
  };
}

const periodsOverlap = (a, b) => (!a.startDate || !b.endDate || a.startDate <= b.endDate)
  && (!b.startDate || !a.endDate || b.startDate <= a.endDate);

async function teachingAssignmentDuplicate(fields, selfId) {
  if (fields.active === false) return null;
  const all = await records.listTeachingAssignments();
  return all.find((a) => a.id !== selfId && a.active !== false
    && a.teacherId === fields.teacherId && a.offeringId === fields.offeringId
    && periodsOverlap(a, fields)) || null;
}

async function teachingWorkload(fields, selfId) {
  const threshold = settingsView().workloadWarningAssignments;
  if (fields.active === false) return { count: 0, threshold, warning: false };
  const all = await records.listTeachingAssignments();
  const count = all.filter((a) => a.id !== selfId && a.active !== false
    && a.teacherId === fields.teacherId && periodsOverlap(a, fields)).length + 1;
  return { count, threshold, warning: count > threshold };
}

const teachingDuplicateError = (fields) => ({
  ok: false,
  error: `${fields.teacherName} is already assigned to "${fields.subjectName}" for ${offeringClassLabel(fields)} in an overlapping period — edit that assignment instead of adding a duplicate.`,
});

app.get('/api/teaching-assignments', ah(async (req, res) => {
  if (req.actor.role === 'student') return res.status(403).json({ ok: false, error: 'Teaching assignments are staff records.' });
  const q = req.query || {};
  let list = await records.listTeachingAssignments();
  if (req.actor.role === 'teacher') list = list.filter((a) => a.teacherId === req.actor.id && a.active !== false);
  const eq = (v, f) => !f || String(v || '').toLowerCase() === String(f).toLowerCase();
  list = list.filter((a) =>
    eq(a.teacherId, q.teacherId) && eq(a.offeringId, q.offeringId)
    && eq(a.department, q.department) && eq(a.programme, q.programme || q.program)
    && eq(a.session, q.session) && eq(a.semester, q.semester) && eq(a.shift, q.shift)
    && eq(a.groupId, q.groupId) && eq(a.subjectId, q.subjectId)
    && (!q.status || (q.status === 'Inactive' ? a.active === false : a.active !== false)));
  if (q.search) {
    const needle = String(q.search).toLowerCase();
    list = list.filter((a) => `${a.teacherName} ${a.teacherId} ${a.subjectName} ${a.subjectCode || ''} ${offeringClassLabel(a)}`.toLowerCase().includes(needle));
  }
  list.sort((a, b) => String(a.teacherName).localeCompare(String(b.teacherName))
    || offeringClassLabel(a).localeCompare(offeringClassLabel(b))
    || String(a.subjectName).localeCompare(String(b.subjectName)));
  res.json({ ok: true, assignments: list.map(teachingAssignmentView), workloadWarningAssignments: settingsView().workloadWarningAssignments });
}));

app.get('/api/teaching-assignments/mine', ah(async (req, res) => {
  if (req.actor.role !== 'teacher') return res.status(403).json({ ok: false, error: 'Only a teacher has "my" teaching assignments.' });
  const list = (await records.listTeachingAssignments())
    .filter((a) => a.teacherId === req.actor.id && a.active !== false)
    .map(teachingAssignmentView);
  res.json({ ok: true, assignments: list });
}));

app.post('/api/teaching-assignments', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const parsed = await teachingAssignmentFields(b, null);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  const dup = await teachingAssignmentDuplicate(parsed.fields, null);
  if (dup) return res.status(409).json(teachingDuplicateError(parsed.fields));
  const workload = await teachingWorkload(parsed.fields, null);
  if (workload.warning && b.workloadOverride !== true) {
    return res.status(409).json({
      ok: false, code: 'WORKLOAD_WARNING', workload,
      error: `Workload warning: this would give ${parsed.fields.teacherName} ${workload.count} active teaching assignments (warning level ${workload.threshold}). Confirm to assign anyway — the override is audit-logged.`,
    });
  }
  if (!db().counters) db().counters = {};
  db().counters.teachingAssignment = (db().counters.teachingAssignment || 0) + 1;
  const now = new Date().toISOString();
  const doc = {
    id: `TA-${db().counters.teachingAssignment}`, ...parsed.fields,
    workloadWarning: workload.warning, workloadOverride: workload.warning && b.workloadOverride === true,
    createdAt: now, updatedAt: now, createdBy: req.actor.id, createdByName: req.actor.name,
  };
  const { assignment, created } = await records.createTeachingAssignment(doc);
  if (!created) return res.status(409).json(teachingDuplicateError(parsed.fields));
  await addAudit({
    type: 'teaching-assignment-create', ...auditActor(req),
    reason: `Teaching assignment created: ${doc.teacherName} (${doc.teacherId}) → ${doc.subjectName}${doc.subjectCode ? ` (${doc.subjectCode})` : ''} — ${offeringClassLabel(doc)}${doc.startDate || doc.endDate ? ` (${doc.startDate || '…'} → ${doc.endDate || '…'})` : ''}${workload.warning ? `; workload warning overridden (${workload.count} active assignments, warning level ${workload.threshold})` : ''}`,
  });
  store.persist();
  res.json({ ok: true, assignment: teachingAssignmentView(assignment), workload });
}));

/* Phase 10F: "Assign Teacher & Schedule" — one flow that assigns a
   teacher to a subject offering AND places the lecture(s) in the
   timetable (day-block + period + room). Atomic in effect: every
   timetable entry is validated (10C/10D rules — teacher/class/room
   conflicts, assignment dates, cascade) BEFORE anything is created,
   so a conflict creates neither the assignment nor any entry. An
   existing active assignment for the same teacher + offering is
   reused, never duplicated. */
app.post('/api/assign-and-schedule', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const schedule = Array.isArray(b.schedule) ? b.schedule : [];
  if (!schedule.length) {
    return res.status(400).json({ ok: false, error: 'Choose at least one day and period to schedule (e.g. Mon–Wed, Period 7).' });
  }
  if (schedule.length > 14) {
    return res.status(400).json({ ok: false, error: 'Too many schedule rows in one request (max 14).' });
  }
  const parsed = await teachingAssignmentFields({
    teacherId: b.teacherId, offeringId: b.offeringId,
    startDate: b.startDate, endDate: b.endDate, status: 'Active',
  }, null);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  const f = parsed.fields;
  const existing = await teachingAssignmentDuplicate(f, null);
  let workload = null;
  if (!existing) {
    workload = await teachingWorkload(f, null);
    if (workload.warning && b.workloadOverride !== true) {
      return res.status(409).json({
        ok: false, code: 'WORKLOAD_WARNING', workload,
        error: `Workload warning: this would give ${f.teacherName} ${workload.count} active teaching assignments (warning level ${workload.threshold}). Confirm to assign anyway — the override is audit-logged.`,
      });
    }
  }
  const status = String(b.status || 'draft').trim().toLowerCase();
  if (!['draft', 'published'].includes(status)) {
    return res.status(400).json({ ok: false, error: 'Status must be draft or published.' });
  }
  /* Pre-validate every entry before creating anything. */
  const validated = [];
  for (const row of schedule) {
    const v = await validateTimetable({
      department: f.department, programme: f.programme, session: f.session,
      semester: f.semester, shift: f.shift, subject: f.subjectName,
      subjectId: f.subjectId, subjectCode: f.subjectCode,
      teacherId: f.teacherId, day: row && row.day,
      period: row && row.period, startTime: row && row.startTime, endTime: row && row.endTime,
      room: b.room, groupId: f.groupId, offeringId: f.offeringId,
      teachingAssignmentId: existing ? existing.id : null,
      lectureType: b.lectureType || (f.subjectType === 'Practical' ? 'Practical' : 'Theory'),
      effectiveFrom: b.effectiveFrom, effectiveTo: b.effectiveTo, status,
    }, null, existing ? {} : { pendingAssignment: { teacherId: f.teacherId, offeringId: f.offeringId } });
    if (v.error) return res.status(v.status).json({ ok: false, error: v.error });
    validated.push(v.entry);
  }
  /* Rows inside the same request must not clash with each other. */
  for (let i = 0; i < validated.length; i++) {
    for (let j = i + 1; j < validated.length; j++) {
      const x = validated[i]; const y = validated[j];
      if (x.day === y.day && x.startTime < y.endTime && y.startTime < x.endTime) {
        return res.status(409).json({ ok: false, error: `Schedule conflict inside this request — two rows overlap on ${x.day} (${x.startTime}–${x.endTime} and ${y.startTime}–${y.endTime}).` });
      }
    }
  }
  /* All valid: create/reuse the assignment, then the entries. */
  let assignment = existing;
  let assignmentCreated = false;
  if (!assignment) {
    if (!db().counters) db().counters = {};
    db().counters.teachingAssignment = (db().counters.teachingAssignment || 0) + 1;
    const now = new Date().toISOString();
    const doc = {
      id: `TA-${db().counters.teachingAssignment}`, ...f,
      workloadWarning: !!(workload && workload.warning),
      workloadOverride: !!(workload && workload.warning && b.workloadOverride === true),
      createdAt: now, updatedAt: now, createdBy: req.actor.id, createdByName: req.actor.name,
    };
    const created = await records.createTeachingAssignment(doc);
    if (!created.created) {
      assignment = await teachingAssignmentDuplicate(f, null);
      if (!assignment) return res.status(409).json(teachingDuplicateError(f));
    } else {
      assignment = created.assignment;
      assignmentCreated = true;
      await addAudit({
        type: 'teaching-assignment-create', ...auditActor(req),
        reason: `Teaching assignment created (Assign & Schedule): ${doc.teacherName} (${doc.teacherId}) → ${doc.subjectName}${doc.subjectCode ? ` (${doc.subjectCode})` : ''} — ${offeringClassLabel(doc)}${workload && workload.warning ? `; workload warning overridden (${workload.count} active assignments, warning level ${workload.threshold})` : ''}`,
      });
    }
  }
  if (!db().counters) db().counters = {};
  const entries = [];
  for (const vEntry of validated) {
    db().counters.timetable = (db().counters.timetable || 0) + 1;
    const entry = {
      id: `TT-${db().counters.timetable}`, ...vEntry,
      teachingAssignmentId: assignment.id,
      status, revision: 1, revisions: [],
      publishedAt: status === 'published' ? new Date().toISOString() : null,
      publishedBy: status === 'published' ? (req.actor.name || req.actor.id) : null,
      active: true, createdAt: new Date().toISOString(),
    };
    timetableList().push(entry);
    entries.push(entry);
    await addAudit({
      type: 'timetable-create', ...auditActor(req),
      reason: `Timetable entry created (Assign & Schedule): ${entry.subject} — ${entry.department} / ${entry.programme} / ${entry.session} / ${entry.semester} / ${entry.shift}, ${entry.day} ${entry.startTime}–${entry.endTime}${entry.room ? `, Room ${entry.room}` : ''}, teacher ${entry.teacherName} (${entry.teacherId}), ${entry.effectiveFrom} → ${entry.effectiveTo}, ${status}`,
    });
  }
  await addAudit({
    type: 'assign-and-schedule', ...auditActor(req),
    reason: `Assign & Schedule: ${f.teacherName} (${f.teacherId}) → ${f.subjectName} — ${offeringClassLabel(f)}; ${assignmentCreated ? 'assignment created' : 'existing assignment reused'}; ${entries.length} timetable entr${entries.length === 1 ? 'y' : 'ies'} (${entries.map((e) => `${e.day} ${e.startTime}`).join(', ')}), ${status}`,
  });
  store.persist();
  const generation = { created: 0, updated: 0, removed: 0 };
  for (const entry of entries) {
    const g = await runGeneration(req, entry);
    generation.created += g.created || 0;
    generation.updated += g.updated || 0;
    generation.removed += g.removed || 0;
  }
  res.json({
    ok: true, assignment: teachingAssignmentView(assignment), assignmentCreated,
    entries, generation, workload,
  });
}));

app.put('/api/teaching-assignments/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const cur = await records.getTeachingAssignmentById(req.params.id);
  if (!cur) return res.status(404).json({ ok: false, error: 'Teaching assignment not found.' });
  const b = req.body || {};
  const parsed = await teachingAssignmentFields(b, cur);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  const dup = await teachingAssignmentDuplicate(parsed.fields, cur.id);
  if (dup) return res.status(409).json(teachingDuplicateError(parsed.fields));
  const workload = await teachingWorkload(parsed.fields, cur.id);
  if (workload.warning && b.workloadOverride !== true && !cur.workloadOverride) {
    return res.status(409).json({
      ok: false, code: 'WORKLOAD_WARNING', workload,
      error: `Workload warning: this would give ${parsed.fields.teacherName} ${workload.count} active teaching assignments (warning level ${workload.threshold}). Confirm to save anyway — the override is audit-logged.`,
    });
  }
  const patch = {
    ...parsed.fields,
    workloadWarning: workload.warning,
    workloadOverride: workload.warning ? (b.workloadOverride === true || !!cur.workloadOverride) : false,
  };
  const changes = Object.entries(patch)
    .filter(([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify(cur[k] ?? null))
    .map(([k, v]) => `${k}: ${cur[k] ?? ''} → ${v ?? ''}`);
  if (!changes.length) return res.json({ ok: true, assignment: teachingAssignmentView(cur), changed: false, workload });
  let updated;
  try {
    updated = await records.updateTeachingAssignment(cur.id, { ...patch, updatedAt: new Date().toISOString() });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json(teachingDuplicateError(parsed.fields));
    throw err;
  }
  await addAudit({
    type: 'teaching-assignment-update', ...auditActor(req),
    reason: `Teaching assignment updated: ${updated.teacherName} → ${updated.subjectName} — ${offeringClassLabel(updated)} (${changes.join('; ')})${workload.warning && b.workloadOverride === true ? '; workload warning overridden' : ''}`,
  });
  store.persist();
  res.json({ ok: true, assignment: teachingAssignmentView(updated), changed: true, workload });
}));

for (const action of ['deactivate', 'reactivate']) {
  app.post(`/api/teaching-assignments/:id/${action}`, ah(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const cur = await records.getTeachingAssignmentById(req.params.id);
    if (!cur) return res.status(404).json({ ok: false, error: 'Teaching assignment not found.' });
    const targetActive = action === 'reactivate';
    if ((cur.active !== false) === targetActive) {
      return res.json({ ok: true, assignment: teachingAssignmentView(cur), changed: false });
    }
    if (targetActive) {
      const parsed = await teachingAssignmentFields({}, { ...cur, status: 'Inactive', active: false });
      if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
      const dup = await teachingAssignmentDuplicate({ ...cur, active: true }, cur.id);
      if (dup) return res.status(409).json(teachingDuplicateError(cur));
    }
    let updated;
    try {
      updated = await records.updateTeachingAssignment(cur.id, {
        active: targetActive, status: targetActive ? 'Active' : 'Inactive',
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err && err.code === 11000) return res.status(409).json(teachingDuplicateError(cur));
      throw err;
    }
    await addAudit({
      type: `teaching-assignment-${action}`, ...auditActor(req),
      reason: `Teaching assignment ${action}d: ${updated.teacherName} → ${updated.subjectName} — ${offeringClassLabel(updated)} (history preserved)`,
    });
    store.persist();
    res.json({ ok: true, assignment: teachingAssignmentView(updated), changed: true });
  }));
}


/* ================= Phase 10C: owner-approved demo data ============== */
/* The owner's college timetable (BS 5th Evening 2024-2028 + BS 7th
   Evening 2023-2027, periods 7-10) loaded as clearly-marked demo
   records so every feature can be tested end to end. EVERY demo
   record carries demoData:true + demoSource, demo teachers use the
   reserved T-9xx range and demo students the reserved 990xxx rolls.
   Seeding is idempotent and chunked (phase + offset); removal deletes
   ONLY demo-marked records (plus attendance/notifications attached to
   them) and restores the pre-demo counts. Super Admin only, explicit
   confirmation strings, audit-logged. No past attendance is invented:
   generated lectures are future Scheduled instances only. */

const DEMO_SOURCE = 'college-timetable-2026';
const DEMO_EFFECTIVE_FROM = '2026-09-07';
const DEMO_EFFECTIVE_TO = '2027-02-28';
const DEMO_ROW_MAP = {
  'Applied Psycology': { department: 'Applied Psychology', programme: 'BS Applied Psychology' },
  BBA: { department: 'Commerce', programme: 'BBA' },
  English: { department: 'English', programme: 'BS English' },
  'Pol. Sci.': { department: 'Political Science', programme: 'BS Political Science' },
  Chemistry: { department: 'Chemistry', programme: 'BS Chemistry' },
  'Comp. Sci': { department: 'Computer Science', programme: 'BS-CS' },
  'Inf. Tech': { department: 'Information Technology', programme: 'BS-IT' },
  Islamiat: { department: 'Islamiat', programme: 'BS Islamiat' },
  Math: { department: 'Mathematics', programme: 'BS Mathematics' },
  Sociology: { department: 'Sociology', programme: 'BS Sociology' },
};

function demoPlan() {
  const { DEMO_TIMETABLE_ROWS } = require('./demoTimetableData');
  const cells = DEMO_TIMETABLE_ROWS.map(([semester, row, room, period, startTime, endTime, fridayStartTime, fridayEndTime, subjectCode, group, teacherName]) => {
    const mapped = DEMO_ROW_MAP[row];
    return {
      semester: `${semester}th`,
      session: semester === 5 ? '2024-2028' : '2023-2027',
      shift: 'Evening',
      department: mapped.department, programme: mapped.programme,
      room: String(room), period, startTime, endTime, fridayStartTime, fridayEndTime,
      subjectCode, group, teacherName,
    };
  });
  const uniq = (items, keyFn) => {
    const seen = new Map();
    items.forEach((x) => { const k = keyFn(x); if (!seen.has(k)) seen.set(k, x); });
    return [...seen.values()];
  };
  const classKey = (c) => [c.department, c.programme, c.session, c.semester, c.shift].join('|');
  const groupScopes = uniq(cells, (c) => `${classKey(c)}|${c.group}`)
    .map((c) => ({
      department: c.department, programme: c.programme, session: c.session,
      semester: c.semester, shift: c.shift, group: c.group,
    }))
    .sort((a, b) => `${a.department}|${a.semester}|${a.group}`.localeCompare(`${b.department}|${b.semester}|${b.group}`, undefined, { numeric: true }));
  const teachers = uniq(cells, (c) => c.teacherName).map((c, i) => {
    const departments = [...new Set(cells.filter((x) => x.teacherName === c.teacherName).map((x) => x.department))];
    return {
      name: c.teacherName, teacherId: `T-${901 + i}`,
      department: departments[0], departmentMemberships: departments,
      password: `Demo#${901 + i}`,
    };
  });
  const teacherByName = new Map(teachers.map((t) => [t.name, t]));
  const subjects = uniq(cells, (c) => `${c.department}|${c.subjectCode}`)
    .map((c) => ({
      department: c.department, programme: c.programme, code: c.subjectCode,
      typicalSemester: c.semester,
    }));
  const offerings = uniq(cells, (c) => `${classKey(c)}|${c.group}|${c.subjectCode}`)
    .map((c) => ({ ...c }));
  const assignments = uniq(cells, (c) => `${c.teacherName}|${classKey(c)}|${c.group}|${c.subjectCode}`)
    .map((c) => ({ ...c, teacherId: teacherByName.get(c.teacherName).teacherId }));
  const timetable = [];
  for (const c of cells) {
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday']) {
      timetable.push({ ...c, day, startTime: c.startTime, endTime: c.endTime, teacherId: teacherByName.get(c.teacherName).teacherId });
    }
    timetable.push({ ...c, day: 'Friday', startTime: c.fridayStartTime, endTime: c.fridayEndTime, teacherId: teacherByName.get(c.teacherName).teacherId });
  }
  return { cells, groupScopes, teachers, subjects, offerings, assignments, timetable };
}

const demoKeyOf = {
  group: (g) => [g.department, g.programme, g.session, g.semester, g.shift, g.group].join('|'),
  subject: (x) => `${x.department}|${x.code}`,
  offering: (c) => [c.department, c.programme, c.session, c.semester, c.shift, c.group, c.subjectCode].join('|'),
  assignment: (c) => `${c.teacherId}|${demoKeyOf.offering(c)}`,
  timetable: (c) => `${demoKeyOf.offering(c)}|${c.teacherId}|${c.day}|${c.period}`,
};

async function demoCounts() {
  const [offerings, assignments, lectures, attendance] = await Promise.all([
    records.listOfferings(), records.listTeachingAssignments(), records.listLectures(), records.listAttendance(),
  ]);
  const demoLectures = lectures.filter((l) => l.demoData);
  const demoLectureIds = new Set(demoLectures.map((l) => l.id));
  return {
    departments: academicList('departments').filter((x) => x.demoData).length,
    programmes: academicList('programmes').filter((x) => x.demoData).length,
    rooms: academicList('rooms').filter((x) => x.demoData).length,
    groups: academicList('groups').filter((x) => x.demoData).length,
    subjects: (db().subjects || []).filter((x) => x.demoData).length,
    teachers: (db().teachers || []).filter((x) => x.demoData).length,
    students: (db().students || []).filter((x) => x.demoData).length,
    offerings: offerings.filter((x) => x.demoData).length,
    teachingAssignments: assignments.filter((x) => x.demoData).length,
    timetableEntries: timetableList().filter((x) => x.demoData).length,
    lectures: demoLectures.length,
    attendance: attendance.filter((a) => demoLectureIds.has(a.lectureId)).length,
  };
}

async function demoTotals() {
  const [offerings, assignments, lectures, attendance] = await Promise.all([
    records.listOfferings(), records.listTeachingAssignments(), records.listLectures(), records.listAttendance(),
  ]);
  return {
    departments: academicList('departments').length,
    programmes: academicList('programmes').length,
    rooms: academicList('rooms').length,
    groups: academicList('groups').length,
    subjects: (db().subjects || []).length,
    teachers: (db().teachers || []).length,
    students: (db().students || []).length,
    offerings: offerings.length,
    teachingAssignments: assignments.length,
    timetableEntries: timetableList().length,
    lectures: lectures.length,
    attendance: attendance.length,
  };
}

app.get('/api/admin/demo-data/status', ah(async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const demo = await demoCounts();
  res.json({
    ok: true, source: DEMO_SOURCE, seeded: demo.timetableEntries > 0,
    demo, totals: await demoTotals(),
    effectiveFrom: DEMO_EFFECTIVE_FROM, effectiveTo: DEMO_EFFECTIVE_TO,
  });
}));

app.post('/api/admin/demo-data/seed', ah(async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const b = req.body || {};
  if (b.confirm !== 'SEED DEMO DATA') {
    return res.status(400).json({ ok: false, error: 'Send confirm: "SEED DEMO DATA" to load the college-timetable demo dataset.' });
  }
  const phase = String(b.phase || 'academic');
  const plan = demoPlan();
  const created = {}; const existing = {}; const errors = [];
  const bump = (bag, key, n = 1) => { bag[key] = (bag[key] || 0) + n; };
  if (!db().counters) db().counters = {};
  const nextAcademicId = (prefix) => {
    db().counters.academic = (db().counters.academic || 0) + 1;
    return `${prefix}-${db().counters.academic}`;
  };

  if (phase === 'academic') {
    for (const dept of [...new Set(plan.cells.map((c) => c.department))]) {
      if (academicRecord('departments', dept)) { bump(existing, 'departments'); continue; }
      academicList('departments').push({ id: nextAcademicId('DEP'), name: dept, active: true, demoData: true, demoSource: DEMO_SOURCE });
      bump(created, 'departments');
    }
    for (const prog of [...new Map(plan.cells.map((c) => [c.programme, c.department])).entries()]) {
      const rec = academicRecord('programmes', prog[0]);
      if (rec) {
        if (rec.department && rec.department !== prog[1]) errors.push(`Programme ${prog[0]} belongs to ${rec.department}, not ${prog[1]} — left unchanged.`);
        bump(existing, 'programmes'); continue;
      }
      academicList('programmes').push({ id: nextAcademicId('PRG'), name: prog[0], department: prog[1], active: true, demoData: true, demoSource: DEMO_SOURCE });
      bump(created, 'programmes');
    }
    for (const room of [...new Set(plan.cells.map((c) => c.room))]) {
      if (academicRecord('rooms', room)) { bump(existing, 'rooms'); continue; }
      academicList('rooms').push({ id: nextAcademicId('ROM'), name: room, type: 'Classroom', active: true, demoData: true, demoSource: DEMO_SOURCE });
      bump(created, 'rooms');
    }
    for (const g of plan.groupScopes) {
      const found = academicList('groups').find((x) => x.name === g.group && x.department === g.department
        && x.programme === g.programme && x.session === g.session && x.semester === g.semester && x.shift === g.shift);
      if (found) { bump(existing, 'groups'); continue; }
      academicList('groups').push({
        id: nextAcademicId('GRP'), name: g.group, department: g.department, programme: g.programme,
        session: g.session, semester: g.semester, shift: g.shift, rollRange: null, active: true,
        demoData: true, demoSource: DEMO_SOURCE, demoKey: demoKeyOf.group(g),
      });
      bump(created, 'groups');
    }
    for (const subj of plan.subjects) {
      const found = (db().subjects || []).find((x) => x.department === subj.department && x.code === subj.code);
      if (found) { bump(existing, 'subjects'); continue; }
      db().counters.subject = (db().counters.subject || 0) + 1;
      db().subjects.push({
        id: `SUB-${db().counters.subject}`, name: subj.code, department: subj.department,
        code: subj.code, programme: subj.programme, programmes: [subj.programme],
        semester: subj.typicalSemester, typicalSemester: subj.typicalSemester, session: '',
        creditHours: null, theoryHours: null, practicalHours: null, subjectType: 'Theory',
        teacherId: null, active: true, demoData: true, demoSource: DEMO_SOURCE, demoKey: demoKeyOf.subject(subj),
      });
      bump(created, 'subjects');
    }
  } else if (phase === 'people') {
    for (const t of plan.teachers) {
      const found = (db().teachers || []).find((x) => x.teacherId === t.teacherId);
      if (found) {
        if (!found.demoData) errors.push(`Teacher ID ${t.teacherId} already belongs to ${found.name} — demo teacher ${t.name} was not created.`);
        bump(existing, 'teachers'); continue;
      }
      db().teachers.push({
        id: t.teacherId, teacherId: t.teacherId, name: t.name, department: t.department,
        shift: 'Evening', employeeId: '', email: '', phone: '', designation: '',
        qualification: '', employmentStatus: '', departmentMemberships: t.departmentMemberships,
        password: hashPassword(t.password), active: true, lastLogin: null,
        mustChangePassword: true, assignments: [], responsibilities: [],
        permissions: { ...TEACHER_PERMISSION_DEFAULTS, canExportReports: true },
        demoData: true, demoSource: DEMO_SOURCE,
      });
      bump(created, 'teachers');
    }
    const studentPasswordHash = hashPassword('Demo#123');
    let seq = 0;
    for (const g of plan.groupScopes) {
      const group = academicList('groups').find((x) => x.name === g.group && x.department === g.department
        && x.programme === g.programme && x.session === g.session && x.semester === g.semester && x.shift === g.shift);
      for (let i = 0; i < 2; i++) {
        seq++;
        const roll = String(990000 + seq);
        if ((db().students || []).some((x) => eqCI(x.collegeRoll, roll))) { bump(existing, 'students'); continue; }
        db().counters.student = (db().counters.student || 0) + 1;
        db().students.push({
          id: `ST-${db().counters.student}`, name: `Demo Student ${String(seq).padStart(3, '0')}`,
          collegeRoll: roll, gcRoll: String(991000 + seq), phone: `0300-990${String(seq).padStart(4, '0')}`,
          department: g.department, program: g.programme, session: g.session,
          semester: g.semester, shift: g.shift,
          groupId: group ? group.id : null, groupName: g.group,
          active: true, cardVersion: 1, cardStatus: 'Active', cardIssuanceId: newCardIssuanceId(), cardToken: newCardToken(), enrollmentHistory: [], cardHistory: [],
          passwordHash: studentPasswordHash, authStatus: 'active',
          demoData: true, demoSource: DEMO_SOURCE,
        });
        bump(created, 'students');
      }
    }
  } else if (phase === 'offerings') {
    const current = await records.listOfferings();
    for (const c of plan.offerings) {
      const key = demoKeyOf.offering(c);
      if (current.some((o) => o.demoKey === key)) { bump(existing, 'offerings'); continue; }
      const subject = (db().subjects || []).find((x) => x.department === c.department && x.code === c.subjectCode);
      const group = academicList('groups').find((x) => x.name === c.group && x.department === c.department
        && x.programme === c.programme && x.session === c.session && x.semester === c.semester && x.shift === c.shift);
      if (!subject || !group) { errors.push(`Offering ${key}: subject/group missing — run the academic phase first.`); continue; }
      const exact = current.find((o) => o.active !== false && o.subjectId === subject.id
        && o.department === c.department && o.programme === c.programme && o.session === c.session
        && o.semester === c.semester && o.shift === c.shift && (o.groupId || null) === group.id);
      if (exact) { bump(existing, 'offerings'); continue; }
      const parsed = offeringFields({
        department: c.department, programme: c.programme, session: c.session, semester: c.semester,
        shift: c.shift, groupId: group.id, subjectId: subject.id, academicYear: '2026-27',
        effectiveFrom: DEMO_EFFECTIVE_FROM, effectiveTo: DEMO_EFFECTIVE_TO, status: 'Active',
      }, null);
      if (parsed.error) { errors.push(`Offering ${key}: ${parsed.error}`); continue; }
      db().counters.offering = (db().counters.offering || 0) + 1;
      const now = new Date().toISOString();
      const doc = {
        id: `OFF-${db().counters.offering}`, ...parsed.fields,
        demoData: true, demoSource: DEMO_SOURCE, demoKey: key,
        createdAt: now, updatedAt: now, createdBy: req.actor.id, createdByName: req.actor.name,
      };
      const { created: made } = await records.createOffering(doc);
      if (made) { current.push(doc); bump(created, 'offerings'); } else bump(existing, 'offerings');
    }
  } else if (phase === 'assignments') {
    const offerings = await records.listOfferings();
    const current = await records.listTeachingAssignments();
    for (const c of plan.assignments) {
      const key = demoKeyOf.assignment(c);
      if (current.some((a) => a.demoKey === key)) { bump(existing, 'teachingAssignments'); continue; }
      const offering = offerings.find((o) => o.demoKey === demoKeyOf.offering(c))
        || offerings.find((o) => o.active !== false && o.department === c.department && o.programme === c.programme
          && o.session === c.session && o.semester === c.semester && o.shift === c.shift
          && o.groupName === c.group && o.subjectCode === c.subjectCode);
      if (!offering) { errors.push(`Assignment ${key}: offering missing — run the offerings phase first.`); continue; }
      if (current.some((a) => a.active !== false && a.teacherId === c.teacherId && a.offeringId === offering.id)) {
        bump(existing, 'teachingAssignments'); continue;
      }
      const parsed = await teachingAssignmentFields({
        teacherId: c.teacherId, offeringId: offering.id,
        startDate: DEMO_EFFECTIVE_FROM, endDate: DEMO_EFFECTIVE_TO, status: 'Active',
      }, null);
      if (parsed.error) { errors.push(`Assignment ${key}: ${parsed.error}`); continue; }
      db().counters.teachingAssignment = (db().counters.teachingAssignment || 0) + 1;
      const now = new Date().toISOString();
      const doc = {
        id: `TA-${db().counters.teachingAssignment}`, ...parsed.fields,
        workloadWarning: false, workloadOverride: false,
        demoData: true, demoSource: DEMO_SOURCE, demoKey: key,
        createdAt: now, updatedAt: now, createdBy: req.actor.id, createdByName: req.actor.name,
      };
      const { created: made } = await records.createTeachingAssignment(doc);
      if (made) { current.push(doc); bump(created, 'teachingAssignments'); } else bump(existing, 'teachingAssignments');
    }
  } else if (phase === 'timetable') {
    const offset = Math.max(0, Number(b.offset) || 0);
    const limit = Math.min(100, Math.max(1, Number(b.limit) || 50));
    const slice = plan.timetable.slice(offset, offset + limit);
    const offerings = await records.listOfferings();
    const assignments = await records.listTeachingAssignments();
    const [all, attendance] = await Promise.all([records.listLectures(), records.listAttendance()]);
    const attCount = new Map();
    attendance.forEach((a) => attCount.set(a.lectureId, (attCount.get(a.lectureId) || 0) + 1));
    const shared = { all, attendance, attCount, byKey: new Map(all.map((l) => [records.lectureKeyOf(l), l])) };
    let lecturesCreated = 0;
    for (const c of slice) {
      const key = demoKeyOf.timetable(c);
      let entry = timetableList().find((e) => e.demoKey === key);
      if (entry) bump(existing, 'timetableEntries');
      else {
        const offering = offerings.find((o) => o.demoKey === demoKeyOf.offering(c));
        const assignment = assignments.find((a) => a.demoKey === demoKeyOf.assignment(c));
        const subject = (db().subjects || []).find((x) => x.department === c.department && x.code === c.subjectCode);
        const group = academicList('groups').find((x) => x.name === c.group && x.department === c.department
          && x.programme === c.programme && x.session === c.session && x.semester === c.semester && x.shift === c.shift);
        const v = await validateTimetable({
          department: c.department, programme: c.programme, session: c.session, semester: c.semester,
          shift: c.shift, subject: c.subjectCode, subjectId: subject && subject.id,
          teacherId: c.teacherId, day: c.day, startTime: c.startTime, endTime: c.endTime,
          room: c.room, groupId: group && group.id, offeringId: offering && offering.id,
          teachingAssignmentId: assignment && assignment.id,
          effectiveFrom: DEMO_EFFECTIVE_FROM, effectiveTo: DEMO_EFFECTIVE_TO,
        }, null);
        if (v.error) { errors.push(`Timetable ${key}: ${v.error}`); continue; }
        db().counters.timetable = (db().counters.timetable || 0) + 1;
        entry = {
          id: `TT-${db().counters.timetable}`, ...v.entry, active: true,
          demoData: true, demoSource: DEMO_SOURCE, demoKey: key,
          createdAt: new Date().toISOString(),
        };
        timetableList().push(entry);
        bump(created, 'timetableEntries');
      }
      const g = await runGeneration(req, entry, shared, { audit: false, notify: false });
      lecturesCreated += g.created;
    }
    bump(created, 'lectures', lecturesCreated);
    const nextOffset = offset + slice.length;
    await addAudit({
      type: 'demo-data-seed', ...auditActor(req),
      reason: `Demo data seed (timetable ${offset + 1}-${nextOffset} of ${plan.timetable.length}): ${created.timetableEntries || 0} entries created, ${existing.timetableEntries || 0} already present, ${lecturesCreated} lectures generated${errors.length ? `, ${errors.length} error(s)` : ''}`,
    });
    store.persist();
    await store.saveNow();
    return res.json({
      ok: errors.length === 0, phase, created, existing, errors,
      nextOffset, total: plan.timetable.length, done: nextOffset >= plan.timetable.length,
      demo: await demoCounts(),
    });
  } else {
    return res.status(400).json({ ok: false, error: `Unknown demo seed phase "${phase}" — use academic, people, offerings, assignments or timetable.` });
  }

  await addAudit({
    type: 'demo-data-seed', ...auditActor(req),
    reason: `Demo data seed (${phase}): created ${JSON.stringify(created)}, already present ${JSON.stringify(existing)}${errors.length ? `, errors: ${errors.join(' | ')}` : ''}`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: errors.length === 0, phase, created, existing, errors, done: true, demo: await demoCounts() });
}));

app.post('/api/admin/demo-data/remove', ah(async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const b = req.body || {};
  if (b.confirm !== 'REMOVE DEMO DATA') {
    return res.status(400).json({ ok: false, error: 'Send confirm: "REMOVE DEMO DATA" to remove only the demo-marked records.' });
  }
  const before = await demoCounts();
  const [offerings, assignments, lectures, attendance] = await Promise.all([
    records.listOfferings(), records.listTeachingAssignments(), records.listLectures(), records.listAttendance(),
  ]);
  const demoOfferings = offerings.filter((o) => o.demoData);
  const demoAssignments = assignments.filter((a) => a.demoData);
  const demoEntries = timetableList().filter((e) => e.demoData);
  const demoOfferingIds = new Set(demoOfferings.map((o) => o.id));
  const demoAssignmentIds = new Set(demoAssignments.map((a) => a.id));
  const demoEntryIds = new Set(demoEntries.map((e) => e.id));
  const demoLectures = lectures.filter((l) => l.demoData || demoEntryIds.has(l.timetableId)
    || demoOfferingIds.has(l.offeringId) || demoAssignmentIds.has(l.teachingAssignmentId));
  const demoLectureIds = new Set(demoLectures.map((l) => l.id));
  const demoAttendance = attendance.filter((a) => demoLectureIds.has(a.lectureId));
  /* B10 preflight: refuse (remove NOTHING) when non-demo records
     reference demo records — removal must never take real history
     with it. */
  const demoStudents0 = (db().students || []).filter((x) => x.demoData);
  const demoTeachers0 = (db().teachers || []).filter((x) => x.demoData);
  const demoStudentIds0 = new Set(demoStudents0.map((x) => x.id));
  const demoTeacherIds0 = new Set(demoTeachers0.map((x) => x.teacherId));
  const demoSubjectIds = new Set((db().subjects || []).filter((x) => x.demoData).map((x) => x.id));
  const demoGroupIds = new Set(academicList('groups').filter((x) => x.demoData).map((x) => x.id));
  const demoRoomIds = new Set(academicList('rooms').filter((x) => x.demoData).map((x) => x.id));
  const blockers = [];
  const nonDemoLectures = demoLectures.filter((l) => !l.demoData);
  if (nonDemoLectures.length) blockers.push(`${nonDemoLectures.length} non-demo lecture(s) reference demo offering/assignment/timetable records`);
  const realAttendance = demoAttendance.filter((a) => !demoStudentIds0.has(a.studentId));
  if (realAttendance.length) blockers.push(`${realAttendance.length} attendance record(s) of non-demo students sit on demo lectures`);
  const realInDemoGroups = (db().students || []).filter((x) => !x.demoData && demoGroupIds.has(x.groupId));
  if (realInDemoGroups.length) blockers.push(`${realInDemoGroups.length} non-demo student(s) are in demo groups`);
  const realEntries = timetableList().filter((e) => !e.demoData && (demoTeacherIds0.has(e.teacherId)
    || demoSubjectIds.has(e.subjectId) || demoGroupIds.has(e.groupId) || demoRoomIds.has(e.roomId)
    || demoOfferingIds.has(e.offeringId) || demoAssignmentIds.has(e.teachingAssignmentId)));
  if (realEntries.length) blockers.push(`${realEntries.length} non-demo timetable entr(ies) reference demo teacher/subject/group/room/offering/assignment`);
  const realLectures2 = lectures.filter((l) => !l.demoData && (demoTeacherIds0.has(l.teacherId)
    || demoSubjectIds.has(l.subjectId) || demoGroupIds.has(l.groupId)));
  if (realLectures2.length) blockers.push(`${realLectures2.length} non-demo lecture(s) reference a demo teacher/subject/group`);
  const realDisputes = (db().disputes || []).filter((d) => !demoStudentIds0.has(d.studentId) && demoTeacherIds0.has(d.teacherId));
  if (realDisputes.length) blockers.push(`${realDisputes.length} dispute(s) of non-demo students reference demo teachers`);
  if (blockers.length) {
    await addAudit({ type: 'demo-data-remove-refused', ...auditActor(req),
      reason: `Demo data removal REFUSED (preflight): ${blockers.join('; ')} — nothing removed` });
    store.persist();
    return res.status(409).json({ ok: false, blockers,
      error: `Demo data cannot be removed safely — ${blockers.join('; ')}. Nothing was removed. Unlink the real records first.` });
  }
  /* B10 snapshot for all-or-nothing restore on save failure. */
  const mainSnapshot = {
    timetable: db().timetable, students: db().students, teachers: db().teachers,
    subjects: db().subjects, leaves: db().leaves, disputes: db().disputes,
    notifications: db().notifications,
    academic: structuredClone(db().academic || {}),
  };
  const removedRecords = { attendance: demoAttendance, lectures: demoLectures, teachingAssignments: demoAssignments, offerings: demoOfferings };
  const removed = {};
  removed.attendance = await records.removeRecordsByIds('attendance', demoAttendance.map((a) => a.id));
  removed.lectures = await records.removeRecordsByIds('lectures', demoLectures.map((l) => l.id));
  removed.teachingAssignments = await records.removeRecordsByIds('teachingAssignments', demoAssignments.map((a) => a.id));
  removed.offerings = await records.removeRecordsByIds('offerings', demoOfferings.map((o) => o.id));
  db().timetable = timetableList().filter((e) => !e.demoData);
  removed.timetableEntries = demoEntries.length;

  const demoStudents = (db().students || []).filter((x) => x.demoData);
  const demoTeachers = (db().teachers || []).filter((x) => x.demoData);
  const demoStudentIds = new Set(demoStudents.map((x) => x.id));
  const demoTeacherIds = new Set(demoTeachers.map((x) => x.teacherId));
  const beforeLeaves = (db().leaves || []).length;
  db().leaves = (db().leaves || []).filter((l) => !demoStudentIds.has(l.studentId));
  removed.leaves = beforeLeaves - db().leaves.length;
  const beforeDisputes = (db().disputes || []).length;
  db().disputes = (db().disputes || []).filter((d) => !demoStudentIds.has(d.studentId) && !demoTeacherIds.has(d.teacherId));
  removed.disputes = beforeDisputes - db().disputes.length;
  const beforeNotifs = (db().notifications || []).length;
  db().notifications = (db().notifications || []).filter((n) => !demoStudentIds.has(n.userId) && !demoTeacherIds.has(n.userId));
  removed.notifications = beforeNotifs - db().notifications.length;
  db().students = (db().students || []).filter((x) => !x.demoData);
  removed.students = demoStudents.length;
  db().teachers = (db().teachers || []).filter((x) => !x.demoData);
  removed.teachers = demoTeachers.length;
  for (const t of demoTeachers) await sessions.removeForUser('teacher', t.teacherId);
  for (const st of demoStudents) await sessions.removeForUser('student', st.id);
  const demoSubjects = (db().subjects || []).filter((x) => x.demoData);
  db().subjects = (db().subjects || []).filter((x) => !x.demoData);
  removed.subjects = demoSubjects.length;

  /* Academic records the seed created are removed only when nothing
     non-demo still references them; anything retained is reported. */
  const retained = [];
  const [leftOfferings, leftAssignments] = await Promise.all([records.listOfferings(), records.listTeachingAssignments()]);
  const referenced = (kind, rec) => {
    if (kind === 'groups') {
      return (db().students || []).some((x) => x.groupId === rec.id)
        || leftOfferings.some((o) => o.groupId === rec.id)
        || leftAssignments.some((a) => a.groupId === rec.id)
        || timetableList().some((e) => e.groupId === rec.id);
    }
    if (kind === 'rooms') return timetableList().some((e) => String(e.room || '').toLowerCase() === rec.name.toLowerCase());
    if (kind === 'programmes') {
      return (db().students || []).some((x) => x.program === rec.name)
        || (db().subjects || []).some((x) => (x.programmes || []).includes(rec.name) || x.programme === rec.name)
        || academicList('groups').some((g) => g.programme === rec.name)
        || leftOfferings.some((o) => o.programme === rec.name)
        || timetableList().some((e) => e.programme === rec.name);
    }
    if (kind === 'departments') {
      return (db().students || []).some((x) => x.department === rec.name)
        || (db().teachers || []).some((x) => x.department === rec.name || (x.departmentMemberships || []).includes(rec.name))
        || (db().subjects || []).some((x) => x.department === rec.name)
        || academicList('programmes').some((x) => x.department === rec.name)
        || academicList('groups').some((g) => g.department === rec.name)
        || leftOfferings.some((o) => o.department === rec.name)
        || timetableList().some((e) => e.department === rec.name);
    }
    return false;
  };
  for (const kind of ['groups', 'rooms', 'programmes', 'departments']) {
    const list = academicList(kind);
    const demoRecs = list.filter((x) => x.demoData);
    let n = 0;
    for (const rec of demoRecs) {
      if (referenced(kind, rec)) { retained.push(`${kind}: ${rec.name}`); continue; }
      const ix = list.findIndex((x) => x.id === rec.id);
      if (ix >= 0) { list.splice(ix, 1); n++; }
    }
    removed[kind] = n;
  }

  await addAudit({
    type: 'demo-data-remove', ...auditActor(req),
    reason: `Demo data removed (only demo-marked records): ${JSON.stringify(removed)}${retained.length ? `; retained because still referenced: ${retained.join(', ')}` : ''}`,
  });
  store.persist();
  const saved = await store.saveNow();
  if (saved && saved.ok === false) {
    /* Restore main document + re-insert removed records (best
       effort; preflight above is the primary guard). */
    Object.assign(db(), mainSnapshot);
    try {
      for (const o of removedRecords.offerings) await records.createOffering(o);
      for (const a of removedRecords.teachingAssignments) await records.createTeachingAssignment(a);
      for (const l of removedRecords.lectures) await records.createLecture(l);
      for (const a of removedRecords.attendance) await records.insertAttendance(a);
    } catch { /* reported below */ }
    store.persist();
    return res.status(saved.stale ? 409 : 503).json({ ok: false,
      error: 'Demo data removal could not be saved — the removal was rolled back. Please try again.' });
  }
  res.json({ ok: true, before, removed, retained, demo: await demoCounts(), totals: await demoTotals() });
}));

/* ============ University platform: faculties ======================= */
/* A faculty groups departments (department.facultyId, optional).
   Admin/HOD manage faculties (create/edit/deactivate/reactivate —
   never delete, so department links and history survive); teachers
   and students may only read active faculties. Names are unique
   (case-insensitive) across active AND deactivated faculties, so a
   deactivated faculty's name cannot be silently reused. */

function facultyFields(b, base) {
  const cur = base || {};
  const pick = (key) => (b[key] !== undefined ? String(b[key] ?? '').trim() : String(cur[key] ?? '').trim());
  const fields = { name: pick('name'), code: pick('code'), description: pick('description') };
  if (!fields.name) return { error: 'Faculty name is required.' };
  if (fields.name.length > 120) return { error: 'Faculty name must be at most 120 characters.' };
  if (fields.code.length > 30) return { error: 'Faculty code must be at most 30 characters.' };
  if (fields.description.length > 500) return { error: 'Faculty description must be at most 500 characters.' };
  const nameClash = facultiesList().find((f) => f.id !== cur.id
    && String(f.name || '').toLowerCase() === fields.name.toLowerCase());
  if (nameClash) return { status: 409, error: `A faculty named "${fields.name}" already exists${nameClash.active === false ? ' (deactivated — reactivate it instead of creating a duplicate)' : ''}.` };
  if (fields.code) {
    const codeClash = facultiesList().find((f) => f.id !== cur.id && f.code
      && String(f.code).toLowerCase() === fields.code.toLowerCase());
    if (codeClash) return { status: 409, error: `Faculty code "${fields.code}" is already used by "${codeClash.name}".` };
  }
  return { fields };
}

app.get('/api/faculties', (req, res) => {
  res.json({ ok: true, faculties: facultiesView(req.actor.role) });
});

app.post('/api/faculties', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const parsed = facultyFields(req.body || {}, null);
  if (parsed.error) return res.status(parsed.status || 400).json({ ok: false, error: parsed.error });
  if (!db().counters) db().counters = {};
  db().counters.faculty = (db().counters.faculty || 0) + 1;
  const now = new Date().toISOString();
  const faculty = {
    id: `FAC-${db().counters.faculty}`, ...parsed.fields, active: true,
    createdAt: now, updatedAt: now, createdBy: req.actor.id, createdByName: req.actor.name,
  };
  facultiesList().push(faculty);
  if (!(await flushMutation(res))) return;
  await addAudit({
    type: 'faculty-create', ...auditActor(req),
    reason: `Faculty created: ${faculty.name}${faculty.code ? ` (${faculty.code})` : ''}`,
  });
  store.persist();
  res.json({ ok: true, faculty: facultyView(faculty) });
}));

app.put('/api/faculties/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const faculty = facultiesList().find((f) => f.id === req.params.id);
  if (!faculty) return res.status(404).json({ ok: false, error: 'Faculty not found.' });
  const parsed = facultyFields(req.body || {}, faculty);
  if (parsed.error) return res.status(parsed.status || 400).json({ ok: false, error: parsed.error });
  const changes = Object.entries(parsed.fields)
    .filter(([k, v]) => v !== String(faculty[k] ?? ''))
    .map(([k, v]) => `${k}: ${faculty[k] ?? ''} → ${v}`);
  if (!changes.length) return res.json({ ok: true, faculty: facultyView(faculty), changed: false });
  Object.assign(faculty, parsed.fields, { updatedAt: new Date().toISOString() });
  if (!(await flushMutation(res))) return;
  await addAudit({
    type: 'faculty-update', ...auditActor(req),
    reason: `Faculty updated: ${faculty.name} — ${changes.join('; ')}`,
  });
  store.persist();
  res.json({ ok: true, faculty: facultyView(faculty), changed: true });
}));

for (const action of ['deactivate', 'reactivate']) {
  app.post(`/api/faculties/:id/${action}`, ah(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const faculty = facultiesList().find((f) => f.id === req.params.id);
    if (!faculty) return res.status(404).json({ ok: false, error: 'Faculty not found.' });
    const target = action === 'reactivate';
    if ((faculty.active !== false) === target) {
      return res.json({ ok: true, faculty: facultyView(faculty), changed: false });
    }
    /* Deactivation never unlinks departments: their facultyId stays
       as history; the faculty simply stops being selectable. */
    faculty.active = target;
    faculty.updatedAt = new Date().toISOString();
    if (!(await flushMutation(res))) return;
    await addAudit({
      type: `faculty-${action}`, ...auditActor(req),
      reason: `Faculty ${action}d: ${faculty.name} (${facultyView(faculty).departmentCount} department(s) linked; links preserved)`,
    });
    store.persist();
    res.json({ ok: true, faculty: facultyView(faculty), changed: true });
  }));
}

/* ============ University platform: teacher responsibilities ======== */
/* Explicit coordinator/advisor scope, assigned by Admin/HOD only and
   stored on the teacher record:
     { id, type: 'course-coordinator'|'program-coordinator'|
                 'academic-advisor',
       subjectId?, program?, department?, studentIds?[],
       createdAt, createdBy, createdByName }
   A designation label ('Course Coordinator' etc.) grants NOTHING by
   itself — GET /api/teacher/responsibilities derives its scope
   solely from these records, for the signed-in teacher only. */
const RESPONSIBILITY_TYPES = ['course-coordinator', 'program-coordinator', 'academic-advisor'];

function teacherResponsibilities(t) {
  if (!Array.isArray(t.responsibilities)) t.responsibilities = [];
  return t.responsibilities;
}
function responsibilityView(r) {
  const subject = r.subjectId ? (db().subjects || []).find((x) => x.id === r.subjectId) : null;
  return {
    ...r,
    ...(r.subjectId ? {
      subjectName: subject ? subject.name : '',
      subjectCode: subject ? (subject.code || '') : '',
    } : {}),
    ...(Array.isArray(r.studentIds) ? { studentCount: r.studentIds.length } : {}),
  };
}
const responsibilityLabel = (r) => {
  const v = responsibilityView(r);
  if (r.type === 'course-coordinator') return `course coordinator for ${v.subjectName || r.subjectId}${r.program ? ` (${r.program})` : ''}`;
  if (r.type === 'program-coordinator') return `program coordinator for ${r.program}`;
  return `academic advisor for ${(r.studentIds || []).length} student(s)`;
};

/* Validate a responsibility assignment body against the teacher's
   existing responsibilities. Returns { fields } or { error, status }. */
function responsibilityFields(b, teacher) {
  const type = String(b.type || '').trim();
  if (!RESPONSIBILITY_TYPES.includes(type)) {
    return { error: `Responsibility type must be one of ${RESPONSIBILITY_TYPES.join(', ')}.` };
  }
  const canon = (kind, v) => { const r = v ? academicRecord(kind, v) : null; return r ? r.name : v; };
  let department = canon('departments', String(b.department || '').trim());
  let program = canon('programmes', String(b.program || b.programme || '').trim());
  if (department && !academicRecord('departments', department)) {
    return { error: `Department "${department}" does not exist — add it in Academic Structure first.` };
  }
  if (program && !academicRecord('programmes', program)) {
    return { error: `Programme "${program}" does not exist — add it in Academic Structure first.` };
  }
  const existing = teacherResponsibilities(teacher);
  if (type === 'course-coordinator') {
    let subject = null;
    const subjectId = String(b.subjectId || '').trim();
    const subjectName = String(b.subject || b.subjectName || '').trim();
    if (subjectId) subject = (db().subjects || []).find((x) => x.id === subjectId) || null;
    else if (subjectName) {
      subject = (db().subjects || []).find((x) => x.name.toLowerCase() === subjectName.toLowerCase()
        && (!department || x.department === department))
        || (db().subjects || []).find((x) => x.name.toLowerCase() === subjectName.toLowerCase()) || null;
    }
    if (!subject) return { error: 'Choose a subject from the catalogue for a course coordinator (subjectId).' };
    if (subject.active === false) return { error: `Subject "${subject.name}" is deactivated and cannot take a course coordinator.` };
    if (!department) department = subject.department || '';
    if (existing.some((r) => r.type === type && r.subjectId === subject.id
      && String(r.program || '') === String(program || ''))) {
      return { status: 409, error: `${teacher.name} is already course coordinator for "${subject.name}"${program ? ` (${program})` : ''}.` };
    }
    return { fields: { type, subjectId: subject.id, ...(program ? { program } : {}), ...(department ? { department } : {}) } };
  }
  if (type === 'program-coordinator') {
    if (!program) return { error: 'Programme is required for a program coordinator (program).' };
    if (!department) department = programmeDepartmentOf(program) || '';
    if (existing.some((r) => r.type === type && String(r.program || '').toLowerCase() === program.toLowerCase())) {
      return { status: 409, error: `${teacher.name} is already program coordinator for ${program}.` };
    }
    return { fields: { type, program, ...(department ? { department } : {}) } };
  }
  /* academic-advisor */
  if (!Array.isArray(b.studentIds) || !b.studentIds.length) {
    return { error: 'studentIds must be a non-empty list of student ids for an academic advisor.' };
  }
  const studentIds = [...new Set(b.studentIds.map((v) => String(v || '').trim()).filter(Boolean))];
  if (!studentIds.length) return { error: 'studentIds must contain at least one student id.' };
  if (studentIds.length > 500) return { error: 'An academic advisor can hold at most 500 advisees in one assignment.' };
  for (const id of studentIds) {
    if (!studentById(id)) return { error: `Student "${id}" does not exist.` };
  }
  const already = existing.filter((r) => r.type === type)
    .flatMap((r) => r.studentIds || []).filter((id) => studentIds.includes(id));
  if (already.length) {
    return { status: 409, error: `${teacher.name} already advises student(s) ${[...new Set(already)].join(', ')} — remove that assignment first or send only new advisees.` };
  }
  return { fields: { type, studentIds, ...(program ? { program } : {}), ...(department ? { department } : {}) } };
}

app.get('/api/teachers/:id/responsibilities', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = findTeacher(req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  res.json({
    ok: true, teacherId: t.teacherId, teacherName: t.name, designation: t.designation || '',
    responsibilities: teacherResponsibilities(t).map(responsibilityView),
  });
});

app.post('/api/teachers/:id/responsibilities', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = findTeacher(req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  if (t.active === false) {
    return res.status(400).json({ ok: false, error: `Teacher ${t.name} (${t.teacherId}) is deactivated and cannot take a responsibility.` });
  }
  const parsed = responsibilityFields(req.body || {}, t);
  if (parsed.error) return res.status(parsed.status || 400).json({ ok: false, error: parsed.error });
  if (!db().counters) db().counters = {};
  db().counters.responsibility = (db().counters.responsibility || 0) + 1;
  const responsibility = {
    id: `RESP-${db().counters.responsibility}`, ...parsed.fields,
    createdAt: new Date().toISOString(), createdBy: req.actor.id, createdByName: req.actor.name,
  };
  teacherResponsibilities(t).push(responsibility);
  if (!(await flushMutation(res))) return;
  await addAudit({
    type: 'responsibility-assign', ...auditActor(req),
    reason: `Responsibility assigned: ${t.name} (${t.teacherId}) is now ${responsibilityLabel(responsibility)}`,
  });
  store.persist();
  res.json({ ok: true, responsibility: responsibilityView(responsibility), responsibilities: teacherResponsibilities(t).map(responsibilityView) });
}));

async function removeResponsibility(req, res) {
  if (!requireAdmin(req, res)) return;
  const t = findTeacher(req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  const list = teacherResponsibilities(t);
  const idx = list.findIndex((r) => r.id === req.params.respId);
  if (idx < 0) return res.status(404).json({ ok: false, error: 'Responsibility not found for this teacher.' });
  const [removed] = list.splice(idx, 1);
  if (!(await flushMutation(res))) return;
  await addAudit({
    type: 'responsibility-remove', ...auditActor(req),
    reason: `Responsibility removed: ${t.name} (${t.teacherId}) is no longer ${responsibilityLabel(removed)}`,
  });
  store.persist();
  res.json({ ok: true, removed: responsibilityView(removed), responsibilities: list.map(responsibilityView) });
}
app.delete('/api/teachers/:id/responsibilities/:respId', ah(removeResponsibility));
app.post('/api/teachers/:id/responsibilities/:respId/remove', ah(removeResponsibility));

/* Scoped read for the signed-in teacher. The scope comes ONLY from
   the token's own responsibility records — a teacherId naming
   someone else is refused, and a teacher with no responsibilities
   (whatever his designation says) receives an empty list. */
app.get('/api/teacher/responsibilities', ah(async (req, res) => {
  if (req.actor.role !== 'teacher') {
    return res.status(403).json({ ok: false, error: 'Only a teacher has scoped responsibilities — Admin/HOD use GET /api/teachers/:id/responsibilities.' });
  }
  const asked = String((req.query || {}).teacherId || '').trim();
  if (asked && asked !== req.actor.id) {
    return res.status(403).json({ ok: false, error: 'You can only view your own responsibilities.' });
  }
  const teacher = req.actor.record;
  const mine = teacherResponsibilities(teacher);
  if (!mine.length) {
    return res.json({
      ok: true, teacherId: teacher.teacherId, teacherName: teacher.name,
      designation: teacher.designation || '', responsibilities: [],
    });
  }
  const [offerings, teachingAssignments, data] = await Promise.all([
    records.listOfferings(), records.listTeachingAssignments(), dataView(),
  ]);
  const idx = stats.buildIndex(data);
  const activeOfferings = offerings.filter((o) => o.active !== false);
  const activeAssignments = teachingAssignments.filter((a) => a.active !== false);
  const teachersOf = (offeringIds) => activeAssignments
    .filter((a) => offeringIds.includes(a.offeringId))
    .map((a) => {
      const t = (db().teachers || []).find((x) => x.teacherId === a.teacherId);
      return {
        teacherId: a.teacherId, teacherName: t ? t.name : (a.teacherName || ''),
        offeringId: a.offeringId, classLabel: offeringClassLabel(a),
      };
    });
  const offeringSummary = (o) => {
    const v = offeringView(o);
    return {
      id: v.id, subjectId: v.subjectId, subjectName: v.subjectName, subjectCode: v.subjectCode,
      department: v.department, programme: v.programme, session: v.session,
      semester: v.semester, shift: v.shift, groupId: v.groupId || null, groupName: v.groupName || '',
      classLabel: v.classLabel, active: v.active !== false,
    };
  };
  const responsibilities = mine.map((r) => {
    const base = responsibilityView(r);
    if (r.type === 'course-coordinator') {
      const subject = (db().subjects || []).find((x) => x.id === r.subjectId) || null;
      const scoped = activeOfferings.filter((o) => o.subjectId === r.subjectId
        && (!r.department || o.department === r.department)
        && (!r.program || o.programme === r.program));
      /* Attendance over held lectures of this subject (in scope):
         record counts, with Leave excluded from the percentage
         denominator exactly as the shared stats policy treats it. */
      const lectures = data.lectures.filter((l) => lectureStatus(l) !== 'Scheduled'
        && lectureStatus(l) !== 'Cancelled'
        && (l.subjectId === r.subjectId || (!l.subjectId && subject && l.subject === subject.name))
        && (!r.department || l.department === r.department)
        && (!r.program || !l.programme || l.programme === r.program));
      const lectureIds = new Set(lectures.map((l) => l.id));
      const counts = { present: 0, late: 0, absent: 0, leave: 0 };
      data.attendance.forEach((a) => {
        if (!lectureIds.has(a.lectureId)) return;
        if (a.status === 'Present') counts.present++;
        else if (a.status === 'Late') counts.late++;
        else if (a.status === 'Absent') counts.absent++;
        else if (a.status === 'Leave') counts.leave++;
      });
      const policy = stats.policyOf(data);
      const attended = counts.present + (policy.lateCountsAsAttended ? counts.late : 0);
      const denominator = counts.present + counts.late + counts.absent;
      return {
        ...base,
        subject: subject ? {
          id: subject.id, name: subject.name, code: subject.code || '',
          department: subject.department, subjectType: subject.subjectType || 'Theory',
          creditHours: subject.creditHours ?? null,
          theoryHours: subject.theoryHours ?? null, practicalHours: subject.practicalHours ?? null,
        } : null,
        offerings: scoped.map(offeringSummary),
        teachers: teachersOf(scoped.map((o) => o.id)),
        attendanceSummary: {
          lectures: lectures.length, ...counts, attended,
          records: denominator + counts.leave,
          percentage: stats.pct(attended, denominator),
        },
      };
    }
    if (r.type === 'program-coordinator') {
      const scoped = activeOfferings.filter((o) => o.programme === r.program
        && (!r.department || o.department === r.department));
      const today = todayStr();
      const entries = timetableList().filter((e) => e.active !== false && entryPublished(e)
        && e.programme === r.program && (!r.department || e.department === r.department));
      const current = entries.filter((e) => (!e.effectiveFrom || e.effectiveFrom <= today)
        && (!e.effectiveTo || e.effectiveTo >= today));
      const byDay = {};
      current.forEach((e) => { byDay[e.day] = (byDay[e.day] || 0) + 1; });
      return {
        ...base,
        offerings: scoped.map(offeringSummary),
        teachers: teachersOf(scoped.map((o) => o.id)),
        timetableSummary: {
          entries: entries.length,
          weeklyLectures: current.length,
          byDay,
          subjects: [...new Set(current.map((e) => e.subject))].sort(),
          teacherIds: [...new Set(current.map((e) => e.teacherId))].sort(),
          classes: [...new Set(current.map((e) => offeringClassLabel(e)))].sort(),
        },
      };
    }
    /* academic-advisor: advisees with overall attendance % through
       the ONE shared stats service; no GC Roll / QR ever leaves here. */
    const advisees = (r.studentIds || []).map((id) => studentById(id)).filter(Boolean).map((s) => {
      const agg = stats.studentStats(data, idx, s, data.lectures);
      return {
        id: s.id, name: s.name, collegeRoll: s.collegeRoll,
        department: s.department, program: s.program, session: s.session,
        semester: s.semester, shift: s.shift, active: s.active !== false,
        attendance: {
          eligible: agg.eligible, attended: agg.attended, present: agg.present,
          late: agg.late, absent: agg.absent, leave: agg.leave,
          notMarked: agg.notMarked, percentage: agg.percentage,
        },
      };
    });
    return { ...base, advisees };
  });
  res.json({
    ok: true, teacherId: teacher.teacherId, teacherName: teacher.name,
    designation: teacher.designation || '', responsibilities,
  });
}));

/* ============ University platform: teacher workload ================ */
/* GET /api/teachers/:id/workload — Admin/HOD for any teacher, a
   teacher only for himself. Assigned subjects/sections come from
   active Teaching Assignments (exact) plus the legacy checkbox
   scopes; weekly lectures from the published timetable entries in
   force today; theory/practical hours from the subject catalogue
   (distinct assigned subjects — a subject taught to three sections
   counts its catalogue hours once, and subjects with no hours
   recorded are named, never invented); conflicts are overlapping
   pairs among the teacher's own current entries (split-class
   disjoint groups are parallel by design, not a conflict). */
app.get('/api/teachers/:id/workload', ah(async (req, res) => {
  const t = findTeacher(req.params.id);
  if (req.actor.role === 'student') {
    return res.status(403).json({ ok: false, error: 'Forbidden — staff only.' });
  }
  if (req.actor.role === 'teacher' && (!t || t.teacherId !== req.actor.id)) {
    return res.status(403).json({ ok: false, error: 'You can only view your own workload.' });
  }
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });

  const today = todayStr();
  const assignments = (await records.listTeachingAssignments())
    .filter((a) => a.teacherId === t.teacherId && a.active !== false)
    .map(teachingAssignmentView);
  const legacyScopes = teacherAssignments(t);

  /* Distinct assigned subjects (teaching assignments first, then
     legacy scope subjects not already covered), each joined to its
     catalogue record for hours. */
  const subjectById = new Map((db().subjects || []).map((x) => [x.id, x]));
  const subjectByName = new Map((db().subjects || []).map((x) => [String(x.name).toLowerCase(), x]));
  const subjectsMap = new Map();
  const addSubject = (subjectId, subjectName, sectionLabel) => {
    const cat = (subjectId && subjectById.get(subjectId))
      || subjectByName.get(String(subjectName || '').toLowerCase()) || null;
    const key = cat ? cat.id : `name:${String(subjectName || '').toLowerCase()}`;
    if (!subjectsMap.has(key)) {
      subjectsMap.set(key, {
        subjectId: cat ? cat.id : (subjectId || null),
        name: cat ? cat.name : subjectName,
        code: cat ? (cat.code || '') : '',
        department: cat ? cat.department : '',
        subjectType: cat ? (cat.subjectType || 'Theory') : 'Theory',
        creditHours: cat ? (cat.creditHours ?? null) : null,
        theoryHours: cat ? (cat.theoryHours ?? null) : null,
        practicalHours: cat ? (cat.practicalHours ?? null) : null,
        sections: [],
      });
    }
    const entry = subjectsMap.get(key);
    if (sectionLabel && !entry.sections.includes(sectionLabel)) entry.sections.push(sectionLabel);
  };
  assignments.forEach((a) => addSubject(a.subjectId, a.subjectName, a.classLabel));
  legacyScopes.forEach((scope) => {
    (scope.subjects || []).forEach((name) => addSubject(null, name,
      [scope.department, scope.session, scope.shift].filter(Boolean).join(' · ')));
  });
  const subjects = [...subjectsMap.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const sections = [...new Set([
    ...assignments.map((a) => a.classLabel),
    ...legacyScopes.map((s) => [s.department, s.session, s.shift].filter(Boolean).join(' · ')),
  ].filter(Boolean))].sort();
  const sumHours = (key) => subjects.reduce((sum, s) => sum + (Number.isFinite(Number(s[key])) && s[key] !== null ? Number(s[key]) : 0), 0);
  const subjectsMissingHours = subjects
    .filter((s) => s.theoryHours === null && s.practicalHours === null)
    .map((s) => s.name);

  const myEntries = timetableList().filter((e) => e.teacherId === t.teacherId && e.active !== false);
  const currentEntries = myEntries.filter((e) => entryPublished(e)
    && (!e.effectiveFrom || e.effectiveFrom <= today)
    && (!e.effectiveTo || e.effectiveTo >= today));
  const minutesOf = (hhmm) => {
    const [h, m] = String(hhmm || '').split(':').map(Number);
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
  };
  const weeklyMinutes = currentEntries.reduce((sum, e) => {
    const start = minutesOf(e.startTime); const end = minutesOf(e.endTime);
    return sum + (start !== null && end !== null && end > start ? end - start : 0);
  }, 0);
  const byDay = {};
  currentEntries.forEach((e) => { byDay[e.day] = (byDay[e.day] || 0) + 1; });

  const conflicts = [];
  for (let i = 0; i < currentEntries.length; i++) {
    for (let j = i + 1; j < currentEntries.length; j++) {
      const a = currentEntries[i]; const b = currentEntries[j];
      if (a.day !== b.day) continue;
      if (!(a.startTime < b.endTime && b.startTime < a.endTime)) continue;
      if (groupsDisjoint(a, b)) continue; // split class: parallel by design
      conflicts.push({
        day: a.day,
        a: { id: a.id, subject: a.subject, startTime: a.startTime, endTime: a.endTime, classLabel: offeringClassLabel(a) },
        b: { id: b.id, subject: b.subject, startTime: b.startTime, endTime: b.endTime, classLabel: offeringClassLabel(b) },
      });
    }
  }

  const threshold = settingsView().workloadWarningAssignments;
  res.json({
    ok: true,
    teacher: {
      id: t.id, teacherId: t.teacherId, name: t.name, department: t.department,
      shift: t.shift, designation: t.designation || '', active: t.active !== false,
      departmentMemberships: t.departmentMemberships || [],
      responsibilities: teacherResponsibilities(t).map(responsibilityView),
    },
    assignments,
    assignmentCount: assignments.length,
    workloadWarningAssignments: threshold,
    overWorkloadWarning: assignments.length > threshold,
    legacyScopes,
    subjects,
    subjectCount: subjects.length,
    sections,
    sectionCount: sections.length,
    theoryHours: sumHours('theoryHours'),
    practicalHours: sumHours('practicalHours'),
    creditHours: sumHours('creditHours'),
    subjectsMissingHours,
    weeklyLectures: currentEntries.length,
    weeklyTheoryLectures: currentEntries.filter((e) => (e.lectureType || 'Theory') === 'Theory').length,
    weeklyPracticalLectures: currentEntries.filter((e) => e.lectureType === 'Practical').length,
    weeklyHours: Math.round((weeklyMinutes / 60) * 100) / 100,
    lecturesByDay: byDay,
    timetableEntries: currentEntries.map((e) => ({
      id: e.id, day: e.day, startTime: e.startTime, endTime: e.endTime,
      subject: e.subject, subjectId: e.subjectId || null, lectureType: e.lectureType || 'Theory',
      department: e.department, programme: e.programme, session: e.session,
      semester: e.semester, shift: e.shift, groupName: e.groupName || '',
      room: e.room || '', classLabel: offeringClassLabel(e),
      effectiveFrom: e.effectiveFrom, effectiveTo: e.effectiveTo,
    })),
    draftEntries: myEntries.filter((e) => !entryPublished(e)).length,
    conflictsCount: conflicts.length,
    conflicts,
  });
}));

/* ---------------- Phase 3: academic structure ---------------------- */
/* GAP-016: Departments, Programmes, Sessions, Semesters and Subjects
   are database-managed records. The Super Admin creates, edits and
   deactivates them here; there is deliberately NO delete route —
   a value with history is deactivated (it stays on old records and
   reports, it just stops being selectable). Duplicate names — and,
   for subjects, duplicate codes within their department+programme+
   semester context — are rejected with 409. */
const ACADEMIC_KINDS = {
  departments: { prefix: 'DEP', label: 'Department', studentField: 'department' },
  programmes: { prefix: 'PRG', label: 'Programme', studentField: 'program' },
  sessions: { prefix: 'SES', label: 'Session', studentField: 'session' },
  semesters: { prefix: 'SEM', label: 'Semester', studentField: 'semester' },
  subjects: { prefix: 'SUB', label: 'Subject', studentField: null },
  /* Phase 10A foundations — same managed-record lifecycle
     (create/edit/deactivate, never delete, audited). */
  shifts: { prefix: 'SHF', label: 'Shift', studentField: 'shift' },
  groups: { prefix: 'GRP', label: 'Class Group', studentField: null },
  rooms: { prefix: 'ROM', label: 'Room', studentField: null },
  periodTemplates: { prefix: 'TPL', label: 'Period Template', studentField: null },
};
function academicList(kind) {
  if (kind === 'subjects') return db().subjects;
  if (!db().academic || typeof db().academic !== 'object') db().academic = {};
  if (!Array.isArray(db().academic[kind])) db().academic[kind] = [];
  return db().academic[kind];
}
async function academicDependencies(kind, rec) {
  const meta = ACADEMIC_KINDS[kind];
  const deps = {};
  if (meta.studentField) {
    deps.students = db().students.filter((x) => x[meta.studentField] === rec.name).length;
  }
  if (kind === 'subjects') {
    deps.lectures = (await records.listLectures()).filter((l) => l.subject === rec.name).length;
  }
  if (kind === 'departments') {
    deps.lectures = (await records.listLectures()).filter((l) => l.department === rec.name).length;
  }
  if (kind === 'shifts') {
    deps.teachers = db().teachers.filter((t) => t.shift === rec.name).length;
    deps.timetable = timetableList().filter((e) => e.shift === rec.name).length;
  }
  if (kind === 'groups') {
    deps.students = db().students.filter((x) => x.groupId === rec.id).length;
  }
  if (kind === 'rooms') {
    deps.timetable = timetableList().filter((e) => e.roomId ? e.roomId === rec.id
      : String(e.room || '').trim().toLowerCase() === String(rec.name).trim().toLowerCase()).length;
  }
  /* Phase 10B: subject offerings referencing this record. */
  {
    const offerings = await records.listOfferings();
    const byField = { departments: 'department', programmes: 'programme', sessions: 'session', semesters: 'semester', shifts: 'shift' };
    if (kind === 'subjects') deps.offerings = offerings.filter((o) => o.subjectId === rec.id).length;
    else if (kind === 'groups') deps.offerings = offerings.filter((o) => o.groupId === rec.id).length;
    else if (byField[kind]) deps.offerings = offerings.filter((o) => o[byField[kind]] === rec.name).length;
    const teachingAssignments = await records.listTeachingAssignments();
    if (kind === 'subjects') deps.teachingAssignments = teachingAssignments.filter((a) => a.subjectId === rec.id).length;
    else if (kind === 'groups') deps.teachingAssignments = teachingAssignments.filter((a) => a.groupId === rec.id).length;
    else if (byField[kind]) deps.teachingAssignments = teachingAssignments.filter((a) => a[byField[kind]] === rec.name).length;
  }
  return deps;
}
/* Phase 10A: a subject code is unique within its academic scope —
   department + programme applicability. The semester is deliberately
   NOT part of the scope: a subject is not bound to a semester (it
   may be taught in the 2nd semester to one batch and the 1st/3rd
   to the next — that choice lives on the Subject Offering, 10B).
   An empty programme list applies everywhere in the department, so
   it overlaps any other use of the code there. */
function subjectCodeClash(candidate, selfId) {
  if (!candidate.code) return null;
  const candProgs = subjectProgrammesOf(candidate).map((x) => x.toLowerCase());
  return db().subjects.find((x) => {
    if (x.id === selfId || !x.code) return false;
    if (x.code.toLowerCase() !== String(candidate.code).toLowerCase()) return false;
    /* Phase 4 (shared subjects): the code scope is department +
       programme applicability — but a SHARED subject (either side)
       reaches across departments, so its code must not collide
       with the same code for an overlapping programme ANYWHERE.
       Two normal subjects in different departments may still
       reuse a code, exactly as before. */
    /* University-wide catalogue: a code belongs to ONE subject. */
    const otherProgs = subjectProgrammesOf(x).map((v) => v.toLowerCase());
    if (!candProgs.length || !otherProgs.length) return true;
    return candProgs.some((v) => otherProgs.includes(v));
  }) || null;
}

/* Phase 4: subject NAME uniqueness. Same department = clash, as
   always. Across departments a name may repeat ONLY when neither
   record is shared — a shared subject is the ONE catalogue record
   for that common subject, so a second same-named record (shared
   or not) in another department would fork it. */
function subjectNameClash(name, department, shared, selfId) {
  const needle = String(name || '').trim().toLowerCase();
  /* University-wide catalogue: one record per subject name. */
  return db().subjects.find((x) => x.id !== selfId
    && x.name.toLowerCase() === needle) || null;
}
const subjectNameClashError = (clash, name, department) => (clash && clash.department !== department
  ? `"${name}" already exists in the shared university-wide Subject Catalogue — the same subject is used for every programme and class from that one record. Pick it directly in Timetable Management instead of creating a duplicate.`
  : `A subject named "${name}" already exists in the Subject Catalogue.`);

/* Owner 2026-12-17: guarded hard DELETE for mistaken records
   (department/teacher/student/subject/room/group/etc — "sirf
   deactivate se kaam nahi chalna"). Delete is allowed ONLY when
   nothing references the record; any linked student/teacher/
   timetable/lecture/offering/assignment/history blocks it with the
   reasons listed and Deactivate as the guidance. Historical
   attendance and audit are never deleted. Confirmation = the
   caller must send confirmName exactly matching the record name. */
const deleteNameEq = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
function deleteConfirmError(req, expected) {
  const got = String((req.body && req.body.confirmName) || '').trim();
  if (!got) return `Type the exact name "${expected}" to confirm deletion.`;
  if (!deleteNameEq(got, expected)) return `Confirmation name does not match "${expected}" — nothing was deleted.`;
  return null;
}
function deleteBlocked(res, label, name, dependencies) {
  const reasons = Object.entries(dependencies).filter(([, v]) => v > 0)
    .map(([k, v]) => `${v} ${k}`);
  return res.status(409).json({
    ok: false, deleteBlocked: true, dependencies,
    error: `Cannot delete ${label} "${name}" — it is linked to ${reasons.join(', ')}. Deleting it would break those records/history. Use Deactivate instead, or remove/reassign the linked records first.`,
  });
}
async function academicDeleteDependencies(kind, rec) {
  const deps = { ...(await academicDependencies(kind, rec)) };
  const add = (k, n) => { if (n > 0) deps[k] = Math.max(deps[k] || 0, n); };
  const name = rec.name;
  const lectures = await records.listLectures();
  const tt = timetableList();
  const fieldOf = { departments: 'department', programmes: 'programme', sessions: 'session', semesters: 'semester', shifts: 'shift' };
  if (fieldOf[kind]) {
    add('timetable entries', tt.filter((e) => deleteNameEq(e[fieldOf[kind]], name)).length);
    add('lectures', lectures.filter((l) => deleteNameEq(l[fieldOf[kind]], name)).length);
  }
  if (kind === 'departments') {
    add('programmes', academicList('programmes').filter((p) => deleteNameEq(p.department, name)).length);
    add('subjects', db().subjects.filter((s) => deleteNameEq(s.department, name)).length);
    add('teachers', db().teachers.filter((t) => deleteNameEq(t.department, name)
      || (t.departmentMemberships || []).some((d) => deleteNameEq(d, name))
      || (t.assignments || []).some((a) => deleteNameEq(a.department, name))
      || (t.responsibilities || []).some((r) => deleteNameEq(r.department, name))).length);
    add('class groups', academicList('groups').filter((g) => deleteNameEq(g.department, name)).length);
    add('HOD accounts', (db().admins || []).filter((a) => deleteNameEq(a.department, name)).length);
  }
  if (kind === 'programmes') {
    add('subjects', db().subjects.filter((s) => deleteNameEq(s.programme, name)
      || (s.programmes || []).some((p) => deleteNameEq(p, name))).length);
    add('class groups', academicList('groups').filter((g) => deleteNameEq(g.programme, name)).length);
    add('teacher responsibilities', db().teachers.filter((t) => (t.responsibilities || []).some((r) => deleteNameEq(r.program, name))).length);
  }
  if (kind === 'sessions' || kind === 'shifts') {
    add('teacher assignments', db().teachers.filter((t) => (t.assignments || []).some((a) => deleteNameEq(a[fieldOf[kind]], name))).length);
    add('class groups', academicList('groups').filter((g) => deleteNameEq(g[fieldOf[kind]], name)).length);
  }
  if (kind === 'semesters') {
    add('class groups', academicList('groups').filter((g) => deleteNameEq(g.semester, name)).length);
  }
  if (kind === 'subjects') {
    add('timetable entries', tt.filter((e) => e.subjectId === rec.id || deleteNameEq(e.subject, name)).length);
    add('lectures', lectures.filter((l) => l.subjectId === rec.id || deleteNameEq(l.subject, name)).length);
    add('teacher assignments', db().teachers.filter((t) => (t.assignments || []).some((a) => (a.subjects || []).some((s) => deleteNameEq(s, name)))
      || (t.responsibilities || []).some((r) => r.subjectId === rec.id)).length);
  }
  if (kind === 'groups') {
    add('timetable entries', tt.filter((e) => e.groupId === rec.id).length);
    add('lectures', lectures.filter((l) => l.groupId === rec.id).length);
  }
  if (kind === 'rooms') {
    add('lectures', lectures.filter((l) => l.roomId === rec.id || deleteNameEq(l.room, name)).length);
  }
  if (kind === 'periodTemplates') {
    /* A template is configuration, not history — but deleting the
       only active template for a shift that has timetable entries
       would break lecture generation times. */
    const others = academicList('periodTemplates').filter((t) => t.id !== rec.id && t.active !== false
      && deleteNameEq(t.shift, rec.shift) && (t.dayType || 'standard') === (rec.dayType || 'standard'));
    if (!others.length && rec.shift) {
      add('timetable entries using this shift (no other period template)', tt.filter((e) => deleteNameEq(e.shift, rec.shift)).length);
    }
  }
  return deps;
}
app.delete('/api/academic/:kind/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const kind = req.params.kind;
  const meta = ACADEMIC_KINDS[kind];
  if (!meta) return res.status(404).json({ ok: false, error: `Unknown academic kind "${kind}".` });
  const list = academicList(kind);
  const rec = list.find((x) => x.id === req.params.id);
  if (!rec) return res.status(404).json({ ok: false, error: `${meta.label} not found.` });
  const confirmErr = deleteConfirmError(req, rec.name);
  if (confirmErr) return res.status(400).json({ ok: false, error: confirmErr });
  const dependencies = await academicDeleteDependencies(kind, rec);
  if (Object.values(dependencies).some((v) => v > 0)) return deleteBlocked(res, meta.label.toLowerCase(), rec.name, dependencies);
  const snapshot = { id: rec.id, name: rec.name, kind };
  const idx = list.indexOf(rec);
  list.splice(idx, 1);
  if (!(await flushMutation(res))) { list.splice(idx, 0, rec); return; }
  await addAudit({
    type: 'academic-delete', ...auditActor(req),
    reason: `${meta.label} deleted (mistaken record, no linked data): ${rec.name} (${rec.id})`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, deleted: snapshot });
}));

/* Teacher hard delete: same guard — only a mistaken, unused
   teacher account (no timetable/lectures/subjects/assignments/
   responsibilities/teacher-attendance) can be deleted. */
app.delete('/api/teachers/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = db().teachers.find((x) => x.id === req.params.id || x.teacherId === req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Teacher not found' });
  const confirmErr = deleteConfirmError(req, t.name);
  if (confirmErr) return res.status(400).json({ ok: false, error: confirmErr });
  const lectures = await records.listLectures();
  const assignments = await records.listTeachingAssignments();
  const teacherAttendance = await records.listTeacherAttendance();
  const dependencies = {
    'timetable entries': timetableList().filter((e) => e.teacherId === t.teacherId).length,
    lectures: lectures.filter((l) => l.teacherId === t.teacherId).length,
    'teaching assignments': assignments.filter((a) => a.teacherId === t.teacherId).length,
    subjects: db().subjects.filter((s) => s.teacherId === t.teacherId).length,
    'legacy class assignments': (t.assignments || []).length,
    responsibilities: (t.responsibilities || []).length,
    'teacher attendance records': teacherAttendance.filter((r) => r.teacherId === t.teacherId).length,
    'leave/reschedule records': (db().teacherLeaves || []).filter((r) => r.teacherId === t.teacherId).length
      + (db().lectureRescheduleRequests || []).filter((r) => r.teacherId === t.teacherId).length,
  };
  if (Object.values(dependencies).some((v) => v > 0)) return deleteBlocked(res, 'teacher', t.name, dependencies);
  const snapshot = { id: t.id, teacherId: t.teacherId, name: t.name, department: t.department };
  db().teachers = db().teachers.filter((x) => x !== t);
  await sessions.removeForUser('teacher', t.teacherId);
  await addAudit({
    type: 'teacher-delete', ...auditActor(req),
    reason: `Teacher deleted (mistaken account, no linked data): ${t.name} (${t.teacherId})`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, deleted: snapshot });
}));

/* Faculty hard delete: only when no department is linked. */
app.delete('/api/faculties/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const faculty = facultiesList().find((f) => f.id === req.params.id);
  if (!faculty) return res.status(404).json({ ok: false, error: 'Faculty not found.' });
  const confirmErr = deleteConfirmError(req, faculty.name);
  if (confirmErr) return res.status(400).json({ ok: false, error: confirmErr });
  const dependencies = { departments: academicList('departments').filter((d) => d.facultyId === faculty.id).length };
  if (dependencies.departments > 0) return deleteBlocked(res, 'faculty', faculty.name, dependencies);
  db().faculties = facultiesList().filter((f) => f.id !== faculty.id);
  await addAudit({
    type: 'faculty-delete', ...auditActor(req),
    reason: `Faculty deleted (mistaken record, no linked departments): ${faculty.name} (${faculty.id})`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, deleted: { id: faculty.id, name: faculty.name } });
}));

/* HOD account hard delete: Super Admin only, never the root/self,
   only an unused mistaken account (no audit actions on record). */
app.delete('/api/admins/:id', ah(async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const target = (db().admins || []).find((a) => a.id === req.params.id || a.loginId === req.params.id);
  if (!target) return res.status(404).json({ ok: false, error: 'Admin account not found.' });
  if (target.role === 'superadmin') return res.status(403).json({ ok: false, error: 'The Super Admin account can never be deleted.' });
  if (req.actor.record && target.id === req.actor.record.id) return res.status(403).json({ ok: false, error: 'You cannot delete your own account.' });
  const confirmErr = deleteConfirmError(req, target.name);
  if (confirmErr) return res.status(400).json({ ok: false, error: confirmErr });
  const auditRows = await records.listAudit();
  const dependencies = {
    'recorded actions (audit history)': auditRows.filter((a) => a.actorId === target.id || a.actorId === target.loginId).length,
    'password reset requests': (db().adminResetRequests || []).filter((r) => r.adminId === target.id || r.loginId === target.loginId).length,
  };
  if (Object.values(dependencies).some((v) => v > 0)) return deleteBlocked(res, 'HOD account', target.name, dependencies);
  db().admins = db().admins.filter((a) => a.id !== target.id);
  await sessions.removeForUser('admin', target.id);
  await addAudit({
    type: 'admin-delete', ...auditActor(req),
    reason: `HOD account deleted (mistaken account, no recorded actions): ${target.name} (${target.loginId})`,
  });
  store.persist();
  await store.saveNow();
  res.json({ ok: true, deleted: { id: target.id, loginId: target.loginId, name: target.name } });
}));

/* Phase 7 (G-04): pre-deactivation dependency check — the counts a
   record carries BEFORE anyone deactivates it, so the client can
   warn with real numbers. Admin only. */
app.get('/api/academic/:kind/:id/dependencies', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const kind = req.params.kind;
  const meta = ACADEMIC_KINDS[kind];
  if (!meta) return res.status(404).json({ ok: false, error: `Unknown academic kind "${kind}".` });
  const rec = academicList(kind).find((x) => x.id === req.params.id);
  if (!rec) return res.status(404).json({ ok: false, error: `${meta.label} not found.` });
  const dependencies = await academicDependencies(kind, rec);
  res.json({ ok: true, name: rec.name, record: rec, dependencies });
}));

app.get('/api/academic', (req, res) => {
  const role = req.actor.role;
  res.json({
    ok: true,
    ...academicView(role),
    subjects: role === 'admin' ? db().subjects : db().subjects.filter((x) => x.active !== false),
    /* University platform: faculties + designation list ride along
       (departments already carry their optional facultyId). */
    faculties: facultiesView(role),
    designations: designationsList(),
  });
});


/* Classroom centre pin (GPS geofence reference point): optional
   latitude/longitude + radius (default 10 m) on a Room record.
   Changing centre/radius on update requires a reason (audited). */
function roomGeoFields(b, base) {
  const cur = base || {};
  const out = {};
  for (const key of ['latitude', 'longitude']) {
    if (b[key] === undefined) { out[key] = cur[key] ?? null; continue; }
    if (b[key] === null || String(b[key]).trim() === '') { out[key] = null; continue; }
    const v = Number(b[key]); const limit = key === 'latitude' ? 90 : 180;
    if (!Number.isFinite(v) || v < -limit || v > limit) return { error: `${key} must be between -${limit} and ${limit}.` };
    out[key] = v;
  }
  if (b.radiusM === undefined) out.radiusM = cur.radiusM ?? 10;
  else if (b.radiusM === null || String(b.radiusM).trim() === '') out.radiusM = 10;
  else {
    const v = Number(b.radiusM);
    if (!Number.isFinite(v) || v < 3 || v > 500) return { error: 'Radius must be between 3 and 500 metres (default 10).' };
    out.radiusM = v;
  }
  return { fields: out };
}

app.post('/api/academic/:kind', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const kind = req.params.kind;
  const meta = ACADEMIC_KINDS[kind];
  if (!meta) return res.status(404).json({ ok: false, error: `Unknown academic kind "${kind}".` });
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: `${meta.label} name is required.` });
  const list = academicList(kind);
  if (kind === 'subjects') {
    const department = String(b.department || '').trim();
    const acadNameClash = subjectNameClash(name, department, b.shared === true, null);
    if (acadNameClash)
      return res.status(409).json({ ok: false, error: subjectNameClashError(acadNameClash, name, department) });
    const candidate = {
      department, code: String(b.code || '').trim(),
      programme: String(b.programme || b.program || '').trim(),
      programmes: Array.isArray(b.programmes) ? b.programmes : undefined,
      semester: String(b.semester || '').trim(), session: String(b.session || '').trim(),
      teacherId: subjectTeacherIdOf(b),
    };
    const teacherErr = subjectTeacherError(b.teacherId);
    if (teacherErr) return res.status(400).json({ ok: false, error: teacherErr });
    const acadSubRefErr = subjectRefError(candidate);
    if (acadSubRefErr) return res.status(400).json({ ok: false, error: acadSubRefErr });
    const catalogue = catalogueFields(b, null, department);
    if (catalogue.error) return res.status(400).json({ ok: false, error: catalogue.error });
    if (subjectCodeClash({ ...candidate, programmes: catalogue.fields.programmes, shared: catalogue.fields.shared }, null))
      return res.status(409).json({ ok: false, error: `Subject code "${candidate.code}" is already used in this department for an overlapping programme.` });
    const rec = { id: `SUB-${++db().counters.subject}`, name, department, code: candidate.code, session: candidate.session, teacherId: candidate.teacherId, ...catalogue.fields, active: true };
    list.push(rec);
    await addAudit({ type: 'academic-create', ...auditActor(req), reason: `Subject created: ${name} (${department})${rec.shared ? ' — shared/common subject' : ''}` });
    store.persist();
    return res.json({ ok: true, record: rec });
  }
  /* Phase 10A kinds with their own fields + duplicate scope. */
  if (kind === 'groups' || kind === 'rooms' || kind === 'periodTemplates') {
    let fields;
    if (kind === 'groups') {
      const g = groupFields(b, null);
      if (g.error) return res.status(400).json({ ok: false, error: g.error });
      fields = g.fields;
      const dup = list.some((x) => x.name.toLowerCase() === name.toLowerCase() &&
        (x.department || '') === fields.department && (x.programme || '') === fields.programme &&
        (x.session || '') === fields.session && (x.semester || '') === fields.semester &&
        (x.shift || '') === fields.shift);
      if (dup) return res.status(409).json({ ok: false, error: `A class group named "${name}" already exists for this class.` });
    } else if (kind === 'rooms') {
      const type = String(b.type || '').trim() || 'Classroom';
      if (!ROOM_TYPES.includes(type)) return res.status(400).json({ ok: false, error: `Room type must be one of ${ROOM_TYPES.join(', ')}.` });
      if (list.some((x) => x.name.toLowerCase() === name.toLowerCase()))
        return res.status(409).json({ ok: false, error: `A room named "${name}" already exists.` });
      const geo = roomGeoFields(b, null);
      if (geo.error) return res.status(400).json({ ok: false, error: geo.error });
      fields = { type, ...geo.fields };
    } else {
      const t = periodTemplateFields(b, null);
      if (t.error) return res.status(400).json({ ok: false, error: t.error });
      if (list.some((x) => x.name.toLowerCase() === name.toLowerCase()))
        return res.status(409).json({ ok: false, error: `A period template named "${name}" already exists.` });
      fields = t.fields;
    }
    if (!db().counters) db().counters = {};
    db().counters.academic = (db().counters.academic || 0) + 1;
    const rec = { id: `${meta.prefix}-${db().counters.academic}`, name, ...fields, active: true };
    list.push(rec);
    await addAudit({ type: 'academic-create', ...auditActor(req), reason: `${meta.label} created: ${name}` });
    store.persist();
    return res.json({ ok: true, record: rec });
  }
  if (list.some((x) => x.name.toLowerCase() === name.toLowerCase()))
    return res.status(409).json({ ok: false, error: `A ${meta.label.toLowerCase()} named "${name}" already exists.` });
  /* Phase 7 (S26): a programme's department, when a non-empty value
     is given, must name an existing ACTIVE department record. An
     explicitly empty department stays allowed here (Academic
     Structure is where the "No department assigned" state lives) —
     but S25's strict cascade then refuses to USE such a programme
     for students/timetable until a department is assigned. */
  if (kind === 'programmes' && b.department !== undefined && String(b.department).trim()) {
    if (!activeAcademicRecord('departments', String(b.department).trim())) {
      return res.status(400).json({ ok: false, error: `Department "${String(b.department).trim()}" is not an existing active department — a programme's department must name a real department record.` });
    }
  }
  /* University platform: a department's optional faculty link must
     name an existing ACTIVE faculty when given. */
  if (kind === 'departments' && b.facultyId !== undefined) {
    const facErr = facultyRefError(b.facultyId, null);
    if (facErr) return res.status(400).json({ ok: false, error: facErr });
  }
  if (!db().counters) db().counters = {};
  db().counters.academic = (db().counters.academic || 0) + 1;
  const rec = { id: `${meta.prefix}-${db().counters.academic}`, name, active: true };
  if (kind === 'departments') rec.facultyId = String(b.facultyId ?? '').trim() || null;
  if (kind === 'programmes') {
    /* Phase 6 cascade: an explicit department wins; an explicit blank
       means "belongs to every department" (null); when the caller
       does not mention a department at all, infer it from the name. */
    rec.department = b.department !== undefined
      ? (String(b.department).trim() || null)
      : inferProgrammeDepartment(name, academicList('departments').map((d) => d.name));
  }
  list.push(rec);
  await addAudit({ type: 'academic-create', ...auditActor(req), reason: `${meta.label} created: ${name}` });
  store.persist();
  res.json({ ok: true, record: rec });
}));

app.put('/api/academic/:kind/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const kind = req.params.kind;
  const meta = ACADEMIC_KINDS[kind];
  if (!meta) return res.status(404).json({ ok: false, error: `Unknown academic kind "${kind}".` });
  const list = academicList(kind);
  const rec = list.find((x) => x.id === req.params.id);
  if (!rec) return res.status(404).json({ ok: false, error: `${meta.label} not found.` });
  const b = req.body || {};
  const changes = [];
  /* Phase 10A: catalogue/group/room/template fields merge through
     their validators below; the plain string loop handles the rest.
     A subject's programme/semester inputs go through catalogueFields
     (programmes[] applicability + informational typical semester). */
  const editable = kind === 'subjects'
    ? ['name', 'department', 'code', 'session', 'teacherId']
    : (kind === 'programmes' ? ['name', 'department']
      : (kind === 'departments' ? ['name', 'facultyId'] : ['name']));
  const next = { ...rec };
  for (const f of editable) {
    if (b[f] === undefined) continue;
    const v = String(b[f] ?? '').trim();
    /* Phase B: the subject catalogue is university-wide — a
       subject is Name + Code + Type + Credit Hours, and its
       department is optional legacy metadata. Clearing it on edit
       is allowed (creation already allowed omitting it); only the
       name itself can never be empty. */
    if (f === 'name' && !v) {
      return res.status(400).json({ ok: false, error: `Field "${f}" cannot be empty.` });
    }
    /* Phase 6: a subject's assigned teacher is nullable (empty =
       unassigned) and must reference an existing ACTIVE teacher. */
    if (kind === 'subjects' && f === 'teacherId') {
      const teacherErr = subjectTeacherError(b.teacherId);
      if (teacherErr) return res.status(400).json({ ok: false, error: teacherErr });
      const nv = v || null;
      if (nv !== (rec.teacherId ?? null)) { changes.push({ field: f, from: rec.teacherId ?? '', to: nv ?? '' }); next[f] = nv; }
      continue;
    }
    /* Phase 6 cascade: a programme's department is nullable — an
       empty value means "belongs to every department" (null), never
       the empty string. */
    if (kind === 'programmes' && f === 'department') {
      const nv = v || null;
      if (nv !== (rec.department ?? null)) { changes.push({ field: f, from: rec.department ?? '', to: nv ?? '' }); next[f] = nv; }
      continue;
    }
    /* University platform: a department's faculty link is nullable
       (empty = unattached). Validated below against real faculties. */
    if (kind === 'departments' && f === 'facultyId') {
      const nv = v || null;
      if (nv !== (rec.facultyId ?? null)) { changes.push({ field: f, from: rec.facultyId ?? '', to: nv ?? '' }); next[f] = nv; }
      continue;
    }
    if (v !== String(rec[f] ?? '')) { changes.push({ field: f, from: rec[f] ?? '', to: v }); next[f] = v; }
  }
  /* Phase 7 (S26): relationship validation on update — a
     programme's new department must resolve to an existing ACTIVE
     department; a subject's resulting references must resolve. */
  if (kind === 'programmes' && b.department !== undefined && String(b.department).trim()) {
    if (!activeAcademicRecord('departments', String(b.department).trim())) {
      return res.status(400).json({ ok: false, error: `Department "${String(b.department).trim()}" is not an existing active department — a programme's department must name a real department record.` });
    }
  }
  /* University platform: a department's NEW faculty link must name
     an existing active faculty (an unchanged link to a since-
     deactivated faculty may stay). */
  if (kind === 'departments' && b.facultyId !== undefined) {
    const facErr = facultyRefError(b.facultyId, rec.facultyId);
    if (facErr) return res.status(400).json({ ok: false, error: facErr });
  }
  /* Phase 10A merged-field validation (runs even when only the new
     fields changed — the plain loop above cannot see them). */
  const mergeFields = (fields) => {
    for (const [f, v] of Object.entries(fields)) {
      if (JSON.stringify(v) !== JSON.stringify(rec[f] ?? null)) {
        changes.push({ field: f, from: Array.isArray(rec[f]) ? `${rec[f].length} item(s)` : (rec[f] ?? ''), to: Array.isArray(v) ? `${v.length} item(s)` : (v ?? '') });
        next[f] = v;
      }
    }
  };
  if (kind === 'subjects') {
    const catalogue = catalogueFields(b, rec, next.department);
    if (catalogue.error) return res.status(400).json({ ok: false, error: catalogue.error });
    mergeFields(catalogue.fields);
  } else if (kind === 'groups') {
    const g = groupFields(b, rec);
    if (g.error) return res.status(400).json({ ok: false, error: g.error });
    mergeFields(g.fields);
  } else if (kind === 'rooms') {
    const type = String(b.type || rec.type || '').trim() || 'Classroom';
    if (!ROOM_TYPES.includes(type)) return res.status(400).json({ ok: false, error: `Room type must be one of ${ROOM_TYPES.join(', ')}.` });
    const geo = roomGeoFields(b, rec);
    if (geo.error) return res.status(400).json({ ok: false, error: geo.error });
    const geoChanged = ['latitude', 'longitude', 'radiusM'].some((k) => JSON.stringify(geo.fields[k]) !== JSON.stringify(rec[k] ?? (k === 'radiusM' ? 10 : null)));
    if (geoChanged && !String(b.reason || '').trim())
      return res.status(400).json({ ok: false, error: 'A reason is required to change the classroom centre or radius.' });
    mergeFields({ type, ...geo.fields });
  } else if (kind === 'periodTemplates') {
    const t = periodTemplateFields(b, rec);
    if (t.error) return res.status(400).json({ ok: false, error: t.error });
    mergeFields(t.fields);
  }
  if (kind === 'subjects' && changes.length) {
    const updRefErr = subjectRefError(next);
    if (updRefErr) return res.status(400).json({ ok: false, error: updRefErr });
  }
  if (changes.length) {
    /* Phase 4: renaming / moving / sharing a subject must not fork
       a shared subject or duplicate a name in its department. */
    if (kind === 'subjects' && (next.name !== rec.name || next.department !== rec.department || next.shared !== rec.shared)) {
      const nameClash = subjectNameClash(next.name, next.department, next.shared === true, rec.id);
      if (nameClash) return res.status(409).json({ ok: false, error: subjectNameClashError(nameClash, next.name, next.department) });
    }
    if (next.name !== rec.name || kind === 'groups') {
      const clash = list.some((x) => x.id !== rec.id &&
        (kind === 'groups' ? (x.name.toLowerCase() === next.name.toLowerCase() &&
              (x.department || '') === (next.department || '') && (x.programme || '') === (next.programme || '') &&
              (x.session || '') === (next.session || '') && (x.semester || '') === (next.semester || '') &&
              (x.shift || '') === (next.shift || ''))
                             : x.name.toLowerCase() === next.name.toLowerCase()));
      if (clash) return res.status(409).json({ ok: false, error: `Another ${meta.label.toLowerCase()} with that name already exists in this context.` });
    }
    if (kind === 'subjects' && subjectCodeClash(next, rec.id))
      return res.status(409).json({ ok: false, error: `Subject code "${next.code}" is already used in this department for an overlapping programme.` });
    const oldName = rec.name;
    Object.assign(rec, next);
    await addAudit({
      type: 'academic-update', ...auditActor(req),
      reason: `${meta.label} updated: ${rec.name} — ${changes.map((c) => `${c.field}: ${c.from} → ${c.to}`).join('; ')}`,
    });
    /* Phase 7 (G-26): a RENAME cascades the old name to the new one
       across every name-based reference, so historical joins never
       split. A2: matches are CASE-INSENSITIVE (owner rule: everything
       except passwords), so a legacy 'information technology' value
       moves with the 'Information Technology' rename too. Attendance
       records reference lecture ids, so totals are untouched. */
    if (next.name !== oldName) {
      const renameIn = (arr, field) => {
        let n = 0;
        (arr || []).forEach((x) => { if (x[field] != null && x[field] !== '' && eqCI(x[field], oldName)) { x[field] = next.name; n++; } });
        return n;
      };
      const renameInList = (arr, field) => {
        let n = 0;
        (arr || []).forEach((x) => {
          if (Array.isArray(x[field])) x[field] = x[field].map((v) => { if (eqCI(v, oldName)) { n++; return next.name; } return v; });
        });
        return n;
      };
      /* Teacher legacy assignment scopes + responsibilities. */
      const renameTeacherScopes = (field) => {
        let n = 0;
        (db().teachers || []).forEach((t) => {
          (t.assignments || []).forEach((a) => { if (a[field] != null && eqCI(a[field], oldName)) { a[field] = next.name; n++; } });
          (t.responsibilities || []).forEach((r) => { if (r[field] != null && eqCI(r[field], oldName)) { r[field] = next.name; n++; } });
        });
        return n;
      };
      /* Exam thresholds carry denormalised scope + subject names. */
      const renameExamThresholds = (field) => renameIn(examData().examThresholds, field);
      const cascade = {};
      const lectures = await records.listLectures();
      /* Phase 10B: offerings carry denormalised scope names; a
         rename moves them too (subject/group match by stable id). */
      const renameOfferings = async (field, idField) => {
        let n = 0;
        for (const o of await records.listOfferings()) {
          const hit = idField ? o[idField] === rec.id : (o[field] != null && eqCI(o[field], oldName));
          if (hit) { await records.updateOffering(o.id, { [field]: next.name }); n++; }
        }
        return n;
      };
      const renameTeachingAssignments = async (field, idField) => {
        let n = 0;
        for (const a of await records.listTeachingAssignments()) {
          const hit = idField ? a[idField] === rec.id : (a[field] != null && eqCI(a[field], oldName));
          if (hit) { await records.updateTeachingAssignment(a.id, { [field]: next.name }); n++; }
        }
        return n;
      };
      const renameLectures = async (field) => {
        let n = 0;
        for (const l of lectures) {
          if (l[field] != null && eqCI(l[field], oldName)) { await records.updateLecture(l.id, { [field]: next.name }); n++; }
        }
        return n;
      };
      if (kind === 'departments') {
        cascade.students = renameIn(db().students, 'department');
        cascade.subjects = renameIn(db().subjects, 'department');
        cascade.lectures = await renameLectures('department');
        cascade.timetable = renameIn(timetableList(), 'department');
        cascade.teachers = renameIn(db().teachers, 'department');
        cascade.groups = renameIn(academicList('groups'), 'department');
        cascade.offerings = await renameOfferings('department');
        cascade.teachingAssignments = await renameTeachingAssignments('department');
        cascade.programmeDepartments = renameIn(academicList('programmes'), 'department');
        cascade.admins = renameIn(db().admins, 'department');
        cascade.teacherAssignmentScopes = renameTeacherScopes('department');
        cascade.examThresholds = renameExamThresholds('department');
        let memberships = 0;
        (db().teachers || []).forEach((t) => {
          if (Array.isArray(t.departmentMemberships)) {
            t.departmentMemberships = t.departmentMemberships.map((d) => { if (eqCI(d, oldName)) { memberships++; return next.name; } return d; });
          }
        });
        cascade.teacherMemberships = memberships;
        /* University platform: responsibility scopes name departments. */
        let respDept = 0;
        (db().teachers || []).forEach((t) => (t.responsibilities || []).forEach((r) => {
          if (eqCI(r.department, oldName)) { r.department = next.name; respDept++; }
        }));
        cascade.responsibilities = respDept;
      } else if (kind === 'programmes') {
        cascade.students = renameIn(db().students, 'program');
        cascade.timetable = renameIn(timetableList(), 'programme');
        cascade.lectures = await renameLectures('programme');
        cascade.offerings = await renameOfferings('programme');
        cascade.teachingAssignments = await renameTeachingAssignments('programme');
        cascade.groups = renameIn(academicList('groups'), 'programme');
        cascade.subjectProgramme = renameIn(db().subjects, 'programme');
        cascade.subjectProgrammes = renameInList(db().subjects, 'programmes');
        cascade.teacherAssignmentScopes = renameTeacherScopes('programme') + renameTeacherScopes('program');
        cascade.examThresholds = renameExamThresholds('programme');
        /* University platform: responsibility scopes name programmes. */
        let respProg = 0;
        (db().teachers || []).forEach((t) => (t.responsibilities || []).forEach((r) => {
          if (eqCI(r.program, oldName)) { r.program = next.name; respProg++; }
        }));
        cascade.responsibilities = respProg;
      } else if (kind === 'sessions') {
        cascade.students = renameIn(db().students, 'session');
        cascade.lectures = await renameLectures('session');
        cascade.timetable = renameIn(timetableList(), 'session');
        cascade.offerings = await renameOfferings('session');
        cascade.teachingAssignments = await renameTeachingAssignments('session');
        cascade.groups = renameIn(academicList('groups'), 'session');
        cascade.subjects = renameIn(db().subjects, 'session');
        cascade.teacherAssignmentScopes = renameTeacherScopes('session');
        cascade.examThresholds = renameExamThresholds('session');
      } else if (kind === 'semesters') {
        /* Student semester values are '7th'-style while academic
           names may be '7th Semester' — renameIn only moves values
           EXACTLY equal to the old name, as specified. */
        cascade.students = renameIn(db().students, 'semester');
        cascade.subjects = renameIn(db().subjects, 'semester');
        cascade.subjectTypicalSemesters = renameIn(db().subjects, 'typicalSemester');
        cascade.lectures = await renameLectures('semester');
        cascade.timetable = renameIn(timetableList(), 'semester');
        cascade.groups = renameIn(academicList('groups'), 'semester');
        cascade.offerings = await renameOfferings('semester');
        cascade.teachingAssignments = await renameTeachingAssignments('semester');
        cascade.teacherAssignmentScopes = renameTeacherScopes('semester');
        cascade.examThresholds = renameExamThresholds('semester');
      } else if (kind === 'subjects') {
        cascade.lectures = await renameLectures('subject');
        cascade.timetable = renameIn(timetableList(), 'subject');
        let assignmentEntries = 0;
        (db().teachers || []).forEach((t) => {
          (t.assignments || []).forEach((a) => {
            if (Array.isArray(a.subjects)) {
              a.subjects = a.subjects.map((s) => { if (eqCI(s, oldName)) { assignmentEntries++; return next.name; } return s; });
            }
          });
        });
        cascade.teacherAssignments = assignmentEntries;
        cascade.offerings = await renameOfferings('subjectName', 'subjectId');
        cascade.teachingAssignments = await renameTeachingAssignments('subjectName', 'subjectId');
        cascade.examThresholds = renameExamThresholds('subject');
      } else if (kind === 'shifts') {
        cascade.students = renameIn(db().students, 'shift');
        cascade.teachers = renameIn(db().teachers, 'shift');
        cascade.lectures = await renameLectures('shift');
        cascade.timetable = renameIn(timetableList(), 'shift');
        let assignmentEntries = 0;
        (db().teachers || []).forEach((t) => {
          (t.assignments || []).forEach((a) => { if (eqCI(a.shift, oldName)) { a.shift = next.name; assignmentEntries++; } });
        });
        cascade.teacherAssignments = assignmentEntries;
        cascade.groups = renameIn(academicList('groups'), 'shift');
        cascade.periodTemplates = renameIn(academicList('periodTemplates'), 'shift');
        cascade.offerings = await renameOfferings('shift');
        cascade.teachingAssignments = await renameTeachingAssignments('shift');
        cascade.examThresholds = renameExamThresholds('shift');
      } else if (kind === 'rooms') {
        let roomN = 0;
        timetableList().forEach((e) => {
          if (e.roomId === rec.id || (!e.roomId && eqCI(e.room, oldName))) { e.room = next.name; roomN++; }
        });
        cascade.timetable = roomN;
      } else if (kind === 'groups') {
        let n = 0;
        (db().students || []).forEach((x) => { if (x.groupId === rec.id) { x.groupName = next.name; n++; } });
        cascade.students = n;
        cascade.offerings = await renameOfferings('groupName', 'groupId');
        cascade.teachingAssignments = await renameTeachingAssignments('groupName', 'groupId');
        let ttGroups = 0;
        timetableList().forEach((e) => { if (e.groupId === rec.id) { e.groupName = next.name; ttGroups++; } });
        cascade.timetable = ttGroups;
      }
      await addAudit({
        type: 'academic-rename', ...auditActor(req),
        reason: `${meta.label} renamed "${oldName}" → "${next.name}" — cascaded: ${Object.entries(cascade).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
      });
      store.persist();
      return res.json({ ok: true, record: rec, changed: true, cascade });
    }
    store.persist();
  }
  res.json({ ok: true, record: rec, changed: changes.length > 0 });
}));

for (const action of ['deactivate', 'reactivate']) {
  app.post(`/api/academic/:kind/:id/${action}`, ah(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const kind = req.params.kind;
    const meta = ACADEMIC_KINDS[kind];
    if (!meta) return res.status(404).json({ ok: false, error: `Unknown academic kind "${kind}".` });
    const rec = academicList(kind).find((x) => x.id === req.params.id);
    if (!rec) return res.status(404).json({ ok: false, error: `${meta.label} not found.` });
    const target = action === 'reactivate';
    if ((rec.active !== false) === target) return res.json({ ok: true, record: rec, changed: false });
    let forced = null;
    if (action === 'deactivate') {
      const deps = await activeDependants(kind, rec);
      if (Object.keys(deps).length) {
        const force = req.body && req.body.force === true;
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!force || !reason) return dependantsRefusal(res, meta.label, rec.name, deps);
        forced = { deps, reason };
      }
    }
    rec.active = target;
    const dependencies = await academicDependencies(kind, rec);
    await addAudit({
      type: `academic-${action}`, ...auditActor(req),
      reason: `${meta.label} ${action}d: ${rec.name} (history preserved: ${JSON.stringify(dependencies)})${forced ? ` — FORCED with dependants ${JSON.stringify(forced.deps)}: ${forced.reason}` : ''}`,
    });
    store.persist();
    res.json({ ok: true, record: rec, changed: true, dependencies });
  }));
}


/* ================= Exam Authorization Slips =================
   Odd/even semester exam cycle, subject-wise attendance thresholds
   (Admin-set bounds; teachers only for their assigned subjects/
   classes), eligibility as of a cutoff date computed through the
   shared stats policy (Present+Late per settings, approved-leave
   exclusion per settings, held lectures only), versioned slips
   with a server verification code, HOD/Admin review + override,
   and CSV/PDF eligibility reports. Data lives in the main
   document (examEvents / examThresholds / examSlips /
   settings.examCycle) like notifications/news. HODs act
   college-wide through requireAdmin (settled rule); only admin
   ACCOUNT management stays Super-Admin-only. */
function examData() {
  const d = db();
  if (!Array.isArray(d.examEvents)) d.examEvents = [];
  if (!Array.isArray(d.examThresholds)) d.examThresholds = [];
  if (!Array.isArray(d.examSlips)) d.examSlips = [];
  if (!d.settings) d.settings = {};
  if (!d.counters) d.counters = {};
  return d;
}
function examCycleConfig() {
  const c = (db().settings && db().settings.examCycle) || {};
  const sems = (v, fallback) => {
    const arr = Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 8))] : [];
    return arr.length ? arr.sort((a, b) => a - b) : fallback;
  };
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const thresholdMin = Math.min(100, Math.max(0, num(c.thresholdMin, 60)));
  const thresholdMax = Math.min(100, Math.max(thresholdMin, num(c.thresholdMax, 90)));
  const defaultThreshold = Math.min(thresholdMax, Math.max(thresholdMin, num(c.defaultThreshold, defaulterThreshold())));
  return {
    oddSemesters: sems(c.oddSemesters, [1, 3, 5, 7]),
    evenSemesters: sems(c.evenSemesters, [2, 4, 6, 8]),
    thresholdMin, thresholdMax, defaultThreshold,
  };
}
const semesterNumber = (s) => {
  const m = /^(\d+)/.exec(String(s || '').trim());
  return m ? Number(m[1]) : null;
};
const examDateOk = (v) => isDateStr(v);
function examEventById(id) { return examData().examEvents.find((e) => e.id === id) || null; }
function examSlipById(id) { return examData().examSlips.find((s) => s.id === id) || null; }
/* Threshold priority (owner 2026-12-19): HOD/Admin decides and
   LOCKS — an Admin/HOD threshold overrides any teacher threshold;
   otherwise the assigned teacher's subject threshold applies;
   otherwise the Admin default. Within one tier the most specific
   class scope wins. */
function examThresholdFor(eventId, student, subject) {
  const cfg = examCycleConfig();
  const eq = (a, b) => !a || String(a).toLowerCase() === String(b || '').toLowerCase();
  let best = null; let bestKey = null;
  for (const t of examData().examThresholds) {
    if (t.examEventId !== eventId || t.subject !== subject) continue;
    if (!eq(t.department, student.department) || !eq(t.programme, student.program)
      || !eq(t.session, student.session) || !eq(t.semester, student.semester)
      || !eq(t.shift, student.shift)) continue;
    if (t.groupId && t.groupId !== (student.groupId || null)) continue;
    const tier = t.setByRole === 'admin' ? 2 : 1;
    const score = [t.department, t.programme, t.session, t.semester, t.shift, t.groupId].filter(Boolean).length;
    const key = tier * 100 + score;
    if (bestKey === null || key > bestKey) { best = t; bestKey = key; }
  }
  if (!best) return { threshold: cfg.defaultThreshold, source: 'default', locked: false, setByName: '' };
  return {
    threshold: best.threshold,
    source: best.setByRole === 'admin' ? 'admin' : 'teacher',
    locked: best.setByRole === 'admin',
    setByName: best.setByName || '',
  };
}
function examThresholdView(t) {
  return { ...t, source: t.setByRole === 'admin' ? 'admin' : 'teacher', locked: t.setByRole === 'admin' };
}
/* Eligibility for every active student whose semester is in the
   event cycle, as of the cutoff date. Rows come from the shared
   stats engine over lectures held up to the cutoff, so Late/leave
   policy and held-lecture rules match every other report. */
async function examEligibility(event, filter = {}) {
  const data = await dataView();
  const idx = stats.buildIndex(data);
  const policy = stats.policyOf(data);
  const lectures = (data.lectures || []).filter((l) => l.date <= event.cutoffDate);
  const inCycle = (data.students || []).filter((s) => isActive(s)
    && event.semesters.includes(semesterNumber(s.semester))
    && (!filter.studentIds || filter.studentIds.has(s.id)));
  return inCycle.map((student) => {
    const rows = stats.studentRows(idx, student, lectures);
    const bySubject = new Map();
    rows.forEach((r) => {
      if (!bySubject.has(r.lecture.subject)) bySubject.set(r.lecture.subject, []);
      bySubject.get(r.lecture.subject).push(r);
    });
    const subjects = [...bySubject.entries()]
      .filter(([subject]) => !filter.subject || subject === filter.subject)
      .map(([subject, srows]) => {
      const agg = stats.summarise(srows, policy);
      const decided = examThresholdFor(event.id, student, subject);
      return {
        subject, held: agg.eligible, present: agg.present, late: agg.late,
        absent: agg.absent, leave: agg.leave, notMarked: agg.notMarked,
        attended: agg.attended, percentage: agg.percentage, threshold: decided.threshold,
        thresholdSource: decided.source, thresholdLocked: decided.locked,
        thresholdSetBy: decided.setByName,
        eligible: agg.eligible === 0 || stats.meetsThreshold(agg.attended, agg.eligible, decided.threshold),
      };
    }).sort((a, b) => a.subject.localeCompare(b.subject));
    const total = stats.summarise(filter.subject ? rows.filter((r) => r.lecture.subject === filter.subject) : rows, policy);
    const consolidated = {
      held: total.eligible, present: total.present, late: total.late,
      absent: total.absent, leave: total.leave, notMarked: total.notMarked,
      attended: total.attended, percentage: total.percentage,
    };
    const failedSubjects = subjects.filter((s) => !s.eligible).map((s) => s.subject);
    const eligible = filter.consolidatedThreshold !== undefined && filter.consolidatedThreshold !== null
      ? consolidated.held > 0 && stats.meetsThreshold(consolidated.attended, consolidated.held, filter.consolidatedThreshold)
      : subjects.length > 0 && failedSubjects.length === 0;
    return {
      studentId: student.id, studentName: student.name, collegeRoll: student.collegeRoll,
      gcRoll: student.gcRoll || '', department: student.department, programme: student.program || '',
      session: student.session, semester: student.semester, shift: student.shift,
      groupId: student.groupId || null, groupName: student.groupName || '',
      subjects, consolidated, eligible, failedSubjects,
      reason: subjects.length === 0
        ? `No held lectures up to the cutoff date (${event.cutoffDate})`
        : filter.consolidatedThreshold !== undefined && filter.consolidatedThreshold !== null
          ? (eligible
            ? `Consolidated attendance ${consolidated.percentage}% meets the required ${filter.consolidatedThreshold}%`
            : `Consolidated attendance ${consolidated.percentage}% is below the required ${filter.consolidatedThreshold}%`)
          : failedSubjects.length
          ? `Below threshold in: ${failedSubjects.join(', ')}`
          : 'Meets the attendance threshold in every subject',
    };
  }).sort((a, b) => String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }));
}
function examSlipView(slip) {
  const event = examEventById(slip.examEventId);
  const student = studentById(slip.studentId);
  return {
    ...slip,
    effectiveEligible: slip.overrideEligible === null || slip.overrideEligible === undefined
      ? slip.eligible : slip.overrideEligible,
    eventName: event ? event.name : '', eventType: event ? event.type : '',
    cycle: event ? event.cycle : '', cutoffDate: event ? event.cutoffDate : '',
    startDate: event ? event.startDate : '', endDate: event ? event.endDate : '',
    studentName: student ? student.name : slip.studentName,
    collegeRoll: student ? student.collegeRoll : slip.collegeRoll,
  };
}
function examVerificationCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `RS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

app.get('/api/exam/cycle', (req, res) => {
  if (!requireStaff(req, res)) return;
  res.json({ ok: true, examCycle: examCycleConfig() });
});
app.put('/api/exam/cycle', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const parseSems = (v, label) => {
    if (!Array.isArray(v) || !v.length) return { error: `${label} must list at least one semester (1-8).` };
    const arr = [...new Set(v.map(Number))];
    if (arr.some((n) => !Number.isInteger(n) || n < 1 || n > 8)) return { error: `${label} values must be whole numbers from 1 to 8.` };
    return { value: arr.sort((x, y) => x - y) };
  };
  const odd = parseSems(b.oddSemesters, 'Odd-cycle semesters');
  if (odd.error) return res.status(400).json({ ok: false, error: odd.error });
  const even = parseSems(b.evenSemesters, 'Even-cycle semesters');
  if (even.error) return res.status(400).json({ ok: false, error: even.error });
  const overlap = odd.value.filter((n) => even.value.includes(n));
  if (overlap.length) return res.status(400).json({ ok: false, error: `Semester(s) ${overlap.join(', ')} cannot be in both the odd and even cycles.` });
  const thresholdMin = Number(b.thresholdMin);
  const thresholdMax = Number(b.thresholdMax);
  const defaultThreshold = Number(b.defaultThreshold);
  if (![thresholdMin, thresholdMax, defaultThreshold].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)) {
    return res.status(400).json({ ok: false, error: 'Threshold minimum, maximum and default must be numbers between 0 and 100.' });
  }
  if (thresholdMin > thresholdMax) return res.status(400).json({ ok: false, error: 'Threshold minimum cannot be above the maximum.' });
  if (defaultThreshold < thresholdMin || defaultThreshold > thresholdMax) {
    return res.status(400).json({ ok: false, error: `Default threshold must stay within the allowed ${thresholdMin}-${thresholdMax}% bounds.` });
  }
  const before = examCycleConfig();
  examData().settings.examCycle = {
    oddSemesters: odd.value, evenSemesters: even.value, thresholdMin, thresholdMax, defaultThreshold,
  };
  await addAudit({
    type: 'exam-cycle-update', ...auditActor(req),
    reason: `Exam cycle updated: odd [${odd.value.join(',')}] even [${even.value.join(',')}] threshold bounds ${thresholdMin}-${thresholdMax}% default ${defaultThreshold}% (was odd [${before.oddSemesters.join(',')}] even [${before.evenSemesters.join(',')}] ${before.thresholdMin}-${before.thresholdMax}% default ${before.defaultThreshold}%)`,
  });
  store.persist();
  res.json({ ok: true, examCycle: examCycleConfig() });
}));

app.get('/api/exam/events', (req, res) => {
  const events = examData().examEvents.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (req.actor.role === 'student') {
    const sem = semesterNumber(req.actor.record.semester);
    return res.json({ ok: true, events: events.filter((e) => e.status === 'published' && e.semesters.includes(sem)) });
  }
  if (!requireStaff(req, res)) return undefined;
  return res.json({ ok: true, events, examCycle: examCycleConfig() });
});
app.post('/api/exam/events', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const type = String(b.type || '').trim().toLowerCase();
  const cycle = String(b.cycle || '').trim().toLowerCase();
  if (!name) return res.status(400).json({ ok: false, error: 'Exam event name is required.' });
  if (!['midterm', 'final'].includes(type)) return res.status(400).json({ ok: false, error: 'Exam type must be midterm or final.' });
  if (!['odd', 'even'].includes(cycle)) return res.status(400).json({ ok: false, error: 'Exam cycle must be odd or even.' });
  for (const [field, label] of [['startDate', 'Start date'], ['endDate', 'End date'], ['cutoffDate', 'Attendance cutoff date']]) {
    if (!examDateOk(b[field])) return res.status(400).json({ ok: false, error: `${label} must be a valid date (YYYY-MM-DD).` });
  }
  if (b.endDate < b.startDate) return res.status(400).json({ ok: false, error: 'End date cannot be before the start date.' });
  if (b.cutoffDate > b.endDate) return res.status(400).json({ ok: false, error: 'Attendance cutoff date cannot be after the exam end date.' });
  const cfg = examCycleConfig();
  const d = examData();
  d.counters.examEvent = (d.counters.examEvent || 0) + 1;
  const event = {
    id: `EXM-${d.counters.examEvent}`, name, type, cycle,
    semesters: cycle === 'odd' ? [...cfg.oddSemesters] : [...cfg.evenSemesters],
    startDate: b.startDate, endDate: b.endDate, cutoffDate: b.cutoffDate,
    status: 'draft', createdBy: req.actor.id, createdByName: req.actor.name,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  d.examEvents.push(event);
  await addAudit({ type: 'exam-event-create', ...auditActor(req), reason: `Exam event created: ${name} (${type}, ${cycle} cycle, semesters ${event.semesters.join(',')}, cutoff ${event.cutoffDate})` });
  store.persist();
  res.json({ ok: true, event });
}));
app.put('/api/exam/events/:id', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const event = examEventById(req.params.id);
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  const b = req.body || {};
  const next = { ...event };
  if (b.name !== undefined) {
    next.name = String(b.name || '').trim();
    if (!next.name) return res.status(400).json({ ok: false, error: 'Exam event name is required.' });
  }
  if (b.type !== undefined) {
    next.type = String(b.type).trim().toLowerCase();
    if (!['midterm', 'final'].includes(next.type)) return res.status(400).json({ ok: false, error: 'Exam type must be midterm or final.' });
  }
  if (b.cycle !== undefined) {
    next.cycle = String(b.cycle).trim().toLowerCase();
    if (!['odd', 'even'].includes(next.cycle)) return res.status(400).json({ ok: false, error: 'Exam cycle must be odd or even.' });
    const cfg = examCycleConfig();
    next.semesters = next.cycle === 'odd' ? [...cfg.oddSemesters] : [...cfg.evenSemesters];
  }
  for (const field of ['startDate', 'endDate', 'cutoffDate']) {
    if (b[field] !== undefined) {
      if (!examDateOk(b[field])) return res.status(400).json({ ok: false, error: `${field} must be a valid date (YYYY-MM-DD).` });
      next[field] = b[field];
    }
  }
  if (next.endDate < next.startDate) return res.status(400).json({ ok: false, error: 'End date cannot be before the start date.' });
  if (next.cutoffDate > next.endDate) return res.status(400).json({ ok: false, error: 'Attendance cutoff date cannot be after the exam end date.' });
  if (b.status !== undefined) {
    if (!['draft', 'published'].includes(b.status)) return res.status(400).json({ ok: false, error: 'Status must be draft or published.' });
    next.status = b.status;
  }
  Object.assign(event, next, { updatedAt: new Date().toISOString() });
  await addAudit({ type: 'exam-event-update', ...auditActor(req), reason: `Exam event updated: ${event.name} (${event.type}, ${event.cycle}, cutoff ${event.cutoffDate}, status ${event.status})` });
  store.persist();
  res.json({ ok: true, event });
}));

app.get('/api/exam/thresholds', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  let list = examData().examThresholds.slice();
  if (req.query.examEventId) list = list.filter((t) => t.examEventId === String(req.query.examEventId));
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    const mySubjects = new Set(teacherAssignments(req.actor.record).flatMap((a) => a.subjects || []));
    list = list.filter((t) => scopeAssigned(req.actor.record, {
      department: t.department, programme: t.programme, session: t.session,
      semester: t.semester, shift: t.shift, groupId: t.groupId || null, subject: t.subject,
    }, tas) || (t.setByRole === 'admin' && mySubjects.has(t.subject)));
  }
  res.json({ ok: true, thresholds: list.map(examThresholdView), examCycle: examCycleConfig() });
}));
app.post('/api/exam/thresholds', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const event = examEventById(String(b.examEventId || ''));
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  const subject = String(b.subject || '').trim();
  if (!subject) return res.status(400).json({ ok: false, error: 'Subject is required.' });
  const subjectRec = (db().subjects || []).find((s) => s.name === subject && s.active !== false);
  if (!subjectRec) return res.status(400).json({ ok: false, error: `Subject "${subject}" is not an active subject.` });
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required for a threshold change.' });
  const threshold = Number(b.threshold);
  const cfg = examCycleConfig();
  if (!Number.isFinite(threshold) || threshold < cfg.thresholdMin || threshold > cfg.thresholdMax) {
    return res.status(400).json({ ok: false, error: `Threshold must stay within the Admin-set bounds ${cfg.thresholdMin}-${cfg.thresholdMax}%.` });
  }
  const scope = {
    department: String(b.department || '').trim(), programme: String(b.programme || b.program || '').trim(),
    session: String(b.session || '').trim(), semester: String(b.semester || '').trim(),
    shift: String(b.shift || '').trim(), groupId: b.groupId ? String(b.groupId) : null,
  };
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    if (!scopeAssigned(req.actor.record, { ...scope, subject }, tas)) {
      return res.status(403).json({ ok: false, error: 'You can set thresholds only for your own assigned subjects and classes.' });
    }
    const overlaps = (a, b) => !a || !b || String(a).toLowerCase() === String(b).toLowerCase();
    const lockedBy = examData().examThresholds.find((t) => t.examEventId === event.id
      && t.subject === subject && t.setByRole === 'admin'
      && overlaps(t.department, scope.department) && overlaps(t.programme, scope.programme)
      && overlaps(t.session, scope.session) && overlaps(t.semester, scope.semester)
      && overlaps(t.shift, scope.shift));
    if (lockedBy) {
      return res.status(403).json({ ok: false, code: 'THRESHOLD_LOCKED', error: `The HOD/Admin has locked the ${subject} threshold at ${lockedBy.threshold}% for this exam — a teacher threshold cannot override it. Ask the HOD/Admin to change it.` });
    }
  }
  const d = examData();
  const existing = d.examThresholds.find((t) => t.examEventId === event.id && t.subject === subject
    && (t.setByRole === 'admin') === (req.actor.role === 'admin')
    && (t.department || '') === scope.department && (t.programme || '') === scope.programme
    && (t.session || '') === scope.session && (t.semester || '') === scope.semester
    && (t.shift || '') === scope.shift && (t.groupId || null) === scope.groupId);
  const before = existing ? existing.threshold : null;
  let record = existing;
  if (existing) {
    existing.threshold = threshold; existing.reason = reason;
    existing.setBy = req.actor.id; existing.setByName = req.actor.name;
    existing.setByRole = req.actor.role; existing.updatedAt = new Date().toISOString();
  } else {
    d.counters.examThreshold = (d.counters.examThreshold || 0) + 1;
    record = {
      id: `EXT-${d.counters.examThreshold}`, examEventId: event.id, subject,
      subjectId: subjectRec.id, ...scope, threshold, reason,
      setBy: req.actor.id, setByName: req.actor.name, setByRole: req.actor.role,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    d.examThresholds.push(record);
  }
  await addAudit({
    type: 'exam-threshold-change', ...auditActor(req),
    reason: `Exam threshold ${before === null ? 'set' : `changed ${before}% ->`} ${threshold}% for ${subject} (${event.name}${scope.department ? `, ${scope.department}` : ''}${scope.semester ? `, ${scope.semester} Sem` : ''}${scope.shift ? `, ${scope.shift}` : ''}): ${reason}`,
  });
  store.persist();
  res.json({ ok: true, threshold: examThresholdView(record) });
}));

app.get('/api/exam/events/:id/eligibility', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const event = examEventById(req.params.id);
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  let rows = await examEligibility(event);
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    rows = rows.filter((r) => studentScopeAssigned(req.actor.record, studentById(r.studentId), tas));
  }
  res.json({
    ok: true, event, rows,
    summary: {
      total: rows.length, eligible: rows.filter((r) => r.eligible).length,
      ineligible: rows.filter((r) => !r.eligible).length,
    },
  });
}));


/* Shared slip generation + publishing (Admin bulk flow and the
   teacher one-action issue flow use the same versioning, notify
   and audit rules — no duplicate logic). */
function examGenerateSlips(event, rows, actor) {
  const d = examData();
  const created = [];
  for (const row of rows) {
    const prior = d.examSlips.filter((s) => s.examEventId === event.id && s.studentId === row.studentId);
    const version = prior.reduce((m, s) => Math.max(m, s.version || 1), 0) + 1;
    prior.forEach((s) => { if (!s.superseded) { s.superseded = true; s.status = 'superseded'; s.supersededAt = new Date().toISOString(); } });
    d.counters.examSlip = (d.counters.examSlip || 0) + 1;
    const slip = {
      id: `SLIP-${d.counters.examSlip}`, examEventId: event.id, studentId: row.studentId,
      studentName: row.studentName, collegeRoll: row.collegeRoll, version,
      status: 'generated', superseded: false, eligible: row.eligible,
      overrideEligible: null, subjects: row.subjects, consolidated: row.consolidated,
      failedSubjects: row.failedSubjects, reason: row.reason,
      verificationCode: examVerificationCode(),
      review: { status: 'pending', by: null, byName: null, reason: '', at: null },
      generatedBy: actor.id, generatedByName: actor.name,
      generatedAt: new Date().toISOString(), publishedAt: null,
    };
    d.examSlips.push(slip);
    created.push(slip);
  }
  return created;
}
function examPublishSlips(event, slips) {
  const now = new Date().toISOString();
  let published = 0;
  slips.forEach((s) => {
    if (!s.superseded && s.status !== 'published') {
      s.status = 'published'; s.publishedAt = now; published++;
      const student = studentById(s.studentId);
      if (student) notifyStudent(student, {
        type: 'exam-slip', title: 'Exam Authorization Slip published',
        message: `Your slip for ${event.name} is published. Status: ${(s.overrideEligible ?? s.eligible) ? 'Eligible' : 'Not eligible'}. Open My Academics to view and download it.`,
        relatedId: s.id,
      });
    }
  });
  event.status = 'published'; event.updatedAt = now;
  return published;
}

app.post('/api/exam/events/:id/generate', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const event = examEventById(req.params.id);
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  const wanted = Array.isArray((req.body || {}).studentIds) && req.body.studentIds.length
    ? new Set(req.body.studentIds.map(String)) : null;
  const rows = (await examEligibility(event)).filter((r) => !wanted || wanted.has(r.studentId));
  const created = examGenerateSlips(event, rows, req.actor);
  await addAudit({
    type: 'exam-slips-generate', ...auditActor(req),
    reason: `Exam slips generated for ${event.name}: ${created.length} slip(s), ${created.filter((s) => s.eligible).length} eligible, ${created.filter((s) => !s.eligible).length} ineligible (cutoff ${event.cutoffDate})`,
  });
  store.persist();
  res.json({
    ok: true, generated: created.length,
    eligible: created.filter((s) => s.eligible).length,
    ineligible: created.filter((s) => !s.eligible).length,
    slips: created.map(examSlipView),
  });
}));

app.post('/api/exam/events/:id/publish-slips', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const event = examEventById(req.params.id);
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  const current = examData().examSlips.filter((s) => s.examEventId === event.id && !s.superseded);
  if (!current.length) return res.status(400).json({ ok: false, error: 'Generate slips first — there is nothing to publish.' });
  const published = examPublishSlips(event, current);
  await addAudit({ type: 'exam-slips-publish', ...auditActor(req), reason: `Exam slips published for ${event.name}: ${published} newly published, ${current.length} current slip(s)` });
  store.persist();
  res.json({ ok: true, event, published, total: current.length });
}));

/* Teacher one-action issue (owner 2026-12-19): teacher selects own
   class + subject + attendance % and slips are issued immediately —
   no Admin prerequisite. The exam event is created/reused
   automatically (scoped to that class + subject, cutoff = today),
   the teacher threshold is recorded (HOD/Admin lock still wins),
   eligibility is calculated for that subject only, slips are
   generated + published and students notified in one action.
   HOD/Admin oversight is preserved: the event/slips appear in
   Examination review, where they can approve/override. */
app.post('/api/exam/teacher-issue', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const scope = {
    department: String(b.department || '').trim(),
    programme: String(b.programme || b.program || '').trim(),
    session: String(b.session || '').trim(),
    semester: String(b.semester || '').trim(),
    shift: String(b.shift || '').trim(),
    groupId: b.groupId ? String(b.groupId) : null,
  };
  const subject = String(b.subject || '').trim();
  if (!scope.department || !scope.session || !scope.shift) {
    return res.status(400).json({ ok: false, error: 'Select your class first (department, session and shift are required).' });
  }
  const subjectRec = subject ? (db().subjects || []).find((x) => x.name === subject && x.active !== false) : null;
  if (subject && !subjectRec) return res.status(400).json({ ok: false, error: `Subject "${subject}" is not an active subject.` });
  const type = ['midterm', 'final'].includes(String(b.type || '').toLowerCase()) ? String(b.type).toLowerCase() : 'final';
  const cfg = examCycleConfig();
  const threshold = b.threshold === undefined || b.threshold === '' ? cfg.defaultThreshold : Number(b.threshold);
  if (!Number.isFinite(threshold) || threshold < cfg.thresholdMin || threshold > cfg.thresholdMax) {
    return res.status(400).json({ ok: false, error: `Attendance percentage must stay within the Admin-set bounds ${cfg.thresholdMin}-${cfg.thresholdMax}%.` });
  }
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    if (!scopeAssigned(req.actor.record, subject ? { ...scope, subject } : scope, tas)) {
      return res.status(403).json({ ok: false, error: 'You can issue exam slips only for your own assigned class.' });
    }
  }
  const eq = (a, c) => !a || String(a).toLowerCase() === String(c || '').toLowerCase();
  const students = (db().students || []).filter((st) => isActive(st)
    && eq(scope.department, st.department) && eq(scope.programme, st.program)
    && eq(scope.session, st.session) && eq(scope.semester, st.semester)
    && eq(scope.shift, st.shift) && (!scope.groupId || (st.groupId || null) === scope.groupId));
  if (!students.length) {
    return res.status(400).json({ ok: false, error: 'No active students found in the selected class — check the class selection.' });
  }
  const d = examData();
  const today = todayStr();
  const semNum = semesterNumber(scope.semester) || semesterNumber(students[0].semester);
  const cycle = cfg.oddSemesters.includes(semNum) ? 'odd' : 'even';
  const scopeKey = [scope.department, scope.programme, scope.session, scope.semester, scope.shift, scope.groupId || '', subject, type].join('|').toLowerCase();
  let event = d.examEvents.find((e) => e.teacherIssued && e.scopeKey === scopeKey);
  const classLabel = [scope.programme || scope.department, scope.session, scope.semester ? `${scope.semester} Sem` : '', scope.shift].filter(Boolean).join(' · ');
  if (!event) {
    d.counters.examEvent = (d.counters.examEvent || 0) + 1;
    event = {
      id: `EXM-${d.counters.examEvent}`,
      name: `${type === 'midterm' ? 'Midterm' : 'Final'} Exam Authorization${subject ? ` — ${subject}` : ''} (${classLabel})`,
      type, cycle, semesters: semNum ? [semNum] : [...cfg.oddSemesters],
      startDate: today, endDate: today, cutoffDate: today,
      status: 'draft', teacherIssued: true, scopeKey, scope: { ...scope, subject },
      createdBy: req.actor.id, createdByName: req.actor.name,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    d.examEvents.push(event);
  } else {
    event.cutoffDate = today; event.startDate = today; event.endDate = today;
    event.updatedAt = new Date().toISOString();
  }
  /* Teacher-decided percentage for this class + subject. An existing
     HOD/Admin lock is never overridden — it stays in force and is
     reported back so the teacher sees the actual % used. */
  const overlaps = (a, c) => !a || !c || String(a).toLowerCase() === String(c).toLowerCase();
  const lockedBy = d.examThresholds.find((t) => t.examEventId === event.id && t.subject === subject
    && t.setByRole === 'admin'
    && overlaps(t.department, scope.department) && overlaps(t.programme, scope.programme)
    && overlaps(t.session, scope.session) && overlaps(t.semester, scope.semester)
    && overlaps(t.shift, scope.shift));
  let thresholdApplied = threshold; let thresholdSource = req.actor.role === 'admin' ? 'admin' : 'teacher';
  if (!subject) {
    /* Simple class issue: the teacher-decided % applies to each
       student's consolidated attendance in the class. */
  } else if (lockedBy && req.actor.role !== 'admin') {
    thresholdApplied = lockedBy.threshold; thresholdSource = 'admin';
  } else {
    const existing = d.examThresholds.find((t) => t.examEventId === event.id && t.subject === subject
      && (t.setByRole === 'admin') === (req.actor.role === 'admin')
      && (t.department || '') === scope.department && (t.programme || '') === scope.programme
      && (t.session || '') === scope.session && (t.semester || '') === scope.semester
      && (t.shift || '') === scope.shift && (t.groupId || null) === scope.groupId);
    const reason = String(b.reason || '').trim() || `Issued by ${req.actor.name} for ${classLabel}`;
    if (existing) {
      existing.threshold = threshold; existing.reason = reason;
      existing.setBy = req.actor.id; existing.setByName = req.actor.name;
      existing.setByRole = req.actor.role; existing.updatedAt = new Date().toISOString();
    } else {
      d.counters.examThreshold = (d.counters.examThreshold || 0) + 1;
      d.examThresholds.push({
        id: `EXT-${d.counters.examThreshold}`, examEventId: event.id, subject,
        subjectId: subjectRec.id, ...scope, threshold, reason,
        setBy: req.actor.id, setByName: req.actor.name, setByRole: req.actor.role,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
    }
  }
  const rows = await examEligibility(event, {
    studentIds: new Set(students.map((st) => st.id)),
    ...(subject ? { subject } : { consolidatedThreshold: thresholdApplied }),
  });
  const created = examGenerateSlips(event, rows, req.actor);
  const published = examPublishSlips(event, created);
  await addAudit({
    type: 'exam-slips-teacher-issue', ...auditActor(req),
    reason: `Exam slips issued by ${req.actor.name} for ${subject || 'the whole class'} (${classLabel}) at ${thresholdApplied}% (${thresholdSource === 'admin' && lockedBy ? 'HOD/Admin locked' : thresholdSource}): ${created.length} slip(s), ${created.filter((s) => s.eligible).length} eligible, ${created.filter((s) => !s.eligible).length} not eligible, cutoff ${today}`,
  });
  store.persist();
  res.json({
    ok: true, event, threshold: thresholdApplied, thresholdSource,
    locked: !!lockedBy && req.actor.role !== 'admin',
    generated: created.length, published,
    eligible: created.filter((s) => s.eligible).length,
    ineligible: created.filter((s) => !s.eligible).length,
    slips: created.map(examSlipView),
  });
}));

/* Admin/HOD simple issue (owner 2026-12-19): select semester +
   attendance % -> slips for ALL departments/classes of that
   semester, generated + published + students notified in one
   action. Consolidated attendance decision, cutoff today. */
app.post('/api/exam/admin-issue', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const semNum = semesterNumber(b.semester);
  if (!semNum || semNum < 1 || semNum > 8) {
    return res.status(400).json({ ok: false, error: 'Select a semester (1st to 8th).' });
  }
  const cfg = examCycleConfig();
  const threshold = b.threshold === undefined || b.threshold === '' ? cfg.defaultThreshold : Number(b.threshold);
  if (!Number.isFinite(threshold) || threshold < cfg.thresholdMin || threshold > cfg.thresholdMax) {
    return res.status(400).json({ ok: false, error: `Attendance percentage must stay within the Admin-set bounds ${cfg.thresholdMin}-${cfg.thresholdMax}%.` });
  }
  const type = ['midterm', 'final'].includes(String(b.type || '').toLowerCase()) ? String(b.type).toLowerCase() : 'final';
  const students = (db().students || []).filter((st) => isActive(st) && semesterNumber(st.semester) === semNum);
  if (!students.length) {
    return res.status(400).json({ ok: false, error: `No active students found in semester ${semNum}.` });
  }
  const d = examData();
  const today = todayStr();
  const cycle = cfg.oddSemesters.includes(semNum) ? 'odd' : 'even';
  const scopeKey = `admin|semester-${semNum}|${type}`;
  let event = d.examEvents.find((e) => e.adminIssued && e.scopeKey === scopeKey);
  if (!event) {
    d.counters.examEvent = (d.counters.examEvent || 0) + 1;
    event = {
      id: `EXM-${d.counters.examEvent}`,
      name: `${type === 'midterm' ? 'Midterm' : 'Final'} Exam Authorization — Semester ${semNum} (All Departments)`,
      type, cycle, semesters: [semNum],
      startDate: today, endDate: today, cutoffDate: today,
      status: 'draft', adminIssued: true, scopeKey, scope: { semester: String(semNum) },
      createdBy: req.actor.id, createdByName: req.actor.name,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    d.examEvents.push(event);
  } else {
    event.cutoffDate = today; event.startDate = today; event.endDate = today;
    event.updatedAt = new Date().toISOString();
  }
  const rows = await examEligibility(event, {
    studentIds: new Set(students.map((st) => st.id)),
    consolidatedThreshold: threshold,
  });
  const created = examGenerateSlips(event, rows, req.actor);
  const published = examPublishSlips(event, created);
  const byDepartment = {};
  created.forEach((s) => {
    const st = studentById(s.studentId);
    const dept = (st && st.department) || 'Unknown';
    if (!byDepartment[dept]) byDepartment[dept] = { total: 0, eligible: 0, ineligible: 0 };
    byDepartment[dept].total++;
    if (s.eligible) byDepartment[dept].eligible++; else byDepartment[dept].ineligible++;
  });
  await addAudit({
    type: 'exam-slips-admin-issue', ...auditActor(req),
    reason: `Exam slips issued by ${req.actor.name} for semester ${semNum} (all departments) at ${threshold}%: ${created.length} slip(s), ${created.filter((s) => s.eligible).length} eligible, ${created.filter((s) => !s.eligible).length} not eligible, cutoff ${today}`,
  });
  store.persist();
  res.json({
    ok: true, event, threshold, generated: created.length, published,
    eligible: created.filter((s) => s.eligible).length,
    ineligible: created.filter((s) => !s.eligible).length,
    byDepartment, slips: created.map(examSlipView),
  });
}));

app.get('/api/exam/slips', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  let list = examData().examSlips.slice();
  if (req.query.examEventId) list = list.filter((s) => s.examEventId === String(req.query.examEventId));
  if (req.query.status) list = list.filter((s) => s.status === String(req.query.status));
  if (req.query.current === '1') list = list.filter((s) => !s.superseded);
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    list = list.filter((s) => studentScopeAssigned(req.actor.record, studentById(s.studentId), tas));
  }
  list.sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)));
  res.json({ ok: true, slips: list.map(examSlipView) });
}));
/* HOD/Admin review list (college-wide for every Admin/HOD). */
app.get('/api/exam/review', (req, res) => {
  if (!requireAdmin(req, res)) return;
  let list = examData().examSlips.filter((s) => !s.superseded);
  if (req.query.examEventId) list = list.filter((s) => s.examEventId === String(req.query.examEventId));
  list.sort((a, b) => Number(a.eligible) - Number(b.eligible)
    || String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }));
  res.json({ ok: true, slips: list.map(examSlipView) });
});
app.post('/api/exam/slips/:id/review', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const slip = examSlipById(req.params.id);
  if (!slip) return res.status(404).json({ ok: false, error: 'Exam slip not found.' });
  if (slip.superseded) return res.status(400).json({ ok: false, error: 'This slip version is superseded — review the current version.' });
  const b = req.body || {};
  const action = String(b.action || '').trim().toLowerCase();
  const reason = String(b.reason || '').trim();
  if (!['approve', 'override'].includes(action)) return res.status(400).json({ ok: false, error: 'Action must be approve or override.' });
  if (!reason) return res.status(400).json({ ok: false, error: 'A reason is required for review decisions.' });
  const before = slip.overrideEligible ?? slip.eligible;
  if (action === 'override') {
    if (typeof b.eligible !== 'boolean') return res.status(400).json({ ok: false, error: 'Override needs eligible: true or false.' });
    slip.overrideEligible = b.eligible;
    slip.review = { status: 'overridden', by: req.actor.id, byName: req.actor.name, reason, at: new Date().toISOString() };
  } else {
    slip.review = { status: 'approved', by: req.actor.id, byName: req.actor.name, reason, at: new Date().toISOString() };
  }
  const event = examEventById(slip.examEventId);
  await addAudit({
    type: action === 'override' ? 'exam-slip-override' : 'exam-slip-approve', ...auditActor(req),
    studentId: slip.studentId, studentName: slip.studentName, collegeRoll: slip.collegeRoll,
    reason: `Exam slip ${slip.id} v${slip.version} (${event ? event.name : slip.examEventId}) ${action === 'override' ? `overridden: ${before ? 'eligible' : 'ineligible'} -> ${slip.overrideEligible ? 'eligible' : 'ineligible'}` : 'approved'}: ${reason}`,
  });
  store.persist();
  res.json({ ok: true, slip: examSlipView(slip) });
}));

app.get('/api/exam/my-slips', (req, res) => {
  if (req.actor.role !== 'student') return res.status(403).json({ ok: false, error: 'Forbidden — students only.' });
  const slips = examData().examSlips
    .filter((s) => s.studentId === req.actor.id && !s.superseded && s.status === 'published')
    .sort((a, b) => String(b.publishedAt || b.generatedAt).localeCompare(String(a.publishedAt || a.generatedAt)));
  const sem = semesterNumber(req.actor.record.semester);
  const events = examData().examEvents.filter((e) => e.status === 'published' && e.semesters.includes(sem));
  return res.json({ ok: true, slips: slips.map(examSlipView), events });
});

app.get('/api/exam/verify', (req, res) => {
  if (!requireStaff(req, res)) return;
  const code = String(req.query.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ ok: false, error: 'Verification code is required.' });
  const slip = examData().examSlips.find((s) => String(s.verificationCode).toUpperCase() === code);
  if (!slip) return res.json({ ok: true, valid: false, error: 'No slip matches this verification code.' });
  const view = examSlipView(slip);
  return res.json({
    ok: true, valid: !slip.superseded && slip.status === 'published',
    superseded: !!slip.superseded, status: slip.status,
    effectiveEligible: view.effectiveEligible, slip: view,
  });
});

function examSlipPdf(slip, res) {
  const PDFDocument = require('pdfkit');
  const view = examSlipView(slip);
  const student = studentById(slip.studentId) || {};
  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition(`exam-slip-${slip.collegeRoll}-v${slip.version}.pdf`));
  doc.pipe(res);
  doc.fontSize(18).fillColor('#0f2a4a').text('Govt. Graduate College Samanabad, Faisalabad', { align: 'center' });
  doc.fontSize(13).fillColor('#0e7c7b').text('Exam Authorization Slip — RollSync', { align: 'center' });
  doc.moveDown();
  doc.fontSize(11).fillColor('#111111');
  const line = (label, value) => doc.text(`${label}: ${value ?? '—'}`);
  line('Student', `${view.studentName} (College Roll ${view.collegeRoll}${student.gcRoll ? `, GC Roll ${student.gcRoll}` : ''})`);
  line('Department / Programme', `${student.department || '—'} / ${student.program || '—'}`);
  line('Session / Semester / Shift', `${student.session || '—'} / ${student.semester || '—'} Semester / ${student.shift || '—'}`);
  line('Exam', `${view.eventName} (${view.eventType}, ${view.cycle} cycle)`);
  line('Exam Dates', `${view.startDate} to ${view.endDate}`);
  line('Attendance Cutoff', view.cutoffDate);
  line('Slip Version', `v${slip.version} (${slip.status}${slip.superseded ? ', superseded' : ''})`);
  doc.moveDown();
  doc.fontSize(13).fillColor(view.effectiveEligible ? '#0e7c7b' : '#b3261e')
    .text(view.effectiveEligible ? 'ELIGIBLE TO SIT IN THE EXAM' : 'NOT ELIGIBLE TO SIT IN THE EXAM');
  doc.fontSize(11).fillColor('#111111').text(slip.reason || '');
  if (slip.review && slip.review.status === 'overridden') {
    doc.text(`HOD/Admin override by ${slip.review.byName}: ${slip.review.reason}`);
  }
  doc.moveDown();
  doc.fontSize(12).fillColor('#0f2a4a').text('Subject-wise Attendance (as of cutoff)');
  doc.fontSize(10).fillColor('#111111');
  (slip.subjects || []).forEach((s) => {
    doc.text(`${s.subject}: ${s.attended}/${s.held} attended = ${s.percentage}% (threshold ${s.threshold}%) — ${s.eligible ? 'Eligible' : 'Below threshold'}`);
  });
  const c = slip.consolidated || {};
  doc.moveDown(0.5).text(`Consolidated: ${c.attended ?? 0}/${c.held ?? 0} attended = ${c.percentage ?? 0}% (Present ${c.present ?? 0}, Late ${c.late ?? 0}, Absent ${c.absent ?? 0}, Leave ${c.leave ?? 0})`);
  doc.moveDown();
  doc.fontSize(12).fillColor('#0f2a4a').text(`Verification Code: ${slip.verificationCode}`);
  doc.fontSize(9).fillColor('#555555')
    .text('Staff can verify this code in RollSync Examination. A superseded version is not valid — always use the latest published slip.');
  doc.end();
}
app.get('/api/exam/slips/:id/pdf', (req, res) => {
  const slip = examSlipById(req.params.id);
  if (!slip) return res.status(404).json({ ok: false, error: 'Exam slip not found.' });
  if (req.actor.role === 'student') {
    if (slip.studentId !== req.actor.id || slip.superseded || slip.status !== 'published') {
      return res.status(403).json({ ok: false, error: 'This slip is not available on your account.' });
    }
  } else if (!requireStaff(req, res)) return undefined;
  return examSlipPdf(slip, res);
});

async function examReportRows(req, event) {
  let rows = await examEligibility(event);
  if (req.actor.role === 'teacher') {
    const tas = await loadTeachingAssignments();
    rows = rows.filter((r) => studentScopeAssigned(req.actor.record, studentById(r.studentId), tas));
  }
  const slips = examData().examSlips.filter((s) => s.examEventId === event.id && !s.superseded);
  const byStudent = new Map(slips.map((s) => [s.studentId, s]));
  return rows.map((r) => {
    const slip = byStudent.get(r.studentId);
    return {
      ...r,
      slipId: slip ? slip.id : '', slipVersion: slip ? slip.version : '',
      slipStatus: slip ? slip.status : 'not generated',
      verificationCode: slip ? slip.verificationCode : '',
      effectiveEligible: slip ? (slip.overrideEligible ?? slip.eligible) : r.eligible,
      reviewStatus: slip && slip.review ? slip.review.status : '',
    };
  });
}
app.get('/api/exam/events/:id/report.csv', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const event = examEventById(req.params.id);
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  const rows = await examReportRows(req, event);
  const headers = ['College Roll', 'Student', 'Department', 'Programme', 'Session', 'Semester', 'Shift',
    'Held', 'Present', 'Late', 'Absent', 'Leave', 'Attended', 'Percentage', 'Eligible', 'Failed Subjects',
    'Slip', 'Version', 'Slip Status', 'Review', 'Verification Code'];
  const esc = exportLib.csvEscape;
  const lines = [headers.map(esc).join(',')];
  rows.forEach((r) => lines.push([
    r.collegeRoll, r.studentName, r.department, r.programme, r.session, r.semester, r.shift,
    r.consolidated.held, r.consolidated.present, r.consolidated.late, r.consolidated.absent,
    r.consolidated.leave, r.consolidated.attended, r.consolidated.percentage,
    r.effectiveEligible ? 'Yes' : 'No', r.failedSubjects.join('; '),
    r.slipId, r.slipVersion, r.slipStatus, r.reviewStatus, r.verificationCode,
  ].map((v) => esc(exportLib.guardCell(v))).join(',')));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`exam-eligibility-${event.id}.csv`));
  res.send(lines.join('\n'));
}));
app.get('/api/exam/events/:id/report.pdf', ah(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const event = examEventById(req.params.id);
  if (!event) return res.status(404).json({ ok: false, error: 'Exam event not found.' });
  const rows = await examReportRows(req, event);
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition(`exam-eligibility-${event.id}.pdf`));
  doc.pipe(res);
  doc.fontSize(15).fillColor('#0f2a4a').text(`Exam Eligibility — ${event.name}`, { align: 'center' });
  doc.fontSize(10).fillColor('#333333')
    .text(`${event.type} · ${event.cycle} cycle (semesters ${event.semesters.join(', ')}) · cutoff ${event.cutoffDate} · ${rows.filter((r) => r.effectiveEligible).length} eligible / ${rows.length} students`, { align: 'center' });
  doc.moveDown();
  doc.fontSize(9).fillColor('#111111');
  rows.forEach((r) => {
    doc.text(`${r.collegeRoll}  ${r.studentName}  —  ${r.department} · ${r.programme} · ${r.semester} Sem · ${r.shift}  —  ${r.consolidated.attended}/${r.consolidated.held} (${r.consolidated.percentage}%)  —  ${r.effectiveEligible ? 'ELIGIBLE' : 'NOT ELIGIBLE'}${r.failedSubjects.length ? ` (${r.failedSubjects.join(', ')})` : ''}  —  slip ${r.slipStatus}${r.verificationCode ? ` · ${r.verificationCode}` : ''}`);
  });
  if (!rows.length) doc.text('No students are in this exam cycle yet.');
  doc.end();
  return undefined;
}));


/* Storage status — Super Admin only: which storage mode is live, the
   migration stamp, and the record counts in the document vs the
   collections. This is the protected surface the Phase 3 migration
   is verified through after deployment. */
app.get('/api/admin/storage', ah(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const collections = await records.counts();
  /* Phase 6 (production readiness): read-only go-live checks for the
     System Health card. Booleans/counts only — secret VALUES are
     never returned. The backup passphrase lives in the backup job's
     environment (not necessarily this API process), so the honest
     proof of encryption is the last reported backup's encrypted
     flag; the env flag here only says whether this process can see
     one. Demo-account detection names the seeded demo identities so
     the warning disappears by itself once they are removed/rotated
     after teacher testing (owner decision, BUG-01). */
  const tt = timetableList().filter((e) => e.active !== false);
  const admins = db().admins || [];
  const settings = db().settings || {};
  const demoAccounts = {
    superAdmin: admins.some((a) => (a.loginId || a.id) === 'admin' && a.active !== false),
    teachers: (db().teachers || []).filter((t) => ['T-101', 'T-102'].includes(t.teacherId) && t.active !== false).length,
    students: (db().students || []).filter((s) => String(s.collegeRoll) === '232838' && s.active !== false).length,
  };
  const readiness = {
    cronSecretConfigured: !!String(process.env.CRON_SECRET || '').trim(),
    backupPassphraseVisibleToApi: !!String(process.env.ROLLSYNC_BACKUP_PASSPHRASE || '').trim(),
    lastBackupEncrypted: !!(db().backupStatus && db().backupStatus.lastEncrypted),
    demoReset: demoResetEnabled(),
    demoAccounts,
    demoAccountsPresent: demoAccounts.superAdmin || demoAccounts.teachers > 0 || demoAccounts.students > 0,
    timetablePublished: tt.filter(entryPublished).length,
    timetableDraft: tt.filter((e) => !entryPublished(e)).length,
    offerings: collections.offerings ?? (db().offerings || []).length,
    teachingAssignments: collections.teachingAssignments ?? (db().teachingAssignments || []).length,
    whatsappAlertsEnabled: settings.whatsappAlertsEnabled === true,
    whatsappConfigured: !!secretBox.resolveSecret({ envName: 'ZAPCLAW_API_KEY', stored: settings.whatsappZapclawApiKey }).value,
    whatsappKeyEncrypted: secretBox.isEncrypted(settings.whatsappZapclawApiKey),
    settingsEncryption: secretBox.encryptionStatus(),
    demoLoginsEnabled: demoLogins.demoLoginsEnabled(),
    mfaEnrolledAdmins: admins.filter((a) => a.mfaEnabled === true).length,
    emailOtpConfigured: mailer.isConfigured(),
    emailStatus: mailer.status(),
    monitoring: monitoring.status(),
    totalAdmins: admins.filter((a) => a.active !== false).length,
  };
  res.json({
    ok: true,
    mode: records.mode(),
    legacy: process.env.ROLLSYNC_LEGACY_STORAGE === '1',
    readiness,
    document: {
      lectures: (db().lectures || []).length,
      attendance: (db().attendance || []).length,
      audit: (db().audit || []).length,
      offerings: (db().offerings || []).length,
      teachingAssignments: (db().teachingAssignments || []).length,
    },
    collections,
    storageMigration: db().storageMigration || null,
    /* Phase 9A: last reported backup outcome (null until the backup
       tool first reports) — System Health shows its age + status. */
    backupStatus: db().backupStatus || null,
    backupHistory: Array.isArray(db().backupHistory) ? db().backupHistory.slice(0, 30) : [],
  });
}));

/* ------------------------------- Start ------------------------------ */

/* Error tail: anything escaping an async handler lands here —
   logged and answered with a plain 500, never a crashed process. */
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err))) {
    if (!res.headersSent) return res.status(400).json({ ok: false, error: 'The request could not be read. Refresh the page and try again; if it repeats, check your internet connection.' });
    return undefined;
  }
  res.locals.__errorReported = true;
  monitoring.reportError(err, req, 500);
  if (!res.headersSent) res.status(500).json({ ok: false, error: 'Something failed on the server and nothing was saved. Wait a few seconds and try again; if it keeps happening, note the time and tell the Super Admin — the error is logged in System Health.' });
  return undefined;
});

// Initialise the data store. In demo mode (no MONGO_URI) the seed data is
// loaded synchronously, so the exported app can serve requests straight
// away; with MongoDB Atlas the promise resolves once the data is loaded.
const ready = store.init();

if (require.main === module) {
  // Run directly (`npm start`): serve the API on PORT, exactly as before.
  const PORT = process.env.PORT || 5000;
  ready.then(() => {
    app.listen(PORT, () => console.log(`[RollSync] API server running at http://localhost:${PORT}`));
  });
}

// Exported for Vercel: api/index.js hands every /api/* request to this app
// as a serverless function (an Express app is a valid (req, res) handler).
module.exports = app;
// Exposed for the regression tests: the auth gate's public-path matcher.
app.isPublicPath = isPublicPath;
// Exposed for the Phase 7 timezone test: the one Asia/Karachi "today".
app.todayStr = todayStr;
// Exposed for the rate-limit tests: the login throttle (counters can
// be cleared between test groups for determinism).
app.throttle = throttle;
// Exposed for the Phase 8 tests: the WhatsApp sender (its transport
// can be replaced with a recording fake; no real message is sent).
app.whatsapp = whatsapp;
// Exposed for the MFA email-OTP tests: the mailer (its transport can
// be replaced with a recording fake; no real email is sent).
app.mailer = mailer;
app.monitoring = monitoring;
// Exposed for the Phase A tests: flag/secret/cookie primitives.
app.demoLogins = demoLogins;
app.secretBox = secretBox;
app._phase1 = { maybeAutoCloseLecture, autoCloseDeadline, groupsDisjoint, isDateStr, contentDisposition, applyMarkingTransition };
app.cookieAuth = cookieAuth;
