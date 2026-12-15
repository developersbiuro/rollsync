'use strict';
/* Fingerprint hardware-independent layer: flag OFF default, device
   credentials hashed/revocable, enrollment mapping, session + event
   validation chain, idempotency, duplicate, closed session,
   unauthorized teacher, QR still active. No hardware simulated in
   production code — events here are controlled API test events. */
delete process.env.MONGO_URI;
delete process.env.FINGERPRINT_ATTENDANCE_ENABLED;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const SCOPE = { department: 'Information Technology', session: '2023-2027', shift: 'Evening' };
async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.FINGERPRINT_ATTENDANCE_ENABLED; server && server.close(); });

test('fingerprint layer: flag, devices, enrollment, session, events', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
  assert.ok(admin && teacher);

  // Flag OFF: status honest, sessions/events refused, QR unaffected.
  const st = await req('GET', '/api/fingerprint/status', { token: admin });
  assert.equal(st.json.fingerprintEnabled, false);
  assert.equal(st.json.qrAttendanceActive, true);

  // Device register: secret shown once, never in list.
  const dev = await req('POST', '/api/fingerprint/devices', { token: admin, body: { name: 'IT Lab Reader 1', location: 'IT Lab' } });
  assert.equal(dev.status, 200, JSON.stringify(dev.json));
  const deviceId = dev.json.device.id; const secret = dev.json.deviceSecret;
  assert.ok(secret && secret.length >= 32);
  const list = await req('GET', '/api/fingerprint/devices', { token: admin });
  assert.ok(!JSON.stringify(list.json).includes(secret));
  // Teacher cannot manage devices/enrollments.
  assert.equal((await req('POST', '/api/fingerprint/devices', { token: teacher, body: { name: 'X' } })).status, 403);
  assert.equal((await req('POST', '/api/fingerprint/enrollments', { token: teacher, body: { studentId: 'ST-1', biometricUserId: 'B1' } })).status, 403);

  // Enrollment mapping + duplicate biometric id blocked.
  const enr = await req('POST', '/api/fingerprint/enrollments', { token: admin, body: { studentId: 'ST-1', biometricUserId: 'BIO-1', status: 'Enrolled' } });
  assert.equal(enr.status, 200, JSON.stringify(enr.json));
  assert.equal((await req('POST', '/api/fingerprint/enrollments', { token: admin, body: { studentId: 'ST-2', biometricUserId: 'BIO-1', status: 'Enrolled' } })).status, 409);

  // Instant open lecture via admin manual mark (existing flow).
  const mark = await req('POST', '/api/attendance/mark', { token: admin, body: { ...SCOPE, subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: 'ST-2', status: 'Present' } });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  assert.equal(mark.json.record.attendanceSource, 'Manual');
  const lectureId = mark.json.lecture.id;

  // Session refused while flag OFF; enable for controlled test.
  assert.equal((await req('POST', '/api/fingerprint/sessions', { token: admin, body: { lectureId, deviceId } })).status, 503);
  process.env.FINGERPRINT_ATTENDANCE_ENABLED = 'true';
  const sess = await req('POST', '/api/fingerprint/sessions', { token: teacher, body: { lectureId, deviceId } });
  assert.equal(sess.status, 200, JSON.stringify(sess.json));
  const sessionId = sess.json.session.id;

  const ev = (extra = {}) => ({ eventId: `EV-${Math.random()}`, sessionId, biometricUserId: 'BIO-1', verified: true, timestamp: new Date().toISOString(), ...extra });
  const devHeaders = { 'x-device-id': deviceId, 'x-device-secret': secret };
  // Bad credential, stale timestamp, unverified, unknown finger.
  assert.equal((await req('POST', '/api/fingerprint/events', { headers: { 'x-device-id': deviceId, 'x-device-secret': 'wrong' }, body: ev() })).status, 401);
  assert.equal((await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: ev({ timestamp: new Date(Date.now() - 3600e3).toISOString() }) })).status, 400);
  assert.equal((await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: ev({ verified: false }) })).status, 400);
  assert.equal((await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: ev({ biometricUserId: 'BIO-UNKNOWN' }) })).status, 404);
  // Successful mark + source.
  const okEv = ev();
  const ok = await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: okEv });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.marked, true);
  assert.equal(ok.json.record.attendanceSource, 'Fingerprint');
  // Same event resent: idempotent. New event same student: duplicate.
  const again = await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: okEv });
  assert.equal(again.json.alreadyProcessed, true);
  const dup = await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: ev() });
  assert.equal(dup.json.duplicate, true);
  // Session counts.
  const view = await req('GET', `/api/fingerprint/sessions/${sessionId}`, { token: teacher });
  assert.equal(view.json.counts.scanned, 1);
  // End session: further events rejected.
  assert.equal((await req('POST', `/api/fingerprint/sessions/${sessionId}/end`, { token: teacher, body: {} })).status, 200);
  assert.equal((await req('POST', '/api/fingerprint/events', { headers: devHeaders, body: ev() })).status, 409);
  // Revoke credential: heartbeat/events now 401.
  assert.equal((await req('POST', `/api/fingerprint/devices/${deviceId}/revoke-credential`, { token: admin, body: {} })).status, 200);
  assert.equal((await req('POST', '/api/fingerprint/heartbeat', { headers: devHeaders, body: {} })).status, 401);
  delete process.env.FINGERPRINT_ATTENDANCE_ENABLED;
});
