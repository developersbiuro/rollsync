'use strict';
/* Owner 2026-12-24: "Admin/hod student register kre to edit b kr
   sake" — Admin + HOD edit students (incl. GC Roll added later),
   teacher edit 403, duplicate College Roll rejected. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const SCOPE = { department: 'Information Technology', session: '2023-2027', shift: 'Evening', program: 'BS-IT', semester: '7th' };
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('admin + hod can edit student, teacher cannot', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } })).json.token;
  assert.ok(admin && teacher, 'logins');
  // Register WITHOUT GC Roll (optional, added later via Edit).
  const created = await req('POST', '/api/students', { token: admin, body: { name: 'Edit Me', collegeRoll: '930001', phone: '0300-0000031', email: 'edit930001@example.com', ...SCOPE } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const st = created.json.student;
  const other = (await req('POST', '/api/students', { token: admin, body: { name: 'Other', collegeRoll: '930002', phone: '0300-0000032', email: 'edit930002@example.com', ...SCOPE } })).json.student;

  // Admin edit + GC Roll added later.
  const admEdit = await req('PUT', `/api/students/${st.id}`, { token: admin, body: { name: 'Edited By Admin', gcRoll: '9930001' } });
  assert.equal(admEdit.status, 200, JSON.stringify(admEdit.json));
  assert.equal(admEdit.json.student.name, 'Edited By Admin');
  assert.equal(admEdit.json.student.gcRoll, '9930001');

  // HOD (admin account, hod role) edit.
  const hodCreate = await req('POST', '/api/admins', { token: admin, body: { name: 'HOD Edit Test', loginId: 'hod-edit', email: 'hod-edit@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  assert.equal(hodCreate.status, 200, JSON.stringify(hodCreate.json));
  const hod = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-edit', password: 'Hod#1234' } })).json.token;
  assert.ok(hod, 'hod login');
  assert.equal((await req('POST', '/api/auth/change-password', { token: hod, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } })).status, 200);
  const hodEdit = await req('PUT', `/api/students/${st.id}`, { token: hod, body: { phone: '0300-0000033' } });
  assert.equal(hodEdit.status, 200, JSON.stringify(hodEdit.json));

  // Teacher edit refused.
  const tEdit = await req('PUT', `/api/students/${st.id}`, { token: teacher, body: { name: 'Nope' } });
  assert.equal(tEdit.status, 403, JSON.stringify(tEdit.json));

  // Duplicate College Roll (case-insensitive) rejected.
  const dup = await req('PUT', `/api/students/${st.id}`, { token: admin, body: { collegeRoll: other.collegeRoll.toLowerCase() } });
  assert.equal(dup.status, 409, JSON.stringify(dup.json));
});
