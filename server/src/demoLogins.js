'use strict';

/**
 * Phase A security (item 1): ENABLE_DEMO_LOGINS flag.
 *
 * Owner decision (standing): the published demo logins stay public
 * for Mam's testing until Abdullah decides otherwise. This flag is
 * the prepared switch for that day — it changes NOTHING by default:
 *
 *   ENABLE_DEMO_LOGINS unset / any other value -> demo logins work
 *   exactly as today.
 *   ENABLE_DEMO_LOGINS=false  (or =0)          -> the seeded demo
 *   credentials stop working.
 *
 * What "demo credential" means, precisely: a SEEDED identity still
 * using its SEEDED (published, weak) password. If the owner has
 * already rotated that account's password, the account is a real
 * account and keeps working with the flag off — flipping the flag
 * can never lock the owner out of a rotated Super Admin account.
 * The seeded identities/passwords below are the ones already
 * published on the login screen / in the seed; listing them here
 * exposes nothing new.
 *
 * The env var is read on EVERY call (not cached at load) so the
 * switch takes effect on redeploy/restart and tests can toggle it.
 */

const { verifyPassword } = require('./passwords');

function demoLoginsEnabled(env = process.env) {
  const v = String((env && env.ENABLE_DEMO_LOGINS) ?? '').trim().toLowerCase();
  return v !== 'false' && v !== '0';
}

/* Seeded demo identities and their published seed passwords.
   Students: seeded rolls 232838..232845, password = GC Roll No.
   (the seed activates them with passwordHash = hash(gcRoll)). */
const DEMO_ADMIN = { loginId: 'admin', password: 'Admin#123' };
const DEMO_TEACHERS = {
  'T-101': 'Ayesha#101',
  'T-102': 'Bilal#102',
  'T-103': 'Fatima#103',
};
const DEMO_STUDENT_ROLLS = new Set([
  '232838', '232839', '232840', '232841',
  '232842', '232843', '232844', '232845',
]);

/* The published demo password for an identity, or null when the
   identity is not a seeded demo identity. For students the demo
   password is the record's own GC Roll, so it needs the record. */
function demoPasswordFor(role, record) {
  if (!record) return null;
  if (role === 'admin') {
    return (record.loginId || record.id) === DEMO_ADMIN.loginId ? DEMO_ADMIN.password : null;
  }
  if (role === 'teacher') {
    return DEMO_TEACHERS[record.teacherId] || null;
  }
  if (role === 'student') {
    if (!DEMO_STUDENT_ROLLS.has(String(record.collegeRoll || ''))) return null;
    const gc = String(record.gcRoll || '').trim();
    return gc || null;
  }
  return null;
}

function isDemoIdentity(role, record) {
  return demoPasswordFor(role, record) !== null;
}

/* Login-time check: is this login attempt using the published demo
   credential? (Identity matches AND presented password is the seed
   password.) A rotated password is not a demo login. */
function isDemoCredentialAttempt(role, record, presentedPassword) {
  const demoPw = demoPasswordFor(role, record);
  return demoPw !== null && String(presentedPassword ?? '') === demoPw;
}

/* Session-time check: does this record STILL carry its seed
   password hash? Used by requireAuth so flipping the flag also
   ends sessions that were issued to a demo credential before the
   flip. scrypt verification is cached per stored-hash value, so
   the cost is paid once per password per process, not per request;
   a password change produces a new hash and re-evaluates. */
const stillDemoCache = new Map(); // `${role}:${id}:${hash}` -> boolean
function stillUsesDemoPassword(role, record) {
  const demoPw = demoPasswordFor(role, record);
  if (demoPw === null) return false;
  const hash = role === 'student' ? record.passwordHash : record.password;
  if (!hash) return false;
  const key = `${role}:${record.id || record.teacherId || record.collegeRoll}:${hash}`;
  if (!stillDemoCache.has(key)) {
    if (stillDemoCache.size > 500) stillDemoCache.clear();
    let verdict = false;
    try { verdict = verifyPassword(demoPw, hash); } catch { verdict = false; }
    stillDemoCache.set(key, verdict);
  }
  return stillDemoCache.get(key);
}

/* Convenience gate for the login handlers. Returns true when the
   attempt must be refused because demo logins are switched off. */
function demoLoginBlocked(role, record, presentedPassword, env = process.env) {
  return !demoLoginsEnabled(env) && isDemoCredentialAttempt(role, record, presentedPassword);
}

module.exports = {
  demoLoginsEnabled,
  demoPasswordFor,
  isDemoIdentity,
  isDemoCredentialAttempt,
  stillUsesDemoPassword,
  demoLoginBlocked,
  DEMO_STUDENT_ROLLS,
};
