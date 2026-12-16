'use strict';

/**
 * Data layer for RollSync.
 *
 * Default: in-memory store seeded with demo data (works out of the box).
 * If MONGO_URI is set: connects to MongoDB Atlas, loads the stored database
 * (seeding it on first run) and persists every change back, so data survives
 * restarts. Any Mongo failure falls back to in-memory mode automatically.
 */

const crypto = require('crypto');
const { buildSeed, seedAcademic, seedPeriodTemplates, PERIOD_TEMPLATE_SEEDS, inferProgrammeDepartment, DEFAULT_DESIGNATIONS } = require('./seed');
const { demoLoginsEnabled } = require('./demoLogins');
const { isHashed, hashPassword, isValidPasswordInput } = require('./passwords');
const sessions = require('./sessions');
const throttle = require('./throttle');
const records = require('./records');

/* Phase A (item 1): production (MONGO_URI set) + demo logins off
   => seed structure only, never the published demo accounts.
   Demo mode (no MONGO_URI) and the default flag keep today's seed. */
function seedForEnv() {
  return buildSeed({ demoAccounts: !(process.env.MONGO_URI && !demoLoginsEnabled()) });
}

/* Bring older stored data up to the current shape. Returns true when
   anything changed (so the caller can persist the migrated data).
   - exports / settings collections added
   - a legacy `sessions` array is REMOVED: sessions no longer live in
     this document at all (they have their own Mongo collection — see
     sessions.js). Dropping the array invalidates those old tokens;
     their owners simply log in once more.
   - student `program` (older data) and `semester` defaulted
   - any PLAINTEXT admin/teacher password is replaced by its scrypt
     hash — plaintext never survives a load. */
function migrate(data) {
  let changed = false;
  if ('sessions' in data) { delete data.sessions; changed = true; }
  if (!Array.isArray(data.exports)) { data.exports = []; changed = true; }
  if (!data.settings || typeof data.settings !== 'object') { data.settings = { defaulterThreshold: 75 }; changed = true; }
  if (!Number.isFinite(Number(data.settings.defaulterThreshold))) { data.settings.defaulterThreshold = 75; changed = true; }
  /* Phase 5: the two configurable attendance policies. Both default
     to the behaviour the system has always had (Late counts as
     attended; approved leave excluded from denominators), so adding
     the keys changes no number anywhere. */
  if (data.settings.lateCountsAsAttended === undefined) { data.settings.lateCountsAsAttended = true; changed = true; }
  if (data.settings.excludeApprovedLeave === undefined) { data.settings.excludeApprovedLeave = true; changed = true; }
  /* Phase 8: WhatsApp attendance alerts. The master switch defaults
     OFF and no ZapClaw API key exists until the Super Admin saves
     one in Settings — until then WhatsApp sends are skipped and only
     the in-app warnings fire. The key itself is only ever written by
     POST /api/settings; it is never seeded and never sent back to a
     client (settingsView exposes only a "configured" boolean). */
  if (data.settings.whatsappAlertsEnabled === undefined) { data.settings.whatsappAlertsEnabled = false; changed = true; }
  if (!data.settings.whatsappShortageTemplate) { data.settings.whatsappShortageTemplate = 'rollsync_attendance_shortage'; changed = true; }
  if (!data.settings.whatsappWarningTemplate) { data.settings.whatsappWarningTemplate = 'rollsync_attendance_warning'; changed = true; }
  /* Phase 8 (Part 2): admin records gain the HOD fields. The seeded
     root account becomes role 'superadmin' with loginId 'admin'; any
     other pre-existing admin record defaults to 'hod'. Nothing about
     the stored password hash changes, so existing logins keep
     working exactly as before. */
  (data.admins || []).forEach((a) => {
    if (!a.loginId) { a.loginId = a.id; changed = true; }
    if (!a.role) { a.role = a.id === 'admin' ? 'superadmin' : 'hod'; changed = true; }
    if (a.department === undefined) { a.department = ''; changed = true; }
    if (a.active === undefined) { a.active = true; changed = true; }
    if (a.mustChangePassword === undefined) { a.mustChangePassword = false; changed = true; }
    if (a.createdAt === undefined) { a.createdAt = null; changed = true; }
    if (a.lastLogin === undefined) { a.lastLogin = null; changed = true; }
  });
  if (!Array.isArray(data.adminResetRequests)) { data.adminResetRequests = []; changed = true; }
  if (!Number.isFinite(Number(data.counters && data.counters.adminResetRequest))) {
    if (!data.counters) data.counters = {};
    data.counters.adminResetRequest = 0; changed = true;
  }
  /* Phase 5: in-app notifications + student correction requests
     (disputes) live in the main document alongside leaves. */
  if (!Array.isArray(data.notifications)) { data.notifications = []; changed = true; }
  if (!Array.isArray(data.disputes)) { data.disputes = []; changed = true; }
  if (!data.counters) data.counters = {};
  if (!Number.isFinite(Number(data.counters.notification))) { data.counters.notification = 0; changed = true; }
  if (!Number.isFinite(Number(data.counters.dispute))) { data.counters.dispute = 0; changed = true; }
  if (!data.counters) data.counters = {};
  if (!Number.isFinite(Number(data.counters.export))) { data.counters.export = 0; changed = true; }
  /* Phase 4: the timetable (recurring weekly entries) lives in the
     main document; lecture INSTANCES live in the records layer. */
  if (!Array.isArray(data.timetable)) { data.timetable = []; changed = true; }
  if (!Number.isFinite(Number(data.counters.timetable))) { data.counters.timetable = 0; changed = true; }
  /* Phase 7 (G-01): Admin-managed holidays live in the main document. */
  if (!Array.isArray(data.holidays)) { data.holidays = []; changed = true; }
  /* Phase 10B: subject offerings. The document array is the
     demo/rollback copy; in production the records layer migrates it
     into the offerings collection (initRecords below). Starts empty
     — no offering is ever invented by migration. */
  if (!Array.isArray(data.offerings)) { data.offerings = []; changed = true; }
  if (!data.counters) data.counters = {};
  if (!Number.isFinite(Number(data.counters.offering))) {
    data.counters.offering = (data.offerings || []).reduce((m, o) => {
      const n = Number(String(o.id || '').replace('OFF-', ''));
      return Number.isFinite(n) && n > m ? n : m;
    }, 0);
    changed = true;
  }
  if (!Number.isFinite(Number(data.counters.holiday))) { data.counters.holiday = 0; changed = true; }
  /* Phase 10C: teaching assignments. Same demo/rollback document
     array + collection migration pattern as offerings. */
  if (!Array.isArray(data.teachingAssignments)) { data.teachingAssignments = []; changed = true; }
  if (!Number.isFinite(Number(data.counters.teachingAssignment))) {
    data.counters.teachingAssignment = (data.teachingAssignments || []).reduce((m, a) => {
      const n = Number(String(a.id || '').replace('TA-', ''));
      return Number.isFinite(n) && n > m ? n : m;
    }, 0);
    changed = true;
  }
  /* Phase 10D+: teacher attendance (HOD marks teachers). Document
     array is the demo/rollback copy; production migrates it into
     the teacherattendance collection. Starts empty. */
  if (!Array.isArray(data.teacherAttendance)) { data.teacherAttendance = []; changed = true; }
  if (!Number.isFinite(Number(data.counters.teacherAttendance))) {
    data.counters.teacherAttendance = (data.teacherAttendance || []).reduce((m, a) => {
      const n = Number(String(a.id || '').replace('TATT-', ''));
      return Number.isFinite(n) && n > m ? n : m;
    }, 0);
    changed = true;
  }
  if (!Number.isFinite(Number(data.settings.workloadWarningAssignments))) {
    data.settings.workloadWarningAssignments = 6; changed = true;
  }
  /* University platform: the configurable designation list. A
     missing/empty/invalid stored value gains the defaults; a stored
     list is only trimmed + de-duplicated (the Admin's own list is
     never fought). Existing teacher.designation values are NOT
     rewritten — legacy values outside the list stay readable and
     editable (validation applies to NEW values only). */
  {
    const raw = data.settings.designations;
    const clean = Array.isArray(raw)
      ? [...new Map(raw.map((v) => String(v || '').trim()).filter(Boolean)
        .map((v) => [v.toLowerCase(), v])).values()]
      : [];
    if (!clean.length) { data.settings.designations = [...DEFAULT_DESIGNATIONS]; changed = true; }
    else if (JSON.stringify(clean) !== JSON.stringify(raw)) { data.settings.designations = clean; changed = true; }
  }
  /* University platform: faculties live in the main document.
     Starts empty — no faculty is invented by migration, and no
     department is attached to one automatically. */
  if (!Array.isArray(data.faculties)) { data.faculties = []; changed = true; }
  if (!data.counters) data.counters = {};
  if (!Number.isFinite(Number(data.counters.faculty))) {
    data.counters.faculty = (data.faculties || []).reduce((m, f) => {
      const n = Number(String((f && f.id) || '').replace('FAC-', ''));
      return Number.isFinite(n) && n > m ? n : m;
    }, 0);
    changed = true;
  }
  if (!Number.isFinite(Number(data.counters.responsibility))) {
    data.counters.responsibility = (data.teachers || []).reduce((m, t) => (
      (Array.isArray(t.responsibilities) ? t.responsibilities : []).reduce((mm, r) => {
        const n = Number(String((r && r.id) || '').replace('RESP-', ''));
        return Number.isFinite(n) && n > mm ? n : mm;
      }, m)), 0);
    changed = true;
  }
  /* Phase 4: lectures that predate the lifecycle gain its fields in
     the document copy too (status Closed — they were held and marked
     under the old flow). The collections get the same treatment from
     records.backfillLectureLifecycle() during init; keeping both in
     step preserves the legacy rollback's view of the data. */
  (data.lectures || []).forEach((l) => {
    const patch = records.lectureLifecycleDefaults(l);
    if (Object.keys(patch).length) { Object.assign(l, patch); changed = true; }
  });
  /* Phase 3 (production-readiness): every student record carries a
     card status (Active/Lost/Deactivated), a card version and a
     unique issuance identifier. Existing cards start Active at
     their recorded version — migration never invents a Lost or
     Deactivated state, and an issuance id is generated once and
     then stable (it is printed on the card outside the QR). */
  const usedIssuanceIds = new Set();
  (data.students || []).forEach((s) => {
    if (s.cardIssuanceId) usedIssuanceIds.add(s.cardIssuanceId);
    (s.cardHistory || []).forEach((h) => { if (h.issuanceId) usedIssuanceIds.add(h.issuanceId); });
  });
  (data.students || []).forEach((s) => {
    if (!s.program) { s.program = 'BS-IT'; changed = true; }
    if (!s.semester) { s.semester = '7th'; changed = true; }
    /* Phase 2 student auth (GAP-001): records predate password login.
       A student with a passwordHash is 'active'; everyone else starts
       'unactivated' and sets a password through the first-time
       activation flow (College Roll + GC Roll proof). Nothing about
       the academic record changes. */
    if (!s.authStatus) { s.authStatus = s.passwordHash ? 'active' : 'unactivated'; changed = true; }
    /* Phase 7: enrollment history (lite) + card issue history exist
       on every student record, legacy ones included (empty until an
       event is recorded — history is never backfilled by guesswork). */
    if (!Array.isArray(s.enrollmentHistory)) { s.enrollmentHistory = []; changed = true; }
    if (!Array.isArray(s.cardHistory)) { s.cardHistory = []; changed = true; }
    /* Phase 10A: optional class group. Existing students stay
       group-less (whole class) — membership is only ever set
       explicitly by the Admin (manual assignment wins over any
       roll-range suggestion, DP-3). */
    if (s.groupId === undefined) { s.groupId = null; changed = true; }
    if (typeof s.groupName !== 'string') { s.groupName = ''; changed = true; }
    if (!Number.isFinite(s.cardVersion) || s.cardVersion < 1) { s.cardVersion = 1; changed = true; }
    if (!['Active', 'Lost', 'Deactivated'].includes(s.cardStatus)) { s.cardStatus = 'Active'; changed = true; }
    if (!s.cardIssuanceId) {
      let id;
      do { id = `CID-${crypto.randomBytes(4).toString('hex').toUpperCase()}`; } while (usedIssuanceIds.has(id));
      usedIssuanceIds.add(id);
      s.cardIssuanceId = id;
      changed = true;
    }
    /* Versioned QR (owner approved 2026-12-12): every current card
       carries a secret token inside its QR payload. Existing students
       are migrated once — their e-card QR updates automatically; old
       printed cards need a reprint. The token rotates on reissue, so
       shared screenshots / old copies stop working. */
    if (!/^[0-9a-f]{24}$/.test(String(s.cardToken || ''))) {
      s.cardToken = crypto.randomBytes(12).toString('hex');
      changed = true;
    }
    /* Backfill issuance-entry status/id truthfully: a superseded
       version reads 'Reissued'; the current version carries the
       current status and issuance id. Dates/actors are never
       invented for legacy entries. */
    (s.cardHistory || []).forEach((h) => {
      if (h.kind !== 'issue' && h.kind !== 'reissue') return;
      if (!h.status) { h.status = (h.version || 1) < s.cardVersion ? 'Reissued' : s.cardStatus; changed = true; }
      if (!h.issuanceId && (h.version || 1) === s.cardVersion) { h.issuanceId = s.cardIssuanceId; changed = true; }
    });
  });
  /* Phase 2 teacher model (GAP-006/GAP-019): assignments, permission
     toggles and an active flag. Existing teachers keep working after
     the cutover: assignments are DERIVED from the lectures they
     already teach; a teacher with no lectures yet receives broad
     coverage of the class scopes that exist among the students, so
     nobody's portal goes empty because of the migration. The Super
     Admin narrows assignments afterwards in Teacher Management. */
  (data.teachers || []).forEach((t) => {
    if (t.active === undefined) { t.active = true; changed = true; }
    /* Phase 7: existing teachers are NOT forced into a password
       change (the live demo teachers keep logging in as before);
       the flag is set only on teacher CREATE and Admin reset. */
    if (t.mustChangePassword === undefined) { t.mustChangePassword = false; changed = true; }
    /* Phase 10A: teacher profile fields + department memberships.
       Memberships seed from the teacher's home department; the
       Admin adds more in Teacher Management. Additive only. */
    for (const f of ['employeeId', 'email', 'phone', 'designation', 'qualification', 'employmentStatus']) {
      if (typeof t[f] !== 'string') { t[f] = ''; changed = true; }
    }
    if (!Array.isArray(t.departmentMemberships)) {
      t.departmentMemberships = t.department ? [t.department] : [];
      changed = true;
    }
    /* University platform: explicit coordinator/advisor
       responsibilities. Existing teachers start with none — a
       designation string alone never grants scoped access. */
    if (!Array.isArray(t.responsibilities)) { t.responsibilities = []; changed = true; }
    if (!t.permissions || typeof t.permissions !== 'object') {
      t.permissions = { canRegisterStudents: true, canImportStudents: true, canReissueCards: true, canApproveLeaves: true, canViewReports: true, canCreateLectures: true, canExportReports: true };
      changed = true;
    } else if (t.permissions.canExportReports === undefined) {
      /* Phase 7: the export toggle starts from the teacher's
         existing reports access — a teacher who could view reports
         keeps exporting exactly as before until the Admin narrows
         it; one who could not view them gains nothing. */
      t.permissions.canExportReports = !!t.permissions.canViewReports;
      changed = true;
    }
    if (t.permissions.canCreateLectures === undefined) {
      /* Phase 4: the ad-hoc ("instant") lecture toggle is new; existing
         teachers keep the ability they have always had — creating a
         lecture by opening a roster — until the Super Admin switches
         it off in Teacher Management. */
      t.permissions.canCreateLectures = true;
      changed = true;
    }
    if (!Array.isArray(t.assignments)) {
      const byScope = new Map();
      (data.lectures || []).filter((l) => l.teacherId === t.teacherId).forEach((l) => {
        const key = `${l.department}|${l.session}|${l.shift}`;
        if (!byScope.has(key)) byScope.set(key, { department: l.department, session: l.session, shift: l.shift, subjects: [] });
        const a = byScope.get(key);
        if (l.subject && !a.subjects.includes(l.subject)) a.subjects.push(l.subject);
      });
      if (byScope.size === 0) {
        (data.students || []).forEach((s) => {
          const key = `${s.department}|${s.session}|${s.shift}`;
          if (!byScope.has(key)) byScope.set(key, { department: s.department, session: s.session, shift: s.shift, subjects: [] });
        });
      }
      t.assignments = [...byScope.values()];
      changed = true;
    }
  });
  [...(data.admins || []), ...(data.teachers || [])].forEach((u) => {
    if (u.password && !isHashed(u.password) && isValidPasswordInput(u.password)) { u.password = hashPassword(u.password); changed = true; }
  });
  /* Phase 3 (GAP-016): the database-managed academic structure is
     seeded/completed from the constants + the values present in the
     data, and subjects gain their managed-record fields. */
  const seeded = seedAcademic(data);
  if (seeded.changed) {
    data.academic = seeded.academic;
    if (!data.counters) data.counters = {};
    data.counters.academic = seeded.counter;
    changed = true;
  }
  /* Phase 7 (S25) — ONE-TIME stamped migration `cascadeStrictV7`.
     The Phase 6 cascade seeding left BS-SE under Computer Science
     and the commerce programmes (BBA, ADP Commerce) with department
     null — and null meant "appears under every department" in the
     selectors (the owner's live Register-form defect). This pass
     runs ONCE: it creates the Commerce department when commerce
     programmes exist and none does, corrects BS-SE to Software
     Engineering (when that department exists), and fills any other
     null programme department by inference. The stamp guarantees it
     never re-applies — afterwards the Super Admin's own Academic
     Structure choices are final and are never fought. */
  if (!data.migrations || typeof data.migrations !== 'object') data.migrations = {};
  if (!data.migrations.cascadeStrictV7) {
    if (data.academic && Array.isArray(data.academic.departments) && Array.isArray(data.academic.programmes)) {
      const deptNames = () => data.academic.departments.map((d) => d.name);
      const hasCommerceProg = data.academic.programmes.some((p) => /commerce|business|bba/i.test(String(p.name || '')));
      if (hasCommerceProg && !deptNames().some((n) => /commerce|business/i.test(String(n)))) {
        if (!data.counters) data.counters = {};
        data.counters.academic = (Number.isFinite(Number(data.counters.academic)) ? Number(data.counters.academic) : 0) + 1;
        data.academic.departments.push({ id: `DEP-${data.counters.academic}`, name: 'Commerce', active: true });
      }
      const names = deptNames();
      for (const rec of data.academic.programmes) {
        if (/[- ]SE$/i.test(String(rec.name || '')) && names.some((n) => String(n).toLowerCase() === 'software engineering')) {
          if (rec.department !== 'Software Engineering') { rec.department = 'Software Engineering'; }
        } else if (rec.department === null || rec.department === undefined) {
          const inferred = inferProgrammeDepartment(rec.name, names);
          if (inferred) rec.department = inferred;
        }
      }
    }
    data.migrations.cascadeStrictV7 = new Date().toISOString();
    changed = true;
  }
  /* University platform: a department may optionally belong to a
     faculty (department.facultyId). Existing departments start
     unattached (null); a stored facultyId is preserved as-is even
     if its faculty was later deactivated — history is not rewritten. */
  ((data.academic && data.academic.departments) || []).forEach((d) => {
    if (d.facultyId === undefined) { d.facultyId = null; changed = true; }
  });
  (data.subjects || []).forEach((x) => {
    if (typeof x.code !== 'string') { x.code = ''; changed = true; }
    if (typeof x.programme !== 'string') { x.programme = ''; changed = true; }
    if (typeof x.semester !== 'string') { x.semester = ''; changed = true; }
    if (typeof x.session !== 'string') { x.session = ''; changed = true; }
    if (typeof x.active !== 'boolean') { x.active = true; changed = true; }
    /* Phase 10A Subject Catalogue: credit/theory/practical hours,
       subject type and programme applicability. The legacy
       `semester` value becomes `typicalSemester` — INFORMATIONAL
       ONLY (owner rule: a subject is not bound to a semester; the
       semester it is taught in belongs to the Subject Offering,
       Phase 10B). Codes/hours are never invented here. */
    for (const f of ['creditHours', 'theoryHours', 'practicalHours']) {
      if (x[f] === undefined) { x[f] = null; changed = true; }
    }
    if (typeof x.subjectType !== 'string' || !x.subjectType) { x.subjectType = 'Theory'; changed = true; }
    if (!Array.isArray(x.programmes)) { x.programmes = x.programme ? [x.programme] : []; changed = true; }
    if (typeof x.typicalSemester !== 'string') { x.typicalSemester = x.semester || ''; changed = true; }
    /* Phase 4 (shared subjects): a catalogue subject may be marked
       shared/common (e.g. THQ) and offered across departments from
       ONE record. Existing subjects start NOT shared — nothing
       about their current applicability changes. */
    if (typeof x.shared !== 'boolean') { x.shared = false; changed = true; }
  });
  /* Phase 5 (leave documents): attachment bytes live in the records
     layer's leavedocuments collection; the document array is the
     demo/rollback copy, exactly like offerings. */
  if (!Array.isArray(data.leaveDocuments)) { data.leaveDocuments = []; changed = true; }
  if (!Number.isFinite(Number(data.counters && data.counters.leaveDocument))) {
    if (!data.counters) data.counters = {};
    data.counters.leaveDocument = 0; changed = true;
  }
  /* Phase 10A — ONE-TIME stamped seeding of the two reference
     period templates (Evening Mon-Thu + Evening Friday, modelled on
     the college paper timetable). The stamp guarantees this never
     re-applies: afterwards the Admin's edits/deactivations of the
     templates are final. Seeded only into an EMPTY template list —
     a dataset that already has templates is left alone. */
  if (!data.migrations || typeof data.migrations !== 'object') data.migrations = {};
  if (!data.migrations.periodTemplatesV10A) {
    if (data.academic && Array.isArray(data.academic.periodTemplates) && data.academic.periodTemplates.length === 0) {
      if (!data.counters) data.counters = {};
      const seeded = seedPeriodTemplates(data.counters.academic);
      data.academic.periodTemplates = seeded.templates;
      data.counters.academic = seeded.counter;
    }
    data.migrations.periodTemplatesV10A = new Date().toISOString();
    changed = true;
  }
  /* Phase 10C owner rule: Morning = 6 lectures, Evening = 3. One-time
     alignment: untouched seeded Evening templates (still carrying the
     old 4-period seed) move to the standard 3 lectures, and the
     Morning templates are added when none exist. Admin-edited
     templates are never overwritten. Period-10 demo/extra timetable
     entries are untouched — they remain scheduled lectures. */
  if (!data.migrations.periodTemplatesV10C) {
    if (data.academic && Array.isArray(data.academic.periodTemplates)) {
      const oldEvening = {
        'Evening — Mon to Thu': [[7, '13:30', '14:20'], [8, '14:20', '15:10'], [9, '15:10', '16:00'], [10, '16:00', '16:50']],
        'Evening — Friday': [[7, '13:20', '14:00'], [8, '14:00', '14:40'], [9, '14:40', '15:20'], [10, '15:20', '16:00']],
      };
      data.academic.periodTemplates.forEach((t) => {
        const old = oldEvening[t.name];
        if (!old) return;
        const cur = (t.periods || []).map((x) => [x.number, x.start, x.end]);
        if (JSON.stringify(cur) === JSON.stringify(old)) {
          const seed = PERIOD_TEMPLATE_SEEDS.find((x) => x.name === t.name);
          if (seed) t.periods = seed.periods.map((x) => ({ ...x }));
        }
      });
      if (!data.counters) data.counters = {};
      PERIOD_TEMPLATE_SEEDS.filter((seed) => seed.shift === 'Morning').forEach((seed) => {
        const exists = data.academic.periodTemplates.some((t) => t.shift === 'Morning' && t.dayType === seed.dayType);
        if (!exists) {
          data.academic.periodTemplates.push({
            id: `TPL-${++data.counters.academic}`, name: seed.name,
            dayType: seed.dayType, shift: seed.shift,
            periods: seed.periods.map((x) => ({ ...x })), active: true,
          });
        }
      });
    }
    data.migrations.periodTemplatesV10C = new Date().toISOString();
    changed = true;
  }
  return changed;
}

let db = null;
let DocModel = null;
let useMongo = false;
let saveTimer = null;
let saveInFlight = null; // promise of the currently running Mongo write, if any
/* Phase 10D stale-instance guard: every main-document write bumps
   data.docVersion. An instance whose loaded copy is OLDER than the
   stored document must never overwrite it (that is exactly how the
   deleted demo dataset resurrected twice: a stale serverless
   instance saved its pre-removal document over the removal). Such a
   write is skipped and the instance reloads the stored document. */
let loadedVersion = 0;
let lastVersionCheckAt = 0;
const versionOf = (d) => (d && Number.isFinite(Number(d.docVersion)) ? Number(d.docVersion) : 0);
let readyPromise = Promise.resolve();

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Phase 3 (DP-1): bind the records layer to this connection and run
   the one-time, idempotent migration of lectures / attendance /
   audit out of the main document into their own collections. The
   embedded arrays are KEPT in the document (stamped via
   `storageMigration`) so the rollback — ROLLSYNC_LEGACY_STORAGE=1,
   see rollsync-audit/BACKUP-RECOVERY.md — can read them again; later
   cold starts skip straight to a count check against the stamp. A
   migration failure never blocks boot: the app keeps serving and a
   later start retries. */
async function initRecords(mongoose) {
  if (process.env.ROLLSYNC_LEGACY_STORAGE === '1') {
    console.log('[RollSync] ROLLSYNC_LEGACY_STORAGE=1 — lectures/attendance/audit stay in the main document.');
    return;
  }
  try {
    records.bindMongo(mongoose);
    /* Perf: the group-index migration + counts verify only need to
       run until the storage stamp exists; afterwards a cold start
       goes straight to serving (backfill below is a targeted
       missing-status query, near-free when nothing is missing). */
    if (!db.storageMigration) await records.ensureLectureGroupIndex(mongoose);
    /* Owner-approved migration 2026-12-16: lecture identity v2 +
       identity/digital unique-index collections. Idempotent; a
       failure logs and retries next boot, never blocks serving. */
    try {
      const mig = await records.ensureLectureIdentityV2(mongoose);
      const synced = await records.syncIdentityAndDigital(mongoose, db);
      if (mig && (mig.backfilled || mig.droppedOldIndex)) console.log(`[RollSync] lecture identity v2 migration: ${JSON.stringify(mig)}`);
      if (synced) console.log(`[RollSync] identity/digital collections synced: ${JSON.stringify(synced)}`);
    } catch (err) {
      console.error('[RollSync] identity v2 migration failed (continuing; will retry):', err.message);
    }
    /* Phase 4: every stored lecture gains the lifecycle fields
       (pre-lifecycle lectures become Closed). Idempotent — after the
       first boot there is nothing left to patch. Runs BEFORE the
       stamp shortcut so even a stamp-matched boot is covered. */
    const backfilled = (db.storageMigration && db.storageMigration.verified)
      ? 0
      : await records.backfillLectureLifecycle();
    if (backfilled) console.log(`[RollSync] lecture lifecycle backfill: ${backfilled} lecture(s) gained lifecycle fields (status Closed).`);
    const stamp = db.storageMigration;
    /* Perf ROOT CAUSE (2026-12-10, owner's 20-30 s Loading video +
       a measured 39 s cold request): the old shortcut only skipped
       migration when collection counts EXACTLY matched the stamp.
       Counts drift with every attendance mark and audit entry, so
       the match essentially never held and EVERY cold start re-ran
       migrateFrom() — 150+ sequential per-lecture Atlas lookups —
       plus verifyAgainst() listing all six collections, before the
       first request could be served. Once a verified stamp exists
       the migration is DONE: new records live in the collections,
       the document arrays are only the rollback copy, and a cold
       start must go straight to serving. (Doc-mode mutations while
       Mongo is unreachable never persist — persist() no-ops — so
       nothing can strand in the document arrays behind the stamp;
       the explicit ROLLSYNC_LEGACY_STORAGE rollback is unaffected.) */
    if (stamp && stamp.verified) return;
    const have = await records.counts();
    if (stamp && stamp.lectures === have.lectures && stamp.attendance === have.attendance && stamp.audit === have.audit && stamp.offerings === have.offerings && stamp.teachingAssignments === have.teachingAssignments && stamp.teacherAttendance === have.teacherAttendance) return;
    const report = await records.migrateFrom(db);
    const verify = await records.verifyAgainst(db);
    db.storageMigration = {
      at: new Date().toISOString(),
      lectures: verify.actual.lectures,
      attendance: verify.actual.attendance,
      audit: verify.actual.audit,
      offerings: verify.actual.offerings,
      teachingAssignments: verify.actual.teachingAssignments,
      teacherAttendance: verify.actual.teacherAttendance,
      report,
      verified: verify.match,
    };
    console.log(`[RollSync] storage migration: ${JSON.stringify(db.storageMigration)}`);
    persist();
  } catch (err) {
    console.error('[RollSync] storage migration failed (continuing; will retry on a later start):', err.message);
  }
}

/* One connect + load attempt. Throws on any failure; init() owns the
   retry policy. */
async function connectAndLoad(uri) {
  const mongoose = require('mongoose');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 6000, connectTimeoutMS: 6000, maxPoolSize: 5 });
  const schema = new mongoose.Schema({ key: String, data: Object }, { strict: false });
  DocModel = mongoose.models.QAttendDB || mongoose.model('QAttendDB', schema);
  const existing = await DocModel.findOne({ key: 'main' }).lean();
  if (existing && existing.data && Array.isArray(existing.data.students)) {
    db = existing.data;
    loadedVersion = versionOf(db);
    if (!Array.isArray(db.admins)) db.admins = seedForEnv().admins; // older data has no Super Admin yet
    if (!Array.isArray(db.audit)) db.audit = []; // older data has no audit log yet
    const migrated = migrate(db);
    console.log('[RollSync] MongoDB Atlas connected — data loaded from database.');
    useMongo = true;
    sessions.bindMongo(mongoose); // sessions live in their own collection on this connection
    throttle.bindMongo(mongoose); // login-attempt counters likewise (GAP-002)
    await initRecords(mongoose); // Phase 3 record collections + migration
    if (migrated) { persist(); console.log('[RollSync] Stored data migrated to the current shape (passwords hashed, defaults added).'); }
    return;
  }
  await DocModel.create({ key: 'main', data: db });
  console.log('[RollSync] MongoDB Atlas connected — database seeded.');
  useMongo = true;
  sessions.bindMongo(mongoose);
  throttle.bindMongo(mongoose);
  await initRecords(mongoose);
}

/* Initialise the store. NEVER rejects: every failure is caught here,
   so callers (including the per-request gate in index.js) can safely
   `await store.ready`. The returned promise is also published as
   `store.ready` synchronously, before the first await inside, so the
   serverless entry — which exports the app without awaiting anything —
   can gate every request on it.
   With MONGO_URI set, the connect + load is retried up to 3 attempts
   (~1.5 s apart) before the main document settles into demo mode: a
   single transient Atlas hiccup on a cold instance must not strand
   that instance on the seed document. Sessions are told Mongo is
   expected the moment the URI is seen — from then on they refuse
   their in-memory fallback entirely (see sessions.js), because a
   token written to one instance's private memory is exactly the
   stranded-token failure this gate + retry exist to prevent. */
function init() {
  const p = (async () => {
    db = seedForEnv();
    const uri = process.env.MONGO_URI;
    if (!uri) {
      sessions.setMongoExpected(false);
      throttle.setMongoExpected(false);
      console.log('[RollSync] MONGO_URI not set — DEMO mode (in-memory seed data).');
      return;
    }
    sessions.setMongoExpected(true);
    throttle.setMongoExpected(true);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await connectAndLoad(uri);
        return;
      } catch (err) {
        console.warn(`[RollSync] MongoDB connect/load attempt ${attempt}/3 failed (${err.message}).`);
        if (attempt < 3) await delay(1500);
      }
    }
    db = seedForEnv();
    DocModel = null;
    useMongo = false;
    console.warn('[RollSync] MongoDB unavailable after 3 attempts — DEMO mode (in-memory) for the main document.');
  })();
  readyPromise = p;
  return p;
}

/* One full-document write to Mongo. Never rejects — a failed write is
   logged and the in-memory document stays authoritative for this
   instance (the next persist retries with the full document anyway). */
async function writeNow() {
  try {
    const existing = await DocModel.findOne({ key: 'main' }).lean();
    const storedVersion = existing && existing.data ? versionOf(existing.data) : 0;
    if (existing && existing.data && storedVersion > loadedVersion) {
      console.warn(`[RollSync] stale instance write refused (stored docVersion ${storedVersion} > loaded ${loadedVersion}); reloading stored document instead of overwriting it.`);
      db = existing.data;
      loadedVersion = storedVersion;
      if (!Array.isArray(db.admins)) db.admins = seedForEnv().admins;
      if (!Array.isArray(db.audit)) db.audit = [];
      migrate(db);
      return { ok: false, stale: true };
    }
    db.docVersion = loadedVersion + 1;
    const conditional = existing && existing.data && existing.data.docVersion !== undefined;
    const r = await DocModel.updateOne(
      conditional ? { key: 'main', 'data.docVersion': storedVersion } : { key: 'main' },
      { data: db }, { upsert: true });
    if (r && r.matchedCount === 0 && existing) {
      /* Another instance wrote between our read and write. */
      console.warn('[RollSync] concurrent main-document write detected; reloading stored document.');
      const fresh = await DocModel.findOne({ key: 'main' }).lean();
      if (fresh && fresh.data) { db = fresh.data; loadedVersion = versionOf(db); migrate(db); }
      return { ok: false, stale: true };
    }
    loadedVersion = db.docVersion;
    return { ok: true };
  } catch (err) {
    console.warn('[RollSync] Mongo persist failed: ' + err.message);
    return { ok: false, error: err.message };
  }
}

/* Ordinary data writes (attendance, leaves, …) are debounced: a burst of
   changes collapses into one write ~250 ms later. */
function persist() {
  if (!useMongo || !DocModel) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveInFlight = writeNow(); }, 250);
}

/* Flush to Mongo IMMEDIATELY and resolve only once the write has landed.
   Handlers that mutate the main document in ways the response vouches
   for (a password change, a record deletion, the demo reset) await
   this before responding: on serverless (Vercel) the invocation may
   freeze the moment the response is sent, so a merely-scheduled
   debounced write can be lost. Session writes do NOT go through here
   any more — they live in their own collection (see sessions.js). */
async function saveNow() {
  if (!useMongo || !DocModel) return { ok: true, demo: true };
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  // An in-flight debounced write may carry an older snapshot — let it
  // land, then write the CURRENT document and wait for that instead.
  if (saveInFlight) { await saveInFlight; saveInFlight = null; }
  saveInFlight = writeNow();
  const result = await saveInFlight;
  saveInFlight = null;
  return result || { ok: true };
}

/* Cross-instance freshness (final gap analysis 2026-12-14): a warm
   serverless instance otherwise serves its cold-start document
   forever — permission/deactivation changes and forgot-password OTPs
   written by another instance stay invisible, and a stale mutation
   is discarded by writeNow while the handler reports success.
   refreshIfStale() cheaply compares the stored docVersion (throttled
   to one check per 2 s per instance; auth routes force the check)
   and reloads the document when another instance has written.
   Skipped while this instance has an unflushed local save, so local
   changes are never discarded by the swap. Never rejects. */
async function refreshIfStale(force = false) {
  if (!useMongo || !DocModel) return false;
  if (saveTimer || saveInFlight) return false;
  const now = Date.now();
  if (!force && now - lastVersionCheckAt < 2000) return false;
  lastVersionCheckAt = now;
  try {
    const existing = await DocModel.findOne({ key: 'main' }, { 'data.docVersion': 1 }).lean();
    const storedVersion = existing && existing.data ? versionOf(existing.data) : 0;
    if (storedVersion <= loadedVersion) return false;
    return await reload();
  } catch (err) {
    console.warn('[RollSync] freshness check failed: ' + err.message);
    return false;
  }
}

/* Re-read the stored document from Mongo and swap it in as this
   instance's state. NOTE: auth no longer uses this — session tokens
   are validated against the sessions collection (sessions.js), never
   against this document. It remains available for callers/tests that
   want a fresh copy of the main data. A pending local save is flushed
   first so the swap cannot discard changes this instance has not
   persisted yet; when nothing is pending the reload is a pure read
   and cannot clobber a newer document written by another instance.
   Returns true when a document was loaded. */
async function reload() {
  if (!useMongo || !DocModel) return false;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveInFlight = writeNow(); }
  if (saveInFlight) { await saveInFlight; saveInFlight = null; }
  try {
    const existing = await DocModel.findOne({ key: 'main' }).lean();
    if (existing && existing.data && Array.isArray(existing.data.students)) {
      db = existing.data;
      loadedVersion = versionOf(db);
      if (!Array.isArray(db.admins)) db.admins = seedForEnv().admins; // older data has no Super Admin yet
      if (!Array.isArray(db.audit)) db.audit = []; // older data has no audit log yet
      if (migrate(db)) persist();
      return true;
    }
  } catch (err) {
    console.warn('[RollSync] Mongo reload failed: ' + err.message);
  }
  return false;
}

function getDB() {
  return db;
}

/* Super Admin action: wipe everything back to the fresh demo seed. */
function reset() {
  db = seedForEnv();
  db.docVersion = loadedVersion; // next write bumps past the stored version
  persist();
}

/* The records layer reads/writes the document arrays through this
   binding whenever it runs in document mode (demo mode, the legacy
   rollback mode, or before Mongo binds). */
records.bindDocSource({ getDB, persist });

/* `migrate` is exported for the test suite: the migration test loads a
   legacy (pre-auth, plaintext-password) document through the exact same
   function init() applies to stored data. `_replaceDB` lets tests swap
   the active document; production code never calls it.
   `_setPersistenceForTest` lets the session-durability test stand in a
   fake document model (with real snapshot semantics) for MongoDB, so
   the login-flush / cross-instance race can be exercised without a live
   database; production code never calls it either. */
module.exports = {
  /* The promise of the current init() run. index.js gates EVERY
     request on it: a serverless instance must never serve a request
     (above all a login) while its connect/load is still in flight.
     The setter exists so tests can stand in a delayed init. */
  get ready() { return readyPromise; },
  set ready(p) { readyPromise = p; },
  /* 'mongo' vs 'demo' for the main document — surfaced on /api/health
     so production can be verified with a single curl. */
  useMongo: () => useMongo,
  init, getDB, persist, saveNow, reload, refreshIfStale, reset, migrate,
  _replaceDB: (data) => { db = data; },
  _setPersistenceForTest: (model) => {
    if (model) { DocModel = model; useMongo = true; } else { DocModel = null; useMongo = false; }
  },
};
