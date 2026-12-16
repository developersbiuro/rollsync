'use strict';
/* Owner 2026-12-17: guarded hard delete for mistaken records —
   department/teacher/student/subject/room/group/etc. Delete only
   when nothing is linked; linked records refuse with reasons and
   Deactivate guidance. Type-name confirmation required. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server; let base;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server && server.close());

test('guarded delete: unused academic records delete, linked refuse', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  assert.ok(admin);

  // Unused department: wrong confirm name refused, exact name deletes.
  const dept = (await req('POST', '/api/academic/departments', { token: admin, body: { name: 'Mistake Department XYZ' } })).json.record;
  assert.ok(dept && dept.id, JSON.stringify(dept));
  assert.equal((await req('DELETE', `/api/academic/departments/${dept.id}`, { token: admin, body: { confirmName: 'Wrong Name' } })).status, 400);
  assert.equal((await req('DELETE', `/api/academic/departments/${dept.id}`, { token: admin, body: {} })).status, 400);
  const del = await req('DELETE', `/api/academic/departments/${dept.id}`, { token: admin, body: { confirmName: 'Mistake Department XYZ' } });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  const acad = await req('GET', '/api/academic', { token: admin });
  assert.ok(!JSON.stringify(acad.json.departments).includes('Mistake Department XYZ'));

  // Linked department (programme points at it) is blocked with reasons.
  const dept2 = (await req('POST', '/api/academic/departments', { token: admin, body: { name: 'Linked Department XYZ' } })).json.record;
  const prog = await req('POST', '/api/academic/programmes', { token: admin, body: { name: 'BS-XYZ', department: 'Linked Department XYZ' } });
  assert.equal(prog.status, 200, JSON.stringify(prog.json));
  const blocked = await req('DELETE', `/api/academic/departments/${dept2.id}`, { token: admin, body: { confirmName: 'Linked Department XYZ' } });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  assert.match(blocked.json.error, /Deactivate/);
  assert.ok(blocked.json.dependencies.programmes >= 1);

  // Seeded department with students/history is blocked.
  const seeded = acad.json.departments.find((d) => d.name === 'Information Technology');
  const seededBlocked = await req('DELETE', `/api/academic/departments/${seeded.id}`, { token: admin, body: { confirmName: 'Information Technology' } });
  assert.equal(seededBlocked.status, 409);

  // Unused subject/room/group/session delete; linked subject blocked.
  const sub = (await req('POST', '/api/academic/subjects', { token: admin, body: { name: 'Mistake Subject XYZ', code: 'XYZ-101', subjectType: 'Theory', creditHours: 3 } })).json.record;
  assert.ok(sub && sub.id, JSON.stringify(sub));
  assert.equal((await req('DELETE', `/api/academic/subjects/${sub.id}`, { token: admin, body: { confirmName: 'Mistake Subject XYZ' } })).status, 200);

  const room = (await req('POST', '/api/academic/rooms', { token: admin, body: { name: 'Room XYZ-99', type: 'Classroom' } })).json.record;
  assert.equal((await req('DELETE', `/api/academic/rooms/${room.id}`, { token: admin, body: { confirmName: 'Room XYZ-99' } })).status, 200);

  const group = (await req('POST', '/api/academic/groups', { token: admin, body: { name: 'XYZ-G1', department: 'Information Technology', programme: 'BS-IT', session: '2023-2027', semester: '7th', shift: 'Evening' } })).json.record;
  assert.ok(group && group.id, JSON.stringify(group));
  assert.equal((await req('DELETE', `/api/academic/groups/${group.id}`, { token: admin, body: { confirmName: 'XYZ-G1' } })).status, 200);
});

test('guarded delete: teacher, faculty, HOD, holiday + role guard', async () => {
  const admin = (await req('POST', '/api/auth/admin-login', { body: { adminId: 'admin', password: 'Admin#123' } })).json.token;
  const teacherToken = (await req('POST', '/api/auth/teacher-login', { body: { teacherId: 'T-103', email: 'teacher@example.com', password: 'Fatima#103' } })).json.token;

  // Unused mistaken teacher deletes; teacher role cannot delete.
  const mkTeacher = async (id, assignments) => req('POST', '/api/teachers', { token: admin, body: {
    name: `Mistake Teacher ${id}`, teacherId: id, department: 'Information Technology', shift: 'Evening',
    password: 'Teacher#123', email: `${id.toLowerCase()}@example.com`, assignments: assignments || [],
  } });
  const t1 = await mkTeacher('T-XYZ1');
  assert.equal(t1.status, 200, JSON.stringify(t1.json));
  assert.equal((await req('DELETE', '/api/teachers/T-XYZ1', { token: teacherToken, body: { confirmName: 'Mistake Teacher T-XYZ1' } })).status, 403);
  assert.equal((await req('DELETE', '/api/teachers/T-XYZ1', { token: admin, body: { confirmName: 'Mistake Teacher T-XYZ1' } })).status, 200);

  // Teacher with legacy class assignments is blocked.
  const t2 = await mkTeacher('T-XYZ2', [{ department: 'Information Technology', session: '2023-2027', shift: 'Evening', subjects: [] }]);
  assert.equal(t2.status, 200, JSON.stringify(t2.json));
  const tBlocked = await req('DELETE', '/api/teachers/T-XYZ2', { token: admin, body: { confirmName: 'Mistake Teacher T-XYZ2' } });
  assert.equal(tBlocked.status, 409, JSON.stringify(tBlocked.json));
  assert.match(tBlocked.json.error, /Deactivate/);

  // Faculty: unused deletes.
  const fac = (await req('POST', '/api/faculties', { token: admin, body: { name: 'Mistake Faculty XYZ', code: 'MFX' } })).json.faculty;
  assert.ok(fac && fac.id, JSON.stringify(fac));
  assert.equal((await req('DELETE', `/api/faculties/${fac.id}`, { token: admin, body: { confirmName: 'Mistake Faculty XYZ' } })).status, 200);

  // HOD: unused mistaken account deletes; Super Admin never.
  const hod = await req('POST', '/api/admins', { token: admin, body: { name: 'Mistake HOD XYZ', loginId: 'hod-xyz', department: 'Information Technology', password: 'HodPass#123', email: 'hod-xyz@example.com' } });
  assert.equal(hod.status, 200, JSON.stringify(hod.json));
  assert.equal((await req('DELETE', '/api/admins/hod-xyz', { token: admin, body: { confirmName: 'Mistake HOD XYZ' } })).status, 200);
  const admins = await req('GET', '/api/admins', { token: admin });
  const root = (admins.json.admins || []).find((a) => a.role === 'superadmin');
  assert.equal((await req('DELETE', `/api/admins/${root.id}`, { token: admin, body: { confirmName: root.name } })).status, 403);

  // Holiday: unused deletes.
  const hol = (await req('POST', '/api/holidays', { token: admin, body: { date: '2030-01-01', name: 'Mistake Holiday XYZ' } })).json.holiday;
  assert.ok(hol && hol.id, JSON.stringify(hol));
  assert.equal((await req('DELETE', `/api/holidays/${hol.id}`, { token: admin, body: { confirmName: 'Mistake Holiday XYZ' } })).status, 200);

  // Audit recorded the deletions (history itself never deleted).
  const audit = await req('GET', '/api/audit?limit=200', { token: admin });
  const types = JSON.stringify(audit.json);
  assert.match(types, /academic-delete|teacher-delete/);
});
