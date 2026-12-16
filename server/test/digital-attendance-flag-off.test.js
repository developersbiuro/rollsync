'use strict';
/* Verified Digital Attendance flag default OFF: status reports the
   honest state and every action endpoint refuses with 503, leaving
   Dynamic QR + QR ID cards as the active methods. */
delete process.env.MONGO_URI;
delete process.env.VERIFIED_DIGITAL_ATTENDANCE_ENABLED;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { server && server.close(); });

test('digital attendance flag OFF by default', async () => {
  const st = (await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } })).json.token;
  assert.ok(st);
  const cfg = await req('GET', '/api/digital-attendance/status', { token: st });
  assert.equal(cfg.json.digitalAttendanceEnabled, false);
  assert.equal(cfg.json.qrCardsActive, true);
  for (const [method, path, body] of [
    ['POST', '/api/digital-attendance/devices/register', { platform: 'android', publicKey: 'x' }],
    ['POST', '/api/digital-attendance/sessions', { lectureId: 'x' }],
    ['POST', '/api/digital-attendance/check-in/challenge', { sessionId: 'x' }],
    ['POST', '/api/digital-attendance/check-in', { challengeId: 'x', signature: 'x' }],
    ['GET', '/api/digital-attendance/eligible', undefined],
    ['GET', '/api/digital-attendance/devices', undefined],
  ]) {
    const r = await req(method, path, { token: st, body });
    assert.equal(r.status, 503, `${method} ${path} → ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.json.digitalAttendanceEnabled, false);
  }
});
