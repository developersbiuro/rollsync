'use strict';

/* Student photo (owner 2026-12-12): OPTIONAL at registration; the
   student can upload/replace/remove his own photo from his portal;
   staff add/replace later. JPG/PNG magic-byte validation, 512 KB
   cap, photo bytes never ride list payloads. */

delete process.env.MONGO_URI;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');

let server; let base;
const SCOPE = { department: 'Information Technology', session: '2023-2027', shift: 'Evening', email: 'student@example.com' };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9])]).toString('base64');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 3)]).toString('base64');
const NOT_IMAGE = Buffer.from('hello, definitely not an image').toString('base64');

async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server && server.close());

test('student-photo: optional at registration, validation, own-portal upload, permissions', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  assert.ok(admin);

  // Registration WITHOUT photo works (optional).
  const noPhoto = await req('POST', '/api/students', {
    token: admin,
    body: { name: 'Photo Optional', collegeRoll: '910001', gcRoll: '910101', phone: '0300-0000011', email: 'student@example.com', ...SCOPE, program: 'BS-IT', semester: '5th' },
  });
  assert.equal(noPhoto.status, 200, JSON.stringify(noPhoto.json));
  assert.equal(noPhoto.json.student.hasPhoto, false);
  const sid = noPhoto.json.student.id;

  // Registration WITH a JPG photo works; bytes not in the response.
  const withPhoto = await req('POST', '/api/students', {
    token: admin,
    body: { name: 'Photo Present', collegeRoll: '910002', gcRoll: '910102', phone: '0300-0000012', email: 'student@example.com', ...SCOPE, program: 'BS-IT', semester: '5th', photo: { fileName: 'me.jpg', dataBase64: JPEG } },
  });
  assert.equal(withPhoto.status, 200, JSON.stringify(withPhoto.json));
  assert.equal(withPhoto.json.student.hasPhoto, true);
  assert.equal(withPhoto.json.student.photo, undefined);

  // Non-image content is refused by magic bytes, even named .jpg.
  const bad = await req('POST', '/api/students', {
    token: admin,
    body: { name: 'Photo Bad', collegeRoll: '910003', gcRoll: '910103', phone: '0300-0000013', email: 'student@example.com', ...SCOPE, program: 'BS-IT', semester: '5th', photo: { fileName: 'me.jpg', dataBase64: NOT_IMAGE } },
  });
  assert.equal(bad.status, 400);

  // Oversize photo refused (>512 KB).
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(600 * 1024, 1)]).toString('base64');
  const tooBig = await req('POST', `/api/students/${sid}/photo`, { token: admin, body: { photo: { fileName: 'big.jpg', dataBase64: big } } });
  assert.equal(tooBig.status, 400);

  // List payload carries the flag only, never photo bytes.
  const list = await req('GET', '/api/students', { token: admin });
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.json).includes(JPEG.slice(0, 60)), 'photo bytes leaked into list');

  // Student activates, uploads his OWN photo, replaces, removes.
  const act = await req('POST', '/api/auth/student-activate', { body: { collegeRoll: '910001', gcRoll: '910101', newPassword: 'Photo#123' } });
  assert.equal(act.status, 200, JSON.stringify(act.json));
  const stu = act.json.token;
  const up = await req('POST', `/api/students/${sid}/photo`, { token: stu, body: { photo: { fileName: 'mine.png', dataBase64: PNG } } });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.student.hasPhoto, true);
  const got = await req('GET', `/api/students/${sid}/photo`, { token: stu });
  assert.equal(got.status, 200);
  assert.ok(got.json.dataUrl.startsWith('data:image/png;base64,'));
  const gotAdmin = await req('GET', `/api/students/${sid}/photo`, { token: admin });
  assert.equal(gotAdmin.status, 200);

  // Another student cannot view or change it.
  const other = await req('POST', '/api/auth/student-login', { body: { collegeRoll: '232838', password: '113536' } });
  assert.equal(other.status, 200);
  assert.equal((await req('GET', `/api/students/${sid}/photo`, { token: other.json.token })).status, 403);
  assert.equal((await req('POST', `/api/students/${sid}/photo`, { token: other.json.token, body: { photo: { fileName: 'x.jpg', dataBase64: JPEG } } })).status, 403);
  assert.equal((await req('GET', `/api/students/${sid}/photo`)).status, 401);

  // Staff replace via edit (PUT) and student removes his own.
  const edit = await req('PUT', `/api/students/${sid}`, { token: admin, body: { photo: { fileName: 'staff.jpg', dataBase64: JPEG } } });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.student.hasPhoto, true);
  const rm = await req('DELETE', `/api/students/${sid}/photo`, { token: stu });
  assert.equal(rm.status, 200);
  assert.equal(rm.json.student.hasPhoto, false);
  assert.equal((await req('GET', `/api/students/${sid}/photo`, { token: admin })).status, 404);
});
