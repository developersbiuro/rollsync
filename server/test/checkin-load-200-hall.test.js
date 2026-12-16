'use strict';
/* Owner 2026-12-17: Hall upgrade: 200 students, teacher-selected 50 m radius.
   Simulate 200 simultaneous GPS check-ins spread across a hall:
   no duplicates, none lost, radius enforced by backend. */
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
const canonical = (loc) => `loc:v1:${Number(loc.latitude).toFixed(7)}:${Number(loc.longitude).toFixed(7)}:${Number(loc.accuracyM).toFixed(1)}:${loc.capturedAt}:${loc.mock === true ? 1 : 0}`;
const signCheckIn = (key, message, loc) => crypto.sign('sha256',
  Buffer.from(`${message}:loc:${crypto.createHash('sha256').update(canonical(loc)).digest('hex')}`),
  { key, dsaEncoding: 'der' }).toString('base64');
const fix = (acc = 4, metresNorth = 1) => ({ latitude: 31.4504 + metresNorth / 111320, longitude: 73.135, accuracyM: acc, capturedAt: new Date().toISOString() });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('200 hall students check in simultaneously within teacher-selected 50m radius', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  assert.ok(admin && teacher);
  const scope = { department: 'Information Technology', session: '2023-2027', shift: 'Evening', program: 'BS-IT', semester: '7th' };
  const N = 200;
  const rows = Array.from({ length: N }, (_, i) => ({
    name: `Load Student ${i + 1}`, collegeRoll: `95${String(i + 1).padStart(4, '0')}`,
    phone: `0300-${String(1000000 + i)}`, email: `hall${i + 1}@example.com`, ...scope,
  }));
  const bulk = await req('POST', '/api/students/bulk', { token: admin, body: { students: rows } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.json).slice(0, 400));

  /* Each student: login (temp password = College Roll), set own
     password, register bound device. Batched setup, then the
     check-in burst itself is fully simultaneous. */
  const students = [];
  for (let i = 0; i < N; i += 10) {
    const batch = await Promise.all(rows.slice(i, i + 10).map(async (r) => {
      const token = await login('/api/auth/student-login', { collegeRoll: r.collegeRoll, password: r.collegeRoll });
      assert.ok(token, `login ${r.collegeRoll}`);
      const ch = await req('POST', '/api/auth/change-password', { token, body: { currentPassword: r.collegeRoll, newPassword: 'Student#123' } });
      assert.equal(ch.status, 200, JSON.stringify(ch.json));
      const key = newKey();
      const reg = await req('POST', '/api/digital-attendance/devices/register', { token, body: { platform: 'android', publicKey: key.publicPem } });
      assert.equal(reg.status, 200, JSON.stringify(reg.json));
      return { ...r, token, key };
    }));
    students.push(...batch);
  }
  assert.equal(students.length, N);

  const nowPk = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const hh = String(nowPk.getUTCHours()).padStart(2, '0');
  const mm = String(nowPk.getUTCMinutes()).padStart(2, '0');
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    ...scope, subject: 'Programming Fundamentals', teacherId: 'T-101',
    date: today(), startTime: `${hh}:${mm}`, endTime: '23:59', reason: '200-student hall load test lecture',
  } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const opened = await req('POST', `/api/lectures/${mk.json.lecture.id}/open`,
    { token: teacher, body: { radiusM: 30, teacherLocation: { latitude: 31.4504, longitude: 73.135, accuracyM: 3, capturedAt: new Date().toISOString() } } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  const sessionId = opened.json.automaticAttendance.session.id;
  assert.equal(opened.json.automaticAttendance.geofenceConfigured, true);
  assert.equal(opened.json.automaticAttendance.session.radiusM, 30);
  const sessionId0 = opened.json.automaticAttendance.session.id;
  /* Invalid radius refused; teacher upgrades 30 -> 50 m for the
     big hall while active (audited), location refreshed. */
  const badRadius = await req('POST', `/api/digital-attendance/sessions/${sessionId0}/centre`,
    { token: teacher, body: { radiusM: 500, teacherLocation: { latitude: 31.4504, longitude: 73.135, accuracyM: 3, capturedAt: new Date().toISOString() } } });
  assert.equal(badRadius.status, 400, JSON.stringify(badRadius.json));
  const upgraded = await req('POST', `/api/digital-attendance/sessions/${sessionId0}/centre`,
    { token: teacher, body: { radiusM: 50, teacherLocation: { latitude: 31.4504, longitude: 73.135, accuracyM: 3, capturedAt: new Date().toISOString() } } });
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.json));
  assert.equal(upgraded.json.session.radiusM, 50);

  async function tap(st, acc, keySuffix, metresNorth = 1) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st.token, body: { sessionId, devicePublicKey: st.key.publicPem } });
    assert.equal(ch.status, 200, JSON.stringify(ch.json));
    if (ch.json.alreadyVerified) return { status: 200, json: { decision: 'Digitally Verified', alreadyVerified: true } };
    const location = fix(acc, metresNorth);
    return req('POST', '/api/digital-attendance/check-in', { token: st.token, body: {
      challengeId: ch.json.challengeId,
      signature: signCheckIn(st.key.privateKey, ch.json.message, location),
      idempotencyKey: `load-${st.collegeRoll}-${keySuffix}`, location,
    } });
  }

  /* Location not detected / poor accuracy first: Pending, not
     Absent, and the retry below still verifies (no duplicate). */
  const poor = await tap(students[0], 40, 'poor');
  assert.equal(poor.json.decision, 'Pending', JSON.stringify(poor.json));

  const t0 = Date.now();
  const results = await Promise.all(students.map((st, i) => tap(st, 4, 'burst', 1 + (i % 40)))); // spread 1-40 m across the hall
  const elapsedMs = Date.now() - t0;
  const verified = results.filter((r) => r.json && r.json.decision === 'Digitally Verified');
  const rateLimited = results.filter((r) => r.status === 429);
  assert.equal(rateLimited.length, 0, 'no student rate-limited in a 200-student burst');
  assert.equal(verified.length, N, `expected ${N} verified, got ${verified.length}: ${JSON.stringify(results.filter((r) => !r.json || r.json.decision !== 'Digitally Verified').slice(0, 3))}`);
  assert.ok(elapsedMs < 60000, `burst took ${elapsedMs}ms`);

  /* Teacher live list: exactly 200 verified (plus demo students
     enrolled in the same class as No Check-in). */
  const status = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  assert.equal(status.json.counts['Digitally Verified'], N, JSON.stringify(status.json.counts));
  const rosterVerified = status.json.roster.filter((x) => x.status === 'Digitally Verified');
  assert.equal(rosterVerified.length, N);
  assert.equal(new Set(rosterVerified.map((x) => x.collegeRoll)).size, N, 'no duplicate verified rows');

  /* Duplicate tap after success: same result, count unchanged. */
  const again = await tap(students[1], 4, 'again');
  assert.equal(again.json.decision, 'Digitally Verified', JSON.stringify(again.json));
  const status2 = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  assert.equal(status2.json.counts['Digitally Verified'], N, 'duplicate tap created no second record');
  console.log(`[load-200] burst ${elapsedMs}ms for ${N} simultaneous hall check-ins`);
});
