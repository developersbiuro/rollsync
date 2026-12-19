'use strict';
/* Credit-hour engine: 1CH=16 units, teaching weeks configurable,
   scheduled/completed/remaining, cancelled never counts, warnings,
   workload/utilization exports. */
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
  semester: '7th', shift: 'Evening', teacherId: 'T-101', day: 'Monday', period: 7,
  startTime: '13:30', endTime: '14:20', room: '24',
  effectiveFrom: plus(0), effectiveTo: plus(120), status: 'draft', ...over });

before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await app.throttle._clearForTest();
  let r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  await req('POST', '/api/admin/reset-demo', ADM());
  r = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  tokens.admin = r.json.token;
  r = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  tokens.teacher = r.json.token;
});
after(() => server && server.close());

test('credit-hour targets, planning, completed units, warnings, exports', async () => {
  const subjects = [['Credit One', 'CH-101', 1], ['Credit Two', 'CH-102', 2], ['Credit Three', 'CH-103', 3], ['Credit Four', 'CH-104', 4], ['Credit Short', 'CH-105', 3]];
  for (const [name, code, creditHours] of subjects) {
    const r = await req('POST', '/api/subjects', { ...ADM(), body: { name, code, department: 'Information Technology', creditHours, subjectType: 'Theory' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  const planEntries = [
    entry({ subject: 'Credit One', day: 'Friday', startTime: '13:20', endTime: '14:10' }),
    entry({ subject: 'Credit Two', day: 'Monday', startTime: '14:20', endTime: '15:10', period: 8 }),
    entry({ subject: 'Credit Two', day: 'Tuesday', startTime: '14:20', endTime: '15:10', period: 8 }),
    entry({ subject: 'Credit Three', day: 'Monday' }),
    entry({ subject: 'Credit Three', day: 'Tuesday' }),
    entry({ subject: 'Credit Three', day: 'Wednesday' }),
    entry({ subject: 'Credit Four', day: 'Monday', startTime: '15:10', endTime: '16:00', period: 9 }),
    entry({ subject: 'Credit Four', day: 'Tuesday', startTime: '15:10', endTime: '16:00', period: 9 }),
    entry({ subject: 'Credit Four', day: 'Wednesday', startTime: '15:10', endTime: '16:00', period: 9 }),
    entry({ subject: 'Credit Four', day: 'Thursday', startTime: '15:10', endTime: '16:00', period: 9 }),
    entry({ subject: 'Credit Short', day: 'Saturday' }),
  ];
  for (const e of planEntries) {
    const r = await req('POST', '/api/timetable', { ...ADM(), body: e });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  // Validate surfaces credit shortage warning, publish still allowed (warning)
  const val = await req('POST', '/api/timetable/validate', { ...ADM(), body: {} });
  assert.ok(val.json.creditWarnings.some((w) => w.type === 'credit-hour-shortage' && /CH-105/.test(w.message)), JSON.stringify(val.json.creditWarnings));
  const pub = await req('POST', '/api/timetable/publish', { ...ADM(), body: {} });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  assert.ok(pub.json.creditWarnings.length >= 1);

  let plan = await req('GET', '/api/timetable/credit-plan', ADM());
  assert.equal(plan.status, 200);
  assert.equal(plan.json.teachingWeeks, 16);
  assert.equal(plan.json.lectureUnitsPerCreditHour, 16);
  const byCode = Object.fromEntries(plan.json.rows.map((r) => [r.subjectCode, r]));
  assert.equal(byCode['CH-101'].requiredUnits, 16);
  assert.equal(byCode['CH-102'].requiredUnits, 32);
  assert.equal(byCode['CH-103'].requiredUnits, 48);
  assert.equal(byCode['CH-104'].requiredUnits, 64);
  for (const c of ['CH-101', 'CH-102', 'CH-103', 'CH-104']) {
    assert.equal(byCode[c].scheduledUnits, byCode[c].requiredUnits, c);
    assert.equal(byCode[c].warning, null, c);
  }
  assert.equal(byCode['CH-105'].shortfallUnits, 32);
  assert.ok(plan.json.workload.some((w) => w.teacherId === 'T-101' && w.weeklyUnits >= 11));
  assert.ok(plan.json.roomUtilization.some((r) => r.room === '24'));

  // Teacher cannot read admin planning
  const forbidden = await req('GET', '/api/timetable/credit-plan', { token: tokens.teacher });
  assert.equal(forbidden.status, 403);

  // Completed units: close one Credit Three lecture, cancel another
  const mine = await req('GET', '/api/lectures/mine', { token: tokens.teacher });
  const lectures = (mine.json.lectures || mine.json.items || []).filter((l) => l.subject === 'Credit Three');
  assert.ok(lectures.length >= 2, JSON.stringify(mine.json).slice(0, 400));
  let r = await req('POST', `/api/lectures/${lectures[0].id}/open`, { token: tokens.teacher, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await req('POST', `/api/lectures/${lectures[0].id}/close`, { token: tokens.teacher, body: { markRemainingAbsent: true } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await req('POST', `/api/lectures/${lectures[1].id}/cancel`, { ...ADM(), body: { reason: 'Test cancellation' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  plan = await req('GET', '/api/timetable/credit-plan', ADM());
  const three = plan.json.rows.find((x) => x.subjectCode === 'CH-103');
  assert.equal(three.completedUnits, 1, 'only closed counts');
  assert.equal(three.cancelledUnits, 1);
  assert.equal(three.remainingUnits, 47);
  assert.equal(three.progressPercent, 2.1);

  // Teaching weeks configurable
  r = await req('POST', '/api/settings', { ...ADM(), body: { teachingWeeks: 8 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.teachingWeeks, 8);
  plan = await req('GET', '/api/timetable/credit-plan', ADM());
  assert.equal(plan.json.rows.find((x) => x.subjectCode === 'CH-103').scheduledUnits, 24);
  await req('POST', '/api/settings', { ...ADM(), body: { teachingWeeks: 16 } });

  // Exports
  for (const report of ['allocation', 'completion', 'shortfall', 'workload', 'utilization']) {
    const csv = await req('GET', `/api/timetable/credit-plan/export?report=${report}&format=csv`, ADM());
    assert.equal(csv.status, 200, report);
    assert.match(csv.type, /text\/csv/);
  }
  const pdf = await req('GET', '/api/timetable/credit-plan/export?report=completion&format=pdf', ADM());
  assert.equal(pdf.status, 200);
  assert.match(pdf.type, /application\/pdf/);
});
