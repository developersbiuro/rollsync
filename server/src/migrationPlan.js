'use strict';

/**
 * Phase A (items 5/6, PREP ONLY): migration + rollback planning.
 *
 * Nothing in this module touches a database. It analyses an
 * exported COPY (backup snapshot / fixture) and produces the plan
 * the owner would approve before any production migration:
 *
 *  A. Unique indexes for identity fields. Today students/teachers/
 *     admins live inside the single main document, so uniqueness
 *     is enforced in application code only. The plan covers both
 *     shapes: (1) app-level guard stays, (2) if/when people move
 *     to their own collections, the exact partial unique indexes
 *     (blank email/GC Roll must never clash — partialFilterExpression
 *     on non-empty strings), with duplicate pre-checks from
 *     duplicateAudit.js as the gate.
 *
 *  B. Lecture identity with period/time. Current unique key:
 *     date|department|session|shift|subject|teacherId|groupId
 *     (records.js lectureKeyOf + Mongo unique index). The same
 *     subject+teacher+class twice in one day (double period split
 *     by a break, morning+evening make-up) merges into ONE lecture
 *     today. Proposed key appends the slot:
 *     …|groupId|periodNumber (fallback startTime). The planner
 *     shows, on a copy, which existing lectures would collide or
 *     split under the new key and which lack slot data entirely
 *     (legacy lectures with no startTime/period keep slot '' —
 *     they stay unique exactly as today, no history rewritten).
 *
 * Rollback for both: restore the pre-migration backup snapshot
 * (existing backup mechanism) and/or drop the new index and
 * restore the old key function — the plan text spells out the
 * order so attendance history is never rewritten in place.
 */

const { auditDuplicates, extractDataset, lectureKeyCurrent, lectureKeyProposed } = require('./duplicateAudit');

/* The exact indexes a future people-collections migration would
   create. Partial filters keep optional fields (email, GC Roll)
   from clashing on blanks — matching today's app rules. */
const PROPOSED_UNIQUE_INDEXES = [
  { collection: 'students', name: 'uniq_student_college_roll', key: { collegeRoll: 1 }, options: { unique: true }, gateCheck: 'student-college-roll' },
  { collection: 'students', name: 'uniq_student_gc_roll', key: { gcRoll: 1 }, options: { unique: true, partialFilterExpression: { gcRoll: { $type: 'string', $gt: '' } } }, gateCheck: 'student-gc-roll' },
  { collection: 'students', name: 'uniq_student_email', key: { emailNormalized: 1 }, options: { unique: true, partialFilterExpression: { emailNormalized: { $type: 'string', $gt: '' } } }, gateCheck: 'student-email', note: 'Requires a stored emailNormalized (trim+lowercase) field, backfilled on the copy first.' },
  { collection: 'teachers', name: 'uniq_teacher_id', key: { teacherId: 1 }, options: { unique: true }, gateCheck: 'teacher-id' },
  { collection: 'teachers', name: 'uniq_teacher_email', key: { emailNormalized: 1 }, options: { unique: true, partialFilterExpression: { emailNormalized: { $type: 'string', $gt: '' } } }, gateCheck: 'teacher-email', note: 'Requires emailNormalized backfill.' },
  { collection: 'admins', name: 'uniq_admin_login_id', key: { loginId: 1 }, options: { unique: true }, gateCheck: 'admin-login-id' },
  { collection: 'admins', name: 'uniq_admin_email', key: { emailNormalized: 1 }, options: { unique: true, partialFilterExpression: { emailNormalized: { $type: 'string', $gt: '' } } }, gateCheck: 'admin-email', note: 'Requires emailNormalized backfill.' },
  /* Phase B: Verified Digital Attendance records still live in
     main-document arrays (studentDevices, attendanceChallenges,
     attendanceCheckIns, attendanceDecisions). App-level guards
     exist (per-student check-in lock, idempotency replay, one
     decision per lecture+student, attendance DB unique index),
     but cross-instance uniqueness needs these collections +
     indexes. PREP ONLY — owner approval required before any
     production migration; nothing here executes. */
  { collection: 'attendancedecisions', name: 'uniq_decision_lecture_student', key: { lectureId: 1, studentId: 1 }, options: { unique: true }, gateCheck: 'digital-decision-pair', note: 'One digital-attendance decision per student per lecture.' },
  { collection: 'attendancecheckins', name: 'uniq_checkin_student_idempotency', key: { studentId: 1, idempotencyKey: 1 }, options: { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } } }, gateCheck: 'digital-checkin-idempotency', note: 'Retry-safe check-in; blank keys never clash.' },
  { collection: 'attendancechallenges', name: 'uniq_challenge_id', key: { id: 1 }, options: { unique: true }, gateCheck: 'digital-challenge-id', note: 'One-time challenge identity; consumedAt transition should become an atomic findOneAndUpdate.' },
  { collection: 'studentdevices', name: 'uniq_device_public_key', key: { publicKeyFingerprint: 1 }, options: { unique: true, partialFilterExpression: { status: { $ne: 'Revoked' } } }, gateCheck: 'digital-device-key', note: 'Requires a stored publicKeyFingerprint (SHA-256 of SPKI) backfilled on the copy first; one active primary per student also needs a partial unique index on { studentId: 1 } where primary=true and status in Active/Limited Trust.' },
  { collection: 'lectures', name: 'uniq_lecture_identity_v2', key: { date: 1, department: 1, session: 1, shift: 1, subject: 1, teacherId: 1, groupId: 1, slotKey: 1 }, options: { unique: true }, gateCheck: 'lecture-identity-proposed', note: 'Replaces the current 7-field unique index; slotKey = periodNumber or startTime or "" for legacy.' },
];

function slotOf(l) {
  if (l.periodNumber !== undefined && l.periodNumber !== null && l.periodNumber !== '') return String(l.periodNumber);
  if (l.period !== undefined && l.period !== null && l.period !== '') return String(l.period);
  if (l.startTime) return `T${l.startTime}`;
  return '';
}

/* Simulate the lecture-identity change on a copy: pure function,
   returns what WOULD happen; the input is not mutated. */
function simulateLectureIdentity(lectures) {
  const rows = lectures || [];
  const byCurrent = new Map();
  const byProposed = new Map();
  let withoutSlot = 0;
  for (const l of rows) {
    if (!slotOf(l)) withoutSlot += 1;
    const ck = lectureKeyCurrent(l);
    const pk = lectureKeyProposed(l);
    if (!byCurrent.has(ck)) byCurrent.set(ck, []);
    byCurrent.get(ck).push(l.id);
    if (!byProposed.has(pk)) byProposed.set(pk, []);
    byProposed.get(pk).push(l.id);
  }
  const collisionsCurrent = [...byCurrent.entries()].filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ key, ids }));
  const collisionsProposed = [...byProposed.entries()].filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ key, ids }));
  /* Groups that share the current key but split under the proposed
     key: today these are impossible in Mongo (unique index) but
     can exist in a document-mode copy; after migration they are
     legitimately separate lectures. */
  const splits = collisionsCurrent
    .map(({ key, ids }) => {
      const proposedKeys = new Set(rows.filter((l) => ids.includes(l.id)).map(lectureKeyProposed));
      return { key, ids, splitsInto: proposedKeys.size };
    })
    .filter((s) => s.splitsInto > 1);
  return {
    totalLectures: rows.length,
    withoutSlotData: withoutSlot,
    collisionsCurrent,
    collisionsProposed,
    splits,
    safeToMigrate: collisionsProposed.length === 0,
  };
}

/* Full plan for an exported copy. */
function buildMigrationPlan(input) {
  const data = extractDataset(input);
  const audit = auditDuplicates(input);
  const checkById = new Map(audit.checks.map((c) => [c.id, c]));
  const indexes = PROPOSED_UNIQUE_INDEXES.map((ix) => {
    const gate = checkById.get(ix.gateCheck);
    return {
      ...ix,
      gate: ix.gateCheck,
      gateDuplicateGroups: gate ? gate.duplicateGroups : null,
      ready: gate ? gate.duplicateGroups === 0 : false,
    };
  });
  const lectureSim = simulateLectureIdentity(data.lectures);
  return {
    generatedAt: new Date().toISOString(),
    counts: audit.counts,
    duplicateAuditOk: audit.ok,
    indexes,
    allIndexesReady: indexes.every((i) => i.ready),
    lectureIdentity: lectureSim,
    steps: [
      '1. Owner approval (this plan + duplicate-audit output on a fresh backup copy).',
      '2. Fresh production backup via the existing mechanism (~/workspace/rollsync-backups), verified restorable on a COPY database.',
      '3. Clean every blocking duplicate group (owner/HOD decision per record — never auto-merge attendance history).',
      '4. Backfill derived fields on the copy first (emailNormalized, lecture slotKey), re-run duplicate audit until clean.',
      '5. Deploy code that writes the derived fields on every create/update (dual-write), BEFORE creating indexes.',
      '6. Create the unique indexes (partial where listed); for lectures, create v2 index first, then drop the old 7-field index (same pattern as ensureLectureGroupIndex).',
      '7. Switch lectureKeyOf/findLectureByKey to the slot-aware key in the same deploy as step 6; verify same-subject-twice-a-day creates two lectures and re-marking still finds the right one.',
      '8. Live-verify totals (present/total, defaulters, lecture count) against the pre-migration baseline; attendance rows are never rewritten.',
    ],
    rollback: [
      'Index-only rollback: drop the new unique indexes and redeploy the previous key function — data written meanwhile (emailNormalized/slotKey) is additive and harmless to keep.',
      'Full rollback: restore the step-2 backup snapshot into production (existing restore-verify path) and redeploy the previous build; sessions are unaffected (separate collection).',
      'Never roll back by deleting/merging attendance or lecture history in place.',
    ],
  };
}

function formatMigrationPlan(plan) {
  const lines = [];
  lines.push(`RollSync migration plan (PREP — nothing executed) — ${plan.generatedAt}`);
  lines.push(`Records: ${Object.entries(plan.counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  lines.push(`Duplicate audit clean: ${plan.duplicateAuditOk ? 'YES' : 'NO — see duplicate-audit output'}`);
  lines.push('\nProposed unique indexes:');
  for (const ix of plan.indexes) {
    lines.push(`  - ${ix.collection}.${ix.name} ${JSON.stringify(ix.key)} ${JSON.stringify(ix.options)} — gate ${ix.gate}: ${ix.ready ? 'READY' : `BLOCKED (${ix.gateDuplicateGroups} duplicate group(s))`}${ix.note ? ` (${ix.note})` : ''}`);
  }
  const li = plan.lectureIdentity;
  lines.push(`\nLecture identity simulation: ${li.totalLectures} lecture(s), ${li.withoutSlotData} without period/time slot data (legacy, slot=""), `
    + `${li.collisionsCurrent.length} current-key collision group(s), ${li.collisionsProposed.length} proposed-key collision group(s), `
    + `${li.splits.length} group(s) would split into separate lectures. Safe to migrate: ${li.safeToMigrate ? 'YES' : 'NO'}.`);
  lines.push('\nSteps:'); plan.steps.forEach((s) => lines.push(`  ${s}`));
  lines.push('\nRollback:'); plan.rollback.forEach((s) => lines.push(`  ${s}`));
  return lines.join('\n');
}

module.exports = { PROPOSED_UNIQUE_INDEXES, slotOf, simulateLectureIdentity, buildMigrationPlan, formatMigrationPlan };
