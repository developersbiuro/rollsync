'use strict';
/* Verified Digital Attendance: device registration (one primary,
   replacement via reviewed recovery), signed one-time challenge
   check-in, replay/idempotency, eligibility, participation
   challenge, decision engine. Flag explicitly ON in this file;
   default OFF is covered by digital-attendance-flag-off.test.js. */
delete process.env.MONGO_URI;
process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED = 'true';
const crypto = require('crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const EVENING = { department: 'Information Technology', session: '2023-2027', shift: 'Evening' };
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const studentLogin = async (roll, gc) => (await req('POST', '/api/auth/student-login', { body: { collegeRoll: roll, password: gc } })).json.token;
function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}
const sign = (privateKey, message) => crypto.sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
/* Phase B: check-in signatures bind the location (canonical form
   shared with server + client). */
const canonicalLocation = (location) => (!location ? 'loc:v1:none'
  : `loc:v1:${Number(location.latitude).toFixed(7)}:${Number(location.longitude).toFixed(7)}:${Number(location.accuracyM).toFixed(1)}:${location.capturedAt}:${location.mock === true ? 1 : 0}`);
const signCheckIn = (privateKey, message, location) => sign(privateKey,
  `${message}:loc:${crypto.createHash('sha256').update(canonicalLocation(location)).digest('hex')}`);
const INSIDE = () => ({ latitude: 31.45041, longitude: 73.13501, accuracyM: 4, capturedAt: new Date().toISOString() });
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('digital attendance: device, signed check-in, replay, recovery, participation', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
  const otherTeacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', password: 'Bilal#102' } })).json.token;
  const st1 = await studentLogin('232838', '113536');
  const st2 = await studentLogin('232839', '113537');
  const outsider = await studentLogin('232844', '113542');
  assert.ok(admin && teacher && otherTeacher && st1 && st2 && outsider);

  const cfg = await req('GET', '/api/digital-attendance/status', { token: st1 });
  assert.equal(cfg.json.digitalAttendanceEnabled, true);
  assert.match(cfg.json.note, /does not by itself prove physical classroom presence/);
  assert.equal(cfg.json.attestation.playIntegrityConfigured, false);

  // Non-student cannot register a device; bad key rejected.
  const k1 = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: teacher, body: { platform: 'android', publicKey: k1.publicPem } })).status, 403);
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st1, body: { platform: 'android', publicKey: 'not-a-key' } })).status, 400);
  const reg = await req('POST', '/api/digital-attendance/devices/register', { token: st1, body: { platform: 'android', label: 'Test phone', publicKey: k1.publicPem } });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  assert.equal(reg.json.device.status, 'Active');
  assert.equal(reg.json.device.primary, true);
  assert.ok(!JSON.stringify(reg.json).includes('BEGIN PUBLIC KEY'));

  // Open lecture + teacher starts digital session; other teacher cannot.
  const mark = await req('POST', '/api/attendance/mark', { token: admin, body: { ...EVENING, subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: 'ST-4', status: 'Present' } });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  const lectureId = mark.json.lecture.id;
  assert.equal((await req('POST', '/api/digital-attendance/sessions', { token: otherTeacher, body: { lectureId } })).status, 403);
  /* Phase B: GPS matches the exact classroom by unique ID. Create
     the room (with centre pin) and bind the session to it. */
  const room = await req('POST', '/api/academic/rooms', { token: admin, body: { name: 'IT-24', type: 'Classroom', latitude: 31.4504, longitude: 73.135, radiusM: 10 } });
  assert.equal(room.status, 200, JSON.stringify(room.json));
  const roomId = room.json.record.id;
  const sess = await req('POST', '/api/digital-attendance/sessions', { token: teacher, body: { lectureId, roomId } });
  assert.equal(sess.json.session.classroomId, roomId);
  assert.equal(sess.status, 200, JSON.stringify(sess.json));
  const sessionId = sess.json.session.id;
  const again = await req('POST', '/api/digital-attendance/sessions', { token: teacher, body: { lectureId } });
  assert.equal(again.json.alreadyOpen, true);

  // Eligible list: enrolled sees it, outsider does not.
  const elig = await req('GET', '/api/digital-attendance/eligible', { token: st1 });
  assert.equal(elig.json.lectures.length, 1);
  assert.equal((await req('GET', '/api/digital-attendance/eligible', { token: outsider })).json.lectures.length, 0);
  assert.equal((await req('POST', '/api/digital-attendance/check-in/challenge', { token: outsider, body: { sessionId } })).status, 409); // no device first

  // Bad signature rejected; good signature verifies + marks Present.
  const ch1 = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st1, body: { sessionId } });
  assert.equal(ch1.status, 200, JSON.stringify(ch1.json));
  const wrong = newKey();
  const bad = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch1.json.challengeId, signature: signCheckIn(wrong.privateKey, ch1.json.message, INSIDE()), idempotencyKey: 'bad-1', location: INSIDE() } });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.code, 'BAD_SIGNATURE');
  const ch2 = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st1, body: { sessionId } });
  const okLoc = INSIDE();
  const ok = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch2.json.challengeId, signature: signCheckIn(k1.privateKey, ch2.json.message, okLoc), idempotencyKey: 'ok-1', location: okLoc } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.decision, 'Digitally Verified');
  assert.ok(['Present', 'Late'].includes(ok.json.attendanceStatus));
  assert.match(ok.json.evidence, /Digital Check-in \+ Device Authentication/);
  // Idempotent retry + challenge replay both safe.
  const retry = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch2.json.challengeId, signature: signCheckIn(k1.privateKey, ch2.json.message, okLoc), idempotencyKey: 'ok-1', location: okLoc } });
  assert.equal(retry.json.idempotentReplay, true);
  const replay = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch2.json.challengeId, signature: signCheckIn(k1.privateKey, ch2.json.message, okLoc), idempotencyKey: 'ok-2', location: okLoc } });
  assert.equal(replay.status, 409);
  assert.equal(replay.json.code, 'CHALLENGE_REPLAYED');
  // Teacher monitor counts.
  const status = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  assert.equal(status.json.counts['Digitally Verified'], 1);

  // Replacement device: Pending + recovery; approve revokes old.
  const k2 = newKey();
  const reg2 = await req('POST', '/api/digital-attendance/devices/register', { token: st1, body: { platform: 'ios', publicKey: k2.publicPem, reason: 'Lost phone' } });
  assert.equal(reg2.status, 202, JSON.stringify(reg2.json));
  assert.equal(reg2.json.device.status, 'Pending');
  const recoveryId = reg2.json.recoveryRequest.id;
  // Owner 2026-12-19: assigned teacher may approve own-class student;
  // another teacher cannot, and only assigned teacher sees the request.
  assert.equal((await req('POST', `/api/digital-attendance/recovery/${recoveryId}/approve`, { token: otherTeacher, body: {} })).status, 403);
  const teacherList = await req('GET', '/api/digital-attendance/device-requests', { token: teacher });
  assert.ok(teacherList.json.pendingDevices.some((d) => d.id === reg2.json.device.id));
  const otherList = await req('GET', '/api/digital-attendance/device-requests', { token: otherTeacher });
  assert.ok(!otherList.json.pendingDevices.some((d) => d.id === reg2.json.device.id));
  const approved = await req('POST', `/api/digital-attendance/recovery/${recoveryId}/approve`, { token: teacher, body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.device.status, 'Active');
  const devices = await req('GET', '/api/digital-attendance/devices', { token: admin });
  assert.equal(devices.json.counts.Revoked, 1);
  assert.equal(devices.json.counts.Active, 1);
  // Direct Pending-device replacement approve (Admin UI button):
  // new mobile Pending -> approve revokes previous primary atomically.
  const kDirect = newKey();
  const reg3 = await req('POST', '/api/digital-attendance/devices/register', { token: st1, body: { platform: 'android', publicKey: kDirect.publicPem, reason: 'New mobile' } });
  assert.equal(reg3.status, 202, JSON.stringify(reg3.json));
  assert.equal((await req('POST', `/api/digital-attendance/devices/${reg3.json.device.id}/replacement/approve`, { token: otherTeacher, body: {} })).status, 403);
  const direct = await req('POST', `/api/digital-attendance/devices/${reg3.json.device.id}/replacement/approve`, { token: admin, body: {} });
  assert.equal(direct.status, 200, JSON.stringify(direct.json));
  assert.equal(direct.json.device.status, 'Active');
  assert.equal(direct.json.device.primary, true);
  const devices2 = await req('GET', '/api/digital-attendance/devices', { token: admin });
  assert.equal(devices2.json.devices.filter((d) => d.collegeRoll === '232838' && d.status === 'Active' && d.primary).length, 1);
  assert.equal(devices2.json.recoveryRequests[0].newDevice.id, reg3.json.device.id);

  // Phase B fail-closed: no location => Pending, never Verified;
  // a legacy unbound signature (location not signed) is refused.
  const stNoLoc = await studentLogin('232841', '113539');
  const kNoLoc = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: stNoLoc, body: { platform: 'android', publicKey: kNoLoc.publicPem } })).status, 200);
  const chNoLoc = await req('POST', '/api/digital-attendance/check-in/challenge', { token: stNoLoc, body: { sessionId } });
  const noLoc = await req('POST', '/api/digital-attendance/check-in', { token: stNoLoc, body: { challengeId: chNoLoc.json.challengeId, signature: signCheckIn(kNoLoc.privateKey, chNoLoc.json.message, null), idempotencyKey: 'noloc-1', location: null } });
  assert.equal(noLoc.json.decision, 'Pending', JSON.stringify(noLoc.json));
  assert.equal(noLoc.json.geofence.result, 'missing');
  const chUnbound = await req('POST', '/api/digital-attendance/check-in/challenge', { token: stNoLoc, body: { sessionId } });
  const unbound = await req('POST', '/api/digital-attendance/check-in', { token: stNoLoc, body: { challengeId: chUnbound.json.challengeId, signature: sign(kNoLoc.privateKey, chUnbound.json.message), idempotencyKey: 'unbound-1', location: INSIDE() } });
  assert.equal(unbound.status, 401);
  assert.equal(unbound.json.code, 'BAD_SIGNATURE');

  // Participation challenge: enable 1, st2 check-in goes Pending,
  // teacher issues, st2 signs, decision verifies.
  const set = await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { participationChallenges: 1 } } });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  const k3 = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st2, body: { platform: 'android', publicKey: k3.publicPem } })).status, 200);
  const ch3 = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st2, body: { sessionId } });
  const pLoc = INSIDE();
  const pending = await req('POST', '/api/digital-attendance/check-in', { token: st2, body: { challengeId: ch3.json.challengeId, signature: signCheckIn(k3.privateKey, ch3.json.message, pLoc), idempotencyKey: 'p-1', location: pLoc } });
  assert.equal(pending.json.geofence.result, 'inside', JSON.stringify(pending.json));
  assert.equal(pending.json.decision, 'Pending', JSON.stringify(pending.json));
  const st2Status = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  const decision = st2Status.json.decisions.find((d) => d.status === 'Pending' && d.collegeRoll === '232839');
  assert.ok(decision);
  const issued = await req('POST', '/api/digital-attendance/participation/issue', { token: teacher, body: { decisionId: decision.id } });
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  const pend = await req('GET', '/api/digital-attendance/participation/pending', { token: st2 });
  assert.equal(pend.json.challenges.length, 1);
  const responded = await req('POST', '/api/digital-attendance/participation/respond', { token: st2, body: { challengeId: pend.json.challenges[0].challengeId, signature: sign(k3.privateKey, pend.json.challenges[0].message) } });
  assert.equal(responded.json.decision, 'Digitally Verified', JSON.stringify(responded.json));

  // GPS geofence: admin-configured classroom, accuracy policy,
  // stale/mock/outside handling integrated into the decision.
  await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { participationChallenges: 0 } } });
  const geoBad = await req('POST', '/api/digital-attendance/geofences', { token: teacher, body: { name: 'X', latitude: 31.45, longitude: 73.13 } });
  assert.equal(geoBad.status, 403);
  const deptOnly = await req('POST', '/api/digital-attendance/geofences', { token: admin, body: { name: 'Dept fence', latitude: 31.4504, longitude: 73.135, department: 'Information Technology', policy: 'required' } });
  assert.equal(deptOnly.status, 400, 'a department-only fence must be refused — matching is by classroom ID');
  const fence = await req('POST', '/api/digital-attendance/geofences', { token: admin, body: { name: 'IT Classroom', building: 'Main', floor: '1', roomId, latitude: 31.4504, longitude: 73.135, policy: 'required' } });
  assert.equal(fence.status, 200, JSON.stringify(fence.json));
  assert.equal(fence.json.geofence.radiusM, 10);
  assert.equal(fence.json.geofence.roomId, roomId);
  const dupFence = await req('POST', '/api/digital-attendance/geofences', { token: admin, body: { name: 'Second fence', roomId, latitude: 31.4504, longitude: 73.135 } });
  assert.equal(dupFence.status, 409, 'second active fence for one classroom must be refused');
  const loosen = await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { geofence: { normalAccuracyM: 500 } } } });
  assert.equal(loosen.status, 400, 'GPS accuracy policy cannot be loosened beyond 150 m');
  const st3 = await studentLogin('232840', '113538');
  const k4 = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st3, body: { platform: 'android', publicKey: k4.publicPem } })).status, 200);
  async function geoCheckIn(location, key) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st3, body: { sessionId } });
    return req('POST', '/api/digital-attendance/check-in', { token: st3, body: { challengeId: ch.json.challengeId, signature: signCheckIn(k4.privateKey, ch.json.message, location), idempotencyKey: key, location } });
  }
  const nowIso = () => new Date().toISOString();
  const stale = await geoCheckIn({ latitude: 31.4604, longitude: 73.135, accuracyM: 4, capturedAt: new Date(Date.now() - 120000).toISOString() }, 'g-stale');
  assert.equal(stale.json.decision, 'Pending', JSON.stringify(stale.json));
  assert.equal(stale.json.geofence.result, 'stale');
  const outside = await geoCheckIn({ latitude: 31.4604, longitude: 73.135, accuracyM: 4, capturedAt: nowIso() }, 'g-out');
  assert.equal(outside.json.decision, 'Outside Geofence', JSON.stringify(outside.json));
  assert.equal(outside.json.geofence.result, 'outside');
  // Review-request workflow on the Outside Geofence decision.
  const elig3 = await req('GET', '/api/digital-attendance/eligible', { token: st3 });
  const decisionId = elig3.json.lectures[0].decisionId;
  assert.ok(decisionId);
  const rr = await req('POST', `/api/digital-attendance/decisions/${decisionId}/review-request`, { token: st3, body: { reason: 'I was in the classroom, GPS drifted.' } });
  assert.equal(rr.json.decision, 'Exception Under Review', JSON.stringify(rr.json));
  const queue = await req('GET', '/api/digital-attendance/review-requests', { token: admin });
  assert.equal(queue.json.reviewRequests.length, 1);
  const rrReject = await req('POST', `/api/digital-attendance/decisions/${decisionId}/review-request/reject`, { token: admin, body: { comment: 'Please check in again inside the classroom.' } });
  assert.equal(rrReject.json.reviewRequest.status, 'Rejected');
  const mock = await geoCheckIn({ latitude: 31.4504, longitude: 73.135, accuracyM: 4, capturedAt: nowIso(), mock: true }, 'g-mock');
  assert.equal(mock.json.decision, 'Exception Under Review', JSON.stringify(mock.json));
  // Coarse accuracy cannot verify someone far away. (Fresh student:
  // Phase2 G7 caps GPS attempts at 5 per student per lecture.)
  const stFar = stNoLoc;
  const kFar = kNoLoc;
  async function geoCheckInFar(location, key) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: stFar, body: { sessionId } });
    return req('POST', '/api/digital-attendance/check-in', { token: stFar, body: { challengeId: ch.json.challengeId, signature: signCheckIn(kFar.privateKey, ch.json.message, location), idempotencyKey: key, location } });
  }
  const farCoarse = await geoCheckInFar({ latitude: 31.4554, longitude: 73.135, accuracyM: 60, capturedAt: nowIso() }, 'g-far-coarse');
  assert.equal(farCoarse.json.decision, 'Outside Geofence', JSON.stringify(farCoarse.json));
  // Truly unusable accuracy stays Pending.
  const unusable = await geoCheckInFar({ latitude: 31.4504, longitude: 73.135, accuracyM: 300, capturedAt: nowIso() }, 'g-unusable');
  assert.equal(unusable.json.decision, 'Pending', JSON.stringify(unusable.json));
  // Indoor-practical: coarse accuracy in the classroom verifies.
  const poor = await geoCheckIn({ latitude: 31.4504, longitude: 73.135, accuracyM: 60, capturedAt: nowIso() }, 'g-poor');
  assert.equal(poor.json.decision, 'Digitally Verified', JSON.stringify(poor.json));
  assert.equal(poor.json.geofence.result, 'inside');
  assert.ok(!JSON.stringify(poor.json).includes('31.4504'), 'raw coordinates must not be stored/returned');
  assert.match(poor.json.message, /Location-based attendance verified/);
  const noReason = await req('PUT', `/api/digital-attendance/geofences/${fence.json.geofence.id}`, { token: admin, body: { radiusM: 20 } });
  assert.equal(noReason.status, 400);
  /* Phase2 G14: fallback radius is whitelist-only (10/20/30/50). */
  const badRadius = await req('PUT', `/api/digital-attendance/geofences/${fence.json.geofence.id}`, { token: admin, body: { radiusM: 15, reason: 'Classroom is larger than first measured.' } });
  assert.equal(badRadius.status, 400, JSON.stringify(badRadius.json));
  const edited = await req('PUT', `/api/digital-attendance/geofences/${fence.json.geofence.id}`, { token: admin, body: { radiusM: 20, reason: 'Classroom is larger than first measured.' } });
  assert.equal(edited.json.geofence.radiusM, 20, JSON.stringify(edited.json));
  const winSet = await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { checkInWindow: { openBeforeMinutes: 5, closeAfterMinutes: 15 } } } });
  assert.equal(winSet.status, 200, JSON.stringify(winSet.json));

  // Close session; further challenge refused.
  assert.equal((await req('POST', `/api/digital-attendance/sessions/${sessionId}/close`, { token: teacher, body: {} })).status, 200);
  assert.equal((await req('POST', '/api/digital-attendance/check-in/challenge', { token: st2, body: { sessionId } })).status, 409);
});
