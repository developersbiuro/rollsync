'use strict';

const { hashPassword } = require('./passwords');

/**
 * Seed data for RollSync demo mode.
 *
 * Attendance model: LECTURE-WISE.
 * A class scope = Department + Session + Shift.
 * Each lecture = one Subject + the Teacher who teaches it, on one date.
 * Teachers are ASSIGNED to class scopes (Phase 2, GAP-006): Prof. Ayesha
 * Khan (T-101) is assigned across IT / CS / SE scopes, Morning and
 * Evening — her seed assignments below are derived from these plans.
 */

const DEPARTMENTS = [
  'Information Technology',
  'Computer Science',
  'Software Engineering',
  'English',
  'Mathematics',
];

/* Phase 3 (GAP-016): the academic-structure defaults. These mirror the
   client dropdown constants (client/src/api.js) and are used to SEED
   the database-managed records — from the moment the records exist,
   the records (not these constants) are what the forms read. */
const PROGRAMS = [
  'BS-IT', 'BS-CS', 'BS-SE', 'ADP-IT', 'ADP-CS', 'ADP Commerce',
  'BS English', 'BS Mathematics', 'BBA',
];
const SESSIONS_LIST = ['2020-2024', '2021-2025', '2022-2026', '2023-2027', '2024-2028', '2025-2029', '2026-2030', '2027-2031', '2028-2032'];
const SEMESTER_VALUES_LIST = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];
/* Phase 10A (Foundations): shifts become database-managed records
   (seeded Morning/Evening + every shift value already present in the
   data, so existing name-string references keep working), and the
   college's paper timetable becomes two EDITABLE period-template
   records — configuration data the Admin can change in Academic
   Structure, never hardcoded logic. The timings mirror the owner's
   reference timetable (Govt. Graduate College Samanabad, Evening:
   periods 7-10; Friday periods are shorter and start earlier). */
const SHIFTS_LIST = ['Morning', 'Evening'];
/* University platform: the configurable teacher-designation list.
   This is only the DEFAULT — the live list lives in
   settings.designations and the Admin/HOD edits it in Settings.
   A designation is a label only: it grants no access by itself
   (coordinator/advisor scope comes from teacher.responsibilities,
   assigned explicitly by Admin/HOD). */
const DEFAULT_DESIGNATIONS = [
  'Professor', 'Associate Professor', 'Assistant Professor', 'Lecturer',
  'Visiting Lecturer', 'Lab Instructor', 'Teaching Assistant',
  'Research Supervisor', 'Course Coordinator', 'Program Coordinator',
  'Academic Advisor',
];
/* Owner rule (2026-12-10): Morning = 6 lectures, Evening = 3
   lectures. Evening keeps the date sheet's period numbering/times
   for its 3 standard lectures (Period 7-9); the sheet's Period-10
   column remains possible as scheduled demo/extra entries, it is
   just not part of the standard Evening template. Morning times
   are the standard 50-minute college periods (40 on Friday) and
   every template stays Admin-editable. */
const PERIOD_TEMPLATE_SEEDS = [
  {
    name: 'Morning — Mon to Thu', dayType: 'standard', shift: 'Morning',
    periods: [
      { number: 1, start: '08:00', end: '08:50' },
      { number: 2, start: '08:50', end: '09:40' },
      { number: 3, start: '09:40', end: '10:30' },
      { number: 4, start: '10:30', end: '11:20' },
      { number: 5, start: '11:20', end: '12:10' },
      { number: 6, start: '12:10', end: '13:00' },
    ],
  },
  {
    name: 'Morning — Friday', dayType: 'friday', shift: 'Morning',
    periods: [
      { number: 1, start: '08:00', end: '08:40' },
      { number: 2, start: '08:40', end: '09:20' },
      { number: 3, start: '09:20', end: '10:00' },
      { number: 4, start: '10:00', end: '10:40' },
      { number: 5, start: '10:40', end: '11:20' },
      { number: 6, start: '11:20', end: '12:00' },
    ],
  },
  {
    name: 'Evening — Mon to Thu', dayType: 'standard', shift: 'Evening',
    periods: [
      { number: 7, start: '13:30', end: '14:20' },
      { number: 8, start: '14:20', end: '15:10' },
      { number: 9, start: '15:10', end: '16:00' },
    ],
  },
  {
    name: 'Evening — Friday', dayType: 'friday', shift: 'Evening',
    periods: [
      { number: 7, start: '13:20', end: '14:00' },
      { number: 8, start: '14:00', end: '14:40' },
      { number: 9, start: '14:40', end: '15:20' },
    ],
  },
];
/* Build the seeded period templates with ids continuing the shared
   academic counter. Returns { templates, counter }. */
function seedPeriodTemplates(counter) {
  let c = Number.isFinite(Number(counter)) ? Number(counter) : 0;
  const templates = PERIOD_TEMPLATE_SEEDS.map((t) => ({
    id: `TPL-${++c}`, name: t.name, dayType: t.dayType, shift: t.shift,
    periods: t.periods.map((x) => ({ ...x })), active: true,
  }));
  return { templates, counter: c };
}

/* Phase 6 (owner item): which department a programme belongs to,
   inferred from its name and matched against the departments that
   actually exist in the data. BS-IT/ADP-IT → Information Technology;
   BS-CS/BS-SE/ADP-CS → Computer Science; BS English → English;
   BS Mathematics → Mathematics; commerce/business programmes → a
   Commerce/Business department IF one exists. Anything that cannot
   be placed returns null: an unassigned programme appears under
   every department until the Super Admin assigns it in Academic
   Structure. The Admin's own setting always wins — this inference
   only fills records that carry no department yet. */
function inferProgrammeDepartment(name, departmentNames) {
  const n = String(name || '').trim();
  const depts = (departmentNames || []).map((d) => String(d));
  const pick = (...cands) => depts.find((d) => cands.some((c) => d.toLowerCase() === c.toLowerCase())) || null;
  if (/[- ]IT$/i.test(n) || /^IT$/i.test(n)) return pick('Information Technology');
  /* Phase 7 (S25, owner defect): BS-SE belongs to Software
     Engineering when that department exists — it was wrongly folded
     into Computer Science, and commerce programmes were left with
     department null, which made them appear under EVERY department
     in the cascading selectors. */
  if (/[- ]SE$/i.test(n)) {
    /* Candidate order matters here (pick() scans departments in
       list order, and Computer Science precedes Software
       Engineering) — try Software Engineering FIRST. */
    return pick('Software Engineering') || pick('Computer Science');
  }
  if (/[- ]CS$/i.test(n)) return pick('Computer Science');
  if (/english/i.test(n)) return pick('English');
  if (/math/i.test(n)) return pick('Mathematics');
  if (/commerce|business|bba/i.test(n)) {
    return depts.find((d) => /commerce/i.test(d)) || depts.find((d) => /business/i.test(d)) || pick('Commerce');
  }
  return null;
}

/* Build (or complete) the database-managed academic structure for a
   dataset: one { id, name, active } record per value, seeded from the
   constants UNION every value actually present in the data, so
   nothing that is selectable today ever disappears. Used by
   buildSeed() for fresh data and by store.migrate() for stored data.
   Returns { academic, counter, changed }. */
function seedAcademic(data) {
  const academic = (data.academic && typeof data.academic === 'object') ? data.academic : {};
  /* A3: the built-in DEFAULT lists are seeded only on first/empty
     data, under a stamp. Once a dataset has academic records (or the
     stamp), a default the Admin deleted must never resurrect on the
     next migrate/boot. Values actually in use still gain records. */
  if (!data.migrations || typeof data.migrations !== 'object') data.migrations = {};
  const hasAcademicRecords = ['departments', 'programmes', 'sessions', 'semesters', 'shifts', 'rooms']
    .some((k) => Array.isArray(academic[k]) && academic[k].length > 0);
  const includeDefaults = !data.migrations.academicDefaultsSeeded && !hasAcademicRecords;
  const defaults = (list) => (includeDefaults ? list : []);
  let counter = Number.isFinite(Number(data.counters && data.counters.academic)) ? Number(data.counters.academic) : 0;
  let changed = false;
  const kinds = [
    ['departments', 'DEP', [...defaults(DEPARTMENTS),
      ...(data.students || []).map((x) => x.department),
      ...(data.teachers || []).map((x) => x.department),
      ...(data.subjects || []).map((x) => x.department)]],
    ['programmes', 'PRG', [...defaults(PROGRAMS),
      ...(data.students || []).map((x) => x.program)]],
    ['sessions', 'SES', [...defaults(SESSIONS_LIST),
      ...(data.students || []).map((x) => x.session),
      ...(data.teachers || []).flatMap((t) => (t.assignments || []).map((a) => a.session))]],
    ['semesters', 'SEM', [...defaults(SEMESTER_VALUES_LIST),
      ...(data.students || []).map((x) => x.semester)]],
    /* Phase 10A: shifts seeded from the defaults UNION every shift
       value already in use (students, teachers, teacher assignment
       scopes, timetable entries) — an existing 'Evening' string on a
       record always resolves to a real shift record. */
    ['shifts', 'SHF', [...defaults(SHIFTS_LIST),
      ...(data.students || []).map((x) => x.shift),
      ...(data.teachers || []).map((x) => x.shift),
      ...(data.teachers || []).flatMap((t) => (t.assignments || []).map((a) => a.shift)),
      ...(data.timetable || []).map((x) => x.shift)]],
    /* Phase 10A (DP-7): rooms are a lightweight managed entity
       (name + type), seeded from the free-text room values already
       on timetable entries so nothing selectable disappears. */
    ['rooms', 'ROM', [...(data.timetable || []).map((x) => x.room)]],
  ];
  const departmentNames = [...new Set(kinds[0][2].map((v) => String(v == null ? '' : v).trim()).filter(Boolean))];
  /* Phase 7 (S25): if any programme is a commerce/business one and
     no Commerce/Business department exists, the 'Commerce'
     department is created (as a normal active academic record) so
     those programmes have a real home instead of department null. */
  const programmeNames = [...new Set(kinds[1][2].map((v) => String(v == null ? '' : v).trim()).filter(Boolean))];
  if (programmeNames.some((n) => /commerce|business|bba/i.test(n)) && !departmentNames.some((n) => /commerce|business/i.test(n))) {
    kinds[0][2].push('Commerce');
    departmentNames.push('Commerce');
  }
  for (const [kind, prefix, values] of kinds) {
    if (!Array.isArray(academic[kind])) { academic[kind] = []; changed = true; }
    const have = new Set(academic[kind].map((r) => String(r.name || '').toLowerCase()));
    for (const v of values) {
      const name = String(v == null ? '' : v).trim();
      if (!name || have.has(name.toLowerCase())) continue;
      have.add(name.toLowerCase());
      const rec = { id: `${prefix}-${++counter}`, name, active: true };
      if (kind === 'rooms') rec.type = 'Classroom';
      /* Phase 6: programme records carry their department from birth. */
      if (kind === 'programmes') rec.department = inferProgrammeDepartment(name, departmentNames);
      academic[kind].push(rec);
      changed = true;
    }
  }
  /* Phase 6 backfill: programme records created before the department
     field existed gain it here (inference only — a department the
     Admin set, including an explicit null, is never overwritten). */
  for (const rec of academic.programmes || []) {
    if (rec && rec.department === undefined) {
      rec.department = inferProgrammeDepartment(rec.name, departmentNames);
      changed = true;
    }
  }
  /* Phase 10A: class groups and period templates live alongside the
     other academic kinds. They start EMPTY here — groups are created
     by the Admin for real classes, and the two reference period
     templates are seeded once by buildSeed()/store.migrate() under a
     stamp, so an Admin who deactivates them is never fought. */
  if (!Array.isArray(academic.groups)) { academic.groups = []; changed = true; }
  if (!Array.isArray(academic.periodTemplates)) { academic.periodTemplates = []; changed = true; }
  if (!data.migrations.academicDefaultsSeeded) {
    data.migrations.academicDefaultsSeeded = new Date().toISOString();
    changed = true;
  }
  return { academic, counter, changed };
}

function rnd(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

function iso(d) {
  return d.toISOString().slice(0, 10);
}

function buildSeed({ demoAccounts = true } = {}) {
  /* Phase A (item 1): with ENABLE_DEMO_LOGINS=false in production
     (MONGO_URI set), a first-run database is seeded WITHOUT the
     published demo accounts — structure/settings only, no weak
     credential is ever created. Default keeps today's seed. */
  // Super Admin — one college-wide account, not tied to any department/shift.
  // Passwords are stored as scrypt hashes from the start (see passwords.js).
  /* Phase 8 (Part 2): admin accounts are a LIST — the root Super
     Admin plus any HOD (Head of Department) accounts the Super Admin
     creates. Every record carries loginId (= id), role, home
     department, active flag and the mustChangePassword lifecycle;
     the password is a scrypt hash in `password`, as for teachers. */
  const admins = [
    { id: 'admin', loginId: 'admin', name: 'Super Admin', role: 'superadmin', department: '', password: hashPassword('Admin#123'), active: true, mustChangePassword: false, createdAt: new Date().toISOString(), lastLogin: null },
  ];

  const teachers = [
    { id: 'T-101', teacherId: 'T-101', name: 'Prof. Ayesha Khan', department: 'Information Technology', shift: 'Morning', password: hashPassword('Ayesha#101') },
    { id: 'T-102', teacherId: 'T-102', name: 'Bilal Ahmed', department: 'Computer Science', shift: 'Morning', password: hashPassword('Bilal#102') },
    { id: 'T-103', teacherId: 'T-103', name: 'Fatima Noor', department: 'Information Technology', shift: 'Evening', password: hashPassword('Fatima#103') },
  ];

  const subjects = [
    { id: 'SUB-1', name: 'Programming Fundamentals', department: 'Information Technology' },
    { id: 'SUB-2', name: 'Database Systems', department: 'Information Technology' },
    { id: 'SUB-3', name: 'Web Development', department: 'Information Technology' },
    { id: 'SUB-4', name: 'Data Structures', department: 'Computer Science' },
    { id: 'SUB-5', name: 'Operating Systems', department: 'Computer Science' },
    { id: 'SUB-6', name: 'Software Engineering', department: 'Software Engineering' },
    { id: 'SUB-7', name: 'English Composition', department: 'English' },
    { id: 'SUB-8', name: 'Calculus', department: 'Mathematics' },
  ];

  const students = [
    { id: 'ST-1', name: 'Muhammad Abdullah', collegeRoll: '232838', gcRoll: '113536', phone: '0303-6253428', department: 'Information Technology', program: 'BS-IT', session: '2023-2027', shift: 'Evening' },
    { id: 'ST-2', name: 'Ali Raza', collegeRoll: '232839', gcRoll: '113537', phone: '0321-5550132', department: 'Information Technology', program: 'BS-IT', session: '2023-2027', shift: 'Evening' },
    { id: 'ST-3', name: 'Zain Ul Abideen', collegeRoll: '232840', gcRoll: '113538', phone: '0333-5550147', department: 'Information Technology', program: 'BS-IT', session: '2023-2027', shift: 'Evening' },
    { id: 'ST-4', name: 'Usman Tariq', collegeRoll: '232841', gcRoll: '113539', phone: '0300-5550198', department: 'Information Technology', program: 'BS-IT', session: '2023-2027', shift: 'Evening' },
    { id: 'ST-5', name: 'Hassan Javed', collegeRoll: '232842', gcRoll: '113540', phone: '0345-5550110', department: 'Information Technology', program: 'BS-IT', session: '2023-2027', shift: 'Morning' },
    { id: 'ST-6', name: 'Ahmed Nawaz', collegeRoll: '232843', gcRoll: '113541', phone: '0312-5550163', department: 'Information Technology', program: 'BS-IT', session: '2023-2027', shift: 'Morning' },
    { id: 'ST-7', name: 'Areeba Khan', collegeRoll: '232844', gcRoll: '113542', phone: '0322-5550175', department: 'Computer Science', program: 'BS-CS', session: '2022-2026', shift: 'Morning' },
    { id: 'ST-8', name: 'Daniyal Sheikh', collegeRoll: '232845', gcRoll: '113543', phone: '0334-5550129', department: 'Computer Science', program: 'BS-CS', session: '2023-2027', shift: 'Evening' },
  ];

  // Lecture plans per class scope: rotating { subject, teacherId } combos.
  const plans = {
    'Information Technology|2023-2027|Evening': [
      { subject: 'Programming Fundamentals', teacherId: 'T-101' },
      { subject: 'Database Systems', teacherId: 'T-103' },
      { subject: 'Web Development', teacherId: 'T-101' },
      { subject: 'Database Systems', teacherId: 'T-101' },
      { subject: 'Programming Fundamentals', teacherId: 'T-103' },
    ],
    'Information Technology|2023-2027|Morning': [
      { subject: 'Programming Fundamentals', teacherId: 'T-101' },
      { subject: 'Data Structures', teacherId: 'T-102' },
      { subject: 'Web Development', teacherId: 'T-101' },
    ],
    'Computer Science|2022-2026|Morning': [
      { subject: 'Data Structures', teacherId: 'T-102' },
      { subject: 'Programming Fundamentals', teacherId: 'T-101' },
      { subject: 'Operating Systems', teacherId: 'T-102' },
    ],
    'Computer Science|2023-2027|Evening': [
      { subject: 'Web Development', teacherId: 'T-103' },
      { subject: 'Database Systems', teacherId: 'T-103' },
      { subject: 'Software Engineering', teacherId: 'T-101' },
    ],
  };

  students.forEach((s) => {
    s.active = true; s.cardVersion = 1; s.cardStatus = 'Active'; s.cardIssuanceId = `CID-${require('crypto').randomBytes(4).toString('hex').toUpperCase()}`; s.cardToken = require('crypto').randomBytes(12).toString('hex'); /* versioned QR secret token (inside QR, never printed) */ s.semester = '7th';
    /* Phase 7: enrollment + card histories exist from birth (the API
       create path records the first entries; seed records start with
       empty histories rather than invented ones). */
    s.enrollmentHistory = []; s.cardHistory = [];
    /* Phase 10A: optional class group — demo students stay
       group-less (whole class) until the Admin assigns groups. */
    s.groupId = null; s.groupName = '';
    /* Phase 2 student auth (GAP-001): demo students are seeded
       ACTIVATED, with their password set to their GC Roll No. — so the
       published demo login (College Roll + GC Roll number, now entered
       as the password) keeps working unchanged. Real students added
       later start unactivated and set their own password through the
       first-time activation flow. */
    s.passwordHash = hashPassword(s.gcRoll);
    s.authStatus = 'active';
  });

  /* Phase 2 teacher model (GAP-006): each demo teacher's assignments
     are derived from the lecture plans above — the scopes and subjects
     he actually teaches — and every permission toggle starts enabled.
     The Super Admin can narrow both in Teacher Management. */
  const TEACHER_PERMISSIONS = { canRegisterStudents: true, canImportStudents: true, canReissueCards: true, canApproveLeaves: true, canViewReports: true, canCreateLectures: true, canExportReports: true };
  teachers.forEach((t) => {
    const byScope = new Map();
    Object.entries(plans).forEach(([key, combos]) => {
      const [department, session, shift] = key.split('|');
      combos.filter((c) => c.teacherId === t.teacherId).forEach((c) => {
        if (!byScope.has(key)) byScope.set(key, { department, session, shift, subjects: [] });
        const a = byScope.get(key);
        if (!a.subjects.includes(c.subject)) a.subjects.push(c.subject);
      });
    });
    /* Phase 10A: teacher profile fields + department memberships.
       Memberships start as just the home department; the Admin can
       add more (a teacher may serve several departments — this is
       what the 10C teaching-assignment validation will read). */
    t.employeeId = ''; t.email = ''; t.phone = ''; t.designation = '';
    /* University platform: explicit coordinator/advisor
       responsibilities — empty until Admin/HOD assigns one. */
    t.responsibilities = [];
    t.qualification = ''; t.employmentStatus = '';
    t.departmentMemberships = t.department ? [t.department] : [];
    t.assignments = [...byScope.values()];
    t.permissions = { ...TEACHER_PERMISSIONS };
    t.active = true;
    t.lastLogin = null;
    /* Phase 7: existing/demo teachers are never force-flagged for a
       password change; the flag is set on CREATE and Admin reset. */
    t.mustChangePassword = false;
  });

  const scopeOf = (s) => `${s.department}|${s.session}|${s.shift}`;
  const scopes = [...new Set(students.map(scopeOf))];

  // Last 13 class days (skip Sundays), oldest first, including today.
  const days = [];
  const cursor = new Date();
  while (days.length < 13) {
    if (cursor.getDay() !== 0) days.unshift(iso(new Date(cursor)));
    cursor.setDate(cursor.getDate() - 1);
  }

  const lectures = [];
  const attendance = [];
  let lecSeq = 0;
  let attSeq = 0;

  days.forEach((date, dayIdx) => {
    const isToday = dayIdx === days.length - 1;
    scopes.forEach((scopeKey, scopeIdx) => {
      const plan = plans[scopeKey];
      if (!plan) return;
      const classStudents = students.filter((s) => scopeOf(s) === scopeKey);
      const perDay = isToday ? 2 : 3; // today: only the lectures already held
      for (let k = 0; k < perDay; k++) {
        const combo = plan[(dayIdx + k + scopeIdx) % plan.length];
        const [department, session, shift] = scopeKey.split('|');
        const lecture = {
          id: `LEC-${++lecSeq}`,
          date,
          department,
          session,
          shift,
          subject: combo.subject,
          teacherId: combo.teacherId,
          teacherName: (teachers.find((t) => t.teacherId === combo.teacherId) || {}).name || '',
          /* Phase 4 lifecycle: seed lectures are historical — held and
             marked under the old flow — so they are Closed, with no
             timetable origin and no scheduled times. */
          timetableId: null, startTime: null, endTime: null, room: null,
          status: 'Closed',
          openedBy: combo.teacherId, openedAt: null,
          closedBy: combo.teacherId, closedAt: null, closeSummary: null,
          cancelReason: null, reopenHistory: [],
        };
        lectures.push(lecture);
        classStudents.forEach((st, sIdx) => {
          let status = 'Present';
          const r = rnd(dayIdx * 1000 + scopeIdx * 100 + k * 10 + sIdx);
          if (st.id === 'ST-3' && combo.subject === 'Database Systems') {
            status = r < 0.75 ? 'Absent' : 'Present'; // Zain: subject-level defaulter in DB Systems
          } else if (st.id === 'ST-2' && dayIdx === 5 && k === 0) {
            status = 'Leave';
          } else if (r < 0.12) {
            status = 'Absent';
          }
          attendance.push({ id: `ATT-${++attSeq}`, lectureId: lecture.id, studentId: st.id, status });
        });
      }
    });
  });

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const leaves = [
    {
      id: 'LV-1',
      studentId: 'ST-2',
      studentName: 'Ali Raza',
      collegeRoll: '232839',
      gcRoll: '113537',
      department: 'Information Technology',
      session: '2023-2027',
      shift: 'Evening',
      semester: '7th Semester',
      leaveType: 'Casual Leave',
      fromDate: iso(tomorrow),
      toDate: iso(tomorrow),
      totalDays: 1,
      reason: 'Family Function',
      reasonDetail: 'Family function at home',
      contact: '0321-5550132',
      status: 'Pending',
      decidedBy: '',
      appliedOn: iso(new Date()),
      signedBy: 'Ali Raza',
      signedAt: new Date().toISOString(),
    },
  ];

  /* Phase 3 (GAP-016): subjects are managed records — code (unique
     within department+programme+semester), programme, semester,
     session and an active flag ride along from the start. */
  subjects.forEach((x) => {
    x.code = ''; x.programme = ''; x.semester = ''; x.session = ''; x.active = true;
    /* Phase 10A Subject Catalogue fields. NOTE (owner rule): a
       subject is NOT bound to a semester — the same subject may be
       taught in the 2nd semester to one batch and the 1st/3rd to
       the next. `typicalSemester` (mirrored into the legacy
       `semester` field) is informational only; the semester a
       subject is actually taught in belongs to the Subject
       Offering (Phase 10B: subject x session/batch x semester).
       Codes are left blank for the Admin to fill — never invented. */
    x.creditHours = null; x.theoryHours = null; x.practicalHours = null;
    x.subjectType = 'Theory'; x.programmes = []; x.typicalSemester = '';
  });

  /* Phase 3 (GAP-016): the database-managed academic structure,
     seeded from the constants + this dataset's own values. */
  const seededAcademic = seedAcademic({ students, teachers, subjects, timetable: [], counters: { academic: 0 } });
  /* Phase 10A: the two reference period templates (Evening Mon-Thu
     and Evening Friday, from the college paper timetable) as
     editable records. */
  const seededTemplates = seedPeriodTemplates(seededAcademic.counter);
  seededAcademic.academic.periodTemplates = seededTemplates.templates;
  /* University platform: departments start unattached to any faculty. */
  (seededAcademic.academic.departments || []).forEach((d) => { if (d.facultyId === undefined) d.facultyId = null; });

  if (!demoAccounts) {
    const emptyAcademic = seedAcademic({ students: [], teachers: [], subjects, timetable: [], counters: { academic: 0 } });
    const emptyTemplates = seedPeriodTemplates(emptyAcademic.counter);
    emptyAcademic.academic.periodTemplates = emptyTemplates.templates;
    (emptyAcademic.academic.departments || []).forEach((d) => { if (d.facultyId === undefined) d.facultyId = null; });
    return {
      admins: [], teachers: [], subjects, students: [], lectures: [], attendance: [],
      audit: [], timetable: [], holidays: [], academic: emptyAcademic.academic,
      exports: [], notifications: [], disputes: [], adminResetRequests: [], news: [],
      offerings: [], faculties: [], teachingAssignments: [],
      examEvents: [], examThresholds: [], examSlips: [],
      settings: { examCycle: { oddSemesters: [1,3,5,7], evenSemesters: [2,4,6,8], thresholdMin: 60, thresholdMax: 90, defaultThreshold: 75 }, defaulterThreshold: 75, lateCountsAsAttended: true, excludeApprovedLeave: true, whatsappAlertsEnabled: false, whatsappShortageTemplate: 'rollsync_attendance_shortage', whatsappWarningTemplate: 'rollsync_attendance_warning', workloadWarningAssignments: 6, designations: [...DEFAULT_DESIGNATIONS] },
      counters: { student: 0, subject: subjects.length, lecture: 0, attendance: 0, leave: 0, audit: 0, export: 0, academic: emptyTemplates.counter, timetable: 0, notification: 0, dispute: 0, holiday: 0, adminResetRequest: 0, news: 0, offering: 0, teachingAssignment: 0, faculty: 0, responsibility: 0 },
      migrations: { periodTemplatesV10A: new Date().toISOString(), periodTemplatesV10C: new Date().toISOString() },
    };
  }
  return {
    admins,
    teachers,
    subjects,
    students,
    lectures,
    attendance,
    leaves,
    audit: [],
    /* Phase 4: recurring timetable entries (Admin-managed). Lecture
       instances generated from them live with the other lectures. */
    timetable: [],
    /* Phase 7 (G-01): Admin-managed holidays — generation skips
       these dates and creating one auto-cancels untouched Scheduled
       lectures on it. */
    holidays: [],
    academic: seededAcademic.academic,
    // NOTE: no `sessions` here — login tokens live in their own store
    // (see sessions.js), never inside this document.
    exports: [], // export history
    /* Phase 5: real in-app notifications + student correction
       requests (disputes), stored with the other document data. */
    notifications: [],
    disputes: [],
    /* Phase 8 (Part 2): HOD password-reset requests awaiting the
       Super Admin's approval (Addendum 1). */
    adminResetRequests: [],
    /* News section: college notices/events published by Admin/HOD.
       Starts EMPTY — no fake news is seeded. */
    news: [],
    /* Phase 10B: subject offerings (subject x class scope x semester
       per batch). Starts EMPTY — offerings are real academic data the
       Admin/HOD adds; nothing is seeded or invented. In production
       they live in their own collection (records layer); this array
       is the demo/rollback copy. */
    offerings: [],
    /* University platform: faculties (a department may optionally
       belong to one via department.facultyId). Starts EMPTY —
       faculties are real academic structure the Admin/HOD adds;
       nothing is seeded or invented. */
    faculties: [],
    /* Phase 10C: teaching assignments (teacher x offering). Starts
       EMPTY — legacy checkbox scopes keep working untouched; new
       assignments are added by Admin/HOD or the demo seed. */
    teachingAssignments: [],
    examEvents: [], examThresholds: [], examSlips: [],
    settings: { examCycle: { oddSemesters: [1,3,5,7], evenSemesters: [2,4,6,8], thresholdMin: 60, thresholdMax: 90, defaultThreshold: 75 }, defaulterThreshold: 75, lateCountsAsAttended: true, excludeApprovedLeave: true, whatsappAlertsEnabled: false, whatsappShortageTemplate: 'rollsync_attendance_shortage', whatsappWarningTemplate: 'rollsync_attendance_warning', workloadWarningAssignments: 6, designations: [...DEFAULT_DESIGNATIONS] },
    counters: { student: students.length, subject: subjects.length, lecture: lecSeq, attendance: attSeq, leave: leaves.length, audit: 0, export: 0, academic: seededTemplates.counter, timetable: 0, notification: 0, dispute: 0, holiday: 0, adminResetRequest: 0, news: 0, offering: 0, teachingAssignment: 0, faculty: 0, responsibility: 0 },
    /* Phase 10A stamp: the reference period templates were seeded
       with this dataset — migrate() must not re-seed them over an
       Admin's later edits/deactivations. */
    migrations: { periodTemplatesV10A: new Date().toISOString(), periodTemplatesV10C: new Date().toISOString() },
  };
}

module.exports = { buildSeed, DEPARTMENTS, PROGRAMS, SESSIONS_LIST, SEMESTER_VALUES_LIST, SHIFTS_LIST, DEFAULT_DESIGNATIONS, PERIOD_TEMPLATE_SEEDS, seedPeriodTemplates, seedAcademic, inferProgrammeDepartment };
