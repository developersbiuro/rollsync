'use strict';

/**
 * Phase A security (item 3): integration secrets at rest.
 *
 * The ZapClaw API key (and any future integration token) lives in
 * the settings document. Until now it was stored as plaintext in
 * MongoDB. This module encrypts it with AES-256-GCM under a key
 * supplied ONLY through the environment:
 *
 *   SETTINGS_ENCRYPTION_KEY = 32 bytes, as 64 hex chars or base64.
 *   Generate one with:  openssl rand -hex 32
 *   Store it in Vercel env vars — never in the repo, never in chat.
 *
 * Stored form:  enc:v1:<iv b64>:<authTag b64>:<ciphertext b64>
 * (random 12-byte IV per value; GCM tag verified on decrypt).
 *
 * Honest behaviour when the key is ABSENT (today's production):
 * nothing breaks and nothing silently pretends to be encrypted —
 * values keep working exactly as before (plaintext at rest, as
 * today) and `encryptionStatus()` reports 'not-configured' so the
 * System Health / settings view can say so plainly. The moment a
 * key is configured:
 *   - every NEW save through POST /api/settings is encrypted;
 *   - a legacy plaintext value is migrated to ciphertext on the
 *     next settings save (migrate-on-save, see index.js) and on
 *     first read-for-use it is decrypted transparently either way;
 *   - an encrypted value can never be read back without the key —
 *     losing the key means re-entering the integration token
 *     (documented in docs/SECURITY-PHASE-A.md).
 *
 * Env override: ZAPCLAW_API_KEY in the environment, when set, wins
 * over the stored value entirely (nothing secret in the database
 * at all). Same pattern can serve future integrations.
 *
 * The plaintext is NEVER returned by any API — settings views
 * expose only configured/encrypted booleans (unchanged rule).
 */

const crypto = require('crypto');

const PREFIX = 'enc:v1:';

function loadKey(env = process.env) {
  const raw = String((env && env.SETTINGS_ENCRYPTION_KEY) || '').trim();
  if (!raw) return null;
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) key = Buffer.from(raw, 'hex');
  else {
    try { key = Buffer.from(raw, 'base64'); } catch { key = null; }
  }
  if (!key || key.length !== 32) return 'invalid';
  return key;
}

function encryptionStatus(env = process.env) {
  const key = loadKey(env);
  if (key === null) return 'not-configured';
  if (key === 'invalid') return 'invalid-key';
  return 'configured';
}

const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);

/* Encrypt for storage. Returns the ciphertext string, or null when
   no usable key is configured (caller then stores as today and the
   status surface reports it honestly). Throws never. */
function encryptSecret(plaintext, env = process.env) {
  const key = loadKey(env);
  if (!key || key === 'invalid') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

/* Decrypt a stored value for USE (never for display).
   - plaintext legacy value  -> returned as-is (pre-encryption data)
   - enc:v1: value + key     -> plaintext
   - enc:v1: value, no/wrong key -> null (caller treats the
     integration as not configured; the failure is visible in the
     settings status, never a silent plaintext leak) */
function decryptSecret(stored, env = process.env) {
  if (!stored || typeof stored !== 'string') return null;
  if (!isEncrypted(stored)) return stored;
  const key = loadKey(env);
  if (!key || key === 'invalid') return null;
  try {
    const [, , ivB64, tagB64, ctB64] = stored.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/* Value to persist for a newly supplied secret: ciphertext when a
   key is configured, otherwise the plaintext (today's behaviour,
   honestly reported). */
function protectForStorage(plaintext, env = process.env) {
  return encryptSecret(plaintext, env) || String(plaintext);
}

/* Migrate-on-save: if a stored value is legacy plaintext and a key
   is now configured, return its ciphertext; otherwise return the
   value unchanged. Idempotent. */
function migrateStoredSecret(stored, env = process.env) {
  if (!stored || typeof stored !== 'string' || isEncrypted(stored)) return stored;
  return encryptSecret(stored, env) || stored;
}

/* Resolve the effective integration secret: env override first,
   then the stored (possibly encrypted) value decrypted for use. */
function resolveSecret({ envName, stored }, env = process.env) {
  const override = envName ? String((env && env[envName]) || '').trim() : '';
  if (override) return { value: override, source: 'env' };
  const value = decryptSecret(stored, env);
  if (value) return { value, source: isEncrypted(stored) ? 'stored-encrypted' : 'stored-plaintext' };
  return { value: null, source: stored ? 'stored-unreadable' : 'none' };
}

module.exports = {
  PREFIX,
  loadKey,
  encryptionStatus,
  isEncrypted,
  encryptSecret,
  decryptSecret,
  protectForStorage,
  migrateStoredSecret,
  resolveSecret,
};
