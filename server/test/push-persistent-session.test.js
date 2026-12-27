'use strict';
/* Owner 2026-12-27: closed-app push + app login rahe unless logout.
   App sessions: no idle expiry, long TTL, existing sessions upgraded
   on first app request. Web sessions keep idle rules. Push register
   is saveNow-flushed and announcement push is awaited (no device in
   demo = honest sent count, still 200). */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const sessions = require('../src/sessions');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body, ua } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(ua ? { 'User-Agent': ua } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('app session persistent, web session unchanged, upgrade in place', async () => {
  const appSess = await sessions.create({ role: 'teacher', id: 'T-101', name: 'T', client: 'app' });
  assert.equal(appSess.client, 'app');
  assert.ok(Date.parse(appSess.expiresAt) - Date.now() > 4 * 365 * 864e5);
  const webSess = await sessions.create({ role: 'teacher', id: 'T-101', name: 'T' });
  assert.equal(webSess.client, 'web');
  assert.ok(Date.parse(webSess.expiresAt) - Date.now() < 31 * 864e5);
  const upgraded = await sessions.get(webSess.token, { appClient: true });
  assert.equal(upgraded.client, 'app');
  assert.ok(Date.parse(upgraded.expiresAt) - Date.now() > 4 * 365 * 864e5);
  await sessions.remove(appSess.token);
  assert.equal(await sessions.get(appSess.token, { appClient: true }), null);
});

test('app login session survives, push register/status/test honest', async () => {
  const login = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' }, ua: 'Mozilla/5.0 RollSyncTeacher/1.0.13' });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const token = login.json.token;
  assert.ok(token);
  const me = await req('GET', '/api/auth/me', { token, ua: 'Mozilla/5.0 RollSyncTeacher/1.0.13' });
  assert.equal(me.status, 200);
  const fcm = 'fcm-persistent-test-token-abcdefghijklmnopqrstuvwxyz';
  const reg = await req('POST', '/api/push/register', { token, body: { token: fcm, app: 'teacher' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const status = await req('GET', '/api/push/status', { token });
  assert.equal(status.json.myDevices, 1);
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const ann = await req('POST', '/api/notifications/announce', { token: admin, body: { audience: 'teachers', title: 'Test', message: 'Hello' } });
  assert.equal(ann.status, 200, JSON.stringify(ann.json));
  assert.ok(ann.json.sent >= 1);
});
