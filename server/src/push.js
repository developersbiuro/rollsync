'use strict';
const crypto = require('crypto');

/* Real mobile push via Firebase Cloud Messaging HTTP v1 — Node
   built-in crypto/fetch only (same pattern as MALAC). Service
   account JSON comes from FIREBASE_SERVICE_ACCOUNT_JSON env
   (raw or base64), set in Vercel by the owner; never in repo.
   Unconfigured = quiet no-op, in-app notifications still work. */

let cached = { token: null, expiresAt: 0 };
let warned = false;

function serviceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    if (!warned) { warned = true; console.warn('[RollSync] push disabled: FIREBASE_SERVICE_ACCOUNT_JSON not set'); }
    return null;
  }
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw.trim(), 'base64').toString('utf8');
    const sa = JSON.parse(text);
    if (!sa.project_id || !sa.client_email || !sa.private_key) throw new Error('missing fields');
    return sa;
  } catch (err) {
    console.error(`[RollSync] push disabled: service-account JSON invalid (${err.message})`);
    return null;
  }
}

const pushConfigured = () => !!serviceAccount();

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function accessToken(sa) {
  if (cached.token && Date.now() < cached.expiresAt - 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const jwt = `${unsigned}.${b64url(signer.sign(sa.private_key))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
  });
  if (!res.ok) throw new Error(`oauth token exchange failed (${res.status})`);
  const data = await res.json();
  cached = { token: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
  return cached.token;
}

/* tokens: array of FCM registration tokens. Returns {sent, dead}
   where dead lists tokens FCM says are unregistered/invalid. */
async function sendPush(tokens, { title, body, data } = {}) {
  const sa = serviceAccount();
  if (!sa) return { sent: 0, dead: [], skipped: 'unconfigured' };
  const list = [...new Set((tokens || []).filter(Boolean))];
  if (!list.length) return { sent: 0, dead: [], skipped: 'no_devices' };
  let auth;
  try { auth = await accessToken(sa); } catch (err) { return { sent: 0, dead: [], error: err.message }; }
  let sent = 0; const dead = [];
  for (const token of list) {
    try {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
        method: 'POST', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
          token,
          notification: { title, body },
          data: Object.fromEntries(Object.entries({ title, body, ...(data || {}) }).map(([k, v]) => [k, String(v ?? '')])),
          android: { priority: 'high', ttl: '86400s', notification: { channel_id: 'rollsync_alerts', visibility: 'PUBLIC', notification_priority: 'PRIORITY_HIGH', default_sound: true, default_vibrate_timings: true } },
        } }),
      });
      if (res.ok) { sent += 1; continue; }
      const text = await res.text().catch(() => '');
      if (/UNREGISTERED|INVALID_ARGUMENT|registration-token-not-registered/i.test(text)) dead.push(token);
      else { console.error(`[RollSync] fcm send failed (${res.status}): ${text.slice(0, 300)}`); return { sent, dead, error: `FCM ${res.status}` }; }
    } catch (err) { console.error(`[RollSync] push failed: ${err.message}`); }
  }
  return { sent, dead };
}

module.exports = { sendPush, pushConfigured };
