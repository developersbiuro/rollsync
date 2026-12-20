'use strict';
/* Laptop opener: desktop centre refused (156 m and even a good
   claimed accuracy), student Pending neutral + attempt NOT
   consumed, phone pairing code lifecycle (valid/expired/reused/
   wrong teacher/student/brute force), centre set from phone,
   pending student re-evaluates and verifies, far = Outside,
   coarse = Pending, audit without coordinates. */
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
const fix = (lat, lng, acc = 4, extra = {}) => ({ latitude: lat, longitude: lng, accuracyM: acc, capturedAt: new Date().toISOString(), ...extra });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('laptop centre pending + phone pairing sets centre', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const otherTeacher = await login('/api/auth/teacher-login', { teacherId: 'T-102', password: 'Bilal#102' });
  const students = [];
  for (const [roll, gc] of [['232838', '113536'], ['232839', '113537'], ['232840', '113538']]) {
    const token = await login('/api/auth/student-login', { collegeRoll: roll, password: gc });
    const key = newKey();
    assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token, body: { platform: 'android', publicKey: key.publicPem } })).status, 200);
    students.push({ roll, token, key });
  }
  const [stA, stB, stC] = students;
  async function tap(st, sessionId, location, idem) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st.token, body: { sessionId } });
    if (ch.status !== 200 || ch.json.alreadyVerified) return ch;
    return req('POST', '/api/digital-attendance/check-in', { token: st.token, body: {
      challengeId: ch.json.challengeId, signature: signCheckIn(st.key.privateKey, ch.json.message, location),
      idempotencyKey: idem, location } });
  }
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    department: 'Information Technology', session: '2023-2027', shift: 'Evening',
    subject: 'Programming Fundamentals', teacherId: 'T-101', date: today(),
    startTime: '00:01', endTime: '23:59', reason: 'Laptop pairing test lecture' } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const lectureId = mk.json.lecture.id;

  /* Teacher opens from laptop: 156 m desktop fix refused. */
  const opened = await req('POST', `/api/lectures/${lectureId}/open`, { token: teacher,
    body: { radiusM: 10, teacherLocation: fix(31.4504, 73.135, 156, { deviceType: 'desktop' }) } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  const aa = opened.json.automaticAttendance;
  assert.equal(aa.attendanceMode, 'fallback-only');
  assert.equal(aa.session.centreStatus, 'pending');
  assert.equal(aa.session.centreAccuracyM, 156);
  assert.equal(aa.session.gpsCentreChip, 'GPS centre: not set');
  assert.match(aa.session.teacherCentreWarning, /Set it from your phone/);
  const sessionId = aa.session.id;
  /* Owner 2026-12-20: My Lectures row/banner needs centre state. */
  const mine = await req('GET', '/api/lectures/mine?status=Open', { token: teacher });
  const mineRow = (mine.json.lectures || []).find((l) => l.id === lectureId);
  assert.ok(mineRow && mineRow.gpsCentre, 'Open lecture row carries gpsCentre');
  assert.equal(mineRow.gpsCentre.centreStatus, 'pending');
  assert.equal(mineRow.gpsCentre.gpsCentreChip, 'GPS centre: not set');
  assert.equal(mineRow.gpsCentre.centrePairingAvailable, true);

  /* Even a desktop fix claiming 5 m is never a centre. */
  const desktopGood = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 5, { deviceType: 'desktop' }), radiusM: 10 } });
  assert.equal(desktopGood.status, 422, JSON.stringify(desktopGood.json));
  assert.equal(desktopGood.json.code, 'TEACHER_LOCATION_DESKTOP');

  /* Student next to laptop: Pending, neutral, attempt not used. */
  const pending = await tap(stA, sessionId, fix(31.45041, 73.13501, 4, { deviceType: 'phone' }), 'lap-a-1');
  assert.equal(pending.json.decision, 'Pending', JSON.stringify(pending.json));
  assert.equal(pending.json.attempts, 0);
  assert.equal(pending.json.attemptCounted, false);
  assert.match(pending.json.message, /Waiting for your teacher to set the class location/);
  assert.doesNotMatch(pending.json.message, /window|classroom-centre|156/);
  const elig = await req('GET', '/api/digital-attendance/eligible', { token: stA.token });
  const row = elig.json.lectures.find((l) => l.sessionId === sessionId);
  assert.equal(row.attempts, 0);
  assert.equal(row.checkInAvailable, true);

  /* Pairing code lifecycle. */
  const pair1 = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre-pairing`, { token: teacher, body: {} });
  assert.equal(pair1.status, 200, JSON.stringify(pair1.json));
  assert.match(pair1.json.code, /^\d{6}$/);
  assert.match(pair1.json.qrPayload, /^rollsync-centre:v1:/);
  /* One-tap: in-app notification to same teacher, no code inside;
     pending endpoint only for that teacher. */
  const notifs = await req('GET', '/api/notifications?limit=50', { token: teacher });
  const pairNotif = (notifs.json.notifications || []).find((n) => n.type === 'centre-pairing');
  assert.ok(pairNotif, 'centre-pairing notification sent');
  assert.ok(!pairNotif.message.includes(pair1.json.code), 'no code in notification');
  const pend = await req('GET', '/api/digital-attendance/centre-pairing/pending', { token: teacher });
  assert.equal(pend.json.pending.pairingId, pair1.json.pairingId);
  const pendOther = await req('GET', '/api/digital-attendance/centre-pairing/pending', { token: otherTeacher });
  assert.equal(pendOther.json.pending, null);
  /* student cannot redeem */
  const byStudent = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: stA.token, body: { code: pair1.json.code, sessionId, location: fix(31.4504, 73.135, 4, { deviceType: 'phone' }) } });
  assert.equal(byStudent.status, 403);
  /* wrong teacher cannot redeem */
  const byOther = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: otherTeacher, body: { code: pair1.json.code, sessionId, location: fix(31.4504, 73.135, 4, { deviceType: 'phone' }) } });
  assert.equal(byOther.status, 403, JSON.stringify(byOther.json));
  assert.equal(byOther.json.code, 'PAIRING_WRONG_TEACHER');
  /* poor phone fix does not burn code */
  const poor = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: teacher, body: { code: pair1.json.code, sessionId, location: fix(31.4504, 73.135, 900, { deviceType: 'phone' }) } });
  assert.equal(poor.status, 422, JSON.stringify(poor.json));
  /* same teacher phone sets centre */
  const redeemed = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: teacher, body: { pairingId: pair1.json.pairingId, location: fix(31.4504, 73.135, 6, { deviceType: 'phone' }) } });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  assert.equal(redeemed.json.session.centreSource, 'paired-phone');
  assert.equal(redeemed.json.session.centreAccuracyM, 6);
  assert.match(redeemed.json.message, /Location set from your phone — accuracy 6 m/);
  assert.ok(!JSON.stringify(redeemed.json).includes('31.4504'), 'no centre coordinates exposed');
  /* reused code refused */
  const reused = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: teacher, body: { code: pair1.json.code, sessionId, location: fix(31.4504, 73.135, 6, { deviceType: 'phone' }) } });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.code, 'PAIRING_CODE_USED');

  /* Pending student retries -> verified (not stuck). */
  const verified = await tap(stA, sessionId, fix(31.45041, 73.13501, 4, { deviceType: 'phone' }), 'lap-a-2');
  assert.equal(verified.json.decision, 'Digitally Verified', JSON.stringify(verified.json));
  assert.equal(verified.json.attempts, 1);
  /* far student Outside; coarse student Pending */
  const far = await tap(stB, sessionId, fix(31.4604, 73.135, 4, { deviceType: 'phone' }), 'lap-b-1');
  assert.equal(far.json.decision, 'Outside Geofence', JSON.stringify(far.json));
  const coarse = await tap(stC, sessionId, fix(31.45041, 73.13501, 400, { deviceType: 'phone' }), 'lap-c-1');
  assert.equal(coarse.json.decision, 'Pending', JSON.stringify(coarse.json));

  /* Expired + brute force on a fresh pairing. */
  const pair2 = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre-pairing`, { token: teacher, body: {} });
  assert.equal(pair2.status, 200);
  const wrong = pair2.json.code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) {
    const bad = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
      { token: teacher, body: { code: wrong, sessionId, location: fix(31.4504, 73.135, 6, { deviceType: 'phone' }) } });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
  }
  const locked = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: teacher, body: { code: pair2.json.code, sessionId, location: fix(31.4504, 73.135, 6, { deviceType: 'phone' }) } });
  assert.ok([409, 429].includes(locked.status), JSON.stringify(locked.json));

  /* Expired code refused. */
  process.env.CENTRE_PAIRING_TTL_MS = '1';
  const pair3 = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre-pairing`, { token: teacher, body: {} });
  delete process.env.CENTRE_PAIRING_TTL_MS;
  await new Promise((r) => setTimeout(r, 10));
  const expired = await req('POST', '/api/digital-attendance/centre-pairing/redeem',
    { token: teacher, body: { code: pair3.json.code, sessionId, location: fix(31.4504, 73.135, 6, { deviceType: 'phone' }) } });
  assert.equal(expired.status, 410, JSON.stringify(expired.json));
  assert.equal(expired.json.code, 'PAIRING_CODE_EXPIRED');

  /* Audit: pairing centre entry exists, no coordinates/code. */
  const audit = await req('GET', '/api/audit?type=digital-attendance-centre-paired-phone&limit=10', { token: admin });
  assert.equal(audit.status, 200, JSON.stringify(audit.json).slice(0, 300));
  const entries = audit.json.audit || audit.json.entries || [];
  assert.ok(entries.length >= 1, 'paired-phone audit entry');
  assert.ok(!JSON.stringify(entries).includes('31.4504'), 'audit has no coordinates');
  assert.ok(!JSON.stringify(entries).includes(pair1.json.code), 'audit has no pairing code');
});
