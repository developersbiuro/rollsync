'use strict';

/* Dashboard scaling fix (2026-12-11): scope-bucketed row index +
   counter aggregation must produce byte-identical numbers to the
   original full-scan computation, including the exactly-75% rule
   and cross-scope record history. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const stats = require('../src/stats');

function syntheticDb() {
  const students = [];
  const lectures = [];
  const attendance = [];
  const scopes = [
    { department: 'IT', program: 'BS-IT', session: '2023-2027', shift: 'Evening', semester: '7th' },
    { department: 'CS', program: 'BS-CS', session: '2023-2027', shift: 'Morning', semester: '7th' },
    { department: 'IT', program: 'ADP-IT', session: '2024-2028', shift: 'Morning', semester: '3rd' },
  ];
  scopes.forEach((sc, si) => {
    for (let i = 0; i < 10; i++) {
      students.push({ id: `S${si}-${i}`, name: `Student ${si}-${i}`, collegeRoll: `${si}${i}`, ...sc, groupId: i < 5 ? `G${si}` : null, groupName: i < 5 ? 'A' : '' });
    }
    for (let j = 0; j < 8; j++) {
      const lec = {
        id: `L${si}-${j}`, date: `2026-12-0${j + 1}`, subject: j % 2 ? 'THQ' : 'ICT',
        teacherId: `T-${si}`, teacherName: `Teacher ${si}`, status: 'Closed',
        department: sc.department, session: sc.session, shift: sc.shift,
        programme: sc.program, semester: sc.semester, groupId: j < 4 ? `G${si}` : null,
      };
      lectures.push(lec);
      students.filter((s) => s.department === sc.department && s.session === sc.session && s.shift === sc.shift)
        .forEach((s, i) => {
          if ((i + j) % 5 === 4) return; // Not Marked
          attendance.push({ lectureId: lec.id, studentId: s.id, status: (i + j) % 4 === 3 ? 'Absent' : (i + j) % 7 === 6 ? 'Late' : 'Present' });
        });
    }
  });
  /* Exactly-75% student: 3 of 4 eligible attended. */
  students.push({ id: 'S75', name: 'Boundary', collegeRoll: '750', department: 'Math', program: 'BS Mathematics', session: '2023-2027', shift: 'Morning', semester: '7th', groupId: null, groupName: '' });
  for (let j = 0; j < 4; j++) {
    lectures.push({ id: `L75-${j}`, date: `2026-12-0${j + 1}`, subject: 'Algebra', teacherId: 'T-9', email: 'teacher@example.com', teacherName: 'Teacher 9', status: 'Closed', department: 'Math', session: '2023-2027', shift: 'Morning', programme: 'BS Mathematics', semester: '7th', groupId: null });
    attendance.push({ lectureId: `L75-${j}`, studentId: 'S75', status: j === 3 ? 'Absent' : 'Present' });
  }
  return {
    students, lectures, attendance, leaves: [], settings: {},
    subjects: [{ name: 'ICT', department: 'IT', code: 'CIT-1' }, { name: 'THQ', department: 'CS', code: 'THQ-611' }],
    teachers: [0, 1, 2, 9].map((i) => ({ id: `T-${i}`, teacherId: `T-${i}`, name: `Teacher ${i}`, department: 'IT', active: true })),
  };
}

/* Original full-scan row computation, reimplemented as the oracle. */
function bruteRows(idx, student, lectures) {
  const rows = [];
  lectures.forEach((l) => {
    const rec = idx.recMap.get(`${l.id}|${student.id}`);
    if (!stats.sameScope(l, student) && !(rec && l.department === student.department
      && l.session === student.session && l.shift === student.shift)) return;
    if (!rec && !!student.demoData !== !!l.demoData) return;
    if (!stats.isEligible(idx, student, l)) return;
    rows.push({ lecture: l, status: rec ? rec.status : 'Not Marked', record: rec || null });
  });
  return rows;
}

test('bucketed student rows identical to full scan for every student', () => {
  const db = syntheticDb();
  const idx = stats.buildIndex(db);
  const rowIndex = stats.makeRowIndex(db.lectures);
  db.students.forEach((s) => {
    const fast = stats.studentRowsIndexed(idx, s, rowIndex).map((r) => `${r.lecture.id}:${r.status}`);
    const slow = bruteRows(idx, s, db.lectures).map((r) => `${r.lecture.id}:${r.status}`);
    assert.deepEqual(fast, slow, `rows differ for ${s.id}`);
  });
});

test('class-wise counters match naive aggregation; exactly 75% is not a defaulter', () => {
  const db = syntheticDb();
  const idx = stats.buildIndex(db);
  const { classes } = stats.classWiseAttendance(db, { threshold: 75 });
  const math = classes.find((c) => c.department === 'Math');
  assert.equal(math.percentage, 75);
  assert.equal(math.defaulters, 0, 'exactly 75% must not be a defaulter');
  /* Naive check on one multi-student class. */
  const it = classes.find((c) => c.department === 'IT' && c.programme === 'BS-IT' && !c.group);
  const members = db.students.filter((s) => s.department === 'IT' && s.program === 'BS-IT' && !s.groupId);
  const rows = members.flatMap((s) => bruteRows(idx, s, db.lectures));
  const agg = stats.summarise(rows, stats.policyOf(db));
  assert.equal(it.eligible, agg.eligible);
  assert.equal(it.attended, agg.attended);
  assert.equal(it.percentage, agg.percentage);
  const naiveDefaulters = members.filter((s) => {
    const a = stats.summarise(bruteRows(idx, s, db.lectures), stats.policyOf(db));
    return a.eligible > 0 && a.percentage < 75;
  }).length;
  assert.equal(it.defaulters, naiveDefaulters);
});

test('teacher-wise counters match naive aggregation', () => {
  const db = syntheticDb();
  const idx = stats.buildIndex(db);
  const { teachers } = stats.teacherWiseAttendance(db, { threshold: 75 });
  teachers.forEach((t) => {
    const rows = db.students.flatMap((s) => bruteRows(idx, s, db.lectures))
      .filter((r) => r.lecture.teacherId === t.teacherId);
    const agg = stats.summarise(rows, stats.policyOf(db));
    assert.equal(t.eligible, agg.eligible, `${t.teacherId} eligible`);
    assert.equal(t.attended, agg.attended, `${t.teacherId} attended`);
    assert.equal(t.percentage, agg.percentage, `${t.teacherId} percentage`);
  });
});
