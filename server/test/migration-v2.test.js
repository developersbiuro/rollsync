'use strict';
/* Owner-approved DB migration 2026-12-16 + Student APK / staff /admin. */
const { test } = require('node:test');
const assert = require('node:assert');
const records = require('../src/records');

const base = { date: '2026-12-17', department: 'Information Technology', session: '2023-2027', shift: 'Evening', subject: 'Cloud Computing', teacherId: 'T-104', groupId: null };

test('lecture identity v2: same subject twice a day = two lectures', async () => {
  records._setBackendForTest(null);
  const db = { lectures: [], attendance: [], audit: [], offerings: [], teachingAssignments: [], teacherAttendance: [], leaveDocuments: [] };
  records.bindDocSource({ getDB: () => db, persist: () => {} });
  const a = await records.createLecture({ id: 'LEC-A', ...base, period: 7, startTime: '13:30', status: 'Scheduled' });
  const b = await records.createLecture({ id: 'LEC-B', ...base, period: 9, startTime: '15:10', status: 'Scheduled' });
  assert.equal(a.created, true); assert.equal(b.created, true);
  assert.notEqual(records.lectureKeyOf(a.lecture), records.lectureKeyOf(b.lecture));
  const dup = await records.createLecture({ id: 'LEC-C', ...base, period: 7, startTime: '13:30', status: 'Scheduled' });
  assert.equal(dup.created, false); assert.equal(dup.lecture.id, 'LEC-A');
  /* Legacy no-slot lookup finds a scheduled lecture (no instant dup). */
  const found = await records.findLectureByKey({ ...base });
  assert.ok(found && ['LEC-A', 'LEC-B'].includes(found.id));
  const exact = await records.findLectureByKey({ ...base, period: 9 });
  assert.equal(exact.id, 'LEC-B');
  /* Reschedule moves the slot key. */
  await records.updateLecture('LEC-B', { period: 10, startTime: '16:00' });
  assert.equal((await records.findLectureByKey({ ...base, period: 10 })).id, 'LEC-B');
  assert.equal(records.slotKeyOf({}), '');
  assert.equal(records.slotKeyOf({ startTime: '14:20' }), 'T14:20');
});

test('identity docs: normalized email, no password material', () => {
  const docs = records.buildIdentityDocs({
    students: [{ id: 'STU-1', collegeRoll: '232838', gcRoll: '', email: ' A@B.com ', password: 'hash' }],
    teachers: [{ teacherId: 'T-1', email: 'T@B.com', password: 'hash' }],
    admins: [{ loginId: 'admin', email: '', password: 'hash' }],
    studentDevices: [{ id: 'DEV-1', publicKey: 'abc', status: 'Active' }],
  });
  assert.equal(docs.students[0].emailNormalized, 'a@b.com');
  assert.equal(JSON.stringify(docs).includes('hash'), false);
  assert.ok(docs.studentdevices[0].publicKeyFingerprint.length === 64);
  const names = records.MIGRATION_INDEXES.map((i) => i[2].name);
  for (const n of ['uniq_student_college_roll', 'uniq_student_email', 'uniq_teacher_id', 'uniq_admin_login_id', 'uniq_decision_lecture_student', 'uniq_challenge_id']) assert.ok(names.includes(n), n);
});
