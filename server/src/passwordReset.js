'use strict';

/* Unified Forgot Password (owner spec 2026-12-14): ONE common
   workflow for Admin (Super Admin + HOD), Teacher and Student.
   The user enters the registered email address; a secure random
   six-digit OTP is emailed ONLY to that registered address (the
   address must match the one on the account record — an OTP is
   never sent to an unverified or different address), valid
   5 minutes, single-use, stored only as a scrypt hash, with
   request/attempt limits and a resend cooldown enforced by the
   caller. Successful OTP verification issues a short-lived,
   single-use reset token (only its SHA-256 hash is stored); the
   password itself is set in a separate step, so no reset can
   happen without successful OTP verification. */

const crypto = require('crypto');
const mfa = require('./mfa');

const RESET_OTP_TTL_MS = 5 * 60 * 1000;
const RESET_TOKEN_TTL_MS = 5 * 60 * 1000;
const RESET_RESEND_COOLDOWN_MS = 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;

const RESET_SUBJECT = 'ROLLSYNC – Password Reset Verification';
const CHANGED_SUBJECT = 'ROLLSYNC – Your password was changed';
const LOGO_URL = 'https://rollsync.malac.pp.ua/icons/icon-512.png';

/* New-password policy for the unified reset (owner spec §5):
   minimum 8 characters with uppercase, lowercase, a number and a
   special character. Returns an error string or null. */
function resetPasswordError(plain) {
  if (typeof plain !== 'string' || plain.length > 128) {
    return 'Password must be at most 128 characters long.';
  }
  const missing = [];
  if (plain.length < 8) missing.push('at least 8 characters');
  if (!/[A-Z]/.test(plain)) missing.push('an uppercase letter');
  if (!/[a-z]/.test(plain)) missing.push('a lowercase letter');
  if (!/\d/.test(plain)) missing.push('a number');
  if (!/[^A-Za-z0-9]/.test(plain)) missing.push('a special character (e.g. # @ !)');
  if (missing.length) return `Password must include ${missing.join(', ')}.`;
  return null;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/* Professional ROLLSYNC-branded reset email (owner spec §8): logo,
   subject, six-digit OTP, 5-minute expiry notice, security
   warning, never the password. Plain text + HTML alternative. */
function resetOtpEmail({ name, code }) {
  const safeName = escapeHtml(name || '');
  const text = [
    `Hello ${name || ''},`,
    '',
    `Your RollSync one-time code is: ${code}`,
    '',
    'Enter this 6-digit OTP on the RollSync Forgot Password screen to',
    'set a new password. It works once and expires in 5 minutes.',
    '',
    'Security warning: if you did not request this reset, ignore this',
    'email — your password has not been changed. Never share this code',
    'with anyone; RollSync staff will never ask for it.',
    '',
    '— RollSync (Govt. Graduate College Samanabad, Faisalabad)',
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#10233f">',
    `<div style="text-align:center"><img src="${LOGO_URL}" alt="RollSync" width="84" height="84" style="border-radius:16px" />`,
    '<h2 style="margin:12px 0 4px;color:#0a1f44">ROLLSYNC</h2>',
    '<p style="margin:0;color:#5b6b82">Smart University Attendance System</p></div>',
    `<p>Hello ${safeName},</p>`,
    '<p>Your password reset verification code is:</p>',
    `<p style="text-align:center;font-size:34px;font-weight:bold;letter-spacing:8px;color:#0a1f44;margin:18px 0">${escapeHtml(code)}</p>`,
    '<p>Enter this 6-digit OTP on the RollSync Forgot Password screen to set a new password. <b>It works once and expires in 5 minutes.</b></p>',
    '<p style="background:#fff4e5;border:1px solid #f0d9ae;border-radius:10px;padding:12px"><b>Security warning:</b> if you did not request this reset, ignore this email — your password has not been changed. Never share this code with anyone; RollSync staff will never ask for it.</p>',
    '<p style="color:#5b6b82">— RollSync (Govt. Graduate College Samanabad, Faisalabad)</p>',
    '</div>',
  ].join('');
  return { subject: RESET_SUBJECT, text, html };
}

/* Confirmation email after a successful reset (owner spec §9).
   Contains no password and no code. */
function passwordChangedEmail({ name }) {
  const safeName = escapeHtml(name || '');
  const text = [
    `Hello ${name || ''},`,
    '',
    'Your RollSync password was just changed using the Forgot Password',
    'email OTP verification. All existing sessions for your account',
    'have been signed out.',
    '',
    'If you did not make this change, contact the Super Admin / college',
    'office immediately so your account can be secured.',
    '',
    '— RollSync (Govt. Graduate College Samanabad, Faisalabad)',
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#10233f">',
    `<div style="text-align:center"><img src="${LOGO_URL}" alt="RollSync" width="84" height="84" style="border-radius:16px" />`,
    '<h2 style="margin:12px 0 4px;color:#0a1f44">ROLLSYNC</h2></div>',
    `<p>Hello ${safeName},</p>`,
    '<p>Your RollSync password was just changed using the Forgot Password email OTP verification. All existing sessions for your account have been signed out.</p>',
    '<p style="background:#ffecec;border:1px solid #f3c2c2;border-radius:10px;padding:12px"><b>If you did not make this change,</b> contact the Super Admin / college office immediately so your account can be secured.</p>',
    '<p style="color:#5b6b82">— RollSync (Govt. Graduate College Samanabad, Faisalabad)</p>',
    '</div>',
  ].join('');
  return { subject: CHANGED_SUBJECT, text, html };
}

/* Reset token: high-entropy random, so a fast SHA-256 hash is the
   right storage (same reasoning as MFA recovery codes). */
function generateResetToken() {
  return crypto.randomBytes(32).toString('hex');
}
function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}
function verifyResetToken(token, storedHash) {
  if (!token || !storedHash) return false;
  const presented = Buffer.from(hashResetToken(token), 'hex');
  const stored = Buffer.from(String(storedHash), 'hex');
  return stored.length === presented.length && crypto.timingSafeEqual(stored, presented);
}

module.exports = {
  RESET_OTP_TTL_MS, RESET_TOKEN_TTL_MS, RESET_RESEND_COOLDOWN_MS, RESET_MAX_ATTEMPTS,
  RESET_SUBJECT, CHANGED_SUBJECT,
  resetPasswordError, resetOtpEmail, passwordChangedEmail,
  generateResetToken, hashResetToken, verifyResetToken,
  generateOtp: mfa.generateOtp, hashOtp: mfa.hashOtp, verifyOtp: mfa.verifyOtp,
};
