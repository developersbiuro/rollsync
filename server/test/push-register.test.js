'use strict';
/* FCM push token registration: bound to logged-in actor only. */
delete process.env.MONGO_URI;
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
after(() => server && server.close());

test('push token register/unregister bound to actor', async () => {
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
  assert.ok(teacher);
  const token = 'fcm-test-token-abcdefghijklmnopqrstuvwxyz-0123456789';
  assert.equal((await req('POST', '/api/push/register', { body: { token, app: 'teacher' } })).status, 401);
  const reg = await req('POST', '/api/push/register', { token: teacher, body: { token, app: 'teacher' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  assert.equal(reg.json.ok, true);
  assert.equal((await req('POST', '/api/push/register', { token: teacher, body: { token: 'short' } })).status, 400);
  assert.equal((await req('POST', '/api/push/unregister', { token: teacher, body: { token } })).status, 200);
});
