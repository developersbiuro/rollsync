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
  const sess = await req('POST', '/api/digital-attendance/sessions', { token: teacher, body: { lectureId } });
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
  const bad = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch1.json.challengeId, signature: sign(wrong.privateKey, ch1.json.message), idempotencyKey: 'bad-1' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.code, 'BAD_SIGNATURE');
  const ch2 = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st1, body: { sessionId } });
  const ok = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch2.json.challengeId, signature: sign(k1.privateKey, ch2.json.message), idempotencyKey: 'ok-1' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.decision, 'Digitally Verified');
  assert.ok(['Present', 'Late'].includes(ok.json.attendanceStatus));
  assert.match(ok.json.evidence, /Digital Check-in \+ Device Authentication/);
  // Idempotent retry + challenge replay both safe.
  const retry = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch2.json.challengeId, signature: sign(k1.privateKey, ch2.json.message), idempotencyKey: 'ok-1' } });
  assert.equal(retry.json.idempotentReplay, true);
  const replay = await req('POST', '/api/digital-attendance/check-in', { token: st1, body: { challengeId: ch2.json.challengeId, signature: sign(k1.privateKey, ch2.json.message), idempotencyKey: 'ok-2' } });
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
  assert.equal((await req('POST', `/api/digital-attendance/recovery/${recoveryId}/approve`, { token: teacher, body: {} })).status, 403);
  const approved = await req('POST', `/api/digital-attendance/recovery/${recoveryId}/approve`, { token: admin, body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.device.status, 'Active');
  const devices = await req('GET', '/api/digital-attendance/devices', { token: admin });
  assert.equal(devices.json.counts.Revoked, 1);
  assert.equal(devices.json.counts.Active, 1);

  // Participation challenge: enable 1, st2 check-in goes Pending,
  // teacher issues, st2 signs, decision verifies.
  const set = await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { participationChallenges: 1 } } });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  const k3 = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st2, body: { platform: 'android', publicKey: k3.publicPem } })).status, 200);
  const ch3 = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st2, body: { sessionId } });
  const pending = await req('POST', '/api/digital-attendance/check-in', { token: st2, body: { challengeId: ch3.json.challengeId, signature: sign(k3.privateKey, ch3.json.message), idempotencyKey: 'p-1' } });
  assert.equal(pending.json.decision, 'Pending', JSON.stringify(pending.json));
  const st2Status = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: teacher });
  const decision = st2Status.json.decisions.find((d) => d.status === 'Pending');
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
  const fence = await req('POST', '/api/digital-attendance/geofences', { token: admin, body: { name: 'IT Classroom', building: 'Main', floor: '1', room: '', latitude: 31.4504, longitude: 73.135, department: 'Information Technology', policy: 'required' } });
  assert.equal(fence.status, 200, JSON.stringify(fence.json));
  assert.equal(fence.json.geofence.radiusM, 10);
  const st3 = await studentLogin('232840', '113538');
  const k4 = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st3, body: { platform: 'android', publicKey: k4.publicPem } })).status, 200);
  async function geoCheckIn(location, key) {
    const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st3, body: { sessionId } });
    return req('POST', '/api/digital-attendance/check-in', { token: st3, body: { challengeId: ch.json.challengeId, signature: sign(k4.privateKey, ch.json.message), idempotencyKey: key, location } });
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
  const poor = await geoCheckIn({ latitude: 31.4504, longitude: 73.135, accuracyM: 20, capturedAt: nowIso() }, 'g-poor');
  assert.equal(poor.json.decision, 'Pending', JSON.stringify(poor.json));
  const boundary = await geoCheckIn({ latitude: 31.450472, longitude: 73.135, accuracyM: 4, capturedAt: nowIso() }, 'g-boundary');
  assert.equal(boundary.json.decision, 'Pending', JSON.stringify(boundary.json));
  const inside = await geoCheckIn({ latitude: 31.45041, longitude: 73.13501, accuracyM: 4, capturedAt: nowIso() }, 'g-in');
  assert.equal(inside.json.decision, 'Digitally Verified', JSON.stringify(inside.json));
  assert.equal(inside.json.geofence.result, 'inside');
  assert.ok(!JSON.stringify(inside.json).includes('31.45041'), 'raw coordinates must not be stored/returned');
  assert.match(inside.json.message, /Location-based attendance verified/);
  const noReason = await req('PUT', `/api/digital-attendance/geofences/${fence.json.geofence.id}`, { token: admin, body: { radiusM: 15 } });
  assert.equal(noReason.status, 400);
  const edited = await req('PUT', `/api/digital-attendance/geofences/${fence.json.geofence.id}`, { token: admin, body: { radiusM: 15, reason: 'Classroom is larger than first measured.' } });
  assert.equal(edited.json.geofence.radiusM, 15, JSON.stringify(edited.json));
  const winSet = await req('POST', '/api/settings', { token: admin, body: { digitalAttendance: { checkInWindow: { openBeforeMinutes: 5, closeAfterMinutes: 15 } } } });
  assert.equal(winSet.status, 200, JSON.stringify(winSet.json));

  // Close session; further challenge refused.
  assert.equal((await req('POST', `/api/digital-attendance/sessions/${sessionId}/close`, { token: teacher, body: {} })).status, 200);
  assert.equal((await req('POST', '/api/digital-attendance/check-in/challenge', { token: st2, body: { sessionId } })).status, 409);
});
