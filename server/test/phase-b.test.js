'use strict';
/* Phase B: timetable approval queue (feature 7), makeup /
   reschedule lectures (feature 8), teacher leave self-service +
   lecture rescheduling requests (feature 9), and the final-audit
   GPS/role bugs (fail-closed geofence, classroom-ID matching,
   location-bound signature, no raw coordinates, concurrent
   check-in, subject catalogue without department, headers). */
delete process.env.MONGO_URI;
process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED = 'true';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const T = {};
async function req(method, p, { token, body } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json, headers: res.headers };
}
const plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const login = async (p, body) => (await req('POST', p, { body })).json.token;

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  if (app.throttle && app.throttle._clearForTest) await app.throttle._clearForTest();
  T.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  await req('POST', '/api/admin/reset-demo', { token: T.admin });
  T.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  T.teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  T.teacher2 = await login('/api/auth/teacher-login', { teacherId: 'T-102', password: 'Bilal#102' });
  T.teacher3 = await login('/api/auth/teacher-login', { teacherId: 'T-103', password: 'Fatima#103' });
  T.student = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  assert.ok(T.admin && T.teacher && T.teacher2 && T.student);
  /* HOD (college-wide admin, not Super Admin). */
  const hod = await req('POST', '/api/admins', { token: T.admin, body: { name: 'HOD Phase B', loginId: 'hod-pb', email: 'hod-pb@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  assert.equal(hod.status, 200, JSON.stringify(hod.json));
  T.hod = await login('/api/auth/admin-login', { adminId: 'hod-pb', password: 'Hod#1234' });
  assert.equal((await req('POST', '/api/auth/change-password', { token: T.hod, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } })).status, 200);
});
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; delete process.env.TIMETABLE_APPROVAL_REQUIRED; server && server.close(); });

const ttEntry = (over = {}) => ({
  department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
  semester: '7th', shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101',
  day: 'Monday', startTime: '13:30', endTime: '14:20', room: 'PB-24',
  effectiveFrom: plus(0), effectiveTo: plus(90), status: 'draft', ...over,
});

test('feature 7: timetable approval queue gates publish; HOD approves college-wide', async () => {
  const room = await req('POST', '/api/academic/rooms', { token: T.admin, body: { name: 'PB-24', type: 'Classroom' } });
  assert.equal(room.status, 200, JSON.stringify(room.json));
  const roomId = room.json.record.id;

  const created = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry() });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const id = created.json.entry.id;
  assert.equal(created.json.entry.approvalStatus, 'not-submitted');
  assert.equal(created.json.entry.roomId, roomId, 'room name resolves to the unique classroom ID');

  /* Role boundaries: teacher/student cannot submit or decide. */
  assert.equal((await req('POST', '/api/timetable/submit-approval', { token: T.teacher, body: { ids: [id] } })).status, 403);
  assert.equal((await req('POST', '/api/timetable/approval-decision', { token: T.student, body: { ids: [id], action: 'approve' } })).status, 403);

  const submitted = await req('POST', '/api/timetable/submit-approval', { token: T.admin, body: { ids: [id] } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  assert.equal(submitted.json.entries[0].approvalStatus, 'pending');
  const queue = await req('GET', '/api/timetable', { token: T.hod });
  assert.equal(queue.json.approvalQueue.pendingCount, 1);

  const pubPending = await req('POST', '/api/timetable/publish', { token: T.admin, body: { ids: [id] } });
  assert.equal(pubPending.status, 409, 'pending entry must never publish');
  assert.equal(pubPending.json.code, 'APPROVAL_REQUIRED');

  assert.equal((await req('POST', '/api/timetable/approval-decision', { token: T.hod, body: { ids: [id], action: 'reject' } })).status, 400,
    'rejection requires a reason');
  const rejected = await req('POST', '/api/timetable/approval-decision', { token: T.hod, body: { ids: [id], action: 'reject', reason: 'Room clash with the lab batch — move to PB-25.' } });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
  assert.equal(rejected.json.entries[0].approvalStatus, 'rejected');
  assert.equal(rejected.json.entries[0].approvalDecidedBy, 'HOD Phase B');
  assert.equal((await req('POST', '/api/timetable/publish', { token: T.admin, body: { ids: [id] } })).status, 409,
    'rejected entry must never publish');

  /* Editing resets the decision; resubmit + HOD approve + publish. */
  const edited = await req('PUT', `/api/timetable/${id}`, { token: T.admin, body: ttEntry({ room: 'PB-25' }) });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.entry.approvalStatus, 'not-submitted', 'edit voids the rejection');
  assert.ok(edited.json.entry.approvalHistory.some((h) => h.action === 'rejected'));
  assert.equal((await req('POST', '/api/timetable/submit-approval', { token: T.hod, body: { ids: [id] } })).status, 200);
  const approved = await req('POST', '/api/timetable/approval-decision', { token: T.hod, body: { ids: [id], action: 'approve', reason: 'Checked against lab batch.' } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const published = await req('POST', '/api/timetable/publish', { token: T.admin, body: { ids: [id] } });
  assert.equal(published.status, 200, JSON.stringify(published.json));
  assert.equal(published.json.publication.approvals[0].approvalStatus, 'approved');
  assert.equal(published.json.publication.approvals[0].decidedBy, 'HOD Phase B');

  /* Backward compatibility: a never-submitted draft still publishes
     while mandatory approval is off (existing workflow). */
  const legacy = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry({ day: 'Tuesday', subject: 'Database Systems', teacherId: 'T-103', startTime: '15:30', endTime: '16:20' }) });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
  assert.equal((await req('POST', '/api/timetable/publish', { token: T.admin, body: { ids: [legacy.json.entry.id] } })).status, 200);

  /* Mandatory mode: TIMETABLE_APPROVAL_REQUIRED=true gates every draft. */
  process.env.TIMETABLE_APPROVAL_REQUIRED = 'true';
  try {
    const gated = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry({ day: 'Wednesday', subject: 'Web Development', startTime: '17:30', endTime: '18:20' }) });
    assert.equal(gated.status, 200, JSON.stringify(gated.json));
    assert.equal((await req('POST', '/api/timetable/publish', { token: T.admin, body: { ids: [gated.json.entry.id] } })).status, 409);
    await req('POST', '/api/timetable/submit-approval', { token: T.admin, body: { ids: [gated.json.entry.id] } });
    await req('POST', '/api/timetable/approval-decision', { token: T.admin, body: { ids: [gated.json.entry.id], action: 'approve' } });
    assert.equal((await req('POST', '/api/timetable/publish', { token: T.admin, body: { ids: [gated.json.entry.id] } })).status, 200);
  } finally { delete process.env.TIMETABLE_APPROVAL_REQUIRED; }
});

test('audit: timetable room conflicts are by classroom ID, ambiguous names refused', async () => {
  /* Two classrooms, same label cannot be created twice via API —
     but a free-text room matching no record stays legacy, and an
     explicit unknown roomId is refused. */
  const badId = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry({ day: 'Thursday', roomId: 'ROM-99999', startTime: '19:30', endTime: '20:20' }) });
  assert.equal(badId.status, 400);
  assert.match(badId.json.error, /does not exist/);
  /* Same classroom ID, overlapping slot, different class/teacher:
     room conflict by ID even though the label sent differs. */
  const rooms = await req('GET', '/api/academic', { token: T.admin });
  const pb24 = rooms.json.rooms.find((r) => r.name === 'PB-24');
  assert.ok(pb24);
  const clash = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry({
    department: 'Computer Science', programme: 'BS-CS', subject: 'Data Structures', teacherId: 'T-102',
    day: 'Monday', room: 'Some Other Label', roomId: pb24.id,
  }) });
  /* Monday PB-24 entry was edited to PB-25 before publishing, so
     create the occupying entry first if needed. */
  if (clash.status === 200) {
    const clash2 = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry({
      day: 'Monday', subject: 'Database Systems', teacherId: 'T-103', semester: '5th', shift: 'Morning', roomId: pb24.id,
    }) });
    assert.equal(clash2.status, 409, JSON.stringify(clash2.json));
    assert.match(clash2.json.error, /Room conflict/);
  } else {
    assert.equal(clash.status, 409);
    assert.match(clash.json.error, /Room conflict/);
  }
});

test('audit: subject catalogue is university-wide — no department required on any API', async () => {
  const legacy = await req('POST', '/api/subjects', { token: T.admin, body: { name: 'Phase B Studies', code: 'PB-101', subjectType: 'Both', creditHours: 3 } });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
  assert.equal(legacy.json.subject.department, '');
  const acad = await req('POST', '/api/academic/subjects', { token: T.hod, body: { name: 'Phase B Seminar', code: 'PB-102', subjectType: 'Theory', creditHours: 2 } });
  assert.equal(acad.status, 200, JSON.stringify(acad.json));
  /* Clearing a department on edit is allowed. */
  const cleared = await req('PUT', `/api/academic/subjects/${legacy.json.subject.id}`, { token: T.admin, body: { department: '' } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
  /* A no-department subject schedules for any class. */
  const tt = await req('POST', '/api/timetable', { token: T.admin, body: ttEntry({ day: 'Friday', subject: 'Phase B Studies', startTime: '19:30', endTime: '20:20', room: 'PB-25' }) });
  assert.equal(tt.status, 200, JSON.stringify(tt.json));
  /* Teacher/student cannot create subjects. */
  assert.equal((await req('POST', '/api/subjects', { token: T.teacher, body: { name: 'Nope' } })).status, 403);
  assert.equal((await req('POST', '/api/subjects', { token: T.student, body: { name: 'Nope' } })).status, 403);
});

test('features 8+9: makeup, reschedule, rescheduling requests, teacher leave', async () => {
  const scope = { department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' };
  /* Student cannot create a makeup; unassigned teacher cannot. */
  assert.equal((await req('POST', '/api/lectures/makeup', { token: T.student, body: { ...scope, subject: 'Programming Fundamentals', date: plus(7), startTime: '18:00', endTime: '18:50', reason: 'x' } })).status, 403);
  assert.equal((await req('POST', '/api/lectures/makeup', { token: T.teacher2, body: { ...scope, subject: 'Programming Fundamentals', date: plus(7), startTime: '18:00', endTime: '18:50', reason: 'x' } })).status, 403);

  const makeup = await req('POST', '/api/lectures/makeup', { token: T.teacher, body: { ...scope, subject: 'Programming Fundamentals', date: plus(7), startTime: '20:00', endTime: '20:50', room: 'PB-24', reason: 'Lecture missed due to a holiday' } });
  assert.equal(makeup.status, 200, JSON.stringify(makeup.json));
  assert.equal(makeup.json.lecture.kind, 'makeup');
  assert.equal(makeup.json.lecture.status, 'Scheduled');
  const lectureId = makeup.json.lecture.id;

  /* Teacher clash at the same slot is refused with a readable reason. */
  const clash = await req('POST', '/api/lectures/makeup', { token: T.teacher, body: { ...scope, subject: 'Web Development', date: plus(7), startTime: '20:30', endTime: '21:20', reason: 'x' } });
  assert.equal(clash.status, 409);
  assert.match(clash.json.error, /Teacher conflict|Class conflict/);

  /* Direct reschedule is Admin/HOD only; teacher files a request. */
  assert.equal((await req('POST', `/api/lectures/${lectureId}/reschedule`, { token: T.teacher, body: { date: plus(8), startTime: '18:00', endTime: '18:50', reason: 'x' } })).status, 403);
  assert.equal((await req('POST', `/api/lectures/${lectureId}/reschedule`, { token: T.student, body: { date: plus(8), reason: 'x' } })).status, 403);

  const request = await req('POST', '/api/lecture-reschedule-requests', { token: T.teacher, body: { lectureId, date: plus(8), startTime: '20:00', endTime: '20:50', room: 'PB-24', reason: 'Classroom booked for a seminar' } });
  assert.equal(request.status, 200, JSON.stringify(request.json));
  const requestId = request.json.request.id;
  assert.equal((await req('POST', '/api/lecture-reschedule-requests', { token: T.teacher, body: { lectureId, date: plus(9), startTime: '18:00', endTime: '18:50', reason: 'again' } })).status, 409,
    'one pending request per lecture');
  assert.equal((await req('POST', `/api/lecture-reschedule-requests/${requestId}/decision`, { token: T.teacher, body: { status: 'Approved' } })).status, 403,
    'teacher cannot decide his own request');
  assert.equal((await req('POST', `/api/lecture-reschedule-requests/${requestId}/decision`, { token: T.hod, body: { status: 'Rejected' } })).status, 400,
    'rejection needs remarks');
  const rejected = await req('POST', `/api/lecture-reschedule-requests/${requestId}/decision`, { token: T.hod, body: { status: 'Rejected', reason: 'Keep the original slot.' } });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.json));

  const request2 = await req('POST', '/api/lecture-reschedule-requests', { token: T.teacher, body: { lectureId, date: plus(9), startTime: '20:30', endTime: '21:20', room: 'PB-25', reason: 'Seminar moved' } });
  assert.equal(request2.status, 200, JSON.stringify(request2.json));
  const approved = await req('POST', `/api/lecture-reschedule-requests/${request2.json.request.id}/decision`, { token: T.hod, body: { status: 'Approved' } });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.lecture.date, plus(9));
  assert.equal(approved.json.lecture.rescheduleHistory.length, 1);
  assert.equal(approved.json.lecture.rescheduleHistory[0].from.date, plus(7), 'original slot preserved in history');

  /* Admin direct reschedule + conflict refusal. */
  const moved = await req('POST', `/api/lectures/${lectureId}/reschedule`, { token: T.admin, body: { date: plus(10), startTime: '20:30', endTime: '21:20', room: 'PB-25', reason: 'Room maintenance' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.equal(moved.json.lecture.rescheduleHistory.length, 2);

  /* Teacher leave self-service. */
  assert.equal((await req('POST', '/api/teacher-leaves', { token: T.student, body: { fromDate: plus(10), toDate: plus(10), reason: 'x' } })).status, 403);
  assert.equal((await req('GET', '/api/teacher-leaves', { token: T.student })).status, 403);
  const leave = await req('POST', '/api/teacher-leaves', { token: T.teacher, body: { leaveType: 'Casual Leave', fromDate: plus(10), toDate: plus(11), reason: 'Family function', coverageNote: 'Fatima Noor will cover the makeup lecture', substituteTeacherId: 'T-103' } });
  assert.equal(leave.status, 200, JSON.stringify(leave.json));
  assert.ok(leave.json.leave.affectedLectures.some((l) => l.lectureId === lectureId), 'affected lectures computed server-side');
  assert.equal((await req('POST', '/api/teacher-leaves', { token: T.teacher, body: { fromDate: plus(11), toDate: plus(12), reason: 'overlap' } })).status, 409);
  assert.equal((await req('POST', `/api/teacher-leaves/${leave.json.leave.id}/decision`, { token: T.teacher, body: { status: 'Approved' } })).status, 403,
    'teacher cannot approve his own leave');
  const decided = await req('POST', `/api/teacher-leaves/${leave.json.leave.id}/decision`, { token: T.hod, body: { status: 'Approved', coverageNote: 'Fatima Noor covers; makeup already rescheduled if needed.' } });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  assert.deepEqual(decided.json.markedLeaveDates, [plus(10), plus(11)]);
  const mine = await req('GET', '/api/teacher-attendance/mine', { token: T.teacher });
  assert.ok(mine.json.records.some((r) => r.date === plus(10) && r.status === 'Leave'), 'approved leave marks teacher attendance');
  const ownList = await req('GET', '/api/teacher-leaves', { token: T.teacher2 });
  assert.equal(ownList.json.leaves.length, 0, 'a teacher sees only his own leave');
});

test('audit: GPS fail-closed, participation cannot bypass GPS, concurrent check-in, headers', async () => {
  const health = await req('GET', '/api/health', { token: T.admin });
  assert.match(String(health.headers.get('permissions-policy') || ''), /geolocation=\(self\)/);
  const vercel = fs.readFileSync(path.join(__dirname, '..', '..', 'vercel.json'), 'utf8');
  assert.match(vercel, /geolocation=\(self\)/);
  assert.doesNotMatch(vercel, /geolocation=\(\)/);

  const status = await req('GET', '/api/digital-attendance/status', { token: T.student });
  assert.equal(status.json.attestation.status, 'not-configured');
  assert.match(status.json.attestation.note, /not configured/);

  const EVENING = { department: 'Information Technology', session: '2023-2027', shift: 'Evening' };
  const mark = await req('POST', '/api/attendance/mark', { token: T.admin, body: { ...EVENING, subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: 'ST-2', status: 'Present' } });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  const lectureId = mark.json.lecture.id;
  /* Session with NO classroom bound: even a perfect fix at the
     college cannot verify — not-configured fails closed. */
  const sess = await req('POST', '/api/digital-attendance/sessions', { token: T.teacher, body: { lectureId } });
  assert.equal(sess.status, 200, JSON.stringify(sess.json));
  const sessionId = sess.json.session.id;
  assert.equal(sess.json.session.classroomId, null);

  const newKey = () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
  };
  const canonical = (loc) => (!loc ? 'loc:v1:none'
    : `loc:v1:${Number(loc.latitude).toFixed(7)}:${Number(loc.longitude).toFixed(7)}:${Number(loc.accuracyM).toFixed(1)}:${loc.capturedAt}:${loc.mock === true ? 1 : 0}`);
  const signCheckIn = (key, message, loc) => crypto.sign('sha256',
    Buffer.from(`${message}:loc:${crypto.createHash('sha256').update(canonical(loc)).digest('hex')}`),
    { key, dsaEncoding: 'der' }).toString('base64');
  const inside = () => ({ latitude: 31.45041, longitude: 73.13501, accuracyM: 4, capturedAt: new Date().toISOString() });

  const st = await login('/api/auth/student-login', { collegeRoll: '232839', password: '113537' });
  const k = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st, body: { platform: 'android', publicKey: k.publicPem } })).status, 200);

  await req('POST', '/api/settings', { token: T.admin, body: { digitalAttendance: { participationChallenges: 1 } } });
  const ch = await req('POST', '/api/digital-attendance/check-in/challenge', { token: st, body: { sessionId } });
  const loc = inside();
  const checkIn = await req('POST', '/api/digital-attendance/check-in', { token: st, body: { challengeId: ch.json.challengeId, signature: signCheckIn(k.privateKey, ch.json.message, loc), idempotencyKey: 'pb-nofence-1', location: loc } });
  assert.equal(checkIn.json.decision, 'Pending', `not-configured must fail closed: ${JSON.stringify(checkIn.json)}`);
  assert.equal(checkIn.json.geofence.result, 'not-configured');
  assert.ok(!JSON.stringify(checkIn.json).includes('31.45041'), 'raw coordinates never returned/stored');

  /* Participation confirmation must not override the missing GPS. */
  const sessStatus = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: T.teacher });
  const decision = sessStatus.json.decisions.find((d) => d.status === 'Pending');
  assert.ok(decision);
  assert.equal((await req('POST', '/api/digital-attendance/participation/issue', { token: T.teacher, body: { decisionId: decision.id } })).status, 200);
  const pend = await req('GET', '/api/digital-attendance/participation/pending', { token: st });
  const sign = (key, message) => crypto.sign('sha256', Buffer.from(message), { key, dsaEncoding: 'der' }).toString('base64');
  const responded = await req('POST', '/api/digital-attendance/participation/respond', { token: st, body: { challengeId: pend.json.challenges[0].challengeId, signature: sign(k.privateKey, pend.json.challenges[0].message) } });
  assert.equal(responded.json.decision, 'Pending', 'participation cannot bypass GPS fail-closed');
  await req('POST', '/api/settings', { token: T.admin, body: { digitalAttendance: { participationChallenges: 0 } } });

  /* Concurrent duplicate check-ins (same idempotency key, two
     challenges) converge on ONE decision. */
  const st2 = await login('/api/auth/student-login', { collegeRoll: '232840', password: '113538' });
  const k2 = newKey();
  assert.equal((await req('POST', '/api/digital-attendance/devices/register', { token: st2, body: { platform: 'android', publicKey: k2.publicPem } })).status, 200);
  const [chA, chB] = await Promise.all([
    req('POST', '/api/digital-attendance/check-in/challenge', { token: st2, body: { sessionId } }),
    req('POST', '/api/digital-attendance/check-in/challenge', { token: st2, body: { sessionId } }),
  ]);
  const locA = inside(); const locB = inside();
  const results = await Promise.all([
    req('POST', '/api/digital-attendance/check-in', { token: st2, body: { challengeId: chA.json.challengeId, signature: signCheckIn(k2.privateKey, chA.json.message, locA), idempotencyKey: 'pb-concurrent-1', location: locA } }),
    req('POST', '/api/digital-attendance/check-in', { token: st2, body: { challengeId: chB.json.challengeId, signature: signCheckIn(k2.privateKey, chB.json.message, locB), idempotencyKey: 'pb-concurrent-1', location: locB } }),
  ]);
  assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.json)));
  assert.ok(results.some((r) => r.json.idempotentReplay === true), 'the duplicate is an idempotent replay');
  const afterStatus = await req('GET', `/api/digital-attendance/sessions/${sessionId}/status`, { token: T.teacher });
  assert.equal(afterStatus.json.counts.total, 2, 'exactly one decision per student');
});
