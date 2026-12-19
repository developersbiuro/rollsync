'use strict';
/* Owner 2026-12-19 Teacher Portal sidebar cleanup: student
   registration Admin-only server-side, Security sessions/login
   history/logout-others, timetable period derivation. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('teacher cannot register students; security + timetable period work', async () => {
  const t1 = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  assert.equal(t1.status, 200, JSON.stringify(t1.json));
  const token = t1.json.token;
  const t2 = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  assert.equal(t2.status, 200);

  const create = await req('POST', '/api/students', { token, body: { name: 'X', collegeRoll: '999001', phone: '03000000000', email: 'x@example.com', department: 'Information Technology', session: '2023-2027', shift: 'Evening' } });
  assert.equal(create.status, 403, JSON.stringify(create.json));
  const bulk = await req('POST', '/api/students/bulk', { token, body: { students: [] } });
  assert.equal(bulk.status, 403);

  const sec = await req('GET', '/api/auth/security', { token });
  assert.equal(sec.status, 200, JSON.stringify(sec.json));
  assert.ok(sec.json.sessions.length >= 2);
  assert.ok(sec.json.sessions.some((x) => x.current));
  assert.ok(!JSON.stringify(sec.json).includes(token), 'token must not leak');
  assert.ok(Array.isArray(sec.json.loginHistory));

  const out = await req('POST', '/api/auth/logout-others', { token, body: {} });
  assert.equal(out.status, 200);
  const sec2 = await req('GET', '/api/auth/security', { token });
  assert.equal(sec2.json.sessions.length, 1);
  assert.ok(sec2.json.sessions[0].current);

  const tt = await req('GET', '/api/timetable/mine', { token });
  assert.equal(tt.status, 200);
  assert.ok(Array.isArray(tt.json.timetable));
  tt.json.timetable.forEach((e) => assert.ok('period' in e));
});
