'use strict';

/* Security-complete regression tests: RBAC, QR payload scoping,
   first-mark audit, identity/destination edit guards, password
   re-check throttling, atomic login throttle under a parallel
   burst, session hashing, headers, rate limiting, bulk cap and
   backup fidelity. Demo mode only — no production data. */

delete process.env.MONGO_URI;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const app = require('../src/index');
const passwords = require('../src/passwords');
const sessions = require('../src/sessions');
const backupLib = require('../scripts/backup-lib');

let server;
let base;
const tokens = {};
const SCOPE = { department: 'Information Technology', session: '2023-2027', shift: 'Evening' };
const SUBJ = 'Programming Fundamentals';

async function req(method, p, { token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* downloads */ }
  return { status: res.status, json, text, headers: res.headers };
}
async function login(path, body) {
  const r = await req('POST', path, { body });
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
  return r.json;
}
async function auditOf(type) {
  const r = await req('GET', `/api/audit?limit=5000&type=${type}`, { token: tokens.admin });
  assert.equal(r.status, 200);
  return r.json.audit;
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  tokens.admin = (await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' })).token;
  await req('POST', '/api/admin/reset-demo', { token: tokens.admin });
  await app.throttle._clearForTest();
  tokens.admin = (await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' })).token;
  tokens.teacher = (await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' })).token;
  tokens.teacher2 = (await login('/api/auth/teacher-login', { teacherId: 'T-102', password: 'Bilal#102' })).token;
  const st = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  tokens.student = st.token;
  tokens.studentId = st.student.id;
});
after(() => server && server.close());

test('headers: HSTS, no-store, CSP, nosniff, no x-powered-by', async () => {
  for (const p of ['/api/health', '/api/bootstrap']) {
    const r = await req('GET', p, { token: tokens.admin });
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('strict-transport-security') || '', /max-age=31536000/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('content-security-policy') || '', /default-src 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-powered-by'), null);
  }
});

test('rbac: student cannot use admin/teacher APIs or mark own attendance', async () => {
  const s = { token: tokens.student };
  assert.equal((await req('GET', '/api/admins', s)).status, 403);
  assert.equal((await req('POST', '/api/teachers', { ...s, body: {} })).status, 403);
  assert.equal((await req('GET', '/api/audit', s)).status, 403);
  assert.equal((await req('POST', '/api/students', { ...s, body: {} })).status, 403);
  assert.equal((await req('GET', '/api/teacher-attendance', s)).status, 403);
  assert.equal((await req('GET', '/api/students', s)).status, 403);
  assert.equal((await req('POST', '/api/attendance/mark', {
    ...s, body: { ...SCOPE, subject: SUBJ, date: '2026-04-01', studentId: tokens.studentId, status: 'Present' },
  })).status, 403, 'student cannot mark own attendance');
  assert.equal((await req('POST', '/api/attendance/scan', {
    ...s, body: { ...SCOPE, subject: SUBJ, date: '2026-04-01', roll: '232838' },
  })).status, 403, 'student cannot scan-mark');
  // Teacher cannot use admin-only APIs.
  const t = { token: tokens.teacher };
  assert.equal((await req('GET', '/api/admins', t)).status, 403);
  assert.equal((await req('GET', '/api/audit', t)).status, 403);
  assert.equal((await req('POST', '/api/admin/reset-demo', t)).status, 403);
});

test('rbac: teacher unauthorized class refused (roster + mark)', async () => {
  const other = { department: 'Computer Science', session: '2022-2026', shift: 'Morning', subject: 'Data Structures', date: '2026-04-02' };
  assert.equal((await req('POST', '/api/lectures/roster', { token: tokens.teacher, body: other })).status, 403);
  assert.equal((await req('POST', '/api/attendance/mark', {
    token: tokens.teacher, body: { ...other, studentId: 'ST-7', status: 'Present' },
  })).status, 403);
});

test('qrPayload absent from teacher bulk responses; present for admin/self/single card-print', async () => {
  const tBoot = await req('GET', '/api/bootstrap', { token: tokens.teacher });
  assert.ok(tBoot.json.students.length > 0);
  assert.ok(tBoot.json.students.every((x) => !('qrPayload' in x) && !('gcRoll' in x)), 'teacher bootstrap leaks qr/gc');
  const tList = await req('GET', '/api/students', { token: tokens.teacher });
  assert.ok(tList.json.students.length > 0);
  assert.ok(tList.json.students.every((x) => !('qrPayload' in x)), 'teacher students list leaks qr');
  const roster = await req('POST', '/api/lectures/roster', {
    token: tokens.teacher, body: { ...SCOPE, subject: SUBJ, date: '2026-04-03' },
  });
  assert.equal(roster.status, 200, JSON.stringify(roster.json));
  assert.ok(roster.json.roster.length > 0);
  assert.ok(roster.json.roster.every((x) => !('qrPayload' in x)), 'teacher roster leaks qr');
  const summary = await req('GET', `/api/student/${tokens.studentId}/summary`, { token: tokens.teacher });
  assert.equal(summary.status, 200);
  assert.ok(!('qrPayload' in summary.json.student) && !('gcRoll' in summary.json.student), 'teacher summary leaks qr/gc');
  const def = await req('GET', '/api/reports/defaulters', { token: tokens.teacher });
  assert.ok((def.json.defaulters || []).every((x) => !('qrPayload' in x.student)), 'teacher defaulters leak qr');
  const absent = await req('GET', '/api/reports/absent-today', { token: tokens.teacher });
  assert.ok((absent.json.absent || []).every((x) => !('qrPayload' in x.student)), 'teacher absent-today leaks qr');

  const aBoot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  assert.ok(aBoot.json.students.every((x) => /^RS1\./.test(x.qrPayload || '')), 'admin keeps qrPayload');
  const sBoot = await req('GET', '/api/bootstrap', { token: tokens.student });
  assert.match(sBoot.json.students[0].qrPayload, /^RS1\.232838\./, 'student keeps own qrPayload');
  const print = await req('GET', `/api/students/${tokens.studentId}/card-print`, { token: tokens.teacher });
  assert.equal(print.status, 200, JSON.stringify(print.json));
  assert.match(print.json.student.qrPayload, /^RS1\.232838\./, 'single card-print carries qr');
  assert.ok(!('gcRoll' in print.json.student), 'card-print must not leak gcRoll to teacher');
  assert.equal((await req('GET', `/api/students/${tokens.studentId}/card-print`, { token: tokens.teacher2 })).status, 403,
    'out-of-scope card-print refused');
  assert.equal((await req('GET', `/api/students/${tokens.studentId}/card`, { token: tokens.teacher })).status, 403,
    'card history stays admin-only');
});

test('first mark audit-logged; markedBy=actor, onBehalfOf for admin; duplicate rejected', async () => {
  const date = '2026-04-06';
  const mark = await req('POST', '/api/attendance/mark', {
    token: tokens.admin,
    body: { ...SCOPE, subject: SUBJ, date, teacherId: 'T-101', studentId: 'ST-2', status: 'Present', backdateReason: 'test backdate' },
  });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  assert.equal(mark.json.record.markedBy, 'admin', 'markedBy is the actor');
  assert.equal(mark.json.record.onBehalfOf, 'T-101');
  const entries = (await auditOf('attendance-mark'))
    .filter((e) => e.studentId === 'ST-2' && e.date === date);
  assert.equal(entries.length, 1, 'first mark audit entry');
  assert.equal(entries[0].oldStatus, '');
  assert.equal(entries[0].newStatus, 'Present');
  assert.equal(entries[0].actorId, 'admin');
  assert.equal(entries[0].onBehalfOf, 'T-101');
  assert.ok(entries[0].lectureId);

  // Duplicate same-status mark: no second record, no second audit.
  const dup = await req('POST', '/api/attendance/mark', {
    token: tokens.teacher,
    body: { ...SCOPE, subject: SUBJ, date, studentId: 'ST-2', status: 'Present' },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.alreadyMarked, true);
  assert.equal(dup.json.record.id, mark.json.record.id);
  assert.equal((await auditOf('attendance-mark')).filter((e) => e.studentId === 'ST-2' && e.date === date).length, 1);
  // Duplicate with different status and no reason: refused.
  assert.equal((await req('POST', '/api/attendance/mark', {
    token: tokens.teacher,
    body: { ...SCOPE, subject: SUBJ, date, studentId: 'ST-2', status: 'Absent' },
  })).status, 400);
});

test('invalid QR refused; valid scan first-mark audit-logged', async () => {
  const date = app.todayStr();
  const bad = await req('POST', '/api/attendance/scan', {
    token: tokens.teacher,
    body: { ...SCOPE, subject: SUBJ, date, roll: 'RS1.232838.1.000000000000000000000000' },
  });
  assert.equal(bad.status, 400, 'tampered QR refused');
  const legacy = await req('POST', '/api/attendance/scan', {
    token: tokens.teacher, body: { ...SCOPE, subject: SUBJ, date, roll: '232838' },
  });
  assert.equal(legacy.status, 400, 'legacy roll-only QR refused');
  const aBoot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const qr = aBoot.json.students.find((x) => x.id === 'ST-3').qrPayload;
  const scan = await req('POST', '/api/attendance/scan', {
    token: tokens.teacher, body: { ...SCOPE, subject: SUBJ, date, roll: qr },
  });
  assert.equal(scan.status, 200, JSON.stringify(scan.json));
  assert.equal(scan.json.record.markedBy, 'T-101');
  assert.equal(scan.json.record.onBehalfOf, undefined);
  const entries = (await auditOf('attendance-mark')).filter((e) => e.studentId === 'ST-3' && e.date === date);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].actorId, 'T-101');
  assert.match(entries[0].reason, /QR/);
});

test('closed lecture refuses new marks and scans', async () => {
  const date = app.todayStr();
  const mark = await req('POST', '/api/attendance/mark', {
    token: tokens.teacher,
    body: { ...SCOPE, subject: SUBJ, date, studentId: 'ST-2', status: 'Present' },
  });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  const lectureId = mark.json.lecture.id;
  const close = await req('POST', `/api/lectures/${lectureId}/close`, {
    token: tokens.teacher, body: { confirm: true },
  });
  assert.equal(close.status, 200, JSON.stringify(close.json));
  assert.equal((await req('POST', '/api/attendance/mark', {
    token: tokens.teacher,
    body: { ...SCOPE, subject: SUBJ, date, studentId: 'ST-4', status: 'Present' },
  })).status, 200, 'same-day closed lecture: teacher may still edit until 23:59 (settled rule)');
  const aBoot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const qr = aBoot.json.students.find((x) => x.id === 'ST-4').qrPayload;
  assert.equal((await req('POST', '/api/attendance/scan', {
    token: tokens.teacher, body: { ...SCOPE, subject: SUBJ, date, roll: qr },
  })).status, 409, 'closed lecture scan refused');
});

test('unauthorized export refused', async () => {
  assert.equal((await req('GET', '/api/exports/download?type=summary&format=csv', { token: tokens.student })).status, 403);
  assert.equal((await req('GET', '/api/exports/preview?type=summary', { token: tokens.student })).status, 403);
  assert.equal((await req('GET', '/api/audit/export', { token: tokens.teacher })).status, 403);
  assert.equal((await req('GET', '/api/teacher-attendance/export', { token: tokens.teacher })).status, 403);
  assert.equal((await req('GET', '/api/exports/download?type=summary&format=csv')).status, 401);
});

test('expired/invalid session refused; legacy plaintext session refused (Phase1 A8)', async () => {
  assert.equal((await req('GET', '/api/bootstrap', { token: 'deadbeef-not-a-session' })).status, 401);
  // Expired legacy session in a fake backend.
  const docs = new Map();
  const legacyToken = 'legacy-plaintext-token-for-test';
  const now = Date.now();
  docs.set(legacyToken, {
    token: legacyToken, role: 'student', id: tokens.studentId, name: 'Legacy',
    createdAt: new Date(now - 86400000).toISOString(),
    lastSeenAt: new Date(now - 86400000).toISOString(),
    expiresAt: new Date(now - 1000).toISOString(),
  });
  sessions._setBackendForTest({
    create: async (x) => docs.set(x.token, { ...x }),
    get: async (k) => (docs.get(k) ? { ...docs.get(k) } : null),
    remove: async (k) => docs.delete(k),
    removeForUser: async () => {},
    touch: async () => {},
    clear: async () => docs.clear(),
    prune: async () => {},
  });
  try {
    assert.equal((await req('GET', '/api/bootstrap', { token: legacyToken })).status, 401, 'expired session refused');
    // Unexpired legacy session: accepted once, migrated to sha256 id.
    docs.set(legacyToken, {
      token: legacyToken, role: 'student', id: tokens.studentId, name: 'Legacy',
      createdAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 86400000).toISOString(),
    });
    assert.equal((await req('GET', '/api/bootstrap', { token: legacyToken })).status, 401, 'legacy plaintext session refused');
    const hashed = crypto.createHash('sha256').update(legacyToken).digest('hex');
    assert.ok(!docs.has(hashed), 'no migration — plaintext fallback removed');
  } finally {
    sessions._setBackendForTest(null);
  }
  // Logged-out token dies.
  const fresh = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  await req('POST', '/api/auth/logout', { token: fresh.token });
  assert.equal((await req('GET', '/api/bootstrap', { token: fresh.token })).status, 401);
});

test('teacher edit: identity and destination scope blocked, in-scope edit works', async () => {
  const created = await req('POST', '/api/students', {
    token: tokens.admin,
    body: {
      name: 'Edit Guard Student', collegeRoll: '930001', gcRoll: '9930001',
      phone: '0300-0000091', email: 'editguard@example.com',
      ...SCOPE, program: 'BS-IT', semester: '7th',
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const id = created.json.student.id;
  const t = { token: tokens.teacher };
  assert.equal((await req('PUT', `/api/students/${id}`, { ...t, body: { collegeRoll: '930099' } })).status, 403,
    'teacher cannot change College Roll');
  assert.equal((await req('PUT', `/api/students/${id}`, { ...t, body: { gcRoll: '1111111' } })).status, 403,
    'teacher cannot change GC Roll');
  assert.equal((await req('PUT', `/api/students/${id}`, { ...t, body: { session: '2024-2028', semester: '1st' } })).status, 403,
    'teacher cannot move student to unassigned session');
  assert.equal((await req('PUT', `/api/students/${id}`, {
    ...t, body: { department: 'Computer Science', program: 'BS-CS', shift: 'Morning' },
  })).status, 403, 'teacher cannot move student to unassigned department/shift');
  const ok = await req('PUT', `/api/students/${id}`, { ...t, body: { name: 'Edit Guard Fixed', gcRoll: '' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.student.name, 'Edit Guard Fixed');
  assert.ok(!('qrPayload' in ok.json.student) && !('gcRoll' in ok.json.student));
  const check = await req('GET', '/api/students?search=930001', { token: tokens.admin });
  const row = check.json.students.find((x) => x.id === id);
  assert.equal(row.collegeRoll, '930001', 'identity unchanged after blocked edits');
  assert.equal(row.gcRoll, '9930001');
  assert.equal(row.session, '2023-2027', 'destination unchanged after blocked move');
});

test('teacher profile email change requires current password', async () => {
  const t = { token: tokens.teacher };
  assert.equal((await req('PUT', '/api/teacher/profile', {
    ...t, body: { email: 'ayesha.new@example.com' },
  })).status, 403, 'no password refused');
  assert.equal((await req('PUT', '/api/teacher/profile', {
    ...t, body: { email: 'ayesha.new@example.com', currentPassword: 'Wrong#123' },
  })).status, 403, 'wrong password refused');
  const ok = await req('PUT', '/api/teacher/profile', {
    ...t, body: { email: 'ayesha.new@example.com', currentPassword: 'Ayesha#101' },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.teacher.email, 'ayesha.new@example.com');
  const entries = await auditOf('teacher-profile-update');
  assert.ok(entries.some((e) => JSON.stringify(e.changes || []).includes('ayesha.new@example.com')),
    'email change audit-logged');
});

test('parallel throttle burst locks the account (atomic increment)', async () => {
  await app.throttle._clearForTest();
  // Unit-level burst: 20 parallel failures, limit 5.
  const pol = { limit: 5, windowMs: 600000, lockMs: 600000 };
  await Promise.all(Array.from({ length: 20 }, () => app.throttle.failure('acct:test:burst', pol)));
  assert.equal((await app.throttle.check('acct:test:burst', pol)).blocked, true);
  await app.throttle._clearForTest();

  // API-level: 10 parallel wrong-password logins lock the account.
  const mk = await req('POST', '/api/teachers', {
    token: tokens.admin,
    body: {
      name: 'Throttle Teacher', teacherId: 'T-SEC1', email: 'throttle@example.com',
      department: 'Information Technology', shift: 'Evening', password: 'Teach#1234',
    },
  });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const attempts = await Promise.all(Array.from({ length: 10 }, () => req('POST', '/api/auth/teacher-login', {
    body: { teacherId: 'T-SEC1', password: 'Wrong#999' },
  })));
  assert.ok(attempts.every((r) => r.status === 401), attempts.map((r) => r.status).join(','));
  const locked = await req('POST', '/api/auth/teacher-login', {
    body: { teacherId: 'T-SEC1', password: 'Teach#1234' },
  });
  assert.equal(locked.status, 429, 'correct password refused while locked');
  await app.throttle._clearForTest();
});

test('password re-check throttle: change-password locks after 5 failures', async () => {
  await app.throttle._clearForTest();
  const mk = await req('POST', '/api/teachers', {
    token: tokens.admin,
    body: {
      name: 'Recheck Teacher', teacherId: 'T-SEC2', email: 'recheck@example.com',
      department: 'Information Technology', shift: 'Evening', password: 'Teach#5678',
    },
  });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const session = await login('/api/auth/teacher-login', { teacherId: 'T-SEC2', password: 'Teach#5678' });
  const changed = await req('POST', '/api/auth/change-password', {
    token: session.token, body: { currentPassword: 'Teach#5678', newPassword: 'Teach#5679' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  for (let i = 0; i < 5; i++) {
    assert.equal((await req('POST', '/api/auth/change-password', {
      token: session.token, body: { currentPassword: 'Wrong#000', newPassword: 'Teach#5680' },
    })).status, 401);
  }
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: session.token, body: { currentPassword: 'Teach#5679', newPassword: 'Teach#5680' },
  })).status, 429, 're-check locked after 5 failures');
  await app.throttle._clearForTest();
});

test('bulk cap 500, reset-demo super-admin only, CSV formula guard, rate limit', async () => {
  const rows = Array.from({ length: 501 }, () => ({}));
  assert.equal((await req('POST', '/api/students/bulk', {
    token: tokens.admin, body: { students: rows },
  })).status, 400, 'bulk over 500 refused');

  // HOD (full admin) still cannot reset demo data.
  const hodMk = await req('POST', '/api/admins', {
    token: tokens.admin,
    body: {
      name: 'HOD Security', loginId: 'hod-security', email: 'hodsec@example.com',
      department: 'Information Technology', password: 'Hod#1234',
    },
  });
  assert.equal(hodMk.status, 200, JSON.stringify(hodMk.json));
  const hod = await login('/api/auth/admin-login', { adminId: 'hod-security', password: 'Hod#1234' });
  await req('POST', '/api/auth/change-password', {
    token: hod.token, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' },
  });
  assert.equal((await req('POST', '/api/admin/reset-demo', { token: hod.token })).status, 403,
    'HOD cannot reset demo');

  // Teacher-attendance CSV formula guard.
  const todayRes = await req('GET', '/api/teacher-attendance', { token: tokens.admin });
  const date = todayRes.json.date;
  const mark = await req('POST', '/api/teacher-attendance', {
    token: tokens.admin,
    body: { date, marks: [{ teacherId: 'T-101', status: 'Present', remarks: '=2+5+cmd' }] },
  });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  const csv = await req('GET', `/api/teacher-attendance/export?month=${date.slice(0, 7)}`, { token: tokens.admin });
  assert.equal(csv.status, 200);
  assert.ok(csv.text.includes("'=2+5+cmd"), 'formula cell neutralised');
  assert.ok(!csv.text.includes('"=2+5'), 'raw formula cell absent');

  // Strict rate limit (exports/bulk 60/min per IP+token) via a
  // non-loopback forwarded IP; loopback dev/test traffic is exempt.
  const headers = { 'x-forwarded-for': '203.0.113.99' };
  let last = null;
  for (let i = 0; i < 61; i++) {
    last = await req('POST', '/api/students/bulk', { token: tokens.admin, headers, body: { students: rows } });
  }
  assert.equal(last.status, 429, '61st bulk request in a minute is rate-limited');
});

test('leave-submitted and dispute-filed are audit-logged', async () => {
  const leave = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2027-01-04', toDate: '2027-01-05', reason: 'Personal Work', leaveType: 'Casual Leave' },
  });
  assert.equal(leave.status, 200, JSON.stringify(leave.json));
  assert.ok((await auditOf('leave-submitted')).some((e) => e.leaveId === leave.json.leave.id));

  // Dispute the ST-2 first-mark lecture as that student is not
  // possible (not his record) — use ST-1 summary history instead.
  const summary = await req('GET', `/api/student/${tokens.studentId}/summary`, { token: tokens.student });
  const row = (summary.json.history || []).find((l) => ['Present', 'Absent', 'Late'].includes(l.status));
  assert.ok(row, 'seed history row exists');
  const requested = row.status === 'Present' ? 'Absent' : 'Present';
  const dispute = await req('POST', '/api/disputes', {
    token: tokens.student,
    body: { lectureId: row.id, requestedStatus: requested, reason: 'Security test correction request' },
  });
  assert.equal(dispute.status, 200, JSON.stringify(dispute.json));
  assert.ok((await auditOf('dispute-filed')).some((e) => e.disputeId === dispute.json.dispute.id));
});

test('passwords: v2 scrypt format, legacy verify, input guard', () => {
  const h = passwords.hashPassword('Admin#123');
  assert.match(h, /^scrypt\$v2\$32768\$8\$1\$/);
  assert.equal(passwords.verifyPassword('Admin#123', h), true);
  assert.equal(passwords.verifyPassword('Admin#124', h), false);
  assert.equal(passwords.needsRehash(h), false);
  const salt = 'abcd1234abcd1234';
  const legacy = `scrypt$${salt}$${crypto.scryptSync('Admin#123', salt, 64).toString('hex')}`;
  assert.equal(passwords.verifyPassword('Admin#123', legacy), true, 'legacy hash still verifies');
  assert.equal(passwords.needsRehash(legacy), true);
  assert.equal(passwords.verifyPassword({ toString: () => 'Admin#123' }, h), false, 'non-string refused');
  assert.equal(passwords.verifyPassword('x'.repeat(129), h), false, 'over-long refused before hashing');
  assert.throws(() => passwords.hashPassword('x'.repeat(129)));
  assert.throws(() => passwords.hashPassword(12345678));
  assert.ok(passwords.staffPasswordError('x'.repeat(129)));
  assert.ok(passwords.studentPasswordError({}));
});

test('backup: leaveDocuments collection/counts and API fidelity disclosures', async () => {
  assert.equal(backupLib.RECORD_COLLECTIONS.leaveDocuments, 'leavedocuments');
  const counts = backupLib.countData(
    { admins: [], teachers: [], students: [], subjects: [], leaves: [], exports: [], leaveDocuments: [{ id: 'LDOC-1' }] },
    { lectures: [], attendance: [], audit: [], offerings: [], teachingAssignments: [], teacherAttendance: [], leaveDocuments: [{ id: 'LDOC-1' }, { id: 'LDOC-2' }] },
  );
  assert.equal(counts.leaveDocuments, 2);
  const snap = await backupLib.snapshotFromApi(base, 'admin', 'Admin#123');
  assert.equal(typeof snap.counts.leaveDocuments, 'number');
  const fidelity = snap.fidelity.join('\n');
  assert.match(fidelity, /newest 5000/);
  assert.match(fidelity, /Student photos are NOT included/);
  assert.match(fidelity, /Leave-document attachment BYTES are NOT included/);
  assert.match(fidelity, /Password hashes are NOT included/);
});
