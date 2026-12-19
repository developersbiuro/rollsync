'use strict';

/* Integration tests for the RollSync API (demo mode, in-memory seed).
   Run with: npm test   (Node's built-in test runner — no extra deps). */

delete process.env.MONGO_URI; // force demo mode before the app loads

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/index');

let server;
let base;
const tokens = {};

async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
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
  try { json = JSON.parse(text); } catch { /* binary downloads */ }
  return { status: res.status, json, text, headers: res.headers, buffer: Buffer.from(text, 'binary') };
}

async function loginAdmin() {
  const r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  assert.equal(r.status, 200, 'admin login');
  return r.json.token;
}
async function loginTeacher(id = 'T-101', pw = 'Ayesha#101') {
  const r = await req('POST', '/api/auth/teacher-login', { body: { teacherId: id, password: pw } });
  assert.equal(r.status, 200, `teacher login ${id}`);
  return r.json.token;
}
async function loginStudent(roll = '232838', password = '113536') {
  // Phase 2: students log in with College Roll + PASSWORD. The seed
  // activates demo students with password = GC Roll No., so the
  // published demo login (232838 + 113536) is unchanged in substance.
  const r = await req('POST', '/api/auth/student-login', { body: { collegeRoll: roll, password } });
  assert.equal(r.status, 200, `student login ${roll}`);
  return r.json;
}
async function activateStudent(roll, gcRoll, password) {
  const r = await req('POST', '/api/auth/student-activate', { body: { collegeRoll: roll, gcRoll, newPassword: password } });
  assert.equal(r.status, 200, `student activation ${roll}: ${JSON.stringify(r.json)}`);
  return r.json;
}

/* Fresh seed + fresh tokens (reset wipes sessions, so log in AFTER it).
   Login-throttle counters are cleared too, so failed logins in one
   group can never throttle the next group's logins. */
async function resetAll() {
  await app.throttle._clearForTest();
  const adminToken = await loginAdmin().catch(() => null);
  if (adminToken) await req('POST', '/api/admin/reset-demo', { token: adminToken });
  tokens.admin = await loginAdmin();
  tokens.t101 = await loginTeacher('T-101', 'Ayesha#101');
  tokens.t102 = await loginTeacher('T-102', 'Bilal#102');
  const st = await loginStudent();
  tokens.student = st.token;
  tokens.studentId = st.student.id;
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  await resetAll();
});
after(() => server.close());

const SCOPE = { department: 'Information Technology', session: '2023-2027', shift: 'Evening' };
/* Versioned QR (2026-12-12): fetch the student's CURRENT QR payload. */
async function qrFor(roll) {
  const b = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const s = (b.json.students || []).find((x) => x.collegeRoll === String(roll));
  return s ? s.qrPayload : undefined;
}
const SUBJ = 'Programming Fundamentals';

/* ---------------------------------------------------------- (e) auth */
test('permissions: tokens required, headers not trusted, roles enforced', async () => {
  // No token at all → 401
  assert.equal((await req('GET', '/api/bootstrap')).status, 401);
  assert.equal((await req('GET', '/api/reports/query')).status, 401);
  assert.equal((await req('GET', '/api/exports/preview?type=summary')).status, 401);
  // Spoofed X-Actor header WITHOUT a token → still 401 (headers grant nothing)
  const spoof = await req('GET', '/api/bootstrap', { headers: { 'X-Actor-Role': 'admin', 'X-Actor-Id': 'admin', 'X-Actor-Name': 'Super Admin' } });
  assert.equal(spoof.status, 401);
  // Garbage token → 401
  assert.equal((await req('GET', '/api/bootstrap', { token: 'deadbeef' })).status, 401);
  // Student token: exports forbidden, other student's summary forbidden, own summary OK
  assert.equal((await req('GET', '/api/exports/preview?type=summary', { token: tokens.student })).status, 403);
  assert.equal((await req('GET', '/api/exports/download?type=summary&format=csv', { token: tokens.student })).status, 403);
  assert.equal((await req('GET', '/api/student/ST-2/summary', { token: tokens.student })).status, 403);
  assert.equal((await req('GET', `/api/student/${tokens.studentId}/summary`, { token: tokens.student })).status, 200);
  // Student token: admin-only and staff-only actions forbidden
  assert.equal((await req('POST', '/api/admin/reset-demo', { token: tokens.student })).status, 403);
  assert.equal((await req('POST', '/api/students', { token: tokens.student, body: {} })).status, 403);
  assert.equal((await req('GET', '/api/audit', { token: tokens.student })).status, 403);
  // Teacher token: admin-only actions forbidden
  assert.equal((await req('POST', '/api/admin/reset-demo', { token: tokens.t101 })).status, 403);
  assert.equal((await req('POST', '/api/teachers', { token: tokens.t101, body: {} })).status, 403);
  assert.equal((await req('POST', '/api/students/ST-2/deactivate', { token: tokens.t101, body: {} })).status, 403);
  // Wrong password → 401; correct demo logins all work (checked in resetAll)
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'wrong' } })).status, 401);
  // Bootstrap scoping: teacher must NOT receive GC Roll numbers; admin must.
  const tBoot = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.equal(tBoot.status, 200);
  assert.ok(tBoot.json.students.length > 0);
  assert.ok(tBoot.json.students.every((s) => s.gcRoll === undefined), 'teacher bootstrap leaks gcRoll');
  const aBoot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  assert.ok(aBoot.json.students.every((s) => typeof s.gcRoll === 'string'));
  // Student bootstrap: only his own record
  const sBoot = await req('GET', '/api/bootstrap', { token: tokens.student });
  assert.equal(sBoot.json.students.length, 1);
  assert.equal(sBoot.json.students[0].id, tokens.studentId);
  // No password hashes anywhere in bootstrap payloads
  assert.ok(!JSON.stringify(aBoot.json).includes('scrypt$'), 'bootstrap leaks a password hash');
  assert.ok(!JSON.stringify(tBoot.json).includes('scrypt$'), 'bootstrap leaks a password hash');
});

/* ----------------- public routes: the auth gate must not eat logins */
/* Regression for the production breakage after the session-durability
   deploy: requests to login URLs that the global requireAuth middleware
   reached BEFORE a route matched (e.g. the slash spelling
   /api/auth/admin/login) came back 401 "Not signed in — please log in
   again." even with correct credentials and no token attached. The
   public routes must be reachable with NO token in every routing
   shape: the app served directly (npm start / this harness), through
   the Vercel entry (api/index.js), with either login spelling, and
   under an arbitrary hosting prefix (the middleware's public-path
   check is suffix-based for exactly that reason). */
test('public routes: health + all logins reachable with NO token; gate intact elsewhere', async () => {
  // Health, no token.
  assert.equal((await req('GET', '/api/health')).status, 200);

  // All three logins, NO token, canonical hyphen spelling → 200 + token.
  const a = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  assert.equal(a.status, 200, 'admin login (hyphen) without token');
  assert.ok(a.json.token, 'admin login returns a token');
  const t = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } });
  assert.equal(t.status, 200, 'teacher login (hyphen) without token');
  assert.ok(t.json.token, 'teacher login returns a token');
  const s = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(s.status, 200, 'student login (hyphen) without token');
  assert.ok(s.json.token, 'student login returns a token');

  // All three logins, NO token, slash spelling (registered aliases).
  for (const [path, body] of [
    ['/api/auth/admin/login', { adminId: 'admin', password: 'Admin#123' }],
    ['/api/auth/teacher/login', { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' }],
    ['/api/auth/student/login', { collegeRoll: '232838', password: '113536' }],
  ]) {
    const r = await req('POST', path, { body });
    assert.equal(r.status, 200, `${path} without token`);
    assert.ok(r.json.token, `${path} returns a token`);
  }
  // Wrong credentials on a public route → the route's OWN 401 (invalid
  // credentials), never the middleware's "Not signed in" message.
  const bad = await req('POST', '/api/auth/admin/login', { body: { adminId: 'admin', password: 'wrong' } });
  assert.equal(bad.status, 401);
  assert.match(bad.json.error, /Invalid Super Admin ID or password/);

  // Protected routes still 401 with no token — the gate is intact.
  assert.equal((await req('GET', '/api/bootstrap')).status, 401);
  assert.equal((await req('POST', '/api/auth/logout', { body: {} })).status, 401);
  assert.equal((await req('POST', '/api/auth/change-password', { body: {} })).status, 401);

  // The same checks through the Vercel entry point (api/index.js),
  // invoked the way production invokes it — as a bare (req, res)
  // handler for the full /api/* path.
  const vercelHandler = require('../../api/index');
  const vServer = await new Promise((resolve) => {
    const srv = vercelHandler.listen(0, () => resolve(srv));
  });
  try {
    const vBase = `http://127.0.0.1:${vServer.address().port}`;
    const vReq = async (method, path, body) => {
      const res = await fetch(`${vBase}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    assert.equal((await vReq('GET', '/api/health')).status, 200, 'health via Vercel entry');
    const va = await vReq('POST', '/api/auth/admin/login', { adminId: 'admin', password: 'Admin#123' });
    assert.equal(va.status, 200, 'admin login (slash) via Vercel entry');
    assert.ok(va.json.token);
    const vt = await vReq('POST', '/api/auth/teacher-login', { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' });
    assert.equal(vt.status, 200, 'teacher login (hyphen) via Vercel entry');
    assert.ok(vt.json.token);
    const vs = await vReq('POST', '/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
    assert.equal(vs.status, 200, 'student login (hyphen) via Vercel entry');
    assert.ok(vs.json.token);
    assert.equal((await vReq('GET', '/api/bootstrap')).status, 401, 'bootstrap still gated via Vercel entry');
  } finally {
    await new Promise((resolve) => vServer.close(resolve));
  }

  // Unit: the middleware's public-path matcher tolerates prefixes
  // (mount points, rewrite destinations) and query strings, and does
  // NOT open protected routes.
  const isPublic = app.isPublicPath;
  assert.equal(typeof isPublic, 'function', 'app exposes isPublicPath for this test');
  for (const p of [
    '/api/health',
    '/api/auth/admin-login', '/api/auth/teacher-login', '/api/auth/student-login',
    '/api/auth/admin/login', '/api/auth/teacher/login', '/api/auth/student/login',
    '/api/index.js/api/auth/admin-login', // rewrite-destination prefix
    '/some-mount/api/auth/teacher/login', // arbitrary mount prefix
    '/api/auth/student-login?next=%2F', // query string
  ]) assert.equal(isPublic(p), true, `public: ${p}`);
  for (const p of [
    '/api/bootstrap', '/api/auth/logout', '/api/auth/change-password',
    '/api/settings', '/api/audit', '/api/auth/admin-login/extra',
  ]) assert.equal(isPublic(p), false, `protected: ${p}`);

  // Behavioural, through the real middleware: a login-shaped path under
  // an unknown prefix passes the gate (404 = no route there, but NOT
  // the middleware's 401), while a protected route under the same
  // prefix still 401s without a token.
  const prefixed = await req('POST', '/vercel-ish/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  assert.equal(prefixed.status, 404, 'prefixed login path must pass the auth gate (404, not 401)');
  assert.equal((await req('GET', '/vercel-ish/api/bootstrap')).status, 401, 'prefixed protected route still gated');
});

/* ------------------------------------------- (a)+(f) calc & leave flow */
test('calculation: Late counts, approved leave excluded + converted, unmarked counts in denominator', async () => {
  await resetAll();
  // Register a test student in the IT / 2023-2027 / Evening scope.
  const reg = await req('POST', '/api/students', {
    token: tokens.t101,
    body: { name: 'Test Student', collegeRoll: '900001', gcRoll: '900101', phone: '0300-0000001', email: 's900001@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const sid = reg.json.student.id;
  const mark = (date, studentId, status) => req('POST', '/api/attendance/mark', {
    token: tokens.t101,
    body: { ...SCOPE, subject: SUBJ, date, studentId, status },
  });
  // D1 Present, D2 Late, D3 Absent (will be converted by approved leave)
  assert.equal((await mark('2026-01-05', sid, 'Present')).status, 200);
  assert.equal((await mark('2026-01-06', sid, 'Late')).status, 200);
  assert.equal((await mark('2026-01-07', sid, 'Absent')).status, 200);
  // D4: a lecture exists (Abdullah marked) but our student is never marked → Not Marked, still eligible
  assert.equal((await mark('2026-01-08', tokens.studentId, 'Present')).status, 200);

  // Student applies for leave on D3 only; teacher approves.
  // (Phase 2: a newly registered student ACTIVATES first — College Roll
  // + GC Roll proof — and only then logs in with his password.)
  await activateStudent('900001', '900101', '900101');
  const stLogin = await loginStudent('900001', '900101');
  const applied = await req('POST', '/api/leaves', {
    token: stLogin.token,
    body: { fromDate: '2026-01-07', toDate: '2026-01-07', reason: 'Fever / Illness', leaveType: 'Sick Leave', semester: '5th Semester' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  const leaveId = applied.json.leave.id;
  const decided = await req('POST', `/api/leaves/${leaveId}/decision`, { token: tokens.t101, body: { status: 'Approved' } });
  assert.equal(decided.status, 200);
  assert.equal(decided.json.leave.decidedBy, 'Prof. Ayesha Khan', 'decidedBy must come from the token');

  // The Absent on D3 was converted to Leave (visible in the register).
  const regDay = await req('GET', '/api/reports/register?date=2026-01-07', { token: tokens.t101 });
  const lec = regDay.json.lectures.find((l) => l.subject === SUBJ);
  const row = lec.roster.find((s) => s.id === sid);
  assert.equal(row.status, 'Leave', 'Absent must be converted to Leave on approval');

  // Shared calculation: eligible = D1, D2, D4 = 3 (D3 excluded — approved leave);
  // attended = Present + Late = 2 → 66.7%.
  const q = await req('GET', '/api/reports/query?collegeRoll=900001&from=2026-01-01&to=2026-01-31', { token: tokens.t101 });
  const sum = q.json.summary.find((s) => s.studentId === sid);
  assert.ok(sum, 'summary row for test student');
  assert.equal(sum.present, 1);
  assert.equal(sum.late, 1);
  assert.equal(sum.absent, 0);
  assert.equal(sum.notMarked, 1);
  assert.equal(sum.eligible, 3);
  assert.equal(sum.percentage, 66.7);

  // The student summary endpoint must agree with the (unranged) reports
  // query — same helper, same numbers, including seed lectures.
  const qAll = await req('GET', '/api/reports/query?collegeRoll=900001', { token: tokens.admin });
  const sumAll = qAll.json.summary.find((s) => s.studentId === sid);
  const own = await req('GET', `/api/student/${sid}/summary`, { token: tokens.t101 });
  assert.equal(own.json.overall.total, sumAll.eligible);
  assert.equal(own.json.overall.percentage, sumAll.percentage);

  // (f) Lecture created AFTER an approval auto-gets Leave records:
  // approve leave for D5 first, then open the D5 lecture by marking Abdullah.
  const applied2 = await req('POST', '/api/leaves', {
    token: stLogin.token,
    body: { fromDate: '2026-01-09', toDate: '2026-01-09', reason: 'Personal Work', leaveType: 'Casual Leave', semester: '5th Semester' },
  });
  await req('POST', `/api/leaves/${applied2.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Approved' } });
  assert.equal((await mark('2026-01-09', tokens.studentId, 'Present')).status, 200);
  const regDay5 = await req('GET', '/api/reports/register?date=2026-01-09', { token: tokens.t101 });
  const lec5 = regDay5.json.lectures.find((l) => l.subject === SUBJ);
  assert.equal(lec5.roster.find((s) => s.id === sid).status, 'Leave', 'lecture created after approval must auto-create the Leave record');
  // …and D5 stays out of the eligible denominator.
  const q2 = await req('GET', '/api/reports/query?collegeRoll=900001&from=2026-01-01&to=2026-01-31', { token: tokens.t101 });
  assert.equal(q2.json.summary.find((s) => s.studentId === sid).eligible, 3);

  // Pending / rejected leave has NO effect: apply + reject a leave for D4 —
  // the Not Marked D4 lecture must remain eligible (percentage unchanged).
  const applied3 = await req('POST', '/api/leaves', {
    token: stLogin.token,
    body: { fromDate: '2026-01-08', toDate: '2026-01-08', reason: 'Personal Work', leaveType: 'Casual Leave', semester: '5th Semester' },
  });
  await req('POST', `/api/leaves/${applied3.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Rejected', reason: 'Not approved for this date' } });
  const q3 = await req('GET', '/api/reports/query?collegeRoll=900001&from=2026-01-01&to=2026-01-31', { token: tokens.t101 });
  assert.equal(q3.json.summary.find((s) => s.studentId === sid).percentage, 66.7);
});

/* ------------------------------------------------- (b) duplicate scan */
test('duplicate scan prevention: second scan reports already marked, no duplicate record', async () => {
  await resetAll();
  const body = { ...SCOPE, subject: 'Web Development', date: '2026-02-02', roll: await qrFor('232838') };
  const first = await req('POST', '/api/attendance/scan', { token: tokens.t101, body });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.ok(!first.json.alreadyMarked);
  const second = await req('POST', '/api/attendance/scan', { token: tokens.t101, body });
  assert.equal(second.status, 200);
  assert.equal(second.json.alreadyMarked, true);
  // Exactly one detailed row for that student+lecture in the report.
  const q = await req('GET', '/api/reports/query?collegeRoll=232838&subject=Web%20Development&from=2026-02-02&to=2026-02-02', { token: tokens.t101 });
  assert.equal(q.json.lectures.length, 1);
  assert.equal(q.json.lectures[0].status, 'Present');
  // Unknown roll is rejected.
  const bad = await req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...body, roll: '000000' } });
  assert.equal(bad.status, 404);
});

/* ------------------------------------------- (c) combined filter query */
test('reports query: department + subject + status + roll filters combine', async () => {
  await resetAll();
  const reg = await req('POST', '/api/students', {
    token: tokens.admin,
    body: { name: 'Filter Student', collegeRoll: '900002', gcRoll: '900102', phone: '0300-0000002', email: 's900002@example.com', ...SCOPE, semester: '3rd' },
  });
  const sid = reg.json.student.id;
  const mark = (date, subject, status) => req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject, date, studentId: sid, status } });
  await mark('2026-03-02', SUBJ, 'Absent');
  await mark('2026-03-03', SUBJ, 'Present');
  await mark('2026-03-03', 'Database Systems', 'Absent');

  const all = await req('GET', `/api/reports/query?collegeRoll=900002&department=${encodeURIComponent(SCOPE.department)}&from=2026-03-01&to=2026-03-31`, { token: tokens.admin });
  assert.equal(all.json.lectures.length, 3);
  const bySubject = await req('GET', `/api/reports/query?collegeRoll=900002&department=${encodeURIComponent(SCOPE.department)}&subject=${encodeURIComponent(SUBJ)}&from=2026-03-01&to=2026-03-31`, { token: tokens.admin });
  assert.equal(bySubject.json.lectures.length, 2);
  assert.ok(bySubject.json.lectures.every((r) => r.subject === SUBJ));
  const combined = await req('GET', `/api/reports/query?collegeRoll=900002&department=${encodeURIComponent(SCOPE.department)}&subject=${encodeURIComponent(SUBJ)}&status=Absent&from=2026-03-01&to=2026-03-31`, { token: tokens.admin });
  assert.equal(combined.json.lectures.length, 1);
  assert.equal(combined.json.lectures[0].status, 'Absent');
  assert.equal(combined.json.lectures[0].date, '2026-03-02');
  // Semester filter: the student is 3rd semester; asking for 5th excludes him.
  const sem = await req('GET', '/api/reports/query?collegeRoll=900002&semester=5th', { token: tokens.admin });
  assert.equal(sem.json.summary.length, 0);
  const semOk = await req('GET', '/api/reports/query?collegeRoll=900002&semester=3rd', { token: tokens.admin });
  assert.equal(semOk.json.summary.length, 1);
  // Teacher scoping: T-102 (Bilal) did not take these lectures — his query is empty,
  // and rows in T-101's query all belong to T-101 when both have lectures in seed data.
  const t102q = await req('GET', '/api/reports/query?collegeRoll=900002', { token: tokens.t102 });
  assert.equal(t102q.json.lectures.length, 0);
  const t101q = await req('GET', '/api/reports/query', { token: tokens.t101 });
  assert.ok(t101q.json.lectures.every((r) => r.teacherId === 'T-101'), 'teacher query leaked another teacher\'s lectures');
});

/* ------------------------------------------------- (d)+(g)+(h) exports */
test('exports: BOM, Urdu names, formula guard, numeric %, counts match preview and screen, empty exports valid', async () => {
  await resetAll();
  // Urdu-named student + a formula-looking name, same scope.
  const urdu = await req('POST', '/api/students', {
    token: tokens.admin,
    body: { name: 'علی رضا', collegeRoll: '900003', gcRoll: '900103', phone: '0300-0000003', email: 's900003@example.com', ...SCOPE, semester: '7th' },
  });
  assert.equal(urdu.status, 200, JSON.stringify(urdu.json));
  const evil = await req('POST', '/api/students', {
    token: tokens.admin,
    body: { name: '=2+5+cmd', collegeRoll: '900004', gcRoll: '900104', phone: '0300-0000004', email: 's900004@example.com', ...SCOPE, semester: '7th' },
  });
  assert.equal(evil.status, 200);
  await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-04-01', studentId: urdu.json.student.id, status: 'Present' } });
  await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-04-02', studentId: urdu.json.student.id, status: 'Absent' } });

  // Preview count == on-screen query detailed count == CSV data rows.
  const filters = `department=${encodeURIComponent(SCOPE.department)}&subject=${encodeURIComponent(SUBJ)}&from=2026-04-01&to=2026-04-02`;
  const screen = await req('GET', `/api/reports/query?${filters}`, { token: tokens.admin });
  const preview = await req('GET', `/api/exports/preview?type=detailed&${filters}`, { token: tokens.admin });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.count, screen.json.lectures.length);
  assert.ok(preview.json.count > 0);
  assert.equal(preview.json.sample.length, Math.min(10, preview.json.count));
  assert.ok(preview.json.filename.includes('information-technology'), preview.json.filename);

  const dl = await fetch(`${base}/api/exports/download?type=detailed&format=csv&${filters}`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  assert.equal(dl.status, 200);
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'CSV must start with the UTF-8 BOM');
  const csv = buf.toString('utf8');
  assert.ok(csv.includes('علی رضا'), 'Urdu name must survive in the CSV');
  const dataLines = csv.replace(/^\uFEFF/, '').trim().split('\r\n').slice(1);
  assert.equal(dataLines.length, preview.json.count, 'CSV row count must equal preview count');

  // Formula guard + numeric percentage in the summary CSV.
  const sumDl = await fetch(`${base}/api/exports/download?type=summary&format=csv&collegeRoll=900003&from=2026-04-01&to=2026-04-30`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  const sumCsv = Buffer.from(await sumDl.arrayBuffer()).toString('utf8');
  const urduLine = sumCsv.split('\r\n').find((l) => l.includes('900003'));
  assert.ok(urduLine, 'summary row for Urdu student');
  assert.ok(/,50$/.test(urduLine.trim()), `percentage must be a bare number (1 of 2 = 50), got: ${urduLine}`);
  assert.ok(!urduLine.includes('%'), 'percentage must not carry a % sign');
  const evilDl = await fetch(`${base}/api/exports/download?type=summary&format=csv&collegeRoll=900004&from=2026-04-01&to=2026-04-30`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  const evilCsv = Buffer.from(await evilDl.arrayBuffer()).toString('utf8');
  assert.ok(evilCsv.includes("'=2+5+cmd"), 'formula-like cell must be apostrophe-prefixed');

  // XLSX + PDF of the same export are real files.
  const xlsx = await fetch(`${base}/api/exports/download?type=summary&format=xlsx&collegeRoll=900003&from=2026-04-01&to=2026-04-30`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  assert.equal(xlsx.status, 200);
  const xbuf = Buffer.from(await xlsx.arrayBuffer());
  assert.equal(xbuf.subarray(0, 2).toString('latin1'), 'PK', 'XLSX is a zip');
  const pdf = await fetch(`${base}/api/exports/download?type=summary&format=pdf&collegeRoll=900003&from=2026-04-01&to=2026-04-30`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  assert.equal(pdf.status, 200);
  const pbuf = Buffer.from(await pdf.arrayBuffer());
  assert.equal(pbuf.subarray(0, 4).toString('latin1'), '%PDF');

  // (h) Empty range: valid files, zero data rows.
  const emptyPrev = await req('GET', '/api/exports/preview?type=summary&from=2030-01-01&to=2030-01-31', { token: tokens.admin });
  assert.equal(emptyPrev.json.count, 0);
  const emptyCsv = await fetch(`${base}/api/exports/download?type=summary&format=csv&from=2030-01-01&to=2030-01-31`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  assert.equal(emptyCsv.status, 200);
  const emptyBuf = Buffer.from(await emptyCsv.arrayBuffer());
  assert.deepEqual([...emptyBuf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  assert.equal(emptyBuf.toString('utf8').replace(/^\uFEFF/, '').trim().split('\r\n').length, 1, 'header only');

  // Export history recorded the downloads; teacher sees only his own.
  const hist = await req('GET', '/api/exports/history', { token: tokens.admin });
  assert.ok(hist.json.history.length >= 4, 'history should record the downloads above');
  assert.ok(hist.json.history.every((h) => h.byName && h.type && h.format && typeof h.rowCount === 'number'));
});

/* ------------------------------------------- regression: core flows */
test('regression: register/import/scan/correction/deactivate/reissue/leave/reset all work with tokens', async () => {
  await resetAll();
  // CSV bulk import (staff) with semester column
  const bulk = await req('POST', '/api/students/bulk', {
    token: tokens.t101,
    body: { students: [{ name: 'Bulk One', collegeRoll: '900010', gcRoll: '900110', phone: '0300-0000010', email: 's900010@example.com', ...SCOPE, semester: '2nd' }] },
  });
  assert.equal(bulk.json.imported, 1);
  assert.equal(bulk.json.results[0].student.semester, '2nd');
  // Duplicate roll rejected (BUG-03: 409 Conflict, was 400)
  const dup = await req('POST', '/api/students', { token: tokens.t101, body: { name: 'Dup', collegeRoll: '900010', gcRoll: '900110', phone: '0300-0000010', email: 'dup900010@example.com', ...SCOPE } });
  assert.equal(dup.status, 409);
  // Correction requires a reason and is audit-logged with a lecture snapshot
  const sid = bulk.json.results[0].student.id;
  await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-04', studentId: sid, status: 'Present' } });
  const noReason = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-04', studentId: sid, status: 'Absent' } });
  assert.equal(noReason.status, 400);
  const corr = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-04', studentId: sid, status: 'Absent', reason: 'Marked by mistake' } });
  assert.equal(corr.json.corrected, true);
  // Mark-all-absent writes records + an audit entry
  const maa = await req('POST', '/api/attendance/mark-all-absent', { token: tokens.t101, body: { ...SCOPE, subject: 'Database Systems', date: '2026-05-05' } });
  assert.ok(maa.json.marked > 0);
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  const corrEntry = audit.json.audit.find((a) => a.type === 'attendance-correction' && a.studentId === sid);
  assert.ok(corrEntry && corrEntry.subject === SUBJ && corrEntry.date === '2026-05-04' && corrEntry.teacherName, 'correction audit needs the lecture snapshot');
  assert.ok(audit.json.audit.some((a) => a.type === 'mark-all-absent' && a.count === maa.json.marked), 'mark-all-absent audit entry missing');
  // Deactivate → scan refused; reactivate → scan works
  await req('POST', `/api/students/${sid}/deactivate`, { token: tokens.admin, body: {} });
  const refused = await req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-06', roll: await qrFor('900010') } });
  assert.equal(refused.status, 400);
  await req('POST', `/api/students/${sid}/reactivate`, { token: tokens.admin, body: {} });
  const okScan = await req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-06', roll: await qrFor('900010') } });
  assert.equal(okScan.status, 200);
  // Card reissue (staff) increments the version
  const re = await req('POST', `/api/students/${sid}/reissue-card`, { token: tokens.t101, body: {} });
  assert.equal(re.json.cardVersion, 2);
  // Defaulter threshold setting: admin can change, teacher cannot
  assert.equal((await req('POST', '/api/settings', { token: tokens.t101, body: { defaulterThreshold: 60 } })).status, 403);
  const set = await req('POST', '/api/settings', { token: tokens.admin, body: { defaulterThreshold: 60 } });
  assert.equal(set.json.defaulterThreshold, 60);
  const get = await req('GET', '/api/settings', { token: tokens.t101 });
  assert.equal(get.json.defaulterThreshold, 60);
  // Logout invalidates the token
  const t = await loginTeacher('T-103', 'Fatima#103');
  assert.equal((await req('GET', '/api/bootstrap', { token: t })).status, 200);
  await req('POST', '/api/auth/logout', { token: t });
  assert.equal((await req('GET', '/api/bootstrap', { token: t })).status, 401);
});

/* ----------------------- (migration) legacy data ---------------------- */
/* Regression test for the live-login failure: the production MongoDB
   document predates token auth, so its admin/teacher passwords are
   PLAINTEXT and it has none of the new-era fields (sessions, exports,
   settings, audit, student semester/program). The load-time migrate()
   in store.js must bring it forward so the ORIGINAL passwords keep
   working — this exercises the real migrate() (the same function
   store.init() applies to stored data) plus the real HTTP handlers. */
test('migration: legacy plaintext document logs in after load-time migration', async () => {
  const store = require('../src/store');
  const { buildSeed } = require('../src/seed');
  // Reconstruct the legacy document: today's seed records with the
  // new-era changes un-applied — plaintext passwords, no new fields.
  const legacy = buildSeed();
  legacy.admins.forEach((a) => { a.password = 'Admin#123'; });
  const plainPw = { 'T-101': 'Ayesha#101', 'T-102': 'Bilal#102', 'T-103': 'Fatima#103' };
  legacy.teachers.forEach((t) => { t.password = plainPw[t.teacherId]; });
  delete legacy.sessions;
  delete legacy.exports;
  delete legacy.settings;
  delete legacy.audit;
  legacy.students.forEach((s) => { delete s.semester; delete s.program; });
  delete legacy.counters.export;
  delete legacy.counters.audit;

  const changed = store.migrate(legacy);
  assert.equal(changed, true, 'migration must report changes for a legacy document');
  assert.ok(legacy.admins.every((a) => String(a.password).startsWith('scrypt$')), 'admin passwords hashed by migration');
  assert.ok(legacy.teachers.every((t) => String(t.password).startsWith('scrypt$')), 'teacher passwords hashed by migration');
  assert.ok(Array.isArray(legacy.exports), 'migration adds exports');
  // Sessions no longer live in the main document: a legacy `sessions`
  // array is stripped by migration (those tokens are invalidated).
  legacy.sessions = [{ token: 'legacy-token', role: 'admin', id: 'admin', name: 'Super Admin', expiresAt: new Date(Date.now() + 60000).toISOString() }];
  store.migrate(legacy);
  assert.equal(legacy.sessions, undefined, 'migration must strip the legacy in-document sessions array');
  assert.equal(legacy.settings.defaulterThreshold, 75, 'migration adds default settings');
  assert.ok(legacy.students.every((s) => s.semester && s.program), 'migration defaults student semester/program');

  store._replaceDB(legacy);
  try {
    // The ORIGINAL passwords must log in against the migrated document…
    const a = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
    assert.equal(a.status, 200, 'admin login against migrated legacy document');
    assert.ok(a.json.token, 'admin login issues a token');
    const t = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } });
    assert.equal(t.status, 200, 'teacher login against migrated legacy document');
    assert.ok(t.json.token, 'teacher login issues a token');
    // …the issued token must actually authorize…
    assert.equal((await req('GET', '/api/bootstrap', { token: a.json.token })).status, 200);
    // …and wrong passwords must still fail.
    assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'wrong' } })).status, 401);
    assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'wrong' } })).status, 401);
  } finally {
    // Restore the standard seed + sessions for any later tests.
    store.reset();
    await resetAll();
  }
});

/* ------------------- self-service change password -------------------- */
test('change password: teacher self-service, validation, other sessions invalidated, admin reset intact', async () => {
  await resetAll();
  const change = (token, currentPassword, newPassword) =>
    req('POST', '/api/auth/change-password', { token, body: { currentPassword, newPassword } });

  // A second live session for the same teacher (e.g. left open elsewhere).
  const other = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', email: 'teacher@example.com', password: 'Bilal#102' } });
  assert.equal(other.status, 200);
  const otherToken = other.json.token;
  const t102 = await loginTeacher('T-102', 'Bilal#102');

  // Wrong current password → 401, and the password is unchanged.
  assert.equal((await change(t102, 'not-the-password', 'NewPass#102')).status, 401);
  // Validation: too short → 400; same as current → 400; missing fields → 400.
  assert.equal((await change(t102, 'Bilal#102', 'short')).status, 400);
  assert.equal((await change(t102, 'Bilal#102', 'Bilal#102')).status, 400);
  assert.equal((await req('POST', '/api/auth/change-password', { token: t102, body: {} })).status, 400);
  // No token at all → 401 (the endpoint sits behind requireAuth).
  assert.equal((await req('POST', '/api/auth/change-password', { body: { currentPassword: 'x', newPassword: 'yyyyyyyy' } })).status, 401);

  // Correct current password → 200.
  const ok = await change(t102, 'Bilal#102', 'NewPass#102');
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.ok, true);
  // The session that made the change stays valid; the OTHER session dies.
  assert.equal((await req('GET', '/api/bootstrap', { token: t102 })).status, 200, 'current session must stay valid');
  assert.equal((await req('GET', '/api/bootstrap', { token: otherToken })).status, 401, 'other sessions must be invalidated');
  // Old password no longer logs in; the new one does.
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', email: 'teacher@example.com', password: 'Bilal#102' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', email: 'teacher@example.com', password: 'NewPass#102' } })).status, 200);

  // Student token: since Phase 2 students have real passwords — the
  // seed student changes his (113536 → NewPass#123), the old password
  // stops working, and he changes it straight back so later groups
  // see the untouched seed state.
  const stChange = await change(tokens.student, '113536', 'NewPass#123');
  assert.equal(stChange.status, 200, JSON.stringify(stChange.json));
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: 'NewPass#123' } })).status, 200);
  assert.equal((await change(tokens.student, 'NewPass#123', '113536')).status, 200);

  // The Super Admin can change his OWN password the same way
  // (tokens.admin is the session making the change, so it stays valid).
  const aChange = await change(tokens.admin, 'Admin#123', 'NewAdmin#123');
  assert.equal(aChange.status, 200, JSON.stringify(aChange.json));
  assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'NewAdmin#123' } })).status, 200);

  // Admin reset-password still works exactly as before: the admin sets
  // T-102's password and the teacher's self-chosen one stops working.
  const reset = await req('POST', '/api/teachers/T-102/reset-password', { token: tokens.admin, body: { password: 'Bilal#102' } });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', email: 'teacher@example.com', password: 'NewPass#102' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', email: 'teacher@example.com', password: 'Bilal#102' } })).status, 200);

  // Restore the demo state: tokens.admin is still a valid session (it made
  // the admin's own change), so use it to reset the seed — after that the
  // seed passwords work again and resetAll can re-issue fresh tokens.
  assert.equal((await req('POST', '/api/admin/reset-demo', { token: tokens.admin })).status, 200);
  await resetAll();
});

/* --------------- session durability / serverless race ---------------- */
/* Regression test for the intermittent session bounce ("login nhi ho
   raha", and its mid-session variant where /api/audit, /api/settings,
   /api/leaves and /api/reports/* flip-flopped between 200 and 401
   "Not signed in" for a signed-in user until the client gave up and
   expired the session).
   ROOT CAUSE: sessions used to live inside the single whole store
   document. Every serverless instance keeps its own in-memory copy of
   that document and saves the WHOLE document back, so an instance
   that loaded its copy before a login held a document WITHOUT the
   session — and any later whole-document save from such an instance
   (a debounced persist, a saveNow flush, the old middleware's
   flush-before-reload) overwrote Mongo with the stale copy and
   DESTROYED the session in storage. Sequential calls passed; the
   failure needed parallel multi-instance traffic.
   THE FIX: sessions live in their own collection (sessions.js),
   validated by direct read, never via the main document.
   This test stands in fake persistence with real snapshot semantics
   (writes and reads deep-clone, like Mongo) for BOTH the main
   document and the sessions backend, and proves:
   1. a login response implies the session is ALREADY in the sessions
      store — and NOT anywhere in the main document;
   2. a stale instance overwriting the main document with its
      pre-login snapshot (the exact write that used to kill sessions)
      cannot invalidate the token;
   3. the token survives a fresh load of the main document, and a
      parallel burst of protected calls all succeed with it;
   4. logout and change-password invalidation still work against the
      sessions store, and an unknown token still 401s. */
function makeFakeDocModel(initialData) {
  const cell = { doc: structuredClone(initialData) };
  return {
    cell,
    findOne: () => ({ lean: async () => ({ key: 'main', data: structuredClone(cell.doc) }) }),
    updateOne: async (_filter, update) => { cell.doc = structuredClone(update.data); return { acknowledged: true }; },
  };
}

const sessionKey = (token) => require('crypto').createHash('sha256').update(String(token)).digest('hex');

/* Fake sessions backend with the same interface as sessions.js's real
   backends; stored sessions are deep-cloned in and out, like a real
   database round-trip. */
function makeFakeSessionBackend() {
  const cell = { docs: new Map() }; // sha256(token) -> stored session (hashed at rest)
  return {
    cell,
    create: async (sess) => { cell.docs.set(sess.token, structuredClone(sess)); },
    get: async (token) => {
      const s = cell.docs.get(token);
      return s ? structuredClone(s) : null;
    },
    remove: async (token) => { cell.docs.delete(token); },
    removeForUser: async (role, actorId, exceptToken) => {
      for (const [token, s] of cell.docs) {
        if (s.role === role && s.id === actorId && token !== exceptToken) cell.docs.delete(token);
      }
    },
    clear: async () => { cell.docs.clear(); },
    prune: async () => {},
    // Phase 9A: mirror the real backends' idle-activity touch.
    touch: async (token, lastSeenAt) => {
      const s = cell.docs.get(token);
      if (s) s.lastSeenAt = lastSeenAt;
    },
  };
}

test('sessions live outside the main document: stale whole-document overwrite cannot kill a token', async () => {
  const store = require('../src/store');
  const sessions = require('../src/sessions');
  await resetAll();
  // The main document as persistence held it BEFORE the test login —
  // this becomes the stale in-memory copy a "second instance" holds.
  const preLoginDoc = structuredClone(store.getDB());
  const fakeMain = makeFakeDocModel(preLoginDoc);
  const fakeSessions = makeFakeSessionBackend();
  store._setPersistenceForTest(fakeMain);
  sessions._setBackendForTest(fakeSessions);
  try {
    // (1) Login — by the time the response arrives, the session must
    // already be durable in the SESSIONS store, and the token must
    // not exist anywhere in the main document.
    const login = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
    assert.equal(login.status, 200, 'admin login');
    const token = login.json.token;
    assert.ok(token);
    assert.ok(fakeSessions.cell.docs.has(sessionKey(token)), 'session (hashed id) must be in the sessions store before the login response is sent');
    assert.ok(!fakeSessions.cell.docs.has(token), 'plaintext token must never be a storage key');
    assert.ok(!JSON.stringify(fakeMain.cell.doc).includes(token), 'token must NOT be stored in the main document');
    assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200);

    // (2) THE killer write: a stale instance whose in-memory document
    // predates the login saves the WHOLE document back over storage.
    // Under the old design this erased the session from the database;
    // now the token must still validate, because sessions live
    // elsewhere.
    store._replaceDB(structuredClone(preLoginDoc));
    await store.saveNow(); // the stale whole-document overwrite lands
    assert.ok(!JSON.stringify(fakeMain.cell.doc).includes(token), 'precondition: persisted main document has no trace of the token');
    assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200, 'stale whole-document overwrite must not invalidate the token');
    assert.equal((await req('GET', '/api/settings', { token })).status, 200);
    assert.equal((await req('GET', '/api/audit', { token })).status, 200);

    // (3a) A fresh load of the main document (a cold instance starting
    // from storage) still validates the token.
    await store.reload();
    assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200, 'token must survive a fresh store load');

    // (3b) The live failure shape: a parallel burst of protected
    // calls (the dashboard fires these together) — all must succeed.
    const burst = await Promise.all([
      req('GET', '/api/bootstrap', { token }),
      req('GET', '/api/overview', { token }),
      req('GET', '/api/leaves', { token }),
      req('GET', '/api/reports/query', { token }),
      req('GET', '/api/audit', { token }),
      req('GET', '/api/settings', { token }),
      req('GET', '/api/bootstrap', { token }),
      req('GET', '/api/audit', { token }),
    ]);
    assert.ok(burst.every((r) => r.status === 200), `parallel burst must be all-200, got: ${burst.map((r) => r.status).join(',')}`);

    // (4a) Change-password invalidation against the sessions store:
    // two teacher sessions; changing the password via one kills the
    // other and keeps the caller's.
    const t1 = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } });
    const t2 = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } });
    assert.equal(t1.status, 200); assert.equal(t2.status, 200);
    const changed = await req('POST', '/api/auth/change-password', { token: t1.json.token, body: { currentPassword: 'Fatima#103', newPassword: 'Fatima#999' } });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.equal((await req('GET', '/api/bootstrap', { token: t1.json.token })).status, 200, 'the session that changed the password stays valid');
    assert.equal((await req('GET', '/api/bootstrap', { token: t2.json.token })).status, 401, 'the other session must be invalidated');
    assert.ok(!fakeSessions.cell.docs.has(sessionKey(t2.json.token)), 'invalidated session must be gone from the sessions store');

    // (4b) Logout removes exactly its own token from the sessions store.
    await req('POST', '/api/auth/logout', { token: t1.json.token });
    assert.ok(!fakeSessions.cell.docs.has(sessionKey(t1.json.token)), 'logged-out session must be gone from the sessions store');
    assert.equal((await req('GET', '/api/bootstrap', { token: t1.json.token })).status, 401);
    assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200, 'other users\' sessions are untouched by the logout');

    // (4c) An unknown token still 401s (no reload dance, no spacing).
    assert.equal((await req('GET', '/api/bootstrap', { token: 'token-that-exists-nowhere' })).status, 401);
  } finally {
    sessions._setBackendForTest(null);
    store._setPersistenceForTest(null);
    store.reset();
    await resetAll();
  }
});

/* ------------- init gate + no memory fallback for sessions ------------ */
/* Regression test for the DEFINITIVE production root cause of the
   login bounce. The previous group proved sessions survive stale
   whole-document overwrites; this one covers the other half, found by
   reading the serverless path end to end: index.js did
   `const ready = store.init()` and exported the app IMMEDIATELY —
   nothing in api/index.js ever awaited `ready`. store.init() is
   async (mongoose connect + document load), so a cold instance served
   requests while initialisation was still in flight — and forever,
   on instances whose connect failed and which silently settled into
   demo mode. On such an instance getDB() already returns the seed
   (assigned synchronously), so logins "worked" against demo
   credentials, while sessions.bindMongo() had not yet run, so the
   token was written into that instance's private in-memory Map. Once
   init completed — or the next request landed on an initialised
   instance — sessions.get() queried the real Mongo sessions
   collection, found nothing, and returned 401. Sequential calls
   passed (one warm instance); parallel bursts flip-flopped.
   THE FIX, exercised here:
   - index.js gates EVERY request on store.ready (first middleware);
   - store.init() retries connect+load 3 times before demo mode;
   - with MONGO_URI set (mongoExpected), sessions NEVER fall back to
     the memory Map: backend errors propagate — logins answer 500 and
     requireAuth answers 503, never a phantom token and never a 401.
   (a) A login issued while init is still in flight (store.ready
       replaced by a delayed promise standing in for the delayed
       connect/load, and a fake backend standing in for the Mongo
       sessions collection) must WAIT for the gate, then land its
       token in the Mongo-side backend — memory stays empty — and
       the token must validate afterwards.
   (b) With mongoExpected set and the sessions backend forced to
       throw, a login must surface an error (500) and write NOTHING
       to the memory Map; a protected call must answer 503, not 401.
   (c) /api/health reports the store mode (`db`). */
test('init gate: logins wait for store.ready; mongo-expected sessions never fall back to memory', async () => {
  const store = require('../src/store');
  const sessions = require('../src/sessions');
  const originalReady = store.ready;
  try {
    // Start from a genuinely empty memory Map (demo backend active).
    sessions.setMongoExpected(false);
    sessions._setBackendForTest(null);
    await sessions.clear();
    assert.equal(sessions._memorySizeForTest(), 0, 'precondition: memory sessions empty');

    // (c) Health reports the mode — this harness runs the demo store.
    const health = await req('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.db, 'demo', 'health must report the store mode');
    assert.equal(store.useMongo(), false);

    // (a) Delayed init: the gate must hold the login until ready
    // resolves; the token then lands in the Mongo-side backend only.
    const fakeMongoSessions = makeFakeSessionBackend();
    let releaseInit;
    store.ready = new Promise((resolve) => { releaseInit = resolve; });
    sessions.setMongoExpected(true);
    sessions._setBackendForTest(fakeMongoSessions);
    let loginSettled = false;
    const loginPromise = req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })
      .then((r) => { loginSettled = true; return r; });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(loginSettled, false, 'login must be held by the init gate while init is in flight');
    assert.equal(fakeMongoSessions.cell.docs.size, 0, 'no session may be created before init settles');
    releaseInit();
    const login = await loginPromise;
    assert.equal(login.status, 200, `login after init settles: ${JSON.stringify(login.json)}`);
    assert.ok(login.json.token, 'login returns a token');
    assert.ok(fakeMongoSessions.cell.docs.has(sessionKey(login.json.token)), 'token hash must be stored in the Mongo-side sessions backend');
    assert.equal(sessions._memorySizeForTest(), 0, 'token must NOT be stranded in the in-memory Map');
    assert.equal((await req('GET', '/api/bootstrap', { token: login.json.token })).status, 200, 'token validates after init settles');

    // (b) Backend forced to throw, mongoExpected still set: the
    // failure propagates — login 500, auth 503 — and memory stays
    // empty (no silent fallback write, no phantom token).
    const boom = async () => { throw new Error('mongo sessions backend forced to throw (test)'); };
    sessions._setBackendForTest({ create: boom, get: boom, remove: boom, removeForUser: boom, clear: boom, prune: boom });
    const failedLogin = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } });
    assert.equal(failedLogin.status, 500, `login must surface the session-store failure, got ${failedLogin.status}: ${JSON.stringify(failedLogin.json)}`);
    assert.ok(!failedLogin.json.token, 'a failed session create must not yield a token');
    assert.equal(sessions._memorySizeForTest(), 0, 'failed Mongo session create must NOT write to the memory Map');
    const unavailable = await req('GET', '/api/bootstrap', { token: login.json.token });
    assert.equal(unavailable.status, 503, 'session-store failure in requireAuth must be a 503, not a 401');
    assert.match(unavailable.json.error, /unavailable/i);
  } finally {
    sessions._setBackendForTest(null);
    sessions.setMongoExpected(false);
    store.ready = originalReady;
    store.reset();
    await resetAll();
  }
});

/* ============================ PHASE 2 ============================== */
/* Security & permissions: student password auth (GAP-001), login
   throttling (GAP-002), deactivation lockout (GAP-003), teacher
   assignments + toggles (GAP-006), leave scoping (GAP-007), the
   GC-Roll leak (GAP-008), destructive routes (GAP-012/GAP-013) and
   the teacher lifecycle (GAP-019 part). */

test('phase2 student auth: activation → password login → staff reset code → deactivation lockout', async () => {
  await resetAll();
  // Register a fresh student (admin) — temporary password = College Roll, must change at first login.
  const reg = await req('POST', '/api/students', {
    token: tokens.admin,
    body: { name: 'Phase2 Student', collegeRoll: '900201', gcRoll: '900301', phone: '0300-0000201', email: 's900201@example.com', ...SCOPE, semester: '5th' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const sid = reg.json.student.id;
  assert.equal(reg.json.student.authStatus, 'active');
  assert.equal(reg.json.student.mustChangePassword, true);
  assert.equal(reg.json.temporaryPassword, '900201');
  assert.ok(!('passwordHash' in reg.json.student), 'registration response must not carry password material');

  // Wrong password → 401; temporary password (College Roll) logs in
  // but the portal stays gated until a new password is set.
  const early = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900201', password: 'whatever1' } });
  assert.equal(early.status, 401);
  const tempLogin = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900201', password: '900201' } });
  assert.equal(tempLogin.status, 200);
  assert.equal(tempLogin.json.student.mustChangePassword, true);
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900201', gcRoll: '900301' } })).status, 401);

  // Activation: wrong GC Roll → 401; short password → 400; correct → in.
  assert.equal((await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '900201', gcRoll: '000000', newPassword: 'MyPass#201' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '900201', gcRoll: '900301', newPassword: 'short' } })).status, 400);
  const act = await activateStudent('900201', '900301', 'MyPass#201');
  assert.ok(act.token, 'activation signs the student in');
  assert.equal(act.student.authStatus, 'active');
  // Second activation → 400 (already activated).
  assert.equal((await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '900201', gcRoll: '900301', newPassword: 'Other#201' } })).status, 400);
  // Password login: wrong → 401, right → 200.
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900201', password: 'wrong-pass' } })).status, 401);
  const login = await loginStudent('900201', 'MyPass#201');

  // Staff-issued reset code: an UNASSIGNED teacher cannot issue one…
  assert.equal((await req('POST', `/api/students/${sid}/issue-reset-code`, { token: tokens.t102, body: {} })).status, 403, 'T-102 is not assigned to the IT/Evening class');
  // …the assigned teacher (T-101) can. The code is shown once.
  const issued = await req('POST', `/api/students/${sid}/issue-reset-code`, { token: tokens.t101, body: {} });
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  assert.match(issued.json.code, /^\d{6}$/);
  // Wrong code → 401; right code → 200; reuse → refused (single-use).
  assert.equal((await req('POST', '/api/auth/student-reset-password', { body: { collegeRoll: '900201', code: '000000', newPassword: 'Reset#201' } })).status, 401);
  const reset = await req('POST', '/api/auth/student-reset-password', { body: { collegeRoll: '900201', code: issued.json.code, newPassword: 'Reset#201' } });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));
  assert.equal((await req('POST', '/api/auth/student-reset-password', { body: { collegeRoll: '900201', code: issued.json.code, newPassword: 'Again#201' } })).status, 400, 'reset code must be single-use');
  // The reset revoked the student's live session and changed the password.
  assert.equal((await req('GET', '/api/bootstrap', { token: login.token })).status, 401, 'reset must revoke existing sessions');
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900201', password: 'MyPass#201' } })).status, 401);
  const relogin = await loginStudent('900201', 'Reset#201');
  assert.ok(relogin.token);

  // Deactivation locks the student out completely: the live session
  // dies and a fresh login is refused; reactivation restores login.
  await req('POST', `/api/students/${sid}/deactivate`, { token: tokens.admin, body: {} });
  assert.equal((await req('GET', '/api/bootstrap', { token: relogin.token })).status, 401, 'deactivation must revoke sessions');
  const blocked = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900201', password: 'Reset#201' } });
  assert.equal(blocked.status, 403);
  assert.match(blocked.json.error, /deactivated/i);
  await req('POST', `/api/students/${sid}/reactivate`, { token: tokens.admin, body: {} });
  assert.ok((await loginStudent('900201', 'Reset#201')).token);

  // The audit log recorded the whole security trail.
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  for (const type of ['student-activation', 'student-reset-code-issued', 'student-password-reset']) {
    assert.ok(audit.json.audit.some((a) => a.type === type && a.studentId === sid), `audit must record ${type}`);
  }
});

test('phase2 rate limiting: repeated failures lock the account (429) — logins, student logins, activation', async () => {
  await resetAll();
  await app.throttle._clearForTest();
  // A throwaway teacher so the demo teachers' counters stay clean.
  const mk = await req('POST', '/api/teachers', {
    token: tokens.admin,
    body: { name: 'Throttle Teacher', teacherId: 'T-199', email: 'teacher@example.com', department: 'English', shift: 'Morning', password: 'Throttle#199' },
  });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  for (let i = 0; i < 10; i++) {
    assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-199', email: 'teacher@example.com', password: 'wrong' } })).status, 401, `failure ${i + 1} is a plain 401`);
  }
  const locked = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-199', email: 'teacher@example.com', password: 'Throttle#199' } });
  assert.equal(locked.status, 429, 'even the CORRECT password is refused while locked out');
  assert.match(locked.json.error, /too many/i);
  // Other accounts are unaffected by T-199's lockout.
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } })).status, 200);

  // Student policy is tighter (5 failures): 5 wrong → the correct
  // password gets a 429.
  await req('POST', '/api/students', { token: tokens.admin, body: { name: 'Throttle Student', collegeRoll: '900202', gcRoll: '900302', phone: '0300-0000202', email: 's900202@example.com', ...SCOPE } });
  await activateStudent('900202', '900302', 'Throttle#202');
  for (let i = 0; i < 5; i++) {
    assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900202', password: 'wrong' } })).status, 401);
  }
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '900202', password: 'Throttle#202' } })).status, 429);

  // Activation is throttled too (GC Roll guessing): 5 wrong GC Rolls
  // lock activation for that roll — the correct proof then gets 429.
  await req('POST', '/api/students', { token: tokens.admin, body: { name: 'Throttle Student 2', collegeRoll: '900203', gcRoll: '900303', phone: '0300-0000203', email: 's900203@example.com', ...SCOPE } });
  for (let i = 0; i < 5; i++) {
    assert.equal((await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '900203', gcRoll: '000000', newPassword: 'Throttle#203' } })).status, 401);
  }
  assert.equal((await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '900203', gcRoll: '900303', newPassword: 'Throttle#203' } })).status, 429);
});

test('phase2 teacher scoping: assignments + permission toggles enforced on every surface', async () => {
  await resetAll();
  // T-201: assigned ONLY to IT / 2023-2027 / Evening, subject Programming Fundamentals.
  const mk = await req('POST', '/api/teachers', {
    token: tokens.admin,
    body: {
      name: 'Scoped Teacher', teacherId: 'T-201', email: 'teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Scoped#201',
      assignments: [{ department: SCOPE.department, session: SCOPE.session, shift: SCOPE.shift, subjects: [SUBJ] }],
    },
  });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  assert.equal(mk.json.teacher.assignments.length, 1);
  const t201 = await loginTeacher('T-201', 'Scoped#201');
  /* Phase 7 (S8): a teacher created by the Admin must change his
     password before the guard lets him use the portal — perform the
     real first-login change here (the session survives it). */
  assert.equal((await req('POST', '/api/auth/change-password', { token: t201, body: { currentPassword: 'Scoped#201', newPassword: 'Scoped#201-new' } })).status, 200);

  // Roster: assigned scope+subject opens; another subject / class is 403.
  const rosterBody = { ...SCOPE, subject: SUBJ, date: '2026-06-01' };
  assert.equal((await req('POST', '/api/lectures/roster', { token: t201, body: rosterBody })).status, 200);
  assert.equal((await req('POST', '/api/lectures/roster', { token: t201, body: { ...rosterBody, subject: 'Database Systems' } })).status, 403);
  assert.equal((await req('POST', '/api/lectures/roster', { token: t201, body: { ...rosterBody, department: 'Computer Science', session: '2022-2026', shift: 'Morning' } })).status, 403);
  // Marking + scanning: assigned works; unassigned subject refused.
  const markOk = await req('POST', '/api/attendance/mark', { token: t201, body: { ...SCOPE, subject: SUBJ, date: '2026-06-01', studentId: tokens.studentId, status: 'Present' } });
  assert.equal(markOk.status, 200, JSON.stringify(markOk.json));
  assert.equal((await req('POST', '/api/attendance/mark', { token: t201, body: { ...SCOPE, subject: 'Database Systems', date: '2026-06-01', studentId: tokens.studentId, status: 'Present' } })).status, 403);
  assert.equal((await req('POST', '/api/attendance/scan', { token: t201, body: { ...SCOPE, subject: 'Database Systems', date: '2026-06-01', roll: '232838' } })).status, 403);
  // Registration: into the assigned class works; into another class 403.
  assert.equal((await req('POST', '/api/students', { token: t201, body: { name: 'Scoped In', collegeRoll: '900211', gcRoll: '900311', phone: '0300-0000211', email: 's900211@example.com', ...SCOPE } })).status, 200);
  assert.equal((await req('POST', '/api/students', { token: t201, body: { name: 'Scoped Out', collegeRoll: '900212', gcRoll: '900312', phone: '0300-0000212', email: 's900212@example.com', department: 'Computer Science', session: '2022-2026', shift: 'Morning' } })).status, 403);
  // Bootstrap: T-201 sees only his assigned class's students.
  const boot = await req('GET', '/api/bootstrap', { token: t201 });
  assert.ok(boot.json.students.length > 0);
  assert.ok(boot.json.students.every((s) => s.department === SCOPE.department && s.session === SCOPE.session && s.shift === SCOPE.shift), 'teacher bootstrap must be assignment-scoped');
  // Summary (GAP-008): assigned student readable WITHOUT the GC Roll;
  // unassigned student 403; the admin still sees the GC Roll.
  const sum = await req('GET', `/api/student/${tokens.studentId}/summary`, { token: t201 });
  assert.equal(sum.status, 200);
  assert.equal(sum.json.student.gcRoll, undefined, 'teacher summary must not expose the GC Roll');
  assert.ok(!('passwordHash' in sum.json.student), 'summary must not carry password material');
  const aBoot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const cs = aBoot.json.students.find((s) => s.collegeRoll === '232844');
  assert.equal((await req('GET', `/api/student/${cs.id}/summary`, { token: t201 })).status, 403);
  const aSum = await req('GET', `/api/student/${tokens.studentId}/summary`, { token: tokens.admin });
  assert.equal(typeof aSum.json.student.gcRoll, 'string');

  // Leaves (GAP-007): the seed leave (ST-2, IT Evening) is visible to
  // T-201 without a GC Roll; a CS student's leave is invisible and
  // undecidable for him; a decided leave cannot be re-decided (409).
  const leavesMine = await req('GET', '/api/leaves', { token: t201 });
  assert.ok(leavesMine.json.leaves.some((l) => l.studentId === 'ST-2'));
  assert.ok(leavesMine.json.leaves.every((l) => l.gcRoll === undefined), 'teacher leave list must not carry GC Rolls');
  const csLogin = await loginStudent('232844', '113542'); // seed student: password = GC Roll
  const csLeave = await req('POST', '/api/leaves', { token: csLogin.token, body: { fromDate: '2026-06-10', toDate: '2026-06-10', reason: 'Personal Work', leaveType: 'Casual Leave', semester: '7th Semester' } });
  assert.equal(csLeave.status, 200, JSON.stringify(csLeave.json));
  const leavesAfter = await req('GET', '/api/leaves', { token: t201 });
  assert.ok(!leavesAfter.json.leaves.some((l) => l.id === csLeave.json.leave.id), 'unassigned leave must not be listed');
  assert.equal((await req('POST', `/api/leaves/${csLeave.json.leave.id}/decision`, { token: t201, body: { status: 'Approved' } })).status, 403);
  assert.equal((await req('POST', `/api/leaves/${csLeave.json.leave.id}/decision`, { token: tokens.admin, body: { status: 'Approved' } })).status, 200);
  assert.equal((await req('POST', `/api/leaves/${csLeave.json.leave.id}/decision`, { token: tokens.admin, body: { status: 'Rejected' } })).status, 409, 'double decision must conflict');
  // A teacher still cannot create teacher accounts.
  assert.equal((await req('POST', '/api/teachers', { token: t201, body: { name: 'X', teacherId: 'T-999', email: 'teacher@example.com', department: 'English', shift: 'Morning', password: 'Whatever#1' } })).status, 403);

  // Toggles: T-202 is assigned to the same class but every toggle off.
  const mk2 = await req('POST', '/api/teachers', {
    token: tokens.admin,
    body: {
      name: 'Toggle Teacher', teacherId: 'T-202', email: 'toggle.teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Toggle#202',
      assignments: [{ department: SCOPE.department, session: SCOPE.session, shift: SCOPE.shift, subjects: [] }],
      permissions: { canRegisterStudents: false, canImportStudents: false, canReissueCards: false, canApproveLeaves: false, canViewReports: false },
    },
  });
  assert.equal(mk2.status, 200, JSON.stringify(mk2.json));
  const t202 = await loginTeacher('T-202', 'Toggle#202');
  /* Phase 7 (S8): first-login password change, as for T-201 above. */
  assert.equal((await req('POST', '/api/auth/change-password', { token: t202, body: { currentPassword: 'Toggle#202', newPassword: 'Toggle#202-new' } })).status, 200);
  assert.equal((await req('POST', '/api/students', { token: t202, body: { name: 'No Reg', collegeRoll: '900213', gcRoll: '900313', phone: '0300-0000213', email: 's900213@example.com', ...SCOPE } })).status, 403);
  assert.equal((await req('POST', '/api/students/bulk', { token: t202, body: { students: [] } })).status, 403);
  assert.equal((await req('POST', `/api/students/${tokens.studentId}/reissue-card`, { token: t202, body: {} })).status, 403);
  assert.equal((await req('GET', '/api/reports/query', { token: t202 })).status, 403);
  assert.equal((await req('GET', '/api/exports/preview?type=summary', { token: t202 })).status, 403);
  // …but marking in his assigned class still works (toggles don't gate it).
  assert.equal((await req('POST', '/api/lectures/roster', { token: t202, body: rosterBody })).status, 200);
  // Leave decision blocked by the toggle even though the class is assigned.
  const lv = await req('POST', '/api/leaves', { token: tokens.student, body: { fromDate: '2026-06-12', toDate: '2026-06-12', reason: 'Personal Work', leaveType: 'Casual Leave', semester: '7th Semester' } });
  assert.equal(lv.status, 200, JSON.stringify(lv.json));
  assert.equal((await req('POST', `/api/leaves/${lv.json.leave.id}/decision`, { token: t202, body: { status: 'Approved' } })).status, 403);
  // Admin flips toggles back on via PUT → the same calls succeed.
  const put = await req('PUT', '/api/teachers/T-202', { token: tokens.admin, body: { permissions: { canRegisterStudents: true, canViewReports: true } } });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.teacher.permissions.canRegisterStudents, true);
  assert.equal((await req('GET', '/api/reports/query', { token: t202 })).status, 200);
});

test('phase2 destructive routes + teacher lifecycle: guarded student delete (history/approval), reset-demo gated, teacher deactivation', async () => {
  await resetAll();
  // Owner 2026-12-12 supersedes GAP-012: mistaken registrations can
  // be deleted WITH Super Admin approval, but a student WITH
  // attendance history (ST-2) is never deletable — direct admin
  // delete is history-blocked (409), teacher direct delete is 403
  // (request + approval only), and the student is untouched.
  assert.equal((await req('DELETE', '/api/students/ST-2', { token: tokens.admin })).status, 409);
  assert.equal((await req('DELETE', '/api/students/ST-2', { token: tokens.t101 })).status, 403);
  const boot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  assert.ok(boot.json.students.some((s) => s.id === 'ST-2'));

  // GAP-013: with a production database configured, reset-demo 404s
  // and health reports demoReset:false. (The gate reads the env at
  // request time; this harness's store itself stays in demo mode.)
  process.env.MONGO_URI = 'mongodb://production.example/qattend';
  try {
    assert.equal((await req('POST', '/api/admin/reset-demo', { token: tokens.admin })).status, 404);
    const h = await req('GET', '/api/health');
    assert.equal(h.json.demoReset, false);
  } finally {
    delete process.env.MONGO_URI;
  }
  assert.equal((await req('GET', '/api/health')).json.demoReset, true);

  // Teacher lifecycle (GAP-019 part): deactivation revokes the live
  // session and blocks login + every staff surface; reactivation
  // restores login. Teachers cannot drive the admin endpoint.
  const t103 = await loginTeacher('T-103', 'Fatima#103');
  assert.equal((await req('GET', '/api/bootstrap', { token: t103 })).status, 200);
  const off = await req('PUT', '/api/teachers/T-103', { token: tokens.admin, body: { active: false } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal(off.json.teacher.active, false);
  assert.equal((await req('GET', '/api/bootstrap', { token: t103 })).status, 401, 'deactivation must revoke the teacher session');
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } })).status, 403);
  const on = await req('PUT', '/api/teachers/T-103', { token: tokens.admin, body: { active: true } });
  assert.equal(on.json.teacher.active, true);
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } })).status, 200);
  assert.equal((await req('PUT', '/api/teachers/T-103', { token: tokens.t101, body: { active: false } })).status, 403);
  // The audit log recorded the lifecycle events.
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  assert.ok(audit.json.audit.some((a) => a.type === 'teacher-deactivate'));
  assert.ok(audit.json.audit.some((a) => a.type === 'teacher-reactivate'));
});

/* ============================ Phase 3 ============================ */
/* Database reliability & academic management (DP-1 / DP-2,
   GAP-004/005/011/016). The records layer's mongo code path is
   exercised through an injected in-memory backend with the SAME
   unique-key semantics as the Mongo collections (duplicate inserts
   throw { code: 11000 }), so the unique-index behaviour — including
   simultaneous duplicate requests — is tested without a live Atlas
   connection. The real-Mongo backup→restore run is evidenced in
   rollsync-audit/restore-test-evidence.txt. */

const store = require('../src/store');
const recordsLayer = require('../src/records');
const backupLib = require('../scripts/backup-lib');
const os = require('os');
const fs = require('fs');

function makeFakeRecordsBackend() {
  const lectures = new Map();
  const lectureKeys = new Map();
  const attendance = new Map();
  const pairs = new Map();
  const audit = new Map();
  const offerings = new Map();
  const teachingAssignments = new Map();
  const teacherAttendance = new Map();
  const leaveDocuments = new Map();
  const dup = () => { const e = new Error('duplicate key (fake backend)'); e.code = 11000; return e; };
  const storeFor = (kind) => (kind === 'lectures' ? lectures : kind === 'attendance' ? attendance : kind === 'offerings' ? offerings : kind === 'teachingAssignments' ? teachingAssignments : kind === 'teacherAttendance' ? teacherAttendance : kind === 'leaveDocuments' ? leaveDocuments : audit);
  return {
    name: 'mongo',
    async list(kind) { return [...storeFor(kind).values()]; },
    async getLectureByKey(key) { const id = lectureKeys.get(key); return id ? lectures.get(id) : null; },
    async getLectureById(id) { return lectures.get(id) || null; },
    async insertLecture(doc) {
      if (lectures.has(doc.id) || lectureKeys.has(recordsLayer.lectureKeyOf(doc))) throw dup();
      lectures.set(doc.id, doc); lectureKeys.set(recordsLayer.lectureKeyOf(doc), doc.id);
      return doc;
    },
    async getAttendance(l, st) { const id = pairs.get(`${l}|${st}`); return id ? attendance.get(id) : null; },
    async listAttendanceForLecture(l) { return [...attendance.values()].filter((a) => a.lectureId === l); },
    async listAttendanceForStudent(st) { return [...attendance.values()].filter((a) => a.studentId === st); },
    async insertAttendance(doc) {
      if (attendance.has(doc.id) || pairs.has(`${doc.lectureId}|${doc.studentId}`)) throw dup();
      attendance.set(doc.id, doc); pairs.set(`${doc.lectureId}|${doc.studentId}`, doc.id);
      return doc;
    },
    async updateAttendanceById(id, patch) { const r = attendance.get(id); if (!r) return null; Object.assign(r, patch); return r; },
    async insertAudit(doc) { if (audit.has(doc.id)) throw dup(); audit.set(doc.id, doc); return doc; },
    async getOfferingById(id) { return offerings.get(id) || null; },
    async insertOffering(doc) {
      if (offerings.has(doc.id)) throw dup();
      if (doc.active !== false && [...offerings.values()].some((o) => o.active !== false && recordsLayer.offeringKeyOf(o) === recordsLayer.offeringKeyOf(doc))) throw dup();
      offerings.set(doc.id, doc);
      return doc;
    },
    async updateOfferingById(id, patch) {
      const r = offerings.get(id);
      if (!r) return null;
      const next = { ...r, ...patch };
      if (next.active !== false && [...offerings.values()].some((o) => o.id !== id && o.active !== false && recordsLayer.offeringKeyOf(o) === recordsLayer.offeringKeyOf(next))) throw dup();
      Object.assign(r, patch);
      return r;
    },
    async getTeachingAssignmentById(id) { return teachingAssignments.get(id) || null; },
    async insertTeachingAssignment(doc) {
      if (teachingAssignments.has(doc.id)) throw dup();
      if (doc.active !== false && [...teachingAssignments.values()].some((a) => a.active !== false && recordsLayer.teachingAssignmentKeyOf(a) === recordsLayer.teachingAssignmentKeyOf(doc))) throw dup();
      teachingAssignments.set(doc.id, doc);
      return doc;
    },
    async updateTeachingAssignmentById(id, patch) {
      const r = teachingAssignments.get(id);
      if (!r) return null;
      const next = { ...r, ...patch };
      if (next.active !== false && [...teachingAssignments.values()].some((a) => a.id !== id && a.active !== false && recordsLayer.teachingAssignmentKeyOf(a) === recordsLayer.teachingAssignmentKeyOf(next))) throw dup();
      Object.assign(r, patch);
      return r;
    },
    async insertTeacherAttendance(doc) { if (teacherAttendance.has(doc.id)) throw dup(); teacherAttendance.set(doc.id, doc); return doc; },
    async insertLeaveDocument(doc) { if (leaveDocuments.has(doc.id)) throw dup(); leaveDocuments.set(doc.id, doc); return doc; },
    async removeByIds(kind, ids) {
      const m = storeFor(kind);
      let n = 0;
      (ids || []).forEach((id) => { if (m.delete(id)) n += 1; });
      return n;
    },
    async count(kind) { return storeFor(kind).size; },
    async clear(kind) {
      if (kind === 'lectures') { lectures.clear(); lectureKeys.clear(); }
      else if (kind === 'attendance') { attendance.clear(); pairs.clear(); }
      else if (kind === 'offerings') offerings.clear();
      else if (kind === 'teachingAssignments') teachingAssignments.clear();
      else if (kind === 'teacherAttendance') teacherAttendance.clear();
      else if (kind === 'leaveDocuments') leaveDocuments.clear();
      else audit.clear();
    },
  };
}

test('phase3 backup: snapshot → file → restore into scratch store → counts match exactly', async () => {
  await resetAll();
  const data = store.getDB();
  const snap = backupLib.buildSnapshot({ method: 'test', source: 'store-layer', data });
  assert.equal(snap.counts.students, data.students.length);
  assert.equal(snap.counts.lectures, data.lectures.length);
  assert.equal(snap.counts.attendance, data.attendance.length);
  assert.ok(snap.counts.lectures > 100 && snap.counts.attendance > 100, 'seed carries real volume');

  // Round-trip through the on-disk snapshot format.
  const { file, encrypted } = backupLib.writeSnapshotFile(os.tmpdir(), snap);
  assert.equal(encrypted, false, 'no passphrase → plain snapshot, as before');
  const loaded = backupLib.readSnapshotFile(file);
  fs.unlinkSync(file);
  assert.deepEqual(loaded.counts, snap.counts);

  // Restore into a SCRATCH store (fake collection backend) and recount.
  recordsLayer._setBackendForTest(makeFakeRecordsBackend());
  try {
    await recordsLayer.replaceAll({
      lectures: loaded.data.lectures, attendance: loaded.data.attendance, audit: loaded.data.audit,
    });
    const restoredRecords = {
      lectures: await recordsLayer.listLectures(),
      attendance: await recordsLayer.listAttendance(),
      audit: await recordsLayer.listAudit(),
    };
    const recount = backupLib.countData(loaded.data, restoredRecords);
    for (const k of ['teachers', 'students', 'subjects', 'lectures', 'attendance', 'leaves', 'audit', 'exports']) {
      assert.equal(recount[k], snap.counts[k], `count mismatch on ${k}`);
    }
    // Spot record equality: a restored attendance record is identical.
    const a1 = loaded.data.attendance[0];
    const back = restoredRecords.attendance.find((a) => a.id === a1.id);
    assert.deepEqual(back, a1);
    const l1 = loaded.data.lectures[0];
    assert.deepEqual(restoredRecords.lectures.find((l) => l.id === l1.id), l1);
  } finally {
    recordsLayer._setBackendForTest(null);
  }
  await resetAll();
});

test('phase3 migration: doc arrays → collections, duplicates resolved deterministically, idempotent', async () => {
  await resetAll();
  const data = store.getDB();
  const source = {
    lectures: data.lectures.map((l) => ({ ...l })),
    attendance: data.attendance.map((a) => ({ ...a })),
    audit: data.audit.map((a) => ({ ...a })),
  };
  // A duplicate lecture (same composite key, new id) with attendance
  // pointing at it, and an exact duplicate (lecture, student) pair
  // whose later copy carries a different status.
  const lec0 = source.lectures[0];
  source.lectures.push({ ...lec0, id: 'LEC-DUP' });
  const att0 = source.attendance.find((a) => a.lectureId === lec0.id);
  source.attendance.push({ ...att0, id: 'ATT-DUP-LEC', lectureId: 'LEC-DUP' });
  source.attendance.push({ ...att0, id: 'ATT-DUP-PAIR', status: att0.status === 'Present' ? 'Absent' : 'Present' });

  recordsLayer._setBackendForTest(makeFakeRecordsBackend());
  try {
    const report = await recordsLayer.migrateFrom(source);
    assert.equal(report.lectures.merged, 1, 'duplicate lecture merged');
    assert.equal(report.attendance.duplicatesResolved, 2, 'both duplicate attendance records resolved');
    assert.deepEqual(report.attendance.duplicateIds.sort(), ['ATT-DUP-LEC', 'ATT-DUP-PAIR']);

    const verify = await recordsLayer.verifyAgainst(source);
    assert.equal(verify.match, true, JSON.stringify(verify));
    assert.equal(verify.actual.lectures, source.lectures.length - 1);
    assert.equal(verify.actual.attendance, source.attendance.length - 2);
    assert.equal(verify.actual.audit, source.audit.length);

    // The EARLIEST record wins the duplicate resolution.
    const kept = await recordsLayer.findAttendance(lec0.id, att0.studentId);
    assert.equal(kept.id, att0.id);
    assert.equal(kept.status, att0.status);

    // Idempotent: a second run inserts nothing new.
    const before = await recordsLayer.counts();
    const again = await recordsLayer.migrateFrom(source);
    assert.equal(again.attendance.out, 0);
    assert.deepEqual(await recordsLayer.counts(), before);
  } finally {
    recordsLayer._setBackendForTest(null);
  }
  await resetAll();
});

test('phase3 unique index: 10 parallel duplicate marks produce exactly one record', async () => {
  await resetAll();
  recordsLayer._setBackendForTest(makeFakeRecordsBackend());
  try {
    const body = { ...SCOPE, subject: SUBJ, teacherId: 'T-101', email: 'teacher@example.com', date: '2026-01-15', studentId: 'ST-2', status: 'Present' };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => req('POST', '/api/attendance/mark', { token: tokens.t101, body }))
    );
    assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
    assert.equal(results.filter((r) => !r.json.alreadyMarked).length, 1, 'exactly one request creates the record');
    assert.equal(results.filter((r) => r.json.alreadyMarked).length, 9, 'the other nine are answered already-marked, never 500');
    const counts = await recordsLayer.counts();
    assert.equal(counts.attendance, 1, 'exactly one attendance record exists');
    assert.equal(counts.lectures, 1, 'exactly one lecture was created by the race');

    // The correction guard still applies on top of the collections:
    // a different status without a reason is refused, with a reason it
    // updates the SAME record (no second record appears).
    const noReason = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...body, status: 'Absent' } });
    assert.equal(noReason.status, 400);
    const fixed = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...body, status: 'Absent', reason: 'Student left early (test)' } });
    assert.equal(fixed.status, 200);
    assert.equal(fixed.json.corrected, true);
    assert.equal((await recordsLayer.counts()).attendance, 1);
    const rec = await recordsLayer.findAttendance(fixed.json.lecture.id, 'ST-2');
    assert.equal(rec.status, 'Absent');
  } finally {
    recordsLayer._setBackendForTest(null);
  }
  await resetAll();
});

test('phase3 student edit: 403/404/409/400 guards, audit entry, attendance history unchanged', async () => {
  await resetAll();
  const before = await req('GET', '/api/student/ST-2/summary', { token: tokens.admin });
  assert.equal(before.status, 200);

  // Owner 2026-12-12: teachers CAN edit in-scope students, but
  // deactivation via edit stays admin-only; unknown students 404.
  assert.equal((await req('PUT', '/api/students/ST-2', { token: tokens.t101, body: { active: false } })).status, 403);
  assert.equal((await req('PUT', '/api/students/ST-999', { token: tokens.admin, body: { phone: '0300-0000000' } })).status, 404);
  // College Roll conflict → clear 409; invalid semester → 400.
  const conflict = await req('PUT', '/api/students/ST-2', { token: tokens.admin, body: { collegeRoll: '232838' } });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
  assert.match(conflict.json.error, /already registered/);
  assert.equal((await req('PUT', '/api/students/ST-2', { token: tokens.admin, body: { semester: '9th' } })).status, 400);
  assert.equal((await req('PUT', '/api/students/ST-2', { token: tokens.admin, body: { name: '  ' } })).status, 400);

  // A real edit: phone + semester.
  const edit = await req('PUT', '/api/students/ST-2', { token: tokens.admin, body: { phone: '0300-9999999', email: 'student1350@example.com', semester: '6th' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.changed, true);
  assert.equal(edit.json.student.phone, '0300-9999999');
  assert.equal(edit.json.student.semester, '6th');
  assert.equal(edit.json.student.collegeRoll, '232839', 'untouched fields stay');

  // The audit log carries the field-level old → new changes.
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  const entry = audit.json.audit.find((a) => a.type === 'student-edit' && a.studentId === 'ST-2');
  assert.ok(entry, 'student-edit audit entry exists');
  assert.deepEqual(entry.changes.find((c) => c.field === 'phone'), { field: 'phone', from: '0321-5550132', to: '0300-9999999' });
  assert.deepEqual(entry.changes.find((c) => c.field === 'semester'), { field: 'semester', from: '7th', to: '6th' });

  // Attendance history is byte-identical after the profile edit.
  const after = await req('GET', '/api/student/ST-2/summary', { token: tokens.admin });
  assert.deepEqual(after.json.overall, before.json.overall);
  assert.deepEqual(
    after.json.history.map((h) => `${h.id}:${h.status}`),
    before.json.history.map((h) => `${h.id}:${h.status}`)
  );

  // Active flip through the same endpoint deactivates + revokes, and
  // reactivating restores the login — the full enrollment control.
  const st1 = await loginStudent('232838', '113536');
  const off = await req('PUT', '/api/students/ST-1', { token: tokens.admin, body: { active: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.student.active, false);
  assert.equal((await req('GET', '/api/bootstrap', { token: st1.token })).status, 401, 'edit-driven deactivation revokes sessions');
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } })).status, 403);
  const on = await req('PUT', '/api/students/ST-1', { token: tokens.admin, body: { active: true } });
  assert.equal(on.json.student.active, true);
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } })).status, 200);
  await resetAll();
});

test('phase3 academic structure: CRUD, duplicate rejection, deactivate-instead-of-delete, DB-driven dropdowns', async () => {
  await resetAll();
  // Bootstrap carries the seeded records (constants ∪ data values).
  const boot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  assert.equal(boot.status, 200);
  assert.ok(boot.json.academic.departments.some((d) => d.name === 'Information Technology'));
  assert.ok(boot.json.academic.programmes.some((d) => d.name === 'BS-IT'));
  assert.ok(boot.json.academic.sessions.some((d) => d.name === '2023-2027'));
  assert.ok(boot.json.academic.semesters.some((d) => d.name === '7th'));
  assert.ok(boot.json.subjects.every((x) => typeof x.active === 'boolean' && typeof x.code === 'string'), 'subjects carry managed-record fields');

  // Teachers cannot manage the structure.
  assert.equal((await req('POST', '/api/academic/departments', { token: tokens.t101, body: { name: 'Hacking' } })).status, 403);
  // Duplicate name → 409.
  assert.equal((await req('POST', '/api/academic/departments', { token: tokens.admin, body: { name: 'information technology' } })).status, 409);
  // Create → the new value is immediately a dropdown source.
  const made = await req('POST', '/api/academic/departments', { token: tokens.admin, body: { name: 'Data Science' } });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  const boot2 = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.ok(boot2.json.academic.departments.some((d) => d.name === 'Data Science' && d.active !== false), 'teacher dropdowns read the new DB record');
  // Rename + duplicate rename guard.
  const ren = await req('PUT', `/api/academic/departments/${made.json.record.id}`, { token: tokens.admin, body: { name: 'Data Science & AI' } });
  assert.equal(ren.status, 200);
  assert.equal((await req('PUT', `/api/academic/departments/${made.json.record.id}`, { token: tokens.admin, body: { name: 'English' } })).status, 409);

  // Subjects: duplicate name within department rejected on BOTH
  // creation paths; code unique within department+programme (Phase 10A:
  // semester is informational only — the offering carries it per batch).
  assert.equal((await req('POST', '/api/subjects', { token: tokens.admin, body: { name: 'Data Structures', department: 'Computer Science' } })).status, 409);
  const sub = await req('POST', '/api/academic/subjects', {
    token: tokens.admin,
    body: { name: 'Machine Learning', department: 'Computer Science', code: 'CS-401', programme: 'BS-CS', semester: '7th' },
  });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.equal(sub.json.record.code, 'CS-401');
  assert.equal((await req('POST', '/api/academic/subjects', {
    token: tokens.admin,
    body: { name: 'Deep Learning', department: 'Computer Science', code: 'CS-401', programme: 'BS-CS', semester: '7th' },
  })).status, 409, 'same code in the same context is rejected');
  assert.equal((await req('POST', '/api/academic/subjects', {
    token: tokens.admin,
    body: { name: 'Deep Learning', department: 'Computer Science', code: 'CS-401', programme: 'BS-CS', semester: '8th' },
  })).status, 409, 'same code in a different semester is still the same catalogue subject');

  // Deactivate-instead-of-delete: Computer Science has students and
  // lectures depending on it — deactivation succeeds, reports the
  // dependencies, keeps every record, and there is NO delete route.
  const cs = boot.json.academic.departments.find((d) => d.name === 'Computer Science');
  const deact = await req('POST', `/api/academic/departments/${cs.id}/deactivate`, { token: tokens.admin, body: { force: true, reason: 'test deactivation with dependants' } });
  assert.equal(deact.status, 200, JSON.stringify(deact.json));
  assert.equal(deact.json.record.active, false);
  assert.ok(deact.json.dependencies.students >= 2, 'students depending on the department are reported');
  assert.ok(deact.json.dependencies.lectures >= 1, 'lectures depending on the department are reported');
  // Owner 2026-12-17 guarded delete: route exists but a linked
  // department refuses (409) and no-confirmation refuses (400).
  assert.equal((await req('DELETE', `/api/academic/departments/${cs.id}`, { token: tokens.admin })).status, 400, 'delete needs typed-name confirmation');
  assert.equal((await req('DELETE', `/api/academic/departments/${cs.id}`, { token: tokens.admin, body: { confirmName: 'Computer Science' } })).status, 409, 'linked department cannot be deleted');
  const bootAdmin = await req('GET', '/api/bootstrap', { token: tokens.admin });
  assert.ok(bootAdmin.json.academic.departments.some((d) => d.name === 'Computer Science' && d.active === false), 'admin still sees the deactivated record');
  assert.ok(bootAdmin.json.students.some((x) => x.department === 'Computer Science'), 'student history is preserved');
  const bootTeacher = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.ok(!bootTeacher.json.academic.departments.some((d) => d.name === 'Computer Science'), 'deactivated values leave the selectable lists');
  const acadStudent = await req('GET', '/api/academic', { token: tokens.student });
  assert.equal(acadStudent.status, 200);
  assert.ok(!acadStudent.json.departments.some((d) => d.name === 'Computer Science'), 'students also read active-only lists');
  // Reactivation restores selectability.
  assert.equal((await req('POST', `/api/academic/departments/${cs.id}/reactivate`, { token: tokens.admin, body: {} })).status, 200);
  const boot3 = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.ok(boot3.json.academic.departments.some((d) => d.name === 'Computer Science' && d.active !== false));

  // Storage status surface: admin-only, reports the live mode.
  const storage = await req('GET', '/api/admin/storage', { token: tokens.admin });
  assert.equal(storage.status, 200);
  assert.equal(storage.json.mode, 'doc', 'demo mode runs on the document backend');
  assert.ok(storage.json.document.lectures > 100);
  assert.equal((await req('GET', '/api/admin/storage', { token: tokens.t101 })).status, 403);
  await resetAll();
});

/* ------------------------------------------------- phase 4: timetable */
/* GAP-009 + GAP-010: timetable CRUD + conflict matrix, idempotent
   lecture generation, the Scheduled → Open → Closed lifecycle with
   server-side marking gates, cancel + calculation exclusion, and the
   canCreateLectures toggle for ad-hoc ("instant") lectures. */
/* The server computes "today" in Asia/Karachi (see pktDateStr in
   index.js), so these helpers must too — with UTC dates the Phase 4/7
   timetable tests broke during the 00:00–05:00 PKT window, when UTC
   and PKT sit on different calendar days. */
const p4pktFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });
const p4dstr = (d) => p4pktFmt.format(d);
const p4today = () => p4dstr(new Date());
const p4plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return p4dstr(d); };
const p4dayName = () => new Date().toLocaleDateString('en-US', { timeZone: 'Asia/Karachi', weekday: 'long' });
const TT_BASE = () => ({
  department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
  semester: '7th', shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101', email: 'teacher@example.com',
  day: p4dayName(), startTime: '09:00', endTime: '10:00', room: 'Lab 1',
  effectiveFrom: p4today(), effectiveTo: p4plus(40),
});

test('phase4 timetable: conflict matrix (teacher/class/duplicate 409, invalid 400, inactive 400, admin-only)', async () => {
  await resetAll();
  const base = TT_BASE();
  // Admin only
  assert.equal((await req('POST', '/api/timetable', { token: tokens.t101, body: base })).status, 403);
  assert.equal((await req('GET', '/api/timetable', { token: tokens.t101 })).status, 403);
  // Create OK — and lectures are generated for the effective range
  const created = await req('POST', '/api/timetable', { token: tokens.admin, body: base });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.ok(created.json.entry.id.startsWith('TT-'));
  assert.ok(created.json.generation.created >= 1, 'at least today\u2019s lecture is generated');
  // Duplicate (same scope+subject+teacher+day+times, overlapping range) → 409
  const dup = await req('POST', '/api/timetable', { token: tokens.admin, body: base });
  assert.equal(dup.status, 409, JSON.stringify(dup.json));
  // Teacher conflict: same teacher, overlapping time, same day → 409
  const tClash = await req('POST', '/api/timetable', {
    token: tokens.admin,
    body: { ...base, department: 'Computer Science', programme: 'BS-CS', semester: '5th', shift: 'Morning', subject: 'Operating Systems', startTime: '09:30', endTime: '10:30' },
  });
  assert.equal(tClash.status, 409, JSON.stringify(tClash.json));
  assert.match(tClash.json.error, /Teacher conflict/);
  // Class conflict: same class scope + semester, overlapping time, other teacher → 409
  const cClash = await req('POST', '/api/timetable', {
    token: tokens.admin,
    body: { ...base, subject: 'Database Systems', teacherId: 'T-103', email: 'teacher@example.com', startTime: '09:15', endTime: '09:45' },
  });
  assert.equal(cClash.status, 409, JSON.stringify(cClash.json));
  assert.match(cClash.json.error, /Class conflict/);
  // Non-overlapping time for the same teacher and class is fine
  const ok2 = await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'Database Systems', startTime: '11:00', endTime: '12:00' } });
  assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
  // Invalid: end <= start → 400; effectiveTo < effectiveFrom → 400; bad semester → 400; unknown teacher → 400
  assert.equal((await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'Web Engineering', startTime: '13:00', endTime: '13:00' } })).status, 400);
  assert.equal((await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'Web Engineering', startTime: '13:00', endTime: '14:00', effectiveFrom: p4plus(10), effectiveTo: p4plus(5) } })).status, 400);
  assert.equal((await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'Web Engineering', semester: '9th', startTime: '13:00', endTime: '14:00' } })).status, 400);
  assert.equal((await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'Web Engineering', teacherId: 'T-999', email: 'teacher@example.com', startTime: '13:00', endTime: '14:00' } })).status, 400);
  // Inactive teacher → 400
  const nt = await req('POST', '/api/teachers', { token: tokens.admin, body: { name: 'Temp Teacher', teacherId: 'T-900', email: 'teacher@example.com', password: 'Temp#900', department: 'Information Technology', shift: 'Evening' } });
  assert.equal(nt.status, 200, JSON.stringify(nt.json));
  assert.equal((await req('PUT', '/api/teachers/T-900', { token: tokens.admin, body: { active: false } })).status, 200);
  const inactT = await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'Web Engineering', teacherId: 'T-900', email: 'teacher@example.com', startTime: '13:00', endTime: '14:00' } });
  assert.equal(inactT.status, 400, JSON.stringify(inactT.json));
  assert.match(inactT.json.error, /deactivated/);
  // Inactive subject → 400
  const ns = await req('POST', '/api/subjects', { token: tokens.admin, body: { name: 'ZZ Temp Subject', department: 'Information Technology', code: 'ZZT101', program: 'BS-IT', semester: '7th' } });
  assert.equal(ns.status, 200, JSON.stringify(ns.json));
  assert.equal((await req('POST', `/api/academic/subjects/${ns.json.subject.id}/deactivate`, { token: tokens.admin, body: {} })).status, 200);
  const inactS = await req('POST', '/api/timetable', { token: tokens.admin, body: { ...base, subject: 'ZZ Temp Subject', startTime: '13:00', endTime: '14:00' } });
  assert.equal(inactS.status, 400, JSON.stringify(inactS.json));
  assert.match(inactS.json.error, /deactivated/);
  await resetAll();
});

test('phase4 generation: idempotent re-save, deactivate removes future Scheduled, reactivate regenerates', async () => {
  await resetAll();
  const created = await req('POST', '/api/timetable', { token: tokens.admin, body: TT_BASE() });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const entry = created.json.entry;
  const countGenerated = async () => {
    const r = await req('GET', '/api/lectures/mine?status=Scheduled,Open,Closed,Cancelled&all=1', { token: tokens.admin });
    assert.equal(r.status, 200);
    return r.json.lectures.filter((l) => l.timetableId === entry.id);
  };
  const first = await countGenerated();
  assert.ok(first.length >= 4, `weekly entry over 30 days generates several lectures, got ${first.length}`);
  assert.ok(first.every((l) => l.status === 'Scheduled' && l.startTime === '09:00' && l.room === 'Lab 1'));
  // Re-save unchanged → nothing new created, count identical
  const resave = await req('PUT', `/api/timetable/${entry.id}`, { token: tokens.admin, body: TT_BASE() });
  assert.equal(resave.status, 200, JSON.stringify(resave.json));
  assert.equal(resave.json.generation.created, 0);
  assert.equal((await countGenerated()).length, first.length);
  // Explicit regenerate → still nothing new
  const regen = await req('POST', `/api/timetable/${entry.id}/generate`, { token: tokens.admin, body: {} });
  assert.equal(regen.status, 200);
  assert.equal(regen.json.generation.created, 0);
  assert.equal((await countGenerated()).length, first.length);
  // Deactivate → future Scheduled lectures (all of them are future/today, unheld) removed
  const deact = await req('POST', `/api/timetable/${entry.id}/deactivate`, { token: tokens.admin, body: {} });
  assert.equal(deact.status, 200);
  assert.ok(deact.json.generation.removed >= first.length, JSON.stringify(deact.json.generation));
  assert.equal((await countGenerated()).length, 0);
  // Reactivate → regenerated to the same count
  const react = await req('POST', `/api/timetable/${entry.id}/reactivate`, { token: tokens.admin, body: {} });
  assert.equal(react.status, 200);
  assert.equal((await countGenerated()).length, first.length);
  // The generation runs were audit-logged as summaries
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  assert.ok(audit.json.audit.some((a) => a.type === 'lecture-generate'));
  assert.ok(audit.json.audit.some((a) => a.type === 'timetable-create'));
  await resetAll();
});

test('phase4 lifecycle: Scheduled → Open → Closed → correction → reopen, with marking gates', async () => {
  await resetAll();
  const created = await req('POST', '/api/timetable', { token: tokens.admin, body: TT_BASE() });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  // The teacher's My Lectures shows today's generated lecture as Scheduled
  const mine = await req('GET', '/api/lectures/mine', { token: tokens.t101 });
  assert.equal(mine.status, 200);
  const lec = mine.json.lectures.find((l) => l.date === p4today() && l.timetableId === created.json.entry.id);
  assert.ok(lec, 'today\u2019s generated lecture is in My Lectures');
  assert.equal(lec.status, 'Scheduled');
  const markBody = (extra = {}) => ({ ...SCOPE, subject: 'Programming Fundamentals', teacherId: 'T-101', email: 'teacher@example.com', date: p4today(), lectureId: lec.id, ...extra });
  // Marking while Scheduled → 409 (manual + scan)
  const early = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-1', status: 'Present' }) });
  assert.equal(early.status, 409, JSON.stringify(early.json));
  assert.match(early.json.error, /not open/);
  assert.equal((await req('POST', '/api/attendance/scan', { token: tokens.t101, body: markBody({ roll: await qrFor('232838') }) })).status, 409);
  // An unassigned teacher cannot open it
  assert.equal((await req('POST', `/api/lectures/${lec.id}/open`, { token: tokens.t102, body: {} })).status, 403);
  // Assigned teacher opens → Open
  const opened = await req('POST', `/api/lectures/${lec.id}/open`, { token: tokens.t101, body: {} });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(opened.json.lecture.status, 'Open');
  // Mark → 200; duplicate → alreadyMarked, still one record
  const m1 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-1', status: 'Present' }) });
  assert.equal(m1.status, 200, JSON.stringify(m1.json));
  const m2 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-1', status: 'Present' }) });
  assert.equal(m2.status, 200);
  assert.equal(m2.json.alreadyMarked, true);
  // Close with unmarked students and no confirmation → 400 with the count
  const closeBare = await req('POST', `/api/lectures/${lec.id}/close`, { token: tokens.t101, body: {} });
  assert.equal(closeBare.status, 400, JSON.stringify(closeBare.json));
  assert.equal(closeBare.json.needsConfirmation, true);
  assert.equal(closeBare.json.unmarked, 3);
  // An unassigned teacher cannot close it either
  assert.equal((await req('POST', `/api/lectures/${lec.id}/close`, { token: tokens.t102, body: { markRemainingAbsent: true } })).status, 403);
  // Close running the mark-all-absent flow → Closed with a counts snapshot
  const closed = await req('POST', `/api/lectures/${lec.id}/close`, { token: tokens.t101, body: { markRemainingAbsent: true } });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  assert.equal(closed.json.lecture.status, 'Closed');
  assert.equal(closed.json.markedAbsent, 3);
  assert.equal(closed.json.counts.present, 1);
  assert.equal(closed.json.counts.absent, 3);
  // New marks on a Closed lecture → 409; scan too
  const lateMark = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-2', status: 'Present', reason: 'trying' }) });
  assert.equal(lateMark.status, 200, 'ST-2 has an Absent record from the close — this is a correction, allowed with a reason');
  const noRecordStudent = await req('POST', '/api/attendance/scan', { token: tokens.t101, body: markBody({ roll: await qrFor('232838') }) });
  assert.equal(noRecordStudent.status, 409);
  assert.match(noRecordStudent.json.error, /closed/);
  // Correction without a reason → 400; with a reason by the assigned teacher → 200 + flagged audit entry
  assert.equal((await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-1', status: 'Late' }) })).status, 400);
  const corr = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-1', status: 'Late', reason: 'Came in after the register call' }) });
  assert.equal(corr.status, 200, JSON.stringify(corr.json));
  assert.equal(corr.json.corrected, true);
  // Correction by another teacher → 403
  assert.equal((await req('POST', '/api/attendance/mark', { token: tokens.t102, body: { ...markBody({ studentId: 'ST-1', status: 'Present', reason: 'x' }), teacherId: 'T-102' } })).status, 403);
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  const corrEntry = audit.json.audit.find((a) => a.type === 'attendance-correction' && a.lectureId === lec.id);
  assert.ok(corrEntry, 'correction is audit-logged');
  assert.equal(corrEntry.closedLectureCorrection, true, 'flagged as a closed-lecture correction');
  assert.ok(audit.json.audit.some((a) => a.type === 'lecture-open' && a.lectureId === lec.id));
  assert.ok(audit.json.audit.some((a) => a.type === 'lecture-close' && a.lectureId === lec.id));
  // Reopen (owner 2026-12-19): assigned teacher CAN reopen the same
  // day until 23:59 PKT; another teacher cannot; reason required.
  assert.equal((await req('POST', `/api/lectures/${lec.id}/reopen`, { token: tokens.t102, body: { reason: 'please' } })).status, 403);
  // After 23:59 PKT on the close day the teacher cannot reopen.
  const records = require('../src/records');
  await records.updateLecture(lec.id, { closedAt: new Date(Date.now() - 26 * 3600 * 1000).toISOString() });
  const tooLate = await req('POST', `/api/lectures/${lec.id}/reopen`, { token: tokens.t101, body: { reason: 'please' } });
  assert.equal(tooLate.status, 403, JSON.stringify(tooLate.json));
  assert.equal(tooLate.json.code, 'REOPEN_DEADLINE_PASSED');
  await records.updateLecture(lec.id, { closedAt: new Date().toISOString() });
  assert.equal((await req('POST', `/api/lectures/${lec.id}/reopen`, { token: tokens.t101, body: {} })).status, 400);
  const teacherReopened = await req('POST', `/api/lectures/${lec.id}/reopen`, { token: tokens.t101, body: { reason: 'Closed by mistake, students still checking in' } });
  assert.equal(teacherReopened.status, 200, JSON.stringify(teacherReopened.json));
  assert.equal(teacherReopened.json.lecture.status, 'Open');
  // Close again, then Admin/HOD path still works with a reason.
  assert.equal((await req('POST', `/api/lectures/${lec.id}/close`, { token: tokens.t101, body: { confirm: true } })).status, 200);
  assert.equal((await req('POST', `/api/lectures/${lec.id}/reopen`, { token: tokens.admin, body: {} })).status, 400);
  const reopened = await req('POST', `/api/lectures/${lec.id}/reopen`, { token: tokens.admin, body: { reason: 'Register was closed early by mistake' } });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
  assert.equal(reopened.json.lecture.status, 'Open');
  assert.equal(reopened.json.lecture.reopenHistory.length, 2);
  // Marking works again after reopen (ST-3 corrects the Absent recorded at close)
  const m3 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: markBody({ studentId: 'ST-3', status: 'Present', reason: 'Was marked Absent at close; actually present' }) });
  assert.equal(m3.status, 200, JSON.stringify(m3.json));
  await resetAll();
});

test('phase4 cancel: reason required, admin only, cancelled lecture leaves the denominator', async () => {
  await resetAll();
  const sum0 = await req('GET', '/api/student/ST-1/summary', { token: tokens.admin });
  assert.equal(sum0.status, 200);
  const baseEligible = sum0.json.overall.total;
  const basePct = sum0.json.overall.percentage;
  const created = await req('POST', '/api/timetable', {
    token: tokens.admin,
    body: { ...TT_BASE(), startTime: '11:00', endTime: '12:00' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const mine = await req('GET', '/api/lectures/mine', { token: tokens.t101 });
  const lec = mine.json.lectures.find((l) => l.date === p4today() && l.timetableId === created.json.entry.id);
  assert.ok(lec);
  // Open + mark Absent → the held lecture enters the student's denominator
  assert.equal((await req('POST', `/api/lectures/${lec.id}/open`, { token: tokens.t101, body: {} })).status, 200);
  const mk = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: 'Programming Fundamentals', teacherId: 'T-101', email: 'teacher@example.com', date: p4today(), lectureId: lec.id, studentId: 'ST-1', status: 'Absent' } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const sum1 = await req('GET', '/api/student/ST-1/summary', { token: tokens.admin });
  assert.equal(sum1.json.overall.total, baseEligible + 1, 'held lecture counts before cancellation');
  // Cancel guards: teacher → 403; no reason → 400
  assert.equal((await req('POST', `/api/lectures/${lec.id}/cancel`, { token: tokens.t101, body: { reason: 'x' } })).status, 403);
  assert.equal((await req('POST', `/api/lectures/${lec.id}/cancel`, { token: tokens.admin, body: {} })).status, 400);
  const cancelled = await req('POST', `/api/lectures/${lec.id}/cancel`, { token: tokens.admin, body: { reason: 'Class suspended — university holiday' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.equal(cancelled.json.lecture.status, 'Cancelled');
  // The cancelled lecture is out of the denominator again — totals identical to baseline
  const sum2 = await req('GET', '/api/student/ST-1/summary', { token: tokens.admin });
  assert.equal(sum2.json.overall.total, baseEligible);
  assert.equal(sum2.json.overall.percentage, basePct);
  // Marking a cancelled lecture → 409
  const mk2 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: 'Programming Fundamentals', teacherId: 'T-101', email: 'teacher@example.com', date: p4today(), lectureId: lec.id, studentId: 'ST-2', status: 'Present' } });
  assert.equal(mk2.status, 409);
  assert.match(mk2.json.error, /cancelled/);
  // A Closed (historical) lecture cannot be cancelled
  const all = await req('GET', '/api/lectures/mine?status=Scheduled,Open,Closed,Cancelled&all=1', { token: tokens.admin });
  const historical = all.json.lectures.find((l) => !l.timetableId);
  assert.ok(historical);
  assert.equal((await req('POST', `/api/lectures/${historical.id}/cancel`, { token: tokens.admin, body: { reason: 'x' } })).status, 409);
  await resetAll();
});

test('phase4 ad-hoc lectures: canCreateLectures toggle gates instant creation only', async () => {
  await resetAll();
  /* The two ad-hoc subjects must sit inside T-101's assigned subjects
     for the IT/Evening scope (assignment checks run before the toggle),
     so extend his assignment first — exactly what the Super Admin does
     in Teacher Management. */
  const boot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const t101 = boot.json.teachers.find((t) => t.teacherId === 'T-101');
  /* Phase 7 (S26): assignment subjects must be real subject records —
     create the two ad-hoc subjects first, then assign them. */
  for (const name of ['Web Engineering', 'Artificial Intelligence']) {
    assert.equal((await req('POST', '/api/subjects', { token: tokens.admin, body: { name, department: 'Information Technology' } })).status, 200);
  }
  const assignments = t101.assignments.map((a) => (a.department === 'Information Technology' && a.session === '2023-2027' && a.shift === 'Evening')
    ? { ...a, subjects: [...new Set([...(a.subjects || []), 'Web Engineering', 'Artificial Intelligence'])] }
    : a);
  assert.equal((await req('PUT', '/api/teachers/T-101', { token: tokens.admin, body: { assignments } })).status, 200);
  const instantBody = (subject) => ({ ...SCOPE, subject, teacherId: 'T-101', email: 'teacher@example.com', date: p4today(), studentId: 'ST-1', status: 'Present' });
  // Toggle ON (default): marking with no existing lecture creates an Open instant lecture
  const m1 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: instantBody('Web Engineering') });
  assert.equal(m1.status, 200, JSON.stringify(m1.json));
  assert.equal(m1.json.lecture.status, 'Open');
  assert.equal(m1.json.lecture.timetableId, null);
  // Switch the toggle OFF
  const perms = { canRegisterStudents: true, canImportStudents: true, canReissueCards: true, canApproveLeaves: true, canViewReports: true, canCreateLectures: false };
  const upd = await req('PUT', '/api/teachers/T-101', { token: tokens.admin, body: { permissions: perms } });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal(upd.json.teacher.permissions.canCreateLectures, false);
  // New instant lecture → 403
  const m2 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: instantBody('Artificial Intelligence') });
  assert.equal(m2.status, 403, JSON.stringify(m2.json));
  // Marking on the EXISTING lecture still works with the toggle off
  const m3 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...instantBody('Web Engineering'), studentId: 'ST-2' } });
  assert.equal(m3.status, 200, JSON.stringify(m3.json));
  // Toggle back ON → instant creation works again
  const upd2 = await req('PUT', '/api/teachers/T-101', { token: tokens.admin, body: { permissions: { ...perms, canCreateLectures: true } } });
  assert.equal(upd2.status, 200);
  const m4 = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: instantBody('Artificial Intelligence') });
  assert.equal(m4.status, 200, JSON.stringify(m4.json));
  await resetAll();
});

test('phase4 migration defaults: seed lectures are Closed with null times; totals unchanged', async () => {
  await resetAll();
  const mine = await req('GET', '/api/lectures/mine?status=Scheduled,Open,Closed,Cancelled&all=1', { token: tokens.admin });
  assert.equal(mine.status, 200);
  const lectures = mine.json.lectures;
  assert.equal(lectures.length, 152);
  for (const l of lectures) {
    assert.equal(l.status, 'Closed', `${l.id} carries the migrated Closed status`);
    assert.equal(l.timetableId, null);
    assert.equal(l.startTime, null);
  }
  // The shared formula is untouched by the lifecycle: seed totals stand.
  const ov = await req('GET', '/api/overview', { token: tokens.admin });
  assert.equal(ov.status, 200);
  assert.equal(ov.json.overall.present, 254);
  assert.equal(ov.json.overall.total, 304);
  assert.equal(ov.json.overall.percentage, 83.6);
  const def = await req('GET', '/api/reports/defaulters', { token: tokens.admin });
  assert.equal(def.json.defaulters.length, 2);
  await resetAll();
});

/* ============================ Phase 5 =============================== */
/* Leave completion (overlap validation, profile-loaded fields, the
   formal Admin override), calculation-policy settings, the real
   notifications system, student correction requests (disputes), and
   the carried DP-5 idle-timeout test. */

test('phase5 leave: overlapping applications refused (409); academic fields come from the profile', async () => {
  await resetAll();
  const me = await req('GET', `/api/student/${tokens.studentId}/summary`, { token: tokens.student });
  const profile = me.json.student;
  // The client sends WRONG academic fields on purpose — the server
  // must ignore them and store the profile's values.
  const applied = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: {
      fromDate: '2026-03-02', toDate: '2026-03-04', reason: 'Fever / Illness', leaveType: 'Sick Leave',
      department: 'Computer Science', session: '2024-2028', semester: '1st Semester', shift: 'Morning',
    },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  const lv = applied.json.leave;
  assert.equal(lv.department, profile.department, 'department must come from the profile');
  assert.equal(lv.session, profile.session, 'session must come from the profile');
  assert.equal(lv.shift, profile.shift, 'shift must come from the profile');
  assert.equal(lv.programme, profile.program || '', 'programme must come from the profile');
  assert.equal(lv.semester, `${profile.semester} Semester`, 'semester label must derive from the profile');
  assert.deepEqual(lv.decisionHistory, []);
  // Overlapping the PENDING application → 409 naming the conflict.
  const overlap = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2026-03-03', toDate: '2026-03-05', reason: 'Personal Work', leaveType: 'Casual Leave' },
  });
  assert.equal(overlap.status, 409, JSON.stringify(overlap.json));
  assert.match(overlap.json.error, /2026-03-02/);
  assert.match(overlap.json.error, /2026-03-04/);
  assert.equal(overlap.json.conflict.id, lv.id);
  // A non-overlapping application is fine.
  const ok2 = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2026-03-10', toDate: '2026-03-11', reason: 'Personal Work', leaveType: 'Casual Leave' },
  });
  assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
  // Reject the first application → its dates no longer block.
  assert.equal((await req('POST', `/api/leaves/${lv.id}/decision`, { token: tokens.t101, body: { status: 'Rejected', reason: 'Insufficient notice' } })).status, 200);
  const afterReject = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2026-03-03', toDate: '2026-03-05', reason: 'Personal Work', leaveType: 'Casual Leave' },
  });
  assert.equal(afterReject.status, 200, 'a Rejected application must not block a fresh one');
  // Approve that one → its dates block again.
  assert.equal((await req('POST', `/api/leaves/${afterReject.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Approved' } })).status, 200);
  const blockedByApproved = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2026-03-04', toDate: '2026-03-06', reason: 'Personal Work', leaveType: 'Casual Leave' },
  });
  assert.equal(blockedByApproved.status, 409, 'an Approved application must block overlapping dates');
  await resetAll();
});

test('phase5 leave override: Admin-only, reason mandatory, history kept, effects reverse and re-apply', async () => {
  await resetAll();
  const reg = await req('POST', '/api/students', {
    token: tokens.t101,
    body: { name: 'Override Student', collegeRoll: '900011', gcRoll: '900111', phone: '0300-0000011', email: 's900011@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const sid = reg.json.student.id;
  const mark = (date, studentId, status, extra = {}) => req('POST', '/api/attendance/mark', {
    token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, studentId, status, ...extra },
  });
  // D1: the student is marked Absent (a record the approval will CONVERT).
  assert.equal((await mark('2026-02-02', sid, 'Absent')).status, 200);
  // D2: the lecture exists (Abdullah marked) but the student has NO
  // record (a record the approval will CREATE).
  assert.equal((await mark('2026-02-03', tokens.studentId, 'Present')).status, 200);
  await activateStudent('900011', '900111', '900111');
  const stLogin = await loginStudent('900011', '900111');
  const applied = await req('POST', '/api/leaves', {
    token: stLogin.token,
    body: { fromDate: '2026-02-02', toDate: '2026-02-03', reason: 'Fever / Illness', leaveType: 'Sick Leave' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  const leaveId = applied.json.leave.id;
  const febQuery = () => req('GET', '/api/reports/query?collegeRoll=900011&from=2026-02-01&to=2026-02-28', { token: tokens.t101 })
    .then((q) => q.json.summary.find((s) => s.studentId === sid));
  let row = await febQuery();
  assert.equal(row.absent, 1); assert.equal(row.notMarked, 1); assert.equal(row.eligible, 2);
  // Override guards BEFORE any decision: a Pending leave cannot be overridden.
  const pendingOverride = await req('POST', `/api/leaves/${leaveId}/override`, { token: tokens.admin, body: { status: 'Approved', reason: 'too early' } });
  assert.equal(pendingOverride.status, 400, 'override of a Pending leave must be refused');
  // Teacher approves → conversion + synthesis.
  assert.equal((await req('POST', `/api/leaves/${leaveId}/decision`, { token: tokens.t101, body: { status: 'Approved' } })).status, 200);
  row = await febQuery();
  assert.equal(row.eligible, 0, 'both February lectures are on approved leave — excluded from the denominator');
  // The double-decision guard still applies to the normal endpoint…
  assert.equal((await req('POST', `/api/leaves/${leaveId}/decision`, { token: tokens.t101, body: { status: 'Rejected' } })).status, 409);
  // …and override is Admin-only, reason mandatory, must change the decision.
  assert.equal((await req('POST', `/api/leaves/${leaveId}/override`, { token: tokens.t101, body: { status: 'Rejected', reason: 'teacher attempt' } })).status, 403);
  assert.equal((await req('POST', `/api/leaves/${leaveId}/override`, { token: tokens.admin, body: { status: 'Rejected' } })).status, 400, 'override without a reason must be refused');
  assert.equal((await req('POST', `/api/leaves/${leaveId}/override`, { token: tokens.admin, body: { status: 'Approved', reason: 'same decision' } })).status, 409);
  // THE OVERRIDE: Approved → Rejected reverses both effects.
  const ov = await req('POST', `/api/leaves/${leaveId}/override`, { token: tokens.admin, body: { status: 'Rejected', reason: 'Leave letter was not genuine' } });
  assert.equal(ov.status, 200, JSON.stringify(ov.json));
  assert.equal(ov.json.leave.status, 'Rejected');
  assert.equal(ov.json.leave.decidedBy, 'Super Admin');
  assert.equal(ov.json.leave.decisionReason, 'Leave letter was not genuine');
  assert.equal(ov.json.leave.decisionHistory.length, 1);
  assert.equal(ov.json.leave.decisionHistory[0].decision, 'Approved');
  assert.equal(ov.json.leave.decisionHistory[0].decidedBy, 'Prof. Ayesha Khan');
  row = await febQuery();
  assert.equal(row.absent, 1, 'the converted record must be restored to Absent');
  assert.equal(row.notMarked, 1, 'the synthesized Leave record must be removed (Not Marked again)');
  assert.equal(row.eligible, 2);
  // Every adjustment is in the audit log.
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  assert.ok(audit.json.audit.some((a) => a.type === 'leave-override' && a.leaveId === leaveId), 'override must be audit-logged');
  assert.equal(audit.json.audit.filter((a) => a.type === 'leave-reversal' && a.studentId === sid).length, 2, 'both reversals must be audit-logged');
  // The student was notified of the changed decision.
  const sNotifs = await req('GET', '/api/notifications', { token: stLogin.token });
  assert.ok(sNotifs.json.notifications.some((n) => n.type === 'leave-decided' && n.relatedId === leaveId));
  // Override back to Approved re-applies the effects; history grows.
  const ov2 = await req('POST', `/api/leaves/${leaveId}/override`, { token: tokens.admin, body: { status: 'Approved', reason: 'Verified with the college office' } });
  assert.equal(ov2.status, 200, JSON.stringify(ov2.json));
  assert.equal(ov2.json.leave.decisionHistory.length, 2);
  assert.equal(ov2.json.leave.decisionHistory[1].decision, 'Rejected');
  row = await febQuery();
  assert.equal(row.eligible, 0, 're-approval must exclude both lectures again');
  const regDay = await req('GET', '/api/reports/register?date=2026-02-03', { token: tokens.t101 });
  const lec = regDay.json.lectures.find((l) => l.subject === SUBJ);
  assert.equal(lec.roster.find((s) => s.id === sid).status, 'Leave', 're-approval re-creates the synthesized Leave record');
  await resetAll();
});

test('phase5 policy toggles: Late and approved-leave policies move summary AND reports together, then restore', async () => {
  await resetAll();
  const reg = await req('POST', '/api/students', {
    token: tokens.t101,
    body: { name: 'Policy Student', collegeRoll: '900021', gcRoll: '900121', phone: '0300-0000021', email: 's900021@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const sid = reg.json.student.id;
  const mark = (date, studentId, status) => req('POST', '/api/attendance/mark', {
    token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, studentId, status },
  });
  assert.equal((await mark('2026-04-06', sid, 'Late')).status, 200);
  assert.equal((await mark('2026-04-07', sid, 'Late')).status, 200);
  assert.equal((await mark('2026-04-08', sid, 'Present')).status, 200);
  assert.equal((await mark('2026-04-09', sid, 'Absent')).status, 200);
  // A lecture on 2026-04-10 covered by approved leave (record synthesized).
  assert.equal((await mark('2026-04-10', tokens.studentId, 'Present')).status, 200);
  await activateStudent('900021', '900121', '900121');
  const stLogin = await loginStudent('900021', '900121');
  const applied = await req('POST', '/api/leaves', {
    token: stLogin.token,
    body: { fromDate: '2026-04-10', toDate: '2026-04-10', reason: 'Personal Work', leaveType: 'Casual Leave' },
  });
  assert.equal((await req('POST', `/api/leaves/${applied.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Approved' } })).status, 200);
  const aprRow = () => req('GET', '/api/reports/query?collegeRoll=900021&from=2026-04-01&to=2026-04-30', { token: tokens.t101 })
    .then((q) => q.json.summary.find((s) => s.studentId === sid));
  const consistency = async () => {
    // The student summary (unranged) and the unranged reports query
    // must agree under EVERY policy — one shared service.
    const qAll = await req('GET', '/api/reports/query?collegeRoll=900021', { token: tokens.admin });
    const rowAll = qAll.json.summary.find((s) => s.studentId === sid);
    const own = await req('GET', `/api/student/${sid}/summary`, { token: tokens.t101 });
    assert.equal(own.json.overall.percentage, rowAll.percentage, 'summary and reports must agree');
    assert.equal(own.json.overall.total, rowAll.eligible, 'summary and reports must agree');
    return rowAll;
  };
  // Baseline (both policies ON = the system's historic behaviour).
  let row = await aprRow();
  assert.equal(row.eligible, 4); assert.equal(row.percentage, 75, 'baseline: (1 Present + 2 Late) / 4');
  await consistency();
  // Settings guards.
  assert.equal((await req('POST', '/api/settings', { token: tokens.t101, body: { lateCountsAsAttended: false } })).status, 403);
  assert.equal((await req('POST', '/api/settings', { token: tokens.admin, body: { lateCountsAsAttended: 'yes' } })).status, 400);
  assert.equal((await req('POST', '/api/settings', { token: tokens.admin, body: {} })).status, 400);
  // Flip Late OFF → the percentage drops by exactly the Late share (2 of 4 = 50 points).
  const flip = await req('POST', '/api/settings', { token: tokens.admin, body: { lateCountsAsAttended: false } });
  assert.equal(flip.status, 200, JSON.stringify(flip.json));
  assert.equal(flip.json.lateCountsAsAttended, false);
  assert.equal(flip.json.excludeApprovedLeave, true, 'an untouched toggle keeps its value');
  row = await aprRow();
  assert.equal(row.eligible, 4);
  assert.equal(row.attended, 1, 'only the Present counts now');
  assert.equal(row.percentage, 25, 'drop = exactly the Late share');
  await consistency();
  // Flip Late back ON, approved-leave exclusion OFF → the leave day
  // enters the denominator as Leave (not attended).
  assert.equal((await req('POST', '/api/settings', { token: tokens.admin, body: { lateCountsAsAttended: true, excludeApprovedLeave: false } })).status, 200);
  row = await aprRow();
  assert.equal(row.leave, 1);
  assert.equal(row.eligible, 5, 'the approved-leave lecture now counts in the denominator');
  assert.equal(row.percentage, 60, '3 attended / 5 eligible');
  await consistency();
  // Restore both defaults → the baseline returns exactly, and a
  // student at exactly 75% is NOT a defaulter (strictly-below rule).
  assert.equal((await req('POST', '/api/settings', { token: tokens.admin, body: { excludeApprovedLeave: true } })).status, 200);
  row = await aprRow();
  assert.equal(row.eligible, 4); assert.equal(row.percentage, 75);
  const def = await req('GET', '/api/reports/defaulters', { token: tokens.admin });
  assert.ok(!def.json.defaulters.some((d) => d.studentId === sid), 'exactly 75% is not a defaulter');
  await resetAll();
});

test('phase5 notifications: real events reach the right people; scoping is airtight; announcements fan out', async () => {
  await resetAll();
  const notifsOf = (token) => req('GET', '/api/notifications', { token }).then((r) => r.json.notifications);
  // The demo student applies for leave → Admin + assigned teacher
  // (T-101) are notified; the unassigned teacher (T-102) is NOT.
  const applied = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2026-05-06', toDate: '2026-05-07', reason: 'Family Function', leaveType: 'Casual Leave' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  const leaveId = applied.json.leave.id;
  const adminNotifs = await notifsOf(tokens.admin);
  const submitted = adminNotifs.find((n) => n.type === 'leave-submitted' && n.relatedId === leaveId);
  assert.ok(submitted, 'admin must be notified of the submission');
  assert.ok((await notifsOf(tokens.t101)).some((n) => n.type === 'leave-submitted' && n.relatedId === leaveId), 'assigned teacher must be notified');
  assert.ok(!(await notifsOf(tokens.t102)).some((n) => n.relatedId === leaveId), 'unassigned teacher must NOT be notified');
  // Decision → the student is notified.
  assert.equal((await req('POST', `/api/leaves/${leaveId}/decision`, { token: tokens.t101, body: { status: 'Approved' } })).status, 200);
  assert.ok((await notifsOf(tokens.student)).some((n) => n.type === 'leave-decided' && n.relatedId === leaveId));
  // A correction → the student is notified.
  const lec = await req('POST', '/api/attendance/mark', {
    token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-11', studentId: tokens.studentId, status: 'Absent' },
  });
  assert.equal(lec.status, 200);
  const corr = await req('POST', '/api/attendance/mark', {
    token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-05-11', studentId: tokens.studentId, status: 'Present', reason: 'He arrived after the register was taken' },
  });
  assert.equal(corr.status, 200); assert.equal(corr.json.corrected, true);
  assert.ok((await notifsOf(tokens.student)).some((n) => n.type === 'attendance-corrected'));
  // Cross-user access is impossible: the student cannot mark the
  // ADMIN's notification read (404 — its existence is not revealed),
  // and lists never mix.
  assert.equal((await req('POST', `/api/notifications/${submitted.id}/read`, { token: tokens.student, body: {} })).status, 404);
  const adminStill = await notifsOf(tokens.admin);
  assert.equal(adminStill.find((n) => n.id === submitted.id).read, false, 'the admin notification must stay unread');
  assert.ok((await notifsOf(tokens.student)).every((n) => n.userRole === 'student'));
  // Unread count + mark-all.
  const before = await req('GET', '/api/notifications/unread-count', { token: tokens.student });
  assert.ok(before.json.unread >= 2, `student should have unread notifications, got ${before.json.unread}`);
  const all = await req('POST', '/api/notifications/read-all', { token: tokens.student, body: {} });
  assert.equal(all.status, 200); assert.ok(all.json.updated >= 2);
  assert.equal((await req('GET', '/api/notifications/unread-count', { token: tokens.student })).json.unread, 0);
  // Announcements: fan-out counts and audience scoping.
  assert.equal((await req('POST', '/api/notifications/announce', { token: tokens.t101, body: { audience: 'students', message: 'x' } })).status, 403);
  assert.equal((await req('POST', '/api/notifications/announce', { token: tokens.admin, body: { audience: 'students', message: '  ' } })).status, 400);
  assert.equal((await req('POST', '/api/notifications/announce', { token: tokens.admin, body: { audience: 'everybody', message: 'x' } })).status, 400);
  const boot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const activeStudents = boot.json.students.filter((s) => s.active !== false).length;
  const ann = await req('POST', '/api/notifications/announce', { token: tokens.admin, body: { audience: 'students', message: 'College closed tomorrow' } });
  assert.equal(ann.status, 200, JSON.stringify(ann.json));
  assert.equal(ann.json.sent, activeStudents, 'one notification per active student');
  assert.ok((await notifsOf(tokens.student)).some((n) => n.type === 'admin-announcement' && /College closed tomorrow/.test(n.message)));
  assert.ok(!(await notifsOf(tokens.t102)).some((n) => n.type === 'admin-announcement'), 'a students-only announcement must not reach teachers');
  const annT = await req('POST', '/api/notifications/announce', { token: tokens.admin, body: { audience: 'teachers', message: 'Staff meeting at noon' } });
  assert.equal(annT.json.sent, boot.json.teachers.filter((t) => t.active !== false).length);
  assert.ok((await notifsOf(tokens.t102)).some((n) => n.type === 'admin-announcement'));
  await resetAll();
});

test('phase5 low-attendance warning: fires once, never stacks within 7 days', async () => {
  await resetAll();
  const reg = await req('POST', '/api/students', {
    token: tokens.t101,
    body: { name: 'Warning Student', collegeRoll: '900031', gcRoll: '900131', phone: '0300-0000031', email: 's900031@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const sid = reg.json.student.id;
  await activateStudent('900031', '900131', '900131');
  const stLogin = await loginStudent('900031', '900131');
  const warnings = () => req('GET', '/api/notifications', { token: stLogin.token })
    .then((r) => r.json.notifications.filter((n) => n.type === 'low-attendance'));
  const markAbsent = (date) => req('POST', '/api/attendance/mark', {
    token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, studentId: sid, status: 'Absent' },
  });
  assert.equal((await markAbsent('2026-05-12')).status, 200);
  assert.equal((await warnings()).length, 1, 'falling below the threshold must warn the student once');
  assert.equal((await markAbsent('2026-05-13')).status, 200);
  assert.equal((await warnings()).length, 1, 'an unread warning suppresses duplicates');
  // Even after the student reads it, no second warning within 7 days.
  const w = (await warnings())[0];
  assert.equal((await req('POST', `/api/notifications/${w.id}/read`, { token: stLogin.token, body: {} })).status, 200);
  assert.equal((await markAbsent('2026-05-14')).status, 200);
  assert.equal((await warnings()).length, 1, 'the 7-day window suppresses a fresh warning');
  await resetAll();
});

test('phase5 disputes: student files against his own record only; accept applies the correction; reject needs remarks', async () => {
  await resetAll();
  const mark = (date, studentId, status) => req('POST', '/api/attendance/mark', {
    token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, studentId, status },
  });
  const lecRes = await mark('2026-06-08', tokens.studentId, 'Absent');
  assert.equal(lecRes.status, 200);
  const lectureId = lecRes.json.lecture.id;
  // Guards: no reason → 400; same status → 400; unknown lecture → 404.
  assert.equal((await req('POST', '/api/disputes', { token: tokens.student, body: { lectureId, requestedStatus: 'Present' } })).status, 400);
  assert.equal((await req('POST', '/api/disputes', { token: tokens.student, body: { lectureId, requestedStatus: 'Absent', reason: 'x' } })).status, 400);
  assert.equal((await req('POST', '/api/disputes', { token: tokens.student, body: { lectureId: 'LEC-99999', requestedStatus: 'Present', reason: 'x' } })).status, 404);
  // File it properly.
  const filed = await req('POST', '/api/disputes', {
    token: tokens.student,
    body: { lectureId, requestedStatus: 'Present', reason: 'I was present — my card was scanned late' },
  });
  assert.equal(filed.status, 200, JSON.stringify(filed.json));
  const dispute = filed.json.dispute;
  assert.equal(dispute.status, 'Pending');
  assert.equal(dispute.currentStatus, 'Absent');
  assert.equal(dispute.teacherId, 'T-101');
  // A second OPEN dispute on the same record → 409.
  assert.equal((await req('POST', '/api/disputes', { token: tokens.student, body: { lectureId, requestedStatus: 'Late', reason: 'again' } })).status, 409);
  // Another student has no record in this lecture → he cannot dispute it.
  const reg2 = await req('POST', '/api/students', {
    token: tokens.t101,
    body: { name: 'Other Student', collegeRoll: '900041', gcRoll: '900141', phone: '0300-0000041', email: 's900041@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(reg2.status, 200);
  await activateStudent('900041', '900141', '900141');
  const other = await loginStudent('900041', '900141');
  const foreign = await req('POST', '/api/disputes', { token: other.token, body: { lectureId, requestedStatus: 'Present', reason: 'not mine' } });
  assert.equal(foreign.status, 400, 'a student can only dispute a record of his own');
  // The lecture's teacher and the Admin were notified; the decider
  // guards hold: another teacher cannot decide it.
  assert.ok((await req('GET', '/api/notifications', { token: tokens.t101 })).json.notifications
    .some((n) => n.type === 'attendance-dispute' && n.relatedId === dispute.id));
  assert.equal((await req('POST', `/api/disputes/${dispute.id}/decision`, { token: tokens.t102, body: { decision: 'Accepted' } })).status, 403);
  // Reject without remarks → 400; with remarks → decided + student told.
  assert.equal((await req('POST', `/api/disputes/${dispute.id}/decision`, { token: tokens.t101, body: { decision: 'Rejected' } })).status, 400);
  const rej = await req('POST', `/api/disputes/${dispute.id}/decision`, { token: tokens.t101, body: { decision: 'Rejected', remarks: 'You were not in the class list that day' } });
  assert.equal(rej.status, 200, JSON.stringify(rej.json));
  assert.equal(rej.json.dispute.status, 'Rejected');
  assert.ok((await req('GET', '/api/notifications', { token: tokens.student })).json.notifications
    .some((n) => n.type === 'dispute-decided'));
  // Double decision → 409.
  assert.equal((await req('POST', `/api/disputes/${dispute.id}/decision`, { token: tokens.t101, body: { decision: 'Accepted' } })).status, 409);
  // A fresh record, disputed and ACCEPTED: the correction is applied
  // through the audit-logged correction flow and the student notified.
  const lec2 = await mark('2026-06-10', tokens.studentId, 'Late');
  assert.equal(lec2.status, 200);
  const filed2 = await req('POST', '/api/disputes', {
    token: tokens.student,
    body: { lectureId: lec2.json.lecture.id, requestedStatus: 'Present', reason: 'I was on time — the scanner was down' },
  });
  assert.equal(filed2.status, 200, JSON.stringify(filed2.json));
  const acc = await req('POST', `/api/disputes/${filed2.json.dispute.id}/decision`, { token: tokens.t101, body: { decision: 'Accepted' } });
  assert.equal(acc.status, 200, JSON.stringify(acc.json));
  const regDay = await req('GET', '/api/reports/register?date=2026-06-10', { token: tokens.t101 });
  const lecRow = regDay.json.lectures.find((l) => l.subject === SUBJ);
  assert.equal(lecRow.roster.find((s) => s.id === tokens.studentId).status, 'Present', 'accepting must apply the requested status');
  const audit = await req('GET', '/api/audit', { token: tokens.admin });
  assert.ok(audit.json.audit.some((a) => a.type === 'attendance-correction' && /Correction request/.test(a.reason || '')), 'the applied correction must be audit-logged with the dispute as its reason');
  const sum = await req('GET', `/api/student/${tokens.studentId}/summary`, { token: tokens.student });
  assert.equal(sum.json.disputes.length, 2, 'the student sees both of his requests in My Attendance');
  assert.ok((await req('GET', '/api/notifications', { token: tokens.student })).json.notifications
    .some((n) => n.type === 'attendance-corrected'));
  await resetAll();
});

test('phase5 generation notification: tomorrow\u2019s generated lectures notify the assigned teacher once per run', async () => {
  await resetAll();
  const tomorrow = p4plus(1);
  const tomorrowDay = new Date(`${tomorrow}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
  const entry = {
    department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
    semester: '7th', shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101', email: 'teacher@example.com',
    day: tomorrowDay, startTime: '15:00', endTime: '16:00', room: 'Lab 9',
    effectiveFrom: tomorrow, effectiveTo: p4plus(40),
  };
  const created = await req('POST', '/api/timetable', { token: tokens.admin, body: entry });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.ok(created.json.generation.createdTomorrow >= 1, 'the run must report lectures created for tomorrow');
  const genNotifs = () => req('GET', '/api/notifications', { token: tokens.t101 })
    .then((r) => r.json.notifications.filter((n) => n.type === 'lecture-generated'));
  const first = await genNotifs();
  assert.equal(first.length, 1, 'exactly one summary notification for the run');
  assert.match(first[0].message, /tomorrow/);
  // Regenerating creates nothing new → no second notification.
  const regen = await req('POST', `/api/timetable/${created.json.entry.id}/generate`, { token: tokens.admin, body: {} });
  assert.equal(regen.status, 200);
  assert.equal(regen.json.generation.created, 0);
  assert.equal((await genNotifs()).length, 1);
  await resetAll();
});

test('phase5 DP-5 idle timeout: a student session idle 8 days is refused; a fresh login works', async () => {
  const sessions = require('../src/sessions');
  const fakeSessions = makeFakeSessionBackend();
  sessions._setBackendForTest(fakeSessions);
  try {
    const login = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
    assert.equal(login.status, 200, 'student login');
    const token = login.json.token;
    assert.ok(fakeSessions.cell.docs.has(sessionKey(token)), 'the session must live in the sessions store');
    assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200, 'a fresh session works');
    // Simulate 8 idle days by ageing the stored session document —
    // exactly what the passage of time does to lastSeenAt.
    const doc = fakeSessions.cell.docs.get(sessionKey(token));
    doc.lastSeenAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal((await req('GET', '/api/bootstrap', { token })).status, 401, 'idle beyond 7 days must be refused (DP-5)');
    // A fresh login is unaffected.
    const fresh = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
    assert.equal(fresh.status, 200);
    assert.equal((await req('GET', '/api/bootstrap', { token: fresh.json.token })).status, 200);
  } finally {
    sessions._setBackendForTest(null);
    await resetAll();
  }
});

/* ------------------------- Phase 6: audit coverage ------------------ */
async function auditEntries(token, type) {
  const r = await req('GET', '/api/audit', { token });
  assert.equal(r.status, 200, 'admin audit read');
  return r.json.audit.filter((a) => a.type === type);
}

test('phase6 audit coverage: logins (success + failed), logout, student create, import audited; audit is append-only', async () => {
  await resetAll();
  // Failed login (teacher, wrong password) → login-failed, identifier kept, password NEVER in the entry
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'WrongPass#1' } })).status, 401);
  const failed = await auditEntries(tokens.admin, 'login-failed');
  assert.ok(failed.some((a) => a.actorRole === 'teacher' && a.actorId === 'T-101'), 'failed teacher login audited');
  assert.ok(!JSON.stringify(failed).includes('WrongPass#1'), 'audit must never contain a password');
  // Failed student login (unknown roll) → login-failed with the roll as identifier
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '999999', password: 'whatever1' } })).status, 401);
  const failedStudent = await auditEntries(tokens.admin, 'login-failed');
  assert.ok(failedStudent.some((a) => a.actorRole === 'student' && a.actorId === '999999'), 'failed student login audited');
  // Successful logins for all three roles → login-success
  const ok = await auditEntries(tokens.admin, 'login-success');
  assert.ok(ok.some((a) => a.actorRole === 'admin'), 'admin login-success audited');
  assert.ok(ok.some((a) => a.actorRole === 'teacher' && a.actorId === 'T-101'), 'teacher login-success audited');
  assert.ok(ok.some((a) => a.actorRole === 'student'), 'student login-success audited');
  // Logout → logout entry
  const stLogin = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(stLogin.status, 200);
  assert.equal((await req('POST', '/api/auth/logout', { token: stLogin.json.token })).status, 200);
  const logouts = await auditEntries(tokens.admin, 'logout');
  assert.ok(logouts.some((a) => a.actorRole === 'student' && a.actorId === stLogin.json.student.id), 'logout audited');
  // Student creation → student-create (with the first card issue recorded)
  const created = await req('POST', '/api/students', {
    token: tokens.admin,
    body: { name: 'Audit Trail Student', collegeRoll: '239101', gcRoll: '113901', phone: '0300-9999999', email: 's239101@example.com', department: SCOPE.department, program: 'BS-IT', semester: '1st', session: SCOPE.session, shift: SCOPE.shift },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const creates = await auditEntries(tokens.admin, 'student-create');
  assert.ok(creates.some((a) => a.collegeRoll === '239101' && /card issued/i.test(a.reason || '')), 'student-create audited with card issue');
  // CSV import → student-import summary entry
  const imp = await req('POST', '/api/students/bulk', {
    token: tokens.admin,
    body: { students: [{ name: 'Import Audit Student', collegeRoll: '239102', gcRoll: '113902', phone: '0300-8888888', email: 's239102@example.com', department: SCOPE.department, session: SCOPE.session, shift: SCOPE.shift }] },
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.imported, 1);
  const imports = await auditEntries(tokens.admin, 'student-import');
  assert.ok(imports.some((a) => a.actorRole === 'admin' && /1 imported/.test(a.reason || '')), 'student-import audited with counts');
  // Append-only: no route may edit or delete audit history
  for (const m of ['PUT', 'PATCH', 'DELETE', 'POST']) {
    const r = await req(m, '/api/audit', { token: tokens.admin, body: {} });
    assert.equal(r.status, 404, `${m} /api/audit must not exist`);
  }
  // And reading stays Super-Admin-only
  assert.equal((await req('GET', '/api/audit', { token: tokens.t101 })).status, 403);
});

test('phase6 csv import: template download, exact imported/duplicate/failed counts, error report contents', async () => {
  await resetAll();
  // Template: staff-gated, exact header + two example rows
  const tpl = await req('GET', '/api/students/import-template', { token: tokens.admin });
  assert.equal(tpl.status, 200);
  assert.match(tpl.headers.get('content-disposition') || '', /rollsync-student-import-template\.csv/);
  const tplLines = tpl.text.replace(/^\uFEFF/, '').split('\r\n');
  assert.equal(tplLines[0], 'name,collegeRoll,gcRoll,phone,email,department,program,semester,session,shift,group');
  assert.equal(tplLines.length, 3, 'header + 2 example rows');
  assert.equal((await req('GET', '/api/students/import-template', { token: tokens.student })).status, 403);
  // Mixed file: 1 valid, 1 duplicate of an existing student, 1 repeat inside the file, 1 missing a field
  const rows = [
    { name: 'Csv Count One', collegeRoll: '239201', gcRoll: '113921', phone: '0300-1111111', email: 's239201@example.com', department: SCOPE.department, program: 'BS-IT', semester: '7th', session: SCOPE.session, shift: SCOPE.shift },
    { name: 'Csv Dup Existing', collegeRoll: '232838', gcRoll: '113536', phone: '0300-2222222', email: 's232838@example.com', department: SCOPE.department, program: 'BS-IT', semester: '7th', session: SCOPE.session, shift: SCOPE.shift },
    { name: 'Csv Dup In File', collegeRoll: '239201', gcRoll: '113921', phone: '0300-3333333', email: 's239201@example.com', department: SCOPE.department, program: 'BS-IT', semester: '7th', session: SCOPE.session, shift: SCOPE.shift },
    { name: 'Csv Missing Phone', collegeRoll: '239202', gcRoll: '113922', phone: '', email: 's239202@example.com', department: SCOPE.department, session: SCOPE.session, shift: SCOPE.shift, program: 'BS-IT', semester: '7th' },
  ];
  const r = await req('POST', '/api/students/bulk', { token: tokens.admin, body: { students: rows } });
  assert.equal(r.json.imported, 0, 'atomic import: mixed file imports none');
  assert.equal(r.json.duplicates, 2, 'existing + in-file duplicates counted separately');
  assert.equal(r.json.failed, 1, 'the incomplete row counts as failed');
  assert.equal(r.json.skipped, 4);
  // Error report: exactly the rejected rows, with file row numbers (header = row 1) and reasons
  const rejected = r.json.results.filter((x) => !x.ok).map((x, i) => ({ row: [3, 4, 5][i], values: rows[[1, 2, 3][i]], error: x.error }));
  const rep = await req('POST', '/api/students/import-error-report', { token: tokens.admin, body: { rows: rejected } });
  assert.equal(rep.status, 200);
  assert.match(rep.headers.get('content-disposition') || '', /rollsync-import-error-report\.csv/);
  const repLines = rep.text.replace(/^\uFEFF/, '').split('\r\n').filter(Boolean);
  assert.equal(repLines.length, 4, 'header + exactly the 3 rejected rows');
  assert.ok(repLines[0].startsWith('Row,Name,College Roll No.'));
  assert.ok(rep.text.includes('Csv Dup Existing') && rep.text.includes('Csv Dup In File') && rep.text.includes('Csv Missing Phone'));
  assert.ok(rep.text.includes('Duplicate College Roll No. 232838'));
  assert.ok(rep.text.includes('Missing field(s): phone'));
  assert.ok(!rep.text.includes('Csv Count One'), 'imported rows never appear in the error report');
  assert.equal((await req('POST', '/api/students/import-error-report', { token: tokens.student, body: { rows: rejected } })).status, 403);
  assert.equal((await req('POST', '/api/students/import-error-report', { token: tokens.admin, body: { rows: [] } })).status, 400);
});

test('phase6 urdu pdf: embedded Naskh font, shaping roundtrips exactly, mixed names keep both scripts', async () => {
  const lib = require('../src/exports');
  const reshaper = require('arabic-reshaper');
  assert.equal(lib.urduFontAvailable(), true, 'the embedded Urdu font module must load');
  for (const name of ['محمد عبداللہ', 'علی رضا خان', 'فاطمہ نور']) {
    const shaped = lib.shapeForPdf(name);
    assert.notEqual(shaped, name, 'Arabic text is reshaped for pdfkit');
    const restored = reshaper.convertArabicBack([...shaped].reverse().join(''));
    assert.equal(restored, name, `shaping roundtrip must be exact for ${name}`);
  }
  assert.equal(lib.shapeForPdf('Fatima Noor'), 'Fatima Noor', 'Latin text passes through untouched');
  // Generate a real PDF with an Urdu name + a mixed name and inspect it
  const { Writable } = require('node:stream');
  const chunks = [];
  const sink = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
  sink.setHeader = () => {};
  const prepared = lib.prepareExport({
    students: [], teachers: [], subjects: [], lectures: [], attendance: [], leaves: [], settings: {},
  }, 'summary', {});
  // prepareExport on an empty dataset yields no rows; build the table input directly instead:
  const direct = {
    type: 'summary', spec: lib.TYPES.summary, headers: lib.TYPES.summary.headers,
    rows: [
      ['232838', 'محمد عبداللہ', 'Information Technology', '2023-2027', '7th', 'Evening', 30, 2, 4, 1, 37, 89.2],
      ['232841', 'Muhammad احمد', 'Information Technology', '2023-2027', '7th', 'Evening', 33, 1, 3, 0, 37, 91.9],
    ],
    count: 2, title: 'Student Attendance Summary', filtersLine: 'All records',
  };
  assert.ok(prepared, 'prepareExport still constructs');
  await new Promise((resolve) => { sink.on('finish', resolve); lib.pdfToResponse(direct, sink, { byName: 'Super Admin', byRole: 'admin', at: '2026-12-09 20:00 PKT' }); });
  const pdf = Buffer.concat(chunks).toString('latin1');
  assert.ok(pdf.startsWith('%PDF'), 'a real PDF is produced');
  assert.ok(pdf.includes('NotoNaskhArabic'), 'the Naskh font is embedded in the PDF');
});

test('phase6 storage verify: post-migration growth still verifies (subset semantics); a missing record fails', async () => {
  await resetAll();
  const store = require('../src/store');
  const recordsLayer = require('../src/records');
  const data = store.getDB();
  const source = {
    lectures: data.lectures.map((l) => ({ ...l })),
    attendance: data.attendance.map((a) => ({ ...a })),
    audit: data.audit.map((a) => ({ ...a })),
  };
  recordsLayer._setBackendForTest(makeFakeRecordsBackend());
  try {
    await recordsLayer.migrateFrom(source);
    const v1 = await recordsLayer.verifyAgainst(source);
    assert.equal(v1.match, true, 'freshly migrated state verifies');
    // Post-migration growth: a new audit entry exists ONLY in the collection.
    await recordsLayer.appendAudit({ id: 'AUDIT-P6-EXTRA', at: new Date().toISOString(), type: 'login-success', actorRole: 'admin', actorId: 'admin', actorName: 'Super Admin', reason: 'post-migration growth' });
    const v2 = await recordsLayer.verifyAgainst(source);
    assert.equal(v2.match, true, 'collection growth beyond the document must still verify (subset, not equality)');
    assert.equal(v2.actual.audit, v2.expected.audit + 1);
    // A document record missing from the collections must FAIL verification.
    const missing = { ...source, audit: [...source.audit, { id: 'AUDIT-P6-MISSING', type: 'login-success' }] };
    const v3 = await recordsLayer.verifyAgainst(missing);
    assert.equal(v3.match, false, 'a document record absent from the collections fails verification');
  } finally {
    recordsLayer._setBackendForTest(null);
  }
  await resetAll();
});

/* ------------- Phase 6 owner add-ons: cascade, promotion, subject
   teachers, timetable grid data ------------- */
test('phase6 add-ons: cascading rules, class promotion, subject teachers, grid data source', async () => {
  await resetAll();
  let ADM = { token: tokens.admin };
  const stu = (over) => { const v = {
    name: 'Cascade Probe', collegeRoll: '239901', gcRoll: '119901', phone: '0300-0000001',
    department: SCOPE.department, program: 'BS-IT', semester: '7th', session: SCOPE.session, shift: SCOPE.shift, ...over,
  }; v.email = `s${v.collegeRoll}@example.com`; return v; };

  /* --- Cascade: programme→department seeding covers every programme --- */
  const acad = await req('GET', '/api/academic', ADM);
  assert.equal(acad.status, 200);
  const progs = Object.fromEntries(acad.json.programmes.map((p) => [p.name, p.department]));
  for (const p of acad.json.programmes) assert.ok('department' in p, `programme ${p.name} carries a department field`);
  assert.equal(progs['BS-IT'], 'Information Technology');
  assert.equal(progs['ADP-IT'], 'Information Technology');
  assert.equal(progs['BS-CS'], 'Computer Science');
  assert.equal(progs['BS-SE'], 'Software Engineering', 'S25: BS-SE corrected to Software Engineering');
  assert.equal(progs['BS English'], 'English');
  assert.equal(progs['BS Mathematics'], 'Mathematics');
  /* Phase 7 (S25) supersedes the Phase 6 expectation below: commerce
     programmes are NO longer left null ("appears under all") — the
     Commerce department is created and both programmes live there. */
  assert.equal(progs['ADP Commerce'], 'Commerce', 'S25: ADP Commerce is assigned to the created Commerce department');
  assert.equal(progs['BBA'], 'Commerce', 'S25: BBA is assigned to the created Commerce department');
  assert.equal(progs['BS-SE'], 'Software Engineering', 'S25: BS-SE belongs to Software Engineering');

  /* --- Cascade: server validation on student create --- */
  const mismatch = await req('POST', '/api/students', { ...ADM, body: stu({ department: 'Computer Science', program: 'BS-IT' }) });
  assert.equal(mismatch.status, 400, JSON.stringify(mismatch.json));
  assert.match(mismatch.json.error, /belongs to the Information Technology department/);
  const badSem = await req('POST', '/api/students', { ...ADM, body: stu({ program: 'ADP-IT', semester: '7th' }) });
  assert.equal(badSem.status, 400);
  assert.match(badSem.json.error, /does not exist in ADP-IT/);
  const okAdp = await req('POST', '/api/students', { ...ADM, body: stu({ program: 'ADP-IT', semester: '3rd' }) });
  assert.equal(okAdp.status, 200, JSON.stringify(okAdp.json));
  const okCs = await req('POST', '/api/students', { ...ADM, body: stu({ collegeRoll: '239902', gcRoll: '119902', department: 'Computer Science', program: 'BS-CS', semester: '7th' }) });
  assert.equal(okCs.status, 200, JSON.stringify(okCs.json));
  // Bulk import: a mismatched row is rejected per-row with the cascade reason
  const bulk = await req('POST', '/api/students/bulk', { ...ADM, body: { students: [{ name: 'Bulk Mismatch', collegeRoll: '239903', gcRoll: '119903', phone: '0300-0000003', email: 's239903@example.com', department: 'Computer Science', program: 'BS-IT', semester: '2nd', session: SCOPE.session, shift: SCOPE.shift }] } });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.json.imported, 0);
  assert.match(bulk.json.results[0].error, /belongs to the Information Technology department/);
  // Timetable: the same rules (mismatch + ADP range)
  const ttBad = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), department: 'Computer Science' } });
  assert.equal(ttBad.status, 400, JSON.stringify(ttBad.json));
  assert.match(ttBad.json.error, /belongs to the Information Technology department/);
  const ttBadSem = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), programme: 'ADP-IT', semester: '6th' } });
  assert.equal(ttBadSem.status, 400);
  assert.match(ttBadSem.json.error, /does not exist in ADP-IT/);

  /* --- Cascade: a legacy record stays editable, a changed combo is gated --- */
  const store = require('../src/store');
  const legacy = { id: 'ST-LEGACY-P6', name: 'Legacy Combo', collegeRoll: '239950', gcRoll: '119950', phone: '0300-0000050', email: 's239950@example.com', department: 'Computer Science', program: 'BS-IT', semester: '7th', session: SCOPE.session, shift: SCOPE.shift, active: true, cardVersion: 1, authStatus: 'unactivated', passwordHash: null };
  store.getDB().students.push(legacy);
  const legacyTouch = await req('PUT', '/api/students/ST-LEGACY-P6', { ...ADM, body: { phone: '0300-0000051' } });
  assert.equal(legacyTouch.status, 200, `legacy record must stay editable: ${JSON.stringify(legacyTouch.json)}`);
  const legacyChange = await req('PUT', '/api/students/ST-LEGACY-P6', { ...ADM, body: { department: 'English' } });
  assert.equal(legacyChange.status, 400, 'changing INTO an impossible combination is refused');

  /* --- Promotion: exact scope, neighbours untouched, totals identical --- */
  const mkStu = async (over) => {
    const r = await req('POST', '/api/students', { ...ADM, body: stu(over) });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.student;
  };
  const classA = { department: SCOPE.department, program: 'BS-IT', session: SCOPE.session, shift: 'Evening' };
  await mkStu({ collegeRoll: '239910', gcRoll: '119910', ...classA, semester: '1st' });
  await mkStu({ collegeRoll: '239911', gcRoll: '119911', ...classA, semester: '1st' });
  await mkStu({ collegeRoll: '239912', gcRoll: '119912', ...classA, shift: 'Morning', semester: '1st' }); // neighbouring class
  await mkStu({ collegeRoll: '239913', gcRoll: '119913', ...classA, semester: '2nd' }); // same class, other semester
  const totalsBefore = (await req('GET', '/api/reports/query?view=overview', ADM)).json.totals;
  const promo = await req('POST', '/api/classes/promote-semester', { ...ADM, body: { department: classA.department, programme: 'BS-IT', session: classA.session, shift: 'Evening', fromSemester: '1st' } });
  assert.equal(promo.status, 200, JSON.stringify(promo.json));
  assert.equal(promo.json.promotedCount, 2, 'exactly the two class-A 1st-semester students move');
  assert.equal(promo.json.toSemester, '2nd');
  const bootAfter = await req('GET', '/api/bootstrap', ADM);
  const byRoll = Object.fromEntries(bootAfter.json.students.map((s) => [s.collegeRoll, s]));
  assert.equal(byRoll['239910'].semester, '2nd');
  assert.equal(byRoll['239911'].semester, '2nd');
  assert.equal(byRoll['239912'].semester, '1st', 'neighbouring class (Morning) untouched');
  assert.equal(byRoll['239913'].semester, '2nd', 'already-2nd student unchanged');
  const totalsAfter = (await req('GET', '/api/reports/query?view=overview', ADM)).json.totals;
  assert.deepEqual(totalsAfter, totalsBefore, 'overall totals are identical before/after promotion');
  const auditP = await req('GET', '/api/audit', ADM);
  assert.ok(auditP.json.audit.some((a) => a.type === 'class-semester-promotion' && a.count === 2), 'promotion audited with the count');
  // Final-semester blocks (BS 8th, ADP 4th)
  const finBs = await req('POST', '/api/classes/promote-semester', { ...ADM, body: { department: classA.department, programme: 'BS-IT', session: classA.session, shift: 'Evening', fromSemester: '8th' } });
  assert.equal(finBs.status, 400);
  assert.match(finBs.json.error, /final semester/);
  const finAdp = await req('POST', '/api/classes/promote-semester', { ...ADM, body: { department: classA.department, programme: 'ADP-IT', session: classA.session, shift: 'Evening', fromSemester: '4th' } });
  assert.equal(finAdp.status, 400);
  // Unassigned teacher → 403; assigned teacher → 200 (scope matches, nobody left in 1st)
  const t102promo = await req('POST', '/api/classes/promote-semester', { token: tokens.t102, body: { department: classA.department, programme: 'BS-IT', session: classA.session, shift: 'Evening', fromSemester: '1st' } });
  assert.equal(t102promo.status, 403, `teacher outside his assignments is refused: ${JSON.stringify(t102promo.json)}`);
  const t101promo = await req('POST', '/api/classes/promote-semester', { token: tokens.t101, body: { department: classA.department, programme: 'BS-IT', session: classA.session, shift: 'Evening', fromSemester: '1st' } });
  assert.equal(t101promo.status, 200, JSON.stringify(t101promo.json));
  assert.equal(t101promo.json.promotedCount, 0);
  // The new semester's subjects resolve from the academic records (dialog preview data)
  const subj2 = await req('POST', '/api/academic/subjects', { ...ADM, body: { name: 'Promotion Probe Subject', department: SCOPE.department, code: 'PPS-201', programme: 'BS-IT', semester: '2nd' } });
  assert.equal(subj2.status, 200, JSON.stringify(subj2.json));
  const acad2 = await req('GET', '/api/academic', ADM);
  assert.ok(acad2.json.subjects.some((s) => s.programme === 'BS-IT' && s.semester === '2nd' && s.name === 'Promotion Probe Subject'), 'the 2nd-semester subject resolves for the promoted class');

  /* --- Subject teachers --- */
  const stBad = await req('POST', '/api/academic/subjects', { ...ADM, body: { name: 'Ghost Teacher Subject', department: SCOPE.department, teacherId: 'T-999' } });
  assert.equal(stBad.status, 400);
  assert.match(stBad.json.error, /does not exist/);
  const stOk = await req('POST', '/api/academic/subjects', { ...ADM, body: { name: 'Assigned Subject Probe', department: SCOPE.department, teacherId: 'T-101' } });
  assert.equal(stOk.status, 200, JSON.stringify(stOk.json));
  assert.equal(stOk.json.record.teacherId, 'T-101', 'assignment persists on the record');
  const acad3 = await req('GET', '/api/academic', ADM);
  assert.equal(acad3.json.subjects.find((s) => s.name === 'Assigned Subject Probe').teacherId, 'T-101', 'assignment reads back');
  assert.ok(acad3.json.subjects.some((s) => !s.teacherId), 'unassigned subjects are listable as such');
  // Deactivating the assigned teacher leaves the subject record intact
  assert.equal((await req('PUT', '/api/teachers/T-101', { ...ADM, body: { active: false } })).status, 200);
  const acad4 = await req('GET', '/api/academic', ADM);
  assert.equal(acad4.json.subjects.find((s) => s.name === 'Assigned Subject Probe').teacherId, 'T-101', 'subject keeps its (now deactivated) teacher reference');
  const stInactive = await req('POST', '/api/academic/subjects', { ...ADM, body: { name: 'Inactive Teacher Subject', department: SCOPE.department, teacherId: 'T-101' } });
  assert.equal(stInactive.status, 400, 'assigning a deactivated teacher is refused');
  assert.match(stInactive.json.error, /deactivated/);

  /* --- Timetable grid data: a brand-new teacher's entries, isolated --- */
  await resetAll();
  ADM = { token: tokens.admin }; // resetAll wiped the sessions — re-capture
  const mkT = await req('POST', '/api/teachers', { ...ADM, body: { name: 'Grid Teacher', teacherId: 'T-300', email: 'teacher@example.com', department: SCOPE.department, shift: 'Evening', password: 'Grid#300' } });
  assert.equal(mkT.status, 200, JSON.stringify(mkT.json));
  const e1 = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), teacherId: 'T-300', email: 'teacher@example.com', day: 'Monday', startTime: '08:00', endTime: '09:00' } });
  assert.equal(e1.status, 200, JSON.stringify(e1.json));
  const e2 = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), teacherId: 'T-300', email: 'teacher@example.com', day: 'Wednesday', startTime: '11:00', endTime: '12:00', subject: 'Data Structures' } });
  assert.equal(e2.status, 200, JSON.stringify(e2.json));
  const e3 = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), teacherId: 'T-101', email: 'teacher@example.com', day: 'Friday', startTime: '14:00', endTime: '15:00', subject: 'Database Systems' } });
  assert.equal(e3.status, 200, JSON.stringify(e3.json));
  const grid = await req('GET', '/api/timetable?teacherId=T-300', ADM);
  assert.equal(grid.status, 200);
  assert.equal(grid.json.timetable.length, 2, 'the grid source returns exactly the new teacher\u2019s entries');
  assert.ok(grid.json.timetable.every((e) => e.teacherId === 'T-300'), 'no other teacher\u2019s entries are mixed in');
  assert.deepEqual(grid.json.timetable.map((e) => e.day).sort(), ['Monday', 'Wednesday']);
  await resetAll();
});

/* ============================ Phase 7 ============================= */
/* Server-side Phase 7: safety (G-11/G-17), cascade strictness (S25),
   relationship integrity (S26), reassignment (G-02/G-03), teacher
   flags, holidays (G-01), room conflicts (G-21), semester snapshot
   (G-12), method+markedAt (G-10), nine export types (G-18), rename
   cascade (G-26), leave withdraw (G-16), filters + histories. */

test('phase7 safety: teacher guarded DELETE refuses linked teacher; announce + subject-create audited', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const del = await req('DELETE', '/api/teachers/T-103', ADM);
  assert.equal(del.status, 400, 'teacher delete needs typed-name confirmation');
  const t103 = (await req('GET', '/api/admin/teachers', ADM)).json.teachers.find((t) => t.teacherId === 'T-103');
  const delLinked = await req('DELETE', '/api/teachers/T-103', { ...ADM, body: { confirmName: t103.name } });
  assert.equal(delLinked.status, 409, 'linked teacher cannot be deleted');
  const list = await req('GET', '/api/admin/teachers', ADM);
  assert.ok(list.json.teachers.some((t) => t.teacherId === 'T-103'), 'the teacher record survives the DELETE attempt');
  // Announcement is audited with audience + recipient count
  const ann = await req('POST', '/api/notifications/announce', { ...ADM, body: { audience: 'teachers', message: 'Phase 7 audit probe' } });
  assert.equal(ann.status, 200);
  assert.ok(ann.json.sent >= 3);
  // Subject creation via the Register path (/api/subjects) is audited
  const sub = await req('POST', '/api/subjects', { ...ADM, body: { name: 'Audit Probe Subject', department: SCOPE.department } });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  const audit = await req('GET', '/api/audit', ADM);
  const annEntry = audit.json.audit.find((a) => a.type === 'announcement');
  assert.ok(annEntry, 'announcement audit entry missing');
  assert.equal(annEntry.count, ann.json.sent);
  assert.ok(audit.json.audit.some((a) => a.type === 'subject-create' && /Audit Probe Subject/.test(a.reason || '')), 'subject-create audit entry missing');
});

test('phase7 cascade strict: S25 mapping + one-time migration + S26 relationship validation', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  /* --- Final mapping for the 9 known programmes (S25) --- */
  const acad = await req('GET', '/api/academic', ADM);
  assert.equal(acad.status, 200);
  const progs = Object.fromEntries(acad.json.programmes.map((p) => [p.name, p.department]));
  assert.deepEqual(
    Object.fromEntries(['BS-IT', 'ADP-IT', 'BS-CS', 'ADP-CS', 'BS-SE', 'BS English', 'BS Mathematics', 'BBA', 'ADP Commerce'].map((k) => [k, progs[k]])),
    {
      'BS-IT': 'Information Technology', 'ADP-IT': 'Information Technology',
      'BS-CS': 'Computer Science', 'ADP-CS': 'Computer Science',
      'BS-SE': 'Software Engineering', 'BS English': 'English', 'BS Mathematics': 'Mathematics',
      BBA: 'Commerce', 'ADP Commerce': 'Commerce',
    },
    'every known programme has exactly its S25 department',
  );
  assert.ok(acad.json.departments.some((d) => d.name === 'Commerce' && d.active !== false), 'an active Commerce department exists');
  assert.ok(acad.json.programmes.every((p) => p.department), 'zero programmes remain department-null after load');

  /* --- One-time stamped migration over a production-mirroring fixture --- */
  const store = require('../src/store');
  const seed = require('../src/seed');
  const doc = seed.buildSeed();
  const seededAcad = store.migrate(doc); // build the academic records the way load does
  assert.ok(seededAcad !== undefined);
  const fx = seed.buildSeed();
  // Mirror production: BS-SE under Computer Science, commerce programmes null, no Commerce dept
  fx.academic = seed.seedAcademic(fx).academic;
  fx.academic.departments = fx.academic.departments.filter((d) => d.name !== 'Commerce');
  fx.academic.programmes.forEach((p) => {
    if (p.name === 'BS-SE') p.department = 'Computer Science';
    if (p.name === 'BBA' || p.name === 'ADP Commerce') p.department = null;
  });
  delete fx.migrations;
  store.migrate(fx);
  const fxProgs = Object.fromEntries(fx.academic.programmes.map((p) => [p.name, p.department]));
  assert.equal(fxProgs['BS-SE'], 'Software Engineering', 'migration corrects BS-SE');
  assert.equal(fxProgs.BBA, 'Commerce');
  assert.equal(fxProgs['ADP Commerce'], 'Commerce');
  assert.ok(fx.academic.departments.some((d) => d.name === 'Commerce'), 'migration creates the Commerce department');
  assert.ok(fx.migrations && fx.migrations.cascadeStrictV7, 'migration is stamped');
  // One-time only: an Admin change made afterwards is never fought
  fx.academic.programmes.find((p) => p.name === 'BS-SE').department = 'Computer Science';
  store.migrate(fx);
  assert.equal(fx.academic.programmes.find((p) => p.name === 'BS-SE').department, 'Computer Science', 'stamped migration does not re-apply');

  /* --- Strict validation: null-department programme cannot be used --- */
  const noDept = await req('POST', '/api/academic/programmes', { ...ADM, body: { name: 'BS Unassigned Probe', department: '' } });
  assert.equal(noDept.status, 200, JSON.stringify(noDept.json));
  assert.equal(noDept.json.record.department, null, 'explicit empty department stays representable via Academic Structure');
  const stuBase = { name: 'Strict Probe', collegeRoll: '249001', gcRoll: '129001', phone: '0300-0001001', email: 's249001@example.com', session: SCOPE.session, shift: SCOPE.shift, semester: '3rd' };
  const useNull = await req('POST', '/api/students', { ...ADM, body: { ...stuBase, department: 'Commerce', program: 'BS Unassigned Probe' } });
  assert.equal(useNull.status, 400);
  assert.match(useNull.json.error, /has no department assigned/);
  // ADP Commerce belongs to Commerce ONLY (the owner's live defect)
  const wrongDept = await req('POST', '/api/students', { ...ADM, body: { ...stuBase, department: 'Software Engineering', program: 'ADP Commerce' } });
  assert.equal(wrongDept.status, 400);
  assert.match(wrongDept.json.error, /belongs to the Commerce department/);
  const rightDept = await req('POST', '/api/students', { ...ADM, body: { ...stuBase, department: 'Commerce', program: 'ADP Commerce' } });
  assert.equal(rightDept.status, 200, JSON.stringify(rightDept.json));

  /* --- S26 relationship validation --- */
  const ghostProg = await req('POST', '/api/academic/programmes', { ...ADM, body: { name: 'BS Ghost', department: 'Nowhere Department' } });
  assert.equal(ghostProg.status, 400, 'programme with a non-existent department is refused');
  assert.match(ghostProg.json.error, /Department/);
  const english = acad.json.departments.find((d) => d.name === 'English');
  assert.equal((await req('POST', `/api/academic/departments/${english.id}/deactivate`, ADM)).status, 200);
  const deactStu = await req('POST', '/api/students', { ...ADM, body: { ...stuBase, collegeRoll: '249002', gcRoll: '129002', email: 's249002@example.com', department: 'English', program: 'BS English' } });
  assert.equal(deactStu.status, 400, 'student create pointing at a deactivated department is refused');
  assert.match(deactStu.json.error, /Department/);
  const badSession = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), session: '1999-2003' } });
  assert.equal(badSession.status, 400, 'timetable entry with an unknown session is refused');
  assert.match(badSession.json.error, /Session/);
  const badAssign = await req('POST', '/api/teachers', {
    ...ADM,
    body: {
      name: 'Assign Probe', teacherId: 'T-499', email: 'teacher@example.com', department: SCOPE.department, shift: 'Evening', password: 'Assign#499',
      assignments: [{ department: 'No Such Department', session: SCOPE.session, shift: SCOPE.shift, subjects: [] }],
    },
  });
  assert.equal(badAssign.status, 400, 'assignment naming an unknown department is refused');
  assert.match(badAssign.json.error, /department/i);
  await resetAll();
});

test('phase7 reassign: single + bulk + future-counts; ineligible refused; history untouched', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const mkT = await req('POST', '/api/teachers', {
    ...ADM,
    body: {
      name: 'Reassign Target', teacherId: 'T-400', email: 'teacher@example.com', department: SCOPE.department, shift: SCOPE.shift, password: 'Target#400',
      assignments: [{ ...SCOPE, subjects: [SUBJ] }],
    },
  });
  assert.equal(mkT.status, 200, JSON.stringify(mkT.json));
  const entry = await req('POST', '/api/timetable', { ...ADM, body: TT_BASE() });
  assert.equal(entry.status, 200, JSON.stringify(entry.json));
  const counts = await req('GET', '/api/teachers/T-101/future-counts', ADM);
  assert.equal(counts.status, 200);
  assert.ok(counts.json.lectures >= 1, 'T-101 has future Scheduled lectures');
  assert.equal(counts.json.timetableEntries, 1);
  assert.equal((await req('GET', '/api/teachers/T-999/future-counts', ADM)).status, 404);
  // Single reassign: Scheduled lecture T-101 -> T-400 (covers the scope)
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-101', ADM);
  const lec = mine.json.lectures.find((l) => l.status === 'Scheduled');
  assert.ok(lec);
  const one = await req('POST', `/api/lectures/${lec.id}/reassign`, { ...ADM, body: { teacherId: 'T-400' } });
  assert.equal(one.status, 200, JSON.stringify(one.json));
  assert.equal(one.json.lecture.teacherId, 'T-400');
  assert.equal(one.json.lecture.teacherName, 'Reassign Target');
  // Ineligible: T-102 is not assigned to this scope/subject
  const lec2 = mine.json.lectures.find((l) => l.status === 'Scheduled' && l.id !== lec.id);
  const bad = await req('POST', `/api/lectures/${lec2.id}/reassign`, { ...ADM, body: { teacherId: 'T-102' } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /not assigned/);
  // Unknown lecture 404; a Closed (historical) lecture cannot move (409)
  assert.equal((await req('POST', '/api/lectures/LEC-99999/reassign', { ...ADM, body: { teacherId: 'T-400' } })).status, 404);
  const closed = await req('GET', '/api/lectures/mine?all=1&status=Closed&teacherId=T-101', ADM);
  assert.ok(closed.json.lectures.length > 0);
  assert.equal((await req('POST', `/api/lectures/${closed.json.lectures[0].id}/reassign`, { ...ADM, body: { teacherId: 'T-400' } })).status, 409);
  // Bulk: remaining future Scheduled lectures + the timetable entry move
  const bulk = await req('POST', '/api/teachers/T-101/reassign-future', { ...ADM, body: { toTeacherId: 'T-400' } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.json));
  assert.ok(bulk.json.movedLectures >= 1, 'bulk moved the remaining future lectures');
  assert.equal(bulk.json.movedEntries, 1);
  assert.equal(bulk.json.skippedLectures, 0);
  // History untouched: T-101's Closed lectures still carry T-101
  const closedAfter = await req('GET', '/api/lectures/mine?all=1&status=Closed&teacherId=T-101', ADM);
  assert.equal(closedAfter.json.lectures.length, closed.json.lectures.length, 'historical lectures were not moved');
  // Deactivated target refused
  await req('PUT', '/api/teachers/T-400', { ...ADM, body: { active: false } });
  const toInactive = await req('POST', '/api/teachers/T-103/reassign-future', { ...ADM, body: { toTeacherId: 'T-400' } });
  assert.equal(toInactive.status, 400);
  const audit = await req('GET', '/api/audit', ADM);
  assert.ok(audit.json.audit.some((a) => a.type === 'lecture-reassign'), 'lecture-reassign audited');
  assert.ok(audit.json.audit.some((a) => a.type === 'teacher-reassign-future'), 'teacher-reassign-future audited');
  await resetAll();
});

test('phase7 teacher flags: canExportReports migration + export 403; mustChangePassword lifecycle', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  /* Migration unit: canExportReports follows the stored canViewReports */
  const store = require('../src/store');
  const seed = require('../src/seed');
  const docA = seed.buildSeed();
  docA.teachers[0].permissions = { canViewReports: true };
  store.migrate(docA);
  assert.equal(docA.teachers[0].permissions.canExportReports, true, 'view=true migrates export=true');
  const docB = seed.buildSeed();
  docB.teachers[0].permissions = { canViewReports: false };
  store.migrate(docB);
  assert.equal(docB.teachers[0].permissions.canExportReports, false, 'view=false migrates export=false');
  assert.equal(docB.teachers[0].mustChangePassword, false, 'existing teachers are NOT force-flagged');

  /* New teacher: export toggle defaults false; mustChangePassword set */
  const mk = await req('POST', '/api/teachers', { ...ADM, body: { name: 'Flag Teacher', teacherId: 'T-401', email: 'teacher@example.com', department: SCOPE.department, shift: 'Evening', password: 'Teach#401' } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  assert.equal(mk.json.teacher.permissions.canExportReports, false, 'new teacher export toggle defaults false');
  assert.equal(mk.json.teacher.mustChangePassword, true, 'create sets mustChangePassword');
  const login = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-401', email: 'teacher@example.com', password: 'Teach#401' } });
  assert.equal(login.status, 200);
  assert.equal(login.json.teacher.mustChangePassword, true, 'login payload carries the flag');
  const t401 = login.json.token;
  // Guard: everything except change-password / logout / bootstrap is 403
  const blocked = await req('GET', '/api/leaves', { token: t401 });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.mustChangePassword, true);
  assert.equal((await req('GET', '/api/bootstrap', { token: t401 })).status, 200, 'bootstrap stays reachable');
  const changed = await req('POST', '/api/auth/change-password', { token: t401, body: { currentPassword: 'Teach#401', newPassword: 'Teach#401-new' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  assert.equal((await req('GET', '/api/leaves', { token: t401 })).status, 200, 'guard clears after the password change');
  // Export gate: canViewReports on (default) but canExportReports off -> 403
  const prev = await req('GET', '/api/exports/preview?type=summary', { token: t401 });
  assert.equal(prev.status, 403);
  assert.match(prev.json.error, /Exporting reports is disabled/);
  assert.equal((await req('PUT', '/api/teachers/T-401', { ...ADM, body: { permissions: { canExportReports: true } } })).status, 200);
  assert.equal((await req('GET', '/api/exports/preview?type=summary', { token: t401 })).status, 200, 'export allowed once the toggle is on');
  /* Admin reset sets the flag again */
  assert.equal((await req('POST', '/api/teachers/T-101/reset-password', { ...ADM, body: { password: 'Reset#101' } })).status, 200);
  const relogin = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Reset#101' } });
  assert.equal(relogin.json.teacher.mustChangePassword, true, 'Admin reset sets mustChangePassword');
  await resetAll();
});

test('phase7 holidays: generation skip + auto-cancel + totals unchanged', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const entry = await req('POST', '/api/timetable', { ...ADM, body: TT_BASE() });
  assert.equal(entry.status, 200, JSON.stringify(entry.json));
  const totalsBefore = (await req('GET', '/api/reports/query', ADM)).json.totals;
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-101', ADM);
  const future = mine.json.lectures.filter((l) => l.status === 'Scheduled' && l.date > p4today());
  assert.ok(future.length > 0);
  const D = future[future.length - 1].date;
  const hol = await req('POST', '/api/holidays', { ...ADM, body: { date: D, name: 'Phase 7 Test Holiday' } });
  assert.equal(hol.status, 200, JSON.stringify(hol.json));
  assert.ok(hol.json.autoCancelled >= 1, 'untouched Scheduled lectures on the holiday were auto-cancelled');
  const after = await req('GET', `/api/lectures/mine?all=1&status=Cancelled&teacherId=T-101`, ADM);
  assert.ok(after.json.lectures.some((l) => l.date === D && l.cancelReason === 'Holiday'), 'auto-cancelled lecture carries the Holiday reason');
  const totalsAfter = (await req('GET', '/api/reports/query', ADM)).json.totals;
  assert.deepEqual(totalsAfter, totalsBefore, 'attendance totals unchanged by the holiday auto-cancel');
  const dup = await req('POST', '/api/holidays', { ...ADM, body: { date: D, name: 'Duplicate Holiday' } });
  assert.equal(dup.status, 409, 'duplicate active holiday date refused');
  assert.equal((await req('POST', '/api/holidays', { ...ADM, body: { date: 'not-a-date', name: 'X' } })).status, 400);
  // Generation skips the holiday date for a fresh entry spanning it
  const dayName = new Date(`${D}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const e2 = await req('POST', '/api/timetable', {
    ...ADM,
    body: { ...TT_BASE(), subject: 'Database Systems', day: dayName, startTime: '12:00', endTime: '13:00', room: 'Lab 9', effectiveFrom: D, effectiveTo: p4plus(40) },
  });
  assert.equal(e2.status, 200, JSON.stringify(e2.json));
  assert.ok(e2.json.generation.skippedHolidays >= 1, 'generation reported the skipped holiday');
  const mine2 = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&teacherId=T-101', ADM);
  assert.ok(!mine2.json.lectures.some((l) => l.date === D && l.subject === 'Database Systems'), 'no lecture was generated on the holiday');
  // Teachers see active holidays; students cannot read the list
  const tList = await req('GET', '/api/holidays', { token: tokens.t101 });
  assert.equal(tList.status, 200);
  assert.ok(tList.json.holidays.some((h) => h.date === D));
  assert.equal((await req('GET', '/api/holidays', { token: tokens.student })).status, 403);
  const audit = await req('GET', '/api/audit', ADM);
  assert.ok(audit.json.audit.some((a) => a.type === 'holiday-create'), 'holiday-create audited');
  assert.ok(audit.json.audit.some((a) => a.type === 'lecture-cancel' && a.reason === 'Holiday'), 'auto-cancels audited as lecture-cancel/Holiday');
  await resetAll();
});

test('phase7 room conflict: same room + day + overlapping time is a 409 naming the entry', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const e1 = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), day: 'Monday', startTime: '09:00', endTime: '10:00', room: 'Room X' } });
  assert.equal(e1.status, 200, JSON.stringify(e1.json));
  const clash = await req('POST', '/api/timetable', {
    ...ADM,
    body: {
      department: 'Computer Science', programme: 'BS-CS', session: '2022-2026', semester: '7th', shift: 'Morning',
      subject: 'Data Structures', teacherId: 'T-102', email: 'teacher@example.com', day: 'Monday', startTime: '09:30', endTime: '10:30', room: 'Room X',
      effectiveFrom: p4today(), effectiveTo: p4plus(20),
    },
  });
  assert.equal(clash.status, 409, JSON.stringify(clash.json));
  assert.match(clash.json.error, /Room conflict/);
  assert.match(clash.json.error, /Programming Fundamentals/, 'the message names the conflicting entry');
  const okOtherRoom = await req('POST', '/api/timetable', {
    ...ADM,
    body: {
      department: 'Computer Science', programme: 'BS-CS', session: '2022-2026', semester: '7th', shift: 'Morning',
      subject: 'Data Structures', teacherId: 'T-102', email: 'teacher@example.com', day: 'Monday', startTime: '09:30', endTime: '10:30', room: 'Room Y',
      effectiveFrom: p4today(), effectiveTo: p4plus(20),
    },
  });
  assert.equal(okOtherRoom.status, 200, 'a different room at the same time is fine');
  await resetAll();
});

test('phase7 semester snapshot: reports attribute rows to the LECTURE semester after promotion', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const stu = await req('POST', '/api/students', {
    ...ADM,
    body: { name: 'Semester Probe', collegeRoll: '249101', gcRoll: '129101', phone: '0300-0001101', email: 's249101@example.com', ...SCOPE, program: 'BS-IT', semester: '3rd' },
  });
  assert.equal(stu.status, 200, JSON.stringify(stu.json));
  const sid = stu.json.student.id;
  const entry = await req('POST', '/api/timetable', {
    ...ADM,
    body: { ...TT_BASE(), semester: '3rd', effectiveFrom: p4today(), effectiveTo: p4today() },
  });
  assert.equal(entry.status, 200, JSON.stringify(entry.json));
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-101', ADM);
  const lec = mine.json.lectures.find((l) => l.semester === '3rd' && l.date === p4today());
  assert.ok(lec, 'the 3rd-semester lecture was generated');
  assert.equal((await req('POST', `/api/lectures/${lec.id}/open`, ADM)).status, 200);
  const mark = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { lectureId: lec.id, studentId: sid, status: 'Present' } });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  // Promote the student (edit) to 4th — the lecture's row must stay 3rd
  const edit = await req('PUT', `/api/students/${sid}`, { ...ADM, body: { semester: '4th' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  const q = await req('GET', '/api/reports/query?collegeRoll=249101', ADM);
  const sem3 = (q.json.semesterWise || []).find((x) => x.semester === '3rd');
  assert.ok(sem3, 'semesterWise carries a 3rd-semester aggregate');
  assert.equal(sem3.eligible, 1, 'the row is attributed to the lecture semester (3rd), not the student\u2019s new one');
  const filtered = await req('GET', '/api/reports/query?collegeRoll=249101&semester=3rd', ADM);
  assert.equal(filtered.json.lectures.length, 1);
  assert.equal(filtered.json.lectures[0].lectureId, lec.id);
  const filteredOut = await req('GET', '/api/reports/query?collegeRoll=249101&semester=3rd&status=Absent', ADM);
  assert.equal(filteredOut.json.lectures.length, 0);
  await resetAll();
});

test('phase7 method: scan/mark records carry method + markedAt; legacy records read Unknown', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const mkStu = async (roll, gc) => {
    const r = await req('POST', '/api/students', { ...ADM, body: { name: `Method ${roll}`, collegeRoll: roll, gcRoll: gc, phone: '0300-0001200', email: `s${roll}@example.com`, ...SCOPE, program: 'BS-IT', semester: '7th' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.student;
  };
  const a = await mkStu('249201', '129201');
  const b = await mkStu('249202', '129202');
  const c = await mkStu('249203', '129203');
  const date = '2026-05-05';
  const manual = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, studentId: a.id, status: 'Present' } });
  assert.equal(manual.status, 200, JSON.stringify(manual.json));
  assert.equal(manual.json.record.method, 'Manual');
  assert.ok(manual.json.record.markedAt, 'manual mark carries markedAt');
  const scan = await req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, roll: b.qrPayload } });
  assert.equal(scan.status, 200, JSON.stringify(scan.json));
  assert.equal(scan.json.record.method, 'QR', 'a plain scan is method QR');
  const photo = await req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, roll: c.qrPayload, method: 'Photo' } });
  assert.equal(photo.status, 200, JSON.stringify(photo.json));
  assert.equal(photo.json.record.method, 'Photo', 'a client-declared photo scan is method Photo');
  // Detailed report rows carry method + markedAt too
  const q = await req('GET', `/api/reports/query?collegeRoll=249202&from=${date}&to=${date}`, ADM);
  assert.equal(q.json.lectures.length, 1);
  assert.equal(q.json.lectures[0].method, 'QR');
  assert.ok(q.json.lectures[0].markedAt);
  // Legacy record (no method/markedAt in storage) reads Unknown/null and is NOT rewritten
  const records = require('../src/records');
  const closedMine = await req('GET', '/api/lectures/mine?all=1&status=Closed&teacherId=T-101', ADM);
  const seedLec = closedMine.json.lectures.find((l) => l.department === SCOPE.department && l.session === SCOPE.session && l.shift === SCOPE.shift);
  await records.insertAttendance({ id: 'ATT-LEGACY-P7', lectureId: seedLec.id, studentId: a.id, status: 'Present' });
  const listed = (await records.attendanceForStudent(a.id)).find((x) => x.id === 'ATT-LEGACY-P7');
  assert.equal(listed.method, 'Unknown', 'missing method reads as Unknown');
  assert.equal(listed.markedAt, null, 'missing markedAt reads as null');
  const raw = (await records._docBackend.list('attendance')).find((x) => x.id === 'ATT-LEGACY-P7');
  assert.equal(raw.method, undefined, 'the stored legacy record was not rewritten');
  await resetAll();
});

test('phase7 exports: all nine types preview; unknown type still 400', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  for (const type of ['daily', 'detailed', 'summary', 'subjectwise', 'departmentwise', 'teacherwise', 'monthly', 'semester', 'defaulters']) {
    const p = await req('GET', `/api/exports/preview?type=${type}`, ADM);
    assert.equal(p.status, 200, `preview ${type}: ${JSON.stringify(p.json)}`);
    assert.equal(typeof p.json.count, 'number');
    assert.ok(Array.isArray(p.json.headers) && p.json.headers.length > 0);
  }
  const sem = await req('GET', '/api/exports/preview?type=semester', ADM);
  assert.ok(sem.json.count >= 1, 'semester export has rows from the seed data');
  const dl = await req('GET', '/api/exports/download?type=subjectwise&format=csv', ADM);
  assert.equal(dl.status, 200);
  assert.ok(dl.text.includes('Subject'), 'subjectwise CSV downloads with its headers');
  assert.equal((await req('GET', '/api/exports/preview?type=bogus', ADM)).status, 400, 'unknown type still 400');
  await resetAll();
});

test('phase7 rename cascade: subject rename moves lectures; totals unchanged; counts reported', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const totalsBefore = (await req('GET', '/api/reports/query', ADM)).json.totals;
  const acad = await req('GET', '/api/academic', ADM);
  const subj = acad.json.subjects.find((s) => s.name === 'Web Development');
  const deps = await req('GET', `/api/academic/subjects/${subj.id}/dependencies`, ADM);
  assert.equal(deps.status, 200, 'dependencies endpoint answers');
  assert.equal(deps.json.name, 'Web Development');
  assert.ok(deps.json.dependencies.lectures > 0, 'dependency counts include lectures');
  assert.equal((await req('GET', '/api/academic/subjects/SUB-9999/dependencies', ADM)).status, 404);
  const ren = await req('PUT', `/api/academic/subjects/${subj.id}`, { ...ADM, body: { name: 'Web Development Advanced' } });
  assert.equal(ren.status, 200, JSON.stringify(ren.json));
  assert.ok(ren.json.cascade, 'rename response carries cascade counts');
  assert.equal(ren.json.cascade.lectures, deps.json.dependencies.lectures, 'every lecture carrying the old name moved');
  const q = await req('GET', '/api/reports/query?subject=Web%20Development%20Advanced', ADM);
  assert.ok(q.json.lectures.length > 0, 'reports join on the new name');
  const totalsAfter = (await req('GET', '/api/reports/query', ADM)).json.totals;
  assert.deepEqual(totalsAfter, totalsBefore, 'attendance totals are unaffected by a rename');
  const audit = await req('GET', '/api/audit', ADM);
  assert.ok(audit.json.audit.some((a) => a.type === 'academic-rename'), 'academic-rename audited');
  await resetAll();
});

test('phase7 leave withdraw: own Pending only; overlap freed; staff notified + audited', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const other = await loginStudent('232839', '113537');
  const applied = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2027-02-01', toDate: '2027-02-02', leaveType: 'Casual Leave', reason: 'Family Function' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  const leaveId = applied.json.leave.id;
  assert.equal(applied.json.leave.decisionReason, '', 'student leave payload carries decisionReason');
  assert.ok(Array.isArray(applied.json.leave.decisionHistory), 'student leave payload carries decisionHistory');
  const notOwn = await req('POST', `/api/leaves/${leaveId}/withdraw`, { token: other.token, body: {} });
  assert.equal(notOwn.status, 404, 'another student cannot withdraw (or even see) the leave');
  assert.equal((await req('POST', `/api/leaves/${leaveId}/withdraw`, { ...ADM, body: {} })).status, 403, 'staff cannot withdraw a student leave');
  const wd = await req('POST', `/api/leaves/${leaveId}/withdraw`, { token: tokens.student, body: {} });
  assert.equal(wd.status, 200, JSON.stringify(wd.json));
  assert.equal(wd.json.leave.status, 'Withdrawn');
  assert.ok(wd.json.leave.withdrawnAt);
  assert.equal((await req('POST', `/api/leaves/${leaveId}/withdraw`, { token: tokens.student, body: {} })).status, 409, 'a withdrawn leave cannot be withdrawn again');
  const reapplied = await req('POST', '/api/leaves', {
    token: tokens.student,
    body: { fromDate: '2027-02-01', toDate: '2027-02-02', leaveType: 'Casual Leave', reason: 'Family Function' },
  });
  assert.equal(reapplied.status, 200, 'the withdrawn application no longer blocks the same dates');
  const audit = await req('GET', '/api/audit', ADM);
  assert.ok(audit.json.audit.some((a) => a.type === 'leave-withdraw' && a.leaveId === leaveId), 'leave-withdraw audited');
  const notifs = await req('GET', '/api/notifications?limit=100', ADM);
  assert.ok(notifs.json.notifications.some((n) => n.type === 'leave-withdrawn'), 'Admin was notified of the withdrawal');
  await resetAll();
});

test('phase7 filters: leaves/students/audit/lectures/summary + phase6 grid filter params', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  // Leaves: status filter
  const pending = await req('GET', '/api/leaves?status=Pending', ADM);
  assert.ok(pending.json.leaves.length >= 1);
  assert.ok(pending.json.leaves.every((l) => l.status === 'Pending'));
  const approved = await req('GET', '/api/leaves?status=Approved', ADM);
  assert.ok(approved.json.leaves.every((l) => l.status === 'Approved'));
  // Students endpoint: search + department + status; teacher view is gcRoll-free
  const found = await req('GET', '/api/students?search=Abdullah&department=Information%20Technology', ADM);
  assert.ok(found.json.students.some((s) => s.id === 'ST-1'));
  const tFound = await req('GET', '/api/students?department=Information%20Technology', { token: tokens.t101 });
  assert.equal(tFound.status, 200);
  assert.ok(tFound.json.students.length > 0);
  assert.ok(tFound.json.students.every((s) => s.gcRoll === undefined), 'teacher student list strips GC Rolls');
  const inactive = await req('GET', '/api/students?status=inactive', ADM);
  assert.ok(inactive.json.students.every((s) => s.active === false));
  assert.equal((await req('GET', '/api/students', { token: tokens.student })).status, 403, 'students cannot list students');
  // Audit: actor filter + limit/offset + total
  const byActor = await req('GET', '/api/audit?actor=admin&limit=5', ADM);
  assert.equal(byActor.status, 200);
  assert.ok(byActor.json.audit.length <= 5);
  assert.ok(typeof byActor.json.total === 'number' && byActor.json.total >= byActor.json.audit.length);
  assert.ok(byActor.json.audit.every((e) => e.actorId === 'admin' || /admin/i.test(e.actorName || '')), 'actor filter matches id or name');
  // Lectures mine: date filter
  const todayLecs = await req('GET', `/api/lectures/mine?date=${p4today()}&all=1&status=Scheduled,Open,Closed,Cancelled`, ADM);
  assert.ok(todayLecs.json.lectures.every((l) => l.date === p4today()));
  // Summary: threshold present + history subject filter applies to history only
  const sum = await req('GET', `/api/student/ST-1/summary?subject=${encodeURIComponent('Database Systems')}`, ADM);
  assert.equal(sum.status, 200);
  assert.equal(sum.json.threshold, 75, 'summary carries the configured threshold');
  assert.ok(sum.json.history.every((h) => h.subject === 'Database Systems'), 'history filtered by subject');
  assert.ok(sum.json.subjects.length > 1, 'subjectWise is NOT filtered by the history filter');
  // Phase 6 add-ons coverage (S4): timetable GET filter params beyond teacherId
  const entry = await req('POST', '/api/timetable', { ...ADM, body: TT_BASE() });
  assert.equal(entry.status, 200, JSON.stringify(entry.json));
  for (const [param, value] of [['department', SCOPE.department], ['session', SCOPE.session], ['shift', SCOPE.shift], ['semester', '7th'], ['programme', 'BS-IT']]) {
    const g = await req('GET', `/api/timetable?${param}=${encodeURIComponent(value)}`, ADM);
    assert.ok(g.json.timetable.some((e) => e.id === entry.json.entry.id), `timetable filter ${param} finds the entry`);
    const none = await req('GET', `/api/timetable?${param}=NoSuchValue`, ADM);
    assert.equal(none.json.timetable.length, 0, `timetable filter ${param} excludes non-matches`);
  }
  await resetAll();
});

test('phase7 enrollment + card history: register, edit, promotion, reissue reason', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const mk = async (roll, over = {}) => {
    const r = await req('POST', '/api/students', { ...ADM, body: { name: `History ${roll}`, collegeRoll: roll, gcRoll: `13${roll}`, phone: '0300-0001300', email: `s${roll}@example.com`, ...SCOPE, program: 'BS-IT', semester: '7th', ...over } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.student;
  };
  const s1 = await mk('249301');
  assert.equal(s1.enrollmentHistory.length, 1);
  assert.equal(s1.enrollmentHistory[0].source, 'register');
  assert.equal(s1.enrollmentHistory[0].from, null);
  assert.equal(s1.cardHistory.length, 1);
  assert.deepEqual([s1.cardHistory[0].kind, s1.cardHistory[0].version, s1.cardHistory[0].reason], ['issue', 1, 'Initial issue']);
  // Edit moving a scope field appends an 'edit' entry
  const edited = await req('PUT', `/api/students/${s1.id}`, { ...ADM, body: { shift: 'Morning' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.student.enrollmentHistory.length, 2);
  const editEntry = edited.json.student.enrollmentHistory[1];
  assert.equal(editEntry.source, 'edit');
  assert.equal(editEntry.from.shift, 'Evening');
  assert.equal(editEntry.to.shift, 'Morning');
  // Reissue with a supplied reason lands in the card history
  const re = await req('POST', `/api/students/${s1.id}/reissue-card`, { ...ADM, body: { reason: 'Lost card' } });
  assert.equal(re.status, 200);
  const lastCard = re.json.student.cardHistory[re.json.student.cardHistory.length - 1];
  assert.equal(lastCard.kind, 'reissue');
  assert.equal(lastCard.version, 2);
  assert.equal(lastCard.reason, 'Lost card');
  // Promotion appends a 'promotion' entry per promoted student
  const p1 = await mk('249302', { shift: 'Morning', semester: '1st' });
  const promo = await req('POST', '/api/classes/promote-semester', { ...ADM, body: { department: SCOPE.department, programme: 'BS-IT', session: SCOPE.session, shift: 'Morning', fromSemester: '1st' } });
  assert.equal(promo.status, 200, JSON.stringify(promo.json));
  assert.ok(promo.json.promotedCount >= 1);
  const after = await req('GET', '/api/students?search=249302', ADM);
  const p1After = after.json.students.find((s) => s.id === p1.id);
  const promoEntry = p1After.enrollmentHistory[p1After.enrollmentHistory.length - 1];
  assert.equal(promoEntry.source, 'promotion');
  assert.equal(promoEntry.from.semester, '1st');
  assert.equal(promoEntry.to.semester, '2nd');
  await resetAll();
});

test('phase7 timezone: the server "today" is the Asia/Karachi calendar date', async () => {
  const expected = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  assert.equal(app.todayStr(), expected, 'todayStr() is the Karachi date, not the UTC date');
  assert.match(app.todayStr(), /^\d{4}-\d{2}-\d{2}$/);
  const health = await req('GET', '/api/health');
  assert.equal(health.json.date, expected, 'health reports the Karachi date');
});

test('phase7 cascade strict + relationships: complete seeding, unassigned programmes unusable, references must resolve', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const stu = (over) => { const v = {
    name: 'Strict Probe', collegeRoll: '239971', gcRoll: '119971', phone: '0300-0000071',
    department: 'Commerce', program: 'ADP Commerce', semester: '2nd', session: SCOPE.session, shift: SCOPE.shift, ...over,
  }; v.email = `s${v.collegeRoll}@example.com`; return v; };

  /* --- Complete seeding: ZERO programmes without a department --- */
  const acad = await req('GET', '/api/academic', ADM);
  assert.equal(acad.status, 200);
  const deptNames = acad.json.departments.map((d) => d.name);
  assert.ok(deptNames.includes('Commerce'), 'a Commerce department exists (created by the strict seeding)');
  const progs = Object.fromEntries(acad.json.programmes.map((p) => [p.name, p.department]));
  for (const p of acad.json.programmes) {
    assert.ok(p.department, `programme ${p.name} has a department assigned — zero unassigned programmes`);
    assert.ok(deptNames.includes(p.department), `programme ${p.name} points at a real department record (${p.department})`);
  }
  assert.equal(progs['ADP Commerce'], 'Commerce');
  assert.equal(progs['BBA'], 'Commerce');
  assert.equal(progs['BS-IT'], 'Information Technology');
  assert.equal(progs['BS-CS'], 'Computer Science');

  /* --- ADP Commerce is a Commerce programme ONLY --- */
  const wrongDept = await req('POST', '/api/students', { ...ADM, body: stu({ department: 'Software Engineering' }) });
  assert.equal(wrongDept.status, 400, JSON.stringify(wrongDept.json));
  assert.match(wrongDept.json.error, /belongs to the Commerce department/);
  const rightDept = await req('POST', '/api/students', { ...ADM, body: stu({}) });
  assert.equal(rightDept.status, 200, JSON.stringify(rightDept.json));

  /* --- An unassigned programme can be RECORDED but never USED --- */
  const unassigned = await req('POST', '/api/academic/programmes', { ...ADM, body: { name: 'BS Unassigned Probe', department: '' } });
  assert.equal(unassigned.status, 200, JSON.stringify(unassigned.json));
  assert.equal(unassigned.json.record.department, null, 'Academic Structure may hold the unassigned state');
  const useUnassigned = await req('POST', '/api/students', { ...ADM, body: stu({ collegeRoll: '239972', gcRoll: '119972', department: 'Commerce', program: 'BS Unassigned Probe' }) });
  assert.equal(useUnassigned.status, 400, JSON.stringify(useUnassigned.json));
  assert.match(useUnassigned.json.error, /has no department assigned/);

  /* --- S26: references must resolve to real records on write --- */
  const ghostDept = await req('POST', '/api/academic/programmes', { ...ADM, body: { name: 'BS Ghost Probe', department: 'Nowhere' } });
  assert.equal(ghostDept.status, 400, 'a programme cannot point at a department that does not exist');
  assert.match(ghostDept.json.error, /not an existing active department/);
  const ghostSubjectProg = await req('POST', '/api/academic/subjects', { ...ADM, body: { name: 'Ref Probe Subject', department: 'Information Technology', programme: 'BS-Nope' } });
  assert.equal(ghostSubjectProg.status, 400, 'a subject cannot point at a programme that does not exist');
  assert.match(ghostSubjectProg.json.error, /does not exist/);
  const ghostSession = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), session: '1999-2003' } });
  assert.equal(ghostSession.status, 400, JSON.stringify(ghostSession.json));
  assert.match(ghostSession.json.error, /not an existing active session/);
  const ghostAssign = await req('POST', '/api/teachers', { ...ADM, body: { name: 'Ghost Assign', teacherId: 'T-399', email: 'teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Ghost#399', assignments: [{ department: 'No Such Department', session: '2023-2027', shift: 'Evening', subjects: [] }] } });
  assert.equal(ghostAssign.status, 400, 'an assignment cannot name a department that does not exist');
  assert.match(ghostAssign.json.error, /does not exist/);

  /* --- A deactivated parent cannot receive new children --- */
  const tempDept = await req('POST', '/api/academic/departments', { ...ADM, body: { name: 'Temp Dept Probe' } });
  assert.equal(tempDept.status, 200, JSON.stringify(tempDept.json));
  const tempProg = await req('POST', '/api/academic/programmes', { ...ADM, body: { name: 'BS Temp Probe', department: 'Temp Dept Probe' } });
  assert.equal(tempProg.status, 200, JSON.stringify(tempProg.json));
  const deactivate = await req('POST', `/api/academic/departments/${tempDept.json.record.id}/deactivate`, { ...ADM, body: { force: true, reason: 'test' } });
  assert.equal(deactivate.status, 200, JSON.stringify(deactivate.json));
  const childOfInactive = await req('POST', '/api/students', { ...ADM, body: stu({ collegeRoll: '239973', gcRoll: '119973', department: 'Temp Dept Probe', program: 'BS Temp Probe' }) });
  assert.equal(childOfInactive.status, 400, 'a student cannot be saved under a deactivated department');
  assert.match(childOfInactive.json.error, /not an existing active department/);
  await resetAll();
});

test('phase7 student profile: phone self-edit validated + audited; staff refused; academic fields untouched', async () => {
  await resetAll();
  const stuLogin = await loginStudent('232838', '113536');
  const STU = { token: stuLogin.token };
  const before = (await req('GET', '/api/bootstrap', STU)).json.students[0];
  const upd = await req('PUT', '/api/student/profile', { ...STU, body: { phone: '0300-7771234' } });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal(upd.json.student.phone, '0300-7771234');
  assert.equal(upd.json.student.program, before.program, 'academic fields are read-only for students — programme unchanged');
  assert.equal(upd.json.student.department, before.department);
  const bad = await req('PUT', '/api/student/profile', { ...STU, body: { phone: 'abc' } });
  assert.equal(bad.status, 400, 'an invalid phone is refused');
  const empty = await req('PUT', '/api/student/profile', { ...STU, body: { phone: '  ' } });
  assert.equal(empty.status, 400);
  const staffTry = await req('PUT', '/api/student/profile', { token: tokens.t101, body: { phone: '0300-0000000' } });
  assert.equal(staffTry.status, 403, 'a teacher cannot use the student profile endpoint');
  const audit = await req('GET', '/api/audit?type=student-profile-update', { token: tokens.admin });
  assert.ok(audit.json.audit.some((a) => a.type === 'student-profile-update' && a.changes && a.changes[0].to === '0300-7771234'), 'the phone change is audited with from/to');
  const after = (await req('GET', '/api/bootstrap', STU)).json.students[0];
  assert.equal(after.phone, '0300-7771234', 'the new phone persists');
  await resetAll();
});

/* ---------------------------------------------------------- Phase 8 */
/* WhatsApp attendance-shortage alerts: TWO tiers over the Phase 5
   warning (tier 1 below the threshold but above 60; tier 2 at or
   below 60), fired on tier entry + at most once per 7 days per tier,
   re-armed by recovery. The ZapClaw transport is a recording fake —
   NO real message is ever sent by this suite. */
test('phase8 whatsapp alerts: tiers, cadence, recovery, config gates, failure safety, deactivated silence', async () => {
  await resetAll();
  const calls = [];
  let failMode = false;
  app.whatsapp._setTransportForTest(async (msg) => {
    if (failMode) throw new Error('ZapClaw send failed: HTTP 500 — template missing (code 999)');
    calls.push(msg);
    return { delivered: true };
  });
  /* Test students live in a FRESH scope (IT / 2024-2028 / Morning —
     no seed students, hence no seed lectures), so their percentages
     are exactly the marks this test makes. A dedicated teacher holds
     that scope; he is created by the Admin and clears his forced
     first-login password change before marking. */
  const FSCOPE = { department: 'Information Technology', session: '2024-2028', shift: 'Morning' };
  let t901 = null;
  const register = async (roll, gc, phone) => {
    const reg = await req('POST', '/api/students', {
      token: t901,
      body: { name: `Student ${roll}`, collegeRoll: roll, gcRoll: gc, phone, email: `s${roll}@example.com`, ...FSCOPE, program: 'BS-IT', semester: '5th' },
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.json));
    await activateStudent(roll, gc, gc);
    const login = await loginStudent(roll, gc);
    return { id: reg.json.student.id, login };
  };
  const mark = (sid, date, status) => req('POST', '/api/attendance/mark', {
    token: t901, body: { ...FSCOPE, subject: SUBJ, date, studentId: sid, status },
  });
  const lowNotifs = (login) => req('GET', '/api/notifications', { token: login.token })
    .then((r) => r.json.notifications.filter((n) => n.type === 'low-attendance'));
  try {
    /* --- the dedicated teacher for the fresh scope ----------------- */
    const tCreate = await req('POST', '/api/teachers', {
      token: tokens.admin,
      body: {
        name: 'Phase8 Teacher', teacherId: 'T-901', email: 'phone.teacher@example.com', department: 'Information Technology', shift: 'Morning',
        password: 'Teach#901', assignments: [{ ...FSCOPE, subjects: [SUBJ] }],
      },
    });
    assert.equal(tCreate.status, 200, JSON.stringify(tCreate.json));
    t901 = await loginTeacher('T-901', 'Teach#901');
    const cpw = await req('POST', '/api/auth/change-password', {
      token: t901, body: { currentPassword: 'Teach#901', newPassword: 'Teach#901-new' },
    });
    assert.equal(cpw.status, 200, JSON.stringify(cpw.json));

    /* --- the API key is write-only -------------------------------- */
    const before = await req('GET', '/api/settings', { token: tokens.admin });
    assert.equal(before.json.whatsappAlertsEnabled, false, 'WhatsApp alerts default OFF');
    assert.equal(before.json.whatsappConfigured, false, 'no key saved initially');
    const cfg = await req('POST', '/api/settings', {
      token: tokens.admin,
      body: { whatsappZapclawApiKey: 'test-zapclaw-key', whatsappAlertsEnabled: true },
    });
    assert.equal(cfg.status, 200, JSON.stringify(cfg.json));
    assert.equal(cfg.json.whatsappConfigured, true);
    assert.equal(cfg.json.whatsappAlertsEnabled, true);
    assert.ok(!JSON.stringify(cfg.json).includes('test-zapclaw-key'), 'POST response must never return the key');
    const cfgGet = await req('GET', '/api/settings', { token: tokens.admin });
    assert.ok(!JSON.stringify(cfgGet.json).includes('test-zapclaw-key'), 'GET settings must never return the key');
    const cfgTeacher = await req('GET', '/api/settings', { token: tokens.t101 });
    assert.equal(cfgTeacher.status, 200);
    assert.ok(!JSON.stringify(cfgTeacher.json).includes('test-zapclaw-key'), 'teacher settings view carries no key either');
    // A teacher may not change settings at all.
    assert.equal((await req('POST', '/api/settings', { token: tokens.t101, body: { whatsappAlertsEnabled: false } })).status, 403);

    /* --- Student A: the full tier journey -------------------------- */
    const A = await register('900081', '900181', '0300-1111111');
    assert.equal((await mark(A.id, '2026-05-04', 'Present')).status, 200);
    assert.equal((await mark(A.id, '2026-05-05', 'Present')).status, 200);
    assert.equal(calls.length, 0, '100% — no alert');
    // 2P + 1A = 66.7% → tier 1 entry.
    assert.equal((await mark(A.id, '2026-05-06', 'Absent')).status, 200);
    assert.equal(calls.length, 1, 'entering tier 1 sends the shortage template once');
    assert.equal(calls[0].templateName, 'rollsync_attendance_shortage');
    assert.equal(calls[0].to, '923001111111', 'phone normalized 03… → 923…');
    assert.deepEqual(calls[0].params, ['Student 900081', '66.7', '75']);
    assert.equal(calls[0].apiKey, 'test-zapclaw-key', 'the saved key is what the transport receives');
    let notifs = await lowNotifs(A.login);
    assert.equal(notifs.length, 1, 'the in-app warning fires alongside');
    assert.equal(notifs[0].title, 'Low attendance warning');
    // 2P + 2A = 50% → tier 2 entry: the urgent template + stronger wording.
    assert.equal((await mark(A.id, '2026-05-07', 'Absent')).status, 200);
    assert.equal(calls.length, 2, 'dropping into tier 2 sends the warning template');
    assert.equal(calls[1].templateName, 'rollsync_attendance_warning');
    assert.deepEqual(calls[1].params, ['Student 900081', '50', '75']);
    notifs = await lowNotifs(A.login);
    assert.equal(notifs.length, 2);
    assert.match(notifs[0].title, /URGENT/, 'tier 2 in-app wording is stronger');
    // Staying in tier 2 within 7 days: no re-send on either channel.
    assert.equal((await mark(A.id, '2026-05-08', 'Absent')).status, 200);
    assert.equal(calls.length, 2, 'same tier within 7 days does not re-send');
    assert.equal((await lowNotifs(A.login)).length, 2);
    // Age the alert state 8 days (the suite's direct-store seam):
    // the next event in the same tier re-sends exactly once.
    const stA = store.getDB().students.find((s) => s.id === A.id);
    assert.equal(stA.attendanceAlert.tier, 2);
    stA.attendanceAlert.lastSentAt = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    assert.equal((await mark(A.id, '2026-05-11', 'Absent')).status, 200);
    assert.equal(calls.length, 3, 'after 7 days in the same tier the alert re-sends once');
    assert.equal(calls[2].templateName, 'rollsync_attendance_warning');
    assert.deepEqual(calls[2].params, ['Student 900081', '33.3', '75']);
    // Recovery: ten Presents climb 33.3% → exactly 75.0%. Passing up
    // through tier 1 sends nothing (improvement is silent), and
    // exactly-at-threshold is NOT below it (defaulter boundary).
    for (const d of ['2026-05-12', '2026-05-13', '2026-05-14', '2026-05-15', '2026-05-18', '2026-05-19', '2026-05-20', '2026-05-21', '2026-05-22', '2026-05-25']) {
      assert.equal((await mark(A.id, d, 'Present')).status, 200);
    }
    assert.equal(calls.length, 3, 'recovery sends nothing');
    const sumA = await req('GET', `/api/student/${A.id}/summary`, { token: A.login.token });
    assert.equal(sumA.json.overall.percentage, 75, 'recovered to exactly the threshold');
    // A fresh drop after recovery re-arms: 12P/17 = 70.6% → tier 1 again.
    assert.equal((await mark(A.id, '2026-05-26', 'Absent')).status, 200);
    assert.equal(calls.length, 4, 'a drop after recovery alerts again');
    assert.equal(calls[3].templateName, 'rollsync_attendance_shortage');
    assert.deepEqual(calls[3].params, ['Student 900081', '70.6', '75']);
    // The successful sends were audited (without any secret).
    const waAudit = await req('GET', '/api/audit?type=whatsapp-alert', { token: tokens.admin });
    assert.ok(waAudit.json.audit.some((a) => /sent — attendance 66\.7%/.test(a.reason || '')), 'sent alerts are audited');
    assert.ok(!JSON.stringify(waAudit.json).includes('test-zapclaw-key'), 'the audit trail never carries the key');

    /* --- Gate 1: master switch OFF → in-app only ------------------- */
    await req('POST', '/api/settings', { token: tokens.admin, body: { whatsappAlertsEnabled: false } });
    const B = await register('900082', '900182', '0300-2222222');
    assert.equal((await mark(B.id, '2026-05-04', 'Absent')).status, 200);
    assert.equal(calls.length, 4, 'switch OFF: no WhatsApp send even at 0%');
    assert.equal((await lowNotifs(B.login)).length, 1, 'switch OFF: the in-app warning still fires');

    /* --- Gate 2: switch ON but key cleared → in-app only ----------- */
    await req('POST', '/api/settings', { token: tokens.admin, body: { whatsappAlertsEnabled: true, whatsappZapclawApiKey: null } });
    const cfgCleared = await req('GET', '/api/settings', { token: tokens.admin });
    assert.equal(cfgCleared.json.whatsappConfigured, false, 'null clears the saved key');
    const C = await register('900083', '900183', '0300-3333333');
    assert.equal((await mark(C.id, '2026-05-04', 'Absent')).status, 200);
    assert.equal(calls.length, 4, 'unconfigured: no WhatsApp send');
    assert.equal((await lowNotifs(C.login)).length, 1, 'unconfigured: the in-app warning still fires');

    /* --- Send failure never breaks attendance ---------------------- */
    await req('POST', '/api/settings', { token: tokens.admin, body: { whatsappZapclawApiKey: 'test-zapclaw-key' } });
    failMode = true;
    const D = await register('900084', '900184', '0300-4444444');
    const markD = await mark(D.id, '2026-05-04', 'Absent');
    assert.equal(markD.status, 200, 'a failed WhatsApp send must not fail the marking request');
    failMode = false;
    const sumD = await req('GET', `/api/student/${D.id}/summary`, { token: D.login.token });
    assert.equal(sumD.json.overall.absent, 1, 'the attendance record itself was written');
    assert.equal(sumD.json.overall.percentage, 0);
    const failAudit = await req('GET', '/api/audit?type=whatsapp-alert', { token: tokens.admin });
    assert.ok(failAudit.json.audit.some((a) => /FAILED/.test(a.reason || '') && /900084/.test(a.reason || '')), 'the failure is audited with its reason');
    assert.equal(calls.length, 4, 'a failed send records no successful call');

    /* --- Deactivated student: no alert on later events ------------- */
    const E = await register('900085', '900185', '0300-5555555');
    assert.equal((await mark(E.id, '2026-05-29', 'Absent')).status, 200);
    assert.equal(calls.length, 5, 'student E alerted while active (tier 2 at 0%)');
    const leaveE = await req('POST', '/api/leaves', {
      token: E.login.token,
      body: { fromDate: '2026-06-01', toDate: '2026-06-02', reason: 'Personal Work', leaveType: 'Casual Leave' },
    });
    assert.equal(leaveE.status, 200, JSON.stringify(leaveE.json));
    assert.equal((await req('POST', `/api/students/${E.id}/deactivate`, { token: tokens.admin, body: {} })).status, 200);
    const stE = store.getDB().students.find((s) => s.id === E.id);
    stE.attendanceAlert.lastSentAt = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    assert.equal((await req('POST', `/api/leaves/${leaveE.json.leave.id}/decision`, { token: t901, body: { status: 'Approved' } })).status, 200);
    assert.equal(calls.length, 5, 'a deactivated student gets no WhatsApp alert');
    const notifsE = store.getDB().notifications.filter((n) => n.userId === E.id && n.type === 'low-attendance');
    assert.equal(notifsE.length, 1, 'a deactivated student gets no new in-app warning either');
  } finally {
    app.whatsapp._setTransportForTest(null);
    // Restore the shipped defaults: alerts OFF, no key.
    await req('POST', '/api/settings', { token: tokens.admin, body: { whatsappAlertsEnabled: false, whatsappZapclawApiKey: null } });
  }
  await resetAll();
});

/* ---------------------------------------------------------- phase 8 (part 2): HOD admin accounts */
test('phase8 hods: create → login → full rights; management superadmin-only; deactivation; root protection; self-service', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const loginAs = async (loginId, password) => req('POST', '/api/auth/admin-login', { body: { adminId: loginId, password } });

  /* --- creation validation + role forcing ------------------------- */
  assert.equal((await req('POST', '/api/admins', { ...ADM, body: { name: 'X', loginId: 'hod-x', email: 'hod@example.com', department: 'No Such Dept', password: 'Hod#1234' } })).status, 400, 'an unknown home department is refused');
  assert.equal((await req('POST', '/api/admins', { ...ADM, body: { name: 'X', loginId: 'hod-x', email: 'hod@example.com', department: 'Information Technology', password: 'short' } })).status, 400, 'a short password is refused');
  const created = await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Test One', loginId: 'hod-it', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234', role: 'superadmin' } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.admin.role, 'hod', 'the role is forced to hod — a create body can never mint another superadmin');
  assert.equal(created.json.admin.mustChangePassword, true, 'a created HOD must set his own password at first login');
  assert.ok(!('password' in created.json.admin) && !('resetCodeHash' in created.json.admin), 'no secret material in the create response');
  assert.equal((await req('POST', '/api/admins', { ...ADM, body: { name: 'Dup', loginId: 'hod-it', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } })).status, 400, 'a duplicate loginId is refused');

  const list = await req('GET', '/api/admins', ADM);
  assert.equal(list.status, 200);
  assert.equal(list.json.admins.length, 2, 'the list holds the root Super Admin + the new HOD');
  assert.equal(list.json.admins.find((a) => a.loginId === 'admin').role, 'superadmin');
  assert.ok(!/resetCodeHash/.test(JSON.stringify(list.json)), 'the list response carries no reset material');

  /* --- HOD login, forced-change gate, then FULL admin rights ------ */
  const hodLogin = await loginAs('hod-it', 'Hod#1234');
  assert.equal(hodLogin.status, 200, JSON.stringify(hodLogin.json));
  assert.equal(hodLogin.json.admin.role, 'hod', 'the login response carries the record role');
  const hod = { token: hodLogin.json.token };
  assert.equal((await req('GET', '/api/bootstrap', hod)).status, 200, 'bootstrap stays reachable under the forced-change gate');
  const gated = await req('GET', '/api/reports/query', hod);
  assert.equal(gated.status, 403, 'portal routes are gated until the HOD sets his own password');
  assert.equal(gated.json.mustChangePassword, true);
  assert.equal((await req('POST', '/api/auth/change-password', { ...hod, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } })).status, 200, 'the HOD clears the flag with a self-service change');
  assert.equal((await req('GET', '/api/reports/query', hod)).status, 200, 'the HOD reads college-wide reports like the Super Admin');
  const stuByHod = await req('POST', '/api/students', { ...hod, body: { name: 'HOD Made Student', collegeRoll: '900091', gcRoll: '900191', phone: '0300-6666666', email: 's900091@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' } });
  assert.equal(stuByHod.status, 200, `the HOD manages students like the Super Admin: ${JSON.stringify(stuByHod.json)}`);

  /* --- admin-account management is Super-Admin-only --------------- */
  assert.equal((await req('GET', '/api/admins', hod)).status, 403, 'an HOD cannot list admin accounts');
  assert.equal((await req('POST', '/api/admins', { ...hod, body: { name: 'Y', loginId: 'hod-y', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } })).status, 403, 'an HOD cannot create admin accounts');
  assert.equal((await req('POST', '/api/admins/hod-it/deactivate', { ...hod, body: {} })).status, 403, 'an HOD cannot deactivate even himself');
  assert.equal((await req('GET', '/api/admin-reset-requests', hod)).status, 403, 'an HOD cannot see reset requests');

  /* --- the root Super Admin can never be a target ------------------ */
  assert.equal((await req('PUT', '/api/admins/admin', { ...ADM, body: { name: 'Renamed Root' } })).status, 403, 'the root account cannot be edited');
  assert.equal((await req('POST', '/api/admins/admin/deactivate', { ...ADM, body: {} })).status, 403, 'the root account cannot be deactivated');
  assert.equal((await req('POST', '/api/admins/admin/reset-password', { ...ADM, body: { password: 'Root#9999' } })).status, 403, 'the root account cannot be reset through the HOD routes');

  /* --- edit + direct reset by the Super Admin ---------------------- */
  const edit = await req('PUT', '/api/admins/hod-it', { ...ADM, body: { department: 'Computer Science' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.admin.department, 'Computer Science');
  assert.equal((await req('POST', '/api/admins/hod-it/reset-password', { ...ADM, body: { password: 'Hod#9999' } })).status, 200);
  assert.equal((await req('GET', '/api/bootstrap', hod)).status, 401, 'a Super-Admin reset revokes the HOD sessions immediately');
  const relogin = await loginAs('hod-it', 'Hod#9999');
  assert.equal(relogin.status, 200);
  const hod2 = { token: relogin.json.token };
  assert.equal((await req('POST', '/api/auth/change-password', { ...hod2, body: { currentPassword: 'Hod#9999', newPassword: 'Hod#5678' } })).status, 200, 'the reset HOD replaces the temporary password');

  /* --- deactivation: sessions die, login refused, reactivate ------- */
  assert.equal((await req('POST', '/api/admins/hod-it/deactivate', { ...ADM, body: {} })).status, 200);
  assert.equal((await req('GET', '/api/bootstrap', hod2)).status, 401, 'deactivation revokes the HOD sessions');
  assert.equal((await loginAs('hod-it', 'Hod#5678')).status, 403, 'a deactivated HOD login is refused (correct password → deactivation notice)');
  assert.equal((await loginAs('hod-it', 'Wrong#123')).status, 401, 'a wrong password on a deactivated account stays the generic 401 — nothing is revealed');
  assert.equal((await req('POST', '/api/admins/hod-it/reactivate', { ...ADM, body: {} })).status, 200);
  assert.equal((await loginAs('hod-it', 'Hod#5678')).status, 200, 'a reactivated HOD logs in again');
  assert.equal((await loginAs('admin', 'Admin#123')).status, 200, 'the Super Admin login is unaffected throughout');

  /* --- Super Admin self-service (Addendum 2) ------------------------ */
  assert.equal((await req('POST', '/api/auth/change-password', { ...ADM, body: { currentPassword: 'Admin#123', newPassword: 'Admin#456' } })).status, 200, 'the Super Admin changes his OWN password against his admins-list record');
  assert.equal((await req('GET', '/api/bootstrap', ADM)).status, 200, 'his current session survives his own password change');
  assert.equal((await loginAs('admin', 'Admin#456')).status, 200, 'he logs in with the new password');
  assert.equal((await req('POST', '/api/auth/change-password', { ...ADM, body: { currentPassword: 'Admin#456', newPassword: 'Admin#123' } })).status, 200, 'restored for the rest of the suite');
  assert.equal((await loginAs('admin', 'Admin#123')).status, 200);

  /* --- audit trail, without secrets --------------------------------- */
  for (const type of ['admin-create', 'admin-edit', 'admin-reset', 'admin-deactivate', 'admin-reactivate']) {
    const rows = await req('GET', `/api/audit?type=${type}`, ADM);
    assert.ok(rows.json.audit.length >= 1, `the audit trail has ${type}`);
    assert.ok(rows.json.audit.every((a) => !/Hod#\d+/.test(a.reason || '')), `${type} audit entries carry no password`);
  }
  await resetAll();
});

test('phase8 admin reset flow: request → approve → redeem; reject, expiry, reuse, enumeration and rate-limit guards', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const loginAs = async (loginId, password) => req('POST', '/api/auth/admin-login', { body: { adminId: loginId, password } });
  const requestReset = (loginId) => req('POST', '/api/auth/admin-reset-request', { body: { loginId } });
  const redeem = (loginId, code, newPassword) => req('POST', '/api/auth/admin-reset-redeem', { body: { loginId, code, newPassword } });

  await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Reset', loginId: 'hod-reset', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  const l1 = await loginAs('hod-reset', 'Hod#1234');
  assert.equal(l1.status, 200, JSON.stringify(l1.json));
  const hodTok = { token: l1.json.token };
  await req('POST', '/api/auth/change-password', { ...hodTok, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } });

  /* --- generic responses: no account enumeration -------------------- */
  const g1 = await requestReset('hod-reset');
  assert.equal(g1.status, 200, JSON.stringify(g1.json));
  const g2 = await requestReset('no-such-admin');
  assert.equal(g2.status, 200);
  assert.equal(g2.json.message, g1.json.message, 'an unknown loginId gets the identical response');
  const g3 = await requestReset('admin');
  assert.equal(g3.status, 200);
  assert.equal(g3.json.message, g1.json.message, 'the root Super Admin loginId gets the identical response');
  let list = await req('GET', '/api/admin-reset-requests', ADM);
  assert.equal(list.json.requests.length, 1, 'exactly one request exists — none for the unknown ID, none for the root account (excluded by design)');
  assert.equal(list.json.requests[0].loginId, 'hod-reset');
  assert.equal(list.json.requests[0].status, 'pending');
  await requestReset('hod-reset');
  list = await req('GET', '/api/admin-reset-requests', ADM);
  assert.equal(list.json.requests.length, 1, 'a duplicate request while one is pending creates nothing new');

  /* --- only the Super Admin is notified ------------------------------ */
  const saNotifs = await req('GET', '/api/notifications', ADM);
  assert.ok(saNotifs.json.notifications.some((n) => n.type === 'admin-reset-request'), 'the Super Admin is notified in-app');
  const hodNotifs = await req('GET', '/api/notifications', hodTok);
  assert.ok(!hodNotifs.json.notifications.some((n) => n.type === 'admin-reset-request'), 'HODs never receive reset-request notifications');

  /* --- redeem before approval fails ---------------------------------- */
  assert.equal((await redeem('hod-reset', '123456', 'Hod#0000')).status, 400, 'redeem without an approved code fails — an unapproved request never resets a password');

  /* --- approval is Super-Admin-only; the code shows exactly once ----- */
  const reqId = list.json.requests[0].id;
  assert.equal((await req('POST', `/api/admin-reset-requests/${reqId}/approve`, { ...hodTok, body: {} })).status, 403, 'an HOD cannot approve reset requests');
  const appr = await req('POST', `/api/admin-reset-requests/${reqId}/approve`, { ...ADM, body: {} });
  assert.equal(appr.status, 200, JSON.stringify(appr.json));
  const code = appr.json.code;
  assert.match(code, /^\d{6}$/, 'approval returns the one-time 6-digit code once');
  assert.equal((await req('POST', `/api/admin-reset-requests/${reqId}/approve`, { ...ADM, body: {} })).status, 400, 'a decided request cannot be approved again');

  /* --- redeem: wrong code generic, right code succeeds, single use --- */
  assert.equal((await redeem('hod-reset', '000000', 'Hod#0000')).status, 401, 'a wrong code gets the generic 401');
  const okRedeem = await redeem('hod-reset', code, 'Hod#7777');
  assert.equal(okRedeem.status, 200, JSON.stringify(okRedeem.json));
  assert.equal((await req('GET', '/api/bootstrap', hodTok)).status, 401, 'redeeming revokes every existing session of that admin');
  assert.equal((await loginAs('hod-reset', 'Hod#7777')).status, 200, 'the HOD logs in with the redeemed password');
  const reuse = await redeem('hod-reset', code, 'Hod#8888');
  assert.ok(reuse.status === 400 || reuse.status === 401, 'a used code can never be redeemed twice');
  list = await req('GET', '/api/admin-reset-requests', ADM);
  assert.equal(list.json.requests.find((r) => r.id === reqId).status, 'redeemed', 'the request is marked redeemed');

  /* --- rejection closes the request and issues nothing ---------------- */
  await requestReset('hod-reset');
  list = await req('GET', '/api/admin-reset-requests', ADM);
  const pend = list.json.requests.find((r) => r.status === 'pending');
  assert.ok(pend, 'a fresh request is pending');
  assert.equal((await req('POST', `/api/admin-reset-requests/${pend.id}/reject`, { ...ADM, body: {} })).status, 200);
  assert.equal((await redeem('hod-reset', '123456', 'Hod#0000')).status, 400, 'a rejected request issues no code — redeem fails');

  /* --- expiry: an aged code is refused -------------------------------- */
  await requestReset('hod-reset');
  list = await req('GET', '/api/admin-reset-requests', ADM);
  const pend2 = list.json.requests.find((r) => r.status === 'pending');
  const appr2 = await req('POST', `/api/admin-reset-requests/${pend2.id}/approve`, { ...ADM, body: {} });
  assert.equal(appr2.status, 200, JSON.stringify(appr2.json));
  const store = require('../src/store');
  const rec = store.getDB().admins.find((a) => a.loginId === 'hod-reset');
  rec.resetCodeExpiresAt = new Date(Date.now() - 60 * 1000).toISOString();
  const expired = await redeem('hod-reset', appr2.json.code, 'Hod#0000');
  assert.equal(expired.status, 400);
  assert.match(expired.json.error, /expired/i, 'an expired code is refused as expired');

  /* --- rate limits on both public endpoints ---------------------------- */
  await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Throttle', loginId: 'hod-throttle', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  let lastReq = null;
  for (let i = 0; i < 11; i++) lastReq = await requestReset('hod-throttle');
  assert.equal(lastReq.status, 429, 'reset-request is rate-limited per account');
  let lastRedeem = null;
  for (let i = 0; i < 11; i++) lastRedeem = await redeem('hod-throttle', '123456', 'Hod#0000');
  assert.equal(lastRedeem.status, 429, 'reset-redeem is rate-limited per account');

  /* --- audit: every step recorded, no secrets anywhere ------------------ */
  for (const type of ['admin-reset-request', 'admin-reset-approved', 'admin-reset-rejected', 'admin-reset-redeemed']) {
    const rows = await req('GET', `/api/audit?type=${type}`, ADM);
    assert.ok(rows.json.audit.length >= 1, `the audit trail has ${type}`);
  }
  const allAudit = await req('GET', '/api/audit?limit=1000', ADM);
  assert.ok(allAudit.json.audit.every((a) => !(a.reason || '').includes(code) && !/Hod#\d+/.test(a.reason || '')), 'no reset code or password appears anywhere in the audit trail');
  await resetAll();
});

/* ------------------------- Phase 9A: Final Audit fixes -------------- */
test('phase9a subjects admin-only + leave rejection remarks mandatory', async () => {
  await resetAll();
  // Subject creation: teacher refused on the Register path, admin allowed.
  const tSub = await req('POST', '/api/subjects', { token: tokens.t101, body: { name: 'Teacher Made Subject', department: 'Information Technology' } });
  assert.equal(tSub.status, 403, 'teacher subject-create must be refused (Phase 9A)');
  const aSub = await req('POST', '/api/subjects', { token: tokens.admin, body: { name: 'Admin Made Subject', department: 'Information Technology' } });
  assert.equal(aSub.status, 200, JSON.stringify(aSub.json));
  // Student cannot create subjects either.
  assert.equal((await req('POST', '/api/subjects', { token: tokens.student, body: { name: 'Student Subject', department: 'Information Technology' } })).status, 403);

  // Leave rejection without remarks → 400 and the leave stays Pending;
  // with remarks → 200. Approval without remarks stays allowed.
  const lv = await req('POST', '/api/leaves', { token: tokens.student, body: { fromDate: '2026-07-01', toDate: '2026-07-01', reason: 'Personal Work', leaveType: 'Casual Leave' } });
  assert.equal(lv.status, 200, JSON.stringify(lv.json));
  const noRemarks = await req('POST', `/api/leaves/${lv.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Rejected' } });
  assert.equal(noRemarks.status, 400, 'rejection without remarks must be refused');
  assert.match(noRemarks.json.error, /remarks are required/i);
  const blankRemarks = await req('POST', `/api/leaves/${lv.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Rejected', reason: '   ' } });
  assert.equal(blankRemarks.status, 400, 'whitespace-only remarks must be refused');
  const withRemarks = await req('POST', `/api/leaves/${lv.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Rejected', reason: 'Exam week — attendance is compulsory' } });
  assert.equal(withRemarks.status, 200, JSON.stringify(withRemarks.json));
  assert.equal(withRemarks.json.leave.decisionReason, 'Exam week — attendance is compulsory');
  const lv2 = await req('POST', '/api/leaves', { token: tokens.student, body: { fromDate: '2026-07-06', toDate: '2026-07-06', reason: 'Personal Work', leaveType: 'Casual Leave' } });
  assert.equal(lv2.status, 200, JSON.stringify(lv2.json));
  assert.equal((await req('POST', `/api/leaves/${lv2.json.leave.id}/decision`, { token: tokens.t101, body: { status: 'Approved' } })).status, 200, 'approval remarks stay optional');
  await resetAll();
});

test('phase9a staff idle timeout: admin/teacher sessions idle over 12h are refused', async () => {
  const sessions = require('../src/sessions');
  const fakeSessions = makeFakeSessionBackend();
  sessions._setBackendForTest(fakeSessions);
  try {
    // Teacher: fresh works, 13 idle hours → 401, fresh login works.
    const tLogin = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } });
    assert.equal(tLogin.status, 200);
    assert.equal((await req('GET', '/api/bootstrap', { token: tLogin.json.token })).status, 200, 'fresh teacher session works');
    fakeSessions.cell.docs.get(sessionKey(tLogin.json.token)).lastSeenAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
    assert.equal((await req('GET', '/api/bootstrap', { token: tLogin.json.token })).status, 401, 'teacher idle beyond 12h must be refused (Phase 9A)');
    // Admin: 11 idle hours still works (and activity refreshes lastSeenAt).
    const aLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
    assert.equal(aLogin.status, 200);
    const aDoc = fakeSessions.cell.docs.get(sessionKey(aLogin.json.token));
    aDoc.lastSeenAt = new Date(Date.now() - 11 * 60 * 60 * 1000).toISOString();
    assert.equal((await req('GET', '/api/bootstrap', { token: aLogin.json.token })).status, 200, 'admin idle 11h is inside the limit');
    assert.ok(Date.now() - new Date(aDoc.lastSeenAt).getTime() < 60 * 1000, 'activity must refresh lastSeenAt');
    aDoc.lastSeenAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
    assert.equal((await req('GET', '/api/bootstrap', { token: aLogin.json.token })).status, 401, 'admin idle beyond 12h must be refused (Phase 9A)');
    const fresh = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
    assert.equal(fresh.status, 200);
    assert.equal((await req('GET', '/api/bootstrap', { token: fresh.json.token })).status, 200);
  } finally {
    sessions._setBackendForTest(null);
    await resetAll();
  }
});

test('phase9a audit export: admin CSV with filters + guard; teacher/student refused; export audited', async () => {
  await resetAll();
  // Teacher and student cannot export.
  assert.equal((await req('GET', '/api/audit/export', { token: tokens.t101 })).status, 403, 'teacher audit export refused');
  assert.equal((await req('GET', '/api/audit/export', { token: tokens.student })).status, 403, 'student audit export refused');
  // Admin export: CSV with BOM, header row, and its own audit entry inside.
  const exp = await req('GET', '/api/audit/export', { token: tokens.admin });
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-type') || '', /text\/csv/);
  assert.match(exp.headers.get('content-disposition') || '', /rollsync-audit-log-.*\.csv/);
  // fetch().text() strips a BOM, so check the raw bytes directly.
  const raw = await fetch(`${base}/api/audit/export`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  const bytes = Buffer.from(await raw.arrayBuffer());
  assert.ok(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF, 'CSV carries the UTF-8 BOM');
  assert.match(exp.text, /ID,When \(UTC\),Type,Actor Role/);
  assert.match(exp.text, /audit-export/, 'the export entry itself is in the exported file');
  // The export is in the audit trail.
  const trail = await req('GET', '/api/audit?type=audit-export', { token: tokens.admin });
  assert.ok(trail.json.audit.length >= 1, 'export is audit-logged');
  // Filters apply: a type filter yields only that type's rows.
  const filtered = await req('GET', '/api/audit/export?type=login-success', { token: tokens.admin });
  assert.equal(filtered.status, 200);
  const dataLines = filtered.text.split('\r\n').slice(1).filter(Boolean);
  assert.ok(dataLines.length >= 1, 'filtered export has rows');
  assert.ok(dataLines.every((l) => l.includes(',login-success,')), 'every exported row matches the type filter');
  await resetAll();
});

test('phase9a backup status: failure notifies admins + shows in storage; success clears error', async () => {
  await resetAll();
  // Only admins may report.
  assert.equal((await req('POST', '/api/admin/backup-status', { token: tokens.t101, body: { status: 'failure', error: 'x' } })).status, 403);
  assert.equal((await req('POST', '/api/admin/backup-status', { token: tokens.admin, body: { status: 'bogus' } })).status, 400);
  // Failure: stored, notified, audited, visible via /api/admin/storage.
  const fail = await req('POST', '/api/admin/backup-status', { token: tokens.admin, body: { status: 'failure', method: 'api', error: 'simulated network failure' } });
  assert.equal(fail.status, 200, JSON.stringify(fail.json));
  assert.equal(fail.json.backupStatus.lastStatus, 'failure');
  assert.equal(fail.json.backupStatus.lastSuccessAt, null);
  const notifs = await req('GET', '/api/notifications', { token: tokens.admin });
  assert.ok(notifs.json.notifications.some((n) => n.type === 'backup-failed' && /simulated network failure/.test(n.message)), 'admin notified of backup failure');
  const storage = await req('GET', '/api/admin/storage', { token: tokens.admin });
  assert.equal(storage.json.backupStatus.lastStatus, 'failure', 'System Health surface shows the failure');
  const trail = await req('GET', '/api/audit?type=backup-failed', { token: tokens.admin });
  assert.ok(trail.json.audit.length >= 1, 'backup failure is audit-logged');
  // Success: status flips, error cleared, lastSuccessAt set, audited.
  const ok = await req('POST', '/api/admin/backup-status', { token: tokens.admin, body: { status: 'success', method: 'api' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.backupStatus.lastStatus, 'success');
  assert.equal(ok.json.backupStatus.lastError, '');
  assert.ok(ok.json.backupStatus.lastSuccessAt, 'lastSuccessAt recorded');
  const trail2 = await req('GET', '/api/audit?type=backup-completed', { token: tokens.admin });
  assert.ok(trail2.json.audit.length >= 1, 'backup completion is audit-logged');
  await resetAll();
});

test('news: admin CRUD, audience visibility, pinning, archive/expiry, validation, audit', async () => {
  await resetAll();
  const store = require('../src/store');
  // Starts empty for everyone — no seeded/fake news.
  for (const t of [tokens.admin, tokens.t101, tokens.student]) {
    const r = await req('GET', '/api/news', { token: t });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.news, [], 'news starts empty');
  }
  // Only Admin/HOD may write.
  const draft = { title: 'X', body: 'Y', category: 'Notice', audience: 'All' };
  assert.equal((await req('POST', '/api/news', { token: tokens.t101, body: draft })).status, 403, 'teacher create refused');
  assert.equal((await req('POST', '/api/news', { token: tokens.student, body: draft })).status, 403, 'student create refused');
  // Validation.
  assert.equal((await req('POST', '/api/news', { token: tokens.admin, body: { body: 'Y' } })).status, 400, 'title required');
  assert.equal((await req('POST', '/api/news', { token: tokens.admin, body: { title: 'X' } })).status, 400, 'body required');
  assert.equal((await req('POST', '/api/news', { token: tokens.admin, body: { ...draft, category: 'Sports' } })).status, 400, 'bad category');
  assert.equal((await req('POST', '/api/news', { token: tokens.admin, body: { ...draft, audience: 'Parents' } })).status, 400, 'bad audience');
  assert.equal((await req('POST', '/api/news', { token: tokens.admin, body: { ...draft, expiresAt: '2020-01-01' } })).status, 400, 'past expiry refused');

  const mk = async (body) => {
    const r = await req('POST', '/api/news', { token: tokens.admin, body });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.news;
  };
  const secretBody = 'DISTINCTIVE-BODY-TEXT-12345';
  const forStudents = await mk({ title: 'Students Notice', body: secretBody, category: 'Notice', audience: 'Students', pinned: true });
  const forTeachers = await mk({ title: 'Teachers Notice', body: 'staff room', category: 'General', audience: 'Teachers' });
  const forStaff = await mk({ title: 'Staff Internal', body: 'internal', category: 'General', audience: 'Staff' });
  const forAll = await mk({ title: 'College Holiday', body: 'closed', category: 'Holiday', audience: 'All' });
  assert.equal(forStudents.authorRole, 'superadmin');
  assert.equal(forStudents.archived, false);

  const titles = (r) => r.json.news.map((n) => n.title);
  const studentView = await req('GET', '/api/news', { token: tokens.student });
  assert.deepEqual(titles(studentView).sort(), ['College Holiday', 'Students Notice'], 'student sees Students + All only');
  assert.equal(studentView.json.news[0].title, 'Students Notice', 'pinned item first');
  const teacherView = await req('GET', '/api/news', { token: tokens.t101 });
  assert.deepEqual(titles(teacherView).sort(), ['College Holiday', 'Staff Internal', 'Teachers Notice'], 'teacher sees Teachers + Staff + All');
  const adminView = await req('GET', '/api/news', { token: tokens.admin });
  assert.equal(adminView.json.news.length, 4, 'admin sees everything');

  // Edit: works, audited, and does NOT re-notify.
  const notifCount = () => (store.getDB().notifications || []).filter((n) => n.type === 'news' && n.relatedId === forAll.id).length;
  const beforeEdit = notifCount();
  assert.ok(beforeEdit > 0, 'publish notified');
  const edited = await req('PUT', `/api/news/${forAll.id}`, { token: tokens.admin, body: { title: 'College Holiday (Updated)' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.news.title, 'College Holiday (Updated)');
  assert.equal(notifCount(), beforeEdit, 'editing must not re-notify');
  assert.equal((await req('PUT', `/api/news/${forAll.id}`, { token: tokens.t101, body: { title: 'Nope' } })).status, 403, 'teacher edit refused');
  assert.equal((await req('PUT', '/api/news/NEWS-9999', { token: tokens.admin, body: { title: 'Nope' } })).status, 404);

  // Archive hides from readers, admin still sees it flagged; unarchive restores.
  assert.equal((await req('POST', `/api/news/${forStudents.id}/archive`, { token: tokens.student, body: {} })).status, 403);
  assert.equal((await req('POST', `/api/news/${forStudents.id}/archive`, { token: tokens.admin, body: {} })).status, 200);
  assert.ok(!titles(await req('GET', '/api/news', { token: tokens.student })).includes('Students Notice'), 'archived hidden from student');
  const adminArchived = (await req('GET', '/api/news', { token: tokens.admin })).json.news.find((n) => n.id === forStudents.id);
  assert.equal(adminArchived.archived, true, 'admin manage view flags archived');
  assert.equal((await req('POST', `/api/news/${forStudents.id}/unarchive`, { token: tokens.admin, body: {} })).status, 200);
  assert.ok(titles(await req('GET', '/api/news', { token: tokens.student })).includes('Students Notice'), 'unarchived visible again');

  // Expiry: future date accepted; once past, hidden from readers, flagged for admin.
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const expiring = await mk({ title: 'Exam Schedule', body: 'dates', category: 'Examination', audience: 'All', expiresAt: future });
  assert.ok(titles(await req('GET', '/api/news', { token: tokens.student })).includes('Exam Schedule'));
  store.getDB().news.find((n) => n.id === expiring.id).expiresAt = '2020-01-01';
  assert.ok(!titles(await req('GET', '/api/news', { token: tokens.student })).includes('Exam Schedule'), 'expired hidden from student');
  const adminExpired = (await req('GET', '/api/news', { token: tokens.admin })).json.news.find((n) => n.id === expiring.id);
  assert.equal(adminExpired.expired, true, 'admin manage view flags expired');

  // Delete: admin only, audited, then gone.
  assert.equal((await req('DELETE', `/api/news/${forTeachers.id}`, { token: tokens.t101 })).status, 403, 'teacher delete refused');
  assert.equal((await req('DELETE', `/api/news/${forTeachers.id}`, { token: tokens.admin })).status, 200);
  assert.equal((await req('DELETE', `/api/news/${forTeachers.id}`, { token: tokens.admin })).status, 404, 'second delete 404');
  assert.ok(!titles(await req('GET', '/api/news', { token: tokens.admin })).includes('Teachers Notice'));

  // Audit: every mutation logged with the title, never the body.
  for (const type of ['news-create', 'news-edit', 'news-archive', 'news-unarchive', 'news-delete']) {
    const trail = await req('GET', `/api/audit?type=${type}`, { token: tokens.admin });
    assert.ok(trail.json.audit.length >= 1, `${type} audit-logged`);
    assert.ok(trail.json.audit.every((a) => !String(a.reason || '').includes(secretBody)), `${type} audit carries no body text`);
  }
  await resetAll();
});

test('news alerts: every active student notified for All/Students; internal audiences never alert students', async () => {
  await resetAll();
  const store = require('../src/store');
  const activeStudents = store.getDB().students.filter((s) => s.active !== false);
  const activeTeachers = store.getDB().teachers.filter((t) => t.active !== false);
  assert.ok(activeStudents.length > 1 && activeTeachers.length > 0, 'seed has students and teachers');
  const alertsFor = (newsId) => (store.getDB().notifications || []).filter((n) => n.type === 'news' && n.relatedId === newsId);
  const publish = async (audience) => {
    const r = await req('POST', '/api/news', {
      token: tokens.admin,
      body: { title: `Alert check ${audience}`, body: 'body', category: 'Notice', audience },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.news;
  };

  // 'All' → EVERY active student (owner: "all students ko news alert b jay"),
  // every active teacher, and not the author himself.
  const all = await publish('All');
  const allAlerts = alertsFor(all.id);
  for (const s of activeStudents) {
    assert.ok(allAlerts.some((n) => n.userRole === 'student' && n.userId === s.id), `student ${s.collegeRoll} alerted for All news`);
  }
  for (const t of activeTeachers) {
    assert.ok(allAlerts.some((n) => n.userRole === 'teacher' && n.userId === t.teacherId), `teacher ${t.teacherId} alerted for All news`);
  }
  assert.ok(!allAlerts.some((n) => n.userRole === 'admin'), 'author not notified of his own All news (only admin in seed)');

  // 'Students' → all students, no teachers.
  const stu = await publish('Students');
  const stuAlerts = alertsFor(stu.id);
  for (const s of activeStudents) {
    assert.ok(stuAlerts.some((n) => n.userRole === 'student' && n.userId === s.id), `student ${s.collegeRoll} alerted for Students news`);
  }
  assert.ok(!stuAlerts.some((n) => n.userRole === 'teacher'), 'teachers not alerted for Students news');

  // 'Staff' / 'Teachers' (internal) → students are NOT alerted.
  for (const audience of ['Staff', 'Teachers']) {
    const item = await publish(audience);
    const alerts = alertsFor(item.id);
    assert.ok(!alerts.some((n) => n.userRole === 'student'), `no student alert for ${audience} news`);
    assert.ok(alerts.some((n) => n.userRole === 'teacher'), `teachers alerted for ${audience} news`);
  }

  // The alert is visible through the student's own notifications API.
  const mine = await req('GET', '/api/notifications?limit=100', { token: tokens.student });
  assert.ok(mine.json.notifications.some((n) => n.type === 'news' && n.relatedId === all.id), 'student bell carries the news alert');
  await resetAll();
});

test('news urdu: Urdu title/body stored and returned exactly; alert carries the Urdu title', async () => {
  await resetAll();
  const title = 'کالج کل بند رہے گا';
  const body = 'تمام طلبہ کو اطلاع دی جاتی ہے کہ کل کالج بند رہے گا۔ کلاسز پیر سے دوبارہ شروع ہوں گی۔ (Classes resume Monday.)';
  const created = await req('POST', '/api/news', {
    token: tokens.admin,
    body: { title, body, category: 'Holiday', audience: 'All' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.news.title, title, 'Urdu title returned byte-identical');
  assert.equal(created.json.news.body, body, 'Urdu body returned byte-identical');
  // Read back through a student's eyes — identical text.
  const studentView = await req('GET', '/api/news', { token: tokens.student });
  const item = studentView.json.news.find((n) => n.id === created.json.news.id);
  assert.ok(item, 'student sees the Urdu news');
  assert.equal(item.title, title);
  assert.equal(item.body, body);
  // The publish alert carries the Urdu title correctly.
  const mine = await req('GET', '/api/notifications?limit=100', { token: tokens.student });
  const alert = mine.json.notifications.find((n) => n.type === 'news' && n.relatedId === created.json.news.id);
  assert.ok(alert, 'student alerted');
  assert.equal(alert.title, title, 'notification title is the exact Urdu title');
  await resetAll();
});

/* Owner request (2026-12-10): "Hod Subject assign kr sake new subject —
   yaha tu gine chune subject hai." The assignment form's checkbox list
   showed only the seed subjects of the exact department, unassigned
   subjects were silently hidden, and there was no way to add a new
   subject without leaving the form. The client now offers inline
   "+ Add new subject" (Admin/HOD) and lists department + unassigned
   subjects; these tests pin the API paths that flow depends on. */
test('subject assignment: HOD adds new subjects inline; teacher refused; ticked assignment persists', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* --- an HOD account, past the forced-change gate ---------------- */
  const created = await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Subject Test', loginId: 'hod-subj', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const hodLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-subj', password: 'Hod#1234' } });
  assert.equal(hodLogin.status, 200, JSON.stringify(hodLogin.json));
  const hod = { token: hodLogin.json.token };
  assert.equal((await req('POST', '/api/auth/change-password', { ...hod, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } })).status, 200);

  /* --- HOD creates a NEW subject through the inline-add path ------ */
  const inline = await req('POST', '/api/subjects', { ...hod, body: { name: 'Computer Networks', department: 'Information Technology', code: 'IT-301', programme: 'BS-IT' } });
  assert.equal(inline.status, 200, `HOD inline subject-create: ${JSON.stringify(inline.json)}`);
  assert.equal(inline.json.subject.name, 'Computer Networks');
  assert.equal(inline.json.subject.department, 'Information Technology');
  assert.equal(inline.json.subject.programme, 'BS-IT');

  /* --- HOD also creates through Academic Structure ---------------- */
  const acad = await req('POST', '/api/academic/subjects', { ...hod, body: { name: 'Compiler Construction', department: 'Computer Science' } });
  assert.equal(acad.status, 200, `HOD academic subject-create: ${JSON.stringify(acad.json)}`);

  /* --- teachers still cannot create subjects on either path (9A) -- */
  assert.equal((await req('POST', '/api/subjects', { token: tokens.t101, body: { name: 'Teacher Subject', department: 'Information Technology' } })).status, 403, 'teacher inline subject-create refused');
  assert.equal((await req('POST', '/api/academic/subjects', { token: tokens.t101, body: { name: 'Teacher Subject', department: 'Information Technology' } })).status, 403, 'teacher academic subject-create refused');

  /* --- duplicate inline add is a clear 409, not a silent second --- */
  const dup = await req('POST', '/api/subjects', { ...hod, body: { name: 'computer networks', department: 'Information Technology' } });
  assert.equal(dup.status, 409, 'duplicate subject name in the department is refused');
  assert.match(dup.json.error, /already exists/i);

  /* --- the assignment checkbox source (admin bootstrap) carries
         every subject unfiltered, including the just-added one, so
         the department + unassigned client list can show them all -- */
  const boot = await req('GET', '/api/bootstrap', hod);
  assert.equal(boot.status, 200);
  const names = boot.json.subjects.map((s) => s.name);
  assert.ok(names.includes('Computer Networks'), 'new subject is in the assignment options');
  assert.ok(names.includes('Compiler Construction'), 'academic-path subject is in the assignment options');
  assert.ok(names.includes('Programming Fundamentals') && names.includes('Calculus'), 'bootstrap subjects are not department-filtered for admins');

  /* --- ticking the new subject and saving persists ---------------- */
  const save = await req('PUT', '/api/teachers/T-101', { ...hod, body: { assignments: [{ department: 'Information Technology', session: '2023-2027', shift: 'Evening', subjects: ['Computer Networks', 'Programming Fundamentals'] }] } });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  const boot2 = await req('GET', '/api/bootstrap', ADM);
  const t101 = boot2.json.teachers.find((t) => t.teacherId === 'T-101');
  assert.deepEqual(t101.assignments[0].subjects, ['Computer Networks', 'Programming Fundamentals'], 'assignment with the new subject ticked persists');

  await resetAll();
});

/* ---------------- Phase 10A: foundations ------------------------- */
/* Shifts/groups/rooms/period templates as managed records, Subject
   Catalogue fields (semester informational only — owner rule),
   teacher profile + memberships, student class group. Additive:
   existing flows and totals must be untouched. */

test('phase10a shifts/groups/rooms/templates: seeded records, CRUD, duplicates, validation, permissions', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* Seeded foundations ride the bootstrap/academic views. */
  const acad = await req('GET', '/api/academic', ADM);
  assert.equal(acad.status, 200);
  assert.deepEqual(acad.json.shifts.map((x) => x.name), ['Morning', 'Evening'], 'shifts seeded as records');
  assert.equal(acad.json.groups.length, 0, 'no fake groups seeded');
  assert.equal(acad.json.rooms.length, 0, 'no fake rooms seeded (production timetable has none)');
  const friday = acad.json.periodTemplates.find((t) => t.dayType === 'friday' && t.shift === 'Evening');
  const standard = acad.json.periodTemplates.find((t) => t.dayType === 'standard' && t.shift === 'Evening');
  const morning = acad.json.periodTemplates.find((t) => t.dayType === 'standard' && t.shift === 'Morning');
  const morningFriday = acad.json.periodTemplates.find((t) => t.dayType === 'friday' && t.shift === 'Morning');
  assert.ok(standard && friday && morning && morningFriday, 'Morning + Evening reference templates seeded');
  assert.deepEqual(standard.periods.map((x) => [x.number, x.start, x.end]),
    [[7, '13:30', '14:20'], [8, '14:20', '15:10'], [9, '15:10', '16:00']],
    'Evening = 3 lectures (owner rule), date-sheet Period 7-9 times');
  assert.deepEqual(friday.periods.map((x) => [x.number, x.start, x.end]),
    [[7, '13:20', '14:00'], [8, '14:00', '14:40'], [9, '14:40', '15:20']],
    'Friday Evening = 3 shorter lectures');
  assert.equal(morning.periods.length, 6, 'Morning = 6 lectures (owner rule)');
  assert.deepEqual(morning.periods.map((x) => x.number), [1, 2, 3, 4, 5, 6]);
  assert.equal(morningFriday.periods.length, 6, 'Friday Morning = 6 lectures');

  /* Teachers/students cannot manage foundations. */
  assert.equal((await req('POST', '/api/academic/shifts', { token: tokens.t101, body: { name: 'Night' } })).status, 403, 'teacher shift-create refused');
  assert.equal((await req('POST', '/api/academic/groups', { token: tokens.student, body: { name: '1-3', department: 'Information Technology' } })).status, 403, 'student group-create refused');

  /* Shift CRUD + duplicate. */
  const night = await req('POST', '/api/academic/shifts', { ...ADM, body: { name: 'Night' } });
  assert.equal(night.status, 200, JSON.stringify(night.json));
  assert.equal((await req('POST', '/api/academic/shifts', { ...ADM, body: { name: 'night' } })).status, 409, 'duplicate shift refused');

  /* Group CRUD: scope validation + duplicate-in-scope. */
  const grp = await req('POST', '/api/academic/groups', { ...ADM, body: { name: '1-3', department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening', rollFrom: 232838, rollTo: 232860 } });
  assert.equal(grp.status, 200, JSON.stringify(grp.json));
  assert.equal(grp.json.record.rollFrom, 232838);
  assert.equal((await req('POST', '/api/academic/groups', { ...ADM, body: { name: '1-3', department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' } })).status, 409, 'duplicate group in same class refused');
  const grpOther = await req('POST', '/api/academic/groups', { ...ADM, body: { name: '1-3', department: 'Computer Science', programme: 'BS-CS', session: '2023-2027', semester: '7th', shift: 'Evening' } });
  assert.equal(grpOther.status, 200, 'same group name in another class is a different group');
  assert.equal((await req('POST', '/api/academic/groups', { ...ADM, body: { name: 'X', department: 'Information Technology', programme: 'BS-CS' } })).status, 400, 'programme of another department refused');
  assert.equal((await req('POST', '/api/academic/groups', { ...ADM, body: { name: 'X', department: 'Information Technology', rollFrom: 10, rollTo: 5 } })).status, 400, 'inverted roll range refused');
  assert.equal((await req('POST', '/api/academic/groups', { ...ADM, body: { name: 'X', department: 'No Such Dept' } })).status, 400, 'unknown department refused');

  /* Room CRUD + type validation + duplicate. */
  const room = await req('POST', '/api/academic/rooms', { ...ADM, body: { name: '24', type: 'Classroom' } });
  assert.equal(room.status, 200, JSON.stringify(room.json));
  assert.equal((await req('POST', '/api/academic/rooms', { ...ADM, body: { name: '24' } })).status, 409, 'duplicate room refused');
  assert.equal((await req('POST', '/api/academic/rooms', { ...ADM, body: { name: '25', type: 'Castle' } })).status, 400, 'unknown room type refused');

  /* Period template CRUD + period validation. */
  const tpl = await req('POST', '/api/academic/periodTemplates', { ...ADM, body: { name: 'Morning Standard', dayType: 'standard', shift: 'Morning', periods: [{ number: 2, start: '08:50', end: '09:40' }, { number: 1, start: '08:00', end: '08:50' }] } });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.json));
  assert.deepEqual(tpl.json.record.periods.map((x) => x.number), [1, 2], 'periods stored in time order');
  assert.equal((await req('POST', '/api/academic/periodTemplates', { ...ADM, body: { name: 'Overlap', periods: [{ number: 1, start: '08:00', end: '09:00' }, { number: 2, start: '08:30', end: '09:30' }] } })).status, 400, 'overlapping periods refused');
  assert.equal((await req('POST', '/api/academic/periodTemplates', { ...ADM, body: { name: 'Empty', periods: [] } })).status, 400, 'empty template refused');
  assert.equal((await req('POST', '/api/academic/periodTemplates', { ...ADM, body: { name: 'BadDay', dayType: 'sunday', periods: [{ number: 1, start: '08:00', end: '08:50' }] } })).status, 400, 'unknown day type refused');

  /* Edit + deactivate lifecycle (never delete). */
  const edited = await req('PUT', `/api/academic/rooms/${room.json.record.id}`, { ...ADM, body: { type: 'Lab' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.record.type, 'Lab');
  const deact = await req('POST', `/api/academic/shifts/${night.json.record.id}/deactivate`, { ...ADM, body: {} });
  assert.equal(deact.status, 200);
  const bootTeacher = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.ok(!bootTeacher.json.academic.shifts.some((x) => x.name === 'Night'), 'deactivated shift not selectable for teachers');
  assert.ok(bootTeacher.json.academic.periodTemplates.length >= 2, 'teachers receive active period templates');

  await resetAll();
});

test('phase10a catalogue: hours/type/programmes; semester informational, never binding', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* Seed subjects gained catalogue defaults, codes left blank. */
  const boot = await req('GET', '/api/bootstrap', ADM);
  const seedSubj = boot.json.subjects.find((x) => x.name === 'Programming Fundamentals');
  assert.equal(seedSubj.subjectType, 'Theory');
  assert.equal(seedSubj.creditHours, null);
  assert.deepEqual(seedSubj.programmes, []);
  assert.equal(seedSubj.code, '', 'no invented subject codes');

  const created = await req('POST', '/api/subjects', { ...ADM, body: { name: 'Data Communication', department: 'Information Technology', code: 'CIT-601', programmes: ['BS-IT', 'ADP-IT'], creditHours: 3, theoryHours: 2, practicalHours: 1, subjectType: 'Both', typicalSemester: '2nd' } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.subject.creditHours, 3);
  assert.equal(created.json.subject.subjectType, 'Both');
  assert.deepEqual(created.json.subject.programmes, ['BS-IT', 'ADP-IT']);
  assert.equal(created.json.subject.typicalSemester, '2nd');
  assert.equal(created.json.subject.programme, 'BS-IT', 'legacy programme mirror kept in sync');

  /* Owner rule: the same code in a DIFFERENT semester still clashes
     (semester is not part of the catalogue scope), while the same
     code for a non-overlapping programme is a different subject. */
  assert.equal((await req('POST', '/api/subjects', { ...ADM, body: { name: 'DC Again', department: 'Information Technology', code: 'cit-601', programmes: ['BS-IT'], typicalSemester: '5th' } })).status, 409,
    'code clash ignores semester — subject is not semester-bound');
  const otherProg = await req('POST', '/api/academic/subjects', { ...ADM, body: { name: 'DC for SE', department: 'Software Engineering', code: 'CIT-601', programmes: ['BS-SE'], typicalSemester: '3rd' } });
  assert.equal(otherProg.status, 200, 'same code in another department/programme is allowed');

  /* Validation. */
  assert.equal((await req('POST', '/api/subjects', { ...ADM, body: { name: 'Bad Type', department: 'Information Technology', subjectType: 'Workshop' } })).status, 400);
  assert.equal((await req('POST', '/api/subjects', { ...ADM, body: { name: 'Bad Hours', department: 'Information Technology', creditHours: -1 } })).status, 400);
  assert.equal((await req('POST', '/api/subjects', { ...ADM, body: { name: 'Bad Prog', department: 'Information Technology', programmes: ['BS-CS'] } })).status, 400,
    'programme of another department refused');
  assert.equal((await req('POST', '/api/subjects', { ...ADM, body: { name: 'Bad Sem', department: 'Information Technology', typicalSemester: '9th' } })).status, 400);

  /* Edit through Academic Structure moves the typical semester
     freely — informational only, nothing else breaks. */
  const moved = await req('PUT', `/api/academic/subjects/${created.json.subject.id}`, { ...ADM, body: { typicalSemester: '3rd', creditHours: 4 } });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.equal(moved.json.record.typicalSemester, '3rd');
  assert.equal(moved.json.record.creditHours, 4);

  await resetAll();
});

test('phase10a teacher profile + memberships; student class group assignment', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  const t = await req('POST', '/api/teachers', { ...ADM, body: { name: 'Profile Teacher', teacherId: 'T-900', email: 'teacher@example.com', department: 'Information Technology', shift: 'Morning', password: 'Test#123', employeeId: 'EMP-900', email: 'profile@college.edu.pk', phone: '0300-1111111', email: 'student3911@example.com', designation: 'Lecturer', qualification: 'MS CS', employmentStatus: 'Contract', departmentMemberships: ['Computer Science'] } });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.deepEqual(t.json.teacher.departmentMemberships, ['Information Technology', 'Computer Science'], 'home department always a member');
  assert.equal(t.json.teacher.designation, 'Lecturer');
  assert.equal((await req('POST', '/api/teachers', { ...ADM, body: { name: 'Dup Emp', teacherId: 'T-901', email: 'phone.teacher@example.com', department: 'Information Technology', shift: 'Morning', password: 'Test#123', employeeId: 'emp-900' } })).status, 409, 'duplicate employee ID refused');
  assert.equal((await req('POST', '/api/teachers', { ...ADM, body: { name: 'Bad Email', teacherId: 'T-902', email: 'badphone.teacher@example.com', department: 'Information Technology', shift: 'Morning', password: 'Test#123', email: 'not-an-email' } })).status, 400);
  assert.equal((await req('POST', '/api/teachers', { ...ADM, body: { name: 'Bad Member', teacherId: 'T-903', email: 'teacher@example.com', department: 'Information Technology', shift: 'Morning', password: 'Test#123', departmentMemberships: ['Nowhere'] } })).status, 400);

  const edit = await req('PUT', '/api/teachers/T-900', { ...ADM, body: { designation: 'Assistant Professor', departmentMemberships: ['Software Engineering'] } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.deepEqual(edit.json.teacher.departmentMemberships, ['Information Technology', 'Software Engineering']);

  /* Student group: create with group, mismatch refused, edit moves. */
  const grp = await req('POST', '/api/academic/groups', { ...ADM, body: { name: '4-6', department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' } });
  assert.equal(grp.status, 200);
  const stu = await req('POST', '/api/students', { ...ADM, body: { name: 'Grouped Student', collegeRoll: '999101', gcRoll: '2001', phone: '0300-0000999', email: 's999101@example.com', department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'evening', groupId: grp.json.record.id } });
  assert.equal(stu.status, 200, JSON.stringify(stu.json));
  assert.equal(stu.json.student.shift, 'Evening', 'shift canonicalised to the managed record spelling');
  assert.equal(stu.json.student.groupName, '4-6');
  assert.equal((await req('POST', '/api/students', { ...ADM, body: { name: 'Wrong Group', collegeRoll: '999102', gcRoll: '2002', phone: '0300-0000999', email: 's999102@example.com', department: 'Computer Science', program: 'BS-CS', semester: '7th', session: '2023-2027', shift: 'Evening', groupId: grp.json.record.id } })).status, 400,
    'group of another class refused');
  assert.equal((await req('POST', '/api/students', { ...ADM, body: { name: 'Bad Shift', collegeRoll: '999103', gcRoll: '2003', phone: '0300-0000999', email: 's999103@example.com', department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Midnight' } })).status, 400,
    'unmanaged shift refused');

  const cleared = await req('PUT', `/api/students/${stu.json.student.id}`, { ...ADM, body: { groupId: '' } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.student.groupId, null, 'group can be cleared back to whole class');

  /* CSV import group column resolves by name within the class. */
  const imp = await req('POST', '/api/students/bulk', { ...ADM, body: { students: [
    { name: 'Import Grouped', collegeRoll: '999104', gcRoll: '2004', phone: '0300-0000999', email: 's999104@example.com', department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Evening', group: '4-6' },
    { name: 'Import Bad Group', collegeRoll: '999105', gcRoll: '2005', phone: '0300-0000999', email: 's999105@example.com', department: 'Information Technology', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Evening', group: '9-9' },
  ] } });
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  assert.equal(imp.json.imported, 1);
  assert.equal(imp.json.results[0].student.groupName, '4-6');
  assert.equal(imp.json.results[1].ok, false, 'unknown group row rejected, not silently imported');

  await resetAll();
});

test('phase10a migration: legacy document gains foundations additively, idempotently', async () => {
  const store = require('../src/store');
  const legacy = {
    admins: [{ id: 'admin', name: 'Super Admin', password: 'Admin#123' }],
    teachers: [{ id: 'T-1', teacherId: 'T-1', email: 'teacher@example.com', name: 'Legacy Teacher', department: 'Computer Science', shift: 'Evening', password: 'Legacy#1' }],
    subjects: [{ id: 'SUB-1', name: 'Legacy Subject', department: 'Computer Science', code: 'CS-101', programme: 'BS-CS', semester: '2nd' }],
    students: [{ id: 'ST-1', name: 'Legacy Student', collegeRoll: '1', gcRoll: '2', department: 'Computer Science', program: 'BS-CS', session: '2023-2027', shift: 'Evening', semester: '7th' }],
    lectures: [], attendance: [], audit: [], leaves: [], timetable: [{ id: 'TT-1', room: '24', shift: 'Evening' }],
    counters: { academic: 0 },
  };
  store.migrate(legacy);
  assert.deepEqual(legacy.academic.shifts.map((x) => x.name), ['Morning', 'Evening'], 'shifts seeded incl. in-use values');
  assert.deepEqual(legacy.academic.rooms.map((x) => x.name), ['24'], 'rooms seeded from free-text timetable values');
  assert.equal(legacy.academic.periodTemplates.length, 4, 'reference templates seeded once (Morning 6 + Evening 3)');
  assert.equal(legacy.subjects[0].typicalSemester, '2nd', 'legacy semester becomes informational typical semester');
  assert.deepEqual(legacy.subjects[0].programmes, ['BS-CS']);
  assert.equal(legacy.subjects[0].subjectType, 'Theory');
  assert.deepEqual(legacy.teachers[0].departmentMemberships, ['Computer Science']);
  assert.equal(legacy.students[0].groupId, null, 'existing students stay group-less');
  const stamp = legacy.migrations.periodTemplatesV10A;
  assert.ok(stamp, 'template seeding stamped');
  /* Admin deactivates a template; a second migrate must not fight it. */
  legacy.academic.periodTemplates[0].active = false;
  store.migrate(legacy);
  assert.equal(legacy.academic.periodTemplates.length, 4, 'no duplicate templates on re-migrate');
  assert.equal(legacy.academic.periodTemplates[0].active, false, 'admin deactivation preserved');
  assert.equal(legacy.migrations.periodTemplatesV10A, stamp, 'stamp unchanged (one-time)');
});

test('phase10a dashboard class-wise + subject-wise attendance matches shared stats, teacher scoping, threshold boundary', async () => {
  await resetAll();
  // Student role gets nothing.
  assert.equal((await req('GET', '/api/dashboard/class-attendance', { token: tokens.student })).status, 403);
  const r = await req('GET', '/api/dashboard/class-attendance', { token: tokens.admin });
  assert.equal(r.status, 200);
  assert.equal(r.json.threshold, 75);
  assert.ok(r.json.classes.length >= 1);
  const cls = r.json.classes.find((c) => c.department === SCOPE.department && c.programme === 'BS-IT' && c.session === SCOPE.session && c.shift === SCOPE.shift);
  assert.ok(cls, 'main seed class present');
  assert.equal(cls.department, SCOPE.department);
  assert.equal(cls.programme, 'BS-IT');
  assert.equal(cls.session, SCOPE.session);
  assert.equal(cls.shift, SCOPE.shift);
  assert.equal(cls.group, '');
  // Exactly the shared-stats totals every other surface reports.
  const totalStudents = r.json.classes.reduce((a, c) => a + c.students, 0);
  assert.ok(totalStudents >= 8);
  assert.equal(r.json.classes.reduce((a, c) => a + c.eligible, 0), 304);
  assert.equal(r.json.classes.reduce((a, c) => a + c.attended, 0), 254);
  assert.equal(r.json.classes.reduce((a, c) => a + c.defaulters, 0), 2);
  assert.equal(cls.percentage, Math.round((cls.attended / cls.eligible) * 1000) / 10);
  // Subject-wise breakdown reconciles with the class totals.
  assert.ok(cls.subjects.length >= 2, 'multiple subjects');
  assert.equal(cls.subjects.reduce((a, s) => a + s.eligible, 0), cls.eligible);
  assert.equal(cls.subjects.reduce((a, s) => a + s.attended, 0), cls.attended);
  cls.subjects.forEach((s) => {
    assert.ok(s.lectures > 0);
    assert.equal(s.percentage, Math.round((s.attended / s.eligible) * 1000) / 10);
  });
  // Worst subject first.
  const pcts = cls.subjects.map((s) => s.percentage);
  assert.deepEqual(pcts, [...pcts].sort((a, b) => a - b));
  // Teacher sees only assigned classes/subjects (T-101 is assigned this scope).
  const tr = await req('GET', '/api/dashboard/class-attendance', { token: tokens.t101 });
  assert.equal(tr.status, 200);
  assert.ok(tr.json.classes.length >= 1);
  const adminKeys = new Set(r.json.classes.map((c) => c.key));
  tr.json.classes.forEach((c) => assert.ok(adminKeys.has(c.key), 'teacher class is a real class'));
  assert.ok(tr.json.classes.length <= r.json.classes.length);
  const assigned = new Set(cls.subjects.map((s) => s.subject));
  const tCls = tr.json.classes.find((c) => c.programme === 'BS-IT');
  assert.ok(tCls);
  tCls.subjects.forEach((s) => assert.ok(assigned.has(s.subject)));
  // Teacher-wise view: every teacher, subject x class entries reconcile.
  assert.ok(Array.isArray(r.json.teachers) && r.json.teachers.length >= 1);
  assert.equal(r.json.teachers.reduce((a, t) => a + t.eligible, 0), 304);
  assert.equal(r.json.teachers.reduce((a, t) => a + t.attended, 0), 254);
  r.json.teachers.forEach((t) => {
    assert.equal(t.entries.reduce((a, e) => a + e.eligible, 0), t.eligible);
    t.entries.forEach((e) => {
      assert.ok(e.subject && e.lectures > 0);
      assert.equal(e.percentage, Math.round((e.attended / e.eligible) * 1000) / 10);
    });
  });
  // A teacher sees ONLY his own teacher-wise rows.
  assert.equal(tr.json.teachers.length, 1);
  assert.equal(tr.json.teachers[0].teacherId, 'T-101');
  // Threshold boundary: set the threshold to exactly one student's
  // percentage — that student must NOT count as a defaulter.
  const q = await req('GET', '/api/reports/query', { token: tokens.admin });
  const pctList = q.json.summary.filter((s) => s.eligible > 0).map((s) => s.percentage).sort((a, b) => a - b);
  const boundary = pctList[2];
  const expected = pctList.filter((p) => p < boundary).length;
  const set = await req('POST', '/api/settings', { token: tokens.admin, body: { defaulterThreshold: boundary } });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  const r2 = await req('GET', '/api/dashboard/class-attendance', { token: tokens.admin });
  assert.equal(r2.json.threshold, boundary);
  assert.equal(r2.json.classes.reduce((a, c) => a + c.defaulters, 0), expected, 'exactly-at-threshold student excluded');
  // Group split: assigning a group moves the student into a group row.
  await req('POST', '/api/settings', { token: tokens.admin, body: { defaulterThreshold: 75 } });
  const g = await req('POST', '/api/academic/groups', { token: tokens.admin, body: { name: '1-3', department: SCOPE.department, programme: 'BS-IT', session: SCOPE.session, semester: '7th', shift: SCOPE.shift } });
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const boot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const st = boot.json.students[0];
  const upd = await req('PUT', `/api/students/${st.id}`, { token: tokens.admin, body: { groupId: g.json.record.id } });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  const r3 = await req('GET', '/api/dashboard/class-attendance', { token: tokens.admin });
  assert.equal(r3.json.classes.length, r.json.classes.length + 1, 'group row split out');
  const groupRow = r3.json.classes.find((c) => c.group);
  assert.equal(groupRow && groupRow.group, '1-3', JSON.stringify(r3.json.classes.map((c) => c.group)));
  assert.ok(groupRow);
  assert.equal(groupRow.students, 1);
  assert.equal(r3.json.classes.reduce((a, c) => a + c.students, 0), totalStudents);
  assert.equal(r3.json.classes.reduce((a, c) => a + c.eligible, 0), 304);
});

/* ---------------- Phase 10B: Subject Offerings -------------------- */
/* A catalogue subject bound to one exact class scope per batch. The
   owner's aagey-peeche rule is the centrepiece: the SAME subject in
   a different semester/session/group is a different offering and is
   allowed; the same subject in the same class scope for an
   overlapping period is a 409. */

const OFF_BASE = {
  department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
  semester: '7th', shift: 'Evening', subjectId: 'SUB-1', academicYear: '2026-27',
};

test('phase10b offerings: CRUD, permissions, filters, relevant reads, audit', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* Starts empty — nothing seeded or invented. */
  const empty = await req('GET', '/api/offerings', ADM);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.offerings, [], 'offerings start empty');

  /* Admin creates; class scope rides one readable line. */
  const made = await req('POST', '/api/offerings', { ...ADM, body: OFF_BASE });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.offering.subjectName, 'Programming Fundamentals');
  assert.equal(made.json.offering.classLabel, 'BS-IT · 2023-2027 · 7th Sem · Evening');
  assert.equal(made.json.offering.status, 'Active');
  const offId = made.json.offering.id;

  /* A second class's offering (different semester) for read scoping. */
  const other = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-2', semester: '5th' } });
  assert.equal(other.status, 200, JSON.stringify(other.json));

  /* Filters. */
  const bySem = await req('GET', '/api/offerings?semester=7th', ADM);
  assert.equal(bySem.json.offerings.length, 1);
  assert.equal(bySem.json.offerings[0].id, offId);
  const bySubject = await req('GET', '/api/offerings?subjectId=SUB-2', ADM);
  assert.equal(bySubject.json.offerings.length, 1);
  const bySearch = await req('GET', '/api/offerings?search=database', ADM);
  assert.equal(bySearch.json.offerings.length, 1);

  /* Teacher/student writes refused; relevant reads only. The demo
     student is BS-IT 2023-2027 7th Evening; T-101 is assigned that
     scope with Programming Fundamentals ticked. */
  assert.equal((await req('POST', '/api/offerings', { token: tokens.t101, body: OFF_BASE })).status, 403, 'teacher create refused');
  assert.equal((await req('POST', '/api/offerings', { token: tokens.student, body: OFF_BASE })).status, 403, 'student create refused');
  assert.equal((await req('PUT', `/api/offerings/${offId}`, { token: tokens.t101, body: { academicYear: '2027-28' } })).status, 403, 'teacher edit refused');
  assert.equal((await req('POST', `/api/offerings/${offId}/deactivate`, { token: tokens.student, body: {} })).status, 403, 'student deactivate refused');
  const studentList = await req('GET', '/api/offerings', { token: tokens.student });
  assert.deepEqual(studentList.json.offerings.map((o) => o.id), [offId], 'student sees only his own class offering');
  const teacherList = await req('GET', '/api/offerings', { token: tokens.t101 });
  assert.ok(teacherList.json.offerings.some((o) => o.id === offId), 'assigned teacher sees the offering');

  /* Edit + deactivate/reactivate lifecycle (never delete). */
  const edited = await req('PUT', `/api/offerings/${offId}`, { ...ADM, body: { academicYear: '2026-27', effectiveFrom: '2026-09-01', effectiveTo: '2027-01-31' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.changed, true);
  assert.equal(edited.json.offering.effectiveFrom, '2026-09-01');
  const noChange = await req('PUT', `/api/offerings/${offId}`, { ...ADM, body: { effectiveFrom: '2026-09-01' } });
  assert.equal(noChange.json.changed, false, 'unchanged edit is a no-op');
  const deact = await req('POST', `/api/offerings/${offId}/deactivate`, { ...ADM, body: {} });
  assert.equal(deact.json.offering.status, 'Inactive');
  const studentAfter = await req('GET', '/api/offerings', { token: tokens.student });
  assert.equal(studentAfter.json.offerings.length, 0, 'inactive offering hidden from students');
  const adminInactive = await req('GET', '/api/offerings?status=Inactive', ADM);
  assert.deepEqual(adminInactive.json.offerings.map((o) => o.id), [offId], 'admin still sees history');
  const react = await req('POST', `/api/offerings/${offId}/reactivate`, { ...ADM, body: {} });
  assert.equal(react.json.offering.status, 'Active');

  /* HOD writes like the Super Admin (DP-1 undecided — no scoping). */
  await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Offerings', loginId: 'hod-off', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  const hodLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-off', password: 'Hod#1234' } });
  const hod = { token: hodLogin.json.token };
  await req('POST', '/api/auth/change-password', { ...hod, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } });
  const hodMade = await req('POST', '/api/offerings', { ...hod, body: { ...OFF_BASE, subjectId: 'SUB-3' } });
  assert.equal(hodMade.status, 200, `HOD creates offerings: ${JSON.stringify(hodMade.json)}`);

  /* Every mutation audit-logged. */
  const audit = await req('GET', '/api/audit?limit=500', ADM);
  for (const type of ['offering-create', 'offering-update', 'offering-deactivate', 'offering-reactivate']) {
    assert.ok(audit.json.audit.some((a) => a.type === type), `audit carries ${type}`);
  }
  await resetAll();
});

test('phase10b duplicate prevention: same scope+overlap 409; different semester/session/group allowed', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const first = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '2026-09-01', effectiveTo: '2027-01-31' } });
  assert.equal(first.status, 200, JSON.stringify(first.json));

  /* Exact duplicate and overlapping-period duplicate both 409. */
  const exact = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '2026-09-01', effectiveTo: '2027-01-31' } });
  assert.equal(exact.status, 409, 'exact duplicate refused');
  assert.match(exact.json.error, /already offered/);
  const overlap = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '2026-12-01', effectiveTo: '2027-05-31' } });
  assert.equal(overlap.status, 409, 'overlapping period refused');
  const unbounded = await req('POST', '/api/offerings', { ...ADM, body: OFF_BASE });
  assert.equal(unbounded.status, 409, 'unbounded period overlaps everything');

  /* Disjoint effective period in the same scope is allowed. */
  const disjoint = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '2027-02-01', effectiveTo: '2027-06-30' } });
  assert.equal(disjoint.status, 200, `disjoint period allowed: ${JSON.stringify(disjoint.json)}`);

  /* OWNER RULE (aagey peeche): same subject, different semester for
     the next batch — and different session — both allowed, and the
     original offering is untouched. */
  const nextBatch = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, session: '2024-2028', semester: '3rd' } });
  assert.equal(nextBatch.status, 200, `same subject in 3rd semester for next batch: ${JSON.stringify(nextBatch.json)}`);
  const otherSemester = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, semester: '1st' } });
  assert.equal(otherSemester.status, 200, 'same subject in another semester, same session, allowed');
  const catalogue = await req('GET', '/api/bootstrap', ADM);
  assert.equal(catalogue.json.subjects.filter((s) => s.name === 'Programming Fundamentals').length, 1,
    'one catalogue record serves every offering — never duplicated');

  /* Different group allowed; whole-class vs group are distinct. */
  const grp = await req('POST', '/api/academic/groups', { ...ADM, body: { name: '1-3', department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' } });
  assert.equal(grp.status, 200, JSON.stringify(grp.json));
  const groupOffering = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, groupId: grp.json.record.id } });
  assert.equal(groupOffering.status, 200, `group offering beside whole-class: ${JSON.stringify(groupOffering.json)}`);
  assert.equal(groupOffering.json.offering.groupName, '1-3');

  /* Inactive history does not block; reactivating into a conflict 409s. */
  const deact = await req('POST', `/api/offerings/${first.json.offering.id}/deactivate`, { ...ADM, body: {} });
  assert.equal(deact.status, 200);
  const replacement = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '2026-09-01', effectiveTo: '2027-01-31' } });
  assert.equal(replacement.status, 200, 'inactive offering does not block a fresh one');
  const reactivateClash = await req('POST', `/api/offerings/${first.json.offering.id}/reactivate`, { ...ADM, body: {} });
  assert.equal(reactivateClash.status, 409, 'reactivating into an active duplicate refused');
  await resetAll();
});

test('phase10b validation: cascade, semester range, applicability, group scope, references, dates', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* Department -> programme cascade. */
  const wrongDept = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, department: 'Computer Science' } });
  assert.equal(wrongDept.status, 400, 'BS-IT under Computer Science refused');
  /* Semester beyond programme range (ADP = 1st-4th). */
  const range = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, programme: 'ADP-IT', semester: '7th' } });
  assert.equal(range.status, 400, '7th semester for ADP refused');
  /* Missing/invented references. */
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, session: '1999-2003' } })).status, 400, 'unknown session refused');
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-999' } })).status, 400, 'unknown subject refused');
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, shift: 'Night' } })).status, 400, 'unknown shift refused');
  /* Effective range + academic year shape. */
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '2027-02-01', effectiveTo: '2027-01-01' } })).status, 400, 'inverted effective range refused');
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, effectiveFrom: '01-09-2026' } })).status, 400, 'malformed date refused');
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, academicYear: 'year-26' } })).status, 400, 'malformed academic year refused');

  /* Programme applicability: pin SUB-2 to BS-IT, then ADP-IT refuses. */
  const pin = await req('PUT', '/api/academic/subjects/SUB-2', { ...ADM, body: { programmes: ['BS-IT'] } });
  assert.equal(pin.status, 200, JSON.stringify(pin.json));
  const notApplicable = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-2', programme: 'ADP-IT', semester: '3rd' } });
  assert.equal(notApplicable.status, 400, 'subject not applicable to ADP-IT refused');
  assert.match(notApplicable.json.error, /applies to BS-IT/);
  const applicable = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-2' } });
  assert.equal(applicable.status, 200, 'applicable programme allowed');

  /* A subject of another department cannot be offered to this class
     (the Phase 10A catalogue rule also forbids listing another
     department's programme in its applicability). */
  const crossRefused = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-7' } });
  assert.equal(crossRefused.status, 400, 'English subject for IT class refused');
  assert.match(crossRefused.json.error, /belongs to the English department/);

  /* Deactivated subject cannot be newly offered. */
  await req('POST', '/api/academic/subjects/SUB-3/deactivate', { ...ADM, body: {} });
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-3', semester: '3rd' } })).status, 400, 'deactivated subject refused');

  /* Group must belong to the class scope. */
  const grp = await req('POST', '/api/academic/groups', { ...ADM, body: { name: '4-6', department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '5th', shift: 'Evening' } });
  assert.equal(grp.status, 200, JSON.stringify(grp.json));
  const wrongGroup = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, groupId: grp.json.record.id } });
  assert.equal(wrongGroup.status, 400, '5th-semester group on a 7th-semester offering refused');
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, groupId: 'GRP-999' } })).status, 400, 'unknown group refused');

  /* Rename cascade keeps offering scope names joined. */
  const acad = await req('GET', '/api/academic', ADM);
  const sub2 = acad.json.subjects.find((s) => s.id === 'SUB-2');
  const renamed = await req('PUT', '/api/academic/subjects/SUB-2', { ...ADM, body: { name: 'Database Systems II' } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.ok(renamed.json.cascade.offerings >= 1, 'rename cascaded into offerings');
  const list = await req('GET', '/api/offerings?subjectId=SUB-2', ADM);
  assert.equal(list.json.offerings[0].subjectName, 'Database Systems II');
  const deps = await req('GET', '/api/academic/subjects/SUB-2/dependencies', ADM);
  assert.ok(deps.json.dependencies.offerings >= 1, 'dependency count includes offerings');
  await resetAll();
});

test('phase10b migration dry-run creates nothing; backup carries offerings', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* Dry-run: candidates + blockers reported, zero created. */
  const preview = await req('GET', '/api/offerings/migration-preview', ADM);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.applied, false);
  assert.equal(preview.json.wouldCreate, 0, 'nothing auto-created from ambiguous legacy scopes');
  assert.ok(preview.json.candidates.length >= 1, 'legacy assignments suggest candidates');
  preview.json.candidates.forEach((c) => assert.ok(c.blockers.length >= 1, 'every candidate names its blockers'));
  const after = await req('GET', '/api/offerings', ADM);
  assert.deepEqual(after.json.offerings, [], 'dry-run created nothing');
  assert.equal((await req('GET', '/api/offerings/migration-preview', { token: tokens.t101 })).status, 403, 'preview is Admin/HOD only');

  /* Backup: counts + API snapshot carry exact offering records. */
  const made = await req('POST', '/api/offerings', { ...ADM, body: OFF_BASE });
  assert.equal(made.status, 200);
  const snap = backupLib.buildSnapshot({ method: 'test', source: 'store-layer', data: store.getDB() });
  assert.equal(snap.counts.offerings, 1, 'snapshot counts offerings');
  const apiSnap = await backupLib.snapshotFromApi(base, 'admin', 'Admin#123');
  assert.equal(apiSnap.counts.offerings, 1, 'API backup counts offerings');
  assert.equal(apiSnap.data.offerings[0].id, made.json.offering.id, 'API backup carries the exact offering');
  assert.ok(apiSnap.fidelity.some((f) => /offerings are exact/i.test(f)), 'fidelity note covers offerings');

  /* Records layer round-trip through the fake collection backend:
     replaceAll + list + unique active key. */
  recordsLayer._setBackendForTest(makeFakeRecordsBackend());
  try {
    await recordsLayer.replaceAll({ lectures: [], attendance: [], audit: [], offerings: apiSnap.data.offerings });
    const restored = await recordsLayer.listOfferings();
    assert.equal(restored.length, 1);
    assert.equal(restored[0].subjectId, 'SUB-1');
    const dupTry = await recordsLayer.createOffering({ ...apiSnap.data.offerings[0], id: 'OFF-DUP' });
    assert.equal(dupTry.created, false, 'unique active offering key resolves to the existing record');
  } finally {
    recordsLayer._setBackendForTest(null);
  }
  await resetAll();
});

/* ---------------- Phase 10C: Teaching Assignments ----------------- */
/* Teacher + offering + dates. Dual operation with legacy checkbox
   scopes: effective scope is the UNION, proven below — legacy-only
   teachers keep every access they had, assignment-only teachers gain
   exactly their offering's class, teachers with neither stay denied. */

async function mkOffering(ADM, over = {}) {
  const r = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, ...over } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.offering;
}

test('phase10c assignments: CRUD, permissions, validation, duplicate, workload warn, audit, backup', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const off = await mkOffering(ADM);
  const off2 = await mkOffering(ADM, { subjectId: 'SUB-2' });

  const empty = await req('GET', '/api/teaching-assignments', ADM);
  assert.deepEqual(empty.json.assignments, [], 'assignments start empty');
  assert.equal(empty.json.workloadWarningAssignments, 6, 'default workload warning threshold');

  /* Admin assigns T-101 (IT member) to the offering. */
  const made = await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id, startDate: '2026-09-01', endDate: '2027-01-31' },
  });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  const aId = made.json.assignment.id;
  assert.equal(made.json.assignment.subjectName, 'Programming Fundamentals');
  assert.equal(made.json.assignment.programme, 'BS-IT', 'class scope derived from offering');
  assert.match(made.json.assignment.classLabel, /BS-IT/);

  /* Duplicate active same teacher+offering overlapping → 409. */
  const dup = await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id, startDate: '2026-10-01' },
  });
  assert.equal(dup.status, 409, 'duplicate overlapping assignment refused');
  /* Disjoint period allowed. */
  const disjoint = await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id, startDate: '2027-02-01', endDate: '2027-06-30' },
  });
  assert.equal(disjoint.status, 200, 'disjoint period allowed');
  /* A second teacher on the same offering is allowed (groups/co-teaching).
     (Bilal Ahmed T-102 is a Computer Science member, so the membership
     rule correctly refuses him an IT offering — use an IT teacher.) */
  const mk303 = await req('POST', '/api/teachers', {
    ...ADM, body: { name: 'Second IT Teacher', teacherId: 'T-303', email: 'teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Second#303' },
  });
  assert.equal(mk303.status, 200, JSON.stringify(mk303.json));
  const second = await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-303', email: 'teacher@example.com', offeringId: off.id },
  });
  assert.equal(second.status, 200, JSON.stringify(second.json));

  /* Validations: unknown/inactive teacher, unknown/inactive offering,
     department membership, bad dates. */
  assert.equal((await req('POST', '/api/teaching-assignments', { ...ADM, body: { teacherId: 'T-999', email: 'teacher@example.com', offeringId: off2.id } })).status, 400);
  assert.equal((await req('POST', '/api/teaching-assignments', { ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: 'OFF-999' } })).status, 400);
  const engTeacher = await req('POST', '/api/teachers', {
    ...ADM, body: { name: 'English Only', teacherId: 'T-301', email: 'english.teacher@example.com', department: 'English', shift: 'Morning', password: 'English#301' },
  });
  assert.equal(engTeacher.status, 200, JSON.stringify(engTeacher.json));
  const notMember = await req('POST', '/api/teaching-assignments', { ...ADM, body: { teacherId: 'T-301', email: 'teacher@example.com', offeringId: off2.id } });
  assert.equal(notMember.status, 400, 'teacher outside the department refused');
  assert.match(notMember.json.error, /not a member of the Information Technology department/);
  assert.equal((await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id, startDate: '2027-02-01', endDate: '2027-01-01' },
  })).status, 400, 'end before start refused');
  await req('POST', `/api/offerings/${off2.id}/deactivate`, { ...ADM, body: {} });
  assert.equal((await req('POST', '/api/teaching-assignments', { ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id } })).status, 400, 'inactive offering refused');
  await req('POST', `/api/offerings/${off2.id}/reactivate`, { ...ADM, body: {} });

  /* Permissions: teacher/student cannot write; teacher reads own only. */
  assert.equal((await req('POST', '/api/teaching-assignments', { token: tokens.t101, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id } })).status, 403);
  assert.equal((await req('GET', '/api/teaching-assignments', { token: tokens.student })).status, 403);
  const mine = await req('GET', '/api/teaching-assignments/mine', { token: tokens.t101 });
  assert.equal(mine.status, 200);
  assert.ok(mine.json.assignments.length >= 2 && mine.json.assignments.every((a) => a.teacherId === 'T-101'), 'teacher sees own assignments only');
  const tList = await req('GET', '/api/teaching-assignments?teacherId=T-303', ADM);
  assert.ok(tList.json.assignments.length >= 1 && tList.json.assignments.every((a) => a.teacherId === 'T-303'), 'teacher filter works');

  /* Edit + deactivate/reactivate + audit. */
  const edited = await req('PUT', `/api/teaching-assignments/${aId}`, { ...ADM, body: { endDate: '2027-01-20' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.assignment.endDate, '2027-01-20');
  assert.equal((await req('POST', `/api/teaching-assignments/${aId}/deactivate`, { ...ADM, body: {} })).status, 200);
  const mineAfter = await req('GET', '/api/teaching-assignments/mine', { token: tokens.t101 });
  assert.ok(!mineAfter.json.assignments.some((a) => a.id === aId), 'inactive assignment leaves My Subjects scope');
  assert.equal((await req('POST', `/api/teaching-assignments/${aId}/reactivate`, { ...ADM, body: {} })).status, 200);
  const audit = await req('GET', '/api/audit?limit=200', ADM);
  ['teaching-assignment-create', 'teaching-assignment-update', 'teaching-assignment-deactivate', 'teaching-assignment-reactivate']
    .forEach((t) => assert.ok(audit.json.audit.some((x) => x.type === t), `audit carries ${t}`));

  /* Workload warn-only: threshold 1 → second overlapping assignment
     warns (409 WORKLOAD_WARNING), override succeeds and is audited. */
  const setW = await req('POST', '/api/settings', { ...ADM, body: { workloadWarningAssignments: 1 } });
  assert.equal(setW.status, 200, JSON.stringify(setW.json));
  assert.equal(setW.json.workloadWarningAssignments, 1);
  const warn = await req('POST', '/api/teaching-assignments', { ...ADM, body: { teacherId: 'T-303', email: 'teacher@example.com', offeringId: off2.id } });
  assert.equal(warn.status, 409, 'workload warning blocks until confirmed');
  assert.equal(warn.json.code, 'WORKLOAD_WARNING');
  const overridden = await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-303', email: 'teacher@example.com', offeringId: off2.id, workloadOverride: true },
  });
  assert.equal(overridden.status, 200, 'Admin override assigns anyway');
  assert.equal(overridden.json.assignment.workloadOverride, true);
  await req('POST', '/api/settings', { ...ADM, body: { workloadWarningAssignments: 6 } });

  /* Backup carries teaching assignments exactly (store + API). */
  const snap = backupLib.buildSnapshot({ method: 'test', source: 'store-layer', data: store.getDB() });
  assert.ok(snap.counts.teachingAssignments >= 4, 'snapshot counts teaching assignments');
  const apiSnap = await backupLib.snapshotFromApi(base, 'admin', 'Admin#123');
  assert.equal(apiSnap.counts.teachingAssignments, snap.counts.teachingAssignments, 'API backup counts assignments');
  assert.ok(apiSnap.data.teachingAssignments.some((a) => a.id === aId), 'API backup carries the exact assignment');
  recordsLayer._setBackendForTest(makeFakeRecordsBackend());
  try {
    await recordsLayer.replaceAll({ lectures: [], attendance: [], audit: [], offerings: [], teachingAssignments: apiSnap.data.teachingAssignments });
    assert.equal((await recordsLayer.listTeachingAssignments()).length, snap.counts.teachingAssignments);
    const dupTry = await recordsLayer.createTeachingAssignment({ ...apiSnap.data.teachingAssignments.find((a) => a.active !== false), id: 'TA-DUP' });
    assert.equal(dupTry.created, false, 'unique active assignment key resolves to existing');
  } finally { recordsLayer._setBackendForTest(null); }
  await resetAll();
});

test('phase10c dual scope: legacy intact, assignment-only teacher gains exact class, neither denied', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* Legacy-only baseline: T-101/T-102 bootstrap scope before 10C data. */
  const bootBefore = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  const studentsBefore = bootBefore.json.students.map((s) => s.id).sort();

  /* Assignment-only teacher: no legacy checkbox scopes at all. */
  const mk = await req('POST', '/api/teachers', {
    ...ADM,
    body: { name: 'Assignment Only', teacherId: 'T-302', email: 'teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Assign#302' },
  });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const t302 = await loginTeacher('T-302', 'Assign#302');
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: t302, body: { currentPassword: 'Assign#302', newPassword: 'AssignChanged#302' },
  })).status, 200, 'forced password change clears the gate');
  const bootNone = await req('GET', '/api/bootstrap', { token: t302 });
  assert.equal(bootNone.json.students.length, 0, 'no scope → no students');

  const off = await mkOffering(ADM);
  const assign = await req('POST', '/api/teaching-assignments', { ...ADM, body: { teacherId: 'T-302', email: 'teacher@example.com', offeringId: off.id } });
  assert.equal(assign.status, 200, JSON.stringify(assign.json));

  const bootAfter = await req('GET', '/api/bootstrap', { token: t302 });
  assert.ok(bootAfter.json.students.length > 0, 'assignment grants the class students');
  assert.ok(bootAfter.json.students.every((s) => s.department === 'Information Technology'
    && s.program === 'BS-IT' && s.semester === '7th' && s.session === '2023-2027' && s.shift === 'Evening'),
  'assignment scope is the exact offering class, nothing wider');
  const offs = await req('GET', '/api/offerings', { token: t302 });
  assert.ok(offs.json.offerings.some((o) => o.id === off.id), 'assignment teacher sees his offering');
  const dash = await req('GET', '/api/dashboard/class-attendance', { token: t302 });
  assert.equal(dash.status, 200);
  assert.ok(dash.json.classes.length >= 1, 'dashboard shows his class');
  assert.ok(dash.json.classes.every((c) => c.department === 'Information Technology'), 'dashboard scoped to assignment');

  /* Timetable lecture for the assignment teacher: roster + marking work. */
  const entry = await req('POST', '/api/timetable', {
    ...ADM,
    body: {
      ...TT_BASE(), teacherId: 'T-302', email: 'teacher@example.com', offeringId: off.id,
      teachingAssignmentId: assign.json.assignment.id, subjectId: 'SUB-1',
      effectiveFrom: p4today(), effectiveTo: p4today(),
    },
  });
  assert.equal(entry.status, 200, JSON.stringify(entry.json));
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-302', ADM);
  const lec = mine.json.lectures.find((l) => l.date === p4today() && l.teacherId === 'T-302');
  assert.ok(lec, 'lecture generated for assignment teacher');
  assert.equal(lec.offeringId, off.id);
  assert.equal((await req('POST', `/api/lectures/${lec.id}/open`, { token: t302 })).status, 200, 'assignment teacher opens his lecture');
  const roster = await req('POST', '/api/lectures/roster', { ...({ token: t302 }), body: { lectureId: lec.id } });
  assert.equal(roster.status, 200, JSON.stringify(roster.json));
  assert.ok(roster.json.roster.length > 0);
  const mark = await req('POST', '/api/attendance/mark', {
    token: t302, body: { lectureId: lec.id, studentId: roster.json.roster[0].id, status: 'Present' },
  });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));

  /* A teacher with neither scope for this class is still denied. */
  const denied = await req('POST', '/api/lectures/roster', { ...({ token: tokens.t102 }), body: { lectureId: lec.id } });
  assert.ok([403, 404].includes(denied.status), `unassigned teacher denied roster (${denied.status})`);

  /* Legacy scopes untouched: T-101 sees exactly what he saw before. */
  const bootLegacy = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.deepEqual(bootLegacy.json.students.map((s) => s.id).sort(), studentsBefore,
    'legacy teacher scope unchanged by 10C (equivalence)');
  const adminBoot = await req('GET', '/api/bootstrap', ADM);
  const t101rec = adminBoot.json.teachers.find((t) => t.teacherId === 'T-101');
  assert.ok(Array.isArray(t101rec.assignments) && t101rec.assignments.length > 0, 'legacy checkbox scopes preserved');
  await resetAll();
});

test('phase10c timetable groups: disjoint groups parallel, overlapping group conflicts, exact roster', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const mkGroup = async (name) => {
    const r = await req('POST', '/api/academic/groups', {
      ...ADM,
      body: { name, department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.record;
  };
  const g13 = await mkGroup('1-3');
  const g46 = await mkGroup('4-6');
  const g25 = await mkGroup('2-5');
  const mkStu = async (roll, groupId) => {
    const r = await req('POST', '/api/students', {
      ...ADM,
      body: {
        name: `Group ${roll}`, collegeRoll: roll, gcRoll: `12${roll}`, phone: '0300-0001300', email: `s${roll}@example.com`,
        ...SCOPE, program: 'BS-IT', semester: '7th', groupId,
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.student;
  };
  const stuA = await mkStu('249201', g13.id);
  const stuB = await mkStu('249202', g46.id);

  const baseEntry = { ...TT_BASE(), effectiveFrom: p4today(), effectiveTo: p4today() };
  const e1 = await req('POST', '/api/timetable', { ...ADM, body: { ...baseEntry, groupId: g13.id } });
  assert.equal(e1.status, 200, JSON.stringify(e1.json));
  /* Same teacher, same time, same room — disjoint group 4-6: allowed
     (the paper timetable itself runs groups in parallel). */
  const e2 = await req('POST', '/api/timetable', { ...ADM, body: { ...baseEntry, groupId: g46.id } });
  assert.equal(e2.status, 200, `disjoint groups may run in parallel: ${JSON.stringify(e2.json)}`);
  /* Overlapping group 2-5 at the same time: conflict. */
  const e3 = await req('POST', '/api/timetable', { ...ADM, body: { ...baseEntry, groupId: g25.id, room: 'Lab 2' } });
  assert.equal(e3.status, 409, 'overlapping group conflicts');
  /* Whole-class entry overlaps every group. */
  const e4 = await req('POST', '/api/timetable', { ...ADM, body: { ...baseEntry, room: 'Lab 3' } });
  assert.equal(e4.status, 409, 'whole-class entry conflicts with group entries');

  /* Two distinct lectures, exact group rosters. */
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-101', ADM);
  const todays = mine.json.lectures.filter((l) => l.date === p4today() && l.subject === SUBJ);
  const lecA = todays.find((l) => l.groupId === g13.id);
  const lecB = todays.find((l) => l.groupId === g46.id);
  assert.ok(lecA && lecB && lecA.id !== lecB.id, 'parallel group lectures are distinct records');
  const rosterA = await req('POST', '/api/lectures/roster', { ...(ADM), body: { lectureId: lecA.id } });
  const idsA = rosterA.json.roster.map((r) => r.id);
  assert.ok(idsA.includes(stuA.id) && !idsA.includes(stuB.id), 'roster A holds group 1-3 only');
  const rosterB = await req('POST', '/api/lectures/roster', { ...(ADM), body: { lectureId: lecB.id } });
  const idsB = rosterB.json.roster.map((r) => r.id);
  assert.ok(idsB.includes(stuB.id) && !idsB.includes(stuA.id), 'roster B holds group 4-6 only');
  await resetAll();
});

async function seedDemoAll(ADM) {
  const results = {};
  for (const phase of ['academic', 'people', 'offerings', 'assignments']) {
    const r = await req('POST', '/api/admin/demo-data/seed', { ...ADM, body: { confirm: 'SEED DEMO DATA', phase } });
    assert.equal(r.status, 200, `${phase}: ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.json.errors, [], `${phase} errors`);
    results[phase] = r.json;
  }
  let offset = 0;
  for (;;) {
    const r = await req('POST', '/api/admin/demo-data/seed', {
      ...ADM, body: { confirm: 'SEED DEMO DATA', phase: 'timetable', offset, limit: 50 },
    });
    assert.equal(r.status, 200, `timetable@${offset}: ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.json.errors, [], `timetable@${offset} errors`);
    if (r.json.done) { results.timetable = r.json; break; }
    offset = r.json.nextOffset;
  }
  return results;
}

test('phase10c demo seed: college timetable loads, idempotent, demo teacher marks exact group', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const before = await req('GET', '/api/admin/demo-data/status', ADM);
  assert.equal(before.status, 200);
  assert.equal(before.json.seeded, false);
  assert.equal((await req('GET', '/api/admin/demo-data/status', { token: tokens.t101 })).status, 403, 'demo status is Super Admin only');
  assert.equal((await req('POST', '/api/admin/demo-data/seed', { ...ADM, body: { phase: 'academic' } })).status, 400, 'seed needs explicit confirm');

  const dashBefore = await req('GET', '/api/dashboard/class-attendance', ADM);
  const sumBefore = (k) => dashBefore.json.classes.reduce((a, c) => a + c[k], 0);
  await seedDemoAll(ADM);
  const st = await req('GET', '/api/admin/demo-data/status', ADM);
  assert.equal(st.json.seeded, true);
  assert.equal(st.json.demo.teachers, 36, '35 named teachers + Project');
  assert.equal(st.json.demo.students, 110, '2 demo students x 55 group scopes');
  assert.equal(st.json.demo.subjects, 93, 'per-department catalogue entries (THQ per department)');
  assert.equal(st.json.demo.offerings, 99);
  assert.equal(st.json.demo.teachingAssignments, 99);
  assert.equal(st.json.demo.timetableEntries, 500, '100 cells x Mon-Fri');
  assert.ok(st.json.demo.lectures > 0, 'coming lectures generated');
  assert.equal(st.json.demo.attendance, 0, 'no fabricated attendance history');

  /* Spot-check the sheet: CIT-650 in Inf. Tech 7th, THQ-611 across departments. */
  const cit = await req('GET', '/api/teaching-assignments?search=CIT-650', ADM);
  assert.ok(cit.json.assignments.some((a) => a.department === 'Information Technology' && a.semester === '7th'),
    'CIT-650 assignment exists in IT 7th');
  const thq = await req('GET', '/api/offerings?search=THQ-611', ADM);
  assert.ok(thq.json.offerings.length >= 10, 'THQ-611 offered per department, rule not relaxed');

  /* Idempotent: a full re-run creates nothing new. */
  const again = await seedDemoAll(ADM);
  ['academic', 'people', 'offerings', 'assignments'].forEach((phase) => {
    Object.entries(again[phase].created).forEach(([k, v]) => assert.equal(v, 0, `re-run ${phase}.${k} creates nothing`));
  });
  const st2 = await req('GET', '/api/admin/demo-data/status', ADM);
  assert.deepEqual(st2.json.demo, st.json.demo, 'counts identical after re-seed');

  /* Demo teacher login (mustChangePassword) + open/mark own lecture.
     First demo teacher T-901 teaches Applied Psychology; use whichever
     demo teacher has a lecture today/soonest via admin lecture list. */
  const boot = await req('GET', '/api/bootstrap', ADM);
  const demoTeacher = boot.json.teachers.find((t) => t.teacherId === 'T-901');
  assert.ok(demoTeacher, 'demo teacher T-901 exists');
  const login = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-901', email: 'phone.teacher@example.com', password: 'Demo#901' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  assert.equal(login.json.teacher.mustChangePassword, true, 'demo teacher must change password');
  /* Change it (forced) then exercise scope. */
  const changed = await req('POST', '/api/auth/change-password', {
    token: login.json.token, body: { currentPassword: 'Demo#901', newPassword: 'DemoChanged#901' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  const t901 = login.json.token;
  const myAssignments = await req('GET', '/api/teaching-assignments/mine', { token: t901 });
  assert.ok(myAssignments.json.assignments.length >= 1, 'demo teacher sees his teaching assignments');
  const myBoot = await req('GET', '/api/bootstrap', { token: t901 });
  assert.ok(myBoot.json.students.length > 0, 'demo teacher sees his class students');
  assert.ok(myBoot.json.students.every((s) => String(s.collegeRoll).startsWith('990')),
    'demo teacher scope contains demo students only');

  /* Open + mark one of his generated lectures; roster is exact group. */
  const lectures = await req('GET', '/api/lectures/mine?teacherId=T-901&all=1', ADM);
  const upcoming = (lectures.json.lectures || [])
    .filter((l) => l.status === 'Scheduled')
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))[0];
  assert.ok(upcoming, 'demo teacher has a generated Scheduled lecture');
  assert.equal((await req('POST', `/api/lectures/${upcoming.id}/open`, { token: t901 })).status, 200);
  const roster = await req('POST', '/api/lectures/roster', { ...({ token: t901 }), body: { lectureId: upcoming.id } });
  assert.equal(roster.status, 200, JSON.stringify(roster.json));
  assert.ok(roster.json.roster.length >= 1 && roster.json.roster.length <= 4,
    `exact group roster is small (${roster.json.roster.length})`);
  const mark = await req('POST', '/api/attendance/mark', {
    token: t901, body: { lectureId: upcoming.id, studentId: roster.json.roster[0].id, status: 'Present' },
  });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));

  /* Dashboard class-wise now shows the seeded classes, and demo
     students do NOT inherit legacy denominators (totals move only by
     the one demo lecture marked above: +1 attended / +2 eligible for
     its exact group of 2). */
  const dash = await req('GET', '/api/dashboard/class-attendance', ADM);
  assert.ok(dash.json.classes.length >= 10, `dashboard shows seeded classes (${dash.json.classes.length})`);
  const sumAfter = (k) => dash.json.classes.reduce((a, c) => a + c[k], 0);
  assert.equal(sumAfter('attended'), sumBefore('attended') + 1, 'only the marked demo lecture adds attended');
  assert.equal(sumAfter('eligible'), sumBefore('eligible') + 2, 'only the exact demo group adds eligible');
  await resetAll();
});

test('phase10c demo removal: only demo records go, pre-demo state restored', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const countsOf = async () => {
    const boot = await req('GET', '/api/bootstrap', ADM);
    const offs = await req('GET', '/api/offerings', ADM);
    const tas = await req('GET', '/api/teaching-assignments', ADM);
    const tt = await req('GET', '/api/timetable', ADM);
    const acad = await req('GET', '/api/academic', ADM);
    return {
      teachers: boot.json.teachers.length,
      students: boot.json.students.length,
      subjects: boot.json.subjects.length,
      offerings: offs.json.offerings.length,
      assignments: tas.json.assignments.length,
      timetable: (tt.json.entries || tt.json.timetable || []).length,
      departments: acad.json.departments.length,
      programmes: acad.json.programmes.length,
      groups: acad.json.groups.length,
      rooms: acad.json.rooms.length,
    };
  };
  const pre = await countsOf();
  const dashPre = await req('GET', '/api/dashboard/class-attendance', ADM);

  await seedDemoAll(ADM);
  /* Mark one demo attendance so removal must clean it too. */
  const lectures = await req('GET', '/api/lectures/mine?teacherId=T-901&all=1', ADM);
  const upcoming = (lectures.json.lectures || []).filter((l) => l.status === 'Scheduled')
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))[0];
  assert.ok(upcoming);
  assert.equal((await req('POST', `/api/lectures/${upcoming.id}/open`, ADM)).status, 200);
  const roster = await req('POST', '/api/lectures/roster', { ...(ADM), body: { lectureId: upcoming.id } });
  assert.equal((await req('POST', '/api/attendance/mark', {
    ...ADM, body: { lectureId: upcoming.id, teacherId: 'T-901', email: 'phone.teacher@example.com', studentId: roster.json.roster[0].id, status: 'Present' },
  })).status, 200);

  assert.equal((await req('POST', '/api/admin/demo-data/remove', { ...ADM, body: {} })).status, 400, 'removal needs explicit confirm');
  assert.equal((await req('POST', '/api/admin/demo-data/remove', { token: tokens.t101, body: { confirm: 'REMOVE DEMO DATA' } })).status, 403, 'removal is Super Admin only');
  const removed = await req('POST', '/api/admin/demo-data/remove', { ...ADM, body: { confirm: 'REMOVE DEMO DATA' } });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.json.removed.teachers, 36);
  assert.equal(removed.json.removed.students, 110);
  assert.equal(removed.json.removed.offerings, 99);
  assert.equal(removed.json.removed.teachingAssignments, 99);
  assert.equal(removed.json.removed.timetableEntries, 500);
  assert.ok(removed.json.removed.attendance >= 1, 'demo attendance removed with its lecture');

  const post = await countsOf();
  assert.deepEqual(post, pre, 'counts restored to pre-demo state');
  const st = await req('GET', '/api/admin/demo-data/status', ADM);
  assert.equal(st.json.seeded, false);
  assert.equal(Object.values(st.json.demo).reduce((a, b) => a + b, 0), 0, 'zero demo records remain');
  const dashPost = await req('GET', '/api/dashboard/class-attendance', ADM);
  const sum = (d, k) => d.json.classes.reduce((a, c) => a + c[k], 0);
  assert.equal(sum(dashPost, 'attended'), sum(dashPre, 'attended'), 'attendance totals restored');
  assert.equal(sum(dashPost, 'eligible'), sum(dashPre, 'eligible'), 'eligible totals restored');
  /* Real demo logins still work; demo-teacher login is gone. */
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-901', email: 'phone.teacher@example.com', password: 'Demo#901' } })).status, 401);
  await resetAll();
});

/* Phase 10D: timetable builder — draft/publish/revisions, assignment
   verification, day-block + Friday generation, role visibility. */
test('phase10d draft invisibility: draft generates nothing, teacher/student cannot see it', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const draft = await req('POST', '/api/timetable', {
    ...ADM, body: { ...TT_BASE(), status: 'draft', period: 7, lectureType: 'Practical', startTime: '13:30', endTime: '14:20' },
  });
  assert.equal(draft.status, 200, JSON.stringify(draft.json));
  assert.equal(draft.json.entry.status, 'draft');
  assert.equal(draft.json.entry.period, 7);
  assert.equal(draft.json.entry.lectureType, 'Practical');
  assert.equal(draft.json.generation.created, 0, 'draft generates no lectures');
  const adminList = await req('GET', '/api/timetable', ADM);
  assert.equal(adminList.json.draftCount, 1, 'admin sees the draft count');
  const teacherMine = await req('GET', '/api/timetable/mine', { token: tokens.t101 });
  assert.equal(teacherMine.status, 200);
  assert.ok(!teacherMine.json.timetable.some((e) => e.id === draft.json.entry.id), 'teacher cannot see draft');
  const studentMine = await req('GET', '/api/timetable/mine', { token: tokens.student });
  assert.equal(studentMine.status, 200);
  assert.ok(!studentMine.json.timetable.some((e) => e.id === draft.json.entry.id), 'student cannot see draft');
  /* Permissions: teacher/student cannot create or publish. */
  assert.equal((await req('POST', '/api/timetable', { token: tokens.t101, body: TT_BASE() })).status, 403);
  assert.equal((await req('POST', '/api/timetable/publish', { token: tokens.t101, body: {} })).status, 403);
  assert.equal((await req('POST', '/api/timetable/publish', { token: tokens.student, body: {} })).status, 403);
  await resetAll();
});

test('phase10d publish: lectures generate, teacher notified, publication + audit recorded, mine visible', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const mk = async (day, startTime, endTime, period) => {
    const r = await req('POST', '/api/timetable', {
      ...ADM, body: { ...TT_BASE(), day, startTime, endTime, period, status: 'draft', effectiveFrom: p4today(), effectiveTo: p4plus(13) },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.entry;
  };
  /* Mon-Wed block (same period/time) + Friday at Friday timings. */
  await mk('Monday', '13:30', '14:20', 7);
  await mk('Tuesday', '13:30', '14:20', 7);
  await mk('Wednesday', '13:30', '14:20', 7);
  const fri = await mk('Friday', '13:20', '14:00', 7);
  const pub = await req('POST', '/api/timetable/publish', { ...ADM, body: {} });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  assert.equal(pub.json.published, 4, 'all four drafts published');
  assert.ok(pub.json.publication.id.startsWith('PUB-'), 'publication record id');
  assert.ok(pub.json.generation.created > 0, 'publish generates lectures');
  const list = await req('GET', '/api/timetable', ADM);
  assert.equal(list.json.draftCount, 0);
  assert.equal(list.json.publications[0].id, pub.json.publication.id, 'publication history listed');
  assert.ok(list.json.timetable.every((e) => e.status === 'published' && e.publishedAt), 'published stamps set');
  /* Teacher notified once, sees published in My Timetable. */
  const notifs = await req('GET', '/api/notifications?limit=50', { token: tokens.t101 });
  assert.ok(notifs.json.notifications.some((n) => n.type === 'timetable-published'), 'teacher notified on publish');
  const teacherMine = await req('GET', '/api/timetable/mine', { token: tokens.t101 });
  assert.equal(teacherMine.json.timetable.length, 4, 'teacher sees own published entries');
  const studentMine = await req('GET', '/api/timetable/mine', { token: tokens.student });
  assert.equal(studentMine.json.timetable.length, 4, 'student sees own class published entries');
  /* Friday lectures carry Friday timings; Mon-Wed only on their days. */
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-101', ADM);
  const gen = mine.json.lectures.filter((l) => l.timetableId);
  assert.ok(gen.length > 0);
  const friLecs = gen.filter((l) => l.timetableId === fri.id);
  assert.ok(friLecs.length > 0 && friLecs.every((l) => l.startTime === '13:20' && l.endTime === '14:00'), 'Friday timings applied');
  const dayName = (d) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(`${d}T12:00:00Z`).getUTCDay()];
  assert.ok(gen.every((l) => ['Monday', 'Tuesday', 'Wednesday', 'Friday'].includes(dayName(l.date))), 'day-block generates only on its days');
  /* Idempotent: publishing again with no drafts is a clear 400; regenerate creates nothing new. */
  assert.equal((await req('POST', '/api/timetable/publish', { ...ADM, body: {} })).status, 400);
  const regen = await req('POST', `/api/timetable/${fri.id}/generate`, { ...ADM, body: {} });
  assert.equal(regen.json.generation.created, 0, 'generation idempotent');
  const audit = await req('GET', '/api/audit?limit=200', ADM);
  assert.ok(audit.json.audit.some((x) => x.type === 'timetable-publish'), 'publish audited');
  await resetAll();
});

test('phase10d revisions: editing published snapshots history; draft edit is free', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const created = await req('POST', '/api/timetable', { ...ADM, body: { ...TT_BASE(), room: '24' } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.entry.status, 'published', 'legacy create stays published');
  assert.equal(created.json.entry.revision, 1);
  const id = created.json.entry.id;
  const edited = await req('PUT', `/api/timetable/${id}`, { ...ADM, body: { ...TT_BASE(), room: '25' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.entry.revision, 2, 'published edit bumps revision');
  assert.equal(edited.json.entry.revisions.length, 1, 'previous revision preserved');
  assert.equal(edited.json.entry.revisions[0].room, '24', 'snapshot holds old room');
  const audit = await req('GET', '/api/audit?limit=200', ADM);
  assert.ok(audit.json.audit.some((x) => x.type === 'timetable-revision'), 'revision audited');
  await resetAll();
});

test('phase10d assignment verification: offering needs active assignment; legacy warns; date bounds', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const off = await mkOffering(ADM);
  /* Simplified structure (2026-12-16): no separate Teaching
     Assignments step — scheduling directly auto-creates/links the
     internal assignment, so this now succeeds. */
  const refused = await req('POST', '/api/timetable', {
    ...ADM, body: { ...TT_BASE(), offeringId: off.id, status: 'draft' },
  });
  assert.equal(refused.status, 200, JSON.stringify(refused.json));
  assert.ok(refused.json.entry.teachingAssignmentId, 'assignment auto-created from timetable entry');
  await resetAll();
  const ADM2 = { token: tokens.admin };
  const off2 = await mkOffering(ADM2);
  /* Assign, then scheduling auto-links the assignment. */
  const asg = await req('POST', '/api/teaching-assignments', {
    ...ADM2, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off2.id, startDate: '2026-09-01', endDate: '2027-01-31' },
  });
  assert.equal(asg.status, 200, JSON.stringify(asg.json));
  const ok = await req('POST', '/api/timetable', {
    ...ADM2, body: { ...TT_BASE(), offeringId: off2.id, status: 'draft', effectiveFrom: '2026-10-05', effectiveTo: '2026-12-31' },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.entry.teachingAssignmentId, asg.json.assignment.id, 'assignment auto-linked');
  /* Outside assignment dates → refused. */
  const outside = await req('POST', '/api/timetable', {
    ...ADM2, body: { ...TT_BASE(), day: 'Saturday', offeringId: off2.id, teachingAssignmentId: asg.json.assignment.id, status: 'draft', effectiveFrom: '2027-03-01', effectiveTo: '2027-05-31' },
  });
  assert.equal(outside.status, 400, 'outside assignment dates refused');
  assert.match(outside.json.error, /outside the teaching assignment dates/);
  /* Legacy entry without offering still works, with a warning. */
  const legacy = await req('POST', '/api/timetable', {
    ...ADM2, body: { ...TT_BASE(), day: 'Saturday', startTime: '15:10', endTime: '16:00', room: '26', status: 'draft' },
  });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
  assert.ok(legacy.json.entry.teachingAssignmentId, 'direct entry auto-links internal assignment');
  /* Invalid period / lecture type refused. */
  assert.equal((await req('POST', '/api/timetable', { ...ADM2, body: { ...TT_BASE(), day: 'Saturday', startTime: '16:00', endTime: '16:50', period: 99, status: 'draft' } })).status, 400);
  assert.equal((await req('POST', '/api/timetable', { ...ADM2, body: { ...TT_BASE(), day: 'Saturday', startTime: '16:00', endTime: '16:50', lectureType: 'Seminar', status: 'draft' } })).status, 400);
  await resetAll();
});

test('phase10d conflicts still enforced for drafts (teacher/class/room/duplicate)', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const base = { ...TT_BASE(), status: 'draft' };
  assert.equal((await req('POST', '/api/timetable', { ...ADM, body: base })).status, 200);
  assert.equal((await req('POST', '/api/timetable', { ...ADM, body: base })).status, 409, 'duplicate draft refused');
  const teacherClash = await req('POST', '/api/timetable', {
    ...ADM, body: { ...base, department: 'Computer Science', programme: 'BS-CS', room: '99' },
  });
  assert.equal(teacherClash.status, 409, 'teacher double-booking refused');
  assert.match(teacherClash.json.error, /Teacher conflict/);
  const roomClash = await req('POST', '/api/timetable', {
    ...ADM, body: { ...base, department: 'Computer Science', programme: 'BS-CS', teacherId: 'T-102' },
  });
  assert.equal(roomClash.status, 409, 'room double-booking refused');
  assert.match(roomClash.json.error, /Room conflict/);
  await resetAll();
});

test('phase10d+ teacher attendance: HOD marks, unique per day, past-date reason, permissions, summary, export', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const today = p4today();
  const month = today.slice(0, 7);
  /* Register lists active teachers unmarked. */
  const reg = await req('GET', `/api/teacher-attendance?date=${today}`, ADM);
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  assert.ok(reg.json.teachers.length >= 2 && reg.json.teachers.every((t) => t.status === null), 'starts unmarked');
  /* Bulk mark. */
  const marked = await req('POST', '/api/teacher-attendance', {
    ...ADM, body: { date: today, marks: [
      { teacherId: 'T-101', email: 'teacher@example.com', status: 'Present' },
      { teacherId: 'T-102', email: 'teacher@example.com', status: 'Late', remarks: 'Traffic' },
    ] },
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.json));
  assert.equal(marked.json.created, 2);
  /* Re-mark same day updates the SAME record (unique teacher+date). */
  const remark = await req('POST', '/api/teacher-attendance', {
    ...ADM, body: { date: today, marks: [{ teacherId: 'T-102', email: 'teacher@example.com', status: 'Present' }] },
  });
  assert.equal(remark.json.updated, 1, 'same-day change updates in place');
  const all = await req('GET', '/api/teacher-attendance?all=1', ADM);
  assert.equal(all.json.records.filter((r) => r.teacherId === 'T-102' && r.date === today).length, 1, 'one record per teacher per day');
  assert.equal(all.json.records.find((r) => r.teacherId === 'T-102').history.length, 1, 'change history kept');
  /* Validation: bad status, unknown teacher, future date. */
  assert.equal((await req('POST', '/api/teacher-attendance', { ...ADM, body: { date: today, marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Holiday' }] } })).status, 400);
  assert.equal((await req('POST', '/api/teacher-attendance', { ...ADM, body: { date: today, marks: [{ teacherId: 'T-999', email: 'teacher@example.com', status: 'Present' }] } })).status, 400);
  assert.equal((await req('POST', '/api/teacher-attendance', { ...ADM, body: { date: p4plus(3), marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Present' }] } })).status, 400, 'future date refused');
  /* Past date: first mark allowed, CHANGE requires reason. */
  const past = p4plus(-2);
  assert.equal((await req('POST', '/api/teacher-attendance', { ...ADM, body: { date: past, marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Absent' }] } })).status, 200);
  const noReason = await req('POST', '/api/teacher-attendance', { ...ADM, body: { date: past, marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Leave' }] } });
  assert.equal(noReason.status, 400, 'past-date change without reason refused');
  assert.match(noReason.json.error, /requires a reason/);
  const withReason = await req('POST', '/api/teacher-attendance', { ...ADM, body: { date: past, reason: 'Leave application approved', marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Leave' }] } });
  assert.equal(withReason.status, 200, JSON.stringify(withReason.json));
  /* Permissions: teacher cannot mark/read register; student nothing. */
  assert.equal((await req('POST', '/api/teacher-attendance', { token: tokens.t101, body: { date: today, marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Present' }] } })).status, 403);
  assert.equal((await req('GET', `/api/teacher-attendance?date=${today}`, { token: tokens.t101 })).status, 403);
  assert.equal((await req('GET', '/api/teacher-attendance/mine', { token: tokens.student })).status, 403);
  assert.equal((await req('GET', '/api/teacher-attendance/summary', { token: tokens.t101 })).status, 403);
  /* Teacher sees own only + monthly summary maths. */
  const mine = await req('GET', `/api/teacher-attendance/mine?month=${month}`, { token: tokens.t101 });
  assert.equal(mine.status, 200);
  assert.ok(mine.json.records.every((r) => r.teacherId === 'T-101'), 'own records only');
  /* T-101 this month: today Present + (past Leave if same month). */
  const expectedTotal = past.startsWith(month) ? 2 : 1;
  assert.equal(mine.json.summary.total, expectedTotal);
  assert.equal(mine.json.summary.percentage, 100, '(Present+Late)/(Total-Leave)');
  /* Admin monthly summary + CSV export + audit. */
  const summary = await req('GET', `/api/teacher-attendance/summary?month=${month}`, ADM);
  assert.equal(summary.status, 200);
  const row101 = summary.json.rows.find((r) => r.teacherId === 'T-101');
  assert.equal(row101.Present, 1);
  const exp = await req('GET', `/api/teacher-attendance/export?month=${month}`, ADM);
  assert.equal(exp.status, 200);
  assert.match(exp.text, /Date,Teacher ID,Teacher,Department,Status/);
  assert.match(exp.text, /T-101/);
  const audit = await req('GET', '/api/audit?limit=200', ADM);
  assert.ok(audit.json.audit.some((x) => x.type === 'teacher-attendance-mark'), 'marks audited');
  assert.ok(audit.json.audit.some((x) => x.type === 'teacher-attendance-export'), 'export audited');
  /* Backup carries teacher attendance (store + API). */
  const snap = backupLib.buildSnapshot({ method: 'test', source: 'store-layer', data: store.getDB() });
  assert.ok(snap.counts.teacherAttendance >= 2, 'snapshot counts teacher attendance');
  const apiSnap = await backupLib.snapshotFromApi(base, 'admin', 'Admin#123');
  assert.equal(apiSnap.counts.teacherAttendance, snap.counts.teacherAttendance, 'API backup counts teacher attendance');
  await resetAll();
});

/* Perf (2026-12-10): one dashboard request. The home payload must
   agree EXACTLY with the individual endpoints it replaces (totals
   cannot move), stay role-scoped, and never ship the whole audit
   log to the dashboard. */
test('perf dashboard/home: one payload, identical totals, role-scoped, audit capped', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const home = await req('GET', '/api/dashboard/home', ADM);
  assert.equal(home.status, 200);
  const ov = await req('GET', '/api/overview', ADM);
  assert.deepEqual(home.json.overview, (({ ok, ...rest }) => rest)(ov.json), 'overview identical to /api/overview');
  const ca = await req('GET', '/api/dashboard/class-attendance', ADM);
  assert.deepEqual(home.json.classAttendance, (({ ok, ...rest }) => rest)(ca.json), 'class-attendance identical');
  assert.equal(home.json.overview.overall.percentage, 83.6, 'overall percentage unchanged (seed baseline)');
  assert.ok(Array.isArray(home.json.todayLectures), 'today lectures present');
  assert.ok(Array.isArray(home.json.series.week) && Array.isArray(home.json.series.month), 'series week+month');
  assert.ok(home.json.news.length <= 3, 'news capped at 3');
  assert.ok(home.json.activity.audit.length <= 3, 'recent audit capped at 3');
  assert.ok(home.json.activity.leaves.length <= 4, 'recent leaves capped at 4');
  const absent = await req('GET', '/api/reports/absent-today', ADM);
  assert.equal(home.json.absentToday, (absent.json.absent || []).length, 'absent-today count identical');
  const tHome = await req('GET', '/api/dashboard/home', { token: tokens.t101 });
  assert.equal(tHome.status, 200, 'teacher home ok');
  assert.deepEqual(tHome.json.activity.audit, [], 'teacher gets no audit activity');
  assert.ok(tHome.json.todayLectures.every((l) => l.teacherId === 'T-101'), 'teacher lectures own only');
  assert.equal((await req('GET', '/api/dashboard/home', { token: tokens.student })).status, 403, 'student refused');
});

/* Phase 10F: role interfaces + Teachers-screen split. The new
   server surface is Assign Teacher & Schedule (atomic assignment +
   timetable entries) and teacher names on offerings (Student
   My Subjects). Legacy checkbox scopes must keep working. */
test('phase10f assign-and-schedule: assignment + Mon-Wed entries in one flow, draft invisible, audit', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const off = await req('POST', '/api/offerings', { ...ADM, body: OFF_BASE });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const offeringId = off.json.offering.id;
  const body = {
    teacherId: 'T-101', email: 'teacher@example.com', offeringId, room: '24', lectureType: 'Theory',
    effectiveFrom: p4today(), effectiveTo: p4plus(40), status: 'draft',
    schedule: [
      { day: 'Monday', period: 7, startTime: '13:30', endTime: '14:20' },
      { day: 'Tuesday', period: 7, startTime: '13:30', endTime: '14:20' },
      { day: 'Wednesday', period: 7, startTime: '13:30', endTime: '14:20' },
    ],
  };
  /* Permissions: teacher/student cannot run the flow. */
  assert.equal((await req('POST', '/api/assign-and-schedule', { token: tokens.t101, body })).status, 403);
  assert.equal((await req('POST', '/api/assign-and-schedule', { token: tokens.student, body })).status, 403);
  const r = await req('POST', '/api/assign-and-schedule', { ...ADM, body });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.assignmentCreated, true, 'assignment created in the same flow');
  assert.equal(r.json.assignment.teacherId, 'T-101');
  assert.equal(r.json.entries.length, 3, 'three day-block entries');
  assert.ok(r.json.entries.every((e) => e.teachingAssignmentId === r.json.assignment.id && e.offeringId === offeringId && e.status === 'draft' && e.room === '24'), 'entries linked + draft');
  assert.equal(r.json.generation.created, 0, 'draft entries generate nothing');
  const studentMine = await req('GET', '/api/timetable/mine', { token: tokens.student });
  assert.equal(studentMine.json.timetable.length, 0, 'draft invisible to student');
  const audit = await req('GET', '/api/audit?limit=200', ADM);
  for (const type of ['teaching-assignment-create', 'timetable-create', 'assign-and-schedule']) {
    assert.ok(audit.json.audit.some((x) => x.type === type), `audit carries ${type}`);
  }
  /* Re-running with a new period reuses the assignment, never duplicates it. */
  const again = await req('POST', '/api/assign-and-schedule', {
    ...ADM,
    body: { ...body, status: 'published', schedule: [{ day: 'Thursday', period: 8, startTime: '14:20', endTime: '15:10' }] },
  });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.assignmentCreated, false, 'existing assignment reused');
  assert.equal(again.json.assignment.id, r.json.assignment.id);
  assert.ok(again.json.generation.created > 0, 'published entry generates lectures');
  const assignments = await req('GET', '/api/teaching-assignments', ADM);
  assert.equal(assignments.json.assignments.filter((a) => a.teacherId === 'T-101' && a.offeringId === offeringId).length, 1, 'exactly one assignment record');
  await resetAll();
});

test('phase10f assign-and-schedule conflict: nothing created on teacher/class/room clash', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const off1 = await req('POST', '/api/offerings', { ...ADM, body: OFF_BASE });
  const off2 = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-2' } });
  assert.equal(off1.status, 200); assert.equal(off2.status, 200);
  const first = await req('POST', '/api/assign-and-schedule', {
    ...ADM,
    body: {
      teacherId: 'T-101', email: 'teacher@example.com', offeringId: off1.json.offering.id, room: '24',
      effectiveFrom: p4today(), effectiveTo: p4plus(40), status: 'published',
      schedule: [{ day: 'Monday', period: 7, startTime: '13:30', endTime: '14:20' }],
    },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  /* Same class + same slot, different subject/teacher: class conflict.
     The would-be assignment for T-103 must NOT be created. */
  const clash = await req('POST', '/api/assign-and-schedule', {
    ...ADM,
    body: {
      teacherId: 'T-103', email: 'teacher@example.com', offeringId: off2.json.offering.id, room: '25',
      effectiveFrom: p4today(), effectiveTo: p4plus(40), status: 'published',
      schedule: [{ day: 'Monday', period: 7, startTime: '13:30', endTime: '14:20' }],
    },
  });
  assert.equal(clash.status, 409, JSON.stringify(clash.json));
  assert.match(clash.json.error, /Class conflict/);
  const assignments = await req('GET', '/api/teaching-assignments', ADM);
  assert.ok(!assignments.json.assignments.some((a) => a.teacherId === 'T-103'), 'conflict created no assignment');
  const tt = await req('GET', '/api/timetable', ADM);
  assert.equal(tt.json.timetable.length, 1, 'conflict created no timetable entry');
  /* Intra-request overlap is refused before anything is created. */
  const selfClash = await req('POST', '/api/assign-and-schedule', {
    ...ADM,
    body: {
      teacherId: 'T-103', email: 'teacher@example.com', offeringId: off2.json.offering.id, room: '25',
      effectiveFrom: p4today(), effectiveTo: p4plus(40), status: 'draft',
      schedule: [
        { day: 'Tuesday', period: 7, startTime: '13:30', endTime: '14:20' },
        { day: 'Tuesday', period: 7, startTime: '14:00', endTime: '14:50' },
      ],
    },
  });
  assert.equal(selfClash.status, 409);
  assert.match(selfClash.json.error, /inside this request/);
  const assignments2 = await req('GET', '/api/teaching-assignments', ADM);
  assert.ok(!assignments2.json.assignments.some((a) => a.teacherId === 'T-103'), 'self-clash created no assignment');
  await resetAll();
});

test('phase10f my subjects: student sees own class offerings with teacher names only; legacy scope intact', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const mine = await req('POST', '/api/offerings', { ...ADM, body: OFF_BASE });
  const other = await req('POST', '/api/offerings', { ...ADM, body: { ...OFF_BASE, subjectId: 'SUB-2', semester: '5th' } });
  assert.equal(mine.status, 200); assert.equal(other.status, 200);
  const assign = await req('POST', '/api/teaching-assignments', {
    ...ADM, body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: mine.json.offering.id },
  });
  assert.equal(assign.status, 200, JSON.stringify(assign.json));
  const studentList = await req('GET', '/api/offerings', { token: tokens.student });
  assert.deepEqual(studentList.json.offerings.map((o) => o.id), [mine.json.offering.id], 'student My Subjects = own class only');
  assert.deepEqual(studentList.json.offerings[0].teachers.map((t) => t.teacherName), ['Prof. Ayesha Khan'], 'teacher name rides the offering');
  /* Teacher My Classes source: own assignments only. */
  const teacherMine = await req('GET', '/api/teaching-assignments/mine', { token: tokens.t101 });
  assert.equal(teacherMine.json.assignments.length, 1);
  assert.equal(teacherMine.json.assignments[0].offeringId, mine.json.offering.id);
  assert.equal((await req('GET', '/api/teaching-assignments/mine', { token: tokens.student })).status, 403, 'student has no teaching assignments');
  /* Legacy checkbox scope still grants the demo students (10C union
     untouched by the 10F UI split). */
  const boot = await req('GET', '/api/bootstrap', { token: tokens.t101 });
  assert.ok(boot.json.students.length > 0, 'legacy-scoped teacher still sees students');
  const overview = await req('GET', '/api/overview', ADM);
  assert.equal(overview.json.overall.percentage, 83.6, 'totals unchanged');
  await resetAll();
});

/* ---------------- Phase 10G PART 1: end-to-end workflows ------------ */
/* Audit Part 14's 19 workflows, implemented as ONE chained scenario
   (resetAll once at the section start; state carried in g10 across
   the groups below, each workflow asserting its own outcome), plus
   a role access matrix. Settled decisions honoured throughout:
   HOD = college-wide full admin (DP-1 final, 10E cancelled — NO
   department scoping, NO subject approval queue); Morning 6 /
   Evening 3 lectures; Evening Mon–Wed subjects differ from Thu–Sat;
   Friday timings differ; THQ = Translation of Holy Quran; no demo
   or date-sheet data is seeded — every record below is created
   through the public API in demo (in-memory) mode only.
     W1  academic hierarchy create (department → programme →
         session → semester → shift → group) + cascade rejection
     W2  subject catalogue create (hours / type / programmes)
     W3  subject semester aagey-peeche: same subject offered in 2nd
         semester to the 2022 batch and 1st/3rd to the next batch,
         ONE catalogue record, old batch untouched
     W4  HOD creates a subject directly (approval queue cancelled);
         teacher subject-create is 403
     W5  offering create + duplicate offering 409
     W6  teacher create + profile fields + memberships
     W7  teacher multi-department membership authorizes assignment
         (refused before the membership exists, allowed after)
     W8  HOD assigns teacher (Teacher → Subject → Class),
         college-wide (HOD home department differs from the class)
     W9  HOD/Admin builds timetable draft: Mon–Wed block +
         Thu–Sat block (different subject), draft invisible
     W10 teacher double-booking 409
     W11 class/group double-booking 409 (incl. whole-class vs group)
     W12 room double-booking 409
     W13 publish → lectures generate + teacher notified; the draft
         was invisible to teacher/student before publishing
     W14 Friday lecture carries Friday timings; Mon–Wed block
         generates only on Mon–Wed
     W15 teacher opens lecture; QR scan + manual marking on the
         exact group roster (other group refused)
     W16 duplicate scan prevented (alreadyMarked, one record)
     W17 attendance % + defaulter boundary: exactly 75% is NOT a
         defaulter, 50% is — via reports, defaulters, dashboard
     W18 student My Subjects + My Timetable: own class/group only
     W19 reports + export reflect the whole chain
   Chain class: E2E Computing · BS-E2EC · 2022-2026 · 2nd · Evening,
   group 1-3 (3 students) beside group 4-6 (1 student).
   Mon–Wed subject: Translation of Holy Quran (THQ-201), Period 7
   13:30–14:20. Thu–Sat subject: E2E Programming Lab (Period 7;
   Friday 13:20–14:00 Friday timings). */

const g10 = {
  dept: 'E2E Computing', programme: 'BS-E2EC', session: '2022-2026',
  semester: '2nd', shift: 'Evening', room: 'E2E-1',
};
const g10Class = () => ({
  department: g10.dept, programme: g10.programme, session: g10.session,
  semester: g10.semester, shift: g10.shift,
});

test('phase10g e2e W1-W4: hierarchy + cascade, catalogue, HOD direct subject create', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };

  /* W1: department → programme → session → semester → shift → group. */
  const dept = await req('POST', '/api/academic/departments', { ...ADM, body: { name: g10.dept } });
  assert.equal(dept.status, 200, JSON.stringify(dept.json));
  const prog = await req('POST', '/api/academic/programmes', { ...ADM, body: { name: g10.programme, department: g10.dept } });
  assert.equal(prog.status, 200, JSON.stringify(prog.json));
  assert.equal(prog.json.record.department, g10.dept, 'programme belongs to the new department');
  assert.equal((await req('POST', '/api/academic/programmes', { ...ADM, body: { name: 'BS-E2E-BAD', department: 'No Such Department' } })).status, 400,
    'programme under an unknown department refused');
  const nextSession = await req('POST', '/api/academic/sessions', { ...ADM, body: { name: '2029-2033' } });
  assert.equal(nextSession.status, 200, JSON.stringify(nextSession.json));
  g10.nextSession = '2029-2033';
  const acad = await req('GET', '/api/academic', ADM);
  assert.ok(acad.json.sessions.some((s) => s.name === g10.session), '2022 batch session record exists');
  assert.ok(acad.json.semesters.some((s) => s.name === g10.semester), '2nd semester record exists');
  assert.ok(acad.json.shifts.some((s) => s.name === 'Evening' && s.active !== false), 'Evening shift record exists');
  const extraShift = await req('POST', '/api/academic/shifts', { ...ADM, body: { name: 'E2E Extra Shift' } });
  assert.equal(extraShift.status, 200, 'shift create works');
  assert.equal((await req('POST', `/api/academic/shifts/${extraShift.json.record.id}/deactivate`, { ...ADM, body: {} })).status, 200,
    'extra shift deactivated again (chain runs on the real Evening shift)');
  const mkGroup = async (name) => {
    const r = await req('POST', '/api/academic/groups', { ...ADM, body: { name, ...g10Class() } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.record;
  };
  g10.group1 = await mkGroup('1-3');
  g10.group2 = await mkGroup('4-6');
  /* Cascade rejection: BS-IT does not belong to E2E Computing. */
  const cascade = await req('POST', '/api/academic/groups', {
    ...ADM, body: { name: '9-9', department: g10.dept, programme: 'BS-IT', session: g10.session, semester: g10.semester, shift: g10.shift },
  });
  assert.equal(cascade.status, 400, 'programme of another department refused in the hierarchy');
  const boot = await req('GET', '/api/bootstrap', ADM);
  assert.ok(boot.json.academic.departments.some((d) => d.name === g10.dept), 'new department is a dropdown source immediately');
  assert.ok(boot.json.academic.programmes.some((p) => p.name === g10.programme && p.department === g10.dept));

  /* W2: catalogue subject with hours/type/programmes. THQ =
     Translation of Holy Quran, a per-department catalogue record. */
  const thq = await req('POST', '/api/subjects', {
    ...ADM,
    body: {
      name: 'Translation of Holy Quran', department: g10.dept, code: 'THQ-201',
      programmes: [g10.programme], creditHours: 2, theoryHours: 2, practicalHours: 0,
      subjectType: 'Theory', typicalSemester: '2nd',
    },
  });
  assert.equal(thq.status, 200, JSON.stringify(thq.json));
  g10.subjectA = thq.json.subject;
  assert.equal(g10.subjectA.creditHours, 2);
  assert.equal(g10.subjectA.theoryHours, 2);
  assert.equal(g10.subjectA.practicalHours, 0);
  assert.equal(g10.subjectA.subjectType, 'Theory');
  assert.deepEqual(g10.subjectA.programmes, [g10.programme]);
  assert.equal(g10.subjectA.active, true);

  /* W4: HOD (home department Information Technology) creates the
     Thu–Sat subject DIRECTLY — no proposal, no approval queue, the
     subject is active and usable at once. Teacher create is 403. */
  const hodMade = await req('POST', '/api/admins', {
    ...ADM, body: { name: 'HOD E2E', loginId: 'hod-e2e', email: 'hod@example.com', department: 'Information Technology', password: 'HodE2E#1' },
  });
  assert.equal(hodMade.status, 200, JSON.stringify(hodMade.json));
  const hodLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-e2e', password: 'HodE2E#1' } });
  assert.equal(hodLogin.status, 200, JSON.stringify(hodLogin.json));
  g10.hod = { token: hodLogin.json.token };
  assert.equal((await req('POST', '/api/auth/change-password', {
    ...g10.hod, body: { currentPassword: 'HodE2E#1', newPassword: 'HodE2E#2' },
  })).status, 200, 'HOD forced password change clears the gate');
  const lab = await req('POST', '/api/subjects', {
    ...g10.hod,
    body: {
      name: 'E2E Programming Lab', department: g10.dept, code: 'E2EC-202',
      programmes: [g10.programme], creditHours: 1, theoryHours: 0, practicalHours: 2,
      subjectType: 'Practical', typicalSemester: '2nd',
    },
  });
  assert.equal(lab.status, 200, `HOD creates a subject directly, college-wide: ${JSON.stringify(lab.json)}`);
  g10.subjectB = lab.json.subject;
  assert.equal(g10.subjectB.active, true, 'HOD-created subject is active immediately — no approval pending state');
  assert.ok(!/pending/i.test(String(g10.subjectB.approvalStatus || '')), 'no approval-queue state on the subject');
  assert.equal((await req('POST', '/api/subjects', { token: tokens.t101, body: { name: 'Teacher E2E Subject', department: g10.dept } })).status, 403,
    'teacher subject-create refused (Register path)');
  assert.equal((await req('POST', '/api/academic/subjects', { token: tokens.t101, body: { name: 'Teacher E2E Subject', department: g10.dept } })).status, 403,
    'teacher subject-create refused (Academic Structure path)');
});

test('phase10g e2e W5+W3: offering + duplicate 409; subject semester aagey-peeche', async () => {
  const ADM = { token: tokens.admin };
  const offBody = (over = {}) => ({
    ...g10Class(), groupId: g10.group1.id, subjectId: g10.subjectA.id,
    academicYear: '2026-27', effectiveFrom: p4today(), effectiveTo: p4plus(60), ...over,
  });

  /* W5: offering for the chain class/group; exact duplicate 409;
     cascade mismatch 400. */
  const made = await req('POST', '/api/offerings', { ...ADM, body: offBody() });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  g10.offeringA = made.json.offering;
  assert.equal(g10.offeringA.subjectName, 'Translation of Holy Quran');
  assert.equal(g10.offeringA.groupName, '1-3');
  assert.match(g10.offeringA.classLabel, /BS-E2EC/);
  const dup = await req('POST', '/api/offerings', { ...ADM, body: offBody() });
  assert.equal(dup.status, 409, 'duplicate offering refused');
  assert.match(dup.json.error, /already offered/);
  assert.equal((await req('POST', '/api/offerings', { ...ADM, body: offBody({ department: 'Computer Science' }) })).status, 400,
    'offering cascade mismatch refused');
  const labOff = await req('POST', '/api/offerings', { ...g10.hod, body: offBody({ subjectId: g10.subjectB.id }) });
  assert.equal(labOff.status, 200, `HOD offering for the HOD-created subject: ${JSON.stringify(labOff.json)}`);
  g10.offeringB = labOff.json.offering;

  /* W3 (aagey-peeche): the SAME THQ catalogue subject, offered in
     1st and 3rd semester to the next batch — no new catalogue
     record, and the 2022 batch's 2nd-semester offering untouched. */
  for (const semester of ['1st', '3rd']) {
    const r = await req('POST', '/api/offerings', {
      ...ADM, body: offBody({ session: g10.nextSession, semester, groupId: null }),
    });
    assert.equal(r.status, 200, `THQ in ${semester} semester for the next batch: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.offering.subjectId, g10.subjectA.id, 'same catalogue subject');
  }
  const boot = await req('GET', '/api/bootstrap', ADM);
  assert.equal(boot.json.subjects.filter((s) => s.name === 'Translation of Holy Quran').length, 1,
    'one catalogue record serves every batch/semester');
  const thqOfferings = await req('GET', `/api/offerings?subjectId=${g10.subjectA.id}`, ADM);
  assert.deepEqual(thqOfferings.json.offerings.map((o) => `${o.session}/${o.semester}`).sort(),
    ['2022-2026/2nd', '2029-2033/1st', '2029-2033/3rd'], 'three offerings, one subject');
  const mainAgain = thqOfferings.json.offerings.find((o) => o.id === g10.offeringA.id);
  assert.equal(mainAgain.semester, '2nd', 'old batch offering untouched');
  assert.equal(mainAgain.status, 'Active');
});

test('phase10g e2e W6-W8: teacher profile, membership authorizes, HOD assigns college-wide', async () => {
  const ADM = { token: tokens.admin };

  /* W6: teacher created with profile fields; home department
     Computer Science, memberships start as home only. */
  const made = await req('POST', '/api/teachers', {
    ...ADM,
    body: {
      name: 'E2E Teacher', teacherId: 'T-E2E1', email: 'teacher@example.com', department: 'Computer Science', shift: 'Evening',
      password: 'E2ETeach#1', employeeId: 'EMP-E2E1', email: 'e2e.teacher@college.edu.pk',
      phone: '0300-0000001', email: 'student5303@example.com', designation: 'Lecturer', qualification: 'MS Computer Science',
      employmentStatus: 'Permanent',
    },
  });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.teacher.designation, 'Lecturer');
  assert.equal(made.json.teacher.qualification, 'MS Computer Science');
  assert.equal(made.json.teacher.employmentStatus, 'Permanent');
  assert.deepEqual(made.json.teacher.departmentMemberships, ['Computer Science'], 'memberships start as home department');
  g10.teacherToken = await loginTeacher('T-E2E1', 'E2ETeach#1');
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: g10.teacherToken, body: { currentPassword: 'E2ETeach#1', newPassword: 'E2ETeach#2' },
  })).status, 200, 'teacher forced password change clears the gate');

  /* W7+W8: the HOD (home: Information Technology) tries to assign
     this Computer Science teacher to the E2E Computing class —
     refused while he is not a member of that department; once the
     membership is added the SAME college-wide HOD assignment
     (Teacher → Subject → Class) succeeds. No department scoping
     on the HOD at any point. */
  const assignBody = { teacherId: 'T-E2E1', email: 'teacher@example.com', offeringId: g10.offeringA.id, startDate: p4today(), endDate: p4plus(60) };
  const refused = await req('POST', '/api/teaching-assignments', { ...g10.hod, body: assignBody });
  assert.equal(refused.status, 400, 'assignment refused before department membership');
  assert.match(refused.json.error, /not a member of the E2E Computing department/);
  const membered = await req('PUT', '/api/teachers/T-E2E1', { ...ADM, body: { departmentMemberships: [g10.dept] } });
  assert.equal(membered.status, 200, JSON.stringify(membered.json));
  assert.deepEqual(membered.json.teacher.departmentMemberships, ['Computer Science', g10.dept],
    'multi-department membership recorded (home always kept)');
  const assigned = await req('POST', '/api/teaching-assignments', { ...g10.hod, body: assignBody });
  assert.equal(assigned.status, 200, `HOD assigns college-wide once membership exists: ${JSON.stringify(assigned.json)}`);
  g10.assignmentA = assigned.json.assignment;
  assert.equal(g10.assignmentA.teacherId, 'T-E2E1');
  assert.equal(g10.assignmentA.subjectName, 'Translation of Holy Quran');
  assert.equal(g10.assignmentA.department, g10.dept);
  assert.equal(g10.assignmentA.groupName, '1-3');
  const assignedB = await req('POST', '/api/teaching-assignments', {
    ...g10.hod, body: { teacherId: 'T-E2E1', email: 'teacher@example.com', offeringId: g10.offeringB.id, startDate: p4today(), endDate: p4plus(60) },
  });
  assert.equal(assignedB.status, 200, JSON.stringify(assignedB.json));
  g10.assignmentB = assignedB.json.assignment;
  const mine = await req('GET', '/api/teaching-assignments/mine', { token: g10.teacherToken });
  assert.deepEqual(mine.json.assignments.map((a) => a.id).sort(), [g10.assignmentA.id, g10.assignmentB.id].sort(),
    'teacher My Assignments shows exactly his two assignments');
});

test('phase10g e2e W9-W12: timetable draft blocks + teacher/class/room conflicts', async () => {
  const ADM = { token: tokens.admin };

  /* Chain students: group 1-3 (boundary / defaulter / full) and
     one group 4-6 student who must never enter the 1-3 roster. */
  const mkStudent = async (name, roll, gc, group) => {
    const r = await req('POST', '/api/students', {
      ...ADM,
      body: {
        name, collegeRoll: roll, gcRoll: gc, phone: '0300-0000002', email: `s${roll}@example.com`, department: g10.dept,
        program: g10.programme, semester: g10.semester, session: g10.session, shift: g10.shift,
        groupId: group.id,
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.student;
  };
  g10.boundary = await mkStudent('E2E Boundary Student', '880101', '8801', g10.group1);
  g10.defaulter = await mkStudent('E2E Defaulter Student', '880102', '8802', g10.group1);
  g10.full = await mkStudent('E2E Full Student', '880103', '8803', g10.group1);
  g10.otherGroup = await mkStudent('E2E Other Group Student', '880104', '8804', g10.group2);
  g10.boundaryToken = (await activateStudent('880101', '8801', 'Boundary#101')).token;
  g10.otherGroupToken = (await activateStudent('880104', '8804', 'OtherGrp#104')).token;

  /* W9: draft Mon–Wed block (THQ) + Thu–Sat block (Lab, Friday at
     Friday timings). Every entry is a draft: generates nothing. */
  const entry = (day, subject, offering, assignment, startTime, endTime) => ({
    ...g10Class(), subject: subject.name, subjectId: subject.id, teacherId: 'T-E2E1', email: 'teacher@example.com',
    day, period: 7, startTime, endTime, room: g10.room, groupId: g10.group1.id,
    offeringId: offering.id, teachingAssignmentId: assignment.id,
    lectureType: subject.subjectType, status: 'draft',
    effectiveFrom: p4today(), effectiveTo: p4plus(40),
  });
  g10.drafts = [];
  for (const day of ['Monday', 'Tuesday', 'Wednesday']) {
    const r = await req('POST', '/api/timetable', { ...g10.hod, body: entry(day, g10.subjectA, g10.offeringA, g10.assignmentA, '13:30', '14:20') });
    assert.equal(r.status, 200, `${day} draft: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.entry.status, 'draft');
    assert.equal(r.json.generation.created, 0, 'draft generates no lectures');
    g10.drafts.push(r.json.entry);
  }
  for (const [day, start, end] of [['Thursday', '13:30', '14:20'], ['Friday', '13:20', '14:00'], ['Saturday', '13:30', '14:20']]) {
    const r = await req('POST', '/api/timetable', { ...g10.hod, body: entry(day, g10.subjectB, g10.offeringB, g10.assignmentB, start, end) });
    assert.equal(r.status, 200, `${day} draft: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.entry.status, 'draft');
    assert.equal(r.json.generation.created, 0, 'draft generates no lectures');
    g10.drafts.push(r.json.entry);
  }
  const adminList = await req('GET', '/api/timetable', ADM);
  assert.equal(adminList.json.draftCount, 6, 'admin/HOD see the six drafts');
  /* Draft invisibility (asserted again at publish in W13). */
  const teacherMine = await req('GET', '/api/timetable/mine', { token: g10.teacherToken });
  assert.equal(teacherMine.json.timetable.length, 0, 'teacher cannot see drafts');
  const studentMine = await req('GET', '/api/timetable/mine', { token: g10.boundaryToken });
  assert.equal(studentMine.json.timetable.length, 0, 'student cannot see drafts');

  /* W10: teacher double-booking — same teacher, overlapping Monday
     slot, a different class/room. */
  const otherClass = {
    department: 'Computer Science', programme: 'BS-CS', session: '2023-2027', semester: '5th',
    shift: 'Evening', subject: 'Operating Systems', day: 'Monday',
    startTime: '13:45', endTime: '14:35', effectiveFrom: p4today(), effectiveTo: p4plus(40), status: 'draft',
  };
  const tClash = await req('POST', '/api/timetable', { ...ADM, body: { ...otherClass, teacherId: 'T-E2E1', email: 'teacher@example.com', room: 'E2E-OTHER' } });
  assert.equal(tClash.status, 409, 'teacher double-booking refused');
  assert.match(tClash.json.error, /Teacher conflict/);

  /* W11: class/group double-booking — same class+group, other
     teacher/subject/room; and a whole-class entry overlapping the
     group entry. */
  const cClash = await req('POST', '/api/timetable', {
    ...ADM,
    body: {
      ...g10Class(), subject: g10.subjectB.name, subjectId: g10.subjectB.id, teacherId: 'T-103', email: 'teacher@example.com',
      day: 'Monday', startTime: '13:45', endTime: '14:35', room: 'E2E-OTHER2',
      groupId: g10.group1.id, status: 'draft', effectiveFrom: p4today(), effectiveTo: p4plus(40),
    },
  });
  assert.equal(cClash.status, 409, 'class/group double-booking refused');
  assert.match(cClash.json.error, /Class conflict/);
  const wholeClash = await req('POST', '/api/timetable', {
    ...ADM,
    body: {
      ...g10Class(), subject: g10.subjectB.name, subjectId: g10.subjectB.id, teacherId: 'T-102', email: 'teacher@example.com',
      day: 'Monday', startTime: '13:45', endTime: '14:35', room: 'E2E-OTHER3',
      status: 'draft', effectiveFrom: p4today(), effectiveTo: p4plus(40),
    },
  });
  assert.equal(wholeClash.status, 409, 'whole-class entry overlapping a group entry refused');
  assert.match(wholeClash.json.error, /Class conflict/);

  /* W12: room double-booking — different class/teacher, same room,
     overlapping Monday slot. */
  const rClash = await req('POST', '/api/timetable', { ...ADM, body: { ...otherClass, teacherId: 'T-102', email: 'teacher@example.com', room: g10.room } });
  assert.equal(rClash.status, 409, 'room double-booking refused');
  assert.match(rClash.json.error, /Room conflict/);
  const after = await req('GET', '/api/timetable', ADM);
  assert.equal(after.json.draftCount, 6, 'conflict probes created nothing');
});

test('phase10g e2e W13-W14: publish generates + notifies; Friday timings; day-block scope', async () => {
  const ADM = { token: tokens.admin };

  /* W13: the HOD publishes (college-wide). Lectures generate, the
     teacher is notified once, publication + audit are recorded,
     and what was invisible as draft is now visible. */
  const pub = await req('POST', '/api/timetable/publish', { ...g10.hod, body: { ids: g10.drafts.map((e) => e.id) } });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  assert.equal(pub.json.published, 6, 'all six drafts published');
  assert.ok(pub.json.publication.id.startsWith('PUB-'), 'publication record id');
  assert.ok(pub.json.generation.created > 0, 'publish generates lectures');
  const list = await req('GET', '/api/timetable', ADM);
  assert.equal(list.json.draftCount, 0, 'no drafts remain');
  const notifs = await req('GET', '/api/notifications?limit=50', { token: g10.teacherToken });
  assert.ok(notifs.json.notifications.some((n) => n.type === 'timetable-published'), 'teacher notified on publish');
  const teacherMine = await req('GET', '/api/timetable/mine', { token: g10.teacherToken });
  assert.equal(teacherMine.json.timetable.length, 6, 'teacher now sees his published entries');
  const audit = await req('GET', '/api/audit?limit=300', ADM);
  assert.ok(audit.json.audit.some((a) => a.type === 'timetable-publish'), 'publish audit-logged');

  /* W14: Friday lectures carry Friday timings (13:20–14:00); the
     Mon–Wed block generates ONLY Mon–Wed at standard timings; the
     Thu–Sat block never lands on Mon–Wed. */
  const mine = await req('GET', '/api/lectures/mine?teacherId=T-E2E1&all=1', ADM);
  const entryIds = new Set(g10.drafts.map((e) => e.id));
  const gen = mine.json.lectures.filter((l) => entryIds.has(l.timetableId));
  assert.ok(gen.length >= 6, `lectures generated across the blocks (${gen.length})`);
  const dayName = (d) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(`${d}T12:00:00Z`).getUTCDay()];
  const friEntry = g10.drafts.find((e) => e.day === 'Friday');
  const friLecs = gen.filter((l) => l.timetableId === friEntry.id);
  assert.ok(friLecs.length > 0, 'Friday lectures generated');
  assert.ok(friLecs.every((l) => dayName(l.date) === 'Friday' && l.startTime === '13:20' && l.endTime === '14:00'),
    'Friday lectures carry Friday timings on Fridays only');
  const monWedIds = new Set(g10.drafts.filter((e) => ['Monday', 'Tuesday', 'Wednesday'].includes(e.day)).map((e) => e.id));
  const monWedLecs = gen.filter((l) => monWedIds.has(l.timetableId));
  assert.ok(monWedLecs.length > 0);
  assert.ok(monWedLecs.every((l) => ['Monday', 'Tuesday', 'Wednesday'].includes(dayName(l.date))
    && l.startTime === '13:30' && l.endTime === '14:20' && l.subject === 'Translation of Holy Quran'),
  'Mon–Wed block generates only Mon–Wed at standard Evening timings');
  const thuSatIds = new Set(g10.drafts.filter((e) => ['Thursday', 'Friday', 'Saturday'].includes(e.day)).map((e) => e.id));
  assert.ok(gen.filter((l) => thuSatIds.has(l.timetableId))
    .every((l) => ['Thursday', 'Friday', 'Saturday'].includes(dayName(l.date)) && l.subject === 'E2E Programming Lab'),
  'Thu–Sat block generates only Thu–Sat with the second subject');
  g10.lectures = gen.slice().sort((a, b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`));
});

test('phase10g e2e W15-W17: open + QR/manual marking, duplicate scan, 75% boundary', async () => {
  const ADM = { token: tokens.admin };
  const TT = { token: g10.teacherToken };
  const first4 = g10.lectures.slice(0, 4);
  assert.equal(first4.length, 4, 'four generated lectures to hold');
  /* Attendance pattern over the 4 held lectures:
     boundary 3 Present + 1 Absent = exactly 75% (NOT a defaulter),
     defaulter 2 + 2 = 50%, full 4 + 0 = 100%. */
  const pattern = [
    { boundary: 'Present', defaulter: 'Present', full: 'Present' },
    { boundary: 'Present', defaulter: 'Present', full: 'Present' },
    { boundary: 'Present', defaulter: 'Absent', full: 'Present' },
    { boundary: 'Absent', defaulter: 'Absent', full: 'Present' },
  ];

  for (let i = 0; i < 4; i++) {
    const lec = first4[i];
    /* W15: the assigned teacher opens his own lecture; the roster
       is the exact group 1-3 (group 4-6 student absent); another
       teacher is refused the roster. */
    const opened = await req('POST', `/api/lectures/${lec.id}/open`, TT);
    assert.equal(opened.status, 200, `open lecture ${i + 1}: ${JSON.stringify(opened.json)}`);
    assert.equal(opened.json.lecture.status, 'Open');
    const roster = await req('POST', '/api/lectures/roster', { ...TT, body: { lectureId: lec.id } });
    assert.equal(roster.status, 200, JSON.stringify(roster.json));
    assert.deepEqual(roster.json.roster.map((r) => r.id).sort(),
      [g10.boundary.id, g10.defaulter.id, g10.full.id].sort(), 'exact group 1-3 roster');
    assert.equal((await req('POST', '/api/lectures/roster', { token: tokens.t102, body: { lectureId: lec.id } })).status, 403,
      'unassigned teacher refused the roster');
    if (i === 0) {
      /* QR scan (versioned payload) marks the boundary student; a scan of
         the other group's card is refused by scope. */
      const scan = await req('POST', '/api/attendance/scan', { ...TT, body: { lectureId: lec.id, roll: await qrFor('880101') } });
      assert.equal(scan.status, 200, JSON.stringify(scan.json));
      assert.ok(!scan.json.alreadyMarked, 'first scan marks');
      assert.equal(scan.json.record.method, 'QR');
      /* W16: duplicate scan prevented — alreadyMarked, same record. */
      const again = await req('POST', '/api/attendance/scan', { ...TT, body: { lectureId: lec.id, roll: await qrFor('880101') } });
      assert.equal(again.status, 200);
      assert.equal(again.json.alreadyMarked, true, 'second scan reports already marked');
      assert.equal(again.json.record.id, scan.json.record.id, 'no duplicate record created');
      const wrongGroup = await req('POST', '/api/attendance/scan', { ...TT, body: { lectureId: lec.id, roll: await qrFor('880104') } });
      assert.equal(wrongGroup.status, 400, 'other-group student scan refused');
    }
    /* Manual marking for the rest of the pattern. */
    for (const key of ['boundary', 'defaulter', 'full']) {
      if (i === 0 && key === 'boundary') continue; // already QR-scanned Present
      const mark = await req('POST', '/api/attendance/mark', {
        ...TT, body: { lectureId: lec.id, studentId: g10[key].id, status: pattern[i][key] },
      });
      assert.equal(mark.status, 200, `mark ${key} lecture ${i + 1}: ${JSON.stringify(mark.json)}`);
      assert.equal(mark.json.record.method, 'Manual');
    }
    const closed = await req('POST', `/api/lectures/${lec.id}/close`, { ...TT, body: {} });
    assert.equal(closed.status, 200, `close lecture ${i + 1}: ${JSON.stringify(closed.json)}`);
  }

  /* W16 (record-level): exactly one detailed row for the scanned
     student in lecture 1, and 12 rows across the chain class. */
  const q = await req('GET', `/api/reports/query?department=${encodeURIComponent(g10.dept)}`, ADM);
  assert.equal(q.status, 200);
  assert.equal(q.json.lectures.length, 12, '3 students x 4 held lectures, no duplicate scan row');
  assert.equal(q.json.lectures.filter((r) => r.lectureId === first4[0].id && r.collegeRoll === '880101').length, 1);

  /* W17: percentages + defaulter boundary on every surface. */
  const byRoll = Object.fromEntries(q.json.summary.map((s) => [s.collegeRoll, s]));
  assert.deepEqual(
    ['880101', '880102', '880103'].map((r) => [byRoll[r].eligible, byRoll[r].attended, byRoll[r].percentage]),
    [[4, 3, 75], [4, 2, 50], [4, 4, 100]], 'report percentages exact');
  const defs = await req('GET', `/api/reports/defaulters?department=${encodeURIComponent(g10.dept)}`, ADM);
  assert.equal(defs.json.threshold, 75);
  const defRolls = defs.json.defaulters.map((d) => d.student.collegeRoll);
  assert.ok(defRolls.includes('880102'), '50% student is a defaulter');
  assert.ok(!defRolls.includes('880101'), 'exactly 75% is NOT a defaulter');
  assert.ok(!defRolls.includes('880103'), '100% student is not a defaulter');
  const dash = await req('GET', '/api/dashboard/class-attendance', ADM);
  const cls = dash.json.classes.find((c) => c.department === g10.dept && c.group === '1-3');
  assert.ok(cls, 'dashboard carries the chain class group row');
  assert.equal(cls.students, 3);
  assert.equal(cls.eligible, 12);
  assert.equal(cls.attended, 9);
  assert.equal(cls.percentage, 75);
  assert.equal(cls.defaulters, 1, 'dashboard defaulter count honours the 75% boundary');
  assert.equal(cls.subjects.reduce((a, s) => a + s.eligible, 0), 12, 'subject-wise rows reconcile');
});

test('phase10g e2e W18-W19: student My Subjects/My Timetable own-only; reports + export', async () => {
  const ADM = { token: tokens.admin };

  /* W18: group 1-3 student sees exactly his two offerings (with
     teacher name) and six published entries; the group 4-6
     student sees neither; next-batch offerings stay invisible. */
  const mySubjects = await req('GET', '/api/offerings', { token: g10.boundaryToken });
  assert.deepEqual(mySubjects.json.offerings.map((o) => o.id).sort(),
    [g10.offeringA.id, g10.offeringB.id].sort(), 'My Subjects = own class/group offerings only');
  assert.ok(mySubjects.json.offerings.every((o) => o.teachers.some((t) => t.teacherName === 'E2E Teacher')),
    'teacher name rides each offering');
  const myTimetable = await req('GET', '/api/timetable/mine', { token: g10.boundaryToken });
  assert.equal(myTimetable.json.timetable.length, 6, 'My Timetable = own published entries');
  assert.ok(myTimetable.json.timetable.every((e) => e.groupId === g10.group1.id), 'own group only');
  assert.deepEqual(myTimetable.json.timetable.map((e) => e.day),
    ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], 'day-ordered Mon–Sat');
  const otherSubjects = await req('GET', '/api/offerings', { token: g10.otherGroupToken });
  assert.equal(otherSubjects.json.offerings.length, 0, 'other-group student sees no group 1-3 subjects');
  const otherTimetable = await req('GET', '/api/timetable/mine', { token: g10.otherGroupToken });
  assert.equal(otherTimetable.json.timetable.length, 0, 'other-group student sees no group 1-3 timetable');
  const ownSummary = await req('GET', `/api/student/${g10.boundary.id}/summary`, { token: g10.boundaryToken });
  assert.equal(ownSummary.status, 200);
  assert.equal(ownSummary.json.overall.percentage, 75, 'student sees his own exact 75%');
  assert.equal(ownSummary.json.overall.total, 4);
  assert.equal(ownSummary.json.overall.attended, 3);

  /* W19: reports + export reflect the chain end to end. */
  const filters = `department=${encodeURIComponent(g10.dept)}`;
  const preview = await req('GET', `/api/exports/preview?type=detailed&${filters}`, ADM);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.count, 12, 'detailed export count matches the chain');
  const sumPreview = await req('GET', `/api/exports/preview?type=summary&${filters}`, ADM);
  assert.equal(sumPreview.json.count, 3, 'summary export covers the three group students');
  const dl = await req('GET', `/api/exports/download?type=summary&format=csv&${filters}`, ADM);
  assert.equal(dl.status, 200);
  for (const [roll, pct] of [['880101', '75'], ['880102', '50'], ['880103', '100']]) {
    const line = dl.text.split('\n').find((l) => l.includes(roll));
    assert.ok(line, `export carries ${roll}`);
    assert.ok(new RegExp(`,${pct}\\r?$`).test(line.trim()), `export percentage for ${roll} is ${pct}: ${line}`);
  }
  const audit = await req('GET', '/api/audit?limit=500', ADM);
  for (const type of ['offering-create', 'teaching-assignment-create', 'timetable-create', 'timetable-publish', 'lecture-open']) {
    assert.ok(audit.json.audit.some((a) => a.type === type), `audit trail carries ${type}`);
  }
  await resetAll();
});

/* Phase 10G role access matrix: Super Admin / HOD / Teacher /
   Student x key routes. Design: HOD = admin-level everywhere
   EXCEPT HOD-account management (Super-Admin-only, DP-1 final);
   teacher assigned-only; student own-only. Allow cells that write
   use per-actor payloads so an allow is proven by a real 200, not
   by a validation error. */
test('phase10g role matrix: super admin / HOD / teacher / student x key routes', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Matrix', loginId: 'hod-matrix', email: 'hod@example.com', department: 'Information Technology', password: 'HodMatrix#1' } });
  const hodLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-matrix', password: 'HodMatrix#1' } });
  const hod = { token: hodLogin.json.token };
  await req('POST', '/api/auth/change-password', { ...hod, body: { currentPassword: 'HodMatrix#1', newPassword: 'HodMatrix#2' } });
  const actors = {
    superAdmin: ADM, hod, teacher: { token: tokens.t101 }, student: { token: tokens.student },
  };
  const failures = [];
  const check = async (label, actorName, method, path, body, expected) => {
    const r = await req(method, path, { ...actors[actorName], body });
    if (r.status !== expected) failures.push(`${label} [${actorName}] expected ${expected}, got ${r.status}: ${JSON.stringify(r.json)}`);
    return r;
  };
  const ALL = ['superAdmin', 'hod', 'teacher', 'student'];
  const ADMIN_LEVEL = { superAdmin: 200, hod: 200, teacher: 403, student: 403 };

  /* Academic write. */
  for (const a of ALL) {
    await check('academic write', a, 'POST', '/api/academic/departments', { name: `Matrix Dept ${a}` }, ADMIN_LEVEL[a]);
  }
  /* Subject create. */
  for (const a of ALL) {
    await check('subject create', a, 'POST', '/api/subjects', { name: `Matrix Subject ${a}`, department: 'Information Technology' }, ADMIN_LEVEL[a]);
  }
  /* Offering write (distinct scopes so admin-level allows are real). */
  const offAdmin = await check('offering write', 'superAdmin', 'POST', '/api/offerings', OFF_BASE, 200);
  const offHod = await check('offering write', 'hod', 'POST', '/api/offerings', { ...OFF_BASE, subjectId: 'SUB-2' }, 200);
  await check('offering write', 'teacher', 'POST', '/api/offerings', { ...OFF_BASE, subjectId: 'SUB-3' }, 403);
  await check('offering write', 'student', 'POST', '/api/offerings', { ...OFF_BASE, subjectId: 'SUB-3', semester: '5th' }, 403);
  /* Assignment write. */
  await check('assignment write', 'superAdmin', 'POST', '/api/teaching-assignments',
    { teacherId: 'T-101', email: 'teacher@example.com', offeringId: offAdmin.json.offering.id }, 200);
  await check('assignment write', 'hod', 'POST', '/api/teaching-assignments',
    { teacherId: 'T-103', email: 'teacher@example.com', offeringId: offHod.json.offering.id }, 200);
  await check('assignment write', 'teacher', 'POST', '/api/teaching-assignments',
    { teacherId: 'T-101', email: 'teacher@example.com', offeringId: offHod.json.offering.id }, 403);
  await check('assignment write', 'student', 'POST', '/api/teaching-assignments',
    { teacherId: 'T-101', email: 'teacher@example.com', offeringId: offHod.json.offering.id }, 403);
  /* Timetable publish: admin-level actors publish a real draft each. */
  const draftFor = async (day) => {
    const r = await req('POST', '/api/timetable', {
      ...ADM, body: { ...TT_BASE(), day, startTime: '09:00', endTime: '10:00', room: `Matrix ${day}`, status: 'draft' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.entry.id;
  };
  await check('timetable publish', 'superAdmin', 'POST', '/api/timetable/publish', { ids: [await draftFor('Monday')] }, 200);
  await check('timetable publish', 'hod', 'POST', '/api/timetable/publish', { ids: [await draftFor('Tuesday')] }, 200);
  await check('timetable publish', 'teacher', 'POST', '/api/timetable/publish', {}, 403);
  await check('timetable publish', 'student', 'POST', '/api/timetable/publish', {}, 403);
  /* Teacher-attendance mark (HOD marks teachers; teachers/students cannot). */
  await check('teacher-attendance mark', 'superAdmin', 'POST', '/api/teacher-attendance',
    { date: p4today(), marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Present' }] }, 200);
  await check('teacher-attendance mark', 'hod', 'POST', '/api/teacher-attendance',
    { date: p4today(), marks: [{ teacherId: 'T-102', email: 'teacher@example.com', status: 'Present' }] }, 200);
  await check('teacher-attendance mark', 'teacher', 'POST', '/api/teacher-attendance',
    { date: p4today(), marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Present' }] }, 403);
  await check('teacher-attendance mark', 'student', 'POST', '/api/teacher-attendance',
    { date: p4today(), marks: [{ teacherId: 'T-101', email: 'teacher@example.com', status: 'Present' }] }, 403);
  /* Audit export. */
  for (const a of ALL) await check('audit export', a, 'GET', '/api/audit/export', undefined, ADMIN_LEVEL[a]);
  /* Dashboard home: staff yes, student no. */
  for (const a of ALL) {
    await check('dashboard/home', a, 'GET', '/api/dashboard/home', undefined, a === 'student' ? 403 : 200);
  }
  /* Offerings read: everyone, scoped (student own class only). */
  const offeringReads = {};
  for (const a of ALL) offeringReads[a] = await check('offerings read', a, 'GET', '/api/offerings', undefined, 200);
  assert.ok(offeringReads.student.json.offerings.every((o) => o.department === 'Information Technology'
    && o.programme === 'BS-IT' && o.session === '2023-2027' && o.semester === '7th' && o.shift === 'Evening'),
  'student offerings read is own-class only');
  /* My timetable: everyone, scoped (teacher own entries only). */
  const mineReads = {};
  for (const a of ALL) mineReads[a] = await check('my timetable', a, 'GET', '/api/timetable/mine', undefined, 200);
  assert.ok(mineReads.teacher.json.timetable.every((e) => e.teacherId === 'T-101'),
    'teacher My Timetable is own entries only');
  assert.ok(mineReads.student.json.timetable.every((e) => e.department === 'Information Technology'
    && e.programme === 'BS-IT' && e.session === '2023-2027' && e.shift === 'Evening'),
  'student My Timetable is own class only');
  /* HOD-account management: Super Admin ONLY (the one HOD limit). */
  for (const a of ALL) {
    await check('HOD management list', a, 'GET', '/api/admins', undefined, a === 'superAdmin' ? 200 : 403);
  }
  await check('HOD management create', 'hod', 'POST', '/api/admins',
    { name: 'HOD By HOD', loginId: 'hod-by-hod', email: 'hod@example.com', department: 'Information Technology', password: 'HodByHod#1' }, 403);
  /* Assigned-only / own-only spot checks behind the matrix. */
  const teacherMine = await req('GET', '/api/teaching-assignments/mine', actors.teacher);
  assert.ok(teacherMine.json.assignments.every((x) => x.teacherId === 'T-101'), 'teacher assignments are own only');
  assert.equal((await req('GET', '/api/teaching-assignments/mine', actors.student)).status, 403,
    'student has no teaching assignments');
  assert.equal((await req('GET', '/api/student/ST-2/summary', actors.student)).status, 403,
    'student cannot read another student summary');

  assert.deepEqual(failures, [], `role matrix failures:\n${failures.join('\n')}`);
  await resetAll();
});

/* Phone format (owner 2026-12-11): every write path validates and
   stores the canonical 03XX-XXXXXXX form; +92 pastes normalize;
   invalid numbers are refused with a clear message; CSV rows with
   a bad phone are per-row rejections. */
test('phone-format: writes validate + store canonical 03XX-XXXXXXX', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  // Student create: +92 paste normalizes to canonical.
  const created = await req('POST', '/api/students', { ...ADM, body: { name: 'Phone Probe', collegeRoll: '259001', gcRoll: '139001', phone: '+92 303 6253428', email: 's259001@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.student.phone, '0303-6253428');
  // Invalid phone refused with the format message.
  const bad = await req('POST', '/api/students', { ...ADM, body: { name: 'Bad Phone', collegeRoll: '259002', gcRoll: '139002', phone: '042-35781234', email: 's259002@example.com', ...SCOPE } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /03XX-XXXXXXX/);
  // Student edit: bare digits canonicalize; invalid refused.
  const edited = await req('PUT', `/api/students/${created.json.student.id}`, { ...ADM, body: { phone: '923215550132' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.student.phone, '0321-5550132');
  const badEdit = await req('PUT', `/api/students/${created.json.student.id}`, { ...ADM, body: { phone: '12345' } });
  assert.equal(badEdit.status, 400);
  // Same number in another writing = no change recorded.
  const same = await req('PUT', `/api/students/${created.json.student.id}`, { ...ADM, body: { phone: '03215550132' } });
  assert.equal(same.status, 200);
  assert.equal(same.json.changed, false);
  // Bulk CSV: valid +92 row imports canonical; bad-phone row rejected per-row.
  const bulk = await req('POST', '/api/students/bulk', { ...ADM, body: { students: [
    { name: 'Csv Phone Ok', collegeRoll: '259010', gcRoll: '139010', phone: '00923335550147', email: 's259010@example.com', ...SCOPE },
    { name: 'Csv Phone Bad', collegeRoll: '259011', gcRoll: '139011', phone: '999', email: 's259011@example.com', ...SCOPE },
  ] } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.json));
  assert.equal(bulk.json.imported, 1);
  assert.equal(bulk.json.results[0].student.phone, '0333-5550147');
  assert.equal(bulk.json.results[1].ok, false);
  assert.match(bulk.json.results[1].error, /Invalid phone/);
  // Teacher create: optional phone canonicalizes; invalid refused.
  const teacher = await req('POST', '/api/teachers', { ...ADM, body: { name: 'Phone Teacher', teacherId: 'T-901', email: 'phone.teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Teacher#901', phone: '03455550110' } });
  assert.equal(teacher.status, 200, JSON.stringify(teacher.json));
  assert.equal(teacher.json.teacher.phone, '0345-5550110');
  const badTeacher = await req('POST', '/api/teachers', { ...ADM, body: { name: 'Bad Phone Teacher', teacherId: 'T-902', email: 'badphone.teacher@example.com', department: 'Information Technology', shift: 'Evening', password: 'Teacher#902', phone: '123' } });
  assert.equal(badTeacher.status, 400);
  // HOD create/edit: optional phone canonicalizes; invalid refused.
  const hod = await req('POST', '/api/admins', { ...ADM, body: { name: 'Phone HOD', loginId: 'hod-phone', email: 'hod@example.com', department: 'Information Technology', password: 'HodPhone#1', phone: '+92 312 5550163' } });
  assert.equal(hod.status, 200, JSON.stringify(hod.json));
  assert.equal(hod.json.admin.phone, '0312-5550163');
  const badHod = await req('POST', '/api/admins', { ...ADM, body: { name: 'Bad HOD', loginId: 'hod-bad', email: 'hod@example.com', department: 'Information Technology', password: 'HodBad#123', phone: 'xyz' } });
  assert.equal(badHod.status, 400);
  const hodEdit = await req('PUT', `/api/admins/${hod.json.admin.id}`, { ...ADM, body: { phone: '03225550175' } });
  assert.equal(hodEdit.status, 200, JSON.stringify(hodEdit.json));
  assert.equal(hodEdit.json.admin.phone, '0322-5550175');
  // Student self-edit: +92 canonicalizes; invalid refused.
  const stu = await loginStudent();
  const selfEdit = await req('PUT', '/api/student/profile', { token: stu.token, body: { phone: '+923036253428' } });
  assert.equal(selfEdit.status, 200, JSON.stringify(selfEdit.json));
  assert.equal(selfEdit.json.student.phone, '0303-6253428');
  const selfBad = await req('PUT', '/api/student/profile', { token: stu.token, body: { phone: '0303-123' } });
  assert.equal(selfBad.status, 400);
  assert.match(selfBad.json.error, /03XX-XXXXXXX/);
  await resetAll();
});

/* QA BUG-02 (2026-12-11): malformed JSON is a client error — 400 with
   the standard {ok:false,error:"Invalid JSON"} shape, security headers
   still present, no parser internals leaked. */
test('qa bug-02: malformed JSON returns 400 Invalid JSON', async () => {
  await resetAll();
  for (const path of ['/api/auth/admin-login', '/api/students']) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.admin}` },
      body: '{bad json',
    });
    const json = await res.json();
    assert.equal(res.status, 400, path);
    assert.deepEqual(json, { ok: false, error: 'Invalid JSON' });
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/);
  }
  // Server unharmed: a well-formed login still works afterwards.
  assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).status, 200);
});

/* QA BUG-03 (2026-12-11): duplicate College Roll on single create is
   409 Conflict (bulk import keeps per-row semantics, row carries 409);
   no duplicate record is created on either path. */
test('qa bug-03: duplicate College Roll returns 409, no duplicate record', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const before = (await req('GET', '/api/students', ADM)).json.students.length;
  const dup = await req('POST', '/api/students', { ...ADM, body: { name: 'Dup Roll', collegeRoll: '232838', gcRoll: '999001', phone: '0300-1112223', email: 's232838@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' } });
  assert.equal(dup.status, 409, JSON.stringify(dup.json));
  assert.equal(dup.json.ok, false);
  assert.match(dup.json.error, /232838.*already exists/);
  const bulk = await req('POST', '/api/students/bulk', { ...ADM, body: { students: [
    { name: 'Dup Csv', collegeRoll: '232838', gcRoll: '999002', phone: '0300-1112224', email: 's232838@example.com', ...SCOPE },
    { name: 'Fresh Csv', collegeRoll: '259100', gcRoll: '139100', phone: '0300-1112225', email: 's259100@example.com', ...SCOPE },
    { name: 'Repeat Csv', collegeRoll: '259100', gcRoll: '139101', phone: '0300-1112226', email: 's259100@example.com', ...SCOPE },
  ] } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.json));
  assert.equal(bulk.json.imported, 1);
  assert.equal(bulk.json.duplicates, 2);
  assert.equal(bulk.json.results[0].status, 409);
  assert.equal(bulk.json.results[2].status, 409);
  const after = (await req('GET', '/api/students', ADM)).json.students;
  assert.equal(after.length, before + 1, 'only the fresh row was added');
  assert.equal(after.filter((s) => s.collegeRoll === '232838').length, 1);
  await resetAll();
});

/* QA BUG-04 (2026-12-11): restrictive CSP — API JSON allows nothing
   (default-src 'none'); the HTML shell policy in vercel.json allows
   only self + Google Fonts, with data:/blob: images for the embedded
   assets/QR and unsafe-inline styles for React style attributes. */
test('qa bug-04: CSP headers on API and in vercel.json shell policy', async () => {
  const health = await req('GET', '/api/health');
  assert.equal(health.status, 200);
  const apiCsp = health.headers.get('content-security-policy') || '';
  assert.match(apiCsp, /default-src 'none'/);
  assert.match(apiCsp, /frame-ancestors 'none'/);
  const fs = require('node:fs');
  const path = require('node:path');
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'vercel.json'), 'utf8'));
  const shell = (vercel.headers || []).flatMap((h) => h.headers || [])
    .find((h) => h.key === 'Content-Security-Policy');
  assert.ok(shell, 'vercel.json carries a CSP header');
  assert.match(shell.value, /default-src 'self'/);
  assert.match(shell.value, /script-src 'self'/);
  assert.doesNotMatch(shell.value, /script-src[^;]*unsafe-inline/);
  assert.doesNotMatch(shell.value, /unsafe-eval/);
  assert.match(shell.value, /img-src 'self' data: blob:/);
  assert.match(shell.value, /frame-ancestors 'none'/);
});

/* Phase 3 (production-readiness): QR card status/version/issuance.
   Current card status is Active/Lost/Deactivated; a superseded
   issuance reads 'Reissued' in the history. The QR payload stays
   the College Roll No. ONLY — version + issuance id are printed
   outside the QR. */
async function mkCardStudent(roll) {
  const r = await req('POST', '/api/students', {
    token: tokens.admin,
    body: { name: `Card Student ${roll}`, collegeRoll: roll, gcRoll: `13${roll}`, phone: '0300-7777777', email: `s${roll}@example.com`, ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.student;
}

test('card-phase3 status: transitions, permissions, audit, student view', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const st = await mkCardStudent('261001');
  assert.equal(st.cardStatus, 'Active');
  assert.equal(st.cardVersion, 1);
  assert.match(st.cardIssuanceId, /^CID-[0-9A-F]{8}$/);
  assert.equal(st.cardHistory[0].issuanceId, st.cardIssuanceId);
  assert.equal(st.cardHistory[0].status, 'Active');

  // Permissions: teacher and student cannot set status; invalid and
  // same-status and unknown-student requests are refused cleanly.
  assert.equal((await req('POST', `/api/students/${st.id}/card-status`, { token: tokens.t101, body: { status: 'Lost' } })).status, 403, 'teacher cannot set card status');
  assert.equal((await req('POST', `/api/students/${st.id}/card-status`, { token: tokens.student, body: { status: 'Lost' } })).status, 403, 'student cannot set card status');
  assert.equal((await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Reissued' } })).status, 400, 'Reissued is a history state, not a settable current status');
  assert.equal((await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Active' } })).status, 409, 'same status is a conflict');
  assert.equal((await req('POST', '/api/students/ST-999999/card-status', { ...ADM, body: { status: 'Lost' } })).status, 404);

  // Admin: Active -> Lost -> Deactivated -> Active (reactivate).
  const lost = await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Lost', reason: 'Reported lost at office' } });
  assert.equal(lost.status, 200, JSON.stringify(lost.json));
  assert.equal(lost.json.card.status, 'Lost');
  assert.equal(lost.json.student.cardStatus, 'Lost');
  const deact = await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Deactivated' } });
  assert.equal(deact.json.card.status, 'Deactivated');

  // HOD (full admin) can reactivate.
  await req('POST', '/api/admins', { ...ADM, body: { name: 'HOD Card', loginId: 'hod-card', email: 'hod@example.com', department: 'Information Technology', password: 'Hod#1234' } });
  const hodLogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-card', password: 'Hod#1234' } });
  const hod = { token: hodLogin.json.token };
  await req('POST', '/api/auth/change-password', { ...hod, body: { currentPassword: 'Hod#1234', newPassword: 'Hod#5678' } });
  const back = await req('POST', `/api/students/${st.id}/card-status`, { ...hod, body: { status: 'Active', reason: 'Card found' } });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal(back.json.card.status, 'Active');

  // History + audit carry every transition with actor and reason.
  const hist = await req('GET', `/api/students/${st.id}/card`, ADM);
  assert.equal(hist.status, 200);
  assert.equal(hist.json.card.status, 'Active');
  assert.deepEqual(hist.json.events.map((e) => e.status), ['Lost', 'Deactivated', 'Active']);
  assert.equal(hist.json.events[0].reason, 'Reported lost at office');
  assert.ok(hist.json.events.every((e) => e.byName && e.at && e.issuanceId === st.cardIssuanceId));
  const audit = await req('GET', '/api/audit?type=card-status', ADM);
  assert.equal(audit.json.audit.filter((e) => e.studentId === st.id).length, 3, 'each status change audit-logged');

  // Teacher payloads never carry card history; status still visible.
  const teacherList = await req('GET', '/api/students?search=261001', { token: tokens.t101 });
  const tView = teacherList.json.students.find((s) => s.id === st.id);
  assert.ok(tView, 'teacher sees the in-scope student');
  assert.equal(tView.cardStatus, 'Active');
  assert.ok(!('cardHistory' in tView), 'card history stripped from teacher payloads');
  assert.equal((await req('GET', `/api/students/${st.id}/card`, { token: tokens.t101 })).status, 403, 'teacher cannot read card history');

  // The student sees his OWN current card; another student's is 403.
  const own = await req('GET', `/api/students/${tokens.studentId}/card`, { token: tokens.student });
  assert.equal(own.status, 200, JSON.stringify(own.json));
  assert.ok(['Active', 'Lost', 'Deactivated'].includes(own.json.card.status));
  assert.ok(!('issuances' in own.json), 'student view is current card only');
  assert.equal((await req('GET', `/api/students/${st.id}/card`, { token: tokens.student })).status, 403, 'other student card refused');
  await resetAll();
});

test('card-phase3 scan: Lost/Deactivated blocked, reactivation scans, bad payloads rejected', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const st = await mkCardStudent('261002');
  const scan = async (roll, date = '2026-03-02') => req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, roll: /^\d+$/.test(roll) ? (await qrFor(roll)) : roll } });

  await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Lost' } });
  const lostScan = await scan('261002');
  assert.equal(lostScan.status, 400, JSON.stringify(lostScan.json));
  assert.equal(lostScan.json.cardStatus, 'Lost');
  assert.match(lostScan.json.error, /card is Lost.*attendance not marked/i);

  await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Deactivated' } });
  const deactScan = await scan('261002');
  assert.equal(deactScan.status, 400);
  assert.equal(deactScan.json.cardStatus, 'Deactivated');
  assert.match(deactScan.json.error, /card is Deactivated.*attendance not marked/i);

  // No attendance record was created by the refused scans.
  const q0 = await req('GET', '/api/reports/query?collegeRoll=261002&from=2026-03-02&to=2026-03-02', { token: tokens.t101 });
  assert.equal(q0.json.lectures.filter((l) => l.status === 'Present').length, 0);

  // Reactivate -> scan marks; duplicate scan reports already marked.
  await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Active' } });
  const ok = await scan('261002');
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(!ok.json.alreadyMarked);
  const dup = await scan('261002');
  assert.equal(dup.status, 200);
  assert.equal(dup.json.alreadyMarked, true, 'duplicate scan still prevented');

  // Unknown / empty / JSON / URL payloads never mark anyone.
  assert.equal((await scan('999999')).status, 404, 'unknown roll rejected');
  assert.equal((await scan('')).status, 404, 'empty payload rejected');
  assert.equal((await scan(JSON.stringify({ collegeRoll: '261002', name: 'X' }))).status, 404, 'JSON payload rejected');
  assert.equal((await scan('https://rollsync.malac.pp.ua/261002')).status, 404, 'URL payload rejected');

  // Inactive (deactivated student account) still rejected as before.
  const st2 = await mkCardStudent('261003');
  await req('POST', `/api/students/${st2.id}/deactivate`, { ...ADM, body: {} });
  const inactive = await scan('261003', '2026-03-03');
  assert.equal(inactive.status, 400);
  assert.match(inactive.json.error, /deactivated/i);
  await resetAll();
});

test('card-phase3 reissue: version+issuance rotate, previous Reissued, history and attendance preserved', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const st = await mkCardStudent('261004');
  const scan = async (date) => req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, roll: await qrFor('261004') } });
  assert.equal((await scan('2026-03-04')).status, 200, 'v1 card scans');

  // Lost, then reissue: new version + new issuance id, back to Active.
  await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Lost', reason: 'Wallet stolen' } });
  assert.equal((await scan('2026-03-05')).status, 400, 'lost v1 refused');
  const re = await req('POST', `/api/students/${st.id}/reissue-card`, { ...ADM, body: { reason: 'Replacement for lost card' } });
  assert.equal(re.status, 200, JSON.stringify(re.json));
  assert.equal(re.json.cardVersion, 2);
  assert.equal(re.json.cardStatus, 'Active');
  assert.match(re.json.cardIssuanceId, /^CID-[0-9A-F]{8}$/);
  assert.notEqual(re.json.cardIssuanceId, st.cardIssuanceId, 'issuance id rotates');
  assert.equal((await scan('2026-03-05')).status, 200, 'reissued v2 scans');

  // Second reissue -> v3; history shows v1+v2 Reissued, v3 Active.
  const re2 = await req('POST', `/api/students/${st.id}/reissue-card`, { ...ADM, body: { reason: 'Damaged' } });
  assert.equal(re2.json.cardVersion, 3);
  const hist = await req('GET', `/api/students/${st.id}/card`, ADM);
  assert.equal(hist.json.card.version, 3);
  assert.deepEqual(hist.json.issuances.map((i) => [i.version, i.status]), [[1, 'Reissued'], [2, 'Reissued'], [3, 'Active']]);
  const issuanceIds = hist.json.issuances.map((i) => i.issuanceId);
  assert.equal(new Set(issuanceIds).size, 3, 'every issuance id unique');
  assert.ok(hist.json.issuances.every((i) => i.at && i.byName), 'issuances carry date + actor');
  assert.equal(hist.json.issuances[1].reason, 'Replacement for lost card');

  // Attendance history untouched by status changes and reissues.
  const q = await req('GET', '/api/reports/query?collegeRoll=261004&from=2026-03-04&to=2026-03-05', { token: tokens.t101 });
  assert.equal(q.json.lectures.filter((l) => l.status === 'Present').length, 2, 'both presents preserved');

  // Audit trail names the superseded and new issuance.
  const audit = await req('GET', '/api/audit?type=card-reissue', ADM);
  const entries = audit.json.audit.filter((e) => e.studentId === st.id);
  assert.equal(entries.length, 2);
  assert.match(entries.map((e) => e.reason).join(' '), /superseded\/Reissued/);
  await resetAll();
});

test('versioned QR payload: RS1 roll+version+secret token (decode assertion)', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const apiSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'api.js'), 'utf8');
  const m = apiSrc.match(/export function qrTextForStudent\(s\) \{\s*return ([^;]+);/);
  assert.ok(m, 'qrTextForStudent exists');
  assert.equal(m[1].trim(), "String(s.qrPayload || '')", 'payload builder returns the server-issued versioned payload');
  const cardSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'components', 'QrCard.jsx'), 'utf8');
  assert.match(cardSrc, /QRCode\.toDataURL\(qrTextForStudent\(p\)/, 'card QR is built from qrTextForStudent');
  assert.doesNotMatch(cardSrc, /toDataURL\([^)]*(gcRoll|phone)/, 'no GC Roll / phone inside the QR');

  // Real decode: render the QR modules for a versioned payload and
  // decode with jsQR (the scanner library).
  let QRCode = null; let jsQR = null;
  try {
    QRCode = require(path.join(__dirname, '..', '..', 'client', 'node_modules', 'qrcode'));
    jsQR = require(path.join(__dirname, '..', '..', 'client', 'node_modules', 'jsqr'));
  } catch { /* client deps absent in this environment */ }
  if (QRCode && jsQR) {
    const roll = 'RS1.261004.2.0123456789abcdef01234567';
    const qr = QRCode.create(roll, { errorCorrectionLevel: 'M' });
    const size = qr.modules.size;
    const scale = 8; const quiet = 4;
    const dim = (size + quiet * 2) * scale;
    const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      if (!qr.modules.data[y * size + x]) continue;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const px = ((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx;
        data[px * 4] = 0; data[px * 4 + 1] = 0; data[px * 4 + 2] = 0; data[px * 4 + 3] = 255;
      }
    }
    const decoded = jsQR(data, dim, dim);
    assert.ok(decoded, 'QR decodes');
    assert.equal(decoded.data, roll, 'decoded payload is the versioned RS1 payload');
  }
});


test('versioned QR: current scans, old version + tampered + legacy rejected, manual mark works', async () => {
  await resetAll();
  const ADM = { token: tokens.admin };
  const st = await mkCardStudent('261005');
  assert.match(st.qrPayload, /^RS1\.261005\.1\.[0-9a-f]{24}$/, 'register response carries versioned payload');
  assert.ok(!('cardToken' in st), 'raw secret token never leaves the server');
  const scan = (roll, date = '2026-03-06') => req('POST', '/api/attendance/scan', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date, roll } });
  const v1 = st.qrPayload;
  assert.equal((await scan(v1)).status, 200, 'current card scans');
  // Legacy roll-only card rejected with reprint guidance.
  const legacy = await scan('261005', '2026-03-07');
  assert.equal(legacy.status, 400);
  assert.match(legacy.json.error, /old QR card.*no longer scans/i);
  // Tampered token rejected.
  const tampered = v1.replace(/[0-9a-f]{24}$/, 'f'.repeat(24));
  const tam = await scan(tampered === v1 ? v1.replace(/[0-9a-f]{24}$/, 'e'.repeat(24)) : tampered, '2026-03-07');
  assert.equal(tam.status, 400);
  assert.match(tam.json.error, /no longer valid/i);
  // Reissue rotates version+token: old screenshot rejected, new scans.
  const re = await req('POST', `/api/students/${st.id}/reissue-card`, { ...ADM, body: { reason: 'Shared screenshot' } });
  assert.equal(re.status, 200, JSON.stringify(re.json));
  assert.match(re.json.student.qrPayload, /^RS1\.261005\.2\.[0-9a-f]{24}$/);
  assert.notEqual(re.json.student.qrPayload, v1, 'payload rotates on reissue');
  const oldScan = await scan(v1, '2026-03-07');
  assert.equal(oldScan.status, 400, 'old version rejected after reissue');
  assert.match(oldScan.json.error, /no longer valid/i);
  assert.equal((await scan(re.json.student.qrPayload, '2026-03-07')).status, 200, 'new card scans');
  // Lost card with current token still refused.
  await req('POST', `/api/students/${st.id}/card-status`, { ...ADM, body: { status: 'Lost' } });
  assert.equal((await scan(re.json.student.qrPayload, '2026-03-08')).status, 400, 'lost current card refused');
  // Manual roster marking by teacher still works.
  const manual = await req('POST', '/api/attendance/mark', { token: tokens.t101, body: { ...SCOPE, subject: SUBJ, date: '2026-03-08', studentId: st.id, status: 'Present' } });
  assert.equal(manual.status, 200, JSON.stringify(manual.json));
  await resetAll();
});
