'use strict';
/* Simplified academic structure (2026-12-16): Subject Offerings and
   Teaching Assignments removed from navigation/workflow; teacher
   allocation directly inside Timetable Management; university-wide
   Subject Catalogue (simple form fields); internal offering/
   assignment records auto-linked invisibly; Excel export. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('../src/index');
let server; let base; const tokens = {};
async function req(method, p, { token, body } = {}) {
  const res = await fetch(`${base}${p}`, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null;
  try { json = JSON.parse(text); } catch { /* export */ }
  return { status: res.status, json, text, type: res.headers.get('content-type') || '' };
}
const ADM = () => ({ token: tokens.admin });
const plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const entry = (over = {}) => ({ department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
  semester: '7th', shift: 'Evening', subject: 'Islamiyat', teacherId: 'T-101',
  day: 'Monday', period: 7, startTime: '13:30', endTime: '14:20', room: '24',
  effectiveFrom: plus(0), effectiveTo: plus(90), status: 'draft', ...over });

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  let r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  await req('POST', '/api/admin/reset-demo', { ...ADM() });
  r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  r = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  tokens.teacher = r.json.token;
});
after(() => server && server.close());

test('sidebar has no Subject Offerings / Teaching Assignments; Academics is Setup + Catalogue + Timetable', () => {
  const appJsx = fs.readFileSync(path.join(__dirname, '../../client/src/App.jsx'), 'utf8');
  assert.ok(!appJsx.includes("label: 'Subject Offerings'"), 'offerings removed from nav');
  assert.ok(!appJsx.includes("label: 'Teaching Assignments'"), 'assignments removed from nav');
  for (const label of ['Departments, Programs & Semesters', 'Subject Catalogue', 'Timetable & Classrooms', 'Student Promotion', 'QR Cards (Fallback)']) {
    assert.ok(appJsx.includes(`label: '${label}'`), `${label} still in nav`);
  }
});

test('university-wide subject: simple fields, no department, duplicate name/code blocked', async () => {
  const made = await req('POST', '/api/subjects', { ...ADM(),
    body: { name: 'Islamiyat', code: 'ISL-101', subjectType: 'Theory', creditHours: 2 } });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.subject.department, '', 'no department required');
  const dupName = await req('POST', '/api/subjects', { ...ADM(),
    body: { name: 'Islamiyat', code: 'ISL-202', subjectType: 'Theory', creditHours: 2 } });
  assert.equal(dupName.status, 409, 'duplicate name blocked university-wide');
  const dupCode = await req('POST', '/api/subjects', { ...ADM(),
    body: { name: 'Islamic Studies', code: 'ISL-101', subjectType: 'Theory', creditHours: 2 } });
  assert.equal(dupCode.status, 409, 'duplicate code blocked university-wide');
});

test('direct timetable allocation: no offering/assignment required, auto-linked, reusable across programmes', async () => {
  const a = await req('POST', '/api/timetable', { ...ADM(), body: entry() });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.ok(a.json.entry.offeringId, 'internal offering auto-linked');
  assert.ok(a.json.entry.teachingAssignmentId, 'internal assignment auto-linked');
  assert.ok(!a.json.warning, 'no legacy offering warning');

  // Same Islamiyat record in another programme/department class.
  const b = await req('POST', '/api/timetable', { ...ADM(), body: entry({
    department: 'Computer Science', programme: 'BS-CS', day: 'Tuesday', teacherId: 'T-102', room: '30' }) });
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.notEqual(b.json.entry.offeringId, a.json.entry.offeringId, 'separate class allocation');

  // Teacher conflict still blocked with a clear message.
  const clash = await req('POST', '/api/timetable', { ...ADM(), body: entry({
    department: 'Computer Science', programme: 'BS-CS', subject: 'Database Systems', room: '31' }) });
  assert.equal(clash.status, 409, JSON.stringify(clash.json));
  assert.match(clash.json.error, /Teacher conflict/);

  // Publish -> teacher sees the lecture; attendance session source exists.
  const pub = await req('POST', '/api/timetable/publish', { ...ADM(), body: {} });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  const tmine = await req('GET', '/api/timetable/mine', { token: tokens.teacher });
  assert.ok(tmine.json.timetable.some((e) => e.subject === 'Islamiyat'), 'teacher portal from published entry');
  const mineSubjects = await req('GET', '/api/teaching-assignments/mine', { token: tokens.teacher });
  assert.ok(mineSubjects.json.assignments.some((x) => x.subjectName === 'Islamiyat'),
    'teacher scope works via auto-linked internal record');

  // Excel export of the semester sheet.
  const xlsx = await req('GET', '/api/timetable/semester/export?session=2023-2027&semester=7th&shift=Evening&format=xlsx', ADM());
  assert.equal(xlsx.status, 200);
  assert.match(xlsx.type, /spreadsheetml/);
});

test('legacy timetable entry without assignment record: teacher can still open his lecture (T-104 bug)', async () => {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const today = days[new Date().getDay()];
  const made = await req('POST', '/api/timetable', { ...ADM(), body: entry({
    department: 'Computer Science', programme: 'BS-CS', day: today, teacherId: 'T-102',
    startTime: '15:10', endTime: '16:00', room: '32', status: 'published' }) });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  // Simulate the pre-auto-link legacy state: no active assignment record.
  const off = await req('POST', `/api/teaching-assignments/${made.json.entry.teachingAssignmentId}/deactivate`, { ...ADM(), body: {} });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const login = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', password: 'Bilal#102' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const mine = await req('GET', '/api/lectures/mine?all=1', { token: login.json.token });
  const lec = mine.json.lectures.find((l) => l.subject === 'Islamiyat' && l.programme === 'BS-CS');
  assert.ok(lec, 'lecture generated from published timetable entry');
  const opened = await req('POST', `/api/lectures/${lec.id}/open`, { token: login.json.token, body: {} });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
});
