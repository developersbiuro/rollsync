'use strict';
/* Admin/HOD redesign (2026-12-19): dedicated Subject Catalogue API
   (never students), archive/restore, promotion history, RBAC, and
   owner rule: case-insensitive everywhere EXCEPT passwords. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');

let server; let base; let admin; let teacher;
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
before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'ADMIN', password: 'Admin#123' } })).json.token;
  teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 't-101', password: 'Ayesha#101' } })).json.token;
  assert.ok(admin, 'admin login ID case-insensitive');
  assert.ok(teacher, 'teacher login ID case-insensitive');
});
after(() => server && server.close());

test('password stays exact-case', async () => {
  assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'admin#123' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'ayesha#101' } })).status, 401);
});

test('subject catalogue: real subjects, search/filter/sort/pagination, no students', async () => {
  const created = await req('POST', '/api/subjects', { token: admin, body: { name: 'ZZ Catalogue Probe', code: 'ZZC-101', subjectType: 'Theory', creditHours: 3 } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const list = await req('GET', '/api/subjects?search=zzc-101', { token: admin });
  assert.equal(list.status, 200);
  assert.equal(list.json.total, 1, 'code search case-insensitive');
  assert.equal(list.json.subjects[0].name, 'ZZ Catalogue Probe');
  assert.ok(!('students' in list.json), 'catalogue payload has no students');
  assert.ok(list.json.summary.total >= 1 && list.json.summary.active >= 1);
  const byName = await req('GET', '/api/subjects?search=CATALOGUE%20PROBE&type=Theory&status=active&sort=code&page=1&pageSize=5', { token: admin });
  assert.equal(byName.json.total, 1);
  const dupCode = await req('POST', '/api/subjects', { token: admin, body: { name: 'ZZ Other Probe', code: 'zzc-101', subjectType: 'Theory', creditHours: 2 } });
  assert.equal(dupCode.status, 409, 'duplicate code different case refused');
  /* RBAC: teacher/student/anon cannot read or write catalogue */
  assert.equal((await req('GET', '/api/subjects', { token: teacher })).status, 403);
  assert.equal((await req('GET', '/api/subjects')).status, 401);
  assert.equal((await req('POST', '/api/subjects', { token: teacher, body: { name: 'Nope' } })).status, 403);
  /* archive + restore, audited, history preserved */
  const id = created.json.subject.id;
  const arch = await req('POST', `/api/subjects/${id}/archive`, { token: admin, body: {} });
  assert.equal(arch.json.subject.active, false);
  assert.equal((await req('GET', '/api/subjects?search=ZZC-101&status=inactive', { token: admin })).json.total, 1);
  const rest = await req('POST', `/api/subjects/${id}/archive`, { token: admin, body: { restore: true } });
  assert.equal(rest.json.subject.active, true);
});

test('rolls/emails uniqueness case-insensitive', async () => {
  const st = await req('POST', '/api/students', { token: admin, body: {
    name: 'ZZ Case Probe', collegeRoll: 'ZZCASE1', gcRoll: 'ZZGC1', phone: '0300-1234567',
    email: 'zzcase@example.com', department: 'Information Technology', program: 'BS-IT',
    semester: '7th', session: '2023-2027', shift: 'Evening' } });
  assert.equal(st.status, 200, JSON.stringify(st.json));
  const dupRoll = await req('POST', '/api/students', { token: admin, body: {
    name: 'ZZ Dup', collegeRoll: 'zzcase1', phone: '0300-1234568', email: 'zzdup@example.com',
    department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Evening' } });
  assert.equal(dupRoll.status, 409, 'college roll duplicate different case');
  const dupGc = await req('POST', '/api/students', { token: admin, body: {
    name: 'ZZ Dup GC', collegeRoll: 'ZZCASE2', gcRoll: 'zzgc1', phone: '0300-1234569', email: 'zzdupgc@example.com',
    department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Evening' } });
  assert.equal(dupGc.status, 409, 'GC roll duplicate different case');
  const dupEmail = await req('POST', '/api/students', { token: admin, body: {
    name: 'ZZ Dup Email', collegeRoll: 'ZZCASE3', phone: '0300-1234570', email: 'ZZCASE@EXAMPLE.COM',
    department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Evening' } });
  assert.equal(dupEmail.status, 409, 'email duplicate different case');
  const dupTeacher = await req('POST', '/api/teachers', { token: admin, body: {
    name: 'ZZ Dup Teacher', teacherId: 't-101', department: 'Information Technology', shift: 'Evening',
    password: 'Teacher#123', email: 'zzteacher@example.com' } });
  assert.equal(dupTeacher.status, 400, 'teacher ID duplicate different case');
});

test('promotion history endpoint admin-only', async () => {
  const r = await req('GET', '/api/classes/promotion-history', { token: admin });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.history));
  assert.equal((await req('GET', '/api/classes/promotion-history', { token: teacher })).status, 403);
});
