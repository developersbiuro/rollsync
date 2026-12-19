'use strict';
/* Automatic GPS attendance (owner): teacher starts lecture ->
   backend creates session, 10 m radius from TEACHER location,
   notifies enrolled students. Student taps Check In himself
   (nothing marks on app open); backend verifies D+A<=10,
   accuracy<=5, age<=30, fail-closed Pending. Classroom centre
   is fallback only. */
delete process.env.MONGO_URI;
process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED = 'true';
const crypto = require('crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const login = async (path, body) => (await req('POST', path, { body })).json.token;
function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}
const canonical = (loc) => (!loc ? 'loc:v1:none'
  : `loc:v1:${Number(loc.latitude).toFixed(7)}:${Number(loc.longitude).toFixed(7)}:${Number(loc.accuracyM).toFixed(1)}:${loc.capturedAt}:${loc.mock === true ? 1 : 0}`);
const signCheckIn = (key, message, loc) => crypto.sign('sha256',
  Buffer.from(`${message}:loc:${crypto.createHash('sha256').update(canonical(loc)).digest('hex')}`),
  { key, dsaEncoding: 'der' }).toString('base64');
const fix = (lat, lng, acc = 4) => ({ latitude: lat, longitude: lng, accuracyM: acc, capturedAt: new Date().toISOString() });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('classroom geofence fields/history/monitoring + timeout reconciliation', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const st = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  assert.ok(admin && teacher && st);
  const roomRes = await req('POST', '/api/academic/rooms', { token: admin, body: { name: 'GPS-26', type: 'Classroom' } });
  assert.equal(roomRes.status, 200, JSON.stringify(roomRes.json));
  const room = roomRes.json.record;
  const fence = await req('POST', '/api/digital-attendance/geofences', { token: admin, body: {
    name: 'GPS Test Room', building: 'Main', buildingId: 'B1', floor: '1', roomId: room.id,
    roomNumber: room.name, latitude: 31.4504, longitude: 73.135, radiusM: 10,
    source: 'manual-map-pin', accuracyM: 12,
  } });
  assert.equal(fence.status, 200, JSON.stringify(fence.json));
  assert.equal(fence.json.geofence.sourceLabel, 'Classroom fallback — manual map pin (Admin verified pin, not GPS-verified)');
  assert.equal(fence.json.geofence.verificationStatus, 'Admin Verified');
  assert.equal(fence.json.geofence.history.length, 1);
  const edited = await req('PUT', `/api/digital-attendance/geofences/${fence.json.geofence.id}`,
    { token: admin, body: { radiusM: 20, reason: 'Large room measured.' } });
  assert.equal(edited.json.geofence.history.length, 2);
  const list = await req('GET', '/api/digital-attendance/geofences', { token: admin });
  assert.ok(list.json.monitoring.totalClassrooms >= 1);
  assert.ok(list.json.monitoring.configuredGeofences >= 1);
  assert.equal(list.json.centreSource, 'teacher-location', 'owner: teacher-device centre stays primary');

  const k = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register',
    { token: st, body: { platform: 'android', publicKey: k.publicPem } })).status, 200);
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    department: 'Information Technology', session: '2023-2027', shift: 'Evening',
    subject: 'Programming Fundamentals', teacherId: 'T-101', date: today(),
    startTime: '13:30', endTime: '14:20', reason: 'GPS reconciliation test',
  } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const opened = await req('POST', `/api/lectures/${mk.json.lecture.id}/open`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 145) } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  const sessionId = opened.json.automaticAttendance.session.id;

  const missing = await req('GET', '/api/digital-attendance/check-in/status?idempotencyKey=nope-1', { token: st });
  assert.equal(missing.json.found, false);

  const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
  const loc = fix(31.45041, 73.13501, 60);
  const body = { challengeId: ch.json.challengeId, signature: signCheckIn(k.privateKey, ch.json.message, loc),
    idempotencyKey: 'gps-recon-1', location: loc, diagnostics: { readings: 9, durationMs: 12000, bestAccuracyM: 60 } };
  const first = await req('POST', '/api/digital-attendance/check-in', { token: st, body });
  assert.equal(first.json.decision, 'Digitally Verified', JSON.stringify(first.json));
  /* Lost response -> same key replay + status reconciliation, no duplicate. */
  const replay = await req('POST', '/api/digital-attendance/check-in', { token: st, body });
  assert.equal(replay.json.idempotentReplay, true);
  assert.equal(replay.json.checkInId, first.json.checkInId);
  const status = await req('GET', `/api/digital-attendance/check-in/status?idempotencyKey=gps-recon-1&sessionId=${sessionId}`, { token: st });
  assert.equal(status.json.found, true);
  assert.equal(status.json.decision, 'Digitally Verified');
  assert.match(status.json.message, /Attendance confirmed/);
  const other = await login('/api/auth/student-login', { collegeRoll: '232839', password: '113537' });
  const foreign = await req('GET', '/api/digital-attendance/check-in/status?idempotencyKey=gps-recon-1', { token: other });
  assert.equal(foreign.json.found, false, 'another student cannot read this attempt');
});
