'use strict';
/* Phase2 GPS G1-G14: centre accuracy warning + preserve last good,
   fallback-only opener + Admin/HOD centre, wrong-place flag OFF by
   default, heuristics to Under Review, attempt limit + Outside
   alert, Pending review confirm (per/bulk, Leave preserved),
   radius/allowance badge, Late from openedAt, reopen fresh
   session + centre purge, proxy dedupe aggregate, invalid radius
   400. Real-phone script: docs/GPS-PHONE-TEST.md (NOT RUN). */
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
const fix = (lat, lng, acc = 4, capturedAt = new Date().toISOString()) => ({ latitude: lat, longitude: lng, accuracyM: acc, capturedAt });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('phase2 GPS: fallback opener, centre preserve, heuristics, limits, review, reopen', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const otherTeacher = await login('/api/auth/teacher-login', { teacherId: 'T-102', password: 'Bilal#102' });
  const rolls = [['232838', '113536'], ['232839', '113537'], ['232840', '113538'], ['232841', '113539']];
  const students = [];
  for (const [roll, gc] of rolls) {
    const token = await login('/api/auth/student-login', { collegeRoll: roll, password: gc });
    const key = newKey();
    assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token, body: { platform: 'android', publicKey: key.publicPem } })).status, 200);
    students.push({ roll, token, key });
  }
  const [stA, stB, stC, stD] = students;
  async function tap(st, sessionId, location, idem) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st.token, body: { sessionId } });
    if (ch.status !== 200) return ch;
    if (ch.json.alreadyVerified) return ch;
    return req('POST', '/api/digital-attendance/check-in', { token: st.token, body: {
      challengeId: ch.json.challengeId, signature: signCheckIn(st.key.privateKey, ch.json.message, location),
      idempotencyKey: idem, location } });
  }

  /* Lecture scheduled long ago today; opened NOW. Late must count
     from openedAt (G9), so an immediate check-in is Present. */
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    department: 'Information Technology', session: '2023-2027', shift: 'Evening',
    subject: 'Programming Fundamentals', teacherId: 'T-101', date: today(),
    startTime: '00:01', endTime: '23:59', reason: 'Phase2 GPS test lecture' } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const lectureId = mk.json.lecture.id;

  /* Cross: invalid radius = 400, lecture not opened. */
  const badRadius = await req('POST', `/api/lectures/${lectureId}/open`, { token: teacher, body: { radiusM: 15, teacherLocation: fix(31.4504, 73.135, 5) } });
  assert.equal(badRadius.status, 400, JSON.stringify(badRadius.json));

  /* G2: desktop/no-GPS opener — lecture opens fallback-only. */
  const opened = await req('POST', `/api/lectures/${lectureId}/open`, { token: teacher, body: { radiusM: 10 } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  const aa = opened.json.automaticAttendance;
  assert.equal(aa.attendanceMode, 'fallback-only');
  assert.match(aa.attendanceModeLabel, /Fallback only/);
  assert.equal(aa.session.centreStatus, 'pending');
  const sessionId = aa.session.id;
  const pending0 = await tap(stA, sessionId, fix(31.45041, 73.13501), 'p2-a-1');
  assert.equal(pending0.json.decision, 'Pending', JSON.stringify(pending0.json));
  assert.equal(pending0.json.attempts, 0, 'centre-side failure does not consume a student attempt');
  assert.match(pending0.json.message, /Waiting for your teacher/);

  /* G2+G1: Admin/HOD opener sets centre from own device; accuracy
     45 m warns (>30) but is usable (refusal only >150). */
  const centred = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre`,
    { token: admin, body: { teacherLocation: fix(31.4504, 73.135, 45), radiusM: 10 } });
  assert.equal(centred.status, 200, JSON.stringify(centred.json));
  assert.equal(centred.json.centreSource, 'admin-location');
  assert.equal(centred.json.session.centreAccuracyM, 45);
  assert.match(centred.json.session.centreAccuracyWarning, /over 30 m/);
  assert.equal(centred.json.session.maxEffectiveRadiusM, 50);
  assert.ok(!JSON.stringify(centred.json).includes('31.4504'), 'centre coordinates never exposed');

  /* G1: failed update preserves last good centre. */
  const failed = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre`,
    { token: teacher, body: { teacherLocation: fix(31.4504, 73.135, 400), radiusM: 10 } });
  assert.equal(failed.status, 200, JSON.stringify(failed.json));
  assert.equal(failed.json.session.centrePreserved, true);
  assert.equal(failed.json.session.centreAccuracyM, 45);
  assert.match(failed.json.warning, /preserved/);

  /* G4 zero accuracy -> Under Review; G7 Outside x3 + limit 5. */
  const zero = await tap(stA, sessionId, fix(31.4504, 73.135, 0), 'p2-a-2');
  assert.equal(zero.json.decision, 'Exception Under Review', JSON.stringify(zero.json));
  let outside;
  for (let i = 0; i < 4; i++) {
    outside = await tap(stA, sessionId, fix(31.4604, 73.135, 4), `p2-a-out-${i}`);
    assert.equal(outside.json.decision, 'Outside Geofence', JSON.stringify(outside.json));
    assert.match(outside.json.message, /not proof you were absent/);
    assert.equal(outside.json.geofence.radiusM, 10);
    assert.ok(outside.json.geofence.effectiveRadiusM > 10, 'G8 allowance badge numbers');
  }
  assert.equal(outside.json.attempts, 5);
  const limited = await req('POST', '/api/digital-attendance/check-in/challenge', { token: stA.token, body: { sessionId } });
  assert.equal(limited.status, 429, JSON.stringify(limited.json));
  assert.equal(limited.json.code, 'ATTEMPT_LIMIT');
  const teacherNotifs = await req('GET', '/api/notifications?limit=50', { token: teacher });
  assert.ok((teacherNotifs.json.notifications || []).some((n) => n.type === 'gps-outside-repeated'), 'repeated Outside alert at 3');

  /* G4 identical-digest cluster: same exact fix, 3 students.
     First two verify (Present from openedAt, G9), third reviews. */
  const challenges = [];
  for (const st of [stB, stC, stD]) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st.token, body: { sessionId } });
    assert.equal(ch.status, 200, JSON.stringify(ch.json));
    challenges.push(ch.json);
  }
  const sameFix = fix(31.45041, 73.13501, 4);
  const cluster = [];
  for (let i = 0; i < 3; i++) {
    const st = [stB, stC, stD][i];
    cluster.push(await req('POST', '/api/digital-attendance/check-in', { token: st.token, body: {
      challengeId: challenges[i].challengeId,
      signature: signCheckIn(st.key.privateKey, challenges[i].message, sameFix),
      idempotencyKey: `p2-cluster-${i}`, location: sameFix } }));
  }
  assert.equal(cluster[0].json.decision, 'Digitally Verified', JSON.stringify(cluster[0].json));
  assert.equal(cluster[0].json.attendanceStatus, 'Present', 'Late counted from actual openedAt, not 00:01 schedule');
  assert.equal(cluster[1].json.decision, 'Digitally Verified', JSON.stringify(cluster[1].json));
  assert.equal(cluster[2].json.decision, 'Exception Under Review', JSON.stringify(cluster[2].json));
  assert.match(cluster[2].json.message, /flag only/);

  /* G7: Verified never downgraded via review endpoint. */
  const status1 = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  const verifiedDecision = status1.json.decisions.find((d) => d.collegeRoll === '232839');
  const downgrade = await req('POST', `/api/digital-attendance/decisions/${verifiedDecision.id}/review`,
    { token: admin, body: { status: 'Outside Geofence', reason: 'try downgrade' } });
  assert.equal(downgrade.status, 409, JSON.stringify(downgrade.json));

  /* G6 Pending list scope + per confirm; Leave preserved for stD. */
  const pendingList = await req('GET', '/api/digital-attendance/pending-reviews', { token: teacher });
  assert.equal(pendingList.status, 200, JSON.stringify(pendingList.json));
  const rowA = pendingList.json.pendingReviews.find((r) => r.collegeRoll === '232838');
  const rowD = pendingList.json.pendingReviews.find((r) => r.collegeRoll === '232841');
  assert.ok(rowA && rowD, JSON.stringify(pendingList.json.pendingReviews.map((r) => r.collegeRoll)));
  assert.equal((await req('POST', `/api/digital-attendance/decisions/${rowA.id}/confirm`,
    { token: otherTeacher, body: { status: 'Present', reason: 'not my class' } })).status, 403);
  assert.equal((await req('POST', `/api/digital-attendance/decisions/${rowA.id}/confirm`,
    { token: teacher, body: { status: 'Present', reason: '' } })).status, 400);
  const confirmed = await req('POST', `/api/digital-attendance/decisions/${rowA.id}/confirm`,
    { token: teacher, body: { status: 'Present', reason: 'Student was in class; GPS drifted.' } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.equal(confirmed.json.decision.attendanceStatus, 'Present');
  assert.equal(confirmed.json.decision.manualConfirmation.byRole, 'teacher');

  /* Mark stD Leave manually, then bulk-confirm must preserve it. */
  const leaveMark = await req('POST', '/api/attendance/mark', { token: teacher, body: {
    department: 'Information Technology', session: '2023-2027', shift: 'Evening',
    subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: 'ST-4', status: 'Leave', lectureId } });
  assert.ok([200, 400, 409].includes(leaveMark.status), JSON.stringify(leaveMark.json));
  const bulk = await req('POST', '/api/digital-attendance/pending-reviews/bulk-confirm',
    { token: admin, body: { decisionIds: [rowD.id], status: 'Late', reason: 'Bulk review in office.' } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.json));
  if (leaveMark.status === 200) {
    assert.equal(bulk.json.confirmed, 0, 'Leave preserved in bulk confirm');
    assert.equal(bulk.json.results[0].code, 'LEAVE_PROTECTED');
  } else {
    assert.equal(bulk.json.confirmed, 1, JSON.stringify(bulk.json));
  }

  /* G13 proxy dedupe aggregate: same bound key, two attempts. */
  for (let i = 0; i < 2; i++) {
    const r = await req('POST', '/api/digital-attendance/devices/register',
      { token: stB.token, body: { platform: 'android', publicKey: stA.key.publicPem } });
    assert.equal(r.status, 409);
  }
  const devices = await req('GET', '/api/digital-attendance/devices', { token: admin });
  const proxyForB = (devices.json.proxyAlerts || []).filter((a) => a.collegeRoll === '232839');
  assert.equal(proxyForB.length, 1, JSON.stringify(proxyForB));
  assert.equal(proxyForB[0].proxyCount, 2);

  /* G3 wrong-place flag: OFF by default, flag-only when enabled. */
  const statusCfg = await req('GET', '/api/digital-attendance/status', { token: admin });
  assert.equal(statusCfg.json.settings.wrongPlaceFlagEnabled, false);
  assert.equal(centred.json.session.wrongPlaceFlag, null);
  const room = await req('POST', '/api/academic/rooms', { token: admin, body: { name: 'P2-ROOM', type: 'Classroom', latitude: 31.4504, longitude: 73.135, radiusM: 10 } });
  assert.equal(room.status, 200, JSON.stringify(room.json));
  const bound = await req('POST', '/api/digital-attendance/sessions', { token: teacher, body: { lectureId, roomId: room.json.record.id } });
  assert.equal(bound.status, 200, JSON.stringify(bound.json));
  await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { wrongPlaceFlagEnabled: true } } });
  const farCentre = await req('POST', `/api/digital-attendance/sessions/${sessionId}/centre`,
    { token: teacher, body: { teacherLocation: fix(31.4604, 73.135, 5), radiusM: 10 } });
  /* Flag only: centre still applies, attendance not blocked. */
  assert.equal(farCentre.status, 200, JSON.stringify(farCentre.json));
  assert.equal(farCentre.json.session.centreStatus, 'ready');
  assert.equal(farCentre.json.session.wrongPlaceFlag.flagged, true, JSON.stringify(farCentre.json.session.wrongPlaceFlag));
  assert.ok(!JSON.stringify(farCentre.json.session.wrongPlaceFlag).includes('31.'));
  await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { wrongPlaceFlagEnabled: false } } });

  /* G11+G14 close purges centre, close idempotent, reopen fresh. */
  const closed = await req('POST', `/api/lectures/${lectureId}/close`, { token: teacher, body: { confirm: true } });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  assert.equal(closed.json.automaticAttendance.session.centreCoordsPurged, true);
  assert.ok(!JSON.stringify(closed.json).includes('31.4604'));
  const closeAgain = await req('POST', `/api/digital-attendance/sessions/${sessionId}/close`, { token: teacher, body: {} });
  assert.equal(closeAgain.status, 200);
  assert.equal(closeAgain.json.alreadyClosed, true);
  const reopened = await req('POST', `/api/lectures/${lectureId}/reopen`,
    { token: teacher, body: { reason: 'Phase2 reopen test', radiusM: 20, teacherLocation: fix(31.4504, 73.135, 8) } });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
  const newSession = reopened.json.automaticAttendance.session;
  assert.notEqual(newSession.id, sessionId, 'fresh GPS session on reopen');
  assert.equal(reopened.json.automaticAttendance.reopenedSession, true);
  assert.equal(newSession.radiusM, 20);
  assert.equal(newSession.centreStatus, 'ready');
  assert.equal(newSession.centreAccuracyM, 8);

  /* G4 captured-before-challenge heuristic on the fresh session. */
  const chEarly = await req('POST', '/api/digital-attendance/check-in/challenge', { token: stD.token, body: { sessionId: newSession.id } });
  if (chEarly.status === 200 && !chEarly.json.alreadyVerified) {
    const earlyFix = fix(31.45041, 73.13501, 4, new Date(Date.now() - 10000).toISOString());
    const early = await req('POST', '/api/digital-attendance/check-in', { token: stD.token, body: {
      challengeId: chEarly.json.challengeId,
      signature: signCheckIn(stD.key.privateKey, chEarly.json.message, earlyFix),
      idempotencyKey: 'p2-early-1', location: earlyFix } });
    assert.equal(early.json.decision, 'Exception Under Review', JSON.stringify(early.json));
  }

  /* Audit carries old/new accuracy+radius+source, no coordinates. */
  const audit = await req('GET', '/api/audit?limit=200', { token: admin });
  const auditText = JSON.stringify(audit.json);
  assert.ok(!auditText.includes('31.4504') && !auditText.includes('73.135'), 'no coordinates in audit');
  assert.match(auditText, /centre.*accuracy 45 m|accuracy .*45 m/);
});
