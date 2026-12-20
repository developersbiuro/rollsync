'use strict';

/**
 * Phase A security (item 2): browser cookie sessions + CSRF.
 *
 * Before: the browser kept the opaque session token in
 * localStorage and sent it as a Bearer header — any XSS could read
 * and exfiltrate a 30-day token.
 *
 * Now, by client kind:
 *   - Web browser (client sends `X-RollSync-Client: web`):
 *     login sets `rollsync_session` as an HttpOnly cookie
 *     (Secure on HTTPS, SameSite=Lax, Path=/) plus a readable
 *     `rollsync_csrf` double-submit cookie. The token is NOT in
 *     the JSON response and the browser never stores it. Session
 *     restore is GET /api/auth/me. Every cookie-authenticated
 *     MUTATING request must echo the CSRF cookie in the
 *     `X-CSRF-Token` header (constant-time compare) and, when an
 *     Origin header is present, it must be an allowed/same origin.
 *   - Installed apps (Android WebView UA `RollSyncApp/x.y.z`,
 *     desktop Electron UA `RollSyncDesktop/x.y.z`, or explicit
 *     `X-RollSync-Client: android|desktop|app`): unchanged —
 *     token in the JSON response, Bearer header thereafter.
 *     Bearer auth is not ambient, so CSRF does not apply.
 *   - Legacy header-less callers (backup script, curl, tests):
 *     unchanged — token in JSON + Bearer. They also receive the
 *     cookies, harmlessly. This keeps every existing integration
 *     working while the shipped web client moves to cookies.
 *
 * SameSite=Lax (not Strict): top-level navigation back into the
 * app (e.g. from a WhatsApp link) keeps the session; cross-site
 * POSTs do not carry the cookie, and the CSRF token + Origin
 * check cover the rest.
 */

const crypto = require('crypto');

const SESSION_COOKIE = 'rollsync_session';
const CSRF_COOKIE = 'rollsync_csrf';
const CSRF_HEADER = 'x-csrf-token';
const CLIENT_HEADER = 'x-rollsync-client';

function parseCookies(req) {
  const out = {};
  const raw = String((req && req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (!name) continue;
    try { out[name] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[name] = part.slice(i + 1).trim(); }
  }
  return out;
}

/* 'web' | 'app' | 'legacy' — see module header. */
function clientKind(req) {
  const declared = String((req && req.headers && req.headers[CLIENT_HEADER]) || '').trim().toLowerCase();
  if (declared === 'web' || declared === 'browser') return 'web';
  if (['android', 'desktop', 'app', 'ios'].includes(declared)) return 'app';
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  if (/RollSync(?:App|Desktop|Student|Teacher|Admin)\//.test(ua)) return 'app';
  return 'legacy';
}

function isHttps(req) {
  if (req && req.secure) return true;
  const proto = String((req && req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  return process.env.NODE_ENV === 'production';
}

function cookieAttrs(req, { httpOnly, maxAgeMs }) {
  const parts = ['Path=/', 'SameSite=Lax'];
  if (httpOnly) parts.push('HttpOnly');
  if (isHttps(req)) parts.push('Secure');
  if (Number.isFinite(maxAgeMs)) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`);
  return parts.join('; ');
}

function appendSetCookie(res, value) {
  const prev = res.getHeader ? res.getHeader('Set-Cookie') : null;
  const list = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
  list.push(value);
  res.setHeader('Set-Cookie', list);
}

/* Set session + CSRF cookies after a successful login (or any
   session re-issue). Returns the CSRF token so the login response
   can carry it for clients that prefer not to read the cookie. */
function setAuthCookies(req, res, token, ttlMs) {
  const csrf = crypto.randomBytes(32).toString('hex');
  appendSetCookie(res, `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieAttrs(req, { httpOnly: true, maxAgeMs: ttlMs })}`);
  appendSetCookie(res, `${CSRF_COOKIE}=${csrf}; ${cookieAttrs(req, { httpOnly: false, maxAgeMs: ttlMs })}`);
  return csrf;
}

/* Ensure a CSRF cookie exists (session restore via /api/auth/me
   when the readable cookie was cleared but the session cookie
   survived). Returns the current/new CSRF token. */
function ensureCsrfCookie(req, res, ttlMs) {
  const existing = parseCookies(req)[CSRF_COOKIE];
  if (existing) return existing;
  const csrf = crypto.randomBytes(32).toString('hex');
  appendSetCookie(res, `${CSRF_COOKIE}=${csrf}; ${cookieAttrs(req, { httpOnly: false, maxAgeMs: ttlMs })}`);
  return csrf;
}

function clearAuthCookies(req, res) {
  appendSetCookie(res, `${SESSION_COOKIE}=; ${cookieAttrs(req, { httpOnly: true, maxAgeMs: 0 })}`);
  appendSetCookie(res, `${CSRF_COOKIE}=; ${cookieAttrs(req, { httpOnly: false, maxAgeMs: 0 })}`);
}

const sessionCookieToken = (req) => parseCookies(req)[SESSION_COOKIE] || null;

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/* Origin gate: when a browser sends Origin it must be the app's
   own origin (allowed list) or the same host the request hit.
   Non-browser callers send no Origin and are unaffected. */
function originAllowed(req, allowedOrigins) {
  const origin = String((req && req.headers && req.headers.origin) || '').trim();
  if (!origin) return true;
  if ((allowedOrigins || []).includes(origin)) return true;
  try {
    const host = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim();
    if (host && new URL(origin).host === host) return true;
    if (process.env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) return true;
  } catch { return false; }
  return false;
}

/* CSRF verdict for a cookie-authenticated request. Safe methods
   pass; mutations need the double-submit header to match the
   cookie AND an allowed Origin (when present). */
function csrfOk(req, allowedOrigins) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (!originAllowed(req, allowedOrigins)) return false;
  const cookieToken = parseCookies(req)[CSRF_COOKIE];
  const headerToken = req && req.headers && req.headers[CSRF_HEADER];
  return timingSafeEqualStr(cookieToken, headerToken);
}

module.exports = {
  SESSION_COOKIE,
  CSRF_COOKIE,
  CSRF_HEADER,
  CLIENT_HEADER,
  parseCookies,
  clientKind,
  appKind,
  isHttps,
  setAuthCookies,
  ensureCsrfCookie,
  clearAuthCookies,
  sessionCookieToken,
  originAllowed,
  csrfOk,
};

/* Owner entrances (2026-12-17): which RollSync client is calling.
   'student' = Student APK, 'staff' = all-role APK, 'desktop',
   'web' = browser, 'legacy' = header-less API/test caller.
   UA wins (installed shells set it); explicit header next. */
function appKind(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  if (/RollSyncStudent\//.test(ua)) return 'student';
  if (/RollSyncTeacher\//.test(ua)) return 'teacher';
  if (/RollSyncAdmin\//.test(ua)) return 'admin';
  if (/RollSyncApp\//.test(ua)) return 'staff';
  if (/RollSyncDesktop\//.test(ua)) return 'desktop';
  const declared = String((req && req.headers && req.headers['x-rollsync-app']) || '').trim().toLowerCase();
  if (['student', 'staff', 'desktop', 'web', 'teacher', 'admin'].includes(declared)) return declared;
  const client = String((req && req.headers && req.headers[CLIENT_HEADER]) || '').trim().toLowerCase();
  if (client === 'web' || client === 'browser') return 'web';
  if (['android', 'desktop', 'app', 'ios'].includes(client)) return 'staff';
  return 'legacy';
}
