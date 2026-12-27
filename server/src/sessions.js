'use strict';

/**
 * Session store for RollSync — deliberately OUTSIDE the main store
 * document.
 *
 * Why: sessions used to live in a `sessions[]` array inside the single
 * whole store document that store.js persists. Every serverless
 * instance keeps its OWN in-memory copy of that document and saves the
 * WHOLE document back, so the document is last-writer-wins: an
 * instance that loaded its copy before a login holds a document
 * WITHOUT the new session, and any later whole-document save from that
 * instance (an ordinary debounced persist, a saveNow flush, even the
 * flush-before-reload inside the old auth middleware) overwrote Mongo
 * with the stale copy and DESTROYED the session in storage. The
 * client-visible symptom was the intermittent session bounce: parallel
 * dashboard calls flip-flopping between 200 and 401 "Not signed in"
 * until a 401 survived the client's retry and the session was dropped.
 *
 * Sessions therefore live in their OWN MongoDB collection (`sessions`,
 * one document per token: { _id: <sha256(token)>, actorId, role, name,
 * createdAt, expiresAt }), where each create/delete is a small,
 * independent, atomic write that no whole-document save can clobber.
 * Every session operation is awaited, so it is durable BEFORE the
 * response that depends on it is sent.
 *
 * In demo mode (no MONGO_URI) an in-memory Map provides identical
 * semantics for the single in-process instance. When MONGO_URI IS
 * set, memory is never a fallback (see setMongoExpected below): a
 * token written to one instance's private memory is stranded there,
 * which — combined with requests being served before store.init()
 * had finished — was the definitive production login bounce. The
 * request gate in index.js (every request awaits store.ready) plus
 * the no-fallback rule below remove both halves of that failure.
 *
 * Legacy note: older main documents may still carry a `sessions[]`
 * array. It is ignored (store.migrate strips it); those tokens are
 * simply invalidated and their owners log in once more.
 */

const crypto = require('crypto');

/* Tokens are hashed at rest (security-complete): only
   sha256(token) is stored as the session id, so a database leak
   does not hand out live session tokens. The plaintext token is
   returned to the caller exactly once (at login) and presented by
   the client thereafter; every lookup hashes it first. Legacy
   sessions stored under the plaintext token still validate (one
   fallback lookup) and are migrated to the hashed id on first use,
   so nobody is logged out by the change. */
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (absolute, web)
const APP_SESSION_TTL_MS = 5 * 365 * 24 * 60 * 60 * 1000; // installed app: login rahe unless logout (owner 2026-12-27)

/* Student sessions additionally expire after 7 days WITHOUT ACTIVITY
   (DP-5): the session document's lastSeenAt is touched on use (at most
   once per TOUCH_AFTER_MS, so the common request path stays a single
   read), and a student token idle longer than the limit is refused
   and removed.
   Phase 9A (Final Audit §2): staff sessions (admin incl. HOD, and
   teacher) now have an idle timeout too — 12 hours without activity
   ends the session, however much of the 30-day absolute TTL remains.
   The touch throttle is per-role: staff activity is recorded at most
   once per STAFF_TOUCH_AFTER_MS, so an active staff session's
   lastSeenAt is never more than that stale — well inside the 12 h
   window, so active users are never cut off. */
const STUDENT_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const STAFF_IDLE_MS = 12 * 60 * 60 * 1000;
const TOUCH_AFTER_MS = 6 * 60 * 60 * 1000;
const STAFF_TOUCH_AFTER_MS = 30 * 60 * 1000;

/* ------------------------- memory backend -------------------------- */
/* sha256(token) -> stored session { token: <sha256(token)>, role, id,
   name, createdAt, expiresAt } (the API layer below hashes before
   calling the backend and restores the plaintext on the way out). */
const memory = new Map();

const memoryBackend = {
  async create(sess) { memory.set(sess.token, { ...sess }); },
  async get(token) {
    const s = memory.get(token);
    return s ? { ...s } : null;
  },
  async remove(token) { memory.delete(token); },
  async removeForUser(role, actorId, exceptToken) {
    for (const [token, s] of memory) {
      if (s.role === role && s.id === actorId && token !== exceptToken) memory.delete(token);
    }
  },
  async touch(token, lastSeenAt) {
    const s = memory.get(token);
    if (s) memory.set(token, { ...s, lastSeenAt });
  },
  async update(token, fields) {
    const s = memory.get(token);
    if (s) memory.set(token, { ...s, ...fields });
  },
  async listForUser(role, actorId) {
    return [...memory.entries()].filter(([, x]) => x.role === role && x.id === actorId)
      .map(([token, x]) => ({ token, role: x.role, id: x.id, name: x.name, client: x.client || 'web', createdAt: x.createdAt, lastSeenAt: x.lastSeenAt || x.createdAt, expiresAt: x.expiresAt }));
  },
  async clear() { memory.clear(); },
  async prune(nowMs) {
    for (const [token, s] of memory) {
      if (new Date(s.expiresAt).getTime() <= nowMs) memory.delete(token);
    }
  },
};

/* -------------------------- mongo backend -------------------------- */
/* Bound by store.init() once mongoose is connected. Documents:
   { _id: <sha256(token)>, actorId, role, name, createdAt: Date,
   expiresAt: Date } in the `sessions` collection. */
let SessionModel = null;

function bindMongo(mongoose) {
  if (SessionModel) return;
  const schema = new mongoose.Schema({
    _id: { type: String }, // sha256(token) — never the token itself
    actorId: { type: String, index: true },
    role: String,
    name: String,
    client: String,
    createdAt: Date,
    lastSeenAt: Date,
    expiresAt: Date,
  }, { collection: 'sessions' });
  // Backstop cleanup: Mongo itself deletes expired session documents.
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  SessionModel = mongoose.models.RollSyncSession || mongoose.model('RollSyncSession', schema);
}

const mongoBackend = {
  async create(sess) {
    await SessionModel.create({
      _id: sess.token,
      actorId: sess.id,
      role: sess.role,
      name: sess.name,
      client: sess.client || 'web',
      createdAt: new Date(sess.createdAt),
      lastSeenAt: new Date(sess.lastSeenAt || sess.createdAt),
      expiresAt: new Date(sess.expiresAt),
    });
  },
  async get(token) {
    const d = await SessionModel.findById(token).lean();
    if (!d) return null;
    return {
      token: d._id,
      role: d.role,
      id: d.actorId,
      name: d.name,
      client: d.client || 'web',
      createdAt: new Date(d.createdAt).toISOString(),
      lastSeenAt: new Date(d.lastSeenAt || d.createdAt).toISOString(),
      expiresAt: new Date(d.expiresAt).toISOString(),
    };
  },
  async remove(token) { await SessionModel.deleteOne({ _id: token }); },
  async removeForUser(role, actorId, exceptToken) {
    const filter = { role, actorId };
    if (exceptToken) filter._id = { $ne: exceptToken };
    await SessionModel.deleteMany(filter);
  },
  async touch(token, lastSeenAt) {
    await SessionModel.updateOne({ _id: token }, { $set: { lastSeenAt: new Date(lastSeenAt) } });
  },
  async update(token, fields) {
    const set = { ...fields };
    if (set.expiresAt) set.expiresAt = new Date(set.expiresAt);
    if (set.lastSeenAt) set.lastSeenAt = new Date(set.lastSeenAt);
    await SessionModel.updateOne({ _id: token }, { $set: set });
  },
  async listForUser(role, actorId) {
    const docs = await SessionModel.find({ role, actorId }).lean();
    return docs.map((d) => ({ token: d._id, role: d.role, id: d.actorId, name: d.name, client: d.client || 'web',
      createdAt: new Date(d.createdAt).toISOString(),
      lastSeenAt: new Date(d.lastSeenAt || d.createdAt).toISOString(),
      expiresAt: new Date(d.expiresAt).toISOString() }));
  },
  async clear() { await SessionModel.deleteMany({}); },
  async prune(nowMs) { await SessionModel.deleteMany({ expiresAt: { $lte: new Date(nowMs) } }); },
};

/* ------------------------- backend plumbing ------------------------ */
/* Default: Mongo once bound, memory otherwise. Tests may inject a fake
   backend with snapshot semantics via _setBackendForTest. */
let testBackend = null;
let mongoExpected = false;
const backend = () => testBackend || (SessionModel ? mongoBackend : memoryBackend);

/* Called by store.init() as soon as it sees MONGO_URI. Once Mongo is
   expected, the memory Map is NEVER a silent fallback: a token written
   there would live only in this serverless instance's private memory
   and be stranded the moment init completed or another instance
   handled the next request (the production login-bounce root cause).
   In that mode an unbound/failed Mongo backend is an ERROR, surfaced
   to the caller — requireAuth turns it into a 503 and the login
   handlers into a 500 — never a memory write and never a 401. Only in
   true demo mode (no MONGO_URI) does a failure fall back to memory,
   matching the store layer's non-rejecting style. */
function setMongoExpected(value) {
  mongoExpected = !!value;
}

async function run(op, ...args) {
  if (!testBackend && mongoExpected && !SessionModel) {
    throw new Error('Mongo session store is not bound yet — refusing to use in-memory sessions when MONGO_URI is set.');
  }
  const b = backend();
  try {
    return await b[op](...args);
  } catch (err) {
    if (mongoExpected) throw err;
    console.warn(`[RollSync] session ${op} failed (${err.message}) — falling back to in-memory sessions.`);
    if (b !== memoryBackend) return memoryBackend[op](...args);
    return null;
  }
}

/* ------------------------------ API -------------------------------- */

/* Issue a new session for an actor and persist it BEFORE returning —
   callers await this, so by the time a login response is sent the
   token is durable in the sessions collection and any instance can
   validate it. Returns the canonical session object. */
async function create({ role, id, name, client }) {
  const now = Date.now();
  const isApp = client === 'app';
  const sess = {
    token: crypto.randomBytes(32).toString('hex'),
    role, id, name, client: isApp ? 'app' : 'web',
    createdAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (isApp ? APP_SESSION_TTL_MS : SESSION_TTL_MS)).toISOString(),
  };
  /* Only the hash reaches storage. */
  await run('create', { ...sess, token: hashToken(sess.token) });
  // Opportunistic cleanup of expired sessions (not awaited). A prune
  // failure must not fail the login that just succeeded — but it is
  // logged, and the catch keeps the floating promise from becoming an
  // unhandled rejection when Mongo is expected (where run() throws).
  run('prune', now).catch((err) => console.warn(`[RollSync] session prune failed (${err.message}).`));
  return sess;
}

/* Validate a token with a direct read of the sessions store (in
   production: a direct read of the sessions collection — deliberately
   NOT the in-memory main document, whose copy may be arbitrarily
   stale). Returns the canonical session, or null when the token is
   unknown or expired (expired sessions are removed lazily). */
async function get(token, opts = {}) {
  if (!token || typeof token !== 'string') return null;
  const hashed = hashToken(token);
  const storedKey = hashed;
  /* A8 (Critical): NO legacy plaintext-token fallback. A session stored
     under its plaintext token (pre-hashing era) is NOT accepted — a
     leaked database row must never be a usable credential. Holders of
     such ancient sessions simply log in once more. */
  let sess = await run('get', hashed);
  if (!sess) return null;
  sess = { ...sess, token };
  /* Installed-app session (owner 2026-12-27 "login rahe unless
     logout"): no idle expiry, long absolute TTL. Existing app
     sessions issued before this rule are upgraded in place on
     first app request, so nobody must log in again to get it.
     Logout / password change / deactivation still revoke. */
  if (opts.appClient && sess.client !== 'app') {
    sess.client = 'app';
    sess.expiresAt = new Date(Date.now() + APP_SESSION_TTL_MS).toISOString();
    try { await run('update', storedKey, { client: 'app', expiresAt: sess.expiresAt }); } catch { /* best-effort */ }
  }
  if (new Date(sess.expiresAt).getTime() <= Date.now()) {
    await run('remove', storedKey);
    return null;
  }
  /* Idle timeouts: student 7 days (DP-5), staff 12 hours (Phase 9A).
     A session unused longer than its role's limit is over, however
     much absolute TTL remains. Activity is recorded via a best-effort
     touch, throttled per role so the common path stays one read;
     backends without touch (test fakes) simply skip it. */
  const idleLimit = sess.client === 'app' ? null
    : sess.role === 'student' ? STUDENT_IDLE_MS
    : (sess.role === 'admin' || sess.role === 'teacher') ? STAFF_IDLE_MS : null;
  if (idleLimit) {
    const touchAfter = sess.role === 'student' ? TOUCH_AFTER_MS : STAFF_TOUCH_AFTER_MS;
    const now = Date.now();
    const last = new Date(sess.lastSeenAt || sess.createdAt).getTime();
    if (now - last > idleLimit) {
      await run('remove', storedKey);
      return null;
    }
    if (now - last > touchAfter) {
      sess.lastSeenAt = new Date(now).toISOString();
      const b = backend();
      if (typeof b.touch === 'function') {
        try { await run('touch', storedKey, sess.lastSeenAt); } catch { /* best-effort */ }
      }
    }
  }
  return sess;
}

/* Remove by presented (plaintext) token: storage holds only its hash. */
async function remove(token) {
  if (!token || typeof token !== 'string') return;
  await run('remove', hashToken(token));
}
/* exceptToken is the caller's presented token; storage holds its
   hash (the caller's session was migrated on the get() that
   authenticated this request), so the exception is the hash. */
const removeForUser = (role, actorId, exceptToken) =>
  run('removeForUser', role, actorId, exceptToken ? hashToken(exceptToken) : null);
const clear = () => run('clear');
/* Active sessions for one actor (Security page). Stored token ids
   are hashes; callers must never return them to clients. */
const listForUser = (role, actorId) => run('listForUser', role, actorId);

module.exports = {
  SESSION_TTL_MS,
  APP_SESSION_TTL_MS,
  STUDENT_IDLE_MS,
  STAFF_IDLE_MS,
  bindMongo,
  setMongoExpected,
  create,
  get,
  remove,
  removeForUser,
  listForUser,
  clear,
  /* Test seam: inject a fake sessions backend (deep-clone snapshot
     semantics) or restore the default with null. Production code never
     calls this. */
  _setBackendForTest: (b) => { testBackend = b || null; },
  _memorySizeForTest: () => memory.size,
  _hashTokenForTest: hashToken,
};
