'use strict';
/* Dynamic QR attendance: rotating signed classroom token (10s, owner 2026-12-17),
   one session per lecture ever, student self-scan with scope /
   expiry / duplicate / concurrency rules, late policy setting,
   admin monitoring, flag default ON (explicit 'false' disables).
   Demo seed: T-101 assigned IT scopes; ST-1..ST-4 IT 2023-2027
   Evening, ST-5/ST-6 same session Morning, ST-7 CS (outside). */
delete process.env.MONGO_URI;
delete process.env.DYNAMIC_QR_ATTENDANCE_ENABLED;
process.env.DYNAMIC_QR_SECRET = 'dynamic-qr-test-secret';
const crypto = require('crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
const EVENING = { department: 'Information Technology', session: '2023-2027', shift: 'Evening' };
const MORNING = { department: 'Information Technology', session: '2023-2027', shift: 'Morning' };
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const studentLogin = async (roll, gc) => (await req('POST', '/api/auth/student-login', { body: { collegeRoll: roll, password: gc } })).json.token;
/* Craft a correctly-signed token for an arbitrary window (expiry /
   future / ended-session cases) using the test secret. */
function craftToken(sessionId, window) {
  const payload = Buffer.from(JSON.stringify({ sessionId, window })).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.DYNAMIC_QR_SECRET).update(payload).digest('base64url');
  return `DQ1.${payload}.${sig}`;
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { delete process.env.DYNAMIC_QR_ATTENDANCE_ENABLED; delete process.env.DYNAMIC_QR_SECRET; server && server.close(); });

test('dynamic QR: session, rotating token, scan rules, monitoring', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const teacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-101', password: 'Ayesha#101' } })).json.token;
  const otherTeacher = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-102', password: 'Bilal#102' } })).json.token;
  const st1 = await studentLogin('232838', '113536');
  const st2 = await studentLogin('232839', '113537');
  const st3 = await studentLogin('232840', '113538');
  const st5 = await studentLogin('232842', '113540');
  const outsider = await studentLogin('232844', '113542'); // ST-7, CS Morning
  assert.ok(admin && teacher && otherTeacher && st1 && st2 && st3 && st5 && outsider);

  // Flag ON by default; config exposed.
  const cfg = await req('GET', '/api/dynamic-qr/status', { token: st1 });
  assert.equal(cfg.json.dynamicQrEnabled, true);
  assert.equal(cfg.json.refreshSeconds, 10);

  // Unauthenticated + non-student scans rejected.
  assert.equal((await req('POST', '/api/dynamic-qr/scan', { body: { token: 'x' } })).status, 401);
  assert.equal((await req('POST', '/api/dynamic-qr/scan', { token: teacher, body: { token: 'x' } })).status, 403);
  assert.equal((await req('POST', '/api/dynamic-qr/scan', { token: admin, body: { token: 'x' } })).status, 403);

  // Instant Open lecture A (existing flow) for T-101, Evening.
  const mark = await req('POST', '/api/attendance/mark', { token: admin, body: { ...EVENING, subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: 'ST-4', status: 'Present' } });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  const lectureA = mark.json.lecture.id;

  // Teacher cannot start another teacher's lecture; owner can.
  assert.equal((await req('POST', '/api/dynamic-qr/sessions', { token: otherTeacher, body: { lectureId: lectureA } })).status, 403);
  assert.equal((await req('POST', '/api/dynamic-qr/sessions', { token: st1, body: { lectureId: lectureA } })).status, 403);
  const start = await req('POST', '/api/dynamic-qr/sessions', { token: teacher, body: { lectureId: lectureA } });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const sessionA = start.json.session.id;
  assert.equal(start.json.session.status, 'Active');
  assert.equal(start.json.session.lectureId, lectureA);
  // Duplicate start returns the SAME session (one per lecture).
  const dupStart = await req('POST', '/api/dynamic-qr/sessions', { token: admin, body: { lectureId: lectureA } });
  assert.equal(dupStart.json.session.id, sessionA);
  assert.equal(dupStart.json.alreadyActive, true);

  // Rotating token: window math, expiry, countdown; owner/admin only.
  const tok = await req('GET', `/api/dynamic-qr/sessions/${sessionA}/token`, { token: teacher });
  assert.equal(tok.status, 200, JSON.stringify(tok.json));
  const payload = JSON.parse(Buffer.from(tok.json.token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(payload.sessionId, sessionA);
  /* Owner 2026-12-20: QR synced with lecture+date+teacher. */
  assert.equal(payload.lectureId, lectureA);
  assert.equal(payload.date, tok.json.date);
  assert.equal(payload.teacherId, 'T-101');
  assert.ok(tok.json.day && tok.json.subject, 'token response carries subject/day for the QR modal');
  assert.equal(payload.window, Math.floor(Date.parse(tok.json.serverNow) / 10000));
  const ttlMs = Date.parse(tok.json.expiresAt) - Date.parse(tok.json.serverNow);
  assert.ok(ttlMs > 0 && ttlMs <= 10000, `ttl ${ttlMs}`);
  assert.ok(tok.json.countdownSeconds >= 1 && tok.json.countdownSeconds <= 10);
  assert.equal((await req('GET', `/api/dynamic-qr/sessions/${sessionA}/token`, { token: otherTeacher })).status, 403);
  assert.equal((await req('GET', `/api/dynamic-qr/sessions/${sessionA}/token`, { token: st1 })).status, 403);
  const tokenA = tok.json.token;
  const curWindow = payload.window;

  // Invalid / tampered / expired / future tokens rejected.
  const bad = await req('POST', '/api/dynamic-qr/scan', { token: st1, body: { token: 'not-a-token' } });
  assert.equal(bad.status, 400); assert.equal(bad.json.code, 'INVALID_TOKEN');
  const tampered = tokenA.slice(0, -2) + (tokenA.endsWith('AA') ? 'BB' : 'AA');
  assert.equal((await req('POST', '/api/dynamic-qr/scan', { token: st1, body: { token: tampered } })).status, 400);
  const expired = await req('POST', '/api/dynamic-qr/scan', { token: st1, body: { token: craftToken(sessionA, curWindow - 5) } });
  assert.equal(expired.status, 410); assert.equal(expired.json.code, 'TOKEN_EXPIRED');
  assert.equal((await req('POST', '/api/dynamic-qr/scan', { token: st1, body: { token: craftToken(sessionA, curWindow + 2) } })).status, 400);

  // Outside-scope student rejected with the valid token.
  const out = await req('POST', '/api/dynamic-qr/scan', { token: outsider, body: { token: tokenA } });
  assert.equal(out.status, 403); assert.equal(out.json.code, 'NOT_IN_CLASS');

  // Valid scan marks once, with source + subject/date/status/time.
  const scan1 = await req('POST', '/api/dynamic-qr/scan', { token: st1, body: { token: tokenA } });
  assert.equal(scan1.status, 200, JSON.stringify(scan1.json));
  assert.equal(scan1.json.marked, true);
  assert.equal(scan1.json.status, 'Present');
  assert.equal(scan1.json.subject, 'Programming Fundamentals');
  assert.equal(scan1.json.date, start.json.session.date);
  assert.ok(scan1.json.time);
  assert.equal(scan1.json.record.source, 'Dynamic QR');
  assert.equal(scan1.json.record.attendanceSource, 'Dynamic QR');
  assert.equal(scan1.json.record.method, 'Dynamic QR');

  // Duplicate scan: already-marked, no second record.
  const dup = await req('POST', '/api/dynamic-qr/scan', { token: st1, body: { token: tokenA } });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.alreadyMarked, true);
  assert.equal(dup.json.record.id, scan1.json.record.id);

  // Concurrent duplicate scans converge on ONE record.
  const [c1, c2] = await Promise.all([
    req('POST', '/api/dynamic-qr/scan', { token: st2, body: { token: tokenA } }),
    req('POST', '/api/dynamic-qr/scan', { token: st2, body: { token: tokenA } }),
  ]);
  assert.equal(c1.status, 200); assert.equal(c2.status, 200);
  assert.equal([c1, c2].filter((r) => r.json.marked).length, 1);
  assert.equal([c1, c2].filter((r) => r.json.alreadyMarked).length, 1);
  assert.equal(c1.json.record.id, c2.json.record.id);

  // Live status: ST-4 manual + ST-1 + ST-2 present, ST-3 remaining.
  const status = await req('GET', `/api/dynamic-qr/sessions/${sessionA}/status`, { token: teacher });
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.counts.present, 3);
  assert.equal(status.json.counts.remaining, 1);
  assert.equal(status.json.counts.total, 4);
  assert.ok(status.json.warnings.duplicates >= 2);
  assert.ok(status.json.warnings.invalid >= 2); // expired + outside-scope
  assert.ok(status.json.recentScans.length >= 3);
  assert.equal((await req('GET', `/api/dynamic-qr/sessions/${sessionA}/status`, { token: otherTeacher })).status, 403);

  // Separate lecture -> separate session; its token cannot mark A.
  const markB = await req('POST', '/api/attendance/mark', { token: admin, body: { ...MORNING, subject: 'Programming Fundamentals', teacherId: 'T-101', studentId: 'ST-6', status: 'Present' } });
  const lectureB = markB.json.lecture.id;
  assert.notEqual(lectureB, lectureA);
  const startB = await req('POST', '/api/dynamic-qr/sessions', { token: teacher, body: { lectureId: lectureB } });
  const sessionB = startB.json.session.id;
  assert.notEqual(sessionB, sessionA);
  const tokenB = (await req('GET', `/api/dynamic-qr/sessions/${sessionB}/token`, { token: teacher })).json.token;
  const cross = await req('POST', '/api/dynamic-qr/scan', { token: st3, body: { token: tokenB } });
  assert.equal(cross.status, 403); assert.equal(cross.json.code, 'NOT_IN_CLASS');

  // Late policy setting: 0 minutes -> next scan is Late; null disables.
  assert.equal((await req('POST', '/api/settings', { token: teacher, body: { lateAfterMinutes: 0 } })).status, 403);
  assert.equal((await req('POST', '/api/settings', { token: admin, body: { lateAfterMinutes: 999 } })).status, 400);
  const setLate = await req('POST', '/api/settings', { token: admin, body: { lateAfterMinutes: 0 } });
  assert.equal(setLate.json.lateAfterMinutes, 0);
  const scanLate = await req('POST', '/api/dynamic-qr/scan', { token: st5, body: { token: tokenB } });
  assert.equal(scanLate.status, 200, JSON.stringify(scanLate.json));
  assert.equal(scanLate.json.status, 'Late');
  const unsetLate = await req('POST', '/api/settings', { token: admin, body: { lateAfterMinutes: null } });
  assert.equal(unsetLate.json.lateAfterMinutes, null);

  // End session A: tokens die, restart refused (never reused).
  assert.equal((await req('POST', `/api/dynamic-qr/sessions/${sessionA}/end`, { token: otherTeacher, body: {} })).status, 403);
  const end = await req('POST', `/api/dynamic-qr/sessions/${sessionA}/end`, { token: teacher, body: {} });
  assert.equal(end.json.session.status, 'Ended');
  const afterEnd = await req('POST', '/api/dynamic-qr/scan', { token: st3, body: { token: craftToken(sessionA, Math.floor(Date.now() / 10000)) } });
  assert.equal(afterEnd.status, 409); assert.equal(afterEnd.json.code, 'SESSION_ENDED');
  assert.equal((await req('GET', `/api/dynamic-qr/sessions/${sessionA}/token`, { token: teacher })).status, 409);
  const restart = await req('POST', '/api/dynamic-qr/sessions', { token: teacher, body: { lectureId: lectureA } });
  assert.equal(restart.status, 409); assert.equal(restart.json.code, 'SESSION_ENDED');

  // Admin monitoring list + filters + failed-scan stats.
  assert.equal((await req('GET', '/api/dynamic-qr/sessions', { token: teacher })).status, 403);
  const list = await req('GET', `/api/dynamic-qr/sessions?date=${start.json.session.date}&teacherId=T-101&status=Ended`, { token: admin });
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.ok(list.json.sessions.some((s) => s.id === sessionA && s.stats.invalid >= 2 && s.stats.duplicates >= 2));
  assert.ok(!list.json.sessions.some((s) => s.id === sessionB));

  // Invalid attempts audited, token never in the audit log.
  const audit = await req('GET', '/api/audit?type=dynamic-qr-scan-rejected&limit=100', { token: admin });
  assert.ok(audit.json.audit.length >= 3);
  assert.ok(!JSON.stringify(audit.json).includes(tokenA));

  // Owner rule: teacher Open = live now, ANY date. A future-dated
  // lecture opened early gets a QR session and student scan marks.
  const futureStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' })
    .format(new Date(Date.now() + 4 * 86400000));
  const mk = await req('POST', '/api/lectures/makeup', { token: admin, body: {
    ...EVENING, subject: 'Programming Fundamentals', teacherId: 'T-101',
    date: futureStr, startTime: '14:20', endTime: '15:10', reason: 'QR future lecture test',
  } });
  assert.equal(mk.status, 200, JSON.stringify(mk.json));
  const futureLecture = mk.json.lecture.id;
  assert.equal((await req('POST', `/api/lectures/${futureLecture}/open`, { token: teacher, body: {} })).status, 200);
  const startF = await req('POST', '/api/dynamic-qr/sessions', { token: teacher, body: { lectureId: futureLecture } });
  assert.equal(startF.status, 200, JSON.stringify(startF.json));
  const tokF = await req('GET', `/api/dynamic-qr/sessions/${startF.json.session.id}/token`, { token: teacher });
  assert.equal(tokF.json.refreshSeconds, 10);
  const scanF = await req('POST', '/api/dynamic-qr/scan', { token: st3, body: { token: tokF.json.token } });
  assert.equal(scanF.status, 200, JSON.stringify(scanF.json));
  assert.equal(scanF.json.marked, true);
  assert.equal(scanF.json.date, futureStr);

  // Flag explicitly OFF: status honest, endpoints 503.
  process.env.DYNAMIC_QR_ATTENDANCE_ENABLED = 'false';
  assert.equal((await req('GET', '/api/dynamic-qr/status', { token: admin })).json.dynamicQrEnabled, false);
  assert.equal((await req('POST', '/api/dynamic-qr/scan', { token: st3, body: { token: tokenB } })).status, 503);
  assert.equal((await req('POST', '/api/dynamic-qr/sessions', { token: teacher, body: { lectureId: lectureB } })).status, 503);
  delete process.env.DYNAMIC_QR_ATTENDANCE_ENABLED;
});
