'use strict';
/* Owner 2026-12-19: HOD ko timetable banane ki access Admin deta hai.
   canManageTimetable default OFF; Super Admin grants/revokes in HOD
   Management (audited); granted HOD create/edit/publish + builder
   sees all; ungranted HOD own view only, writes 403; teacher 403. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base; let admin; let hod; let teacher;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
const entry = (subject, startTime, endTime) => ({ department: 'Information Technology', programme: 'BS-IT',
  session: '2023-2027', semester: '7th', shift: 'Evening', subject, teacherId: 'T-102',
  email: 'teacher@example.com', day: 'Monday', startTime, endTime, room: 'Room 26',
  effectiveFrom: '2026-12-21', effectiveTo: '2027-03-31' });
before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const c = await req('POST', '/api/admins', { token: admin, body: { name: 'Prof. Ayesha Khan', loginId: 'hod-tt',
    department: 'Information Technology', email: 'hod-tt@example.com', password: 'HodTt#123', teacherId: 'T-101' } });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.admin.canManageTimetable, false, 'default OFF');
  const login = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-tt', password: 'HodTt#123' } });
  hod = login.json.token;
  await req('POST', '/api/auth/change-password', { token: hod, body: { currentPassword: 'HodTt#123', newPassword: 'HodTt#456' } });
  teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
});
after(() => server && server.close());

test('ungranted HOD: own view only, create/publish 403; teacher 403', async () => {
  const list = await req('GET', '/api/timetable', { token: hod });
  assert.equal(list.status, 200);
  assert.equal(list.json.scope.canManageTimetable, false);
  assert.ok(list.json.timetable.every((e) => e.teacherId === 'T-101'), 'own only');
  const create = await req('POST', '/api/timetable', { token: hod, body: entry('Data Structures', '15:30', '16:20') });
  assert.equal(create.status, 403); assert.equal(create.json.code, 'TIMETABLE_PERMISSION_REQUIRED');
  const pub = await req('POST', '/api/timetable/publish', { token: hod, body: {} });
  assert.equal(pub.status, 403);
  const tCreate = await req('POST', '/api/timetable', { token: teacher, body: entry('Data Structures', '15:30', '16:20') });
  assert.equal(tCreate.status, 403);
});

test('Admin grants: HOD creates + publishes, builder sees all, audit recorded; revoke blocks again', async () => {
  const grant = await req('PUT', '/api/admins/hod-tt', { token: admin, body: { canManageTimetable: true } });
  assert.equal(grant.status, 200, JSON.stringify(grant.json));
  assert.equal(grant.json.admin.canManageTimetable, true);
  const create = await req('POST', '/api/timetable', { token: hod, body: { ...entry('Data Structures', '15:30', '16:20'), status: 'draft' } });
  assert.equal(create.status, 200, JSON.stringify(create.json));
  const pub = await req('POST', '/api/timetable/publish', { token: hod, body: { ids: [create.json.entry.id] } });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  const list = await req('GET', '/api/timetable', { token: hod });
  assert.equal(list.json.scope.canManageTimetable, true);
  assert.ok(list.json.timetable.some((e) => e.teacherId === 'T-102'), 'builder sees other teachers');
  const mine = await req('GET', '/api/timetable/mine', { token: hod });
  assert.ok(mine.json.timetable.every((e) => e.teacherId === 'T-101'), 'personal view still own');
  const audit = await req('GET', '/api/audit?search=timetable%20access%20GRANTED', { token: admin });
  assert.ok(JSON.stringify(audit.json).includes('GRANTED'), 'grant audited');
  const revoke = await req('PUT', '/api/admins/hod-tt', { token: admin, body: { canManageTimetable: false } });
  assert.equal(revoke.json.admin.canManageTimetable, false);
  const blocked = await req('POST', '/api/timetable', { token: hod, body: entry('Data Structures', '16:30', '17:20') });
  assert.equal(blocked.status, 403);
});

test('teacher timetable incharge: only granted teacher creates/publishes', async () => {
  const blocked = await req('POST', '/api/timetable', { token: teacher, body: entry('Data Structures', '17:30', '18:20') });
  assert.equal(blocked.status, 403);
  const grant = await req('PUT', '/api/teachers/T-101', { token: admin, body: { permissions: { canManageTimetable: true } } });
  assert.equal(grant.status, 200, JSON.stringify(grant.json));
  assert.equal(grant.json.teacher.permissions.canManageTimetable, true);
  const create = await req('POST', '/api/timetable', { token: teacher, body: entry('Data Structures', '17:30', '18:20') });
  assert.equal(create.status, 200, JSON.stringify(create.json));
  const list = await req('GET', '/api/timetable', { token: teacher });
  assert.equal(list.status, 200); assert.equal(list.json.scope.canManageTimetable, true);
  const revoke = await req('PUT', '/api/teachers/T-101', { token: admin, body: { permissions: { canManageTimetable: false } } });
  assert.equal(revoke.json.teacher.permissions.canManageTimetable, false);
  const blocked2 = await req('POST', '/api/timetable', { token: teacher, body: entry('Data Structures', '18:30', '19:20') });
  assert.equal(blocked2.status, 403);
});
