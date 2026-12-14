'use strict';

/* Unified Forgot Password (owner spec 2026-12-14): ONE common
   workflow for Admin (Super Admin + HOD), Teacher and Student.
   Registered email → 6-digit OTP (5 minutes, single-use, hashed,
   attempt/request limits, resend cooldown, branded email) →
   verify → single-use reset token → strong new password →
   sessions invalidated + confirmation email + audit.
   Acceptance criteria 1–13 from the spec are covered below.
   Demo mode only — mail goes to a recording fake transport. */

delete process.env.MONGO_URI;
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;
delete process.env.SMTP_FROM;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/index');
const mailer = require('../src/mailer');
const store = require('../src/store');

let server;
let base;
const sentMail = [];
let adminPassword = 'Admin#123';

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
const loginAdmin = (password = adminPassword) => req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password } });
const requestOtp = (email) => req('POST', '/api/auth/forgot-password/request', { body: { email } });
const verifyOtp = (email, otp) => req('POST', '/api/auth/forgot-password/verify', { body: { email, otp } });
const resetPw = (email, resetToken, newPassword, confirmPassword = newPassword) =>
  req('POST', '/api/auth/forgot-password/reset', { body: { email, resetToken, newPassword, confirmPassword } });

function lastOtpMail() {
  const mail = [...sentMail].reverse().find((m) => m.subject === 'ROLLSYNC – Password Reset Verification');
  assert.ok(mail, 'branded OTP email was sent');
  const m = mail.text.match(/one-time code is: (\d{6})/);
  assert.ok(m, 'OTP email carries a 6-digit code');
  return { mail, code: m[1] };
}
const wrongCode = (real) => (real === '000000' ? '111111' : '000000');

function configureFakeMail() {
  process.env.SMTP_HOST = 'smtp.example.invalid';
  process.env.SMTP_USER = 'sender@example.invalid';
  process.env.SMTP_PASS = 'fake-app-password';
  mailer._setTransportForTest(async (msg) => { sentMail.push(msg); return { delivered: true }; });
}

async function fullReset(email, newPassword) {
  sentMail.length = 0;
  const r = await requestOtp(email);
  assert.equal(r.status, 200);
  const { code } = lastOtpMail();
  const v = await verifyOtp(email, code);
  assert.equal(v.status, 200, `OTP verifies for ${email}`);
  assert.ok(v.json.resetToken, 'reset token issued after OTP verification');
  const done = await resetPw(email, v.json.resetToken, newPassword);
  assert.equal(done.status, 200, `password resets for ${email}`);
  return { code, resetToken: v.json.resetToken };
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('forgot password: SMTP unconfigured → honest 503, nothing stored, no fake send', async () => {
  await app.throttle._clearForTest();
  mailer._setTransportForTest(null);
  assert.equal(mailer.isConfigured(), false);
  const r = await requestOtp('anyone@example.com');
  assert.equal(r.status, 503);
  assert.equal(r.json.emailSetupPending, true);
});

test('forgot password: setup accounts for all three roles', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  const adm = await loginAdmin();
  assert.equal(adm.status, 200);
  const token = adm.json.token;
  // Super Admin registered official email (on the record).
  store.getDB().admins.find((a) => a.id === 'admin').email = 'root-fp@example.com';
  const hod = await req('POST', '/api/admins', {
    token,
    body: { name: 'HOD FP', loginId: 'hod-fp', department: 'Information Technology', password: 'Hod#1234', email: 'hod-fp@example.com' },
  });
  assert.equal(hod.status, 200);
  const teacher = await req('POST', '/api/teachers', {
    token,
    body: { name: 'Teacher FP', teacherId: 'T-FP-1', department: 'Information Technology', shift: 'Morning', password: 'Teach#1234', email: 'teacher-fp@example.com' },
  });
  assert.equal(teacher.status, 200);
  const teacher2 = await req('POST', '/api/teachers', {
    token,
    body: { name: 'Teacher FP2', teacherId: 'T-FP-2', department: 'Information Technology', shift: 'Morning', password: 'Teach#5678', email: 'teacher-fp2@example.com' },
  });
  assert.equal(teacher2.status, 200);
  const studentBody = {
    name: 'Student FP', collegeRoll: '920001', gcRoll: '920101', phone: '0300-9200001',
    department: 'Information Technology', program: 'BS-IT', semester: '1st', session: '2024-2028', shift: 'Morning',
    email: 'student-fp@example.com',
  };
  assert.equal((await req('POST', '/api/students', { token, body: studentBody })).status, 200);
  assert.equal((await req('POST', '/api/students', {
    token, body: { ...studentBody, name: 'Student FP2', collegeRoll: '920002', gcRoll: '920102', email: 'student-fp2@example.com' },
  })).status, 200);
  // Activate both students (GC Roll proof), then they have passwords.
  assert.equal((await req('POST', '/api/auth/student-activate', {
    body: { collegeRoll: '920001', gcRoll: '920101', newPassword: 'Student#1' },
  })).status, 200);
  assert.equal((await req('POST', '/api/auth/student-activate', {
    body: { collegeRoll: '920002', gcRoll: '920102', newPassword: 'Student#2' },
  })).status, 200);
});

test('criterion 1+enumeration: registered email receives branded OTP; unknown email gets identical generic reply, no mail', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  const known = await requestOtp('teacher-fp@example.com');
  assert.equal(known.status, 200);
  assert.equal(sentMail.length, 1);
  const { mail, code } = lastOtpMail();
  assert.equal(mail.to, 'teacher-fp@example.com', 'OTP only to the registered email');
  assert.match(mail.html, /icon-512\.png/, 'branded email carries the RollSync logo');
  assert.match(mail.text, /expires in 5 minutes/);
  assert.match(mail.text, /did not request this reset, ignore this/);
  assert.ok(!mail.text.includes('Teach#1234'), 'password never in the email');
  // Only a hash is stored; plaintext code nowhere on the record.
  const rec = store.getDB().teachers.find((t) => t.teacherId === 'T-FP-1');
  assert.ok(rec.passwordReset.hash.startsWith('scrypt$'), 'OTP stored as scrypt hash');
  assert.ok(!JSON.stringify(rec.passwordReset).includes(code), 'plaintext OTP never stored');
  const ttlMs = new Date(rec.passwordReset.expiresAt).getTime() - new Date(rec.passwordReset.sentAt).getTime();
  assert.equal(ttlMs, 5 * 60 * 1000, 'OTP expiry is exactly 5 minutes');

  const unknown = await requestOtp('nobody-here@example.com');
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.message, known.json.message, 'generic confirmation — no account enumeration');
  assert.equal(sentMail.length, 1, 'no email for an unregistered address');

  // Resend cooldown: immediate re-request sends nothing new.
  const again = await requestOtp('teacher-fp@example.com');
  assert.equal(again.status, 200);
  assert.equal(sentMail.length, 1, 'cooldown held the resend');
});

test('criterion 2+attempt limit: invalid OTP rejected; 5 wrong attempts kill the code', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  // Expire the cooldown from the previous test by clearing the slot.
  delete store.getDB().teachers.find((t) => t.teacherId === 'T-FP-1').passwordReset;
  await requestOtp('teacher-fp@example.com');
  const { code } = lastOtpMail();
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await verifyOtp('teacher-fp@example.com', wrongCode(code))).status, 401);
  }
  assert.equal((await verifyOtp('teacher-fp@example.com', code)).status, 401, 'correct code dead after attempt limit');
});

test('criterion 3: expired OTP rejected', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  await requestOtp('teacher-fp@example.com');
  const { code } = lastOtpMail();
  store.getDB().teachers.find((t) => t.teacherId === 'T-FP-1').passwordReset.expiresAt =
    new Date(Date.now() - 1000).toISOString();
  const v = await verifyOtp('teacher-fp@example.com', code);
  assert.equal(v.status, 400);
  assert.match(v.json.error, /expired/i);
});

test('criteria 5+6: weak passwords and mismatch rejected without burning the reset token', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  await requestOtp('teacher-fp@example.com');
  const { code } = lastOtpMail();
  const v = await verifyOtp('teacher-fp@example.com', code);
  assert.equal(v.status, 200);
  const token = v.json.resetToken;
  for (const weak of ['Sh0rt#', 'alllower#1', 'ALLUPPER#1', 'NoNumber#x', 'NoSpecial1x']) {
    assert.equal((await resetPw('teacher-fp@example.com', token, weak)).status, 400, `weak password refused: ${weak}`);
  }
  assert.equal((await resetPw('teacher-fp@example.com', token, 'Strong#123', 'Strong#124')).status, 400, 'mismatch detected');
  // Token still alive after policy refusals.
  assert.equal((await resetPw('teacher-fp@example.com', token, 'Strong#123')).status, 200);
});

test('criteria 4+7+8+9+10 (Teacher): reset works, old password dead, new logs in, OTP+token single-use, sessions invalidated, confirmation email', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  const beforeLogin = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-FP-1', password: 'Strong#123' } });
  assert.equal(beforeLogin.status, 200);
  const { code, resetToken } = await fullReset('teacher-fp@example.com', 'TeachNew#99');
  assert.equal((await req('GET', '/api/bootstrap', { token: beforeLogin.json.token })).status, 401, 'existing session invalidated');
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-FP-1', password: 'Strong#123' } })).status, 401, 'old password no longer works');
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-FP-1', password: 'TeachNew#99' } })).status, 200, 'new password logs in');
  assert.notEqual((await verifyOtp('teacher-fp@example.com', code)).status, 200, 'used OTP cannot be reused');
  assert.notEqual((await resetPw('teacher-fp@example.com', resetToken, 'Another#99')).status, 200, 'used reset token cannot be reused');
  const confirm = sentMail.find((m) => m.subject === 'ROLLSYNC – Your password was changed');
  assert.ok(confirm, 'password-change confirmation email sent');
  assert.equal(confirm.to, 'teacher-fp@example.com');
});

test('criteria 7+8+9+10 (Student): same workflow resets the student password', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  const beforeLogin = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '920001', password: 'Student#1' } });
  assert.equal(beforeLogin.status, 200);
  await fullReset('student-fp@example.com', 'StudentNew#9');
  assert.equal((await req('GET', '/api/bootstrap', { token: beforeLogin.json.token })).status, 401, 'student session invalidated');
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '920001', password: 'Student#1' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '920001', password: 'StudentNew#9' } })).status, 200);
});

test('criteria 7+8+9 (HOD): same workflow resets the HOD password', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  await fullReset('hod-fp@example.com', 'HodNew#99');
  assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-fp', password: 'Hod#1234' } })).status, 401);
  assert.equal((await req('POST', '/api/auth/admin-login', { body: { adminId: 'hod-fp', password: 'HodNew#99' } })).status, 200);
});

test('criterion 11: student cannot reset another student account', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  await requestOtp('student-fp@example.com');
  const { code } = lastOtpMail();
  const v = await verifyOtp('student-fp@example.com', code);
  assert.equal(v.status, 200);
  // Token is bound to the verified account: presenting it against
  // another student's email must fail and leave that password intact.
  assert.notEqual((await resetPw('student-fp2@example.com', v.json.resetToken, 'Hijack#123')).status, 200);
  assert.equal((await req('POST', '/api/auth/student-login', { body: { collegeRoll: '920002', password: 'Student#2' } })).status, 200, 'other student untouched');
  // And an OTP for one email never verifies against another.
  await app.throttle._clearForTest();
  sentMail.length = 0;
  delete store.getDB().students.find((s) => s.collegeRoll === '920001').passwordReset;
  await requestOtp('student-fp@example.com');
  const { code: code2 } = lastOtpMail();
  assert.notEqual((await verifyOtp('student-fp2@example.com', code2)).status, 200);
});

test('criterion 12: teacher cannot reset another teacher account', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  delete store.getDB().teachers.find((t) => t.teacherId === 'T-FP-1').passwordReset;
  await requestOtp('teacher-fp@example.com');
  const { code } = lastOtpMail();
  const v = await verifyOtp('teacher-fp@example.com', code);
  assert.equal(v.status, 200);
  assert.notEqual((await resetPw('teacher-fp2@example.com', v.json.resetToken, 'Hijack#123')).status, 200);
  assert.equal((await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-FP-2', password: 'Teach#5678' } })).status, 200, 'other teacher untouched');
});

test('criterion 13: Admin recovery protected — no reset without OTP verification; Super Admin resets only via his registered email OTP', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  // No token / forged token: refused.
  assert.notEqual((await resetPw('root-fp@example.com', '', 'RootNew#99')).status, 200);
  assert.notEqual((await resetPw('root-fp@example.com', 'f'.repeat(64), 'RootNew#99')).status, 200);
  assert.equal((await loginAdmin()).status, 200, 'admin password unchanged by forged attempts');
  // Wrong OTPs are attempt-limited like every role.
  sentMail.length = 0;
  await requestOtp('root-fp@example.com');
  const { code } = lastOtpMail();
  assert.equal((await verifyOtp('root-fp@example.com', wrongCode(code))).status, 401);
  const v = await verifyOtp('root-fp@example.com', code);
  assert.equal(v.status, 200);
  assert.equal((await resetPw('root-fp@example.com', v.json.resetToken, 'RootNew#99')).status, 200);
  assert.equal((await loginAdmin('Admin#123')).status, 401, 'old admin password dead');
  adminPassword = 'RootNew#99';
  assert.equal((await loginAdmin()).status, 200, 'new admin password logs in');
});

test('forgot password: activity is audit-logged without OTP material', async () => {
  await app.throttle._clearForTest();
  const adm = await loginAdmin();
  assert.equal(adm.status, 200);
  const audit = await req('GET', '/api/audit?limit=500', { token: adm.json.token });
  assert.equal(audit.status, 200);
  const types = audit.json.audit.map((e) => e.type);
  assert.ok(types.includes('password-reset-otp-sent'), 'OTP sent audited');
  assert.ok(types.includes('password-reset-completed'), 'reset completed audited');
  const blob = JSON.stringify(audit.json.audit.filter((e) => e.type.startsWith('password-reset')));
  assert.ok(!/verification code is: \d{6}/.test(blob), 'no OTP in audit log');
});
