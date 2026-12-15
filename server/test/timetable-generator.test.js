'use strict';
/* Semester-wise timetable generator: management dashboard, draft →
   validate → publish distribution, printable sheet, PDF/CSV export,
   copy-as-draft, conflict blocking, student/teacher scope. */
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
  return { status: res.status, json, text, type: res.headers.get('content-type') || '' };
}
const ADM = () => ({ token: tokens.admin });
const plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const entry = (over = {}) => ({ department: 'Information Technology', programme: 'BS-IT', session: '2023-2027',
  semester: '7th', shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101',
  day: 'Monday', period: 7, startTime: '13:30', endTime: '14:20', room: '24',
  effectiveFrom: plus(0), effectiveTo: plus(90), status: 'draft', ...over });

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  let r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  await req('POST', '/api/admin/reset-demo', { ...ADM() });
  r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  r = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  tokens.teacher = r.json.token;
  r = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  tokens.student = r.json && r.json.token;
});
after(() => server && server.close());

test('draft hidden, validate, publish distributes to students + teacher, sheet + exports', async () => {
  const a = await req('POST', '/api/timetable', { ...ADM(), body: entry() });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  const b = await req('POST', '/api/timetable', { ...ADM(), body: entry({ day: 'Tuesday', subject: 'Database Systems', teacherId: 'T-103' }) });
  assert.equal(b.status, 200, JSON.stringify(b.json));

  // Draft invisible to student
  let mine = await req('GET', '/api/timetable/mine', { token: tokens.student });
  assert.equal(mine.json.timetable.length, 0, 'drafts never reach students');

  const mgmt = await req('GET', '/api/timetable/management', ADM());
  assert.equal(mgmt.status, 200);
  assert.ok(mgmt.json.stats.draftTimetables >= 1);
  assert.ok(mgmt.json.documents.some((d) => d.semester === '7th' && d.draft === 2));

  const val = await req('POST', '/api/timetable/validate', { ...ADM(), body: {} });
  assert.equal(val.json.canPublish, true, JSON.stringify(val.json.conflicts));

  const pub = await req('POST', '/api/timetable/publish', { ...ADM(), body: { reason: 'Semester start', approvedBy: 'Incharge Timetable' } });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  assert.equal(pub.json.published, 2);
  assert.ok(pub.json.notifiedStudents >= 4, `students notified: ${pub.json.notifiedStudents}`);
  assert.equal(pub.json.publication.version, 1);
  assert.deepEqual(pub.json.publication.scopeKeys, ['2023-2027|7th|Evening']);

  mine = await req('GET', '/api/timetable/mine', { token: tokens.student });
  assert.equal(mine.json.timetable.length, 2, 'published timetable auto-distributed to student');
  const tmine = await req('GET', '/api/timetable/mine', { token: tokens.teacher });
  assert.equal(tmine.json.timetable.length, 1, 'teacher sees only own lectures');

  // Student sheet is forced to own scope even if other params sent
  const sheet = await req('GET', '/api/timetable/semester?session=1999-2003&semester=1st&shift=Morning', { token: tokens.student });
  assert.equal(sheet.status, 200);
  assert.equal(sheet.json.sheet.semester, '7th');
  assert.equal(sheet.json.sheet.version, 1);
  assert.ok(sheet.json.sheet.periods.length >= 3, 'configurable period columns');
  assert.ok(sheet.json.sheet.fridayPeriods.length >= 3, 'separate Friday timings');
  assert.ok(sheet.json.sheet.rows.some((r) => r.programme === 'BS-IT' && r.room === '24'));

  const csv = await req('GET', '/api/timetable/semester/export?session=2023-2027&semester=7th&shift=Evening&format=csv', ADM());
  assert.equal(csv.status, 200); assert.match(csv.text, /FRIDAY TIMING/); assert.match(csv.text, /BS-IT/);
  const pdf = await req('GET', '/api/timetable/semester/export?session=2023-2027&semester=7th&shift=Evening&format=pdf', ADM());
  assert.equal(pdf.status, 200); assert.match(pdf.type, /pdf/); assert.ok(pdf.text.startsWith('%PDF'));

  // Student notification exists
  const notif = await req('GET', '/api/notifications', { token: tokens.student });
  assert.ok(JSON.stringify(notif.json).includes('Timetable published'));
});

test('critical conflict blocks publish with understandable message; copy as draft', async () => {
  // Draft clashing with published teacher slot (different class)
  const clash = await req('POST', '/api/timetable', { ...ADM(), body: entry({
    department: 'Computer Science', programme: 'BS-CS', subject: 'Data Structures', room: '99' }) });
  // Create-time validation may already refuse; either way publish must not create clash
  if (clash.status === 200) {
    const pub = await req('POST', '/api/timetable/publish', { ...ADM(), body: { ids: [clash.json.entry.id] } });
    assert.equal(pub.status, 409);
    assert.match(pub.json.error, /already assigned|occupied|another lecture/);
  } else {
    assert.equal(clash.status, 409);
    assert.match(clash.json.error, /conflict/i);
  }
  const copy = await req('POST', '/api/timetable/copy', { ...ADM(), body: {
    from: { session: '2023-2027', semester: '7th', shift: 'Evening' },
    to: { session: '2023-2027', semester: '5th', shift: 'Evening' },
    effectiveFrom: plus(0), effectiveTo: plus(90) } });
  assert.equal(copy.status, 200, JSON.stringify(copy.json));
  assert.ok(copy.json.created >= 1, 'copied entries created as draft');
  const mgmt = await req('GET', '/api/timetable/management?semester=5th', ADM());
  assert.ok(mgmt.json.documents.some((d) => d.semester === '5th' && d.draft >= 1));
  // Teacher cannot use management
  const denied = await req('GET', '/api/timetable/management', { token: tokens.teacher });
  assert.ok([401, 403].includes(denied.status));
});
