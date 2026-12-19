'use strict';
/* Owner 2026-12-19 timetable/lecture/register spec: daily register
   full roster, same-day edit with reason+audit, after-date
   correction request Admin approval, monthly register, lecture
   summary counts. */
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
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('register, same-day edit, correction approval, monthly register', async () => {
  const t = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  const token = t.json.token;

  const mine = await req('GET', '/api/lectures/mine?all=1&pageSize=200&sort=date&order=desc&status=Scheduled,Open,Closed,Cancelled', { token });
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  assert.ok(mine.json.summary && 'today' in mine.json.summary && 'pendingRequests' in mine.json.summary);
  assert.ok(mine.json.lectures.every((l) => l.counts && 'notMarked' in l));
  let lecture = mine.json.lectures.find((l) => l.status === 'Open') || mine.json.lectures.find((l) => l.status === 'Scheduled') || mine.json.lectures.find((l) => l.status === 'Closed' && l.editDeadline && l.editDeadline.editableToday);
  assert.ok(lecture, 'seed lecture exists');
  if (lecture.status === 'Scheduled') {
    const opened = await req('POST', `/api/lectures/${lecture.id}/open`, { token, body: {} });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    lecture = opened.json.lecture;
  }

  const reg = await req('GET', `/api/lectures/${lecture.id}/register`, { token });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  assert.ok(reg.json.rows.length > 0, 'full eligible roster');
  assert.equal(reg.json.summary.total, reg.json.rows.length);
  assert.ok(reg.json.header.subject && reg.json.editDeadline.deadline.includes('23:59:59'));
  assert.equal(reg.json.canEdit, true, 'opened today = same-day editable');

  const row = reg.json.rows.find((r) => r.active);
  const noReason = await req('POST', `/api/lectures/${lecture.id}/register/edit`, { token, body: { studentId: row.studentId, status: 'Present', reason: '' } });
  assert.equal(noReason.status, 400);
  const target = row.status === 'Present' ? 'Late' : 'Present';
  const edited = await req('POST', `/api/lectures/${lecture.id}/register/edit`, { token, body: { studentId: row.studentId, status: target, reason: 'Register test correction' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.newStatus, target);
  assert.ok(edited.json.history.some((h) => h.reason === 'Register test correction'), 'audit history visible');

  const other = reg.json.rows.find((r) => r.active && r.studentId !== row.studentId) || row;
  const reqStatus = other.status === 'Absent' ? 'Present' : 'Absent';
  const cr = await req('POST', '/api/attendance-correction-requests', { token, body: { lectureId: lecture.id, studentId: other.studentId, requestedStatus: reqStatus, reason: 'After-date correction test' } });
  assert.equal(cr.status, 200, JSON.stringify(cr.json));
  const teacherDecide = await req('POST', `/api/attendance-correction-requests/${cr.json.request.id}/decision`, { token, body: { decision: 'Approved' } });
  assert.equal(teacherDecide.status, 403, 'teacher cannot approve own request');

  const a = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  const decided = await req('POST', `/api/attendance-correction-requests/${cr.json.request.id}/decision`, { token: a.json.token, body: { decision: 'Approved', remarks: 'Verified' } });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  assert.equal(decided.json.request.status, 'Approved');
  const reg2 = await req('GET', `/api/lectures/${lecture.id}/register`, { token });
  assert.equal(reg2.json.rows.find((r) => r.studentId === other.studentId).status, reqStatus);

  const month = lecture.date.slice(0, 7);
  const monthly = await req('GET', `/api/reports/monthly-register?month=${month}`, { token });
  assert.equal(monthly.status, 200, JSON.stringify(monthly.json));
  assert.ok(monthly.json.columns.some((c) => c.lectureId === lecture.id));
  assert.ok(monthly.json.rows.length > 0 && monthly.json.rows.every((r) => 'percentage' in r));

  // Daily matrix + Mark Leave distinction (owner 2026-12-19).
  const leaveRow = reg2.json.rows.find((r) => r.active && r.studentId !== row.studentId && r.studentId !== other.studentId) || row;
  const leave = await req('POST', `/api/lectures/${lecture.id}/register/edit`, { token, body: { studentId: leaveRow.studentId, status: 'Leave', leaveType: 'Sick Leave', reason: 'Fever, informed by phone' } });
  assert.equal(leave.status, 200, JSON.stringify(leave.json));
  const leaveSaved = leave.json.rows.find((r) => r.studentId === leaveRow.studentId);
  assert.equal(leaveSaved.status, 'Leave');
  assert.equal(leaveSaved.verification, 'Leave Recorded by Teacher');
  assert.match(leaveSaved.remarks, /Leave \(Sick Leave\)/);
  const daily = await req('GET', `/api/reports/daily-register?date=${lecture.date}`, { token });
  assert.equal(daily.status, 200, JSON.stringify(daily.json));
  assert.ok(daily.json.columns.some((c) => c.lectureId === lecture.id && /^Lecture \d+$/.test(c.label)));
  const dRow = daily.json.rows.find((r) => r.studentId === leaveRow.studentId);
  assert.ok(dRow.cells.includes('LV'));
  const past = await req('GET', '/api/reports/daily-register?date=2020-01-01', { token });
  assert.equal(past.status, 200); assert.equal(past.json.columns.length, 0);
});
