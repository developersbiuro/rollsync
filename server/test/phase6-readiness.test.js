'use strict';

/* Phase 6 (production readiness): System Health readiness checks are
   read-only booleans/counts — env secret VALUES never leave the
   server, demo accounts are flagged while present, timetable /
   offerings / WhatsApp / MFA state is reported honestly. */

delete process.env.MONGO_URI;
delete process.env.CRON_SECRET;
delete process.env.ROLLSYNC_BACKUP_PASSPHRASE;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/index');

let server;
let base;
const tokens = {};

async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const admin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  await req('POST', '/api/admin/reset-demo', { token: admin.json.token });
  tokens.admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  tokens.teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } })).json.token;
  tokens.student = (await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } })).json.token;
});
after(() => server.close());

test('phase6 readiness: storage payload carries go-live checks, no secret values, admin-only', async () => {
  // Teacher/student cannot read System Health at all.
  assert.equal((await req('GET', '/api/admin/storage', { token: tokens.teacher })).status, 403);
  assert.equal((await req('GET', '/api/admin/storage', { token: tokens.student })).status, 403);

  const r = await req('GET', '/api/admin/storage', { token: tokens.admin });
  assert.equal(r.status, 200, r.text);
  const rd = r.json.readiness;
  assert.ok(rd, 'readiness block present');
  // Env flags are booleans reflecting the (unset) test environment.
  assert.equal(rd.cronSecretConfigured, false);
  assert.equal(rd.backupPassphraseVisibleToApi, false);
  assert.equal(rd.lastBackupEncrypted, false);
  // Seeded demo identities are flagged while present (BUG-01 warning).
  assert.equal(rd.demoAccountsPresent, true);
  assert.equal(rd.demoAccounts.superAdmin, true);
  assert.equal(rd.demoAccounts.teachers, 2);
  assert.equal(rd.demoAccounts.students, 1);
  // Honest operational counts in the fresh seed.
  assert.equal(rd.timetablePublished, 0);
  assert.equal(rd.timetableDraft, 0);
  assert.equal(rd.offerings, 0);
  assert.equal(rd.teachingAssignments, 0);
  assert.equal(rd.whatsappAlertsEnabled, false);
  assert.equal(rd.whatsappConfigured, false);
  assert.equal(rd.mfaEnrolledAdmins, 0);
  assert.ok(rd.totalAdmins >= 1);
  // No secret material anywhere in the payload.
  assert.doesNotMatch(r.text, /passwordHash|scrypt\$|whatsappZapclawApiKey|mfaSecret/);

  // Setting the env vars flips only the booleans — values never echo.
  process.env.CRON_SECRET = 'test-cron-secret-value';
  process.env.ROLLSYNC_BACKUP_PASSPHRASE = 'test-passphrase-value';
  try {
    const r2 = await req('GET', '/api/admin/storage', { token: tokens.admin });
    assert.equal(r2.json.readiness.cronSecretConfigured, true);
    assert.equal(r2.json.readiness.backupPassphraseVisibleToApi, true);
    assert.doesNotMatch(r2.text, /test-cron-secret-value|test-passphrase-value/);
  } finally {
    delete process.env.CRON_SECRET;
    delete process.env.ROLLSYNC_BACKUP_PASSPHRASE;
  }
});
