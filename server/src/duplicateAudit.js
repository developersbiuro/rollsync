'use strict';

/**
 * Phase A (item 5, prep): read-only duplicate audit.
 *
 * Works on an EXPORTED COPY of the data — a backup snapshot JSON
 * ({ data, records }), a bare main-document object, or a plain
 * { students, teachers, ... } export. It never connects to a
 * database and never writes anything; it reports the duplicate
 * groups that would block future unique indexes (item 6 plan),
 * so the owner can see exactly what must be cleaned first.
 *
 * Normalisation mirrors the app's own rules:
 *   - emails: trimmed + lowercased, blanks ignored (email is
 *     optional for some records; two blanks never clash);
 *   - College Roll / GC Roll: trimmed, blanks ignored (GC Roll is
 *     optional since 2026-12-14 — two blanks never clash);
 *   - teacherId / admin loginId: trimmed, case-sensitive ids;
 *   - phone: digits only, PK-normalised tail (last 10 digits) so
 *     0303-6253428 and +92 303 6253428 group together — reported
 *     as INFORMATIONAL (siblings may legitimately share a number);
 *   - subject code: within department (blank codes ignored);
 *   - attendance: (lectureId, studentId) pairs;
 *   - lectures: current identity key AND the proposed
 *     period/time-aware key (see migrationPlan.js).
 */

const norm = (v) => String(v ?? '').trim();
const normLower = (v) => norm(v).toLowerCase();

function phoneKey(v) {
  const digits = String(v ?? '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

/* Group rows by keyFn; return only groups with 2+ rows. */
function duplicateGroups(rows, keyFn, describeFn) {
  const byKey = new Map();
  for (const row of rows || []) {
    const key = keyFn(row);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(describeFn ? describeFn(row) : row.id || '');
  }
  return [...byKey.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([key, members]) => ({ key, count: members.length, members }))
    .sort((a, b) => b.count - a.count || String(a.key).localeCompare(String(b.key)));
}

const studentLabel = (s) => `${s.id || '?'} ${norm(s.name)} (Roll ${norm(s.collegeRoll) || '-'})`.trim();
const teacherLabel = (t) => `${t.teacherId || t.id || '?'} ${norm(t.name)}`.trim();
const adminLabel = (a) => `${a.loginId || a.id || '?'} ${norm(a.name)}`.trim();

/* Accept a backup snapshot, a main document, or a loose export. */
function extractDataset(input) {
  if (!input || typeof input !== 'object') throw new Error('Dataset must be a JSON object (backup snapshot or exported data).');
  const data = input.data && typeof input.data === 'object' ? input.data : input;
  const records = input.records && typeof input.records === 'object' ? input.records : null;
  return {
    students: data.students || [],
    teachers: data.teachers || [],
    admins: data.admins || [],
    subjects: data.subjects || [],
    lectures: (records && records.lectures) || data.lectures || [],
    attendance: (records && records.attendance) || data.attendance || [],
    /* Phase B: digital-attendance arrays (main document today). */
    attendanceDecisions: data.attendanceDecisions || [],
    attendanceCheckIns: data.attendanceCheckIns || [],
    attendanceChallenges: data.attendanceChallenges || [],
    studentDevices: data.studentDevices || [],
  };
}

function lectureKeyCurrent(l) {
  return [l.date, l.department, l.session, l.shift, l.subject, l.teacherId, l.groupId || ''].join('|');
}
function lectureKeyProposed(l) {
  /* Proposed identity adds the period/time slot so the same
     subject+teacher+class can legitimately meet twice in a day. */
  const slot = l.periodNumber ?? l.period ?? (l.startTime ? `T${l.startTime}` : '');
  return `${lectureKeyCurrent(l)}|${slot}`;
}

function auditDuplicates(input) {
  const d = extractDataset(input);
  const checks = [];
  const add = (id, label, severity, groups) => checks.push({
    id, label, severity, duplicateGroups: groups.length,
    affectedRecords: groups.reduce((n, g) => n + g.count, 0),
    groups,
  });

  add('student-college-roll', 'Students: duplicate College Roll No.', 'blocking',
    duplicateGroups(d.students, (s) => norm(s.collegeRoll), studentLabel));
  add('student-gc-roll', 'Students: duplicate GC Roll No. (when present)', 'blocking',
    duplicateGroups(d.students, (s) => norm(s.gcRoll), studentLabel));
  add('student-email', 'Students: duplicate registered email (when present)', 'blocking',
    duplicateGroups(d.students, (s) => normLower(s.email), studentLabel));
  add('teacher-id', 'Teachers: duplicate Teacher ID', 'blocking',
    duplicateGroups(d.teachers, (t) => norm(t.teacherId), teacherLabel));
  add('teacher-email', 'Teachers: duplicate registered email (when present)', 'blocking',
    duplicateGroups(d.teachers, (t) => normLower(t.email), teacherLabel));
  add('admin-login-id', 'Admins/HODs: duplicate login ID', 'blocking',
    duplicateGroups(d.admins, (a) => norm(a.loginId || a.id), adminLabel));
  add('admin-email', 'Admins/HODs: duplicate email (when present)', 'blocking',
    duplicateGroups(d.admins, (a) => normLower(a.email), adminLabel));
  /* Cross-role email reuse: forgot-password resolves by email, so
     the same email on two roles is ambiguous even if each role is
     internally clean. */
  const allPeople = [
    ...d.students.map((s) => ({ email: s.email, label: `student ${studentLabel(s)}` })),
    ...d.teachers.map((t) => ({ email: t.email, label: `teacher ${teacherLabel(t)}` })),
    ...d.admins.map((a) => ({ email: a.email, label: `admin ${adminLabel(a)}` })),
  ];
  add('email-cross-role', 'Registered email shared across roles (forgot-password ambiguity)', 'blocking',
    duplicateGroups(allPeople, (p) => normLower(p.email), (p) => p.label));
  add('subject-code-department', 'Subjects: duplicate code within department (when present)', 'blocking',
    duplicateGroups(d.subjects, (s) => (norm(s.code) ? `${normLower(s.department)}|${normLower(s.code)}` : ''),
      (s) => `${s.id || '?'} ${norm(s.name)} (${norm(s.department)})`));
  add('attendance-pair', 'Attendance: duplicate (lecture, student) pair', 'blocking',
    duplicateGroups(d.attendance, (a) => (a.lectureId && a.studentId ? `${a.lectureId}|${a.studentId}` : ''),
      (a) => a.id || `${a.lectureId}|${a.studentId}`));
  add('lecture-identity-current', 'Lectures: duplicate current identity key', 'blocking',
    duplicateGroups(d.lectures, lectureKeyCurrent, (l) => l.id || '?'));
  add('lecture-identity-proposed', 'Lectures: duplicate proposed period/time identity key', 'blocking',
    duplicateGroups(d.lectures, lectureKeyProposed, (l) => l.id || '?'));
  /* Phase B gates for the digital-attendance unique indexes in
     migrationPlan.js (prep only — no production migration). */
  add('digital-decision-pair', 'Digital decisions: duplicate (lecture, student) pair', 'blocking',
    duplicateGroups(d.attendanceDecisions, (x) => (x.lectureId && x.studentId ? `${x.lectureId}|${x.studentId}` : ''),
      (x) => x.id || `${x.lectureId}|${x.studentId}`));
  add('digital-checkin-idempotency', 'Digital check-ins: duplicate (student, idempotency key)', 'blocking',
    duplicateGroups(d.attendanceCheckIns, (x) => (x.studentId && norm(x.idempotencyKey) ? `${x.studentId}|${norm(x.idempotencyKey)}` : ''),
      (x) => x.id || `${x.studentId}|${x.idempotencyKey}`));
  add('digital-challenge-id', 'Digital challenges: duplicate challenge ID', 'blocking',
    duplicateGroups(d.attendanceChallenges, (x) => norm(x.id), (x) => x.id || '?'));
  add('digital-device-key', 'Student devices: same public key on two non-revoked devices', 'blocking',
    duplicateGroups((d.studentDevices || []).filter((x) => x.status !== 'Revoked'),
      (x) => norm(x.publicKeyPem), (x) => `${x.id || '?'} student ${x.studentId || '?'}`));
  add('student-phone', 'Students: shared phone number (informational — may be legitimate)', 'info',
    duplicateGroups(d.students, (s) => phoneKey(s.phone), studentLabel));

  const blocking = checks.filter((c) => c.severity === 'blocking');
  return {
    ok: blocking.every((c) => c.duplicateGroups === 0),
    generatedAt: new Date().toISOString(),
    counts: {
      students: d.students.length, teachers: d.teachers.length, admins: d.admins.length,
      subjects: d.subjects.length, lectures: d.lectures.length, attendance: d.attendance.length,
    },
    checks,
  };
}

function formatAuditReport(report) {
  const lines = [];
  lines.push(`RollSync duplicate audit — ${report.generatedAt}`);
  lines.push(`Records: ${Object.entries(report.counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  lines.push(report.ok
    ? 'RESULT: no blocking duplicates — unique-index migration is not blocked by data.'
    : 'RESULT: BLOCKING duplicates found — clean these before any unique-index migration.');
  for (const c of report.checks) {
    lines.push(`\n[${c.severity}] ${c.label}: ${c.duplicateGroups} group(s), ${c.affectedRecords} record(s)`);
    for (const g of c.groups.slice(0, 20)) {
      lines.push(`  - ${g.key} x${g.count}: ${g.members.join('; ')}`);
    }
    if (c.groups.length > 20) lines.push(`  … and ${c.groups.length - 20} more group(s)`);
  }
  return lines.join('\n');
}

module.exports = { auditDuplicates, formatAuditReport, extractDataset, lectureKeyCurrent, lectureKeyProposed, phoneKey };
