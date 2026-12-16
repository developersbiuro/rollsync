'use strict';
/* Workflow gap pass: promotion preview/eligibility, co-teaching,
   timetable archive, invalid academic combination rejection. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base; const tokens = {};
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null;
  try { json = JSON.parse(text); } catch { /* export */ }
  return { status: res.status, json, text };
}
const ADM = () => ({ token: tokens.admin });
const plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  let r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  await req('POST', '/api/admin/reset-demo', ADM());
  r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
});
after(() => server && server.close());

test('invalid academic combination is rejected server-side', async () => {
  const r = await req('POST', '/api/students', { ...ADM(), body: {
    name: 'Gap Test', collegeRoll: '999001', phone: '0300-1234567', email: 'gap1@example.com',
    department: 'Computer Science', program: 'BS-IT', semester: '7th', session: '2023-2027', shift: 'Evening',
  } });
  assert.ok(r.status >= 400, `invalid combo rejected: ${r.status} ${JSON.stringify(r.json)}`);
});

test('promotion preview shows eligibility before central promotion', async () => {
  const body = { department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', shift: 'Evening', fromSemester: '7th' };
  const prev = await req('POST', '/api/classes/promote-semester/preview', { ...ADM(), body });
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  assert.equal(prev.json.toSemester, '8th');
  assert.ok(prev.json.eligibleCount >= 1);
  assert.ok(prev.json.students.length === prev.json.eligibleCount);
  const fin = await req('POST', '/api/classes/promote-semester/preview', { ...ADM(), body: { ...body, fromSemester: '8th' } });
  assert.equal(fin.json.isFinal, true);
  assert.equal(fin.json.eligibleCount, 0);
});

test('co-teaching: second teacher on same offering, duplicate same teacher blocked', async () => {
  const off = await req('POST', '/api/offerings', { ...ADM(), body: {
    subjectId: 'SUB-1', department: 'Information Technology', programme: 'BS-IT',
    session: '2023-2027', semester: '7th', shift: 'Evening',
  } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const offeringId = off.json.offering.id;
  const lead = await req('POST', '/api/teaching-assignments', { ...ADM(), body: { teacherId: 'T-101', offeringId, assignmentRole: 'Lead Teacher' } });
  assert.equal(lead.status, 200, JSON.stringify(lead.json));
  const co = await req('POST', '/api/teaching-assignments', { ...ADM(), body: { teacherId: 'T-103', offeringId, assignmentRole: 'Co-teacher' } });
  assert.equal(co.status, 200, JSON.stringify(co.json));
  assert.equal(co.json.assignment.assignmentRole, 'Co-teacher');
  const dup = await req('POST', '/api/teaching-assignments', { ...ADM(), body: { teacherId: 'T-101', offeringId } });
  assert.equal(dup.status, 409);
  const bad = await req('POST', '/api/teaching-assignments', { ...ADM(), body: { teacherId: 'T-102', offeringId, assignmentRole: 'Boss' } });
  assert.equal(bad.status, 400);
});

test('timetable archive removes entry from views, history preserved', async () => {
  const e = await req('POST', '/api/timetable', { ...ADM(), body: {
    department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
    semester: '7th', shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101',
    day: 'Wednesday', period: 7, startTime: '13:30', endTime: '14:20', room: '24',
    effectiveFrom: plus(0), effectiveTo: plus(90), status: 'draft',
  } });
  assert.equal(e.status, 200, JSON.stringify(e.json));
  const id = e.json.entry.id;
  const arch = await req('POST', '/api/timetable/archive', { ...ADM(), body: { ids: [id], reason: 'Test archive' } });
  assert.equal(arch.status, 200, JSON.stringify(arch.json));
  assert.equal(arch.json.archived, 1);
  const mgmt = await req('GET', '/api/timetable/management', ADM());
  assert.ok(mgmt.json.stats.archivedEntries >= 1);
  assert.equal(mgmt.json.stats.draftEntries, 0, 'archived is not counted as draft');
  const pub = await req('POST', '/api/timetable/publish', { ...ADM(), body: {} });
  assert.equal(pub.status, 400, 'archived entry cannot be published');
});
