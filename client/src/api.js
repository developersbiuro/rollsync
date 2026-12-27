// Small fetch wrapper for the RollSync API.
const SESSION_KEY = 'qattend_session';

/* Phase A security: in a WEB BROWSER the session token lives only
   in an HttpOnly cookie (never localStorage, never readable by
   JS); mutations echo the readable CSRF cookie in X-CSRF-Token
   (double-submit). In the installed apps (Android WebView /
   desktop Electron UA suffix) the token is stored and sent as a
   Bearer header exactly as before. The server resolves the actor
   from the token/cookie alone — no identity headers are trusted.
   The stored localStorage session is the PROFILE (type + record);
   on web it carries no token. */
export function isAppClient() {
  return typeof window !== 'undefined'
    && /RollSync(?:App|Desktop|Student|Teacher|Admin)\/\d+\.\d+\.\d+/.test(window.navigator.userAgent || '');
}
function storedSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}
function csrfCookieValue() {
  try {
    const m = /(?:^|;\s*)rollsync_csrf=([^;]*)/.exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}
export function appKind() {
  const ua = typeof window !== 'undefined' ? (window.navigator.userAgent || '') : '';
  if (/RollSyncStudent\/\d+\.\d+\.\d+/.test(ua)) return 'student';
  if (/RollSyncTeacher\/\d+\.\d+\.\d+/.test(ua)) return 'teacher';
  if (/RollSyncAdmin\/\d+\.\d+\.\d+/.test(ua)) return 'admin';
  if (/RollSyncApp\/\d+\.\d+\.\d+/.test(ua)) return 'staff';
  if (/RollSyncDesktop\/\d+\.\d+\.\d+/.test(ua)) return 'desktop';
  return 'web';
}
function authHeaders() {
  const headers = { 'X-RollSync-Client': isAppClient() ? 'app' : 'web', 'X-RollSync-App': appKind() };
  if (isAppClient()) {
    const s = storedSession();
    if (s && s.token) headers.Authorization = `Bearer ${s.token}`;
  } else {
    const csrf = csrfCookieValue();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  return headers;
}

/* Only the auth middleware's 401s mean "your session is dead" — other
   401s (wrong login credentials, a wrong current password in
   change-password) are ordinary errors and surface as-is. */
const SESSION_ERROR = /not signed in|session no longer valid/i;

/* The stored session is dead: drop it and tell the App, which bounces
   to the login screen with a visible "session expired" notice. */
function expireSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
  clearApiCache();
  window.dispatchEvent(new CustomEvent('rollsync-session-expired'));
}

/* ------------------------------------------------------------------ */
/* Perf (2026-12-10, owner: "website hr section fast ho, reload hone
   me data fetch hone me time na lage"): stale-while-revalidate GET
   cache. Every API request costs ~0.6-1.4 s of serverless + session
   + Atlas latency even warm, so re-fetching on every section switch
   and every reload made the whole site feel slow. Now:
   - a section already visited renders INSTANTLY from cache;
   - entries younger than FRESH_MS are served as-is, older ones are
     served instantly too and revalidated in the background (a
     'rollsync-cache-updated' event fires when fresh data differs,
     and the next render/navigation shows it);
   - the cache persists in sessionStorage, so a page RELOAD renders
     the shell + last data immediately, then revalidates;
   - identical in-flight GETs are deduped to one request;
   - ANY mutation (POST/PUT/DELETE) clears the whole cache, so
     create/edit/delete/mark-attendance always reflects at once;
   - entries are scoped to the session token, cleared on logout /
     session expiry, and large/sensitive payloads (change history,
     exports) are never persisted. Staleness bound: FRESH_MS plus
     one background revalidation; attendance marked in this browser
     is never stale (mutation clears), marked elsewhere appears
     within ~10 s or on the next navigation. */
const CACHE_STORE_KEY = 'rollsync_get_cache_v1';
const FRESH_MS = 10000;
/* dynamic-qr: rotating tokens + live counts must never come from cache. */
const NO_CACHE = /^\/api\/(auth\/|audit|exports|admin\/storage|admin\/demo-data|dynamic-qr|digital-attendance)/;
let getCache = null; // Map key -> { at, data }
const inflight = new Map();
function cacheScope() {
  const sess = storedSession();
  if (!sess || !sess.type) return 'anon';
  /* Scope by identity (web sessions have no stored token). */
  const rec = sess.admin || sess.teacher || sess.student || {};
  const id = rec.loginId || rec.teacherId || rec.collegeRoll || rec.id || '';
  let h = 0;
  const t = `${sess.type}:${id}`;
  for (let i = 0; i < t.length; i++) h = ((h << 5) - h + t.charCodeAt(i)) | 0;
  return `s${h}`;
}
function loadCache() {
  if (getCache) return getCache;
  getCache = new Map();
  try {
    const raw = sessionStorage.getItem(CACHE_STORE_KEY);
    if (raw) Object.entries(JSON.parse(raw)).forEach(([k, v]) => { if (v && v.data) getCache.set(k, v); });
  } catch { /* cache is best-effort */ }
  return getCache;
}
function persistCache() {
  try {
    const out = {};
    loadCache().forEach((v, k) => {
      const json = JSON.stringify(v);
      if (json.length < 60000) out[k] = v;
    });
    sessionStorage.setItem(CACHE_STORE_KEY, JSON.stringify(out));
  } catch { /* quota/private mode — memory cache still works */ }
}
export function clearApiCache() {
  getCache = new Map();
  inflight.clear();
  try { sessionStorage.removeItem(CACHE_STORE_KEY); } catch { /* ignore */ }
}
function peekCache(path) {
  const hit = loadCache().get(`${cacheScope()} ${path}`);
  return hit ? hit.data : null;
}

/* One silent retry for a session 401 on ANY api call while a session
   exists. On serverless, an instance holding a stale copy of the data
   can reject a perfectly valid token (the middleware already re-reads
   the stored document once on a miss; this retry covers the session
   write landing between the two attempts, e.g. just after login — in
   that case we first wait ~800 ms to let the write settle). A 401 from
   the auth middleware means the request never reached the handler, so
   retrying even a POST cannot duplicate a side effect. If the retry
   also fails, the session is expired (see expireSession) and the
   original error propagates. Auth endpoints themselves are excluded:
   their 401s are credential errors, shown on the login form. */
async function withSessionRetry(path, doFetch) {
  let res = await doFetch();
  if (res.status !== 401 || path.startsWith('/api/auth/')) return res;
  const s = storedSession();
  if (!s || (!s.token && isAppClient())) return res;
  const peek = await res.clone().json().catch(() => ({}));
  if (!SESSION_ERROR.test(String(peek.error || ''))) return res;
  const freshLogin = s.loginAt && (Date.now() - s.loginAt) < 10000;
  if (freshLogin) await new Promise((r) => setTimeout(r, 800));
  res = await doFetch();
  if (res.status === 401) {
    const again = await res.clone().json().catch(() => ({}));
    if (SESSION_ERROR.test(String(again.error || ''))) expireSession();
  }
  return res;
}

/* Final gap analysis 2026-12-14: no fetch timeout meant a hung
   request left buttons spinning forever. 25 s for API calls, 60 s
   for file downloads; abort surfaces as a clear retryable error. */
async function fetchWithTimeout(path, options = {}, ms = 25000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(path, { credentials: 'same-origin', ...options, signal: ctrl.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') { const e = new Error('Network is slow — the request timed out and the result is not confirmed yet. Do not submit repeatedly; the app will check the server status first.'); e.code = 'NETWORK_TIMEOUT'; throw e; }
    const e = new Error('No internet connection — the result is not confirmed yet. Reconnect; the app will check the server status before any retry.'); e.code = 'NETWORK_OFFLINE'; throw e;
  } finally { clearTimeout(timer); }
}

async function rawCall(path, options = {}) {
  try { window.dispatchEvent(new Event('rollsync-api-start')); } catch { /* ignore */ }
  try {
  const doFetch = () => fetchWithTimeout(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) },
  });
  const res = await withSessionRetry(path, doFetch);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || (res.status >= 500
      ? 'Something failed on the server and nothing was saved. Wait a few seconds and try again; if it keeps happening, tell the Super Admin.'
      : `Request could not be completed (${res.status}). Refresh the page and try again.`));
    err.status = res.status; // callers may branch on the status
    err.code = data.code || null; // e.g. WORKLOAD_WARNING (Phase 10C)
    err.data = data; // full error body (e.g. mfaRequired on admin login, DP-B)
    throw err;
  }
  return data;
  } finally {
    try { window.dispatchEvent(new Event('rollsync-api-end')); } catch { /* ignore */ }
  }
}

function fetchAndCache(path, key) {
  if (inflight.has(key)) return inflight.get(key);
  const promise = rawCall(path).then((data) => {
    const prev = loadCache().get(key);
    loadCache().set(key, { at: Date.now(), data });
    persistCache();
    if (!prev || JSON.stringify(prev.data) !== JSON.stringify(data)) {
      try { window.dispatchEvent(new CustomEvent('rollsync-cache-updated', { detail: { path } })); } catch { /* ignore */ }
    }
    return data;
  }).finally(() => { inflight.delete(key); });
  inflight.set(key, promise);
  return promise;
}

async function call(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    const data = await rawCall(path, options);
    clearApiCache(); // mutation: nothing cached may survive it
    return data;
  }
  if (NO_CACHE.test(path)) return rawCall(path, options);
  const key = `${cacheScope()} ${path}`;
  const hit = loadCache().get(key);
  if (hit) {
    if (Date.now() - hit.at > FRESH_MS) fetchAndCache(path, key).catch(() => {});
    return hit.data;
  }
  return fetchAndCache(path, key);
}

/* Authenticated file download (server-side exports). Returns the blob
   and the filename the server chose. */
async function download(path) {
  const doFetch = () => fetchWithTimeout(path, { headers: { ...authHeaders() } }, 60000);
  const res = await withSessionRetry(path, doFetch);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Download failed (${res.status})`);
  }
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename="([^"]+)"/.exec(cd);
  return { blob, filename: m ? m[1] : 'rollsync-export' };
}

/* Authenticated download whose parameters travel in a POST body
   (e.g. the CSV import error report, whose rows are the payload). */
async function downloadPost(path, body) {
  clearApiCache();
  const doFetch = () => fetchWithTimeout(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body || {}),
  }, 60000);
  const res = await withSessionRetry(path, doFetch);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Download failed (${res.status})`);
  }
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename="([^"]+)"/.exec(cd);
  return { blob, filename: m ? m[1] : 'rollsync-export' };
}

export const api = {
  get: (path) => call(path),
  /* Synchronous cache read (reload/instant render + cache-updated
     event handling); null when nothing is cached for this session. */
  peek: (path) => peekCache(path),
  clearCache: clearApiCache,
  post: (path, body, headers) => call(path, { method: 'POST', body: JSON.stringify(body || {}), headers }),
  put: (path, body) => call(path, { method: 'PUT', body: JSON.stringify(body || {}) }),
  del: (path, body) => call(path, { method: 'DELETE', body: JSON.stringify(body || {}) }),
  download,
  downloadPost,
};

export const DEPARTMENTS = [
  'Information Technology',
  'Computer Science',
  'Software Engineering',
  'English',
  'Mathematics',
];

/* Owner 2026-12-19: compact tables show the department short form
   (IT / CS / SE); full names stay in profiles, forms and tooltips.
   Mapping is case-insensitive; unknown departments fall back to
   their initials so a new department never breaks a table. */
const DEPARTMENT_SHORT = {
  'information technology': 'IT',
  'computer science': 'CS',
  'software engineering': 'SE',
  english: 'English',
  mathematics: 'Maths',
  maths: 'Maths',
  commerce: 'Commerce',
  'business administration': 'BBA',
  physics: 'Physics',
  chemistry: 'Chemistry',
  biology: 'Biology',
  urdu: 'Urdu',
  islamiyat: 'Islamiyat',
  'islamic studies': 'Islamiyat',
  economics: 'Economics',
  statistics: 'Stats',
  psychology: 'Psychology',
  education: 'Education',
};
export function departmentShort(name) {
  const raw = String(name || '').trim();
  if (!raw) return '—';
  const hit = DEPARTMENT_SHORT[raw.toLowerCase()];
  if (hit) return hit;
  if (/^[A-Z]{2,5}$/.test(raw)) return raw;
  const words = raw.split(/\s+/).filter((w) => !/^(of|and|the|&)$/i.test(w));
  if (words.length >= 2) return words.map((w) => w[0].toUpperCase()).join('');
  return raw;
}

export const SESSIONS = ['2020-2024', '2021-2025', '2022-2026', '2023-2027', '2024-2028', '2025-2029', '2026-2030', '2027-2031', '2028-2032'];
export const SHIFTS = ['Morning', 'Evening'];

/* Degree programmes (dropdown on the student form, shown on the ID card —
   like the real college card, which shows e.g. "BS-IT"). "Other" in the
   dropdown lets staff type any other programme (e.g. an ADP variant). */
export const PROGRAMS = [
  'BS-IT', 'BS-CS', 'BS-SE', 'ADP-IT', 'ADP-CS', 'ADP Commerce',
  'BS English', 'BS Mathematics', 'BBA',
];
export const DEFAULT_PROGRAM = 'BS-IT';

// Standard leave reasons (dropdown on the leave form) and semesters.
export const LEAVE_REASONS = [
  'Fever / Illness',
  'Medical Appointment',
  'Family Function',
  'Family Emergency',
  'Personal Work',
  'Other',
];
export const SEMESTERS = [
  '1st Semester', '2nd Semester', '3rd Semester', '4th Semester',
  '5th Semester', '6th Semester', '7th Semester', '8th Semester',
];
/* Student record semester values (short form, stored on the student). */
export const SEMESTER_VALUES = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];

/* Phase 3 (GAP-016): dropdown option lists come from the
   database-managed academic structure (data.academic, delivered by
   /api/bootstrap and /api/academic) — the Super Admin's records are
   what the forms read. The constants above remain only as a fallback
   for a bootstrap that predates the records; the records themselves
   were seeded from these constants + the data's values, so nothing
   selectable is lost. Returns ACTIVE record names per kind. */
export function academicLists(data) {
  const a = (data && data.academic) || null;
  const names = (arr) => (Array.isArray(arr) ? arr.filter((r) => r && r.active !== false).map((r) => r.name).filter(Boolean) : []);
  const departments = names(a && a.departments);
  const programmes = names(a && a.programmes);
  const sessions = names(a && a.sessions);
  const semesters = names(a && a.semesters);
  /* Phase 10A: shifts are managed records now — every shift
     dropdown reads them (the SHIFTS constant is only the fallback
     for a bootstrap that predates the records). Groups/rooms/
     period templates are returned as full active records because
     forms need their scope/period details, not just names. */
  const shifts = names(a && a.shifts);
  const activeRecs = (arr) => (Array.isArray(arr) ? arr.filter((r) => r && r.active !== false) : []);
  return {
    departments: departments.length ? departments : DEPARTMENTS,
    programmes: programmes.length ? programmes : PROGRAMS,
    sessions: sessions.length ? sessions : SESSIONS,
    semesters: semesters.length ? semesters : SEMESTER_VALUES,
    shifts: shifts.length ? shifts : SHIFTS,
    groups: activeRecs(a && a.groups),
    rooms: activeRecs(a && a.rooms),
    periodTemplates: activeRecs(a && a.periodTemplates),
  };
}

/* Phase 10A: class groups that fit a student's class scope — a
   group matches when every dimension it defines equals the scope
   (a department-only group fits every class in that department). */
export function groupsForScope(data, { department, program, programme, session, semester, shift } = {}) {
  const prog = programme || program || '';
  const eq = (gv, sv) => !gv || !sv || String(gv).trim().toLowerCase() === String(sv).trim().toLowerCase();
  return academicLists(data).groups.filter((g) =>
    eq(g.department, department) && eq(g.programme, prog) && eq(g.session, session) &&
    eq(g.semester, semester) && eq(g.shift, shift));
}

/* Phase 6 (owner item): cascading academic selectors. Choosing a
   department filters the programme list; choosing a programme limits
   the semester list (BS-* and others → 1st–8th, ADP-* → 1st–4th).
   The server enforces the same rules (server/src/index.js
   cascadeError) — these helpers only keep the UI honest. When the
   bootstrap carries no programme records, everything stays selectable
   (fallback constants).
   Phase 7 (C23, owner-reported defect): the filter is STRICT — a
   programme record whose department is null/empty/unassigned appears
   in NO department's list (the old "unassigned = belongs to every
   department" fallback was wrong). Unassigned programmes remain
   visible only in Departments and Classes, where the Admin can assign
   them a department. */
export function programmesForDepartment(data, department) {
  const a = (data && data.academic) || null;
  const recs = Array.isArray(a && a.programmes) ? a.programmes.filter((r) => r && r.active !== false) : [];
  if (!recs.length) return academicLists(data).programmes;
  const d = String(department || '').trim().toLowerCase();
  if (!d) return [];
  return recs
    .filter((r) => String(r.department || '').trim() && String(r.department).trim().toLowerCase() === d)
    .map((r) => r.name)
    .filter(Boolean);
}
export function semesterMaxForProgramme(programme) {
  return /^ADP/i.test(String(programme || '').trim()) ? 4 : 8;
}
export function semestersForProgramme(semesterList, programme) {
  const max = semesterMaxForProgramme(programme);
  return (semesterList || []).filter((s) => {
    const i = SEMESTER_VALUES.indexOf(s);
    return i < 0 || i + 1 <= max;
  });
}
/* After a programme change, a semester beyond the programme's range
   resets to that programme's last semester. */
export function fixSemesterFor(programme, semester) {
  const max = semesterMaxForProgramme(programme);
  const i = SEMESTER_VALUES.indexOf(semester);
  return i >= 0 && i + 1 > max ? SEMESTER_VALUES[max - 1] : semester;
}

/* QR RULE (owner approved 2026-12-12): versioned QR payload
   RS1.<CollegeRoll>.<cardVersion>.<secretToken>, issued by the server
   (s.qrPayload). No name, GC roll or phone. Reissue rotates the
   token, so old cards/screenshots stop scanning. */
export function qrTextForStudent(s) {
  return String(s.qrPayload || '');
}

export function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* Real push (FCM): native APK exposes RollSyncApp.getPushToken().
   Register it against the logged-in actor; retry a few times
   because Firebase may deliver the token after first paint. */
let pushRegisteredFor = null;
export function registerPushToken(force = false) {
  if (force) pushRegisteredFor = null;
  try {
    if (!isAppClient()) return;
    const bridge = window.RollSyncApp;
    if (!bridge || typeof bridge.getPushToken !== 'function') return;
    const sess = storedSession();
    if (!sess || !sess.token) return;
    let tries = 0;
    const attempt = () => {
      tries += 1;
      let token = '';
      try { token = bridge.getPushToken() || ''; } catch { token = ''; }
      if (token && pushRegisteredFor !== token) {
        pushRegisteredFor = token;
        api.post('/api/push/register', { token, app: appKind() }).catch(() => { pushRegisteredFor = null; });
      } else if (!token && tries < 24) {
        setTimeout(attempt, 5000);
      }
    };
    attempt();
  } catch { /* push is best-effort */ }
}
