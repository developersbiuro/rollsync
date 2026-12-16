'use strict';

/**
 * Records layer for RollSync — Phase 3 hybrid storage (DP-1).
 *
 * Lectures, Attendance and Audit Logs no longer live only as arrays
 * inside the single main store document. They are per-record
 * documents in their own MongoDB collections:
 *
 *   lectures    — one document per lecture, unique `id`, unique
 *                 composite key (date + department + session + shift
 *                 + subject + teacherId): the same identity the old
 *                 findOrCreateLecture() used.
 *   attendance  — one document per (lecture, student), with a
 *                 DATABASE-LEVEL unique compound index on
 *                 { lectureId, studentId } (GAP-004): a duplicate
 *                 insert is rejected by MongoDB itself, including
 *                 under simultaneous requests from two instances,
 *                 and this layer translates the rejection into the
 *                 existing "already marked" outcome — never a 500,
 *                 never a second record.
 *   auditlogs   — one document per audit entry (append-only writes).
 *   offerings   — Phase 10B subject offerings (subject x class scope
 *                 x semester/session), unique active offering key.
 *   teachingassignments — Phase 10C teacher x offering assignments,
 *                 unique active teacher/offering/period key.
 *
 * Everything else (students, teachers, subjects, leaves, settings…)
 * stays in the main document, exactly as before — the approved
 * hybrid. Reads/writes of the three record kinds go through this
 * module ONLY; handlers never touch the document arrays for them.
 *
 * Backends:
 *   - mongo: the collections above (production).
 *   - doc:   the main document's arrays — used in demo mode (no
 *            MONGO_URI) and as the ROLLBACK path: setting
 *            ROLLSYNC_LEGACY_STORAGE=1 keeps the app on the embedded
 *            arrays even when Mongo is configured (the migration
 *            keeps those arrays in the document, stamped, precisely
 *            so this rollback exists — see BACKUP-RECOVERY.md).
 *   - test:  an injected in-memory backend with the same unique-key
 *            semantics (the suite exercises the mongo code path,
 *            duplicate rejection included, without a live database).
 *
 * Migration: migrateFrom(source) copies the document's embedded
 * arrays into the collections. It is IDEMPOTENT (safe to re-run from
 * any instance): records already present are skipped by id / pair.
 * Duplicate (lectureId, studentId) attendance in the source is
 * resolved deterministically — the EARLIEST record in source order
 * (the order records were appended) is kept, the rest are counted
 * and reported. Duplicate lecture keys are merged and attendance is
 * re-pointed at the surviving lecture id.
 */

const crypto = require('crypto');

/* ------------------------- shared helpers -------------------------- */

/* Phase 10C: a group lecture is a distinct lecture from the whole-class
   lecture (and from another group's) even when date/class/subject/
   teacher coincide. Legacy lectures carry no groupId, so their key is
   byte-identical to the pre-10C key and totals cannot move. */
/* Lecture identity v2 (owner-approved migration 2026-12-16): the
   slot (period, else start time) is part of identity, so the same
   subject+teacher+class twice in one day is TWO lectures. Legacy
   lectures with no period/startTime keep slot '' — their key is
   unchanged in effect and history is never rewritten. */
const slotKeyOf = (l) => {
  if (!l) return '';
  if (l.slotKey !== undefined && l.slotKey !== null && l.slotKey !== '' && l.period === undefined && l.periodNumber === undefined && !l.startTime) return String(l.slotKey);
  const period = (l.periodNumber !== undefined && l.periodNumber !== null && l.periodNumber !== '') ? l.periodNumber : l.period;
  if (period !== undefined && period !== null && period !== '') return `P${period}`;
  if (l.startTime) return `T${l.startTime}`;
  return l.slotKey ? String(l.slotKey) : '';
};
const lectureKeyOf = (l) => [l.date, l.department, l.session, l.shift, l.subject, l.teacherId, l.groupId || '', slotKeyOf(l)].join('|');
const lectureBaseKeyOf = (l) => [l.date, l.department, l.session, l.shift, l.subject, l.teacherId, l.groupId || ''].join('|');
const pairOf = (lectureId, studentId) => `${lectureId}|${studentId}`;
/* Phase 10B: an offering's identity for duplicate prevention — the
   catalogue subject in one exact class scope for one effective
   period. The same subject in a different semester / session /
   group (the owner's "aagey peeche" rule) is a DIFFERENT key and
   therefore allowed; overlapping-period duplicates with different
   exact dates are caught one layer up in the API validation. */
const offeringKeyOf = (o) => [
  o.subjectId, o.department, o.programme, o.session, o.semester, o.shift,
  o.groupId || '', o.effectiveFrom || '', o.effectiveTo || '',
].join('|');
const teachingAssignmentKeyOf = (a) => [
  a.teacherId, a.offeringId, a.startDate || '', a.endDate || '',
].join('|');
/* Phase 10D+: teacher attendance — one record per teacher per day,
   marked by HOD/Super Admin. Unique (teacherId + date). */
const teacherAttendanceKeyOf = (a) => `${a.teacherId}|${a.date}`;
const seqOf = (doc) => {
  if (Number.isFinite(Number(doc.seq))) return Number(doc.seq);
  const m = /-(\d+)$/.exec(String(doc.id || ''));
  return m ? Number(m[1]) : 0;
};
const bySeq = (a, b) => (seqOf(a) - seqOf(b)) || String(a.id).localeCompare(String(b.id));
const dupError = (what) => { const e = new Error(`duplicate key: ${what}`); e.code = 11000; return e; };
const fallbackId = (id) => `${String(id || 'REC').split('-')[0]}-${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

/* --------------------------- doc backend --------------------------- */
/* The main document's own arrays. Bound by store.js (dependency
   injection, so this module never requires the store). Insert
   operations enforce the same unique rules in memory and throw the
   same { code: 11000 } shape, so the public API below has ONE
   duplicate-handling path for every backend. */

let docSource = null; // { getDB, persist }
function bindDocSource(src) { docSource = src; }

const docBackend = {
  name: 'doc',
  arrays() {
    const db = docSource.getDB();
    if (!Array.isArray(db.lectures)) db.lectures = [];
    if (!Array.isArray(db.attendance)) db.attendance = [];
    if (!Array.isArray(db.audit)) db.audit = [];
    if (!Array.isArray(db.offerings)) db.offerings = [];
    if (!Array.isArray(db.teachingAssignments)) db.teachingAssignments = [];
    if (!Array.isArray(db.teacherAttendance)) db.teacherAttendance = [];
    if (!Array.isArray(db.leaveDocuments)) db.leaveDocuments = [];
    return db;
  },
  async list(kind) { return [...this.arrays()[kind]]; },
  async getLectureByKey(key) {
    const parts = String(key).split('|');
    if (parts[7]) return this.arrays().lectures.find((l) => lectureKeyOf(l) === key) || null;
    const base = parts.slice(0, 7).join('|');
    const matches = this.arrays().lectures.filter((l) => lectureBaseKeyOf(l) === base);
    return matches.find((l) => l.status === 'Open') || matches[0] || null;
  },
  async getLectureById(id) { return this.arrays().lectures.find((l) => l.id === id) || null; },
  async insertLecture(doc) {
    doc.slotKey = slotKeyOf(doc);
    const db = this.arrays();
    if (db.lectures.some((l) => l.id === doc.id)) throw dupError('lecture id');
    if (db.lectures.some((l) => lectureKeyOf(l) === lectureKeyOf(doc))) throw dupError('lecture key');
    db.lectures.push(doc); docSource.persist();
    return doc;
  },
  async getAttendance(lectureId, studentId) {
    return this.arrays().attendance.find((a) => a.lectureId === lectureId && a.studentId === studentId) || null;
  },
  async listAttendanceForLecture(lectureId) { return this.arrays().attendance.filter((a) => a.lectureId === lectureId); },
  async listAttendanceForStudent(studentId) { return this.arrays().attendance.filter((a) => a.studentId === studentId); },
  async insertAttendance(doc) {
    const db = this.arrays();
    if (db.attendance.some((a) => a.lectureId === doc.lectureId && a.studentId === doc.studentId)) throw dupError('attendance pair');
    if (db.attendance.some((a) => a.id === doc.id)) throw dupError('attendance id');
    db.attendance.push(doc); docSource.persist();
    return doc;
  },
  async updateAttendanceById(id, patch) {
    const db = this.arrays();
    const rec = db.attendance.find((a) => a.id === id);
    if (!rec) return null;
    Object.assign(rec, patch); docSource.persist();
    return rec;
  },
  /* Phase 5: removing a record exists for exactly one purpose — a
     leave decision overridden back to Rejected removes the Leave
     records that the approval itself SYNTHESIZED (they were never a
     real marking event). Ordinary attendance is never deleted. */
  async removeAttendanceById(id) {
    const db = this.arrays();
    const i = db.attendance.findIndex((a) => a.id === id);
    if (i < 0) return false;
    db.attendance.splice(i, 1); docSource.persist();
    return true;
  },
  /* Phase 4: lecture lifecycle writes (status transitions, generated-
     lecture refreshes). The composite key stays the lecture's identity;
     a patch that would collide on it throws { code: 11000 } exactly
     like an insert collision, so callers share one duplicate path. */
  async updateLectureById(id, patch) {
    const db = this.arrays();
    const lec = db.lectures.find((l) => l.id === id);
    if (!lec) return null;
    const next = { ...lec, ...patch };
    next.slotKey = slotKeyOf(next);
    if (db.lectures.some((l) => l.id !== id && lectureKeyOf(l) === lectureKeyOf(next))) throw dupError('lecture key');
    Object.assign(lec, patch, { slotKey: next.slotKey }); docSource.persist();
    return lec;
  },
  async removeLectureById(id) {
    const db = this.arrays();
    const i = db.lectures.findIndex((l) => l.id === id);
    if (i < 0) return false;
    db.lectures.splice(i, 1); docSource.persist();
    return true;
  },
  async insertAudit(doc) {
    const db = this.arrays();
    if (db.audit.some((a) => a.id === doc.id)) throw dupError('audit id');
    db.audit.push(doc); docSource.persist();
    return doc;
  },
  async getOfferingById(id) { return this.arrays().offerings.find((o) => o.id === id) || null; },
  async insertOffering(doc) {
    const db = this.arrays();
    if (db.offerings.some((o) => o.id === doc.id)) throw dupError('offering id');
    if (doc.active !== false && db.offerings.some((o) => o.active !== false && offeringKeyOf(o) === offeringKeyOf(doc))) throw dupError('offering key');
    db.offerings.push(doc); docSource.persist();
    return doc;
  },
  async updateOfferingById(id, patch) {
    const db = this.arrays();
    const rec = db.offerings.find((o) => o.id === id);
    if (!rec) return null;
    const next = { ...rec, ...patch };
    if (next.active !== false && db.offerings.some((o) => o.id !== id && o.active !== false && offeringKeyOf(o) === offeringKeyOf(next))) throw dupError('offering key');
    Object.assign(rec, patch); docSource.persist();
    return rec;
  },
  async getTeachingAssignmentById(id) { return this.arrays().teachingAssignments.find((a) => a.id === id) || null; },
  async insertTeachingAssignment(doc) {
    const db = this.arrays();
    if (db.teachingAssignments.some((a) => a.id === doc.id)) throw dupError('teaching assignment id');
    if (doc.active !== false && db.teachingAssignments.some((a) => a.active !== false && teachingAssignmentKeyOf(a) === teachingAssignmentKeyOf(doc))) throw dupError('teaching assignment key');
    db.teachingAssignments.push(doc); docSource.persist();
    return doc;
  },
  async updateTeachingAssignmentById(id, patch) {
    const db = this.arrays();
    const rec = db.teachingAssignments.find((a) => a.id === id);
    if (!rec) return null;
    const next = { ...rec, ...patch };
    if (next.active !== false && db.teachingAssignments.some((a) => a.id !== id && a.active !== false && teachingAssignmentKeyOf(a) === teachingAssignmentKeyOf(next))) throw dupError('teaching assignment key');
    Object.assign(rec, patch); docSource.persist();
    return rec;
  },
  async getTeacherAttendance(teacherId, date) {
    return this.arrays().teacherAttendance.find((a) => a.teacherId === teacherId && a.date === date) || null;
  },
  async insertTeacherAttendance(doc) {
    const db = this.arrays();
    if (db.teacherAttendance.some((a) => a.id === doc.id)) throw dupError('teacher attendance id');
    if (db.teacherAttendance.some((a) => teacherAttendanceKeyOf(a) === teacherAttendanceKeyOf(doc))) throw dupError('teacher attendance day');
    db.teacherAttendance.push(doc); docSource.persist();
    return doc;
  },
  async updateTeacherAttendanceById(id, patch) {
    const db = this.arrays();
    const rec = db.teacherAttendance.find((a) => a.id === id);
    if (!rec) return null;
    Object.assign(rec, patch); docSource.persist();
    return rec;
  },
  /* Phase 5 (leave documents): one attachment per leave application.
     The bytes live HERE (own collection in production), never on the
     leave record or in the main document's hot path — a 5 MB scan
     must not ride along with every document load/save. In doc/demo
     mode the array sits in the main document (demo only). */
  async getLeaveDocumentByLeaveId(leaveId) { return this.arrays().leaveDocuments.find((d) => d.leaveId === leaveId) || null; },
  async insertLeaveDocument(doc) {
    const db = this.arrays();
    if (db.leaveDocuments.some((d) => d.id === doc.id)) throw dupError('leave document id');
    if (db.leaveDocuments.some((d) => d.leaveId === doc.leaveId)) throw dupError('leave document leave');
    db.leaveDocuments.push(doc); docSource.persist();
    return doc;
  },
  async updateLeaveDocumentById(id, patch) {
    const db = this.arrays();
    const rec = db.leaveDocuments.find((d) => d.id === id);
    if (!rec) return null;
    Object.assign(rec, patch); docSource.persist();
    return rec;
  },
  async countLeaveDocumentsForStudent(studentId) {
    return this.arrays().leaveDocuments.filter((d) => d.studentId === studentId).length;
  },
  async removeByIds(kind, ids) {
    const db = this.arrays();
    const set = new Set(ids || []);
    const before = db[kind].length;
    db[kind] = db[kind].filter((x) => !set.has(x.id));
    docSource.persist();
    return before - db[kind].length;
  },
  async count(kind) { return this.arrays()[kind].length; },
  async clear(kind) { const db = this.arrays(); db[kind] = []; docSource.persist(); },
};

/* -------------------------- mongo backend -------------------------- */

let LectureModel = null;
let AttendanceModel = null;
let AuditModel = null;
let OfferingModel = null;
let TeachingAssignmentModel = null;
let TeacherAttendanceModel = null;
let LeaveDocumentModel = null;

function bindMongo(mongoose) {
  if (LectureModel) return;
  const loose = { strict: false };
  const lectureSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
  }, { ...loose, collection: 'lectures' });
  lectureSchema.index({ date: 1, department: 1, session: 1, shift: 1, subject: 1, teacherId: 1, groupId: 1, slotKey: 1 }, { unique: true, name: 'uniq_lecture_identity_v2' });
  const attendanceSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
  }, { ...loose, collection: 'attendance' });
  /* THE GAP-004 index: one attendance record per student per lecture,
     enforced by MongoDB itself. */
  attendanceSchema.index({ lectureId: 1, studentId: 1 }, { unique: true });
  attendanceSchema.index({ studentId: 1 });
  attendanceSchema.index({ lectureId: 1 });
  const auditSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
  }, { ...loose, collection: 'auditlogs' });
  const offeringSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
    offeringKey: String,
  }, { ...loose, collection: 'offerings' });
  /* Duplicate prevention at the database level for ACTIVE offerings:
     the same subject in the same class scope for the same effective
     period can exist once; an inactive (historical) offering never
     blocks a fresh one, and a different semester/session/group is a
     different key (owner's aagey-peeche rule). */
  offeringSchema.index({ offeringKey: 1 }, { unique: true, partialFilterExpression: { active: true } });
  offeringSchema.index({ subjectId: 1 });
  offeringSchema.index({ department: 1, programme: 1, session: 1, semester: 1 });
  LectureModel = mongoose.models.RollSyncLecture || mongoose.model('RollSyncLecture', lectureSchema);
  AttendanceModel = mongoose.models.RollSyncAttendance || mongoose.model('RollSyncAttendance', attendanceSchema);
  AuditModel = mongoose.models.RollSyncAudit || mongoose.model('RollSyncAudit', auditSchema);
  const teachingAssignmentSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
    teachingAssignmentKey: String,
  }, { ...loose, collection: 'teachingassignments' });
  teachingAssignmentSchema.index({ teachingAssignmentKey: 1 }, { unique: true, partialFilterExpression: { active: true } });
  teachingAssignmentSchema.index({ teacherId: 1, active: 1 });
  teachingAssignmentSchema.index({ offeringId: 1, active: 1 });
  const teacherAttendanceSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
  }, { ...loose, collection: 'teacherattendance' });
  teacherAttendanceSchema.index({ teacherId: 1, date: 1 }, { unique: true });
  teacherAttendanceSchema.index({ date: 1 });
  TeacherAttendanceModel = mongoose.models.RollSyncTeacherAttendance || mongoose.model('RollSyncTeacherAttendance', teacherAttendanceSchema);
  const leaveDocumentSchema = new mongoose.Schema({
    id: { type: String, unique: true },
    seq: Number,
  }, { ...loose, collection: 'leavedocuments' });
  /* One attachment per leave application, enforced by MongoDB. */
  leaveDocumentSchema.index({ leaveId: 1 }, { unique: true });
  leaveDocumentSchema.index({ studentId: 1 });
  LeaveDocumentModel = mongoose.models.RollSyncLeaveDocument || mongoose.model('RollSyncLeaveDocument', leaveDocumentSchema);
  OfferingModel = mongoose.models.RollSyncOffering || mongoose.model('RollSyncOffering', offeringSchema);
  TeachingAssignmentModel = mongoose.models.RollSyncTeachingAssignment || mongoose.model('RollSyncTeachingAssignment', teachingAssignmentSchema);
}

const strip = (d) => {
  if (!d) return null;
  const { _id, __v, ...rest } = d;
  return rest;
};

const mongoBackend = {
  name: 'mongo',
  models: () => ({ lectures: LectureModel, attendance: AttendanceModel, audit: AuditModel, offerings: OfferingModel, teachingAssignments: TeachingAssignmentModel, teacherAttendance: TeacherAttendanceModel, leaveDocuments: LeaveDocumentModel }),
  async list(kind) {
    const docs = await this.models()[kind].find({}).lean();
    return docs.map(strip).sort(bySeq);
  },
  async getLectureByKey(key) {
    const [date, department, session, shift, subject, teacherId, groupId, slotKey] = key.split('|');
    const q = { date, department, session, shift, subject, teacherId };
    if (groupId) q.groupId = groupId;
    else q.$or = [{ groupId: null }, { groupId: { $exists: false } }, { groupId: '' }];
    if (slotKey) { q.slotKey = slotKey; return strip(await LectureModel.findOne(q).lean()); }
    /* No slot in the request (legacy marking flow): any lecture for
       that class/subject/teacher today, Open first — never create a
       duplicate instant lecture beside a scheduled one. */
    const docs = await LectureModel.find(q).lean();
    const rows = docs.map(strip);
    return rows.find((l) => l.status === 'Open') || rows[0] || null;
  },
  async getLectureById(id) { return strip(await LectureModel.findOne({ id }).lean()); },
  async insertLecture(doc) { doc.slotKey = slotKeyOf(doc); await LectureModel.create({ ...doc, seq: seqOf(doc) }); return doc; },
  async getAttendance(lectureId, studentId) {
    return strip(await AttendanceModel.findOne({ lectureId, studentId }).lean());
  },
  async listAttendanceForLecture(lectureId) {
    const docs = await AttendanceModel.find({ lectureId }).lean();
    return docs.map(strip).sort(bySeq);
  },
  async listAttendanceForStudent(studentId) {
    const docs = await AttendanceModel.find({ studentId }).lean();
    return docs.map(strip).sort(bySeq);
  },
  async insertAttendance(doc) { await AttendanceModel.create({ ...doc, seq: seqOf(doc) }); return doc; },
  async updateAttendanceById(id, patch) {
    const d = await AttendanceModel.findOneAndUpdate({ id }, { $set: patch }, { new: true }).lean();
    return strip(d);
  },
  async removeAttendanceById(id) {
    const r = await AttendanceModel.deleteOne({ id });
    return r.deletedCount > 0;
  },
  async updateLectureById(id, patch) {
    const cur = await LectureModel.findOne({ id }).lean();
    if (!cur) return null;
    const next = { ...strip(cur), ...patch };
    const d = await LectureModel.findOneAndUpdate({ id }, { $set: { ...patch, slotKey: slotKeyOf(next) } }, { new: true }).lean();
    return strip(d);
  },
  async removeLectureById(id) {
    const r = await LectureModel.deleteOne({ id });
    return r.deletedCount > 0;
  },
  async insertAudit(doc) { await AuditModel.create({ ...doc, seq: seqOf(doc) }); return doc; },
  async getOfferingById(id) { return strip(await OfferingModel.findOne({ id }).lean()); },
  async insertOffering(doc) { await OfferingModel.create({ ...doc, seq: seqOf(doc), offeringKey: offeringKeyOf(doc) }); return doc; },
  async updateOfferingById(id, patch) {
    const cur = await OfferingModel.findOne({ id }).lean();
    if (!cur) return null;
    const next = { ...strip(cur), ...patch };
    const d = await OfferingModel.findOneAndUpdate({ id }, { $set: { ...patch, offeringKey: offeringKeyOf(next) } }, { new: true }).lean();
    return strip(d);
  },
  async getTeachingAssignmentById(id) { return strip(await TeachingAssignmentModel.findOne({ id }).lean()); },
  async insertTeachingAssignment(doc) { await TeachingAssignmentModel.create({ ...doc, seq: seqOf(doc), teachingAssignmentKey: teachingAssignmentKeyOf(doc) }); return doc; },
  async updateTeachingAssignmentById(id, patch) {
    const cur = await TeachingAssignmentModel.findOne({ id }).lean();
    if (!cur) return null;
    const next = { ...strip(cur), ...patch };
    const d = await TeachingAssignmentModel.findOneAndUpdate(
      { id }, { $set: { ...patch, teachingAssignmentKey: teachingAssignmentKeyOf(next) } }, { new: true },
    ).lean();
    return strip(d);
  },
  async getTeacherAttendance(teacherId, date) {
    return strip(await TeacherAttendanceModel.findOne({ teacherId, date }).lean());
  },
  async insertTeacherAttendance(doc) { await TeacherAttendanceModel.create({ ...doc, seq: seqOf(doc) }); return doc; },
  async updateTeacherAttendanceById(id, patch) {
    const d = await TeacherAttendanceModel.findOneAndUpdate({ id }, { $set: patch }, { new: true }).lean();
    return strip(d);
  },
  async getLeaveDocumentByLeaveId(leaveId) {
    return strip(await LeaveDocumentModel.findOne({ leaveId }).lean());
  },
  async insertLeaveDocument(doc) { await LeaveDocumentModel.create({ ...doc, seq: seqOf(doc) }); return doc; },
  async updateLeaveDocumentById(id, patch) {
    const d = await LeaveDocumentModel.findOneAndUpdate({ id }, { $set: patch }, { new: true }).lean();
    return strip(d);
  },
  async countLeaveDocumentsForStudent(studentId) {
    return LeaveDocumentModel.countDocuments({ studentId });
  },
  async removeByIds(kind, ids) {
    if (!ids || !ids.length) return 0;
    const r = await this.models()[kind].deleteMany({ id: { $in: ids } });
    return r.deletedCount || 0;
  },
  async count(kind) { return this.models()[kind].countDocuments(); },
  async clear(kind) { await this.models()[kind].deleteMany({}); },
};

/* --------------------------- backend pick -------------------------- */

let testBackend = null;
let legacyForced = false;

function setLegacyMode(v) { legacyForced = !!v; }
function backend() {
  if (testBackend) return testBackend;
  if (!legacyForced && LectureModel) return mongoBackend;
  return docBackend;
}
function mode() { return backend().name; }

/* ---------------------------- public API --------------------------- */

async function listLectures() { return backend().list('lectures'); }

/* Phase 7 (G-10): attendance records carry `method` (QR / Photo /
   Manual / Leave) and `markedAt` (ISO timestamp) from creation.
   Records written before that carry neither — and are NEVER
   rewritten in storage. The per-record read paths below present
   the honest defaults instead: a missing method reads as 'Unknown'
   and a missing markedAt as null. The BULK list (listAttendance)
   deliberately stays byte-faithful — backup/restore verification
   and the storage migration compare it record-for-record — and
   its consumers (stats.js) apply the same defaults themselves. */
const withAttendanceReadDefaults = (a) => (a
  ? { ...a, method: a.method || 'Unknown', markedAt: a.markedAt ?? null }
  : a);

async function listAttendance() { return backend().list('attendance'); }
async function listAudit() { return backend().list('audit'); }
async function listOfferings() { return backend().list('offerings'); }
async function getOfferingById(id) { return backend().getOfferingById(id); }
async function createOffering(doc) {
  const b = backend();
  try {
    await b.insertOffering({ ...doc, offeringKey: offeringKeyOf(doc) });
    return { offering: doc, created: true };
  } catch (err) {
    if (err && err.code === 11000) {
      const all = await b.list('offerings');
      const winner = all.find((o) => o.active !== false && offeringKeyOf(o) === offeringKeyOf(doc));
      if (winner) return { offering: winner, created: false };
      const retry = { ...doc, id: fallbackId(doc.id) };
      await b.insertOffering({ ...retry, offeringKey: offeringKeyOf(retry) });
      return { offering: retry, created: true };
    }
    throw err;
  }
}
async function updateOffering(id, patch) { return backend().updateOfferingById(id, patch); }
async function listTeachingAssignments() { return backend().list('teachingAssignments'); }
async function getTeachingAssignmentById(id) { return backend().getTeachingAssignmentById(id); }
async function createTeachingAssignment(doc) {
  const b = backend();
  try {
    await b.insertTeachingAssignment({ ...doc, teachingAssignmentKey: teachingAssignmentKeyOf(doc) });
    return { assignment: doc, created: true };
  } catch (err) {
    if (err && err.code === 11000) {
      const all = await b.list('teachingAssignments');
      const winner = all.find((a) => a.active !== false && teachingAssignmentKeyOf(a) === teachingAssignmentKeyOf(doc));
      if (winner) return { assignment: winner, created: false };
      const retry = { ...doc, id: fallbackId(doc.id) };
      await b.insertTeachingAssignment({ ...retry, teachingAssignmentKey: teachingAssignmentKeyOf(retry) });
      return { assignment: retry, created: true };
    }
    throw err;
  }
}
async function updateTeachingAssignment(id, patch) { return backend().updateTeachingAssignmentById(id, patch); }
async function listTeacherAttendance() { return backend().list('teacherAttendance'); }
async function getTeacherAttendance(teacherId, date) { return backend().getTeacherAttendance(teacherId, date); }
async function createTeacherAttendance(doc) {
  const b = backend();
  try {
    await b.insertTeacherAttendance(doc);
    return { record: doc, created: true };
  } catch (err) {
    if (err && err.code === 11000) {
      const winner = await b.getTeacherAttendance(doc.teacherId, doc.date);
      if (winner) return { record: winner, created: false };
      const retry = { ...doc, id: fallbackId(doc.id) };
      await b.insertTeacherAttendance(retry);
      return { record: retry, created: true };
    }
    throw err;
  }
}
async function updateTeacherAttendance(id, patch) { return backend().updateTeacherAttendanceById(id, patch); }
async function removeRecordsByIds(kind, ids) { return backend().removeByIds(kind, ids); }
async function getLeaveDocumentByLeaveId(leaveId) { return backend().getLeaveDocumentByLeaveId(leaveId); }
async function listLeaveDocuments() { return backend().list('leaveDocuments'); }
async function countLeaveDocumentsForStudent(studentId) { return backend().countLeaveDocumentsForStudent(studentId); }
/* Insert-or-replace the one attachment of a leave (student may swap
   the file while the application is still Pending). */
async function saveLeaveDocument(doc) {
  const b = backend();
  const existing = await b.getLeaveDocumentByLeaveId(doc.leaveId);
  if (existing) return b.updateLeaveDocumentById(existing.id, { ...doc, id: existing.id });
  try {
    await b.insertLeaveDocument(doc);
    return doc;
  } catch (err) {
    if (err && err.code === 11000) {
      const winner = await b.getLeaveDocumentByLeaveId(doc.leaveId);
      if (winner) return b.updateLeaveDocumentById(winner.id, { ...doc, id: winner.id });
      const retry = { ...doc, id: fallbackId(doc.id) };
      await b.insertLeaveDocument(retry);
      return retry;
    }
    throw err;
  }
}

/* Phase 10C index migration: the pre-10C lecture unique index has no
   groupId, so MongoDB itself would reject parallel group lectures.
   Drop exactly that old index (matched by key shape) and create the
   group-aware replacement. Existing lectures have no groupId and were
   unique under the old key, so they are unique under the new one. */
async function ensureLectureGroupIndex(mongoose) {
  if (!mongoose || !mongoose.connection || !mongoose.connection.db) return false;
  const coll = mongoose.connection.db.collection('lectures');
  const indexes = await coll.indexes().catch(() => []);
  const old = indexes.find((ix) => ix.unique && JSON.stringify(Object.keys(ix.key || {}))
    === JSON.stringify(['date', 'department', 'session', 'shift', 'subject', 'teacherId']));
  if (old) await coll.dropIndex(old.name);
  await coll.createIndex(
    { date: 1, department: 1, session: 1, shift: 1, subject: 1, teacherId: 1, groupId: 1 },
    { unique: true },
  );
  return true;
}

async function findLectureByKey(fields) { return backend().getLectureByKey(lectureKeyOf(fields)); }
async function getLectureById(id) { return backend().getLectureById(id); }

/* Find-or-create with race resolution: two instances creating the
   same lecture simultaneously collide on a unique index; the loser
   re-reads and returns the winner's record. An id collision (the
   GAP-035 counter race) retries once under a fresh unique id — the
   composite key, not the id, is the lecture's identity. */
async function createLecture(doc) {
  const b = backend();
  const existing = await b.getLectureByKey(lectureKeyOf(doc));
  if (existing) return { lecture: existing, created: false };
  try {
    await b.insertLecture(doc);
    return { lecture: doc, created: true };
  } catch (err) {
    if (err && err.code === 11000) {
      const winner = await b.getLectureByKey(lectureKeyOf(doc));
      if (winner) return { lecture: winner, created: false };
      const retry = { ...doc, id: fallbackId(doc.id) };
      await b.insertLecture(retry);
      return { lecture: retry, created: true };
    }
    throw err;
  }
}

/* Insert one attendance record. A (lectureId, studentId) conflict —
   including a simultaneous duplicate request — returns the existing
   record with inserted:false, which the handlers translate into the
   "already marked" response. Never throws for a duplicate pair. */
async function insertAttendance(doc) {
  const b = backend();
  try {
    await b.insertAttendance(doc);
    return { record: doc, inserted: true };
  } catch (err) {
    if (err && err.code === 11000) {
      const existing = await b.getAttendance(doc.lectureId, doc.studentId);
      if (existing) return { record: existing, inserted: false };
      const retry = { ...doc, id: fallbackId(doc.id) };
      await b.insertAttendance(retry);
      return { record: retry, inserted: true };
    }
    throw err;
  }
}

async function findAttendance(lectureId, studentId) { return withAttendanceReadDefaults(await backend().getAttendance(lectureId, studentId)); }
async function attendanceForLecture(lectureId) { return (await backend().listAttendanceForLecture(lectureId)).map(withAttendanceReadDefaults); }
async function attendanceForStudent(studentId) { return (await backend().listAttendanceForStudent(studentId)).map(withAttendanceReadDefaults); }
async function updateAttendance(id, patch) { return backend().updateAttendanceById(id, patch); }
async function removeAttendance(id) { return backend().removeAttendanceById(id); }
async function updateLecture(id, patch) { return backend().updateLectureById(id, patch); }
async function removeLecture(id) { return backend().removeLectureById(id); }

/* Phase 4 lifecycle defaults for a lecture record. A lecture created
   before the lifecycle existed carries no status: it was held and
   marked in the old flow, so its truthful status is Closed. Only
   UNDEFINED fields are filled — a record that already carries any
   lifecycle field is left exactly as it is. */
function lectureLifecycleDefaults(l) {
  const patch = {};
  if (l.status === undefined) patch.status = 'Closed';
  if (l.timetableId === undefined) patch.timetableId = null;
  if (l.startTime === undefined) patch.startTime = null;
  if (l.endTime === undefined) patch.endTime = null;
  if (l.room === undefined) patch.room = null;
  if (l.openedBy === undefined) patch.openedBy = null;
  if (l.openedAt === undefined) patch.openedAt = null;
  if (l.closedBy === undefined) patch.closedBy = null;
  if (l.closedAt === undefined) patch.closedAt = null;
  if (l.closeSummary === undefined) patch.closeSummary = null;
  if (l.cancelReason === undefined) patch.cancelReason = null;
  if (l.reopenHistory === undefined) patch.reopenHistory = [];
  return patch;
}

/* One-time, idempotent Phase 4 backfill: every stored lecture gains
   the lifecycle fields above. Runs at store init (after the records
   migration); on later boots it finds nothing to patch. Returns the
   number of lectures patched. */
async function backfillLectureLifecycle() {
  const b = backend();
  if (typeof b.updateLectureById !== 'function') return 0;
  let patched = 0;
  /* Perf: on Mongo, ask only for lectures missing lifecycle status
     instead of listing the whole collection on every cold start. */
  const candidates = (b === mongoBackend && LectureModel)
    ? (await LectureModel.find({ status: { $exists: false } }).lean()).map(strip)
    : await b.list('lectures');
  for (const l of candidates) {
    const patch = lectureLifecycleDefaults(l);
    if (Object.keys(patch).length) { await b.updateLectureById(l.id, patch); patched++; }
  }
  return patched;
}

async function appendAudit(entry) {
  const b = backend();
  try {
    await b.insertAudit(entry);
    return entry;
  } catch (err) {
    if (err && err.code === 11000) {
      const retry = { ...entry, id: fallbackId(entry.id) };
      await b.insertAudit(retry);
      return retry;
    }
    throw err;
  }
}

async function counts() {
  const b = backend();
  /* Perf (2026-12-10): parallel — this runs on every cold start, and
     six sequential Atlas round trips were pure added latency. */
  const [lectures, attendance, audit, offerings, teachingAssignments, teacherAttendance, leaveDocuments] = await Promise.all([
    b.count('lectures'), b.count('attendance'), b.count('audit'),
    b.count('offerings'), b.count('teachingAssignments'), b.count('teacherAttendance'),
    b.count('leaveDocuments'),
  ]);
  return { lectures, attendance, audit, offerings, teachingAssignments, teacherAttendance, leaveDocuments };
}

/* Perf: newest N audit entries without loading the whole collection
   (the dashboard activity feed needs 3; listAudit() shipped all). */
async function listRecentAudit(limit = 3) {
  const b = backend();
  if (b === mongoBackend && AuditModel) {
    const docs = await AuditModel.find({}).sort({ seq: -1 }).limit(limit).lean();
    return docs.map(strip);
  }
  return (await b.list('audit')).slice().reverse().slice(0, limit);
}

/* Replace all three record sets (demo reset in mongo mode; restore
   tooling). In doc mode this simply re-points the document arrays. */
async function replaceAll({ lectures = [], attendance = [], audit = [], offerings = [], teachingAssignments = [], teacherAttendance = [], leaveDocuments = [] }) {
  const b = backend();
  if (b === docBackend) {
    const db = docSource.getDB();
    db.lectures = lectures; db.attendance = attendance; db.audit = audit; db.offerings = offerings; db.teachingAssignments = teachingAssignments; db.teacherAttendance = teacherAttendance; db.leaveDocuments = leaveDocuments;
    docSource.persist();
    return;
  }
  await b.clear('lectures'); await b.clear('attendance'); await b.clear('audit'); await b.clear('offerings'); await b.clear('teachingAssignments'); await b.clear('teacherAttendance'); await b.clear('leaveDocuments');
  for (const l of lectures) await b.insertLecture(l);
  for (const a of attendance) { const r = await insertAttendance(a); if (!r.inserted) continue; }
  for (const e of audit) await appendAudit(e);
  for (const o of offerings) { try { await b.insertOffering({ ...o, offeringKey: offeringKeyOf(o) }); } catch (err) { if (!err || err.code !== 11000) throw err; } }
  for (const a of teachingAssignments) { try { await b.insertTeachingAssignment({ ...a, teachingAssignmentKey: teachingAssignmentKeyOf(a) }); } catch (err) { if (!err || err.code !== 11000) throw err; } }
  for (const a of teacherAttendance) { try { await b.insertTeacherAttendance(a); } catch (err) { if (!err || err.code !== 11000) throw err; } }
  for (const d of leaveDocuments) { try { await b.insertLeaveDocument(d); } catch (err) { if (!err || err.code !== 11000) throw err; } }
}

/* ---------------------------- migration ---------------------------- */
/* Copy the document's embedded arrays into the collections. See the
   header for the duplicate-resolution rules. Idempotent: anything
   already present (by lecture key / id, attendance pair, audit id)
   is skipped, so a crashed or repeated run converges. */
async function migrateFrom(source) {
  const b = backend();
  if (b === docBackend) return null;
  const report = {
    lectures: { in: 0, out: 0, merged: 0 },
    attendance: { in: 0, out: 0, duplicatesResolved: 0, duplicateIds: [] },
    audit: { in: 0, out: 0 },
    offerings: { in: 0, out: 0 },
    teachingAssignments: { in: 0, out: 0 },
    teacherAttendance: { in: 0, out: 0 },
  };
  const idRemap = new Map();
  const seenKeys = new Map();
  for (const lec of source.lectures || []) {
    report.lectures.in++;
    const key = lectureKeyOf(lec);
    if (seenKeys.has(key)) { idRemap.set(lec.id, seenKeys.get(key)); report.lectures.merged++; continue; }
    const existing = (await b.getLectureByKey(key)) || (await b.getLectureById(lec.id));
    if (existing) {
      seenKeys.set(key, existing.id);
      if (existing.id !== lec.id) idRemap.set(lec.id, existing.id);
      report.lectures.out++;
      continue;
    }
    await b.insertLecture(lec);
    seenKeys.set(key, lec.id);
    report.lectures.out++;
  }
  const seenPairs = new Set((await b.list('attendance')).map((a) => pairOf(a.lectureId, a.studentId)));
  for (const rec of source.attendance || []) {
    report.attendance.in++;
    const lectureId = idRemap.get(rec.lectureId) || rec.lectureId;
    const pair = pairOf(lectureId, rec.studentId);
    if (seenPairs.has(pair)) {
      report.attendance.duplicatesResolved++;
      if (report.attendance.duplicateIds.length < 50) report.attendance.duplicateIds.push(rec.id);
      continue;
    }
    await b.insertAttendance({ ...rec, lectureId });
    seenPairs.add(pair);
    report.attendance.out++;
  }
  const seenOfferings = new Set((await b.list('offerings')).map((o) => o.id));
  for (const o of source.offerings || []) {
    report.offerings.in++;
    if (seenOfferings.has(o.id)) { report.offerings.out++; continue; }
    try {
      await b.insertOffering({ ...o, offeringKey: offeringKeyOf(o) });
      seenOfferings.add(o.id);
      report.offerings.out++;
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
      /* An active duplicate already lives in the collection — the
         collection copy wins, exactly like attendance pairs. */
      report.offerings.out++;
    }
  }
  const seenTeachingAssignments = new Set((await b.list('teachingAssignments')).map((a) => a.id));
  for (const a of source.teachingAssignments || []) {
    report.teachingAssignments.in++;
    if (seenTeachingAssignments.has(a.id)) { report.teachingAssignments.out++; continue; }
    try {
      await b.insertTeachingAssignment({ ...a, teachingAssignmentKey: teachingAssignmentKeyOf(a) });
      seenTeachingAssignments.add(a.id);
      report.teachingAssignments.out++;
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
      report.teachingAssignments.out++;
    }
  }
  const seenTeacherAttendance = new Set((await b.list('teacherAttendance')).map((a) => a.id));
  for (const a of source.teacherAttendance || []) {
    report.teacherAttendance.in++;
    if (seenTeacherAttendance.has(a.id)) { report.teacherAttendance.out++; continue; }
    try {
      await b.insertTeacherAttendance(a);
      seenTeacherAttendance.add(a.id);
      report.teacherAttendance.out++;
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
      report.teacherAttendance.out++;
    }
  }
  const seenAudit = new Set((await b.list('audit')).map((a) => a.id));
  for (const e of source.audit || []) {
    report.audit.in++;
    if (seenAudit.has(e.id)) continue;
    await b.insertAudit(e);
    seenAudit.add(e.id);
    report.audit.out++;
  }
  return report;
}

/* Verify the collections hold exactly what a source document holds
   (after duplicate resolution). Returns per-kind expected/actual. */
async function verifyAgainst(source) {
  const b = backend();
  const uniqLectures = new Set((source.lectures || []).map(lectureKeyOf)).size;
  const lecIds = new Map();
  (source.lectures || []).forEach((l) => { if (!lecIds.has(lectureKeyOf(l))) lecIds.set(lectureKeyOf(l), l.id); });
  const pairs = new Set((source.attendance || []).map((a) => {
    const lec = (source.lectures || []).find((l) => l.id === a.lectureId);
    const key = lec ? lectureKeyOf(lec) : null;
    const mapped = key && lecIds.get(key) ? lecIds.get(key) : a.lectureId;
    return pairOf(mapped, a.studentId);
  }));
  const auditIds = new Set((source.audit || []).map((a) => a.id));
  const offeringIds = new Set((source.offerings || []).map((o) => o.id));
  const teachingAssignmentIds = new Set((source.teachingAssignments || []).map((a) => a.id));
  const teacherAttendanceIds = new Set((source.teacherAttendance || []).map((a) => a.id));
  const expected = {
    lectures: uniqLectures,
    attendance: pairs.size,
    audit: auditIds.size,
    offerings: offeringIds.size,
    teachingAssignments: teachingAssignmentIds.size,
    teacherAttendance: teacherAttendanceIds.size,
  };
  const actual = await counts();
  /* Phase 6 correction: "verified" means every record the document
     holds is PRESENT in the collections (subset), not exact count
     equality. Post-migration records — new lectures, marks and audit
     entries such as the Phase 6 login events — live ONLY in the
     collections, so exact equality could never hold again after
     go-live and the stamp reported verified:false forever despite a
     sound migration (observed live 2026-12-09 once audit entries
     began accumulating in the collection). */
  const [colLectures, colAttendance, colAudit, colOfferings, colTeachingAssignments, colTeacherAttendance] = await Promise.all([b.list('lectures'), b.list('attendance'), b.list('audit'), b.list('offerings'), b.list('teachingAssignments'), b.list('teacherAttendance')]);
  const colLectureKeys = new Set((colLectures || []).map(lectureKeyOf));
  const colPairs = new Set((colAttendance || []).map((a) => pairOf(a.lectureId, a.studentId)));
  const colAuditIds = new Set((colAudit || []).map((a) => a.id));
  const colOfferingIds = new Set((colOfferings || []).map((o) => o.id));
  const colTeachingAssignmentIds = new Set((colTeachingAssignments || []).map((a) => a.id));
  const colTeacherAttendanceIds = new Set((colTeacherAttendance || []).map((a) => a.id));
  const match =
    [...new Set((source.lectures || []).map(lectureKeyOf))].every((k) => colLectureKeys.has(k)) &&
    [...pairs].every((p) => colPairs.has(p)) &&
    [...auditIds].every((id) => colAuditIds.has(id)) &&
    [...offeringIds].every((id) => colOfferingIds.has(id)) &&
    [...teachingAssignmentIds].every((id) => colTeachingAssignmentIds.has(id)) &&
    [...teacherAttendanceIds].every((id) => colTeacherAttendanceIds.has(id));
  return { match, expected, actual };
}

/* ---- Owner-approved DB migration (2026-12-16) ----
   1. Lecture identity v2: backfill slotKey (additive), create
      uniq_lecture_identity_v2, then drop the old 7-field index.
   2. Identity collections (students/teachers/admins) carrying ONLY
      identity fields (never password hashes) with the plan's unique
      indexes; the main document stays the source of truth and these
      are synced mirrors, so a duplicate identity is rejected by
      MongoDB at sync time as well as by the app-level guards.
   3. Digital-attendance collections (decisions/checkins/challenges/
      devices) with the plan's unique indexes, synced the same way;
      GPS stays OFF — this only hardens storage.
   Idempotent; safe on every boot. Rollback: drop the new indexes /
   mirror collections and redeploy the previous key function —
   slotKey/emailNormalized are additive and harmless to keep. */
const emailNormalizedOf = (v) => String(v || '').trim().toLowerCase();
function buildIdentityDocs(data) {
  const d = data || {};
  return {
    students: (d.students || []).map((x) => ({ id: x.id, collegeRoll: x.collegeRoll || '', gcRoll: x.gcRoll || '', emailNormalized: emailNormalizedOf(x.email), active: x.active !== false })),
    teachers: (d.teachers || []).map((x) => ({ id: x.id || x.teacherId, teacherId: x.teacherId || '', emailNormalized: emailNormalizedOf(x.email), active: x.active !== false })),
    admins: (d.admins || []).map((x) => ({ id: x.id || x.loginId, loginId: x.loginId || '', emailNormalized: emailNormalizedOf(x.email), role: x.role || '' })),
    attendancedecisions: (d.attendanceDecisions || []).map((x) => ({ ...x })),
    attendancecheckins: (d.attendanceCheckIns || []).map((x) => ({ ...x })),
    attendancechallenges: (d.attendanceChallenges || []).map((x) => ({ ...x })),
    studentdevices: (d.studentDevices || []).map((x) => ({
      ...x,
      publicKeyFingerprint: x.publicKeyFingerprint || (x.publicKey ? crypto.createHash('sha256').update(String(x.publicKey)).digest('hex') : ''),
    })),
  };
}
const MIGRATION_INDEXES = [
  ['students', { collegeRoll: 1 }, { unique: true, name: 'uniq_student_college_roll' }],
  ['students', { gcRoll: 1 }, { unique: true, name: 'uniq_student_gc_roll', partialFilterExpression: { gcRoll: { $type: 'string', $gt: '' } } }],
  ['students', { emailNormalized: 1 }, { unique: true, name: 'uniq_student_email', partialFilterExpression: { emailNormalized: { $type: 'string', $gt: '' } } }],
  ['teachers', { teacherId: 1 }, { unique: true, name: 'uniq_teacher_id' }],
  ['teachers', { emailNormalized: 1 }, { unique: true, name: 'uniq_teacher_email', partialFilterExpression: { emailNormalized: { $type: 'string', $gt: '' } } }],
  ['admins', { loginId: 1 }, { unique: true, name: 'uniq_admin_login_id' }],
  ['admins', { emailNormalized: 1 }, { unique: true, name: 'uniq_admin_email', partialFilterExpression: { emailNormalized: { $type: 'string', $gt: '' } } }],
  ['attendancedecisions', { lectureId: 1, studentId: 1 }, { unique: true, name: 'uniq_decision_lecture_student' }],
  ['attendancecheckins', { studentId: 1, idempotencyKey: 1 }, { unique: true, name: 'uniq_checkin_student_idempotency', partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } } }],
  ['attendancechallenges', { id: 1 }, { unique: true, name: 'uniq_challenge_id' }],
  ['studentdevices', { publicKeyFingerprint: 1 }, { unique: true, name: 'uniq_device_public_key', partialFilterExpression: { status: { $ne: 'Revoked' }, publicKeyFingerprint: { $type: 'string', $gt: '' } } }],
];
async function syncIdentityAndDigital(mongoose, data) {
  if (!mongoose || !mongoose.connection || !mongoose.connection.db) return null;
  const db = mongoose.connection.db;
  const docs = buildIdentityDocs(data);
  const report = {};
  for (const [coll, rows] of Object.entries(docs)) {
    const c = db.collection(coll);
    let upserted = 0;
    for (const row of rows) {
      if (!row.id) continue;
      await c.updateOne({ id: row.id }, { $set: row }, { upsert: true });
      upserted++;
    }
    /* Identity mirrors follow deletions in the main document;
       digital history mirrors never delete. */
    if (['students', 'teachers', 'admins'].includes(coll)) {
      const ids = rows.map((r) => r.id).filter(Boolean);
      await c.deleteMany(ids.length ? { id: { $nin: ids } } : {});
    }
    report[coll] = upserted;
  }
  for (const [coll, key, opts] of MIGRATION_INDEXES) {
    await db.collection(coll).createIndex(key, opts);
  }
  return report;
}
async function ensureLectureIdentityV2(mongoose) {
  if (!mongoose || !mongoose.connection || !mongoose.connection.db) return null;
  const coll = mongoose.connection.db.collection('lectures');
  const missing = await coll.find({ slotKey: { $exists: false } }).toArray();
  for (const l of missing) {
    await coll.updateOne({ _id: l._id }, { $set: { slotKey: slotKeyOf(l) } });
  }
  await coll.createIndex(
    { date: 1, department: 1, session: 1, shift: 1, subject: 1, teacherId: 1, groupId: 1, slotKey: 1 },
    { unique: true, name: 'uniq_lecture_identity_v2' },
  );
  const indexes = await coll.indexes().catch(() => []);
  const old = indexes.find((ix) => ix.unique && JSON.stringify(Object.keys(ix.key || {}))
    === JSON.stringify(['date', 'department', 'session', 'shift', 'subject', 'teacherId', 'groupId']));
  if (old) await coll.dropIndex(old.name);
  return { backfilled: missing.length, droppedOldIndex: old ? old.name : null };
}


module.exports = {
  bindDocSource, bindMongo, setLegacyMode, mode, lectureKeyOf, lectureBaseKeyOf, slotKeyOf, buildIdentityDocs, syncIdentityAndDigital, ensureLectureIdentityV2, MIGRATION_INDEXES, offeringKeyOf, teachingAssignmentKeyOf, ensureLectureGroupIndex,
  listLectures, listAttendance, listAudit, listRecentAudit, listOfferings, getOfferingById, createOffering, updateOffering,
  listTeachingAssignments, getTeachingAssignmentById, createTeachingAssignment, updateTeachingAssignment, removeRecordsByIds,
  listTeacherAttendance, getTeacherAttendance, createTeacherAttendance, updateTeacherAttendance, teacherAttendanceKeyOf,
  getLeaveDocumentByLeaveId, listLeaveDocuments, saveLeaveDocument, countLeaveDocumentsForStudent,
  findLectureByKey, getLectureById, createLecture,
  findAttendance, attendanceForLecture, attendanceForStudent, insertAttendance, updateAttendance, removeAttendance,
  updateLecture, removeLecture, lectureLifecycleDefaults, backfillLectureLifecycle,
  appendAudit, counts, replaceAll, migrateFrom, verifyAgainst,
  /* Test seam: inject a backend with mongo-identical unique-key
     semantics (see server/test), or restore the default with null.
     Production code never calls this. */
  _setBackendForTest: (b) => { testBackend = b || null; },
  _docBackend: docBackend,
};
