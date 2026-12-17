'use strict';

/* Phase A security (2026-12-16): ENABLE_DEMO_LOGINS flag, browser
   cookie session + CSRF (Bearer kept for apps/legacy), integration
   secret encryption at rest, duplicate-audit + migration-plan
   logic on fixtures. Demo mode, in-memory seed. */

delete process.env.MONGO_URI;
delete process.env.ENABLE_DEMO_LOGINS;
delete process.env.SETTINGS_ENCRYPTION_KEY;
delete process.env.ZAPCLAW_API_KEY;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const app = require('../src/index');
const demoLogins = require('../src/demoLogins');
const secretBox = require('../src/secretBox');
const { auditDuplicates } = require('../src/duplicateAudit');
const { buildMigrationPlan, simulateLectureIdentity } = require('../src/migrationPlan');

let server;
let base;

async function req(method, path, { token, body, headers = {}, cookie } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return { status: res.status, json, text, headers: res.headers, setCookies };
}

const cookieValue = (setCookies, name) => {
  for (const c of setCookies || []) {
    const m = new RegExp(`(?:^|,\\s*)${name}=([^;]*)`).exec(c);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
};
const cookieHeader = (setCookies) => ['rollsync_session', 'rollsync_csrf']
  .map((n) => `${n}=${encodeURIComponent(cookieValue(setCookies, n) || '')}`).join('; ');

async function resetAll() {
  await app.throttle._clearForTest();
  delete process.env.ENABLE_DEMO_LOGINS;
  let login = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  if (login.status !== 200) {
    /* A previous test rotated the Super Admin password. */
    login = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Rotated#987' } });
  }
  assert.equal(login.status, 200, 'admin login for reset');
  const r = await req('POST', '/api/admin/reset-demo', { token: login.json.token, body: {} });
  assert.equal(r.status, 200, 'reset demo');
  return r.json.token;
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  await resetAll();
});
after(async () => {
  delete process.env.ENABLE_DEMO_LOGINS;
  delete process.env.SETTINGS_ENCRYPTION_KEY;
  await resetAll().catch(() => {});
  server.close();
});

/* ---------------- item 1: ENABLE_DEMO_LOGINS ---------------- */

test('demo flag: default (unset) preserves current behaviour', async () => {
  await resetAll();
  assert.equal(demoLogins.demoLoginsEnabled({}), true);
  assert.equal(demoLogins.demoLoginsEnabled({ ENABLE_DEMO_LOGINS: 'true' }), true);
  assert.equal(demoLogins.demoLoginsEnabled({ ENABLE_DEMO_LOGINS: 'false' }), false);
  assert.equal(demoLogins.demoLoginsEnabled({ ENABLE_DEMO_LOGINS: '0' }), false);
  const t = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
  assert.equal(t.status, 200);
  assert.ok(t.json.token);
});

test('demo flag off: seeded demo credentials refused for all roles', async () => {
  await resetAll();
  process.env.ENABLE_DEMO_LOGINS = 'false';
  try {
    const a = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
    assert.equal(a.status, 403);
    assert.match(a.json.error, /demo logins are switched off/i);
    const t = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } });
    assert.equal(t.status, 403);
    const s = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
    assert.equal(s.status, 403);
    /* Wrong password still gets the generic 401 (no enumeration). */
    const wrong = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'nope-nope' } });
    assert.equal(wrong.status, 401);
  } finally { delete process.env.ENABLE_DEMO_LOGINS; }
});

test('demo flag off: rotated (non-demo) password still logs in; existing demo session dies', async () => {
  const adminToken = await resetAll();
  /* Issue a demo session first, then flip the flag: requireAuth
     must refuse it because the record still carries the seed hash. */
  const demoSession = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', password: 'Bilal#102' } });
  assert.equal(demoSession.status, 200);
  /* Rotate T-101's password via admin reset flow is heavy; instead
     rotate the Super Admin's own password and prove login works. */
  const changed = await req('POST', '/api/auth/change-password', {
    token: adminToken, body: { currentPassword: 'Admin#123', newPassword: 'Rotated#987' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  process.env.ENABLE_DEMO_LOGINS = '0';
  try {
    const me = await req('GET', '/api/auth/me', { token: demoSession.json.token });
    assert.equal(me.status, 401, 'pre-flip demo session refused after flip');
    const relogin = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Rotated#987' } });
    assert.equal(relogin.status, 200, 'rotated admin password is not a demo login');
    const oldPw = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
    assert.equal(oldPw.status, 401, 'old demo password no longer verifies at all');
  } finally { delete process.env.ENABLE_DEMO_LOGINS; }
  await resetAll();
});

/* ---------------- item 2: cookie session + CSRF ---------------- */

test('web login: HttpOnly cookie set, token NOT in JSON, /api/auth/me restores', async () => {
  await resetAll();
  const login = await req('POST', '/api/auth/admin-login', {
    body: { adminId: 'admin', password: 'Admin#123' },
    headers: { 'X-RollSync-Client': 'web' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.token, undefined, 'web response must not carry the token');
  assert.equal(login.json.admin.loginId, 'admin');
  const sessionCookie = login.setCookies.find((c) => c.startsWith('rollsync_session='));
  assert.ok(sessionCookie, 'session cookie present');
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.match(sessionCookie, /Path=\//);
  const csrfCookie = login.setCookies.find((c) => c.startsWith('rollsync_csrf='));
  assert.ok(csrfCookie && !/HttpOnly/.test(csrfCookie), 'csrf cookie readable by JS');
  assert.equal(login.json.csrfToken, cookieValue(login.setCookies, 'rollsync_csrf'));

  const cookie = cookieHeader(login.setCookies);
  const me = await req('GET', '/api/auth/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.type, 'admin');
  assert.equal(me.json.admin.loginId, 'admin');
  assert.equal(me.json.token, undefined);

  const boot = await req('GET', '/api/bootstrap', { cookie });
  assert.equal(boot.status, 200, 'cookie auth works on protected routes');
});

test('CSRF: cookie mutation without/with wrong token refused, with token allowed; Bearer exempt', async () => {
  await resetAll();
  const login = await req('POST', '/api/auth/admin-login', {
    body: { adminId: 'admin', password: 'Admin#123' },
    headers: { 'X-RollSync-Client': 'web' },
  });
  const cookie = cookieHeader(login.setCookies);
  const csrf = cookieValue(login.setCookies, 'rollsync_csrf');

  const noToken = await req('POST', '/api/settings', { cookie, body: { defaulterThreshold: 75 } });
  assert.equal(noToken.status, 403);
  assert.match(noToken.json.error, /CSRF/);

  const wrong = await req('POST', '/api/settings', {
    cookie, body: { defaulterThreshold: 75 }, headers: { 'X-CSRF-Token': 'f'.repeat(64) },
  });
  assert.equal(wrong.status, 403);

  const badOrigin = await req('POST', '/api/settings', {
    cookie, body: { defaulterThreshold: 75 },
    headers: { 'X-CSRF-Token': csrf, Origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.status, 403, 'cross-site Origin refused even with token');

  const okRes = await req('POST', '/api/settings', {
    cookie, body: { defaulterThreshold: 75 }, headers: { 'X-CSRF-Token': csrf },
  });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.json));

  /* Bearer (app/legacy) mutation needs no CSRF token. */
  const legacy = await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
  assert.ok(legacy.json.token, 'legacy header-less login still returns token');
  const bearerPost = await req('POST', '/api/settings', { token: legacy.json.token, body: { defaulterThreshold: 75 } });
  assert.equal(bearerPost.status, 200);
});

test('app client (UA / explicit header) keeps Bearer token flow, no cookie needed', async () => {
  await resetAll();
  const byUa = await req('POST', '/api/auth/teacher-login', {
    body: { teacherId: 'T-101', password: 'Ayesha#101' },
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) RollSyncApp/1.0.6' },
  });
  assert.equal(byUa.status, 200);
  assert.ok(byUa.json.token);
  const byHeader = await req('POST', '/api/auth/teacher-login', {
    body: { teacherId: 'T-101', password: 'Ayesha#101' },
    headers: { 'X-RollSync-Client': 'desktop' },
  });
  assert.ok(byHeader.json.token);
  const me = await req('GET', '/api/auth/me', { token: byUa.json.token });
  assert.equal(me.json.type, 'teacher');
});

test('web logout clears cookies and kills the session', async () => {
  await resetAll();
  /* Owner 2026-12-17: no student login on web — web cookie
     logout is exercised with a teacher session instead. */
  const refused = await req('POST', '/api/auth/student-login', {
    body: { collegeRoll: '232838', password: '113536' },
    headers: { 'X-RollSync-Client': 'web' },
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.code, 'STUDENT_APP_ONLY');
  const login = await req('POST', '/api/auth/teacher-login', {
    body: { teacherId: 'T-101', password: 'Ayesha#101' },
    headers: { 'X-RollSync-Client': 'web' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.token, undefined);
  const cookie = cookieHeader(login.setCookies);
  const csrf = cookieValue(login.setCookies, 'rollsync_csrf');
  const out = await req('POST', '/api/auth/logout', { cookie, body: {}, headers: { 'X-CSRF-Token': csrf } });
  assert.equal(out.status, 200);
  assert.ok(out.setCookies.some((c) => c.startsWith('rollsync_session=;')), 'session cookie cleared');
  const me = await req('GET', '/api/auth/me', { cookie });
  assert.equal(me.status, 401);
});

/* ---------------- item 3: secret encryption ---------------- */

test('secretBox: AES-256-GCM round-trip, tamper/wrong-key/absent-key behaviour', () => {
  const key = crypto.randomBytes(32).toString('hex');
  const env = { SETTINGS_ENCRYPTION_KEY: key };
  const stored = secretBox.protectForStorage('zap-secret-123', env);
  assert.match(stored, /^enc:v1:/);
  assert.ok(!stored.includes('zap-secret-123'));
  assert.equal(secretBox.decryptSecret(stored, env), 'zap-secret-123');
  assert.equal(secretBox.decryptSecret(stored, {}), null, 'no key -> unreadable, not plaintext');
  assert.equal(secretBox.decryptSecret(stored, { SETTINGS_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') }), null);
  const tampered = stored.slice(0, -4) + 'AAAA';
  assert.equal(secretBox.decryptSecret(tampered, env), null, 'GCM tag catches tampering');
  /* Legacy plaintext still readable; migrate-on-save encrypts it. */
  assert.equal(secretBox.decryptSecret('legacy-plain', env), 'legacy-plain');
  assert.match(secretBox.migrateStoredSecret('legacy-plain', env), /^enc:v1:/);
  assert.equal(secretBox.migrateStoredSecret('legacy-plain', {}), 'legacy-plain', 'no key: honest no-op');
  assert.equal(secretBox.encryptionStatus({}), 'not-configured');
  assert.equal(secretBox.encryptionStatus({ SETTINGS_ENCRYPTION_KEY: 'short' }), 'invalid-key');
  assert.equal(secretBox.encryptionStatus(env), 'configured');
  /* Env override wins over stored value. */
  const resolved = secretBox.resolveSecret(
    { envName: 'ZAPCLAW_API_KEY', stored },
    { ...env, ZAPCLAW_API_KEY: 'env-key' },
  );
  assert.deepEqual(resolved, { value: 'env-key', source: 'env' });
});

test('settings: ZapClaw key encrypted at rest when key configured, never returned', async () => {
  const adminToken = await resetAll();
  process.env.SETTINGS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  try {
    const save = await req('POST', '/api/settings', {
      token: adminToken, body: { whatsappZapclawApiKey: 'zap-test-key-xyz' },
    });
    assert.equal(save.status, 200, JSON.stringify(save.json));
    assert.equal(save.json.whatsappConfigured, true);
    assert.equal(save.json.whatsappKeyEncrypted, true);
    assert.equal(save.json.settingsEncryption, 'configured');
    assert.ok(!JSON.stringify(save.json).includes('zap-test-key-xyz'), 'plaintext never in response');
    const view = await req('GET', '/api/settings', { token: adminToken });
    assert.equal(view.json.whatsappConfigured, true);
    assert.ok(!JSON.stringify(view.json).includes('zap-test-key-xyz'));
    /* Stored document holds ciphertext only (inspect via store). */
    const store = require('../src/store');
    const stored = store.getDB().settings.whatsappZapclawApiKey;
    assert.match(stored, /^enc:v1:/);
    assert.equal(secretBox.decryptSecret(stored), 'zap-test-key-xyz');
    /* Clearing still works. */
    const cleared = await req('POST', '/api/settings', { token: adminToken, body: { whatsappZapclawApiKey: null } });
    assert.equal(cleared.json.whatsappConfigured, false);
  } finally { delete process.env.SETTINGS_ENCRYPTION_KEY; }
});

test('settings: without encryption key, behaviour unchanged + honest status', async () => {
  const adminToken = await resetAll();
  const save = await req('POST', '/api/settings', {
    token: adminToken, body: { whatsappZapclawApiKey: 'plain-legacy-key' },
  });
  assert.equal(save.status, 200);
  assert.equal(save.json.whatsappConfigured, true);
  assert.equal(save.json.whatsappKeyEncrypted, false);
  assert.equal(save.json.settingsEncryption, 'not-configured');
  assert.ok(!JSON.stringify(save.json).includes('plain-legacy-key'));
  /* Configure a key later: next settings save migrates it. */
  process.env.SETTINGS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  try {
    const migrate = await req('POST', '/api/settings', { token: adminToken, body: { defaulterThreshold: 75 } });
    assert.equal(migrate.status, 200);
    assert.equal(migrate.json.whatsappKeyEncrypted, true, 'migrate-on-save encrypted the legacy key');
    const store = require('../src/store');
    assert.match(store.getDB().settings.whatsappZapclawApiKey, /^enc:v1:/);
  } finally { delete process.env.SETTINGS_ENCRYPTION_KEY; }
  await resetAll();
});

/* ---------------- items 5/6: audit + plan on fixtures ---------------- */

test('duplicate audit: finds planted duplicates, blanks never clash', () => {
  const fixture = {
    students: [
      { id: 'ST-1', name: 'A', collegeRoll: '100', gcRoll: '', email: 'A@x.com', phone: '0303-1111111' },
      { id: 'ST-2', name: 'B', collegeRoll: '100', gcRoll: '', email: 'a@x.com', phone: '+92 303 1111111' },
      { id: 'ST-3', name: 'C', collegeRoll: '101', gcRoll: '55', email: '', phone: '' },
      { id: 'ST-4', name: 'D', collegeRoll: '102', gcRoll: '55', email: '', phone: '' },
    ],
    teachers: [{ teacherId: 'T-1', name: 'T', email: 'a@x.com' }],
    admins: [{ loginId: 'admin', name: 'SA', email: '' }],
    subjects: [
      { id: 'SUB-1', name: 'X', department: 'IT', code: 'CS1' },
      { id: 'SUB-2', name: 'Y', department: 'IT', code: 'cs1' },
      { id: 'SUB-3', name: 'Z', department: 'CS', code: 'CS1' },
    ],
    lectures: [],
    attendance: [
      { id: 'ATT-1', lectureId: 'LEC-1', studentId: 'ST-1' },
      { id: 'ATT-2', lectureId: 'LEC-1', studentId: 'ST-1' },
    ],
  };
  const report = auditDuplicates(fixture);
  assert.equal(report.ok, false);
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId['student-college-roll'].duplicateGroups, 1);
  assert.equal(byId['student-gc-roll'].duplicateGroups, 1, 'two blank GC Rolls do not clash; the 55 pair does');
  assert.equal(byId['student-email'].duplicateGroups, 1, 'case-insensitive email');
  assert.equal(byId['email-cross-role'].duplicateGroups, 1);
  assert.equal(byId['subject-code-department'].duplicateGroups, 1, 'same code in another department is fine');
  assert.equal(byId['attendance-pair'].duplicateGroups, 1);
  assert.equal(byId['student-phone'].duplicateGroups, 1);
  assert.equal(byId['student-phone'].severity, 'info');
});

test('migration plan: gates + lecture-identity simulation on a copy (no mutation)', () => {
  const lectures = [
    { id: 'LEC-1', date: '2026-12-16', department: 'IT', session: '2023-2027', shift: 'Evening', subject: 'DB', teacherId: 'T-1', groupId: null, startTime: '13:30' },
    { id: 'LEC-2', date: '2026-12-16', department: 'IT', session: '2023-2027', shift: 'Evening', subject: 'DB', teacherId: 'T-1', groupId: null, startTime: '15:10' },
    { id: 'LEC-3', date: '2026-12-15', department: 'IT', session: '2023-2027', shift: 'Evening', subject: 'DB', teacherId: 'T-1', groupId: null },
  ];
  const sim = simulateLectureIdentity(lectures);
  assert.equal(sim.collisionsCurrent.length, 1, 'twice-a-day merges under current key');
  assert.equal(sim.collisionsProposed.length, 0, 'slot-aware key separates them');
  assert.equal(sim.splits.length, 1);
  assert.equal(sim.withoutSlotData, 1);
  assert.equal(sim.safeToMigrate, true);

  const plan = buildMigrationPlan({ students: [], teachers: [], admins: [], subjects: [], lectures, attendance: [] });
  assert.equal(plan.allIndexesReady, true);
  assert.ok(plan.indexes.some((i) => i.name === 'uniq_student_gc_roll' && i.options.partialFilterExpression));
  assert.ok(plan.steps.length >= 5 && plan.rollback.length >= 2);
  /* Input untouched. */
  assert.equal(lectures.length, 3);
  assert.equal(lectures[0].slotKey, undefined);
});
