'use strict';
/* Owner 2026-12-19: HOD Lectures/Timetable show ONLY his own
   (linked teacher record); Super Admin sees all; HOD stays
   college-wide admin elsewhere. Sidebar duplicate merge is a
   client change verified by screenshot/build. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');

let server; let base; let admin; let hod; let hodAuto;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });
const plus = (d) => { const x = new Date(`${today()}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };
const dayName = () => new Date(`${today()}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });

async function makeHod(loginId, name, email, teacherId) {
  const c = await req('POST', '/api/admins', { token: admin, body: {
    name, loginId, department: 'Information Technology', email, password: 'HodOwn#123', ...(teacherId ? { teacherId } : {}) } });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const login = await req('POST', '/api/auth/admin-login', { body: { adminId: loginId, password: 'HodOwn#123' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const ch = await req('POST', '/api/auth/change-password', { token: login.json.token,
    body: { currentPassword: 'HodOwn#123', newPassword: 'HodOwn#456' } });
  assert.equal(ch.status, 200, JSON.stringify(ch.json));
  return login.json.token;
}

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  assert.ok(admin);
  /* Timetable entries for two different teachers (drafts are enough
     for the list scope; publish generates their lectures). */
  const mk = (teacherId, subject, startTime, endTime, room) => req('POST', '/api/timetable', { token: admin, body: {
    department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening',
    subject, teacherId, email: 'teacher@example.com', day: dayName(), startTime, endTime, room,
    effectiveFrom: today(), effectiveTo: plus(40) } });
  const e1 = await mk('T-101', 'Programming Fundamentals', '13:30', '14:20', 'Room H1');
  const e2 = await mk('T-102', 'Data Structures', '14:30', '15:20', 'Room H2');
  assert.equal(e1.status, 200, JSON.stringify(e1.json));
  assert.equal(e2.status, 200, JSON.stringify(e2.json));
  /* Entries publish on create and generate lectures immediately. */
  hod = await makeHod('hod-own', 'Prof. Ayesha Khan', 'hod-own@example.com', 't-101'); // explicit link, case-insensitive
  hodAuto = await makeHod('hod-auto', 'Bilal Ahmed', 'hod-auto@example.com', null); // name auto-match -> T-102
});
after(() => server && server.close());

test('HOD lectures: only own linked teacher, query teacherId cannot widen', async () => {
  const mine = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&pageSize=500', { token: hod });
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  assert.equal(mine.json.scope.hodOwnOnly, true);
  assert.equal(mine.json.scope.teacherId, 'T-101');
  assert.ok(mine.json.lectures.length >= 1, 'own lectures exist');
  assert.ok(mine.json.lectures.every((l) => l.teacherId === 'T-101'), 'no other teacher lecture');
  const widen = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&teacherId=T-102&pageSize=500', { token: hod });
  assert.ok(widen.json.lectures.every((l) => l.teacherId === 'T-101'), 'teacherId query ignored for HOD');
  const auto = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&pageSize=500', { token: hodAuto });
  assert.equal(auto.json.scope.teacherId, 'T-102', 'name auto-match links teacher');
  assert.ok(auto.json.lectures.every((l) => l.teacherId === 'T-102'));
});

test('Super Admin lectures: all teachers, filter still works', async () => {
  const all = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&pageSize=500', { token: admin });
  assert.equal(all.json.scope.hodOwnOnly, false);
  const teachers = new Set(all.json.lectures.map((l) => l.teacherId));
  assert.ok(teachers.has('T-101') && teachers.has('T-102'), 'super admin sees every teacher');
  const filtered = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&teacherId=T-102&pageSize=500', { token: admin });
  assert.ok(filtered.json.lectures.length >= 1 && filtered.json.lectures.every((l) => l.teacherId === 'T-102'));
});

test('HOD timetable: only own entries everywhere; Super Admin all', async () => {
  const tt = await req('GET', '/api/timetable', { token: hod });
  assert.equal(tt.status, 200);
  assert.ok(tt.json.timetable.length >= 1);
  assert.ok(tt.json.timetable.every((e) => e.teacherId === 'T-101'), 'no other teacher timetable');
  const mine = await req('GET', '/api/timetable/mine', { token: hod });
  assert.ok(mine.json.timetable.every((e) => e.teacherId === 'T-101'));
  const mgmt = await req('GET', '/api/timetable/management', { token: hod });
  assert.equal(mgmt.json.scope.hodOwnOnly, true);
  assert.ok((mgmt.json.creditPlan.rows || []).every((r) => !(r.teachers || []).some((t) => /Bilal/.test(t))), 'credit plan own only');
  const sheet = await req('GET', '/api/timetable/semester?session=2023-2027&semester=7th&shift=Evening', { token: hod });
  assert.equal(sheet.status, 200, JSON.stringify(sheet.json));
  assert.ok(!JSON.stringify(sheet.json.sheet).includes('Bilal'), 'semester sheet has no other teacher');
  const all = await req('GET', '/api/timetable', { token: admin });
  const teachers = new Set(all.json.timetable.map((e) => e.teacherId));
  assert.ok(teachers.has('T-101') && teachers.has('T-102'), 'super admin timetable all');
});

test('HOD register own only; college-wide admin elsewhere preserved', async () => {
  const reg = await req('GET', `/api/reports/register?date=${today()}`, { token: hod });
  assert.ok(reg.json.lectures.every((l) => l.teacherId === 'T-101'));
  const daily = await req('GET', `/api/reports/daily-register?date=${today()}`, { token: hod });
  assert.ok((daily.json.columns || []).every((c) => c.subject !== 'Data Structures'), 'daily register own only');
  /* Elsewhere HOD is still full college-wide admin. */
  assert.equal((await req('GET', '/api/subjects', { token: hod })).status, 200);
  assert.equal((await req('GET', '/api/bootstrap', { token: hod })).status, 200);
  const boot = await req('GET', '/api/bootstrap', { token: hod });
  assert.ok(boot.json.teachers.length >= 3, 'bootstrap still college-wide');
});

test('official sheet: subject rows, day selector data, Friday timings, no group labels', async () => {
  const sheet = await req('GET', '/api/timetable/semester?session=2023-2027&semester=7th&shift=Evening', { token: admin });
  assert.equal(sheet.status, 200);
  assert.ok(Array.isArray(sheet.json.sheet.subjectRows) && sheet.json.sheet.subjectRows.length >= 2, 'subject rows present');
  assert.ok(sheet.json.sheet.subjectRows.every((r) => r.subject && r.cells), 'subject row shape');
  assert.ok(sheet.json.sheet.fridayPeriods.length > 0, 'friday timings present');
  const day = dayName();
  const daySheet = await req('GET', `/api/timetable/semester?session=2023-2027&semester=7th&shift=Evening&day=${day}`, { token: admin });
  assert.equal(daySheet.json.sheet.day, day);
  assert.ok(daySheet.json.sheet.subjectRows.every((r) => Object.values(r.cells).flat().every((c) => c.day === day)), 'day filter exact');
  const csv = await req('GET', `/api/timetable/semester/export?session=2023-2027&semester=7th&shift=Evening&day=${day}&format=csv`, { token: admin });
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Subject Code/);
  assert.doesNotMatch(csv.text, /Whole class|Group/);
  const pdf = await req('GET', `/api/timetable/semester/export?session=2023-2027&semester=7th&shift=Evening&day=Friday&format=pdf`, { token: admin });
  assert.equal(pdf.status, 200);
});
