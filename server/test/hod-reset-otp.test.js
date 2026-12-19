'use strict';

/* HOD password reset by email OTP (owner 2026-12-14: "password
   reset k liye email otp aay" — "hod k liye"). HOD ONLY: a 6-digit
   OTP emailed to the address on the HOD's record, scrypt-hashed at
   rest, 10-minute expiry, single-use, 5-attempt limit, 60-second
   resend cooldown, account+IP throttle. The Super Admin approval
   flow stays as the fallback and its code still redeems.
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
const loginAdmin = () => req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } });
const loginHod = (loginId, password) => req('POST', '/api/auth/admin-login', { body: { adminId: loginId, password } });
const requestOtp = (loginId) => req('POST', '/api/auth/admin-reset-otp-request', { body: { loginId } });
const redeem = (loginId, code, newPassword) => req('POST', '/api/auth/admin-reset-redeem', { body: { loginId, code, newPassword } });
const hodRecord = (loginId) => store.getDB().admins.find((a) => a.loginId === loginId);
function lastOtp() {
  const mail = sentMail[sentMail.length - 1];
  assert.ok(mail, 'an OTP email was sent');
  const m = mail.text.match(/one-time code is: (\d{6})/);
  assert.ok(m, 'OTP email carries a 6-digit code');
  return m[1];
}
const wrongCode = (real) => (real === '000000' ? '111111' : '000000');

async function createHod(loginId, email) {
  const adm = await loginAdmin();
  const r = await req('POST', '/api/admins', {
    token: adm.json.token,
    body: {
      name: `HOD ${loginId}`, loginId, department: 'Information Technology',
      password: 'Hod#1234', ...(email ? { email } : {}),
    },
  });
  assert.equal(r.status, 200, `HOD ${loginId} created`);
  return adm.json.token;
}
function configureFakeMail() {
  process.env.SMTP_HOST = 'smtp.example.invalid';
  process.env.SMTP_USER = 'sender@example.invalid';
  process.env.SMTP_PASS = 'fake-app-password';
  mailer._setTransportForTest(async (msg) => { sentMail.push(msg); return { delivered: true }; });
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('hod reset otp: SMTP unconfigured → honest 503, approval fallback untouched', async () => {
  await app.throttle._clearForTest();
  mailer._setTransportForTest(null);
  assert.equal(mailer.isConfigured(), false);
  await createHod('hod-otp-a', 'hod-a@example.com');
  const r = await requestOtp('hod-otp-a');
  assert.equal(r.status, 503);
  assert.equal(r.json.emailSetupPending, true);
  assert.match(r.json.error, /Super Admin approval/);
  assert.equal(hodRecord('hod-otp-a').passwordResetOtp, undefined, 'no OTP stored when email cannot be sent');
});

test('hod reset otp: email flow — send, cooldown, wrong, weak password, reset, replay, sessions revoked', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  // Existing HOD session must die on reset.
  const before1 = await loginHod('hod-otp-a', 'Hod#1234');
  assert.equal(before1.status, 200);
  const oldToken = before1.json.token;

  const r1 = await requestOtp('hod-otp-a');
  assert.equal(r1.status, 200);
  assert.equal(sentMail.length, 1);
  assert.equal(sentMail[0].to, 'hod-a@example.com');
  assert.equal(r1.json.maskedEmail, 'ho***@example.com', 'UI shows masked registered email only');
  assert.ok(!r1.json.message.includes('hod-a@example.com'), 'full registered email never shown');
  const code = lastOtp();
  const rec = hodRecord('hod-otp-a');
  assert.ok(rec.passwordResetOtp.hash.startsWith('scrypt$'), 'only a scrypt hash is stored');
  assert.ok(!JSON.stringify(rec.passwordResetOtp).includes(code), 'plaintext code never stored');

  // Resend cooldown: no second email, same generic message.
  const r2 = await requestOtp('hod-otp-a');
  assert.equal(r2.status, 200);
  assert.equal(r2.json.message, r1.json.message);
  assert.equal(sentMail.length, 1, 'cooldown held the resend');

  // OTP material never leaves the server in admin payloads.
  const adm = await loginAdmin();
  const list = await req('GET', '/api/admins', { token: adm.json.token });
  const listed = list.json.admins.find((a) => a.loginId === 'hod-otp-a');
  assert.equal(listed.passwordResetOtp, undefined);
  assert.equal(listed.email, 'hod-a@example.com');

  // Wrong code refused; weak new password refused without burning the code.
  assert.equal((await redeem('hod-otp-a', wrongCode(code), 'Newpass#99')).status, 401);
  assert.equal((await redeem('hod-otp-a', code, 'weak')).status, 400);
  const ok = await redeem('hod-otp-a', code, 'Newpass#99');
  assert.equal(ok.status, 200);
  assert.equal(hodRecord('hod-otp-a').passwordResetOtp, undefined, 'OTP consumed');

  // Old session revoked, old password dead, new password works, replay refused.
  assert.equal((await req('GET', '/api/bootstrap', { token: oldToken })).status, 401);
  assert.equal((await loginHod('hod-otp-a', 'Hod#1234')).status, 401);
  assert.equal((await loginHod('hod-otp-a', 'Newpass#99')).status, 200);
  assert.equal((await redeem('hod-otp-a', code, 'Another#99')).status, 400);
});

test('hod reset otp: no enumeration — unknown, Super Admin and no-email HOD get the same message, no mail', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  await createHod('hod-otp-noemail', 'legacy@example.com');
  hodRecord('hod-otp-noemail').email = ''; // legacy record from before email was required
  sentMail.length = 0;
  const unknown = await requestOtp('no-such-hod');
  const root = await requestOtp('admin');
  const noEmail = await requestOtp('hod-otp-noemail');
  for (const r of [unknown, root, noEmail]) assert.equal(r.status, 200);
  assert.equal(unknown.json.message, root.json.message);
  assert.equal(unknown.json.message, noEmail.json.message);
  assert.equal(sentMail.length, 0, 'no email for unknown/root/no-email accounts');
});

test('hod reset otp: attempt limit kills the code; expiry refuses', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  await createHod('hod-otp-b', 'hod-b@example.com');
  sentMail.length = 0;
  await requestOtp('hod-otp-b');
  const code = lastOtp();
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await redeem('hod-otp-b', wrongCode(code), 'Newpass#99')).status, 401);
  }
  assert.equal(hodRecord('hod-otp-b').passwordResetOtp, undefined, 'code killed at attempt limit');
  assert.notEqual((await redeem('hod-otp-b', code, 'Newpass#99')).status, 200);

  // Fresh code, then expire it on the record.
  delete hodRecord('hod-otp-b').passwordResetOtp;
  await app.throttle._clearForTest();
  await requestOtp('hod-otp-b');
  const code2 = lastOtp();
  hodRecord('hod-otp-b').passwordResetOtp.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.notEqual((await redeem('hod-otp-b', code2, 'Newpass#99')).status, 200);
  assert.equal((await loginHod('hod-otp-b', 'Hod#1234')).status, 200, 'password unchanged');
});

test('hod reset otp: Super Admin approval fallback still works alongside a live OTP', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  await createHod('hod-otp-c', 'hod-c@example.com');
  sentMail.length = 0;
  await requestOtp('hod-otp-c');
  assert.equal(sentMail.length, 1);
  // Fallback: request approval, Super Admin approves, code redeems.
  const ask = await req('POST', '/api/auth/admin-reset-request', { body: { loginId: 'hod-otp-c' } });
  assert.equal(ask.status, 200);
  const adm = await loginAdmin();
  const list = await req('GET', '/api/admin-reset-requests', { token: adm.json.token });
  const pending = list.json.requests.find((x) => x.loginId === 'hod-otp-c' && x.status === 'pending');
  assert.ok(pending, 'approval request recorded');
  const approved = await req('POST', `/api/admin-reset-requests/${pending.id}/approve`, { token: adm.json.token, body: {} });
  assert.equal(approved.status, 200);
  const ok = await redeem('hod-otp-c', approved.json.code, 'Fallback#99');
  assert.equal(ok.status, 200, 'approval code redeems even with a live OTP');
  assert.equal(hodRecord('hod-otp-c').passwordResetOtp, undefined, 'OTP cleared on reset');
  assert.equal((await loginHod('hod-otp-c', 'Fallback#99')).status, 200);
});

/* Teacher email-OTP reset (owner 2026-12-14: "teacher bhool jay
   password to") — same machinery, Super Admin reset as fallback. */
const loginTeacher = (teacherId, password) => req('POST', '/api/auth/teacher-login', { body: { teacherId, password } });
const requestTeacherOtp = (teacherId) => req('POST', '/api/auth/teacher-reset-otp-request', { body: { teacherId } });
const redeemTeacher = (teacherId, code, newPassword) => req('POST', '/api/auth/teacher-reset-redeem', { body: { teacherId, code, newPassword } });
const teacherRecord = (teacherId) => store.getDB().teachers.find((t) => t.teacherId === teacherId);
async function createTeacher(teacherId, email) {
  const adm = await loginAdmin();
  const r = await req('POST', '/api/teachers', {
    token: adm.json.token,
    body: {
      name: `Teacher ${teacherId}`, teacherId, department: 'Information Technology',
      shift: 'Morning', password: 'Teach#1234', ...(email ? { email } : {}),
    },
  });
  assert.equal(r.status, 200, `teacher ${teacherId} created`);
  assert.equal(r.json.teacher.passwordResetOtp, undefined);
  return adm.json.token;
}

test('teacher reset otp: SMTP unconfigured → honest 503', async () => {
  await app.throttle._clearForTest();
  delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
  mailer._setTransportForTest(null);
  await createTeacher('T-OTP-A', 'teacher-a@example.com');
  const r = await requestTeacherOtp('T-OTP-A');
  assert.equal(r.status, 503);
  assert.equal(r.json.emailSetupPending, true);
  assert.match(r.json.error, /Super Admin/);
  assert.equal(teacherRecord('T-OTP-A').passwordResetOtp, undefined);
});

test('teacher reset otp: email flow — reset, sessions revoked, replay refused, no enumeration', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  sentMail.length = 0;
  const before1 = await loginTeacher('T-OTP-A', 'Teach#1234');
  assert.equal(before1.status, 200);
  const r1 = await requestTeacherOtp('T-OTP-A');
  assert.equal(r1.status, 200);
  assert.equal(sentMail.length, 1);
  assert.equal(sentMail[0].to, 'teacher-a@example.com');
  assert.equal(r1.json.maskedEmail, 'te***@example.com');
  assert.ok(!r1.json.message.includes('teacher-a@example.com'));
  const code = lastOtp();
  assert.ok(teacherRecord('T-OTP-A').passwordResetOtp.hash.startsWith('scrypt$'));
  // Cooldown + enumeration: same message, no extra mail.
  assert.equal((await requestTeacherOtp('T-OTP-A')).json.message, r1.json.message);
  assert.ok(!(await requestTeacherOtp('T-NOPE')).json.maskedEmail, 'unknown ID reveals no email');
  assert.equal(sentMail.length, 1);
  // Teacher payloads never carry OTP material.
  const adm = await loginAdmin();
  const list = await req('GET', '/api/admin/teachers', { token: adm.json.token });
  assert.equal(list.json.teachers.find((t) => t.teacherId === 'T-OTP-A').passwordResetOtp, undefined);
  assert.equal((await redeemTeacher('T-OTP-A', wrongCode(code), 'Newteach#99')).status, 401);
  assert.equal((await redeemTeacher('T-OTP-A', code, 'weak')).status, 400);
  assert.equal((await redeemTeacher('T-OTP-A', code, 'Newteach#99')).status, 200);
  assert.equal((await req('GET', '/api/bootstrap', { token: before1.json.token })).status, 401, 'old session revoked');
  assert.equal((await loginTeacher('T-OTP-A', 'Teach#1234')).status, 401);
  assert.equal((await loginTeacher('T-OTP-A', 'Newteach#99')).status, 200);
  assert.notEqual((await redeemTeacher('T-OTP-A', code, 'Another#99')).status, 200, 'replay refused');
});

test('teacher reset otp: attempt limit, expiry, and Super Admin reset fallback clears OTP', async () => {
  await app.throttle._clearForTest();
  configureFakeMail();
  const admToken = await createTeacher('T-OTP-B', 'teacher-b@example.com');
  sentMail.length = 0;
  await requestTeacherOtp('T-OTP-B');
  const code = lastOtp();
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await redeemTeacher('T-OTP-B', wrongCode(code), 'Newteach#99')).status, 401);
  }
  assert.equal(teacherRecord('T-OTP-B').passwordResetOtp, undefined, 'killed at attempt limit');
  // Expiry.
  await app.throttle._clearForTest();
  await requestTeacherOtp('T-OTP-B');
  const code2 = lastOtp();
  teacherRecord('T-OTP-B').passwordResetOtp.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.notEqual((await redeemTeacher('T-OTP-B', code2, 'Newteach#99')).status, 200);
  // Fallback: Super Admin reset works and clears any live OTP.
  await app.throttle._clearForTest();
  await requestTeacherOtp('T-OTP-B');
  assert.ok(teacherRecord('T-OTP-B').passwordResetOtp);
  const reset = await req('POST', '/api/teachers/T-OTP-B/reset-password', { token: admToken, body: { password: 'Adminset#99' } });
  assert.equal(reset.status, 200);
  assert.equal(teacherRecord('T-OTP-B').passwordResetOtp, undefined);
  assert.equal((await loginTeacher('T-OTP-B', 'Adminset#99')).status, 200);
});

/* Email required at registration (owner 2026-12-14: "registration
   me email b lo sb se") — student, teacher, HOD, CSV import. */
test('registration email: required + validated for student, teacher, HOD and CSV', async () => {
  await app.throttle._clearForTest();
  const adm = await loginAdmin();
  const token = adm.json.token;
  const studentBody = {
    name: 'Email Student', collegeRoll: '910001', gcRoll: '910101', phone: '0300-9100001',
    department: 'Information Technology', program: 'BS-IT', semester: '1st', session: '2024-2028', shift: 'Morning',
  };
  assert.equal((await req('POST', '/api/students', { token, body: studentBody })).status, 400, 'student without email refused');
  assert.equal((await req('POST', '/api/students', { token, body: { ...studentBody, email: 'not-an-email' } })).status, 400, 'invalid student email refused');
  const sOk = await req('POST', '/api/students', { token, body: { ...studentBody, email: 'Email.Student@Example.com' } });
  assert.equal(sOk.status, 200);
  assert.equal(sOk.json.student.email, 'email.student@example.com', 'stored lowercase');

  const bulk = await req('POST', '/api/students/bulk', {
    token,
    body: { students: [
      { ...studentBody, name: 'Bulk No Email', collegeRoll: '910002', gcRoll: '910102' },
      { ...studentBody, name: 'Bulk Email', collegeRoll: '910003', gcRoll: '910103', email: 'bulk@example.com' },
      { ...studentBody, name: 'Bulk Bad Email', collegeRoll: '910004', gcRoll: '910104', email: 'nope' },
    ] },
  });
  assert.equal(bulk.json.imported, 0, 'atomic import');
  const bulkOk = await req('POST', '/api/students/bulk', { token, body: { students: [
    { ...studentBody, name: 'Bulk Email', collegeRoll: '910003', gcRoll: '910103', email: 'bulk@example.com' },
  ] } });
  assert.equal(bulkOk.json.imported, 1);
  assert.match(bulk.json.results[0].error, /email/);
  assert.match(bulk.json.results[2].error, /Invalid email/);
  const tpl = await req('GET', '/api/students/import-template', { token });
  assert.match(tpl.text, /phone,email,department/);

  assert.equal((await req('POST', '/api/teachers', {
    token, body: { name: 'No Email Teacher', teacherId: 'T-NOEMAIL', department: 'Information Technology', shift: 'Morning', password: 'Teach#1234' },
  })).status, 400, 'teacher without email refused');
  assert.equal((await req('POST', '/api/admins', {
    token, body: { name: 'No Email HOD', loginId: 'hod-noemail2', department: 'Information Technology', password: 'Hod#1234' },
  })).status, 400, 'HOD without email refused');

  // Existing record without email: profile prompt path, no lockout.
  const seedTeacher = teacherRecord('T-101');
  const hadEmail = seedTeacher.email;
  seedTeacher.email = '';
  const tLogin = await loginTeacher('T-101', 'Ayesha#101');
  assert.equal(tLogin.status, 200, 'existing teacher without email still logs in');
  const prof = await req('PUT', '/api/teacher/profile', { token: tLogin.json.token, body: { email: 'ayesha@example.com', currentPassword: 'Ayesha#101' } });
  assert.equal(prof.status, 200);
  assert.equal(prof.json.teacher.email, 'ayesha@example.com');
  assert.equal((await req('PUT', '/api/teacher/profile', { token: tLogin.json.token, body: { email: '' } })).status, 400, 'email cannot be cleared');
  seedTeacher.email = hadEmail || 'ayesha@example.com';
});
