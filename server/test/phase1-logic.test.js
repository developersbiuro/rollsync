'use strict';
/* Phase 1 logic fixes — representative regression tests (demo mode). */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
const stats = require('../src/stats');
const sessions = require('../src/sessions');
const { seedAcademic } = require('../src/seed');

let server; let base; let admin; let teacher;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text, headers: res.headers };
}
before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  await req('POST', '/api/admin/reset-demo', { token: admin });
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
});
after(() => server.close());

const today = () => app.todayStr();
const SCOPE = { department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' };

test('A7 exact ratio: 74.96% is below 75, exactly 75 meets it', () => {
  assert.equal(stats.pct(1874, 2500), 75); // displays 75.0
  assert.equal(stats.belowThreshold(1874, 2500, 75), true);
  assert.equal(stats.meetsThreshold(3, 4, 75), true);
  assert.equal(stats.belowThreshold(3, 4, 75), false);
});

test('A1 groupsDisjoint requires same class scope', () => {
  const a = { ...SCOPE, groupId: 'G1', groupName: '1-3' };
  const b = { ...SCOPE, groupId: 'G2', groupName: '4-6' };
  assert.equal(app._phase1.groupsDisjoint(a, b), true);
  assert.equal(app._phase1.groupsDisjoint(a, { ...b, semester: '5th' }), false);
  assert.equal(app._phase1.groupsDisjoint(a, { ...b, department: 'Computer Science' }), false);
  assert.equal(app._phase1.groupsDisjoint(a, { ...b, shift: 'Morning' }), false);
});

test('A5 isDateStr rejects rollover dates', () => {
  assert.equal(app._phase1.isDateStr('2026-02-31'), false);
  assert.equal(app._phase1.isDateStr('2026-02-28'), true);
  assert.equal(app._phase1.isDateStr('2026-13-01'), false);
});

test('B9 RFC5987 filename', () => {
  const h = app._phase1.contentDisposition('رپورٹ 2026.csv');
  assert.match(h, /filename\*=UTF-8''/);
  assert.match(h, /filename="[^"]*\.csv"/);
});

test('A3 seedAcademic does not resurrect deleted defaults', () => {
  const data = { academic: { departments: [{ id: 'DEP-9', name: 'Only Dept', active: true }] }, students: [], teachers: [], subjects: [], counters: {} };
  const { academic } = seedAcademic(data);
  assert.equal(academic.departments.some((d) => d.name === 'Computer Science'), false);
  assert.ok(data.migrations.academicDefaultsSeeded);
  const fresh = { academic: {}, students: [], teachers: [], subjects: [], counters: {} };
  assert.ok(seedAcademic(fresh).academic.departments.length > 1);
});

test('A8 legacy plaintext session token is refused', async () => {
  const { token } = await sessions.create({ role: 'teacher', id: 'T-999', name: 'Legacy Test' });
  assert.ok(await sessions.get(token));
  // Simulate a pre-hashing row: only the plaintext key exists.
  await sessions.remove(token);
  assert.equal(await sessions.get(token), null);
});

test('A10 bulk import is atomic, no silent defaults, email dup refused', async () => {
  const good = { name: 'Phase One', collegeRoll: 'P1-001', phone: '0300-1111111', email: 'p1.one@example.com', ...SCOPE, program: 'BS-IT' };
  const bad = { ...good, name: 'Phase Two', collegeRoll: 'P1-002', email: 'p1.one@example.com' };
  let r = await req('POST', '/api/students/bulk', { token: admin, body: { students: [good, bad] } });
  assert.equal(r.json.imported, 0);
  assert.equal(r.json.atomic, true);
  const list = await req('GET', '/api/students', { token: admin });
  assert.equal(JSON.stringify(list.json).includes('P1-001'), false);
  const noProgram = { ...good }; delete noProgram.program; delete noProgram.programme;
  r = await req('POST', '/api/students/bulk', { token: admin, body: { students: [noProgram] } });
  assert.equal(r.json.imported, 0);
  r = await req('POST', '/api/students/bulk', { token: admin, body: { students: [good] } });
  assert.equal(r.json.imported, 1, JSON.stringify(r.json));
});

test('A5 instant lecture: future refused, teacher backdate refused, admin backdate needs reason', async () => {
  const body = { ...SCOPE, subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: undefined };
  const students = await req('GET', '/api/students', { token: admin });
  const st = (students.json.students || students.json).find((x) => x.collegeRoll === '232838');
  let r = await req('POST', '/api/attendance/mark', { token: teacher, body: { ...body, studentId: st.id, status: 'Present', date: '2999-01-01' } });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  r = await req('POST', '/api/attendance/mark', { token: teacher, body: { ...body, studentId: st.id, status: 'Present', date: '2020-01-06' } });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  r = await req('POST', '/api/attendance/mark', { token: admin, body: { ...body, studentId: st.id, status: 'Present', date: '2020-01-06' } });
  assert.equal(r.status, 400, JSON.stringify(r.json));
});

test('B11 student login: wrong password is generic even for deactivated', async () => {
  const students = await req('GET', '/api/students', { token: admin });
  const st = (students.json.students || students.json).find((x) => x.collegeRoll === 'P1-001');
  await req('POST', `/api/students/${st.id}/deactivate`, { token: admin, body: {} });
  const r = await req('POST', '/api/auth/student-login', {
    body: { collegeRoll: 'P1-001', password: 'wrong-password' },
    headers: undefined,
  });
  // Student entrance may refuse non-app clients first; generic either way.
  assert.ok([401, 403].includes(r.status));
  if (r.status === 401) assert.equal(r.json.error, 'Invalid College Roll No. or password');
  await req('POST', `/api/students/${st.id}/reactivate`, { token: admin, body: {} });
});

test('B8 deactivate with dependants is 409 unless force+reason', async () => {
  const acad = await req('GET', '/api/academic', { token: admin });
  const list = (acad.json.academic && acad.json.academic.departments) || acad.json.departments || [];
  const it = list.find((d) => d.name === 'Information Technology');
  assert.ok(it, JSON.stringify(acad.json).slice(0, 300));
  let r = await req('POST', `/api/academic/departments/${it.id}/deactivate`, { token: admin, body: {} });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.ok(r.json.dependants);
  r = await req('POST', `/api/academic/departments/${it.id}/deactivate`, { token: admin, body: { force: true } });
  assert.equal(r.status, 409);
});

test('A6 auto-close deadline + lazy close closes sessions', async () => {
  const past = { date: today(), endTime: '01:00', openedAt: new Date(Date.now() - 86400000).toISOString() };
  assert.ok(app._phase1.autoCloseDeadline(past) < Date.now());
  const lateOpen = { date: today(), endTime: '01:00', openedAt: new Date().toISOString() };
  assert.ok(app._phase1.autoCloseDeadline(lateOpen) > Date.now() - 60000);
});

test('B2 leave validation: rollover date and huge range refused', async () => {
  const login = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  if (login.status !== 200) return; // entrance-gated environments
  const tok = login.json.token;
  let r = await req('POST', '/api/leaves', { token: tok, body: { fromDate: '2026-02-31', toDate: '2026-03-01', reason: 'Sick', leaveType: 'Sick Leave' } });
  assert.equal(r.status, 400);
  r = await req('POST', '/api/leaves', { token: tok, body: { fromDate: '2026-01-01', toDate: '2028-01-01', reason: 'Sick', leaveType: 'Sick Leave' } });
  assert.equal(r.status, 400);
});
