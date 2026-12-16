'use strict';
/* Verified Digital Attendance flag default OFF: check-in/session
   endpoints refuse with 503 (Dynamic QR + QR ID cards stay active),
   while SETUP (device pre-registration, geofence configuration)
   is allowed so the classroom pilot can be prepared. */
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
    ['POST', '/api/digital-attendance/sessions', { lectureId: 'x' }],
    ['POST', '/api/digital-attendance/check-in/challenge', { sessionId: 'x' }],
    ['POST', '/api/digital-attendance/check-in', { challengeId: 'x', signature: 'x' }],
    ['GET', '/api/digital-attendance/eligible', undefined],
  ]) {
    const r = await req(method, path, { token: st, body });
    assert.equal(r.status, 503, `${method} ${path} → ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.json.digitalAttendanceEnabled, false);
  }
  /* Setup while OFF: invalid key is a plain 400 (not the flag 503),
     and the admin device/geofence lists answer for configuration. */
  const reg = await req('POST', '/api/digital-attendance/devices/register', { token: st, body: { platform: 'android', publicKey: 'x' } });
  assert.equal(reg.status, 400);
  const adm = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  assert.equal((await req('GET', '/api/digital-attendance/devices', { token: adm })).status, 200);
  assert.equal((await req('GET', '/api/digital-attendance/geofences', { token: adm })).status, 200);
});
