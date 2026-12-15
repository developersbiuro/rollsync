'use strict';

/* University platform backend gaps: faculties, configurable
   designations, teacher responsibilities (scoped reads) and teacher
   workload. Demo mode, in-memory seed — run with:
     node --test test/university-platform.test.js */

delete process.env.MONGO_URI; // force demo mode before the app loads

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/index');
const store = require('../src/store');

let server;
let base;
const tokens = {};
const ids = {};

async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
const ADM = () => ({ token: tokens.admin });
const HOD = () => ({ token: tokens.hod });
const T101 = () => ({ token: tokens.t101 });
const T102 = () => ({ token: tokens.t102 });
const STU = () => ({ token: tokens.student });

async function login(path, body) {
  const r = await req('POST', path, { body });
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
  return r.json.token;
}
const isoOffset = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  tokens.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  await req('POST', '/api/admin/reset-demo', { ...ADM() });
  tokens.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  tokens.t101 = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  tokens.t102 = await login('/api/auth/teacher-login', { teacherId: 'T-102', password: 'Bilal#102' });
  tokens.student = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });

  /* An HOD account (full admin rights, not Super Admin). */
  const hod = await req('POST', '/api/admins', {
    ...ADM(),
    body: { name: 'HOD IT', loginId: 'hod-uni', email: 'hod-uni@example.com', department: 'Information Technology', password: 'Hod#1234' },
  });
  assert.equal(hod.status, 200, JSON.stringify(hod.json));
  tokens.hod = await login('/api/auth/admin-login', { adminId: 'hod-uni', password: 'Hod#1234' });
  const changed = await req('POST', '/api/auth/change-password', {
    ...HOD(), body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));

  /* Catalogue hours for Programming Fundamentals (SUB-1). */
  const hours = await req('PUT', '/api/academic/subjects/SUB-1', {
    ...ADM(), body: { creditHours: 4, theoryHours: 3, practicalHours: 1 },
  });
  assert.equal(hours.status, 200, JSON.stringify(hours.json));

  /* One offering taught by T-101 and T-103. */
  const offering = await req('POST', '/api/offerings', {
    ...ADM(),
    body: {
      subjectId: 'SUB-1', department: 'Information Technology', programme: 'BS-IT',
      session: '2023-2027', semester: '7th', shift: 'Evening',
    },
  });
  assert.equal(offering.status, 200, JSON.stringify(offering.json));
  ids.offering = offering.json.offering.id;
  for (const teacherId of ['T-101', 'T-103']) {
    const ta = await req('POST', '/api/teaching-assignments', {
      ...ADM(), body: { teacherId, offeringId: ids.offering },
    });
    assert.equal(ta.status, 200, JSON.stringify(ta.json));
  }

  /* Two current published timetable entries for T-101 (BS-IT). */
  const tt = (day, startTime, endTime, subject, lectureType) => req('POST', '/api/timetable', {
    ...ADM(),
    body: {
      department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
      semester: '7th', shift: 'Evening', subject, teacherId: 'T-101', day,
      startTime, endTime, room: '30', lectureType,
      effectiveFrom: isoOffset(-30), effectiveTo: isoOffset(180),
    },
  });
  const e1 = await tt('Monday', '08:00', '08:50', 'Programming Fundamentals', 'Theory');
  assert.equal(e1.status, 200, JSON.stringify(e1.json));
  const e2 = await tt('Tuesday', '08:00', '09:40', 'Programming Fundamentals', 'Practical');
  assert.equal(e2.status, 200, JSON.stringify(e2.json));
});

after(() => server.close());

test('migration: legacy document gains faculties/designations/responsibilities defaults', () => {
  const legacy = {
    settings: {},
    teachers: [{ teacherId: 'T-9', name: 'Legacy', department: 'Information Technology', designation: 'Senior Lecturer (old)' }],
    students: [], subjects: [], lectures: [], counters: {},
    academic: { departments: [{ id: 'DEP-1', name: 'Information Technology', active: true }] },
  };
  store.migrate(legacy);
  assert.deepEqual(legacy.faculties, []);
  assert.equal(legacy.settings.designations.length, 11);
  assert.ok(legacy.settings.designations.includes('Course Coordinator'));
  assert.deepEqual(legacy.teachers[0].responsibilities, []);
  assert.equal(legacy.teachers[0].designation, 'Senior Lecturer (old)', 'legacy designation preserved');
  const dept = legacy.academic.departments.find((d) => d.name === 'Information Technology');
  assert.equal(dept.facultyId, null);
});

test('faculties: Admin/HOD CRUD, unique name, department link, RBAC, bootstrap', async () => {
  /* Create (HOD may too — requireAdmin covers Admin/HOD). */
  const created = await req('POST', '/api/faculties', {
    ...HOD(), body: { name: 'Faculty of Sciences', code: 'FOS', description: 'Science departments' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  ids.faculty = created.json.faculty.id;
  assert.match(ids.faculty, /^FAC-\d+$/);
  assert.equal(created.json.faculty.active, true);
  assert.equal(created.json.faculty.departmentCount, 0);

  /* Unique name (case-insensitive) + unique code. */
  assert.equal((await req('POST', '/api/faculties', { ...ADM(), body: { name: 'faculty of sciences' } })).status, 409);
  assert.equal((await req('POST', '/api/faculties', { ...ADM(), body: { name: 'Other', code: 'fos' } })).status, 409);
  assert.equal((await req('POST', '/api/faculties', { ...ADM(), body: { name: '  ' } })).status, 400);

  /* Teacher/student cannot write; reads are active-only for them. */
  for (const who of [T101(), STU()]) {
    assert.equal((await req('POST', '/api/faculties', { ...who, body: { name: 'Nope' } })).status, 403);
    assert.equal((await req('PUT', `/api/faculties/${ids.faculty}`, { ...who, body: { name: 'Nope' } })).status, 403);
    assert.equal((await req('POST', `/api/faculties/${ids.faculty}/deactivate`, { ...who, body: {} })).status, 403);
    const list = await req('GET', '/api/faculties', who);
    assert.equal(list.status, 200);
    assert.ok(list.json.faculties.some((f) => f.id === ids.faculty));
  }
  assert.equal((await req('GET', '/api/faculties')).status, 401);

  /* Edit. */
  const edited = await req('PUT', `/api/faculties/${ids.faculty}`, {
    ...ADM(), body: { description: 'Updated description' },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.changed, true);
  assert.equal(edited.json.faculty.description, 'Updated description');
  assert.equal((await req('PUT', '/api/faculties/FAC-999', { ...ADM(), body: { name: 'X' } })).status, 404);

  /* Department optional facultyId: valid link, invalid link refused. */
  const acad = await req('GET', '/api/academic', ADM());
  const itDept = acad.json.departments.find((d) => d.name === 'Information Technology');
  assert.ok(itDept);
  assert.equal(itDept.facultyId, null);
  const linked = await req('PUT', `/api/academic/departments/${itDept.id}`, {
    ...ADM(), body: { facultyId: ids.faculty },
  });
  assert.equal(linked.status, 200, JSON.stringify(linked.json));
  assert.equal(linked.json.record.facultyId, ids.faculty);
  assert.equal((await req('PUT', `/api/academic/departments/${itDept.id}`, {
    ...ADM(), body: { facultyId: 'FAC-999' },
  })).status, 400);
  const newDept = await req('POST', '/api/academic/departments', {
    ...ADM(), body: { name: 'Data Science', facultyId: ids.faculty },
  });
  assert.equal(newDept.status, 200, JSON.stringify(newDept.json));
  assert.equal(newDept.json.record.facultyId, ids.faculty);
  assert.equal((await req('POST', '/api/academic/departments', {
    ...ADM(), body: { name: 'Astrology', facultyId: 'FAC-999' },
  })).status, 400);

  /* Bootstrap exposes faculties to every role. */
  for (const who of [ADM(), T101(), STU()]) {
    const boot = await req('GET', '/api/bootstrap', who);
    assert.equal(boot.status, 200);
    const f = boot.json.faculties.find((x) => x.id === ids.faculty);
    assert.ok(f, 'bootstrap faculties');
    assert.equal(f.departmentCount, 2);
    assert.ok(Array.isArray(boot.json.designations));
  }

  /* Deactivate: hidden from teacher/student, visible to Admin,
     department links preserved, name still reserved. */
  const deact = await req('POST', `/api/faculties/${ids.faculty}/deactivate`, { ...ADM(), body: {} });
  assert.equal(deact.status, 200);
  assert.equal(deact.json.faculty.active, false);
  assert.equal(deact.json.faculty.departmentCount, 2, 'links preserved on deactivate');
  const teacherList = await req('GET', '/api/faculties', T101());
  assert.ok(!teacherList.json.faculties.some((f) => f.id === ids.faculty));
  const adminList = await req('GET', '/api/faculties', ADM());
  assert.ok(adminList.json.faculties.some((f) => f.id === ids.faculty && f.active === false));
  assert.equal((await req('POST', '/api/faculties', { ...ADM(), body: { name: 'Faculty of Sciences' } })).status, 409,
    'deactivated name stays reserved');
  /* A NEW department cannot link to the deactivated faculty… */
  assert.equal((await req('POST', '/api/academic/departments', {
    ...ADM(), body: { name: 'Geology', facultyId: ids.faculty },
  })).status, 400);
  /* …but the existing link may stay untouched. */
  const keep = await req('PUT', `/api/academic/departments/${itDept.id}`, {
    ...ADM(), body: { facultyId: ids.faculty },
  });
  assert.equal(keep.status, 200);

  /* Reactivate (idempotent second call). */
  const react = await req('POST', `/api/faculties/${ids.faculty}/reactivate`, { ...HOD(), body: {} });
  assert.equal(react.status, 200);
  assert.equal(react.json.faculty.active, true);
  const again = await req('POST', `/api/faculties/${ids.faculty}/reactivate`, { ...ADM(), body: {} });
  assert.equal(again.json.changed, false);
});

test('responsibilities: designation alone grants nothing; scoped reads stay scoped', async () => {
  /* Designation label only — no responsibility records yet. */
  const labelled = await req('PUT', '/api/teachers/T-102', { ...ADM(), body: { designation: 'Course Coordinator' } });
  assert.equal(labelled.status, 200, JSON.stringify(labelled.json));
  const empty = await req('GET', '/api/teacher/responsibilities', T102());
  assert.equal(empty.status, 200);
  assert.equal(empty.json.designation, 'Course Coordinator');
  assert.deepEqual(empty.json.responsibilities, [], 'designation alone grants no scope');

  /* Assign all three kinds to T-101 (one via HOD), advisor to T-102. */
  const course = await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'course-coordinator', subjectId: 'SUB-1' },
  });
  assert.equal(course.status, 200, JSON.stringify(course.json));
  ids.courseResp = course.json.responsibility.id;
  assert.equal(course.json.responsibility.department, 'Information Technology');
  const program = await req('POST', '/api/teachers/T-101/responsibilities', {
    ...HOD(), body: { type: 'program-coordinator', program: 'BS-IT' },
  });
  assert.equal(program.status, 200, JSON.stringify(program.json));
  const advisor = await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'academic-advisor', studentIds: ['ST-1', 'ST-2'] },
  });
  assert.equal(advisor.status, 200, JSON.stringify(advisor.json));
  ids.advisorResp = advisor.json.responsibility.id;
  const otherAdvisor = await req('POST', '/api/teachers/T-102/responsibilities', {
    ...ADM(), body: { type: 'academic-advisor', studentIds: ['ST-3'] },
  });
  assert.equal(otherAdvisor.status, 200, JSON.stringify(otherAdvisor.json));

  /* Validation + duplicates. */
  assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'course-coordinator', subjectId: 'SUB-1' },
  })).status, 409, 'duplicate course coordinator');
  assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'academic-advisor', studentIds: ['ST-1'] },
  })).status, 409, 'already advises ST-1');
  assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'dean' },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'course-coordinator', subjectId: 'SUB-999' },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'program-coordinator', program: 'BS-Nope' },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
    ...ADM(), body: { type: 'academic-advisor', studentIds: ['ST-999'] },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers/T-999/responsibilities', {
    ...ADM(), body: { type: 'academic-advisor', studentIds: ['ST-1'] },
  })).status, 404);

  /* RBAC: teachers/students cannot assign or remove. */
  for (const who of [T101(), STU()]) {
    assert.equal((await req('POST', '/api/teachers/T-101/responsibilities', {
      ...who, body: { type: 'academic-advisor', studentIds: ['ST-4'] },
    })).status, 403);
    assert.equal((await req('DELETE', `/api/teachers/T-101/responsibilities/${ids.courseResp}`, who)).status, 403);
    assert.equal((await req('GET', '/api/teachers/T-101/responsibilities', who)).status, 403);
  }
  assert.equal((await req('GET', '/api/teacher/responsibilities', ADM())).status, 403);
  assert.equal((await req('GET', '/api/teacher/responsibilities', STU())).status, 403);

  /* Scoped read for T-101: exactly his three scopes. */
  const mine = await req('GET', '/api/teacher/responsibilities', T101());
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  assert.equal(mine.json.responsibilities.length, 3);
  const byType = Object.fromEntries(mine.json.responsibilities.map((r) => [r.type, r]));
  assert.equal(byType['course-coordinator'].subject.name, 'Programming Fundamentals');
  assert.ok(byType['course-coordinator'].offerings.some((o) => o.id === ids.offering));
  assert.ok(byType['course-coordinator'].teachers.some((t) => t.teacherId === 'T-103'));
  assert.ok(byType['course-coordinator'].attendanceSummary.lectures > 0);
  assert.ok(byType['course-coordinator'].attendanceSummary.percentage >= 0
    && byType['course-coordinator'].attendanceSummary.percentage <= 100);
  assert.equal(byType['program-coordinator'].program, 'BS-IT');
  assert.ok(byType['program-coordinator'].offerings.some((o) => o.id === ids.offering));
  assert.ok(byType['program-coordinator'].timetableSummary.weeklyLectures >= 2);
  assert.deepEqual(byType['academic-advisor'].advisees.map((s) => s.id).sort(), ['ST-1', 'ST-2']);
  for (const s of byType['academic-advisor'].advisees) {
    assert.equal(typeof s.attendance.percentage, 'number');
    assert.equal(s.gcRoll, undefined, 'no GC Roll in advisee view');
    assert.equal(s.qrPayload, undefined);
  }
  assert.ok(!JSON.stringify(mine.json).includes('ST-3'), "another teacher's advisee never leaks");

  /* T-102 sees only his own advisee; asking for T-101 is refused. */
  const theirs = await req('GET', '/api/teacher/responsibilities', T102());
  assert.equal(theirs.json.responsibilities.length, 1);
  assert.deepEqual(theirs.json.responsibilities[0].advisees.map((s) => s.id), ['ST-3']);
  assert.equal((await req('GET', '/api/teacher/responsibilities?teacherId=T-101', T102())).status, 403);

  /* Admin list + remove (DELETE and POST-remove alias). */
  const adminList = await req('GET', '/api/teachers/T-101/responsibilities', HOD());
  assert.equal(adminList.status, 200);
  assert.equal(adminList.json.responsibilities.length, 3);
  const removed = await req('DELETE', `/api/teachers/T-101/responsibilities/${ids.advisorResp}`, ADM());
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.json.responsibilities.length, 2);
  assert.equal((await req('DELETE', `/api/teachers/T-101/responsibilities/${ids.advisorResp}`, ADM())).status, 404);
  const afterRemove = await req('GET', '/api/teacher/responsibilities', T101());
  assert.ok(!afterRemove.json.responsibilities.some((r) => r.type === 'academic-advisor'));
  const removed2 = await req('POST', `/api/teachers/T-101/responsibilities/${ids.courseResp}/remove`, { ...HOD(), body: {} });
  assert.equal(removed2.status, 200);
});

test('workload: Admin/HOD any, teacher self only, hours + conflicts', async () => {
  /* Legacy overlapping entry (the create API rightly refuses these;
     conflicts can only arrive via older/demo data) to prove the
     conflict counter. */
  store.getDB().timetable.push({
    id: 'TT-LEGACY-CONFLICT', department: 'Information Technology', programme: 'BS-IT',
    session: '2023-2027', semester: '7th', shift: 'Evening',
    subject: 'Web Development', subjectId: 'SUB-3', teacherId: 'T-101',
    teacherName: 'Prof. Ayesha Khan', day: 'Monday', startTime: '08:30', endTime: '09:20',
    room: '31', groupId: null, groupName: '', lectureType: 'Theory', status: 'published',
    active: true, effectiveFrom: isoOffset(-30), effectiveTo: isoOffset(180),
  });

  const self = await req('GET', '/api/teachers/T-101/workload', T101());
  assert.equal(self.status, 200, JSON.stringify(self.json));
  assert.equal(self.json.teacher.teacherId, 'T-101');
  assert.ok(self.json.assignmentCount >= 1);
  assert.ok(self.json.sections.some((s) => s.includes('BS-IT')));
  const pf = self.json.subjects.find((s) => s.subjectId === 'SUB-1');
  assert.ok(pf, 'assigned subject listed');
  assert.equal(pf.theoryHours, 3);
  assert.equal(pf.practicalHours, 1);
  assert.equal(self.json.theoryHours, 3, 'catalogue theory hours summed once per subject');
  assert.equal(self.json.practicalHours, 1);
  assert.ok(self.json.subjectsMissingHours.length >= 1, 'subjects without hours are named');
  assert.ok(self.json.weeklyLectures >= 3);
  assert.ok(self.json.weeklyTheoryLectures >= 1 && self.json.weeklyPracticalLectures >= 1);
  assert.ok(self.json.weeklyHours > 0);
  assert.ok(self.json.conflictsCount >= 1, 'overlapping Monday entries counted');
  assert.equal(self.json.conflicts.length, self.json.conflictsCount);

  assert.equal((await req('GET', '/api/teachers/T-101/workload', T102())).status, 403, 'other teacher refused');
  assert.equal((await req('GET', '/api/teachers/T-999/workload', T102())).status, 403, 'no existence leak to teachers');
  assert.equal((await req('GET', '/api/teachers/T-101/workload', STU())).status, 403);
  assert.equal((await req('GET', '/api/teachers/T-101/workload', ADM())).status, 200);
  assert.equal((await req('GET', '/api/teachers/T-102/workload', HOD())).status, 200);
  assert.equal((await req('GET', '/api/teachers/T-999/workload', ADM())).status, 404);
  assert.equal((await req('GET', '/api/teachers/T-101/workload')).status, 401);
});

test('designations: configurable list, new values validated, legacy kept', async () => {
  const settings = await req('GET', '/api/settings', ADM());
  assert.equal(settings.status, 200);
  assert.equal(settings.json.designations.length, 11);
  assert.ok(settings.json.designations.includes('Visiting Lecturer'));

  /* Teacher/student cannot change settings. */
  assert.equal((await req('POST', '/api/settings', { ...T101(), body: { designations: ['Lecturer'] } })).status, 403);
  assert.equal((await req('POST', '/api/settings', { ...STU(), body: { designations: ['Lecturer'] } })).status, 403);

  /* New designation values must be in the list (case canonicalised). */
  const ok = await req('PUT', '/api/teachers/T-103', { ...ADM(), body: { designation: 'lecturer' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.teacher.designation, 'Lecturer');
  assert.equal((await req('PUT', '/api/teachers/T-103', {
    ...ADM(), body: { designation: 'Grand Wizard' },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers', {
    ...ADM(),
    body: {
      name: 'Bad Desig', teacherId: 'T-900', department: 'Information Technology',
      shift: 'Morning', password: 'Test#1234', email: 'bad-desig@example.com', designation: 'Grand Wizard',
    },
  })).status, 400);

  /* Admin replaces the list: Lecturer removed, a new value added. */
  const custom = settings.json.designations.filter((d) => d !== 'Lecturer').concat('Head of Department');
  const saved = await req('POST', '/api/settings', { ...HOD(), body: { designations: custom } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.ok(saved.json.designations.includes('Head of Department'));
  assert.ok(!saved.json.designations.includes('Lecturer'));
  assert.equal((await req('POST', '/api/settings', { ...ADM(), body: { designations: [] } })).status, 400);
  assert.equal((await req('POST', '/api/settings', { ...ADM(), body: { designations: 'Lecturer' } })).status, 400);

  /* Legacy value on T-103 stays readable/editable… */
  const keepEdit = await req('PUT', '/api/teachers/T-103', { ...ADM(), body: { phone: '0300-1234567' } });
  assert.equal(keepEdit.status, 200, JSON.stringify(keepEdit.json));
  assert.equal(keepEdit.json.teacher.designation, 'Lecturer');
  const sameValue = await req('PUT', '/api/teachers/T-103', { ...ADM(), body: { designation: 'Lecturer' } });
  assert.equal(sameValue.status, 200, 'unchanged legacy designation allowed');
  /* …but switching to another unlisted value is refused, while a
     newly listed value works. */
  assert.equal((await req('PUT', '/api/teachers/T-103', {
    ...ADM(), body: { designation: 'Grand Wizard' },
  })).status, 400);
  const moved = await req('PUT', '/api/teachers/T-103', { ...ADM(), body: { designation: 'Head of Department' } });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.teacher.designation, 'Head of Department');

  /* Restore defaults for any later suite sharing this process. */
  const defaults = custom.filter((d) => d !== 'Head of Department').concat('Lecturer');
  const restored = await req('POST', '/api/settings', { ...ADM(), body: { designations: defaults } });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.designations.length, 11);
});
