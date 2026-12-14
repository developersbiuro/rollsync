'use strict';

/* Email-OTP MFA tests (owner 2026-12-11: "authenticator app wala
   chakkar khatam kr do" — no authenticator app, no QR code, no
   secret key; the second factor is a 6-digit OTP emailed to the
   account's address).

   Covers: SMTP-unconfigured honest state, enrolment (test OTP →
   enable → recovery codes), login OTP (send, masked email, resend
   cooldown, wrong/expired/replay, attempt limit), recovery-code
   fallback, disable with password + OTP, legacy TOTP migration
   (never a lockout), demo accounts unaffected, and the SMTP
   protocol client against a local fake SMTP server.
   Demo mode only — mail goes to a recording fake transport, never
   a real mailbox. */

delete process.env.MONGO_URI; // force demo mode before the app loads
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;
delete process.env.SMTP_FROM;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');

const app = require('../src/index');
const mfa = require('../src/mfa');
const mailer = require('../src/mailer');
const store = require('../src/store');

let server;
let base;
const sentMail = [];

function lastOtp() {
  const mail = sentMail[sentMail.length - 1];
  assert.ok(mail, 'an OTP email was sent');
  const m = mail.text.match(/one-time code is: (\d{6})/);
  assert.ok(m, 'OTP email carries a 6-digit code');
  return m[1];
}
function wrongOtp() {
  const real = lastOtp();
  return real === '000000' ? '111111' : '000000';
}
function adminRecord() {
  return store.getDB().admins.find((a) => a.id === 'admin');
}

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
const loginAdmin = (extra = {}) => req('POST', '/api/auth/admin-login', {
  body: { adminId: 'admin', password: 'Admin#123', ...extra },
});

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('mfa unit: OTP generate/hash/verify, email masking, recovery codes', () => {
  const code = mfa.generateOtp();
  assert.match(code, /^\d{6}$/);
  const hash = mfa.hashOtp(code);
  assert.ok(hash.startsWith('scrypt$'), 'only a scrypt hash is stored');
  assert.ok(!hash.includes(code) || code.length < 6);
  assert.equal(mfa.verifyOtp(code, hash), true);
  assert.equal(mfa.verifyOtp(code === '000000' ? '111111' : '000000', hash), false);
  assert.equal(mfa.verifyOtp('not-a-code', hash), false);
  assert.equal(mfa.verifyOtp('12345', hash), false);
  assert.equal(mfa.maskEmail('developersbiuro@gmail.com'), 'de***@gmail.com');
  assert.equal(mfa.isValidEmail('a@b.co'), true);
  assert.equal(mfa.isValidEmail('not-an-email'), false);
  const { codes, hashes } = mfa.generateRecoveryCodes();
  assert.equal(codes.length, 8);
  assert.ok(!hashes.some((h) => codes.includes(h)), 'only hashes are stored');
  assert.equal(mfa.matchRecoveryCode(hashes, codes[3]), 3);
  assert.equal(mfa.matchRecoveryCode(hashes, 'AAAA-BBBB-CCCC'), -1);
  // No authenticator-app material remains in the module.
  assert.equal(mfa.totp, undefined);
  assert.equal(mfa.generateSecret, undefined);
  assert.equal(mfa.otpauthUrl, undefined);
});

test('mfa email: SMTP unconfigured → honest pending state, logins unaffected', async () => {
  await app.throttle._clearForTest();
  mailer._setTransportForTest(null); // real transport, no env config
  assert.equal(mailer.isConfigured(), false);
  const login = await loginAdmin();
  assert.equal(login.status, 200, 'demo login unaffected');
  const token = login.json.token;
  const status = await req('GET', '/api/auth/mfa/status', { token });
  assert.equal(status.json.enabled, false);
  assert.equal(status.json.emailConfigured, false);
  const setup = await req('POST', '/api/auth/mfa/setup', {
    token, body: { password: 'Admin#123', email: 'owner@example.com' },
  });
  assert.equal(setup.status, 503);
  assert.equal(setup.json.emailSetupPending, true);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, false);
});

test('mfa email flow: enrol → login OTP → cooldown/wrong/replay → recovery → disable', async () => {
  await app.throttle._clearForTest();
  // Configure SMTP (env) + recording fake transport: no real mail.
  process.env.SMTP_HOST = 'smtp.example.invalid';
  process.env.SMTP_USER = 'rollsync@example.com';
  process.env.SMTP_PASS = 'test-only';
  mailer._setTransportForTest(async (mail) => { sentMail.push(mail); return { delivered: true }; });
  assert.equal(mailer.isConfigured(), true);

  const first = await loginAdmin();
  assert.equal(first.status, 200);
  const token = first.json.token;
  const second = await loginAdmin();
  assert.equal(second.status, 200);

  // Setup needs password + a valid email; the OTP goes to that email.
  assert.equal((await req('POST', '/api/auth/mfa/setup', {
    token, body: { password: 'wrong', email: 'owner@example.com' },
  })).status, 401);
  assert.equal((await req('POST', '/api/auth/mfa/setup', {
    token, body: { password: 'Admin#123', email: 'not-an-email' },
  })).status, 400);
  const mailBefore = sentMail.length;
  const setup = await req('POST', '/api/auth/mfa/setup', {
    token, body: { password: 'Admin#123', email: 'Owner@Example.com' },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.json));
  assert.equal(setup.json.otpSent, true);
  assert.equal(setup.json.maskedEmail, 'ow***@example.com');
  assert.equal(setup.json.secret, undefined, 'no secret key in email-OTP MFA');
  assert.equal(setup.json.otpauthUrl, undefined, 'no QR payload in email-OTP MFA');
  assert.equal(sentMail.length, mailBefore + 1);
  assert.equal(sentMail[sentMail.length - 1].to, 'owner@example.com');
  const enrolCode = lastOtp();

  // Wrong OTP does not enable MFA.
  assert.equal((await req('POST', '/api/auth/mfa/enable', {
    token, body: { code: wrongOtp() },
  })).status, 401);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, false);

  // Correct OTP enables; recovery codes shown once; email fixed.
  const enable = await req('POST', '/api/auth/mfa/enable', { token, body: { code: enrolCode } });
  assert.equal(enable.status, 200, JSON.stringify(enable.json));
  assert.equal(enable.json.recoveryCodes.length, 8);
  const recoveryCodes = enable.json.recoveryCodes;
  const status1 = await req('GET', '/api/auth/mfa/status', { token });
  assert.equal(status1.json.enabled, true);
  assert.equal(status1.json.email, 'owner@example.com');
  assert.equal(status1.json.emailConfigured, true);

  // Other pre-MFA session revoked; enrolling session survives.
  assert.equal((await req('GET', '/api/bootstrap', { token: second.json.token })).status, 401);
  assert.equal((await req('GET', '/api/bootstrap', { token })).status, 200);

  // No OTP material leaks through admin listings.
  const admins = await req('GET', '/api/admins', { token });
  assert.ok(!JSON.stringify(admins.json).includes('mfaOtp'));
  assert.ok(!JSON.stringify(admins.json).includes('scrypt$'));
  assert.equal(admins.json.admins[0].mfaEnabled, true);

  // Password alone: server emails a login OTP, answers mfaRequired.
  const mailBeforeLogin = sentMail.length;
  const noCode = await loginAdmin();
  assert.equal(noCode.status, 401);
  assert.equal(noCode.json.mfaRequired, true);
  assert.equal(noCode.json.otpSent, true);
  assert.equal(noCode.json.maskedEmail, 'ow***@example.com');
  assert.ok(!noCode.json.token);
  assert.equal(sentMail.length, mailBeforeLogin + 1);
  const loginCode = lastOtp();

  // Immediate resend is held by the cooldown — no second email, and
  // the first code keeps working.
  const resend = await loginAdmin();
  assert.equal(resend.status, 401);
  assert.equal(resend.json.otpSent, false);
  assert.ok(resend.json.resendAfterSeconds > 0);
  assert.equal(sentMail.length, mailBeforeLogin + 1, 'cooldown sends no second email');

  // Wrong code refused; correct code signs in; replay refused.
  assert.equal((await loginAdmin({ mfaCode: wrongOtp() })).status, 401);
  const okLogin = await loginAdmin({ mfaCode: loginCode });
  assert.equal(okLogin.status, 200, JSON.stringify(okLogin.json));
  assert.ok(okLogin.json.token);
  assert.equal((await loginAdmin({ mfaCode: loginCode })).status, 401, 'OTP is single-use');

  // Recovery code signs in once — and only once.
  assert.equal((await loginAdmin({ mfaCode: recoveryCodes[0] })).status, 200);
  assert.equal((await loginAdmin({ mfaCode: recoveryCodes[0] })).status, 401);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.recoveryCodesRemaining, 7);

  // Disable needs password AND an emailed OTP (or recovery code).
  const sendDisable = await req('POST', '/api/auth/mfa/send-code', {
    token, body: { password: 'Admin#123', purpose: 'disable' },
  });
  assert.equal(sendDisable.status, 200, JSON.stringify(sendDisable.json));
  const disableCode = lastOtp();
  assert.equal((await req('POST', '/api/auth/mfa/disable', {
    token, body: { password: 'Admin#123', code: wrongOtp() },
  })).status, 401);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, true);
  const disable = await req('POST', '/api/auth/mfa/disable', {
    token, body: { password: 'Admin#123', code: disableCode },
  });
  assert.equal(disable.status, 200, JSON.stringify(disable.json));
  assert.equal((await req('GET', '/api/auth/mfa/status', { token })).json.enabled, false);

  // Back to password-only login; audit carries the events, never codes.
  assert.equal((await loginAdmin()).status, 200);
  const audit = await req('GET', '/api/audit?limit=200', { token });
  const types = audit.json.audit.map((e) => e.type);
  for (const t of ['mfa-enrolled', 'mfa-otp-sent', 'mfa-failed', 'mfa-recovery-used', 'mfa-disabled']) {
    assert.ok(types.includes(t), `audit missing ${t}`);
  }
  assert.ok(!JSON.stringify(audit.json).includes(enrolCode), 'audit must never contain an OTP');
  assert.ok(!JSON.stringify(audit.json).includes(loginCode), 'audit must never contain an OTP');
});

test('mfa email: expired OTP and attempt limit kill the code; resend after cooldown works', async () => {
  await app.throttle._clearForTest();
  const token = (await loginAdmin()).json.token;
  // Re-enrol quickly.
  await req('POST', '/api/auth/mfa/setup', { token, body: { password: 'Admin#123', email: 'owner@example.com' } });
  const enable = await req('POST', '/api/auth/mfa/enable', { token, body: { code: lastOtp() } });
  assert.equal(enable.status, 200, JSON.stringify(enable.json));

  // Expired code refused even when correct.
  await loginAdmin(); // sends login OTP
  const expiredCode = lastOtp();
  adminRecord().mfaOtp.expiresAt = new Date(Date.now() - 1000).toISOString();
  adminRecord().mfaOtp.sentAt = new Date(Date.now() - 11 * 60000).toISOString();
  assert.equal((await loginAdmin({ mfaCode: expiredCode })).status, 401, 'expired OTP refused');

  // Fresh code after cooldown; 5 wrong attempts kill it.
  const resent = await loginAdmin();
  assert.equal(resent.json.otpSent, true);
  const liveCode = lastOtp();
  for (let i = 0; i < mfa.OTP_MAX_ATTEMPTS; i += 1) {
    assert.equal((await loginAdmin({ mfaCode: wrongOtp() })).status, 401);
    await app.throttle._clearForTest();
  }
  assert.equal((await loginAdmin({ mfaCode: liveCode })).status, 401, 'attempt limit kills the code');

  // Recovery code still opens the account; then disable to restore.
  assert.equal((await loginAdmin({ mfaCode: enable.json.recoveryCodes[0] })).status, 200);
  const token2 = (await loginAdmin({ mfaCode: enable.json.recoveryCodes[1] })).json.token;
  assert.ok(token2);
  await req('POST', '/api/auth/mfa/send-code', { token: token2, body: { password: 'Admin#123', purpose: 'disable' } });
  assert.equal((await req('POST', '/api/auth/mfa/disable', {
    token: token2, body: { password: 'Admin#123', code: lastOtp() },
  })).status, 200);
  assert.equal((await loginAdmin()).status, 200);
});

test('mfa email: legacy authenticator enrolment migrates off — never a lockout', async () => {
  await app.throttle._clearForTest();
  const a = adminRecord();
  // Simulate a pre-email-OTP enrolment on the record.
  a.mfaEnabled = true;
  a.mfaSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  a.mfaRecoveryHashes = ['deadbeef'];
  a.mfaEnrolledAt = new Date().toISOString();
  delete a.mfaEmail;
  const login = await loginAdmin();
  assert.equal(login.status, 200, 'legacy MFA must not block login');
  assert.equal(login.json.admin.mfaEnabled, false);
  assert.equal(a.mfaSecret, undefined, 'legacy secret deleted');
  const status = await req('GET', '/api/auth/mfa/status', { token: login.json.token });
  assert.equal(status.json.enabled, false);
  assert.equal(status.json.legacyDisabled, true, 'owner is prompted to enrol email OTP');
  const audit = await req('GET', '/api/audit?limit=200', { token: login.json.token });
  assert.ok(audit.json.audit.some((e) => e.type === 'mfa-legacy-disabled'));
});

test('mfa email: teacher/student cannot use MFA endpoints; demo never forced', async () => {
  const teacher = await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', email: 'teacher@example.com', password: 'Ayesha#101' } });
  assert.equal(teacher.status, 200);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token: teacher.json.token })).status, 403);
  assert.equal((await req('POST', '/api/auth/mfa/setup', {
    token: teacher.json.token, body: { password: 'Ayesha#101', email: 't@example.com' },
  })).status, 403);
  const student = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(student.status, 200);
  assert.equal((await req('GET', '/api/auth/mfa/status', { token: student.json.token })).status, 403);
});

test('mailer: SMTP client delivers end-to-end (EHLO → STARTTLS → AUTH → DATA) to a local fake server', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tls = require('tls');
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollsync-smtp-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
  { stdio: 'ignore' });
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);

  const received = [];
  const fake = net.createServer((sock) => {
    let current = sock;
    let buf = '';
    let inData = false;
    const write = (line) => current.write(`${line}\r\n`);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        received.push(line);
        if (inData) {
          if (line === '.') { inData = false; write('250 queued'); }
          continue;
        }
        if (line.startsWith('EHLO')) write('250-fake\r\n250 AUTH LOGIN');
        else if (line === 'STARTTLS') {
          write('220 go ahead');
          current.removeListener('data', onData);
          const secure = new tls.TLSSocket(current, { isServer: true, key, cert });
          current = secure;
          secure.on('data', onData);
          secure.on('error', () => {});
        } else if (line === 'AUTH LOGIN') write('334 VXNlcm5hbWU6');
        else if (line === Buffer.from('rollsync@example.com').toString('base64')) write('334 UGFzc3dvcmQ6');
        else if (line === Buffer.from('test-only').toString('base64')) write('235 authenticated');
        else if (line.startsWith('MAIL FROM')) write('250 ok');
        else if (line.startsWith('RCPT TO')) write('250 ok');
        else if (line === 'DATA') { inData = true; write('354 go ahead'); }
        else if (line === 'QUIT') write('221 bye');
        else write('250 ok');
      }
    };
    sock.on('data', onData);
    sock.on('error', () => {});
    write('220 fake ESMTP');
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  try {
    const result = await mailer._smtpSend(
      {
        host: 'localhost', port: fake.address().port,
        user: 'rollsync@example.com', pass: 'test-only',
        from: 'rollsync@example.com', secure: false, tlsCa: cert,
      },
      { to: 'owner@example.com', subject: 'RollSync OTP code', text: 'Your code is 123456' },
    );
    assert.equal(result.delivered, true);
    assert.ok(received.some((l) => l === 'STARTTLS'), 'STARTTLS negotiated');
    assert.ok(received.some((l) => l.startsWith('MAIL FROM:<rollsync@example.com>')));
    assert.ok(received.some((l) => l.startsWith('RCPT TO:<owner@example.com>')));
    assert.ok(received.some((l) => l.includes('Your code is 123456')), 'message body delivered');
    assert.ok(!received.some((l) => l.includes('test-only')), 'password only base64 over TLS');
  } finally {
    fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
