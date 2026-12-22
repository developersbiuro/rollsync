'use strict';

/* Phase 4 (cross-department shared subjects) + Phase 5 (leave
   document upload, background cron generation, announcement/news
   start+expiry) + login-performance regression (parallel auth
   writes must not weaken throttling/session behaviour).
   Demo mode, in-memory seed — same harness as api.test.js. */

delete process.env.MONGO_URI;
delete process.env.CRON_SECRET;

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
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
  return { status: res.status, json, buffer: buf, headers: res.headers };
}
const ADM = () => ({ token: tokens.admin });

async function login(path, body) {
  const r = await req('POST', path, { body });
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
  return r.json;
}
async function resetAll() {
  await app.throttle._clearForTest();
  const first = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  if (first.status === 200) await req('POST', '/api/admin/reset-demo', { token: first.json.token });
  tokens.admin = (await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' })).token;
  tokens.t101 = (await login('/api/auth/teacher-login', { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' })).token;
  tokens.t102 = (await login('/api/auth/teacher-login', { teacherId: 'T-102', email: 'teacher@example.com', password: 'Bilal#102' })).token;
  const st = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  tokens.student = st.token;
  tokens.studentId = st.student.id;
  const st2 = await login('/api/auth/student-login', { collegeRoll: '232839', password: '113537' });
  tokens.student2 = st2.token;
}
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  await resetAll();
});
after(() => server.close());

const pktFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });
const dstr = (d) => pktFmt.format(d);
const plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return dstr(d); };
const dayName = () => new Date().toLocaleDateString('en-US', { timeZone: 'Asia/Karachi', weekday: 'long' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------ Phase 4: shared */
test('phase4 shared: THQ one catalogue record offered in 3 departments; duplicate 409; non-shared cross-department refused', async () => {
  await resetAll();
  // Non-shared subject may not list another department's programme.
  const badCat = await req('POST', '/api/academic/subjects', {
    ...ADM(),
    body: { name: 'Service Maths', department: 'Computer Science', programmes: ['BS-IT'] },
  });
  assert.equal(badCat.status, 400, JSON.stringify(badCat.json));
  assert.match(badCat.json.error, /Shared/);

  // THQ: home English, shared, applies to IT + CS + English programmes.
  const thq = await req('POST', '/api/academic/subjects', {
    ...ADM(),
    body: {
      name: 'Translation of Holy Quran', code: 'THQ-101', department: 'English',
      shared: true, programmes: ['BS-IT', 'BS-CS', 'BS English'],
    },
  });
  assert.equal(thq.status, 200, JSON.stringify(thq.json));
  assert.equal(thq.json.record.shared, true);
  const thqId = thq.json.record.id;

  const offer = (department, programme) => req('POST', '/api/offerings', {
    ...ADM(),
    body: {
      subjectId: thqId, department, programme,
      session: '2023-2027', semester: '1st', shift: 'Morning',
    },
  });
  const oIt = await offer('Information Technology', 'BS-IT');
  const oCs = await offer('Computer Science', 'BS-CS');
  const oEn = await offer('English', 'BS English');
  for (const o of [oIt, oCs, oEn]) assert.equal(o.status, 200, JSON.stringify(o.json));
  assert.equal(oIt.json.offering.subjectShared, true);
  assert.equal(oIt.json.offering.subjectDepartment, 'English');

  // Exactly ONE catalogue record serves all three offerings.
  const boot = await req('GET', '/api/bootstrap', ADM());
  assert.equal(boot.json.subjects.filter((x) => x.name === 'Translation of Holy Quran').length, 1);
  const offs = await req('GET', '/api/offerings', ADM());
  assert.equal(offs.json.offerings.filter((o) => o.subjectId === thqId).length, 3);

  // Duplicate offering (same subject + class + overlapping period) → 409.
  const dup = await offer('Information Technology', 'BS-IT');
  assert.equal(dup.status, 409, JSON.stringify(dup.json));

  // A second same-named record would fork the shared subject → 409.
  const fork = await req('POST', '/api/academic/subjects', {
    ...ADM(), body: { name: 'Translation of Holy Quran', department: 'Information Technology' },
  });
  assert.equal(fork.status, 409, JSON.stringify(fork.json));
  assert.match(fork.json.error, /shared/i);

  // Shared code must not collide across departments for an overlapping programme.
  const codeClash = await req('POST', '/api/academic/subjects', {
    ...ADM(),
    body: { name: 'Quran Studies IT', code: 'THQ-101', department: 'Information Technology', programmes: ['BS-IT'] },
  });
  assert.equal(codeClash.status, 409, JSON.stringify(codeClash.json));

  // Non-shared cross-department offering refused with the way forward.
  const csSub = await req('POST', '/api/academic/subjects', {
    ...ADM(), body: { name: 'Compiler Construction', department: 'Computer Science', programmes: ['BS-CS'] },
  });
  assert.equal(csSub.status, 200, JSON.stringify(csSub.json));
  const cross = await req('POST', '/api/offerings', {
    ...ADM(),
    body: {
      subjectId: csSub.json.record.id, department: 'Information Technology', programme: 'BS-IT',
      session: '2023-2027', semester: '7th', shift: 'Evening',
    },
  });
  assert.equal(cross.status, 400, JSON.stringify(cross.json));
  assert.match(cross.json.error, /not marked Shared/);

  // Shared but programme not in applicability → refused.
  const wrongProg = await req('POST', '/api/offerings', {
    ...ADM(),
    body: {
      subjectId: thqId, department: 'Information Technology', programme: 'ADP-IT',
      session: '2023-2027', semester: '1st', shift: 'Morning',
    },
  });
  assert.equal(wrongProg.status, 400, JSON.stringify(wrongProg.json));
  assert.match(wrongProg.json.error, /applies to/);

  // Un-sharing while cross-department applicability remains → refused by catalogue rule.
  const unshare = await req('PUT', `/api/academic/subjects/${thqId}`, { ...ADM(), body: { shared: false } });
  assert.equal(unshare.status, 400, JSON.stringify(unshare.json));
});

test('phase4 shared chain: assignment → timetable → generated lecture for a shared subject in another department', async () => {
  await resetAll();
  const thq = await req('POST', '/api/academic/subjects', {
    ...ADM(),
    body: { name: 'Translation of Holy Quran', code: 'THQ-101', department: 'English', shared: true, programmes: ['BS-IT'] },
  });
  const off = await req('POST', '/api/offerings', {
    ...ADM(),
    body: {
      subjectId: thq.json.record.id, department: 'Information Technology', programme: 'BS-IT',
      session: '2023-2027', semester: '7th', shift: 'Evening',
    },
  });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const assign = await req('POST', '/api/teaching-assignments', {
    ...ADM(), body: { teacherId: 'T-101', email: 'teacher@example.com', offeringId: off.json.offering.id },
  });
  assert.equal(assign.status, 200, JSON.stringify(assign.json));
  const tt = await req('POST', '/api/timetable', {
    ...ADM(),
    body: {
      department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
      semester: '7th', shift: 'Evening', subject: 'Translation of Holy Quran',
      subjectId: thq.json.record.id, offeringId: off.json.offering.id,
      teacherId: 'T-101', email: 'teacher@example.com', day: dayName(), startTime: '13:30', endTime: '14:20', room: '24',
      effectiveFrom: plus(0), effectiveTo: plus(40),
    },
  });
  assert.equal(tt.status, 200, JSON.stringify(tt.json));
  assert.ok(tt.json.generation.created >= 1, 'lectures generated for shared subject');
  const mine = await req('GET', '/api/lectures/mine', { token: tokens.t101 });
  assert.equal(mine.status, 200);
  assert.ok(JSON.stringify(mine.json).includes('Translation of Holy Quran'), 'teacher sees the shared-subject lecture');
});

/* ------------------------------------------- Phase 5: leave documents */
const PDF = Buffer.from('%PDF-1.4\n% RollSync test certificate\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const docBody = (fileName, buf) => ({ fileName, dataBase64: buf.toString('base64') });

test('phase5 leave document: upload, authorized download only, magic-byte + size validation, audit', async () => {
  await resetAll();
  const apply = (document, from = 10, to = 11) => req('POST', '/api/leaves', {
    token: tokens.student,
    body: {
      fromDate: plus(from), toDate: plus(to), leaveType: 'Sick Leave',
      reason: 'Fever / Illness', contact: '0303-6253428', document,
    },
  });
  // Fake PDF (wrong magic bytes) refused; no leave created.
  const fake = await apply(docBody('certificate.pdf', Buffer.from('not a pdf at all')));
  assert.equal(fake.status, 400, JSON.stringify(fake.json));
  assert.match(fake.json.error, /PDF, JPG or PNG/);
  // Extension/content mismatch refused.
  const mismatch = await apply(docBody('certificate.jpg', PDF));
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.json.error, /rename/);
  // Oversize refused.
  const big = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024, 65)]);
  const oversize = await apply(docBody('big.pdf', big));
  assert.equal(oversize.status, 400);
  assert.match(oversize.json.error, /5 MB/);
  const mine0 = await req('GET', '/api/leaves', { token: tokens.student });
  assert.equal(mine0.json.leaves.filter((l) => l.fromDate === plus(10)).length, 0, 'bad documents create no leave');

  // Valid PDF attaches; metadata on the leave, bytes never in list payloads.
  const ok = await apply(docBody('medical-certificate.pdf', PDF));
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const leaveId = ok.json.leave.id;
  assert.equal(ok.json.leave.document.fileName, 'medical-certificate.pdf');
  assert.equal(ok.json.leave.document.mime, 'application/pdf');
  assert.ok(!JSON.stringify(ok.json).includes(PDF.toString('base64')), 'bytes not echoed in leave payload');

  // Authorized: Admin, owning student, assigned teacher (T-101 IT Evening).
  for (const [label, token] of [['admin', tokens.admin], ['owner', tokens.student], ['assigned teacher', tokens.t101]]) {
    const dl = await req('GET', `/api/leaves/${leaveId}/document`, { token });
    assert.equal(dl.status, 200, `${label} download`);
    assert.ok(dl.buffer.equals(PDF), `${label} receives exact bytes`);
    assert.match(dl.headers.get('content-type'), /application\/pdf/);
  }
  // Unauthorized: unassigned teacher (T-102 CS), another student.
  assert.equal((await req('GET', `/api/leaves/${leaveId}/document`, { token: tokens.t102 })).status, 403);
  assert.equal((await req('GET', `/api/leaves/${leaveId}/document`, { token: tokens.student2 })).status, 403);
  assert.equal((await req('GET', `/api/leaves/${leaveId}/document`)).status, 401);

  // Replace while Pending (PNG), then decide → document locked.
  const replaced = await req('POST', `/api/leaves/${leaveId}/document`, {
    token: tokens.student, body: { document: docBody('scan.png', PNG) },
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.json));
  assert.equal(replaced.json.leave.document.mime, 'image/png');
  const decide = await req('POST', `/api/leaves/${leaveId}/decision`, {
    token: tokens.t101, body: { status: 'Approved', reason: 'Certificate seen' },
  });
  assert.equal(decide.status, 200, JSON.stringify(decide.json));
  const locked = await req('POST', `/api/leaves/${leaveId}/document`, {
    token: tokens.student, body: { document: docBody('late.pdf', PDF) },
  });
  assert.equal(locked.status, 409);

  // Audit: upload + access entries exist.
  const audit = await req('GET', '/api/audit?limit=100', ADM());
  const types = (audit.json.audit || audit.json.entries || []).map((e) => e.type);
  assert.ok(types.includes('leave-document-upload'), `upload audited (${types.join(',')})`);
  assert.ok(types.includes('leave-document-access'), 'access audited');
});

/* ------------------------------------------------ Phase 5: cron */
test('phase5 cron: secret-gated, idempotent generation, news sweep inside', async () => {
  await resetAll();
  delete process.env.CRON_SECRET;
  const unconfigured = await req('GET', '/api/cron/daily');
  assert.equal(unconfigured.status, 503, 'no secret configured → cron disabled, never open');

  process.env.CRON_SECRET = 'test-cron-secret-123';
  try {
    assert.equal((await req('GET', '/api/cron/daily')).status, 401, 'missing secret refused');
    assert.equal((await req('GET', '/api/cron/daily', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    // A user session token is not a cron secret.
    assert.equal((await req('GET', '/api/cron/daily', { token: tokens.admin })).status, 401);

    // Published timetable entry (generation also runs on create).
    const tt = await req('POST', '/api/timetable', {
      ...ADM(),
      body: {
        department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
        semester: '7th', shift: 'Evening', subject: 'Programming Fundamentals',
        teacherId: 'T-101', email: 'teacher@example.com', day: dayName(), startTime: '09:00', endTime: '10:00', room: 'Lab 1',
        effectiveFrom: plus(0), effectiveTo: plus(40),
      },
    });
    assert.equal(tt.status, 200, JSON.stringify(tt.json));

    const run1 = await req('GET', '/api/cron/daily', { headers: { Authorization: 'Bearer test-cron-secret-123' } });
    assert.equal(run1.status, 200, JSON.stringify(run1.json));
    assert.equal(run1.json.entries, 1);
    assert.deepEqual(run1.json.failures, []);
    const run2 = await req('POST', '/api/cron/daily', { headers: { 'x-cron-secret': 'test-cron-secret-123' } });
    assert.equal(run2.status, 200, JSON.stringify(run2.json));
    assert.equal(run2.json.generation.created, 0, 'second run creates nothing — idempotent');
    assert.equal(run2.json.generation.removed, 0);
  } finally {
    delete process.env.CRON_SECRET;
  }
});

/* --------------------------------------- Phase 5: news + announcements */
test('phase5 news: scheduled start hides + alerts once on publish; expiry auto-archives', async () => {
  await resetAll();
  const soon = new Date(Date.now() + 1500).toISOString();
  const created = await req('POST', '/api/news', {
    ...ADM(),
    body: { title: 'Scheduled notice', body: 'Starts soon', category: 'Notice', audience: 'Students', startsAt: soon },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.scheduled, true);
  assert.equal(created.json.notified, 0, 'no alert before start');
  const studentView0 = await req('GET', '/api/news', { token: tokens.student });
  assert.ok(!studentView0.json.news.some((n) => n.title === 'Scheduled notice'), 'hidden from readers before start');
  const adminView0 = await req('GET', '/api/news', ADM());
  assert.ok(adminView0.json.news.some((n) => n.title === 'Scheduled notice' && n.scheduled), 'admin sees it flagged scheduled');

  await sleep(1700);
  const studentView1 = await req('GET', '/api/news', { token: tokens.student });
  assert.ok(studentView1.json.news.some((n) => n.title === 'Scheduled notice'), 'visible after start (sweep on read)');
  const notifs = await req('GET', '/api/notifications?limit=50', { token: tokens.student });
  assert.equal(notifs.json.notifications.filter((n) => n.type === 'news' && n.title === 'Scheduled notice').length, 1, 'alerted exactly once');
  await req('GET', '/api/news', { token: tokens.student });
  const notifs2 = await req('GET', '/api/notifications?limit=50', { token: tokens.student });
  assert.equal(notifs2.json.notifications.filter((n) => n.type === 'news' && n.title === 'Scheduled notice').length, 1, 'sweep never re-alerts');

  // Expiry auto-archive.
  const exp = await req('POST', '/api/news', {
    ...ADM(),
    body: {
      title: 'Short-lived notice', body: 'Expires now', category: 'General', audience: 'All',
      expiresAt: new Date(Date.now() + 1500).toISOString(),
    },
  });
  assert.equal(exp.status, 200, JSON.stringify(exp.json));
  await sleep(1700);
  const after = await req('GET', '/api/news', ADM());
  const item = after.json.news.find((n) => n.title === 'Short-lived notice');
  assert.ok(item && item.archived === true && item.expired === true, 'expired item auto-archived, visible in manage list');
  const studentAfter = await req('GET', '/api/news', { token: tokens.student });
  assert.ok(!studentAfter.json.news.some((n) => n.title === 'Short-lived notice'), 'expired hidden from readers');
});

test('phase5 announcements: default 30-day expiry, custom expiry + future start honoured, audit retained', async () => {
  await resetAll();
  const ann = await req('POST', '/api/notifications/announce', {
    ...ADM(), body: { audience: 'students', message: 'Default expiry announcement' },
  });
  assert.equal(ann.status, 200, JSON.stringify(ann.json));
  const days = (Date.parse(ann.json.expiresAt) - Date.now()) / 86400000;
  assert.ok(days > 29 && days <= 30, `default expiry ~30 days (got ${days})`);
  const mine = await req('GET', '/api/notifications?limit=50', { token: tokens.student });
  assert.ok(mine.json.notifications.some((n) => n.message === 'Default expiry announcement'));

  const short = await req('POST', '/api/notifications/announce', {
    ...ADM(),
    body: { audience: 'students', message: 'Short announcement', expiresAt: new Date(Date.now() + 1500).toISOString() },
  });
  assert.equal(short.status, 200);
  const future = await req('POST', '/api/notifications/announce', {
    ...ADM(),
    body: { audience: 'students', message: 'Future announcement', startsAt: plus(7), expiresAt: plus(14) },
  });
  assert.equal(future.status, 200, JSON.stringify(future.json));
  const badWindow = await req('POST', '/api/notifications/announce', {
    ...ADM(),
    body: { audience: 'students', message: 'Bad window', startsAt: plus(7), expiresAt: plus(1) },
  });
  assert.equal(badWindow.status, 400);

  let list = await req('GET', '/api/notifications?limit=50', { token: tokens.student });
  assert.ok(list.json.notifications.some((n) => n.message === 'Short announcement'), 'visible inside window');
  assert.ok(!list.json.notifications.some((n) => n.message === 'Future announcement'), 'hidden before start');
  const unreadBefore = (await req('GET', '/api/notifications/unread-count', { token: tokens.student })).json.unread;

  await sleep(1700);
  list = await req('GET', '/api/notifications?limit=50', { token: tokens.student });
  assert.ok(!list.json.notifications.some((n) => n.message === 'Short announcement'), 'auto-expired from bell');
  const unreadAfter = (await req('GET', '/api/notifications/unread-count', { token: tokens.student })).json.unread;
  assert.equal(unreadAfter, unreadBefore - 1, 'unread count drops on expiry');

  const audit = await req('GET', '/api/audit?limit=100', ADM());
  const types = (audit.json.audit || audit.json.entries || []).map((e) => e.type);
  assert.ok(types.includes('announcement'), 'announcement audit retained after expiry');
});

/* ------------------------------------------- login performance guard */
test('login perf: parallel auth writes keep session, throttle and dashboard behaviour', async () => {
  await resetAll();
  // Wrong passwords still throttle-count; correct login still clears.
  for (let i = 0; i < 3; i++) {
    assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'wrong' } })).status, 401);
  }
  const ok = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  assert.ok(ok.token);
  const boot = await req('GET', '/api/bootstrap', { token: ok.token });
  assert.equal(boot.status, 200, 'session valid immediately after login');
  const home = await req('GET', '/api/dashboard/home', { token: ok.token });
  assert.equal(home.status, 200);
  assert.ok(home.json.overview && home.json.overview.counts, 'dashboard payload intact');
  // Chart axis shows the real range: full Mon-Sat week + full month,
  // empty days present with pct null (never stretched/filtered away).
  assert.equal(home.json.series.week.length, 6, 'week series is Mon-Sat');
  assert.ok(home.json.series.month.length >= 28, 'month series covers the whole month');
  assert.ok(home.json.series.month.every((d) => d.marked > 0 || d.pct === null), 'empty days have pct null');
  const teacherHome = await req('GET', '/api/dashboard/home', { token: tokens.t101 });
  assert.equal(teacherHome.status, 200, 'teacher dashboard (parallel TA load) intact');
  // Logout still invalidates immediately.
  await req('POST', '/api/auth/logout', { token: ok.token });
  assert.equal((await req('GET', '/api/bootstrap', { token: ok.token })).status, 401);
});
