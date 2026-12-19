'use strict';
/* Owner 2026-12-19 Student app redesign: My Academics (own
   enrollment + credit units), Security & Devices self-service
   replacement/lost requests (never auto-activate), role guards. */
delete process.env.MONGO_URI;
process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED = 'true';
const crypto = require('crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const STUDENT_APP = { 'X-RollSync-Client': 'app', 'X-RollSync-App': 'student', 'User-Agent': 'Mozilla/5.0 RollSyncStudent/1.0.3' };
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('student academics + security devices self-service', async () => {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicSpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const login = await req('POST', '/api/auth/student-login', {
    headers: STUDENT_APP,
    body: { collegeRoll: '232838', password: '113536', devicePublicKey: publicSpki },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const token = login.json.token;

  const acad = await req('GET', '/api/student/academics', { token });
  assert.equal(acad.status, 200, JSON.stringify(acad.json));
  assert.equal(acad.json.enrollment.collegeRoll, '232838');
  assert.ok(Array.isArray(acad.json.subjects));
  assert.equal(acad.json.semester.teachingWeeks, 16);
  acad.json.subjects.forEach((x) => {
    if (x.creditHours) assert.equal(x.requiredUnits, x.creditHours * acad.json.semester.lectureUnitsPerCreditHour);
  });

  const mine = await req('GET', '/api/digital-attendance/my-device', { token });
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  assert.ok(Array.isArray(mine.json.devices));
  assert.ok(Array.isArray(mine.json.replacementRequests));

  const bad = await req('POST', '/api/digital-attendance/my-device/request', {
    token, body: { kind: 'replacement', category: 'New Mobile', explanation: 'x' },
  });
  assert.equal(bad.status, 400);

  const lost = await req('POST', '/api/digital-attendance/my-device/request', {
    token, body: { kind: 'lost', category: 'Lost', explanation: 'My mobile was lost in the college.' },
  });
  assert.equal(lost.status, 202, JSON.stringify(lost.json));
  assert.equal(lost.json.request.status, 'Pending');

  const dup = await req('POST', '/api/digital-attendance/my-device/request', {
    token, body: { kind: 'lost', category: 'Lost', explanation: 'Reporting the same lost mobile again.' },
  });
  assert.equal(dup.status, 409);

  const mine2 = await req('GET', '/api/digital-attendance/my-device', { token });
  assert.ok(mine2.json.replacementRequests.some((r) => r.id === lost.json.request.id && r.status === 'Pending'));
  assert.ok(mine2.json.securityActivity.some((x) => x.type === 'device-lost-reported'));

  const teacher = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  assert.equal(teacher.status, 200);
  const tAcad = await req('GET', '/api/student/academics', { token: teacher.json.token });
  assert.equal(tAcad.status, 403);
  const tDev = await req('GET', '/api/digital-attendance/my-device', { token: teacher.json.token });
  assert.equal(tDev.status, 403);
});
