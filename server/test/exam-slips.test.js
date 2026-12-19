'use strict';
/* Exam Authorization Slips: odd/even cycle config, threshold
   bounds + teacher scope + priority (HOD/Admin lock > teacher >
   default), cutoff eligibility, bulk generate + versioning,
   publish, student own-only, verification code, HOD override, CSV. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');

let server; let base;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* csv/pdf */ }
  return { status: res.status, json, text, headers: res.headers };
}
const iso = (d) => d.toISOString().slice(0, 10);
const today = iso(new Date());
const inDays = (n) => iso(new Date(Date.now() + n * 86400000));

let admin; let teacher; let hod; let student; let student2;
let eventId;

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
  student = (await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } })).json.token;
  student2 = (await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232839', password: '113537' } })).json.token;
  assert.ok(admin && teacher && student && student2);
});
after(() => server && server.close());

test('cycle config: overlap refused, configurable semesters + bounds', async () => {
  const overlap = await req('PUT', '/api/exam/cycle', {
    token: admin,
    body: { oddSemesters: [1, 3, 7], evenSemesters: [2, 7], thresholdMin: 60, thresholdMax: 90, defaultThreshold: 75 },
  });
  assert.equal(overlap.status, 400);
  const badDefault = await req('PUT', '/api/exam/cycle', {
    token: admin,
    body: { oddSemesters: [7], evenSemesters: [2, 4, 6, 8], thresholdMin: 60, thresholdMax: 90, defaultThreshold: 95 },
  });
  assert.equal(badDefault.status, 400);
  const ok = await req('PUT', '/api/exam/cycle', {
    token: admin,
    body: { oddSemesters: [7], evenSemesters: [2, 4, 6, 8], thresholdMin: 60, thresholdMax: 90, defaultThreshold: 75 },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(ok.json.examCycle.oddSemesters, [7]);
  /* Teacher cannot change the cycle. */
  assert.equal((await req('PUT', '/api/exam/cycle', {
    token: teacher,
    body: { oddSemesters: [1], evenSemesters: [2], thresholdMin: 60, thresholdMax: 90, defaultThreshold: 75 },
  })).status, 403);
});

test('exam events take semesters from cycle; even cycle has no 7th-sem students', async () => {
  const created = await req('POST', '/api/exam/events', {
    token: admin,
    body: { name: 'Final Examination Test', type: 'final', cycle: 'odd', startDate: inDays(7), endDate: inDays(14), cutoffDate: today },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  eventId = created.json.event.id;
  assert.deepEqual(created.json.event.semesters, [7]);
  assert.equal(created.json.event.status, 'draft');

  const even = await req('POST', '/api/exam/events', {
    token: admin,
    body: { name: 'Even Cycle Test', type: 'midterm', cycle: 'even', startDate: inDays(7), endDate: inDays(10), cutoffDate: today },
  });
  const evenElig = await req('GET', `/api/exam/events/${even.json.event.id}/eligibility`, { token: admin });
  assert.equal(evenElig.json.summary.total, 0, 'all demo students are 7th semester');

  const elig = await req('GET', `/api/exam/events/${eventId}/eligibility`, { token: admin });
  assert.equal(elig.status, 200);
  assert.ok(elig.json.summary.total >= 8);
  const st1 = elig.json.rows.find((r) => r.collegeRoll === '232838');
  assert.ok(st1.consolidated.held > 0, 'held lectures up to cutoff counted');
  assert.ok(st1.subjects.length > 0);
  assert.ok(st1.subjects.every((s) => s.thresholdSource === 'default' && s.threshold === 75));
});

test('cutoff date: lectures after cutoff are not counted', async () => {
  const past = await req('POST', '/api/exam/events', {
    token: admin,
    body: { name: 'Past Cutoff Test', type: 'midterm', cycle: 'odd', startDate: inDays(7), endDate: inDays(10), cutoffDate: '2000-01-01' },
  });
  const elig = await req('GET', `/api/exam/events/${past.json.event.id}/eligibility`, { token: admin });
  assert.ok(elig.json.rows.length > 0);
  assert.ok(elig.json.rows.every((r) => r.consolidated.held === 0 && !r.eligible));
});

test('thresholds: bounds, reason, teacher scope, priority HOD/Admin lock > teacher > default', async () => {
  const scope = { department: 'Information Technology', session: '2023-2027', semester: '7th', shift: 'Evening' };
  /* Out of bounds */
  assert.equal((await req('POST', '/api/exam/thresholds', {
    token: teacher,
    body: { examEventId: eventId, subject: 'Programming Fundamentals', ...scope, threshold: 95, reason: 'test' },
  })).status, 400);
  /* Reason required */
  assert.equal((await req('POST', '/api/exam/thresholds', {
    token: teacher,
    body: { examEventId: eventId, subject: 'Programming Fundamentals', ...scope, threshold: 65 },
  })).status, 400);
  /* Teacher unassigned subject refused */
  assert.equal((await req('POST', '/api/exam/thresholds', {
    token: teacher,
    body: { examEventId: eventId, subject: 'Operating Systems', department: 'Computer Science', session: '2023-2027', shift: 'Evening', threshold: 65, reason: 'test' },
  })).status, 403);
  /* Teacher decides own subject threshold */
  const tSet = await req('POST', '/api/exam/thresholds', {
    token: teacher,
    body: { examEventId: eventId, subject: 'Programming Fundamentals', ...scope, threshold: 65, reason: 'Teacher decision for my class' },
  });
  assert.equal(tSet.status, 200, JSON.stringify(tSet.json));
  assert.equal(tSet.json.threshold.source, 'teacher');
  assert.equal(tSet.json.threshold.locked, false);

  let elig = await req('GET', `/api/exam/events/${eventId}/eligibility`, { token: admin });
  let pf = elig.json.rows.find((r) => r.collegeRoll === '232838').subjects.find((s) => s.subject === 'Programming Fundamentals');
  assert.equal(pf.threshold, 65);
  assert.equal(pf.thresholdSource, 'teacher');

  /* HOD account: decides thresholds college-wide and locks them */
  const hodCreate = await req('POST', '/api/admins', {
    token: admin,
    body: { name: 'Exam HOD', loginId: 'hod-exam', department: 'Information Technology', email: 'hod-exam@example.com', password: 'HodExam#123' },
  });
  assert.equal(hodCreate.status, 200, JSON.stringify(hodCreate.json));
  const hodLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-exam', password: 'HodExam#123' } });
  assert.equal(hodLogin.status, 200, JSON.stringify(hodLogin.json));
  hod = hodLogin.json.token;
  const changed = await req('POST', '/api/auth/change-password', {
    token: hod, body: { currentPassword: 'HodExam#123', newPassword: 'HodExam#456' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));

  const hSet = await req('POST', '/api/exam/thresholds', {
    token: hod,
    body: { examEventId: eventId, subject: 'Programming Fundamentals', ...scope, threshold: 80, reason: 'HOD decision' },
  });
  assert.equal(hSet.status, 200, JSON.stringify(hSet.json));
  assert.equal(hSet.json.threshold.source, 'admin');
  assert.equal(hSet.json.threshold.locked, true);

  elig = await req('GET', `/api/exam/events/${eventId}/eligibility`, { token: admin });
  pf = elig.json.rows.find((r) => r.collegeRoll === '232838').subjects.find((s) => s.subject === 'Programming Fundamentals');
  assert.equal(pf.threshold, 80, 'HOD/Admin lock overrides teacher threshold');
  assert.equal(pf.thresholdSource, 'admin');
  assert.equal(pf.thresholdLocked, true);

  /* Teacher cannot override the lock */
  const locked = await req('POST', '/api/exam/thresholds', {
    token: teacher,
    body: { examEventId: eventId, subject: 'Programming Fundamentals', ...scope, threshold: 62, reason: 'trying to lower' },
  });
  assert.equal(locked.status, 403);
  assert.equal(locked.json.code, 'THRESHOLD_LOCKED');

  /* Teacher list shows the locked threshold with its source */
  const tList = await req('GET', `/api/exam/thresholds?examEventId=${eventId}`, { token: teacher });
  assert.ok(tList.json.thresholds.some((t) => t.subject === 'Programming Fundamentals' && t.locked && t.threshold === 80));

  /* Audit trail carries threshold changes */
  const audit = await req('GET', '/api/audit?type=exam-threshold-change&pageSize=100', { token: admin });
  assert.ok((audit.json.audit || []).length >= 2, 'threshold changes audited');
});

test('bulk generate, publish, student own-only, versioning, verify, HOD override, CSV/PDF', async () => {
  const gen = await req('POST', `/api/exam/events/${eventId}/generate`, { token: admin, body: {} });
  assert.equal(gen.status, 200, JSON.stringify(gen.json));
  assert.ok(gen.json.generated >= 8);
  assert.equal(gen.json.eligible + gen.json.ineligible, gen.json.generated);
  assert.ok(gen.json.slips.every((s) => s.version === 1 && s.status === 'generated' && /^RS-/.test(s.verificationCode)));
  const mySlipV1 = gen.json.slips.find((s) => s.collegeRoll === '232838');
  const otherSlip = gen.json.slips.find((s) => s.collegeRoll === '232839');

  /* Unpublished: student sees nothing */
  let mine = await req('GET', '/api/exam/my-slips', { token: student });
  assert.equal(mine.json.slips.length, 0);

  const pub = await req('POST', `/api/exam/events/${eventId}/publish-slips`, { token: admin, body: {} });
  assert.equal(pub.status, 200);
  assert.ok(pub.json.published >= 8);

  mine = await req('GET', '/api/exam/my-slips', { token: student });
  assert.equal(mine.json.slips.length, 1);
  assert.equal(mine.json.slips[0].collegeRoll, '232838');
  const mine2 = await req('GET', '/api/exam/my-slips', { token: student2 });
  assert.ok(mine2.json.slips.every((s) => s.collegeRoll === '232839'), 'student sees own slips only');

  /* Slip PDF: own ok, other's refused */
  const pdf = await req('GET', `/api/exam/slips/${mySlipV1.id}/pdf`, { token: student });
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get('content-type') || '', /application\/pdf/);
  assert.equal((await req('GET', `/api/exam/slips/${otherSlip.id}/pdf`, { token: student })).status, 403);

  /* Verify code (staff) */
  const verify = await req('GET', `/api/exam/verify?code=${encodeURIComponent(mySlipV1.verificationCode)}`, { token: teacher });
  assert.equal(verify.json.valid, true);
  assert.equal(verify.json.slip.collegeRoll, '232838');
  assert.equal((await req('GET', '/api/exam/verify?code=RS-XXXX-XXXX-XXXX', { token: admin })).json.valid, false);
  assert.equal((await req('GET', `/api/exam/verify?code=${encodeURIComponent(mySlipV1.verificationCode)}`, { token: student })).status, 403);

  /* HOD review + override with reason (college-wide) */
  assert.equal((await req('POST', `/api/exam/slips/${mySlipV1.id}/review`, {
    token: hod, body: { action: 'override', eligible: true },
  })).status, 400, 'reason required');
  const override = await req('POST', `/api/exam/slips/${mySlipV1.id}/review`, {
    token: hod, body: { action: 'override', eligible: true, reason: 'Medical leave verified by HOD' },
  });
  assert.equal(override.status, 200, JSON.stringify(override.json));
  assert.equal(override.json.slip.effectiveEligible, true);
  assert.equal(override.json.slip.review.status, 'overridden');
  const approve = await req('POST', `/api/exam/slips/${otherSlip.id}/review`, {
    token: hod, body: { action: 'approve', reason: 'Checked against register' },
  });
  assert.equal(approve.json.slip.review.status, 'approved');
  /* Teacher cannot review/override */
  assert.equal((await req('POST', `/api/exam/slips/${otherSlip.id}/review`, {
    token: teacher, body: { action: 'approve', reason: 'x' },
  })).status, 403);

  /* CSV + PDF reports */
  const csv = await req('GET', `/api/exam/events/${eventId}/report.csv`, { token: admin });
  assert.equal(csv.status, 200);
  assert.match(csv.text, /College Roll,Student/);
  assert.match(csv.text, /232838/);
  assert.match(csv.text, new RegExp(mySlipV1.verificationCode));
  const reportPdf = await req('GET', `/api/exam/events/${eventId}/report.pdf`, { token: admin });
  assert.equal(reportPdf.status, 200);
  assert.match(reportPdf.headers.get('content-type') || '', /application\/pdf/);

  /* Regeneration: new version, old superseded, old code invalid */
  const regen = await req('POST', `/api/exam/events/${eventId}/generate`, { token: admin, body: {} });
  const mySlipV2 = regen.json.slips.find((s) => s.collegeRoll === '232838');
  assert.equal(mySlipV2.version, 2);
  const oldVerify = await req('GET', `/api/exam/verify?code=${encodeURIComponent(mySlipV1.verificationCode)}`, { token: admin });
  assert.equal(oldVerify.json.valid, false);
  assert.equal(oldVerify.json.superseded, true);
  mine = await req('GET', '/api/exam/my-slips', { token: student });
  assert.equal(mine.json.slips.length, 0, 'regenerated slip needs re-publish before student sees it');
  await req('POST', `/api/exam/events/${eventId}/publish-slips`, { token: admin, body: {} });
  mine = await req('GET', '/api/exam/my-slips', { token: student });
  assert.equal(mine.json.slips.length, 1);
  assert.equal(mine.json.slips[0].version, 2);
  const newVerify = await req('GET', `/api/exam/verify?code=${encodeURIComponent(mySlipV2.verificationCode)}`, { token: admin });
  assert.equal(newVerify.json.valid, true);

  /* Unauthenticated exam endpoint is 401 */
  assert.equal((await req('GET', '/api/exam/events')).status, 401);
});

test('teacher one-action issue: class + % only, no Admin event needed, students notified', async () => {
  const cls = {
    department: 'Information Technology', programme: 'BS-IT',
    session: '2023-2027', semester: '7th', shift: 'Evening',
  };
  /* Unassigned class refused */
  assert.equal((await req('POST', '/api/exam/teacher-issue', {
    token: teacher,
    body: { department: 'Commerce', programme: 'BBA', session: '2023-2027', semester: '7th', shift: 'Morning', threshold: 75 },
  })).status, 403);
  /* Out-of-bounds % refused */
  assert.equal((await req('POST', '/api/exam/teacher-issue', {
    token: teacher, body: { ...cls, threshold: 95 },
  })).status, 400);
  /* Issue at 60%: event auto-created, slips generated + published */
  const issued = await req('POST', '/api/exam/teacher-issue', {
    token: teacher, body: { ...cls, threshold: 60 },
  });
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  assert.equal(issued.json.event.teacherIssued, true);
  assert.equal(issued.json.event.status, 'published');
  assert.equal(issued.json.event.cutoffDate, today);
  assert.ok(issued.json.generated >= 4, 'whole class issued');
  assert.equal(issued.json.published, issued.json.generated);
  assert.equal(issued.json.eligible + issued.json.ineligible, issued.json.generated);
  assert.ok(issued.json.slips.every((s) => s.status === 'published'));
  const mineSlip = issued.json.slips.find((s) => s.collegeRoll === '232838');
  assert.ok(mineSlip, 'class student slip issued');
  assert.equal(mineSlip.eligible, mineSlip.consolidated.percentage >= 60 && mineSlip.consolidated.held > 0);
  /* Student sees it immediately + notification arrived */
  const mine = await req('GET', '/api/exam/my-slips', { token: student });
  assert.ok(mine.json.slips.some((s) => s.id === mineSlip.id), 'student can download issued slip');
  const notifs = await req('GET', '/api/notifications?limit=20', { token: student });
  assert.ok((notifs.json.notifications || []).some((n) => n.type === 'exam-slip'), 'student notified');
  /* Re-issue at 90%: same event reused, new version, old superseded */
  const reissued = await req('POST', '/api/exam/teacher-issue', {
    token: teacher, body: { ...cls, threshold: 90 },
  });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.json));
  assert.equal(reissued.json.event.id, issued.json.event.id, 'event reused, not duplicated');
  const v2 = reissued.json.slips.find((s) => s.collegeRoll === '232838');
  assert.equal(v2.version, mineSlip.version + 1);
  const oldVerify = await req('GET', `/api/exam/verify?code=${encodeURIComponent(mineSlip.verificationCode)}`, { token: admin });
  assert.equal(oldVerify.json.valid, false);
  /* HOD/Admin oversight: slips visible in review */
  const review = await req('GET', `/api/exam/review?examEventId=${issued.json.event.id}`, { token: admin });
  assert.ok(review.json.slips.length >= 4);
  /* Audit carries the issue action */
  const audit = await req('GET', '/api/audit?type=exam-slips-teacher-issue&pageSize=10', { token: admin });
  assert.ok((audit.json.audit || []).length >= 2);
});

test('admin simple issue: semester + % -> all departments slips published', async () => {
  /* Teacher cannot use admin issue */
  assert.equal((await req('POST', '/api/exam/admin-issue', {
    token: teacher, body: { semester: 7, threshold: 75 },
  })).status, 403);
  const issued = await req('POST', '/api/exam/admin-issue', {
    token: admin, body: { semester: 7, threshold: 60 },
  });
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  assert.equal(issued.json.event.adminIssued, true);
  assert.deepEqual(issued.json.event.semesters, [7]);
  assert.ok(issued.json.generated >= 8, 'all 7th-semester students across departments');
  assert.equal(issued.json.published, issued.json.generated);
  assert.ok(Object.keys(issued.json.byDepartment).length >= 2, 'multiple departments covered');
  assert.ok(issued.json.slips.every((s) => s.status === 'published'));
  const mine = await req('GET', '/api/exam/my-slips', { token: student });
  assert.ok(mine.json.slips.some((s) => s.examEventId === issued.json.event.id), 'student sees admin-issued slip');
  /* Re-issue reuses event, versions bump */
  const again = await req('POST', '/api/exam/admin-issue', {
    token: admin, body: { semester: '7th', threshold: 75 },
  });
  assert.equal(again.json.event.id, issued.json.event.id);
  assert.ok(again.json.slips.every((s) => s.version >= 2));
});
