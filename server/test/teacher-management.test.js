'use strict';
/* Teacher Management redesign: stats/filters, invitation add,
   derived profile, reset-access honest email pending, transfer
   preview conflicts, legacy migration parity, guarded delete. */
delete process.env.MONGO_URI;
delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base; let admin;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
});
after(() => server && server.close());

test('list: stats, teaching load, role/status filters, no password fields', async () => {
  const list = await req('GET', '/api/admin/teachers', { token: admin });
  assert.equal(list.status, 200);
  assert.ok(list.json.stats.total >= 3 && list.json.stats.active >= 3);
  assert.ok(list.json.teachers.every((t) => !('password' in t) && t.teachingLoad));
  const pending = await req('GET', '/api/admin/teachers?status=pending', { token: admin });
  assert.ok(pending.json.teachers.every((t) => t.activationPending || (!t.lastLogin && t.mustChangePassword)));
  const unauth = await req('GET', '/api/admin/teachers');
  assert.equal(unauth.status, 401);
});

test('add teacher invitation: no password typed, honest email pending, duplicates refused', async () => {
  const add = await req('POST', '/api/teachers', { token: admin, body: { name: 'New Faculty', teacherId: 'T-900', email: 'new.faculty@example.com', department: 'Information Technology', shift: 'Evening', designation: 'Lecturer', employmentStatus: 'Contract' } });
  assert.equal(add.status, 200, JSON.stringify(add.json));
  assert.equal(add.json.teacher.activationPending, true);
  assert.equal(add.json.invitation.emailPending, true);
  assert.equal(add.json.invitation.sent, false);
  const dupId = await req('POST', '/api/teachers', { token: admin, body: { name: 'Dup', teacherId: 't-900', email: 'dup@example.com', department: 'Information Technology', shift: 'Evening' } });
  assert.equal(dupId.status, 400);
  const dupEmail = await req('POST', '/api/teachers', { token: admin, body: { name: 'Dup2', teacherId: 'T-901', email: 'NEW.FACULTY@example.com', department: 'Information Technology', shift: 'Evening' } });
  assert.equal(dupEmail.status, 409);
});

test('profile derived from timetable, activity, reset-access honest', async () => {
  const profile = await req('GET', '/api/teachers/T-101/profile', { token: admin });
  assert.equal(profile.status, 200, JSON.stringify(profile.json));
  assert.ok(Array.isArray(profile.json.teaching.subjects));
  assert.ok(!('password' in profile.json.teacher));
  const activity = await req('GET', '/api/teachers/T-900/activity', { token: admin });
  assert.equal(activity.status, 200);
  assert.ok(activity.json.rows.some((r) => r.type === 'teacher-create'));
  const reset = await req('POST', '/api/teachers/T-900/reset-access', { token: admin, body: {} });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.emailPending, true);
  assert.equal(reset.json.sent, false);
});

test('transfer preview + legacy report/migrate parity', async () => {
  const preview = await req('GET', '/api/teachers/T-101/transfer-preview?toTeacherId=T-102', { token: admin });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.ok(Array.isArray(preview.json.entries) && Array.isArray(preview.json.conflicts));
  const report = await req('GET', '/api/admin/teachers/legacy-scope-report', { token: admin });
  assert.equal(report.status, 200);
  assert.ok(report.json.summary.teachersWithLegacy >= 1);
  const migrate = await req('POST', '/api/admin/teachers/legacy-scope-migrate', { token: admin, body: {} });
  assert.equal(migrate.status, 200, JSON.stringify(migrate.json));
  // Unmatched teachers keep granting access: report still lists them not disabled.
  const after2 = await req('GET', '/api/admin/teachers/legacy-scope-report', { token: admin });
  for (const u of migrate.json.unmatched) {
    const row = after2.json.rows.find((r) => r.teacherId === u.teacherId);
    assert.equal(row.legacyScopeDisabled, false);
  }
  for (const id of migrate.json.migrated) {
    const row = after2.json.rows.find((r) => r.teacherId === id);
    assert.equal(row.legacyScopeDisabled, true);
    assert.equal(row.fullyCovered, true);
  }
});

test('deactivate/reactivate + delete only unlinked', async () => {
  const deact = await req('PUT', '/api/teachers/T-900', { token: admin, body: { active: false } });
  assert.equal(deact.json.teacher.active, false);
  const react = await req('PUT', '/api/teachers/T-900', { token: admin, body: { active: true } });
  assert.equal(react.json.teacher.active, true);
  const linked = await req('DELETE', '/api/teachers/T-101', { token: admin, body: { confirmName: 'Prof. Ayesha Khan' } });
  assert.equal(linked.status, 409);
  const del = await req('DELETE', '/api/teachers/T-900', { token: admin, body: { confirmName: 'New Faculty' } });
  assert.equal(del.status, 200, JSON.stringify(del.json));
});

test('assigned teaching load: workload detail from published timetable + credit hours', async () => {
  const subj = await req('POST', '/api/subjects', { token: admin, body: { name: 'Workload Subject', code: 'WL-101', subjectType: 'Theory', creditHours: 3 } });
  assert.ok([200, 201, 409].includes(subj.status), JSON.stringify(subj.json));
  const entry = { department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th',
    shift: 'Evening', subject: 'Workload Subject', subjectCode: 'WL-101', teacherId: 'T-102', day: 'Tuesday',
    startTime: '13:30', endTime: '15:10', room: '26', lectureUnits: 2, effectiveFrom: '2026-12-21', effectiveTo: '2027-03-31' };
  const create = await req('POST', '/api/timetable', { token: admin, body: entry });
  assert.equal(create.status, 200, JSON.stringify(create.json));
  const profile = await req('GET', '/api/teachers/T-102/profile', { token: admin });
  const w = profile.json.teaching.workload;
  assert.ok(w.weeklyLectures >= 1 && w.weeklyUnits >= 2, JSON.stringify(w));
  const row = w.rows.find((r) => r.subject === 'Workload Subject');
  assert.ok(row, 'workload row present');
  assert.equal(row.creditHours, 3);
  assert.equal(row.requiredUnits, 48);
  assert.equal(row.scheduledUnits, row.weeklyUnits * w.teachingWeeks);
  const list = await req('GET', '/api/admin/teachers', { token: admin });
  const t102 = list.json.teachers.find((t) => t.teacherId === 'T-102');
  assert.ok(t102.teachingLoad.weeklyUnits >= 2, 'list weekly units');
});
