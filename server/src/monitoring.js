'use strict';

/* Phase C (item 14): lightweight error monitoring / logging hooks.
   No new dependency and no external account required:
   - every server error is logged as ONE structured JSON line
     (Vercel captures stdout/stderr, so this is searchable in the
     Vercel logs without any paid service);
   - if ERROR_WEBHOOK_URL is set in the environment, the same
     redacted event is POSTed there fire-and-forget (works with a
     generic webhook receiver; unset = disabled, the default);
   - in-memory counters (per serverless instance) feed /api/health
     and the Admin System Health card. They reset on cold start —
     labelled as such, never presented as durable metrics.
   Redaction rule: method, path (no query string), status, error
   name/message and a timestamp only. Never bodies, headers,
   tokens, OTPs or personal data. */

const startedAt = new Date().toISOString();
const counters = {
  requests: 0,
  errors5xx: 0,
  clientErrors4xx: 0,
  lastErrorAt: null,
  lastError: null, // { at, method, path, status, message } — redacted
};

function webhookConfigured() {
  return /^https:\/\//.test(String(process.env.ERROR_WEBHOOK_URL || '').trim());
}

function redactPath(req) {
  const raw = String((req && (req.originalUrl || req.url)) || '');
  return raw.split('?')[0].slice(0, 200) || '/';
}

function reportError(err, req, status = 500) {
  const event = {
    level: 'error',
    app: 'RollSync',
    at: new Date().toISOString(),
    method: (req && req.method) || null,
    path: redactPath(req),
    status,
    errorName: (err && err.name) || 'Error',
    /* Scrub anything credential-shaped out of the message itself. */
    message: String((err && err.message) || err || 'unknown error')
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\b(token|password|otp|secret|api[_-]?key)=\S+/gi, '$1=[redacted]')
      .slice(0, 300),
  };
  counters.errors5xx += 1;
  counters.lastErrorAt = event.at;
  counters.lastError = { at: event.at, method: event.method, path: event.path, status, message: event.message };
  try { console.error(JSON.stringify(event)); } catch { /* logging must never break a request */ }
  if (webhookConfigured()) {
    /* Fire-and-forget with a short timeout; a dead webhook must
       never slow or fail the user request. */
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      fetch(String(process.env.ERROR_WEBHOOK_URL).trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        signal: ctrl.signal,
      }).catch(() => {}).finally(() => clearTimeout(timer));
    } catch { /* ignore */ }
  }
  return event;
}

/* Express middleware: count requests and 4xx/5xx responses. */
function middleware(req, res, next) {
  counters.requests += 1;
  res.on('finish', () => {
    if (res.statusCode >= 500) {
      /* reportError already counted errors that reached the error
         tail; count any other 5xx here without double-counting by
         only tracking responses the tail did not flag. */
      if (!res.locals.__errorReported) counters.errors5xx += 1;
    } else if (res.statusCode >= 400) {
      counters.clientErrors4xx += 1;
    }
  });
  next();
}

function status() {
  return {
    startedAt,
    uptimeSec: Math.max(0, Math.round((Date.now() - Date.parse(startedAt)) / 1000)),
    requests: counters.requests,
    errors5xx: counters.errors5xx,
    clientErrors4xx: counters.clientErrors4xx,
    lastErrorAt: counters.lastErrorAt,
    lastError: counters.lastError,
    webhookConfigured: webhookConfigured(),
    countersNote: 'Per-instance counters; they reset when the serverless instance recycles. Durable history is in the Vercel logs (structured JSON error lines).',
  };
}

module.exports = { middleware, reportError, status, webhookConfigured, _counters: counters };
