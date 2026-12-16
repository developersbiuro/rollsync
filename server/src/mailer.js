'use strict';

/* Email sending for RollSync — plain SMTP on Node's built-in net/tls
   (no extra dependency, same rule as passwords.js / whatsapp.js).
   Used for the MFA email OTP (owner 2026-12-11: no authenticator
   app, OTP by email only).

   Configuration comes ONLY from environment variables (the owner
   sets them in Vercel — never in code, never in the database):
     SMTP_HOST   e.g. smtp.gmail.com
     SMTP_PORT   587 (STARTTLS, default) or 465 (implicit TLS)
     SMTP_USER   the sending account, e.g. developersbiuro@gmail.com
     SMTP_PASS   its app password (Gmail: an App Password, not the
                 account password)
     SMTP_FROM   optional From header; defaults to SMTP_USER
     SMTP_SECURE optional '1' to force implicit TLS on any port

   When SMTP is not configured, isConfigured() is false and sendMail
   throws a MAIL_NOT_CONFIGURED error — callers surface an honest
   "email setup pending" state instead of pretending a code was sent.
   The password is never logged and never appears in error text. */

const net = require('net');
const tls = require('tls');

function config() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '');
  const port = Number(process.env.SMTP_PORT || 587) || 587;
  const from = String(process.env.SMTP_FROM || '').trim() || user;
  const secure = String(process.env.SMTP_SECURE || '').trim() === '1' || port === 465;
  return { host, port, user, pass, from, secure };
}

function isConfigured() {
  const c = config();
  return Boolean(c.host && c.user && c.pass);
}

/* Phase C (item 13): honest SMTP configuration status for the
   Admin System Health card. Names/booleans/port only — the host is
   shown (it is not a secret and helps the owner spot a typo), the
   user is masked, the password is NEVER returned in any form. */
function status() {
  const c = config();
  const missing = [];
  if (!c.host) missing.push('SMTP_HOST');
  if (!c.user) missing.push('SMTP_USER');
  if (!c.pass) missing.push('SMTP_PASS');
  const maskedUser = c.user
    ? c.user.replace(/^(.).*(@.*)$/, '$1•••$2')
    : '';
  return {
    configured: missing.length === 0,
    missing,
    host: c.host || '',
    port: c.port,
    secure: c.secure,
    user: maskedUser,
    from: c.from ? c.from.replace(/^(.).*(@.*)$/, '$1•••$2') : '',
  };
}

/* Phase C (item 13): one clear, user-facing sentence per failure
   kind. Raw SMTP replies stay in server logs/audit; the person
   waiting for an OTP gets told what actually happened and what to
   do next. Never includes credentials or the message body. */
function friendlyError(err) {
  const msg = String((err && err.message) || err || '');
  if ((err && err.code === 'MAIL_NOT_CONFIGURED') || /not configured/i.test(msg)) {
    return 'Email sending is not set up on the server yet — email setup is pending (the owner must set SMTP_HOST, SMTP_USER and SMTP_PASS in Vercel). No code was sent; please use the assisted recovery option or contact the Admin.';
  }
  if (/535|BadCredentials|AUTH|password refused|username refused/i.test(msg)) {
    return 'The mail server rejected the sign-in — the SMTP password is wrong or expired. For Gmail this must be an App Password, not the account password. Ask the owner to update SMTP_PASS in Vercel, then try again.';
  }
  if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|connection failed/i.test(msg)) {
    return 'RollSync could not reach the mail server (connection failed) — check SMTP_HOST/SMTP_PORT and try again in a few minutes.';
  }
  if (/timeout|timed out/i.test(msg)) {
    return 'The mail server timed out before accepting the email — please try again in a few minutes.';
  }
  if (/RCPT TO refused|550|mailbox unavailable|no such user/i.test(msg)) {
    return 'The mail server refused the recipient address — the registered email on the account may be wrong. Ask the Admin to correct it, then try again.';
  }
  if (/STARTTLS|certificate|TLS/i.test(msg)) {
    return 'The secure connection to the mail server failed (TLS) — check SMTP_PORT/SMTP_SECURE (587 = STARTTLS, 465 = implicit TLS) and try again.';
  }
  return 'The email could not be sent right now — please try again shortly, or contact the Admin for assisted recovery.';
}

/* Minimal SMTP conversation: greeting → EHLO → (STARTTLS → EHLO) →
   AUTH LOGIN → MAIL FROM → RCPT TO → DATA → QUIT. One message per
   connection; OTP mail is low-volume, so no pooling is needed.
   Every step waits for the expected reply code and fails with the
   server's own reply text (which never contains our credentials). */
function smtpSend({ host, port, user, pass, from, secure, tlsCa }, { to, subject, text, html }) {
  return new Promise((resolve, reject) => {
    let socket = null;
    let buffer = '';
    let settled = false;
    const waiters = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { if (socket) socket.destroy(); } catch { /* already gone */ }
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const done = () => {
      if (settled) return;
      settled = true;
      try { if (socket) socket.end(); } catch { /* already gone */ }
      resolve({ delivered: true });
    };

    function onData(chunk) {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        // Multi-line replies: "250-..." continues, "250 ..." ends.
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
          const code = Number(line.slice(0, 3));
          const waiter = waiters.shift();
          if (waiter) waiter({ code, line });
        }
      }
    }
    function expect(codes, what) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`SMTP timeout waiting for ${what}`)), 15000);
        waiters.push(({ code, line }) => {
          clearTimeout(timer);
          if (codes.includes(code)) res(line);
          else rej(new Error(`SMTP ${what} refused: ${line}`));
        });
      });
    }
    function send(line) {
      socket.write(`${line}\r\n`);
    }
    function attach(sock) {
      socket = sock;
      socket.setTimeout(20000, () => fail(new Error('SMTP connection timed out')));
      socket.on('data', onData);
      socket.on('error', (err) => fail(new Error(`SMTP connection failed: ${err.message}`)));
    }

    (async () => {
      try {
        if (secure) {
          attach(tls.connect({ host, port, servername: host, ...(tlsCa ? { ca: tlsCa } : {}) }));
          await new Promise((res, rej) => {
            socket.once('secureConnect', res);
            socket.once('error', rej);
          });
        } else {
          attach(net.connect({ host, port }));
          await new Promise((res, rej) => {
            socket.once('connect', res);
            socket.once('error', rej);
          });
        }
        await expect([220], 'greeting');
        send('EHLO rollsync.malac.pp.ua');
        await expect([250], 'EHLO');
        if (!secure) {
          send('STARTTLS');
          await expect([220], 'STARTTLS');
          const plain = socket;
          plain.removeAllListeners('data');
          const upgraded = tls.connect({ socket: plain, servername: host, ...(tlsCa ? { ca: tlsCa } : {}) });
          attach(upgraded);
          await new Promise((res, rej) => {
            upgraded.once('secureConnect', res);
            upgraded.once('error', rej);
          });
          send('EHLO rollsync.malac.pp.ua');
          await expect([250], 'EHLO after STARTTLS');
        }
        send('AUTH LOGIN');
        await expect([334], 'AUTH LOGIN');
        send(Buffer.from(user, 'utf8').toString('base64'));
        await expect([334], 'SMTP username');
        send(Buffer.from(pass, 'utf8').toString('base64'));
        await expect([235], 'SMTP password');
        const fromAddr = (from.match(/<([^>]+)>/) || [null, from])[1].trim();
        send(`MAIL FROM:<${fromAddr}>`);
        await expect([250], 'MAIL FROM');
        send(`RCPT TO:<${to}>`);
        await expect([250, 251], 'RCPT TO');
        send('DATA');
        await expect([354], 'DATA');
        const headers = [
          `From: RollSync <${fromAddr}>`,
          `To: <${to}>`,
          `Subject: ${subject}`,
          'MIME-Version: 1.0',
        ];
        // Dot-stuffing: a line starting with '.' gets a second dot.
        const dotStuff = (s) => String(s || '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
        let body;
        if (html) {
          /* Branded mail (password reset): multipart/alternative with
             the plain-text part first, HTML second. */
          const boundary = `rollsync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
          headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '');
          body = [
            `--${boundary}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            dotStuff(text),
            `--${boundary}`,
            'Content-Type: text/html; charset=utf-8',
            '',
            dotStuff(html),
            `--${boundary}--`,
          ].join('\r\n');
        } else {
          headers.push('Content-Type: text/plain; charset=utf-8', '');
          body = dotStuff(text);
        }
        socket.write(`${headers.join('\r\n')}\r\n${body}\r\n.\r\n`);
        await expect([250], 'message body');
        send('QUIT');
        done();
      } catch (err) {
        fail(err);
      }
    })();
  });
}

async function defaultTransport({ to, subject, text, html }) {
  const c = config();
  if (!c.host || !c.user || !c.pass) {
    const err = new Error('Email is not configured on the server yet (SMTP_HOST / SMTP_USER / SMTP_PASS).');
    err.code = 'MAIL_NOT_CONFIGURED';
    throw err;
  }
  return smtpSend(c, { to, subject, text, html });
}

let transport = defaultTransport;

/* Send one plain-text email. Resolves { delivered:true } on SMTP
   acceptance, throws otherwise (MAIL_NOT_CONFIGURED when the env
   vars are missing). The OTP itself is only ever inside `text` —
   callers must never log the message. */
async function sendMail({ to, subject, text, html }) {
  return transport({ to, subject, text, html });
}

module.exports = {
  isConfigured,
  status,
  friendlyError,
  sendMail,
  /* Test seam: inject a recording fake (or a local fake-SMTP-backed
     transport) — production code never calls the setter. Pass null
     to restore the real SMTP transport. */
  _setTransportForTest: (fn) => { transport = fn || defaultTransport; },
  /* Exposed for the SMTP protocol test against a local fake server. */
  _smtpSend: smtpSend,
  _config: config,
};
