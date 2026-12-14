'use strict';
/* Owner 2026-12-12: teacher edit (in-scope), mistaken-registration
   delete WITH Super Admin approval, history guard. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const SCOPE = { department: 'Information Technology', session: '2023-2027', shift: 'Evening', program: 'BS-IT', semester: '7th', email: 'student@example.com' };
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('teacher edit + delete approval workflow', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } })).json.token;
  assert.ok(admin && teacher, 'logins');

  // Mistaken registration (no attendance) in teacher scope.
  const mk = async (roll) => (await req('POST', '/api/students', { token: admin, body: { name: `Mistake ${roll}`, collegeRoll: roll, gcRoll: `9${roll}`, phone: '0300-0000021', email: 'student@example.com', ...SCOPE } })).json.student;
  const s1 = await mk('920001'); const s2 = await mk('920002'); const s3 = await mk('920003');

  // Teacher edits in-scope student.
  const edit = await req('PUT', `/api/students/${s1.id}`, { token: teacher, body: { name: 'Mistake Fixed', phone: '0300-0000022' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.student.name, 'Mistake Fixed');
  // Teacher cannot deactivate via edit.
  const flip = await req('PUT', `/api/students/${s1.id}`, { token: teacher, body: { active: false } });
  assert.equal(flip.status, 403);
  // Teacher cannot edit out-of-scope (a session she is not assigned).
  const oosStu = (await req('POST', '/api/students', { token: admin, body: { name: 'Out Scope', collegeRoll: '920009', gcRoll: '9920009', phone: '0300-0000029', email: 'student@example.com', ...SCOPE, session: '2024-2028', semester: '1st' } })).json.student;
  const oos = await req('PUT', `/api/students/${oosStu.id}`, { token: teacher, body: { name: 'Nope' } });
  assert.equal(oos.status, 403, JSON.stringify(oos.json));

  // Teacher delete = request, student stays until approval.
  const rq = await req('POST', `/api/students/${s1.id}/delete-request`, { token: teacher, body: { reason: 'galti se register' } });
  assert.equal(rq.status, 200, JSON.stringify(rq.json));
  assert.equal(rq.json.request.status, 'Pending');
  const still = await req('GET', '/api/students?search=920001', { token: admin });
  assert.ok(JSON.stringify(still.json).includes('920001'), 'student stays before approval');
  // Teacher cannot approve own request / direct delete.
  assert.equal((await req('POST', `/api/student-delete-requests/${rq.json.request.id}/approve`, { token: teacher, body: {} })).status, 403);
  assert.equal((await req('DELETE', `/api/students/${s2.id}`, { token: teacher })).status, 403);

  // Super Admin approves → deleted.
  const ap = await req('POST', `/api/student-delete-requests/${rq.json.request.id}/approve`, { token: admin, body: {} });
  assert.equal(ap.status, 200, JSON.stringify(ap.json));
  const gone = await req('GET', '/api/students?search=920001', { token: admin });
  assert.ok(!JSON.stringify(gone.json).includes('Mistake Fixed'), 'deleted after approval');

  // Reject path: student stays.
  const rq2 = await req('POST', `/api/students/${s2.id}/delete-request`, { token: teacher, body: {} });
  const rj = await req('POST', `/api/student-delete-requests/${rq2.json.request.id}/reject`, { token: admin, body: {} });
  assert.equal(rj.status, 200);
  assert.equal(rj.json.request.status, 'Rejected');
  const kept = await req('GET', '/api/students?search=920002', { token: admin });
  assert.ok(JSON.stringify(kept.json).includes('920002'));

  // History guard: ST-1 has attendance — request approve blocked + direct blocked.
  const rq3 = await req('POST', '/api/students/ST-1/delete-request', { token: teacher, body: {} });
  assert.equal(rq3.status, 200, JSON.stringify(rq3.json));
  const blocked = await req('POST', `/api/student-delete-requests/${rq3.json.request.id}/approve`, { token: admin, body: {} });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /Deactivate/);
  assert.equal((await req('DELETE', '/api/students/ST-1', { token: admin })).status, 409);

  // Super Admin direct delete (no history) works.
  const direct = await req('DELETE', `/api/students/${s3.id}`, { token: admin });
  assert.equal(direct.status, 200, JSON.stringify(direct.json));
});
