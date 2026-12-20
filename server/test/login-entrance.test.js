'use strict';
/* Owner 2026-12-17 "ye to login phir ho raha hai": entrance and
   bound-mobile restrictions enforced by the SERVER before a
   session exists — student web login refused, second student on
   a bound mobile login refused, staff refused in Student app,
   wrong entrance (/teacher vs /admin) refused, cached student
   web session refused. */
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
const WEB = { 'X-RollSync-Client': 'web', 'X-RollSync-App': 'web', 'User-Agent': 'Mozilla/5.0' };
const STUDENT_APP = { 'X-RollSync-Client': 'app', 'X-RollSync-App': 'student', 'User-Agent': 'Mozilla/5.0 RollSyncStudent/1.0.3' };
const TEACHER_APP = { 'X-RollSync-Client': 'app', 'X-RollSync-App': 'teacher', 'User-Agent': 'Mozilla/5.0 RollSyncTeacher/1.0.0' };
const ADMIN_APP = { 'X-RollSync-Client': 'app', 'X-RollSync-App': 'admin', 'User-Agent': 'Mozilla/5.0 RollSyncAdmin/1.0.0' };
const STAFF_APP = { 'X-RollSync-Client': 'app', 'X-RollSync-App': 'staff', 'User-Agent': 'Mozilla/5.0 RollSyncApp/1.0.8' };
function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKey,
    publicSpki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}
const signRegister = (key, publicSpki) => crypto.sign('sha256',
  Buffer.from(`rollsync-device-register:v1:${publicSpki}`),
  { key, dsaEncoding: 'der' }).toString('base64');

before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('entrances + bound mobile enforced at login', async () => {
  /* 1. Student login on web refused, even with right password. */
  const webStudent = await req('POST', '/api/auth/student-login', {
    headers: WEB, body: { collegeRoll: '232838', password: '113536' },
  });
  assert.equal(webStudent.status, 403, JSON.stringify(webStudent.json));
  assert.equal(webStudent.json.code, 'STUDENT_APP_ONLY');
  assert.ok(!webStudent.json.token);

  /* 2. Student login in staff app refused. */
  const staffStudent = await req('POST', '/api/auth/student-login', {
    headers: STAFF_APP, body: { collegeRoll: '232838', password: '113536' },
  });
  assert.equal(staffStudent.status, 403);
  assert.equal(staffStudent.json.code, 'STUDENT_APP_ONLY');

  /* 3. Staff login in Student app refused. */
  const teacherInStudent = await req('POST', '/api/auth/teacher-login', {
    headers: STUDENT_APP, body: { teacherId: 'T-101', password: 'Ayesha#101' },
  });
  assert.equal(teacherInStudent.status, 403);
  assert.equal(teacherInStudent.json.code, 'STAFF_NOT_IN_STUDENT_APP');
  const adminInStudent = await req('POST', '/api/auth/admin-login', {
    headers: STUDENT_APP, body: { adminId: 'admin', password: 'Admin#123' },
  });
  assert.equal(adminInStudent.status, 403);

  /* 4. Wrong entrance refused; right entrance works. */
  const teacherAtAdmin = await req('POST', '/api/auth/teacher-login', {
    headers: { ...WEB, 'X-RollSync-Entrance': 'admin' },
    body: { teacherId: 'T-101', password: 'Ayesha#101' },
  });
  assert.equal(teacherAtAdmin.status, 403);
  assert.equal(teacherAtAdmin.json.code, 'WRONG_ENTRANCE');
  const adminAtTeacher = await req('POST', '/api/auth/admin-login', {
    headers: { ...WEB, 'X-RollSync-Entrance': 'teacher' },
    body: { adminId: 'admin', password: 'Admin#123' },
  });
  assert.equal(adminAtTeacher.status, 403);
  assert.equal((await req('POST', '/api/auth/teacher-login', {
    headers: { ...WEB, 'X-RollSync-Entrance': 'teacher' },
    body: { teacherId: 'T-101', password: 'Ayesha#101' },
  })).status, 200);
  assert.equal((await req('POST', '/api/auth/admin-login', {
    headers: { ...WEB, 'X-RollSync-Entrance': 'admin' },
    body: { adminId: 'admin', password: 'Admin#123' },
  })).status, 200);

  /* 4b. Owner 2026-12-20: Teacher app teacher-only, Admin app
        Admin/HOD-only, /login entrance=teacher refuses admin. */
  assert.equal((await req('POST', '/api/auth/teacher-login', { headers: TEACHER_APP, body: { teacherId: 'T-101', password: 'Ayesha#101' } })).status, 200);
  const adminInTeacherApp = await req('POST', '/api/auth/admin-login', { headers: TEACHER_APP, body: { adminId: 'admin', password: 'Admin#123' } });
  assert.equal(adminInTeacherApp.status, 403); assert.equal(adminInTeacherApp.json.code, 'TEACHER_APP_ONLY');
  assert.equal((await req('POST', '/api/auth/admin-login', { headers: ADMIN_APP, body: { adminId: 'admin', password: 'Admin#123' } })).status, 200);
  const teacherInAdminApp = await req('POST', '/api/auth/teacher-login', { headers: ADMIN_APP, body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  assert.equal(teacherInAdminApp.status, 403); assert.equal(teacherInAdminApp.json.code, 'ADMIN_APP_ONLY');
  const studentInTeacherApp = await req('POST', '/api/auth/student-login', { headers: TEACHER_APP, body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(studentInTeacherApp.status, 403);

  /* 5. Student app login without device key refused. */
  const noKey = await req('POST', '/api/auth/student-login', {
    headers: STUDENT_APP, body: { collegeRoll: '232838', password: '113536' },
  });
  assert.equal(noKey.status, 403);
  assert.equal(noKey.json.code, 'DEVICE_KEY_REQUIRED');

  /* 6. First student binds this mobile (signed registration). */
  const mobile = newKey();
  const first = await req('POST', '/api/auth/student-login', {
    headers: STUDENT_APP,
    body: { collegeRoll: '232838', password: '113536', devicePublicKey: mobile.publicSpki },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const firstToken = first.json.token;
  assert.ok(firstToken);
  const unsigned = await req('POST', '/api/digital-attendance/devices/register', {
    token: firstToken, headers: STUDENT_APP,
    body: { platform: 'android', publicKey: mobile.publicSpki },
  });
  assert.equal(unsigned.status, 403, 'registration without signed challenge refused in Student app');
  const bound = await req('POST', '/api/digital-attendance/devices/register', {
    token: firstToken, headers: STUDENT_APP,
    body: {
      platform: 'android', publicKey: mobile.publicSpki,
      signature: signRegister(mobile.privateKey, mobile.publicSpki),
    },
  });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  assert.equal(bound.json.device.status, 'Active');

  /* 7. Second student on the SAME bound mobile: LOGIN refused,
        no session issued (owner strict rule). */
  const second = await req('POST', '/api/auth/student-login', {
    headers: STUDENT_APP,
    body: { collegeRoll: '232839', password: '113537', devicePublicKey: mobile.publicSpki },
  });
  assert.equal(second.status, 409, JSON.stringify(second.json));
  assert.equal(second.json.code, 'DEVICE_BOUND_OTHER_STUDENT');
  assert.ok(!second.json.token);

  /* 8. First student again on his own bound mobile: works. */
  const again = await req('POST', '/api/auth/student-login', {
    headers: STUDENT_APP,
    body: { collegeRoll: '232838', password: '113536', devicePublicKey: mobile.publicSpki },
  });
  assert.equal(again.status, 200);

  /* 9. Cached student session used from web refused. */
  const cachedWeb = await req('GET', '/api/auth/me', { token: firstToken, headers: WEB });
  assert.equal(cachedWeb.status, 403);
  assert.equal(cachedWeb.json.code, 'STUDENT_APP_ONLY');

  /* 10. Concurrent duplicate registrations converge to one device. */
  const mobile2 = newKey();
  const regBody = {
    platform: 'android', publicKey: mobile2.publicSpki,
    signature: signRegister(mobile2.privateKey, mobile2.publicSpki),
  };
  const [r1, r2] = await Promise.all([
    req('POST', '/api/digital-attendance/devices/register', { token: firstToken, headers: STUDENT_APP, body: regBody }),
    req('POST', '/api/digital-attendance/devices/register', { token: firstToken, headers: STUDENT_APP, body: regBody }),
  ]);
  assert.ok([200, 202].includes(r1.status) && [200, 202].includes(r2.status),
    `${r1.status} ${r2.status}`);
  assert.equal(r1.json.device.id, r2.json.device.id, 'one device record, not duplicates');
});
