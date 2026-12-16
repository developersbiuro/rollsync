'use strict';
/* Phase C: items 10-16.
   10 server pagination+sorting (students, attendance records via
      reports/query, audit, lectures) with backward-compatible
      defaults; 13 email failure messages + honest SMTP status;
   14 health + monitoring hooks; 16 desktop updater version
      endpoint contract. Client items 11-12 (focus trap, toasts,
      hash deep links, Tailwind) are covered by source assertions
      here plus the client build — there is no browser in CI. */
delete process.env.MONGO_URI;
delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
const fs = require('fs');
const path = require('path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
const mailer = require('../src/mailer');
const monitoring = require('../src/monitoring');
const { parsePagination, paginate, applySort } = require('../src/pagination');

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
const login = async (p, body) => (await req('POST', p, { body })).json.token;

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  if (app.throttle && app.throttle._clearForTest) await app.throttle._clearForTest();
  T.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  await req('POST', '/api/admin/reset-demo', { token: T.admin });
  T.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  T.teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  T.student = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  assert.ok(T.admin && T.teacher && T.student);
});
after(() => { server && server.close(); });

test('10 pagination helper: opt-in only, caps, offset/page equivalence, allow-listed sort', () => {
  assert.equal(parsePagination({}), null);
  assert.equal(parsePagination({ sort: 'name' }), null);
  assert.deepEqual(parsePagination({ page: '2', pageSize: '10' }), { page: 2, pageSize: 10, limit: 10, offset: 10 });
  assert.equal(parsePagination({ pageSize: '99999' }).pageSize, 500);
  assert.equal(parsePagination({ offset: '25', limit: '10' }).page, 3);
  const list = Array.from({ length: 25 }, (_, i) => ({ n: i }));
  const pg = paginate(list, parsePagination({ page: '3', pageSize: '10' }));
  assert.equal(pg.total, 25); assert.equal(pg.totalPages, 3); assert.equal(pg.items.length, 5);
  assert.equal(paginate(list, parsePagination({ page: '99', pageSize: '10' })).page, 3);
  const rows = [{ name: 'b' }, { name: 'a' }, { name: null }];
  assert.deepEqual(applySort(rows, { sort: 'name' }, { name: 'name' }).map((r) => r.name), ['a', 'b', null]);
  assert.deepEqual(applySort(rows, { sort: 'name', order: 'desc' }, { name: 'name' }).map((r) => r.name), ['b', 'a', null]);
  assert.equal(applySort(rows, { sort: 'password' }, { name: 'name' }), rows, 'unknown sort ignored');
});

test('10 students: default shape unchanged, page/sort opt-in, role guard kept', async () => {
  const all = await req('GET', '/api/students', { token: T.admin });
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.json.students) && all.json.students.length >= 3);
  assert.equal(all.json.total, all.json.students.length);
  const p1 = await req('GET', '/api/students?page=1&pageSize=2&sort=name&order=asc', { token: T.admin });
  assert.equal(p1.json.students.length, 2);
  assert.equal(p1.json.page, 1); assert.equal(p1.json.pageSize, 2);
  assert.ok(p1.json.totalPages >= 2);
  const p2 = await req('GET', '/api/students?page=2&pageSize=2&sort=name&order=asc', { token: T.admin });
  assert.notEqual(p1.json.students[0].id, p2.json.students[0].id);
  const desc = await req('GET', '/api/students?page=1&pageSize=2&sort=name&order=desc', { token: T.admin });
  assert.ok(desc.json.students[0].name >= p1.json.students[0].name);
  const bad = await req('GET', '/api/students?sort=passwordHash&page=1&pageSize=2', { token: T.admin });
  assert.equal(bad.status, 200, 'unknown sort field is ignored, not an error');
  assert.equal((await req('GET', '/api/students?page=1', { token: T.student })).status, 403);
});

test('10 audit: page/pageSize + sort, legacy limit/offset still works', async () => {
  const legacy = await req('GET', '/api/audit?limit=2&offset=0', { token: T.admin });
  assert.equal(legacy.status, 200);
  assert.ok(legacy.json.audit.length <= 2 && legacy.json.total >= legacy.json.audit.length);
  const paged = await req('GET', '/api/audit?page=1&pageSize=2&sort=at&order=desc', { token: T.admin });
  assert.equal(paged.json.page, 1); assert.equal(paged.json.pageSize, 2);
  assert.deepEqual(paged.json.audit.map((a) => a.id), legacy.json.audit.map((a) => a.id), 'newest-first default preserved');
  assert.equal((await req('GET', '/api/audit?page=1', { token: T.teacher })).status, 403);
});

test('10 lectures: pagination + sort opt-in, default unchanged', async () => {
  const all = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled', { token: T.admin });
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.json.lectures));
  const paged = await req('GET', '/api/lectures/mine?all=1&status=Scheduled,Open,Closed,Cancelled&page=1&pageSize=2&sort=date&order=desc', { token: T.admin });
  assert.ok(paged.json.lectures.length <= 2);
  assert.equal(paged.json.total, all.json.lectures.length);
  if (paged.json.lectures.length === 2) assert.ok(paged.json.lectures[0].date >= paged.json.lectures[1].date);
  const limited = await req('GET', '/api/lectures/mine?limit=1', { token: T.admin });
  assert.ok(limited.json.lectures.length <= 1, 'legacy limit still honoured');
});

test('10 attendance records: reports/query paginates detailed rows only when asked; aggregates stay full', async () => {
  const full = await req('GET', '/api/reports/query', { token: T.admin });
  assert.equal(full.status, 200);
  const paged = await req('GET', '/api/reports/query?page=1&pageSize=2&sort=date&order=desc', { token: T.admin });
  assert.ok(paged.json.lectures.length <= 2);
  assert.equal(paged.json.detailedTotal, full.json.lectures.length);
  assert.deepEqual(paged.json.totals, full.json.totals, 'totals cover the full result, not the page');
  assert.deepEqual(paged.json.summary, full.json.summary);
  if (paged.json.lectures.length === 2) assert.ok(paged.json.lectures[0].date >= paged.json.lectures[1].date);
});

test('13 email: honest SMTP status (no values) + clear failure messages', async () => {
  const st = mailer.status();
  assert.equal(st.configured, false);
  assert.deepEqual(st.missing.sort(), ['SMTP_HOST', 'SMTP_PASS', 'SMTP_USER']);
  assert.ok(!JSON.stringify(st).match(/pass(word)?\s*[:=]\s*\S/i), 'no secret value in status');
  assert.match(mailer.friendlyError(Object.assign(new Error('x'), { code: 'MAIL_NOT_CONFIGURED' })), /not set up|setup is pending/i);
  assert.match(mailer.friendlyError(new Error('SMTP password refused: 535 5.7.8 BadCredentials')), /rejected the sign-in|App Password/i);
  assert.match(mailer.friendlyError(new Error('SMTP connection failed: getaddrinfo ENOTFOUND smtp.gmail.com')), /could not reach|connection/i);
  assert.match(mailer.friendlyError(new Error('SMTP timeout waiting for greeting')), /timed out|timeout/i);
  assert.match(mailer.friendlyError(new Error('SMTP RCPT TO refused: 550 mailbox unavailable')), /recipient|address/i);
  /* Live endpoint while SMTP env is absent in this sandbox: honest
     503, no pretend-sent. (Real inbox test needs the owner App
     Password in Vercel — pending, see docs/PHASE-C.md.) */
  const forgot = await req('POST', '/api/auth/forgot-password/request', { body: { email: 'nobody@example.com' } });
  assert.equal(forgot.status, 503);
  assert.equal(forgot.json.emailSetupPending, true);
  const storage = await req('GET', '/api/admin/storage', { token: T.admin });
  assert.equal(storage.json.readiness.emailStatus.configured, false);
  assert.ok(Array.isArray(storage.json.readiness.emailStatus.missing));
});

test('14 health + monitoring: shape, counters, redacted error event', async () => {
  const h = await req('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);
  assert.equal(typeof h.json.uptimeSec, 'number');
  assert.equal(h.json.emailConfigured, false);
  assert.equal(typeof h.json.monitoring.errors5xx, 'number');
  const before5xx = monitoring.status().errors5xx;
  const ev = monitoring.reportError(new Error('boom secret-token-123'), { method: 'GET', originalUrl: '/api/x?token=secret-token-123' }, 500);
  assert.equal(ev.path, '/api/x', 'query string (and any token in it) is stripped');
  assert.equal(monitoring.status().errors5xx, before5xx + 1);
  assert.equal(monitoring.status().webhookConfigured, false);
});

test('16 desktop updater contract: /api/app/version carries desktop 1.0.5 + installer URL, no-store', async () => {
  const v = await req('GET', '/api/app/version');
  assert.equal(v.status, 200);
  assert.equal(v.json.desktop.version, '1.0.5');
  assert.match(v.json.desktop.downloadUrl, /RollSync-Setup\.exe$/);
  assert.equal(v.json.android.versionCode, 7);
  assert.equal(v.json.android.versionName, '1.0.6');
  assert.match(String(v.headers.get('cache-control') || ''), /no-store/);
});

test('11-12 client: focus trap, toast stack, hash deep links, Tailwind surfaces exist; public routes preserved', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', p), 'utf8');
  const ui = read('components/ui.jsx');
  assert.match(ui, /useFocusTrap/);
  assert.match(ui, /Escape/);
  assert.match(ui, /ToastProvider/);
  assert.match(ui, /slice\(0, 4\)/, 'toast stack is capped');
  assert.match(ui, /PaginationControls/);
  const app = read('App.jsx');
  assert.match(app, /#\/\$\{/, 'hash deep links are written');
  assert.match(app, /hashchange/);
  assert.match(app, /PUBLIC_PAGES/, 'public routes preserved');
  assert.match(app, /'\/download'/, 'download route preserved');
  assert.match(app, /ToastProvider/);
  const help = read('components/Help.jsx');
  assert.match(help, /useFocusTrap/, 'help modal traps focus');
  const install = read('components/InstallPrompt.jsx');
  assert.match(install, /useFocusTrap/, 'install modal traps focus');
  /* Tailwind migration: converted surfaces use utilities; the
     legacy stylesheet is still imported (no blind removal). */
  const admin = read('components/AdminPortal.jsx');
  assert.match(admin, /PaginationControls/);
  const main = read('main.jsx');
  assert.match(main, /styles\.css/);
  assert.match(main, /tailwind\.css/);
});
