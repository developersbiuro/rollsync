'use strict';

/* Master architecture (2026-12-15): integrity endpoint RBAC + shape,
   corrections queue access, announcements API unchanged, and the
   preserved routes behind removed nav items still respond; QR Cards
   nav kept per owner override ("QR card zaror bnana"). Demo mode — run with:
     node --test test/master-architecture.test.js */

delete process.env.MONGO_URI;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = require('../src/index');

let server;
let base;
const tokens = {};

async function req(method, p, { token, body } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
async function login(p, body) {
  const r = await req('POST', p, { body });
  assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.json)}`);
  return r.json.token;
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  tokens.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  await req('POST', '/api/admin/reset-demo', { token: tokens.admin });
  tokens.admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  tokens.teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const stu = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  tokens.student = stu.json && stu.json.token;
});
after(() => server && server.close());

test('integrity: admin gets checks, teacher/student refused', async () => {
  const ok = await req('GET', '/api/admin/integrity', { token: tokens.admin });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(Array.isArray(ok.json.checks) && ok.json.checks.length >= 8);
  for (const c of ok.json.checks) {
    assert.equal(typeof c.name, 'string');
    assert.equal(typeof c.count, 'number');
  }
  assert.equal(typeof ok.json.ok, 'boolean');
  const t = await req('GET', '/api/admin/integrity', { token: tokens.teacher });
  assert.equal(t.status, 403);
  if (tokens.student) {
    const s = await req('GET', '/api/admin/integrity', { token: tokens.student });
    assert.equal(s.status, 403);
  }
  const anon = await req('GET', '/api/admin/integrity', {});
  assert.ok([401, 403].includes(anon.status));
});

test('corrections queue + announcements + preserved routes respond', async () => {
  const disputes = await req('GET', '/api/disputes', { token: tokens.admin });
  assert.equal(disputes.status, 200);
  assert.ok(Array.isArray(disputes.json.disputes));
  const news = await req('GET', '/api/news', { token: tokens.admin });
  assert.equal(news.status, 200);
  const fp = await req('GET', '/api/fingerprint/status', { token: tokens.admin });
  assert.equal(fp.status, 200, 'fingerprint route preserved behind removed nav');
  assert.equal(fp.json.fingerprintEnabled, false);
  const notifs = await req('GET', '/api/notifications?limit=5', { token: tokens.admin });
  assert.equal(notifs.status, 200);
  const audit = await req('GET', '/api/audit?limit=5&offset=0', { token: tokens.admin });
  assert.equal(audit.status, 200);
  const records = await req('GET', '/api/reports/query', { token: tokens.admin });
  assert.equal(records.status, 200);
  assert.ok(Array.isArray(records.json.lectures));
});

test('ID cards PDF: admin bulk+single, teacher refused, audit logged', async () => {
  const res = await fetch(`${base}/api/students/cards/pdf?shift=Evening`, {
    headers: { Authorization: `Bearer ${tokens.admin}` },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/pdf/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.slice(0, 5).toString(), '%PDF-');
  assert.ok(buf.length > 10000, 'cards PDF has content');
  const boot = await req('GET', '/api/bootstrap', { token: tokens.admin });
  const first = (boot.json.students || [])[0];
  assert.ok(first && first.id, 'bootstrap student');
  const single = await fetch(`${base}/api/students/cards/pdf?ids=${first.id}`, {
    headers: { Authorization: `Bearer ${tokens.admin}` },
  });
  assert.equal(single.status, 200);
  assert.equal(Buffer.from(await single.arrayBuffer()).slice(0, 5).toString(), '%PDF-');
  const t = await req('GET', '/api/students/cards/pdf', { token: tokens.teacher });
  assert.equal(t.status, 403, 'teacher cannot bulk-download card secrets');
  const audit = await req('GET', '/api/audit?limit=50&offset=0', { token: tokens.admin });
  assert.ok((audit.json.audit || []).some((a) => a.type === 'cards-pdf-download'), 'download audit-logged');
});

test('sidebar source: exact groups, removed items absent, Announcements label', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../client/src/App.jsx'), 'utf8');
  for (const label of [
    'HOD Management', 'Teacher Management', 'Student Management',
    'Departments, Programs & Semesters', 'Subject Catalogue', 'Timetable & Classrooms', 'Student Promotion', 'Examination Management',
    'Corrections & Exceptions', 'Dynamic QR Sessions (Fallback)', 'Lectures', 'Attendance Records', 'QR Cards (Fallback)', 'Leave Requests',
    'Reports & Exports', 'Announcements', 'Notifications', 'Audit Logs',
    'Settings', 'Roles & Permissions', 'My Profile',
  ]) assert.ok(src.includes(`label: '${label}'`), `missing nav label ${label}`);
  for (const gone of ["label: 'Departments & Programs'", "label: 'Academic Sessions & Semesters'", "label: 'Fingerprint", "label: 'Mark Attendance'", "label: 'Teacher Attendance'", "label: 'News'", "label: 'Subject Offerings'", "label: 'Teaching Assignments'"]) {
    assert.ok(!src.includes(gone), `nav should not contain ${gone}`);
  }
  for (const group of ["group: 'People Management'", "group: 'Academic Management'", "group: 'Attendance Management'", "group: 'Reports & Communication'", "group: 'System'"]) {
    assert.ok(src.includes(group), `missing group ${group}`);
  }
});
