'use strict';
/* Owner 2026-12-14: GC Roll optional at student registration —
   new students receive it later. Empty allowed everywhere,
   uniqueness/format only when present, activation must not match
   an empty GC Roll, staff reset code activates instead. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const SCOPE = { department: 'Information Technology', session: '2024-2028', shift: 'Morning', program: 'BS-IT', semester: '1st' };
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('GC Roll optional: register, CSV, edit later, activation paths', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  assert.ok(admin);

  // Register without GC Roll.
  const a = await req('POST', '/api/students', { token: admin, body: { name: 'New One', collegeRoll: '930001', phone: '0300-9300001', email: 'new1@example.com', ...SCOPE } });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(a.json.student.gcRoll, '');

  // Second student also without GC Roll — empty is not a duplicate.
  const b = await req('POST', '/api/students', { token: admin, body: { name: 'New Two', collegeRoll: '930002', gcRoll: '', phone: '0300-9300002', email: 'new2@example.com', ...SCOPE } });
  assert.equal(b.status, 200, JSON.stringify(b.json));

  // Invalid format rejected; duplicate present GC Roll 409.
  const bad = await req('POST', '/api/students', { token: admin, body: { name: 'Bad', collegeRoll: '930003', gcRoll: 'bad roll!', phone: '0300-9300003', email: 'new3@example.com', ...SCOPE } });
  assert.equal(bad.status, 400);
  const c = await req('POST', '/api/students', { token: admin, body: { name: 'Has GC', collegeRoll: '930004', gcRoll: '930104', phone: '0300-9300004', email: 'new4@example.com', ...SCOPE } });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const dup = await req('POST', '/api/students', { token: admin, body: { name: 'Dup GC', collegeRoll: '930005', gcRoll: '930104', phone: '0300-9300005', email: 'new5@example.com', ...SCOPE } });
  assert.equal(dup.status, 409);

  // CSV bulk: blank gcRoll imports; duplicate gcRoll in file rejected per-row.
  const bulk = await req('POST', '/api/students/bulk', { token: admin, body: { students: [
    { name: 'Csv One', collegeRoll: '930006', phone: '0300-9300006', email: 'csv1@example.com', ...SCOPE },
    { name: 'Csv Two', collegeRoll: '930007', gcRoll: '930107', phone: '0300-9300007', email: 'csv2@example.com', ...SCOPE },
    { name: 'Csv Three', collegeRoll: '930008', gcRoll: '930107', phone: '0300-9300008', email: 'csv3@example.com', ...SCOPE },
  ] } });
  assert.equal(bulk.json.imported, 0, 'atomic import: one bad row imports none');
  assert.equal(bulk.json.results[2].ok, false);
  const bulk2 = await req('POST', '/api/students/bulk', { token: admin, body: { students: [
    { name: 'Csv One', collegeRoll: '930006', phone: '0300-9300006', email: 'csv1@example.com', ...SCOPE },
    { name: 'Csv Two', collegeRoll: '930007', gcRoll: '930107', phone: '0300-9300007', email: 'csv2@example.com', ...SCOPE },
  ] } });
  assert.equal(bulk2.json.imported, 2, JSON.stringify(bulk2.json));

  // Activation with empty GC Roll must NOT match an empty record.
  const actEmpty = await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '930001', gcRoll: '', newPassword: 'NewPass#1' } });
  assert.equal(actEmpty.status, 400);
  assert.match(actEmpty.json.error, /not been added yet/);

  // Staff-issued reset code activates instead.
  const issue = await req('POST', `/api/students/${a.json.student.id}/issue-reset-code`, { token: admin, body: {} });
  assert.equal(issue.status, 200, JSON.stringify(issue.json));
  const reset = await req('POST', '/api/auth/student-reset-password', { body: { collegeRoll: '930001', code: issue.json.code, newPassword: 'NewPass#1' } });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));
  const login = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '930001', password: 'NewPass#1' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));

  // GC Roll added later via edit; duplicate via edit 409.
  const edit = await req('PUT', `/api/students/${b.json.student.id}`, { token: admin, body: { gcRoll: '930102' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.student.gcRoll, '930102');
  const editDup = await req('PUT', `/api/students/${c.json.student.id}`, { token: admin, body: { gcRoll: '930102' } });
  assert.equal(editDup.status, 409);

  // Temporary password = College Roll: first login works, portal
  // is gated until a new strong password is set.
  const tempLogin = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '930002', password: '930002' } });
  assert.equal(tempLogin.status, 200, JSON.stringify(tempLogin.json));
  assert.equal(tempLogin.json.student.mustChangePassword, true);
  const gated = await req('GET', `/api/student/${b.json.student.id}/summary`, { token: tempLogin.json.token });
  assert.equal(gated.status, 403);
  const weak = await req('POST', '/api/auth/change-password', { token: tempLogin.json.token, body: { currentPassword: '930002', newPassword: 'short1' } });
  assert.equal(weak.status, 400);
  const changed = await req('POST', '/api/auth/change-password', { token: tempLogin.json.token, body: { currentPassword: '930002', newPassword: 'Strong#2026' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  const open = await req('GET', `/api/student/${b.json.student.id}/summary`, { token: tempLogin.json.token });
  assert.equal(open.status, 200, JSON.stringify(open.json));
  // Temporary password no longer works; new one does.
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '930002', password: '930002' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '930002', password: 'Strong#2026' } })).status, 200);
});
