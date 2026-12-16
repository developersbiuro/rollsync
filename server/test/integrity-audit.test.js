'use strict';
/* Owner 2026-12-17: no duplication, graceful failure, every error
   carries its solution. Duplicate prevention + integrity audit. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body, raw } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: raw !== undefined ? raw : (body ? JSON.stringify(body) : undefined) });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('duplicates refused with clear next-step errors; integrity audit clean with solutions', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  assert.ok(admin);
  const scope = { department: 'Information Technology', session: '2023-2027', shift: 'Evening', program: 'BS-IT', semester: '7th' };

  const s1 = await req('POST', '/api/students', { token: admin, body: { name: 'Dup Check One', collegeRoll: '930001', phone: '0300-0000031', email: 'dup930001@example.com', ...scope } });
  assert.equal(s1.status, 200, JSON.stringify(s1.json));
  const dupRoll = await req('POST', '/api/students', { token: admin, body: { name: 'Dup Check Two', collegeRoll: '930001', phone: '0300-0000032', email: 'dup930002@example.com', ...scope } });
  assert.ok([400, 409].includes(dupRoll.status), JSON.stringify(dupRoll.json));
  assert.match(dupRoll.json.error, /already|duplicate|exists/i);
  const dupEmail = await req('POST', '/api/students', { token: admin, body: { name: 'Dup Check Three', collegeRoll: '930003', phone: '0300-0000033', email: 'dup930001@example.com', ...scope } });
  assert.ok([400, 409].includes(dupEmail.status), JSON.stringify(dupEmail.json));

  const sub = await req('POST', '/api/academic/subjects', { token: admin, body: { name: 'Dup Subject XYZ', code: 'DUP-101', subjectType: 'Theory', creditHours: 3 } });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  const dupName = await req('POST', '/api/academic/subjects', { token: admin, body: { name: 'dup subject xyz', code: 'DUP-102', subjectType: 'Theory', creditHours: 3 } });
  assert.equal(dupName.status, 409, JSON.stringify(dupName.json));
  const dupCode = await req('POST', '/api/academic/subjects', { token: admin, body: { name: 'Other Subject XYZ', code: 'dup-101', subjectType: 'Theory', creditHours: 3 } });
  assert.equal(dupCode.status, 409, JSON.stringify(dupCode.json));

  const tBody = { name: 'Dup Teacher XYZ', teacherId: 'T-DUP1', department: 'Information Technology', shift: 'Evening', password: 'Teacher#123', email: 'tdup1@example.com', assignments: [] };
  assert.equal((await req('POST', '/api/teachers', { token: admin, body: tBody })).status, 200);
  const dupTeacher = await req('POST', '/api/teachers', { token: admin, body: { ...tBody, email: 'tdup2@example.com' } });
  assert.ok([400, 409].includes(dupTeacher.status), JSON.stringify(dupTeacher.json));

  // Integrity audit: expanded checks, each with a solution.
  const integ = await req('GET', '/api/admin/integrity', { token: admin });
  assert.equal(integ.status, 200, JSON.stringify(integ.json));
  const names = integ.json.checks.map((c) => c.name).join(' | ');
  for (const needle of ['College Roll', 'subject names', 'subject codes', 'across all accounts', 'primary device', 'lecture identity']) {
    assert.match(names, new RegExp(needle, 'i'), `missing check: ${needle}`);
  }
  assert.ok(integ.json.checks.every((c) => typeof c.solution === 'string' && c.solution.length > 10), 'every check carries a solution');
  assert.equal(integ.json.ok, true, JSON.stringify(integ.json.checks.filter((c) => c.count > 0)));

  // Graceful failure: malformed JSON = friendly 400, server stays up.
  const bad = await req('POST', '/api/students', { token: admin, raw: '{not json' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /Refresh|try again/i);
  const health = await req('GET', '/api/health');
  assert.equal(health.status, 200);
});
