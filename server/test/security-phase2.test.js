'use strict';

/* Phase 2 security tests (production-readiness programme):
   - DP-B: opt-in email-OTP MFA for Super Admin / HOD (enrol by
     emailed test OTP, login OTP step, wrong code, replay refusal,
     recovery codes single-use, disable, other-session revocation,
     audit entries, demo not forced). No authenticator app (owner
     2026-12-11); mail goes to a recording fake transport.
   - DP-H: staff password policy (8+ with letter+digit) at creation
     and change/reset; students keep 6; existing passwords keep
     working until changed.
   - DP-D: AES-256-GCM encrypted backups (round-trip, wrong
     passphrase, tamper refusal, plain mode unchanged, history).
   - Verification pass: reports/exports role gates, student own-only,
     teacher assigned-only, logout invalidation, and the
     defaulters/absent-today raw-record leak fix.
   Demo mode only — no production data is touched. */

delete process.env.MONGO_URI; // force demo mode before the app loads

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = require('../src/index');
const mfa = require('../src/mfa');
const backupLib = require('../scripts/backup-lib');
const store = require('../src/store');

let server;
let base;

async function req(method, p, { token, body } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* downloads */ }
  return { status: res.status, json, text };
}

async function loginAdmin(extra = {}) {
  return req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123', ...extra } });
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

/* ------------------------- MFA primitives ------------------------- */

const sentMail = [];
function lastOtp() {
  const mail = sentMail[sentMail.length - 1];
  assert.ok(mail, 'an OTP email was sent');
  return mail.text.match(/one-time code is: (\d{6})/)[1];
}

test('mfa unit: email OTP primitives, masking, recovery codes', () => {
  const code = mfa.generateOtp();
  assert.match(code, /^\d{6}$/);
  const hash = mfa.hashOtp(code);
  assert.equal(mfa.verifyOtp(code, hash), true);
  assert.equal(mfa.verifyOtp(code === '000000' ? '111111' : '000000', hash), false);
  assert.equal(mfa.verifyOtp('not-a-code', hash), false);
  assert.equal(mfa.maskEmail('developersbiuro@gmail.com'), 'de***@gmail.com');
  const { codes, hashes } = mfa.generateRecoveryCodes();
  assert.equal(codes.length, 8);
  assert.equal(hashes.length, 8);
  assert.ok(codes.every((c) => /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(c)));
  assert.ok(!hashes.some((h) => codes.includes(h)), 'only hashes are stored');
  assert.equal(mfa.matchRecoveryCode(hashes, codes[3]), 3);
  assert.equal(mfa.matchRecoveryCode(hashes, codes[3].replace(/-/g, '').toLowerCase()), 3);
  assert.equal(mfa.matchRecoveryCode(hashes, 'AAAA-BBBB-CCCC'), -1);
  // Authenticator-app material is gone (owner 2026-12-11).
  assert.equal(mfa.totp, undefined);
  assert.equal(mfa.generateSecret, undefined);
});

/* --------------------------- MFA flow ----------------------------- */

test('mfa flow: enrol → login step → wrong/replay → recovery → disable; demo never forced', async () => {
  await app.throttle._clearForTest();
  process.env.SMTP_HOST = 'smtp.example.invalid';
  process.env.SMTP_USER = 'rollsync@example.com';
  process.env.SMTP_PASS = 'test-only';
  app.mailer._setTransportForTest(async (mail) => { sentMail.push(mail); return { delivered: true }; });
  // Demo admin signs in with password only — MFA is opt-in.
  const first = await loginAdmin();
  assert.equal(first.status, 200);
  const token = first.json.token;
  assert.equal(first.json.admin.mfaEnabled, false);
  // A second session, to prove enrolment revokes OTHER sessions.
  const second = await loginAdmin();
  assert.equal(second.status, 200);

  const status0 = await req('GET', '/api/auth/mfa/status', { token });
  assert.deepEqual(
    { enabled: status0.json.enabled, left: status0.json.recoveryCodesRemaining },
    { enabled: false, left: 0 },
  );
  assert.equal(status0.json.emailConfigured, true);

  // Setup requires the password + email; the test OTP is emailed.
  assert.equal((await req('POST', '/api/auth/mfa/setup', { token, body: { password: 'wrong', email: 'owner@example.com' } })).status, 401);
  const setup = await req('POST', '/api/auth/mfa/setup', { token, body: { password: 'Admin#123', email: 'owner@example.com' } });
  assert.equal(setup.status, 200, JSON.stringify(setup.json));
  assert.equal(setup.json.otpSent, true);
  // Owner 2026-12-11: no QR code, no secret key in MFA at all.
  assert.equal(setup.json.secret, undefined, 'MFA setup must not return a secret key');
  assert.equal(setup.json.otpauthUrl, undefined, 'MFA setup must not return an otpauth/QR payload');
  const enrolCode = lastOtp();

  // Wrong verification code does not enable MFA.
  const badEnable = await req('POST', '/api/auth/mfa/enable', { token, body: { code: enrolCode === '000000' ? '111111' : '000000' } });
  assert.equal(badEnable.status, 401);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, false);

  // Correct emailed code enables; recovery codes shown once.
  const enable = await req('POST', '/api/auth/mfa/enable', { token, body: { code: enrolCode } });
  assert.equal(enable.status, 200, JSON.stringify(enable.json));
  assert.equal(enable.json.recoveryCodes.length, 8);
  const recoveryCodes = enable.json.recoveryCodes;
  const status1 = await req('GET', '/api/auth/mfa/status', { token });
  assert.equal(status1.json.enabled, true);
  assert.equal(status1.json.recoveryCodesRemaining, 8);

  // The other pre-MFA session is revoked; the enrolling one survives.
  assert.equal((await req('GET', '/api/bootstrap', { token: second.json.token })).status, 401);
  assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200);

  // No MFA OTP material leaks through admin listings / bootstrap.
  const admins = await req('GET', '/api/admins', { token });
  assert.ok(!JSON.stringify(admins.json).includes(enrolCode), 'admins list leaks MFA OTP');
  assert.ok(!JSON.stringify(admins.json).includes('mfaOtp'));
  assert.ok(!JSON.stringify(admins.json).includes('scrypt$'));
  assert.equal(admins.json.admins[0].mfaEnabled, true);

  // Password alone: server emails the login OTP, answers mfaRequired.
  const noCode = await loginAdmin();
  assert.equal(noCode.status, 401);
  assert.equal(noCode.json.mfaRequired, true);
  assert.equal(noCode.json.otpSent, true);
  assert.equal(noCode.json.maskedEmail, 'ow***@example.com');
  assert.ok(!noCode.json.token);
  const loginCode = lastOtp();

  // Wrong code refused (and throttled like a wrong password).
  const wrong = await loginAdmin({ mfaCode: loginCode === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.mfaRequired, true);

  // Correct code signs in; replay of the same code is refused.
  const okLogin = await loginAdmin({ mfaCode: loginCode });
  assert.equal(okLogin.status, 200, JSON.stringify(okLogin.json));
  assert.ok(okLogin.json.token);
  assert.equal((await loginAdmin({ mfaCode: loginCode })).status, 401, 'same OTP must not work twice');

  // Recovery code signs in once — and only once.
  const recLogin = await loginAdmin({ mfaCode: recoveryCodes[0] });
  assert.equal(recLogin.status, 200);
  const recReuse = await loginAdmin({ mfaCode: recoveryCodes[0] });
  assert.equal(recReuse.status, 401, 'recovery code must be single-use');
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.recoveryCodesRemaining, 7);

  // Disable needs password AND a valid code (emailed OTP or recovery).
  const sendDisable = await req('POST', '/api/auth/mfa/send-code', {
    token, body: { password: 'Admin#123', purpose: 'disable' },
  });
  assert.equal(sendDisable.status, 200, JSON.stringify(sendDisable.json));
  const disableCode = lastOtp();
  assert.equal((await req('POST', '/api/auth/mfa/disable', {
    token, body: { password: 'Admin#123', code: disableCode === '000000' ? '111111' : '000000' },
  })).status, 401);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, true);
  const disable = await req('POST', '/api/auth/mfa/disable', {
    token, body: { password: 'Admin#123', code: disableCode },
  });
  assert.equal(disable.status, 200, JSON.stringify(disable.json));
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, false);

  // Back to password-only login; audit trail carries the MFA events.
  assert.equal((await loginAdmin()).status, 200);
  const audit = await req('GET', '/api/audit?limit=200', { token });
  const types = audit.json.audit.map((e) => e.type);
  for (const t of ['mfa-enrolled', 'mfa-otp-sent', 'mfa-failed', 'mfa-recovery-used', 'mfa-disabled']) {
    assert.ok(types.includes(t), `audit missing ${t}`);
  }
  assert.ok(!JSON.stringify(audit.json).includes(enrolCode), 'audit leaks MFA OTP');
  assert.ok(!JSON.stringify(audit.json).includes(loginCode), 'audit leaks MFA OTP');
});

test('mfa: teacher/student cannot use MFA endpoints', async () => {
  const teacher = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } });
  assert.equal(teacher.status, 200);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token: teacher.json.token })).status, 403);
  assert.equal((await req('POST', '/api/auth/mfa/setup', { token: teacher.json.token, body: { password: 'Ayesha#101' } })).status, 403);
  const student = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(student.status, 200);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token: student.json.token })).status, 403);
});

/* ----------------------- password policy -------------------------- */

test('password policy: staff 8+ letter+digit at create/change/reset; students keep 6; existing keep working', async () => {
  await app.throttle._clearForTest();
  const admin = (await loginAdmin()).json.token;

  // Teacher creation: short / letters-only / digits-only all refused
  // with the bilingual message; a compliant password works.
  for (const weak of ['Abc123', 'abcdefgh', '12345678']) {
    const r = await req('POST', '/api/teachers', {
      token: admin,
      body: { name: 'Policy Teacher', teacherId: 'T-777', email: 'teacher@example.com', department: 'English', shift: 'Morning', password: weak },
    });
    assert.equal(r.status, 400, `weak teacher password "${weak}" refused`);
    assert.match(r.json.error, /at least 8 characters/);
    assert.match(r.json.error, /at least 8 characters/);
  }
  const created = await req('POST', '/api/teachers', {
    token: admin,
    body: { name: 'Policy Teacher', teacherId: 'T-777', email: 'teacher@example.com', department: 'English', shift: 'Morning', password: 'College2026' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));

  // HOD creation + resets enforce the same policy.
  assert.equal((await req('POST', '/api/admins', {
    token: admin,
    body: { name: 'Policy HOD', loginId: 'hod-policy', email: 'hod@example.com', department: 'English', password: 'onlyletters' },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers/T-777/reset-password', {
    token: admin, body: { password: 'short1' },
  })).status, 400);
  assert.equal((await req('POST', '/api/teachers/T-777/reset-password', {
    token: admin, body: { password: 'Reset2026' },
  })).status, 200);

  // Self-service change: staff weak refused, compliant accepted.
  const tLogin = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-777', email: 'teacher@example.com', password: 'Reset2026' } });
  assert.equal(tLogin.status, 200);
  const tToken = tLogin.json.token;
  const weakChange = await req('POST', '/api/auth/change-password', {
    token: tToken, body: { currentPassword: 'Reset2026', newPassword: 'abcdefgh' },
  });
  assert.equal(weakChange.status, 400);
  assert.match(weakChange.json.error, /letter and one number/);
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: tToken, body: { currentPassword: 'Reset2026', newPassword: 'MyNew2026' },
  })).status, 200);

  // Students unchanged: a 6-character password still works end to end.
  const student = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(student.status, 200);
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: student.json.token, body: { currentPassword: '113536', newPassword: 'abc123' },
  })).status, 200);
  // …and back, so later groups see the demo password.
  const student2 = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: 'abc123' } });
  assert.equal(student2.status, 200);
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: student2.json.token, body: { currentPassword: 'abc123', newPassword: '113536' },
  })).status, 200);

  // Existing demo passwords (set before the policy) keep working.
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } })).status, 200);
  assert.equal((await loginAdmin()).status, 200);
});

/* ---------------------- encrypted backups ------------------------- */

test('encrypted backups: AES-GCM round-trip, wrong passphrase, tamper, plain mode, listing', async () => {
  const data = store.getDB();
  const snap = backupLib.buildSnapshot({ method: 'test', source: 'security-phase2', data });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollsync-backup-test-'));
  try {
    // Encrypted write → .json.enc, ciphertext only (no student names).
    const { file, encrypted } = backupLib.writeSnapshotFile(dir, snap, { passphrase: 'test-passphrase-123' });
    assert.equal(encrypted, true);
    assert.ok(file.endsWith('.json.enc'));
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('Muhammad Abdullah'), 'encrypted file must not contain plaintext data');
    assert.ok(!raw.includes('scrypt$'), 'encrypted file must not contain password hashes');
    const envelope = JSON.parse(raw);
    assert.equal(envelope.kind, 'rollsync-backup-encrypted');
    assert.equal(envelope.encryption.algorithm, 'AES-256-GCM');
    assert.deepEqual(envelope.counts, snap.counts);

    // Round-trip: decrypt → identical counts and dataset (restore input).
    const loaded = backupLib.readSnapshotFile(file, 'test-passphrase-123');
    assert.deepEqual(loaded.counts, snap.counts);
    assert.deepEqual(loaded.data.students, snap.data.students);
    const recount = backupLib.countData(loaded.data, null);
    assert.equal(recount.students, snap.counts.students);
    assert.equal(recount.teachers, snap.counts.teachers);

    // Wrong passphrase and missing passphrase both refuse.
    assert.throws(() => backupLib.readSnapshotFile(file, 'wrong-passphrase'), /wrong passphrase/);
    assert.throws(() => backupLib.readSnapshotFile(file, ''), /encrypted/);

    // Tampered ciphertext refuses (GCM authentication tag).
    const tampered = { ...envelope, ciphertext: Buffer.from('tampered-ciphertext').toString('base64') };
    assert.throws(() => backupLib.decryptSnapshot(tampered, 'test-passphrase-123'), /wrong passphrase|damaged/);

    // Plain mode unchanged when no passphrase is configured.
    const plain = backupLib.writeSnapshotFile(dir, snap);
    assert.equal(plain.encrypted, false);
    assert.ok(plain.file.endsWith('.json') && !plain.file.endsWith('.enc'));
    assert.deepEqual(backupLib.readSnapshotFile(plain.file).counts, snap.counts);

    // History listing sees both, newest first, with encryption state.
    const list = backupLib.listSnapshots(dir);
    assert.equal(list.length, 2);
    assert.ok(list.some((x) => x.encrypted === true));
    assert.ok(list.some((x) => x.encrypted === false));
    assert.ok(list.every((x) => x.counts && typeof x.counts.students === 'number'));

    // Prune covers encrypted files too.
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    fs.utimesSync(file, old, old);
    const pruned = backupLib.pruneSnapshots(dir, 14);
    assert.equal(pruned.length, 1);
    assert.ok(pruned[0].endsWith('.json.enc'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup status history: encrypted flag + history in System Health payload', async () => {
  const admin = (await loginAdmin()).json.token;
  const report = await req('POST', '/api/admin/backup-status', {
    token: admin, body: { status: 'success', method: 'api', encrypted: true },
  });
  assert.equal(report.status, 200);
  assert.equal(report.json.backupStatus.lastEncrypted, true);
  const storage = await req('GET', '/api/admin/storage', { token: admin });
  assert.equal(storage.status, 200);
  assert.ok(Array.isArray(storage.json.backupHistory));
  assert.equal(storage.json.backupHistory[0].status, 'success');
  assert.equal(storage.json.backupHistory[0].encrypted, true);
  // Failure still alerts (Phase 9A behaviour verified, not assumed).
  const fail = await req('POST', '/api/admin/backup-status', {
    token: admin, body: { status: 'failure', error: 'test failure' },
  });
  assert.equal(fail.status, 200);
  const notes = await req('GET', '/api/notifications', { token: admin });
  assert.ok(JSON.stringify(notes.json).includes('Backup failed'), 'failure raises an admin notification');
});

/* ------------------- permission verification ---------------------- */

test('verification: reports/exports gates, own-only student, assigned-only teacher, logout invalidation', async () => {
  await app.throttle._clearForTest();
  const admin = (await loginAdmin()).json.token;
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } })).json.token;
  const studentLogin = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  const student = studentLogin.json.token;
  const ownId = studentLogin.json.student.id;

  // Students: no reports, no exports, no other student's summary.
  assert.equal((await req('GET', '/api/reports/query', { token: student })).status, 403);
  assert.equal((await req('GET', '/api/reports/defaulters', { token: student })).status, 403);
  assert.equal((await req('GET', '/api/exports/download?type=summary&format=csv', { token: student })).status, 403);
  assert.equal((await req('GET', '/api/exports/preview?type=summary', { token: student })).status, 403);
  const boot = await req('GET', '/api/bootstrap', { token: admin });
  const other = boot.json.students.find((s) => s.id !== ownId);
  assert.equal((await req('GET', `/api/student/${other.id}/summary`, { token: student })).status, 403);
  assert.equal((await req('GET', `/api/student/${ownId}/summary`, { token: student })).status, 200);

  // Leak fix: teacher-facing defaulter/absent lists carry no password
  // hash and no GC Roll (they embedded the raw record before).
  for (const p of ['/api/reports/defaulters', '/api/reports/absent-today']) {
    const r = await req('GET', p, { token: teacher });
    assert.equal(r.status, 200, p);
    assert.ok(!r.text.includes('scrypt$'), `${p} leaks a password hash`);
    assert.ok(!r.text.includes('gcRoll'), `${p} leaks GC Roll to a teacher`);
    assert.ok(!r.text.includes('passwordHash'), `${p} leaks passwordHash field`);
  }

  // Teacher assigned-only: a fresh teacher with NO assignments cannot
  // read a student's summary (after clearing mustChangePassword).
  await req('POST', '/api/teachers', {
    token: admin,
    body: { name: 'Unassigned Teacher', teacherId: 'T-778', email: 'unassigned.teacher@example.com', department: 'English', shift: 'Morning', password: 'College2026' },
  });
  const unassignedLogin = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-778', email: 'unassigned.teacher@example.com', password: 'College2026' } });
  assert.equal(unassignedLogin.status, 200);
  const unassigned = unassignedLogin.json.token;
  assert.equal((await req('POST', '/api/auth/change-password', {
    token: unassigned, body: { currentPassword: 'College2026', newPassword: 'College2027' },
  })).status, 200);
  assert.equal((await req('GET', `/api/student/${ownId}/summary`, { token: unassigned })).status, 403);

  // Logout invalidates the token immediately.
  const temp = (await loginAdmin()).json.token;
  assert.equal((await req('GET', '/api/bootstrap', { token: temp })).status, 200);
  assert.equal((await req('POST', '/api/auth/logout', { token: temp })).status, 200);
  assert.equal((await req('GET', '/api/bootstrap', { token: temp })).status, 401);
});
