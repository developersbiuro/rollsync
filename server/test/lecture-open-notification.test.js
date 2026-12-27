'use strict';
/* Owner 2026-12-27: teacher lecture open kare to enrolled students
   ko notification jay (in-app + FCM push; push is a quiet no-op
   unconfigured in tests). Reopen within 15 min must not spam. */
delete process.env.MONGO_URI;
process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED = 'true';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const login = async (path, body) => (await req('POST', path, { body })).json.token;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED; server && server.close(); });

test('lecture open notifies enrolled students once; quick reopen deduped', async () => {
  const admin = await login('/api/auth/admin-login', { adminId: 'admin', password: 'Admin#123' });
  const teacher = await login('/api/auth/teacher-login', { teacherId: 'T-101', password: 'Ayesha#101' });
  const st = await login('/api/auth/student-login', { collegeRoll: '232838', password: '113536' });
  assert.ok(admin && teacher && st);

  const nowPk = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const hh = String(nowPk.getUTCHours()).padStart(2, '0');
  const mm = String(nowPk.getUTCMinutes()).padStart(2, '0');
  const end = new Date(nowPk.getTime() + 30 * 60000);
  const endTime = `${String(end.getUTCHours()).padStart(2, '0')}:${String(end.getUTCMinutes()).padStart(2, '0')}`;
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    department: 'Information Technology', session: '2023-2027',
    shift: 'Evening', subject: 'Programming Fundamentals', teacherId: 'T-101',
    date: today(), startTime: `${hh}:${mm}`, endTime: endTime > `${hh}:${mm}` ? endTime : '23:59',
    reason: 'Lecture open notification test',
  } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const lectureId = mk.json.lecture.id;

  const count = async () => ((await req('GET', '/api/notifications?limit=50', { token: st })).json.notifications || [])
    .filter((n) => n.type === 'lecture-open' && n.relatedId === lectureId);

  const opened = await req('POST', `/api/lectures/${lectureId}/open`, { token: teacher, body: {} });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  const first = await count();
  assert.equal(first.length, 1, JSON.stringify(first));
  assert.match(first[0].title, /Lecture open/);
  assert.match(first[0].message, /Programming Fundamentals/);
  assert.match(first[0].message, /tap Check In/i);

  /* Already-open retry: no second notification. */
  assert.equal((await req('POST', `/api/lectures/${lectureId}/open`, { token: teacher, body: {} })).status, 200);
  assert.equal((await count()).length, 1);

  /* Close + immediate reopen: deduped inside 15 minutes. */
  const closed = await req('POST', `/api/lectures/${lectureId}/close`, { token: teacher, body: { confirm: true } });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  const reopened = await req('POST', `/api/lectures/${lectureId}/reopen`, { token: teacher, body: { reason: 'Test reopen' } });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
  assert.equal((await count()).length, 1, 'reopen spam must be deduped');
});
