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

test('teacher start creates session + notifies; tap Check In verifies within teacher 10m', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const st = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  assert.ok(admin && teacher && st);
  const k = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register',
    { token: st, body: { platform: 'android', publicKey: k.publicPem } })).status, 200);

  /* Makeup lecture today (Scheduled) in the student's class, then
     teacher opens it WITH a poor location: session is created,
     centre Pending, students notified, check-in stays Pending. */
  const nowPk = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const hh = String(nowPk.getUTCHours()).padStart(2, '0');
  const mm = String(nowPk.getUTCMinutes()).padStart(2, '0');
  const end = new Date(nowPk.getTime() + 30 * 60000);
  const endTime = `${String(end.getUTCHours()).padStart(2, '0')}:${String(end.getUTCMinutes()).padStart(2, '0')}`;
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    department: 'Information Technology', session: '2023-2027',
    shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101',
    date: today(), startTime: `${hh}:${mm}`, endTime: endTime > `${hh}:${mm}` ? endTime : '23:59',
    reason: 'Automatic attendance test lecture',
  } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const lectureId = mk.json.lecture.id;

  const opened = await req('POST', `/api/lectures/${lectureId}/open`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 200) } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(opened.json.automaticAttendance.created, true);
  assert.equal(opened.json.automaticAttendance.geofenceConfigured, false);
  assert.match(opened.json.automaticAttendance.warning, /accuracy 200 m/);
  const sessionId = opened.json.automaticAttendance.session.id;
  assert.ok(!JSON.stringify(opened.json).includes('31.4504'), 'teacher coordinates must not be exposed');

  /* Enrolled student notified to tap Check In; Admin/HOD alerted. */
  const notifs = await req('GET', '/api/notifications?limit=50', { token: st });
  assert.ok((notifs.json.notifications || []).some((n) => n.type === 'automatic-attendance' && /tap Check In/i.test(n.title + n.message)),
    JSON.stringify(notifs.json).slice(0, 500));
  const adminNotifs = await req('GET', '/api/notifications?limit=50', { token: admin });
  assert.ok((adminNotifs.json.notifications || []).some((n) => n.type === 'geofence-not-configured'));

  /* Eligible shows Pending centre; tap with a good fix still
     Pending (fail-closed, no reliable centre, no fallback). */
  const elig = await req('GET', '/api/digital-attendance/eligible', { token: st });
  const row = elig.json.lectures.find((l) => l.sessionId === sessionId);
  assert.ok(row, JSON.stringify(elig.json));
  assert.equal(row.geofenceConfigured, false);
  async function tap(location, key) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
    assert.equal(ch.status, 200, JSON.stringify(ch.json));
    return req('POST', '/api/digital-attendance/check-in', { token: st,
      body: { challengeId: ch.json.challengeId, signature: signCheckIn(k.privateKey, ch.json.message, location), idempotencyKey: key, location } });
  }
  const pending = await tap(fix(31.45041, 73.13501), 'auto-pending-1');
  assert.equal(pending.json.decision, 'Pending', JSON.stringify(pending.json));
  assert.equal(pending.json.geofence.result, 'not-configured');

  /* Teacher retries/updates centre with a good fix (audited). */
  const poor = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 200) } });
  assert.equal(poor.status, 422);
  assert.equal(poor.json.code, 'TEACHER_LOCATION_POOR');
  /* Owner indoor case: teacher accuracy 145 m is usable now. */
  const updated = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 145) } });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.centreSource, 'teacher-location');
  assert.equal(updated.json.session.radiusM, 10);
  assert.ok(!JSON.stringify(updated.json).includes('31.4504'));

  /* Student taps Check In inside 10 m -> Verified + Present/Late.
     Concurrent duplicate taps converge to one record. */
  const chA = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
  const chB = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
  const locA = fix(31.45041, 73.13501); const locB = fix(31.45041, 73.13501);
  const [a, b] = await Promise.all([
    req('POST', '/api/digital-attendance/check-in', { token: st, body: { challengeId: chA.json.challengeId, signature: signCheckIn(k.privateKey, chA.json.message, locA), idempotencyKey: 'auto-a', location: locA } }),
    req('POST', '/api/digital-attendance/check-in', { token: st, body: { challengeId: chB.json.challengeId, signature: signCheckIn(k.privateKey, chB.json.message, locB), idempotencyKey: 'auto-b', location: locB } }),
  ]);
  assert.equal(a.json.decision, 'Digitally Verified', JSON.stringify(a.json));
  assert.equal(b.json.decision, 'Digitally Verified', JSON.stringify(b.json));
  assert.ok(['Present', 'Late'].includes(a.json.attendanceStatus || b.json.attendanceStatus));
  const status = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  assert.equal(status.json.counts['Digitally Verified'], 1, 'one decision per student/lecture');
  assert.equal(status.json.session.centreSource, 'teacher-location');

  /* Re-opening does not create a second session or re-notify. */
  const before2 = (await req('GET', '/api/notifications?limit=50', { token: st })).json.notifications
    .filter((n) => n.type === 'automatic-attendance').length;
  const again = await req('POST', `/api/lectures/${lectureId}/open`, { token: teacher, body: {} });
  assert.equal(again.json.automaticAttendance.alreadyOpen, true);
  assert.equal(again.json.automaticAttendance.session.id, sessionId);
  const after2 = (await req('GET', '/api/notifications?limit=50', { token: st })).json.notifications
    .filter((n) => n.type === 'automatic-attendance').length;
  assert.equal(after2, before2);

  /* One student <-> one bound mobile. */
  const st2 = await login('/api/auth/student-login', { collegeRoll: '232839', password: '113537' });
  const sameMobile = await req('POST', '/api/digital-attendance/devices/register',
    { token: st2, body: { platform: 'android', publicKey: k.publicPem } });
  assert.equal(sameMobile.status, 409);
  assert.equal(sameMobile.json.code, 'DEVICE_BOUND_OTHER_STUDENT');
  const boundChallenge = await req('POST', '/api/digital-attendance/check-in/challenge',
    { token: st2, body: { sessionId, devicePublicKey: k.publicPem } });
  assert.equal(boundChallenge.status, 403);
  assert.equal(boundChallenge.json.code, 'DEVICE_BOUND_OTHER_STUDENT');
  /* Proxy alert: teacher + Admin/HOD notified with student name. */
  const tNotifs = await req('GET', '/api/notifications?limit=50', { token: teacher });
  const proxy = (tNotifs.json.notifications || []).filter((n) => n.type === 'proxy-alert');
  assert.ok(proxy.length >= 1, JSON.stringify(tNotifs.json).slice(0, 600));
  assert.match(proxy[0].title, /Proxy alert/);
  assert.match(proxy[0].message, /232839/);
  assert.match(proxy[0].message, /bound to .*232838/);
  const aNotifs2 = await req('GET', '/api/notifications?limit=50', { token: admin });
  assert.ok((aNotifs2.json.notifications || []).some((n) => n.type === 'proxy-alert'));
  const devDash = await req('GET', '/api/digital-attendance/devices', { token: admin });
  assert.ok((devDash.json.proxyAlerts || []).length >= 1);
  /* Admin suspend -> blocked; re-activate -> allowed; revoke -> blocked. */
  const devices = await req('GET', '/api/digital-attendance/devices', { token: admin });
  const myDevice = devices.json.devices.find((d) => d.collegeRoll === '232838' && d.primary);
  assert.ok(myDevice);
  assert.equal((await req('POST', `/api/digital-attendance/devices/${myDevice.id}/suspend`, { token: teacher, body: {} })).status, 403);
  assert.equal((await req('POST', `/api/digital-attendance/devices/${myDevice.id}/suspend`, { token: admin, body: {} })).json.device.status, 'Suspended');
  const suspended = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
  assert.equal(suspended.json.code, 'DEVICE_SUSPENDED');
  assert.equal((await req('POST', `/api/digital-attendance/devices/${myDevice.id}/activate`, { token: admin, body: {} })).json.device.status, 'Active');
  /* Live teacher roster includes No Check-in students. */
  const live = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  assert.ok(live.json.counts.expected >= 2);
  assert.ok(live.json.roster.some((x) => x.status === 'No Check-in'));
  assert.ok(live.json.roster.some((x) => x.collegeRoll === '232838' && x.status === 'Digitally Verified'));

  /* Closing the lecture closes the session. */
  const closed = await req('POST', `/api/lectures/${lectureId}/close`, { token: teacher, body: { confirm: true } });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  assert.equal(closed.json.automaticAttendance.session.status, 'Closed');
});

test('future-dated lecture opened by teacher appears in student app with Check In', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const st = await login('/api/auth/student-login', { collegeRoll: '232839', password: '113537' });
  assert.ok(admin && teacher && st);
  const k = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register',
    { token: st, body: { platform: 'android', publicKey: k.publicPem } })).status, 200);
  const future = new Date(Date.now() + 4 * 86400000);
  const futureStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(future);
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    department: 'Information Technology', session: '2023-2027', shift: 'Evening',
    subject: 'Programming Fundamentals', teacherId: 'T-101', date: futureStr,
    startTime: '14:20', endTime: '15:10', reason: 'Future lecture check-in regression',
  } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const opened = await req('POST', `/api/lectures/${mk.json.lecture.id}/open`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 3) } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.ok(opened.json.automaticAttendance, 'opening a future lecture must create the GPS session');
  assert.equal(opened.json.automaticAttendance.created, true);
  const sessionId = opened.json.automaticAttendance.session.id;
  const elig = await req('GET', '/api/digital-attendance/eligible', { token: st });
  const row = elig.json.lectures.find((l) => l.sessionId === sessionId);
  assert.ok(row, JSON.stringify(elig.json));
  assert.equal(row.checkInAvailable, true);
  const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
  assert.equal(ch.status, 200, JSON.stringify(ch.json));
  const loc = fix(31.45041, 73.13501);
  const done = await req('POST', '/api/digital-attendance/check-in', { token: st,
    body: { challengeId: ch.json.challengeId, signature: signCheckIn(k.privateKey, ch.json.message, loc), idempotencyKey: 'future-1', location: loc } });
  assert.equal(done.json.decision, 'Digitally Verified', JSON.stringify(done.json));
});
