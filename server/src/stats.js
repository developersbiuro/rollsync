'use strict';
const { parsePagination, paginate, applySort } = require('./pagination');

/* ------------------------------------------------------------------ */
/* Shared attendance computation — ONE implementation of the college  */
/* policy, used by the overview, defaulters, student summary, the     */
/* reports query and every export, so all of them always agree.       */
/*                                                                    */
/*   Attendance % = (Present + Late) / Eligible Lectures × 100        */
/*                                                                    */
/* Eligible Lectures for a student = lectures held for his class      */
/* scope (Department + Session + Shift) that have at least one        */
/* attendance record (i.e. the lecture actually took place),          */
/* EXCLUDING lectures on dates covered by his APPROVED leave          */
/* (pending / rejected leave has no effect), and excluding lectures   */
/* held after his deactivation date, if he was deactivated.           */
/* Phase 4: Cancelled lectures and not-yet-held Scheduled lectures    */
/* are never eligible (see isEligible).                               */
/* A held, eligible lecture with no record for the student counts in  */
/* the denominator and is reported as "Not Marked".                   */
/* ------------------------------------------------------------------ */

/* Phase 5: the two Admin-configurable attendance policies. Both
   default to the behaviour the system has always had (Late counts as
   attended; approved leave removes its lectures from the eligible
   denominator), so an untouched settings record changes nothing.
   This helper is the ONLY place the settings are read — every
   surface (overview, defaulters, student summary, reports, exports)
   computes through the functions below and therefore follows. */
function policyOf(db) {
  const s = (db && db.settings) || {};
  return {
    lateCountsAsAttended: s.lateCountsAsAttended !== false,
    excludeApprovedLeave: s.excludeApprovedLeave !== false,
  };
}

function pct(attended, eligible) {
  return eligible ? Math.round((attended / eligible) * 1000) / 10 : 0;
}
/* A7: threshold decisions use the EXACT ratio, never the rounded
   display percentage (74.96% displays as 75.0 but is below 75).
   Exactly at the threshold meets it (75% is NOT a defaulter). */
function meetsThreshold(attended, eligible, threshold) {
  if (!eligible) return false;
  const t = Number(threshold);
  if (!Number.isFinite(t)) return false;
  return Number(attended) * 10000 >= Math.round(t * 100) * Number(eligible);
}
const belowThreshold = (attended, eligible, threshold) => eligible > 0 && !meetsThreshold(attended, eligible, threshold);

const scopeKey = (x) => `${x.department}|${x.session}|${x.shift}`;
/* Phase 10C exact class scope: legacy lectures (no programme/semester/
   group recorded) keep the historic department+session+shift rule, so
   existing totals cannot move. A lecture that DOES record programme,
   semester or group (timetable/demo lectures) only counts for students
   of that exact programme/semester/group — parallel groups in the
   college timetable must never inflate each other's denominators. */
const sameScope = (a, b) => a.department === b.department && a.session === b.session && a.shift === b.shift
  && (!a.programme || !b.program || a.programme === b.program)
  && (!a.semester || !b.semester || a.semester === b.semester)
  && (!a.groupId || a.groupId === b.groupId);

/* Every date from `from` to `to` inclusive (YYYY-MM-DD), capped so a
   malformed leave range can never loop forever. */
function eachDate(from, to) {
  const out = [];
  if (!from || !to || to < from) return out;
  const d = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  while (d <= end && out.length <= 366) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/* Precomputed lookups over the whole database. */
function buildIndex(db) {
  const policy = policyOf(db);
  const recMap = new Map(); // `${lectureId}|${studentId}` -> attendance record
  const heldLectureIds = new Set(); // lectures that actually took place
  (db.attendance || []).forEach((a) => {
    recMap.set(`${a.lectureId}|${a.studentId}`, a);
    heldLectureIds.add(a.lectureId);
  });
  const leaveDates = new Map(); // studentId -> Set of approved-leave dates
  /* Phase 5 policy: when the Admin switches "exclude approved leave"
     OFF, approved-leave dates no longer remove lectures from the
     denominator — the set simply stays empty and the Leave records
     count as (unattended) eligible rows like any other status. */
  if (policy.excludeApprovedLeave) {
    (db.leaves || []).filter((l) => l.status === 'Approved').forEach((l) => {
      if (!leaveDates.has(l.studentId)) leaveDates.set(l.studentId, new Set());
      const set = leaveDates.get(l.studentId);
      eachDate(l.fromDate, l.toDate).forEach((d) => set.add(d));
    });
  }
  return { recMap, heldLectureIds, leaveDates };
}

function isEligible(idx, student, lecture) {
  /* Phase 4 lifecycle: a Cancelled lecture is not an attendance
     session at all, and a Scheduled lecture has not been held yet —
     neither ever enters a denominator. (A record created before the
     lifecycle existed carries no status; it was held and marked under
     the old flow, so it reads as Closed.) Open and Closed lectures
     count exactly as lectures always have: once the lecture actually
     took place (at least one attendance record exists). */
  const status = lecture.status || 'Closed';
  if (status === 'Cancelled' || status === 'Scheduled') return false;
  if (!idx.heldLectureIds.has(lecture.id)) return false;
  const leaveSet = idx.leaveDates.get(student.id);
  if (leaveSet && leaveSet.has(lecture.date)) return false;
  if (student.deactivatedAt && lecture.date > String(student.deactivatedAt).slice(0, 10)) return false;
  /* B3: lectures inside a past deactivation period never re-enter the
     denominator after reactivation. */
  for (const p of student.deactivationPeriods || []) {
    if (p && p.from && lecture.date > p.from && (!p.to || lecture.date < p.to)) return false;
  }
  return true;
}

/* Dashboard scaling (2026-12-11): a lecture can only ever produce a
   row for a student when department+session+shift match (both the
   sameScope branch and the real-record branch of studentRows require
   it), so lectures are bucketed once by that scope key and each
   student scans only his own bucket instead of every lecture in the
   college. At 2,008 students / 752 lectures the old full scan ran
   per student per aggregate (overview + class-wise + teacher-wise)
   and cost ~6 s; bucketed, the same numbers cost milliseconds.
   Semantics are unchanged — the per-lecture checks below are the
   exact original ones, applied to the bucket. */
function makeRowIndex(lectures) {
  const byScope = new Map();
  (lectures || []).forEach((l) => {
    const k = scopeKey(l);
    if (!byScope.has(k)) byScope.set(k, []);
    byScope.get(k).push(l);
  });
  return { byScope };
}

/* One row per eligible lecture for this student (from the given lecture
   list, which the caller has already filtered). Status is the record's
   status, or "Not Marked" when the lecture was held but this student
   has no record in it. */
function studentRowsIndexed(idx, student, rowIndex) {
  const rows = [];
  const lectures = rowIndex.byScope.get(scopeKey(student)) || [];
  lectures.forEach((l) => {
    const rec = idx.recMap.get(`${l.id}|${student.id}`);
    /* A real attendance record is history: it stays eligible even if
       the student was later promoted / moved group (the lecture's own
       semester snapshot attributes the row). Exact programme/semester/
       group matching governs only the no-record "Not Marked" rows, so
       parallel demo groups never enter each other's denominators. */
    if (!sameScope(l, student) && !(rec && l.department === student.department
      && l.session === student.session && l.shift === student.shift)) return;
    /* Demo isolation (10C): demo students must not inherit legacy
       lectures' denominators (department+session+shift alone would
       match), and real students must not enter demo lectures. A real
       attendance record still counts either way. */
    if (!rec && !!student.demoData !== !!l.demoData) return;
    if (!isEligible(idx, student, l)) return;
    rows.push({ lecture: l, status: rec ? rec.status : 'Not Marked', record: rec || null });
  });
  return rows;
}

function studentRows(idx, student, lectures) {
  return studentRowsIndexed(idx, student, makeRowIndex(lectures));
}

/* Counter form of summarise(): aggregates accumulate counts instead
   of retaining every row object (60k rows at college scale). */
function emptyCounts() {
  return { present: 0, late: 0, absent: 0, leave: 0, notMarked: 0, eligible: 0 };
}
function addStatus(counts, status) {
  counts.eligible++;
  if (status === 'Present') counts.present++;
  else if (status === 'Late') counts.late++;
  else if (status === 'Absent') counts.absent++;
  else if (status === 'Leave') counts.leave++;
  else counts.notMarked++;
}
function countsAgg(counts, policy) {
  const lateCounts = !policy || policy.lateCountsAsAttended !== false;
  const attended = counts.present + (lateCounts ? counts.late : 0);
  return { ...counts, attended, percentage: pct(attended, counts.eligible) };
}

function summarise(rows, policy) {
  const lateCounts = !policy || policy.lateCountsAsAttended !== false;
  const s = { present: 0, late: 0, absent: 0, leave: 0, notMarked: 0, eligible: rows.length, attended: 0, percentage: 0 };
  rows.forEach((r) => {
    if (r.status === 'Present') s.present++;
    else if (r.status === 'Late') s.late++;
    else if (r.status === 'Absent') s.absent++;
    else if (r.status === 'Leave') s.leave++;
    else s.notMarked++;
  });
  /* Phase 5 policy: Late joins the numerator only when the Admin's
     "Late counts as attended" setting is on (the default). */
  s.attended = s.present + (lateCounts ? s.late : 0);
  s.percentage = pct(s.attended, s.eligible);
  return s;
}

/* Per-student stats over an already-filtered lecture list. */
function studentStats(db, idx, student, lectures) {
  return summarise(studentRows(idx, student, lectures), policyOf(db));
}

/* ------------------------- Reports query -------------------------- */
/* The single computation behind GET /api/reports/query and all       */
/* exports. `actorTeacherId` (from the caller's session token) forces */
/* teacher scoping; an admin passes null.                             */
function runReportQuery(db, filters = {}, actorTeacherId = null) {
  const idx = buildIndex(db);
  const policy = policyOf(db);
  const f = {
    from: filters.from || '', to: filters.to || '',
    department: filters.department || '', session: filters.session || '',
    semester: filters.semester || '', shift: filters.shift || '',
    subject: filters.subject || '', status: filters.status || '',
    collegeRoll: String(filters.collegeRoll || '').trim(),
  };
  const teacherFilter = actorTeacherId || filters.teacherId || '';

  const lecturePasses = (l, ignoreTeacher) =>
    (!f.from || l.date >= f.from) && (!f.to || l.date <= f.to) &&
    (!f.department || l.department === f.department) &&
    (!f.session || l.session === f.session) &&
    (!f.shift || l.shift === f.shift) &&
    (!f.subject || l.subject === f.subject) &&
    (ignoreTeacher || !teacherFilter || l.teacherId === teacherFilter);

  const lectures = db.lectures.filter((l) => lecturePasses(l, false));
  /* Phase 7 (G-12): the semester FILTER no longer matches the
     student's CURRENT semester. It matches the semester OF THE
     LECTURE each row came from (lecture.semester; lectures created
     before semesters were recorded fall back to the student's
     current semester for that row). After a class promotion, its
     past-semester rows therefore stay in the old semester's report
     instead of moving with the students. */
  const rowSemester = (lecture, s) => lecture.semester || s.semester || '7th';
  const students = db.students.filter((s) =>
    (!f.department || s.department === f.department) &&
    (!f.session || s.session === f.session) &&
    (!f.shift || s.shift === f.shift) &&
    (!f.collegeRoll || s.collegeRoll === f.collegeRoll));

  const detailedAll = [];
  const summary = [];
  const rowIndex = makeRowIndex(lectures);
  students.forEach((s) => {
    /* A student belongs in the summary when his class actually had
       lectures inside the filtered set — in an empty range (e.g. a
       future month) nobody is reported, while a student whose lectures
       were all excluded by approved leave still appears with 0. With
       a semester filter, "his lectures" means lectures OF that
       semester (per-lecture semester, fallback above). */
    if (!lectures.some((l) => (sameScope(l, s) || idx.recMap.has(`${l.id}|${s.id}`)) && (!f.semester || rowSemester(l, s) === f.semester))) return;
    const rows = studentRowsIndexed(idx, s, rowIndex)
      .filter((r) => !f.semester || rowSemester(r.lecture, s) === f.semester);
    const agg = summarise(rows, policy);
    summary.push({
      /* phone: staff-only report surface (requireReportAccess) so the
         Defaulter report's "WhatsApp par bhejein" button can open the
         staff member's own WhatsApp. Exports use explicit columns
         (exports.js summaryRow) — phone never lands in a download. */
      studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll, phone: s.phone || '',
      department: s.department, session: s.session, semester: s.semester || '7th', shift: s.shift,
      present: agg.present, late: agg.late, absent: agg.absent, leave: agg.leave,
      notMarked: agg.notMarked, eligible: agg.eligible, attended: agg.attended, percentage: agg.percentage,
    });
    rows.forEach((r) => detailedAll.push({
      lectureId: r.lecture.id, date: r.lecture.date, subject: r.lecture.subject,
      teacherId: r.lecture.teacherId, teacherName: r.lecture.teacherName || '',
      department: r.lecture.department, session: r.lecture.session, shift: r.lecture.shift,
      studentId: s.id, studentName: s.name, collegeRoll: s.collegeRoll, phone: s.phone || '',
      /* Phase 6 (promotion safety): a detailed row reports the
         LECTURE's semester when the lecture carries one (Phase 4
         timetable-generated lectures do), so promoting a class to
         the next semester never rewrites its past-semester report
         rows. Lectures created before semesters were recorded fall
         back to the student's semester, as before. */
      semester: r.lecture.semester || s.semester || '7th',
      status: r.status,
      /* Phase 7 (G-10): how and when the mark was made. Records
         created before method/markedAt existed read as 'Unknown' /
         null here (the records layer's read defaults) — stored data
         is never rewritten. "Not Marked" rows have no record at
         all, so both stay null. */
      method: r.record ? (r.record.method || 'Unknown') : null,
      markedAt: r.record ? (r.record.markedAt || null) : null,
    }));
  });
  detailedAll.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.subject.localeCompare(b.subject) || a.studentName.localeCompare(b.studentName)));
  summary.sort((a, b) => a.studentName.localeCompare(b.studentName));

  const detailed = f.status ? detailedAll.filter((r) => r.status === f.status) : detailedAll;

  /* Teacher-wise: computed over lectures WITHOUT the teacherId filter
     (so an admin sees every teacher), but a teacher actor stays scoped
     to his own lectures only. */
  const lecturesForTeachers = db.lectures.filter((l) => lecturePasses(l, !actorTeacherId));
  const teacherWiseMap = new Map();
  lecturesForTeachers.forEach((l) => {
    if (!teacherWiseMap.has(l.teacherId)) {
      teacherWiseMap.set(l.teacherId, { teacherId: l.teacherId, teacherName: l.teacherName || '', lectures: 0, rows: [] });
    }
    teacherWiseMap.get(l.teacherId).lectures++;
  });
  const teacherRowIndex = makeRowIndex(lecturesForTeachers);
  students.forEach((s) => {
    studentRowsIndexed(idx, s, teacherRowIndex)
      .filter((r) => !f.semester || rowSemester(r.lecture, s) === f.semester)
      .forEach((r) => {
        const t = teacherWiseMap.get(r.lecture.teacherId);
        if (t) t.rows.push(r);
      });
  });
  const teacherWise = [...teacherWiseMap.values()].map((t) => {
    const agg = summarise(t.rows, policy);
    return {
      teacherId: t.teacherId, teacherName: t.teacherName, lectures: t.lectures,
      present: agg.present, late: agg.late, absent: agg.absent, leave: agg.leave,
      eligible: agg.eligible, percentage: agg.percentage,
    };
  }).sort((a, b) => a.teacherName.localeCompare(b.teacherName));

  /* Monthly aggregates over all eligible rows (status filter does not
     distort the monthly trend). */
  const monthMap = new Map();
  detailedAll.forEach((r) => {
    const m = r.date.slice(0, 7);
    if (!monthMap.has(m)) monthMap.set(m, { month: m, lectureIds: new Set(), rows: [] });
    const e = monthMap.get(m);
    e.lectureIds.add(r.lectureId);
    e.rows.push(r);
  });
  const monthly = [...monthMap.values()].map((e) => {
    const agg = summarise(e.rows.map((r) => ({ status: r.status })), policy);
    return {
      month: e.month, lectures: e.lectureIds.size,
      present: agg.present, late: agg.late, absent: agg.absent, leave: agg.leave,
      notMarked: agg.notMarked, eligible: agg.eligible, percentage: agg.percentage,
    };
  }).sort((a, b) => (a.month < b.month ? -1 : 1));

  /* Phase 7 (G-12): semester-wise aggregates, grouped by the
     LECTURE's semester (each detailed row already carries it), in
     the same shape as the monthly aggregates — so the Semester view
     and the semester export attribute past rows to the semester the
     lectures were actually held in, never to the student's current
     (possibly promoted) semester. */
  const semMap = new Map();
  detailedAll.forEach((r) => {
    const sem = r.semester || '7th';
    if (!semMap.has(sem)) semMap.set(sem, { semester: sem, lectureIds: new Set(), rows: [] });
    const e = semMap.get(sem);
    e.lectureIds.add(r.lectureId);
    e.rows.push(r);
  });
  const semesterWise = [...semMap.values()].map((e) => {
    const agg = summarise(e.rows.map((r) => ({ status: r.status })), policy);
    return {
      semester: e.semester, lectures: e.lectureIds.size,
      present: agg.present, late: agg.late, absent: agg.absent, leave: agg.leave,
      notMarked: agg.notMarked, eligible: agg.eligible, percentage: agg.percentage,
    };
  }).sort((a, b) => a.semester.localeCompare(b.semester, undefined, { numeric: true }));

  const totalsAgg = summarise(detailedAll.map((r) => ({ status: r.status })), policy);
  const threshold = Number.isFinite(Number(filters.threshold)) ? Number(filters.threshold) : 75;

  /* Phase 7 (G-19): documented safety cap on the detailed rows sent
     to a client — beyond 10,000 rows the response is truncated and
     flagged (`truncated: true`) rather than streamed unbounded;
     summary/aggregates/totals always cover the FULL result.
     Phase C (item 10): when the caller asks for a page
     (page/pageSize), ONLY the detailed rows are searched, sorted
     and paginated server-side — summary/teacherWise/monthly/
     semesterWise/totals still cover the full filtered result, so
     Reports Center groupings and exports (which never send page
     parameters) are byte-for-byte the historic shape. */
  const DETAILED_CAP = 10000;
  let detailedOut = detailed;
  const search = String(filters.search || '').trim().toLowerCase();
  if (search) {
    detailedOut = detailedOut.filter((r) =>
      `${r.studentName || ''} ${r.collegeRoll || ''} ${r.subject || ''} ${r.teacherName || ''}`.toLowerCase().includes(search));
  }
  detailedOut = applySort(detailedOut, filters, {
    date: 'date', studentName: 'studentName', subject: 'subject',
    status: 'status', collegeRoll: 'collegeRoll', teacherName: 'teacherName',
  });
  const pg = parsePagination(filters, { defaultPageSize: 50, maxPageSize: 500 });
  const detailedTotal = detailedOut.length;
  let pageMeta = null;
  if (pg) {
    const sliced = paginate(detailedOut, pg);
    detailedOut = sliced.items;
    pageMeta = { page: sliced.page, pageSize: sliced.pageSize, totalPages: sliced.totalPages };
  }
  const truncated = !pg && detailedOut.length > DETAILED_CAP;

  return {
    from: f.from, to: f.to,
    lectures: truncated ? detailedOut.slice(0, DETAILED_CAP) : detailedOut,
    truncated,
    detailedTotal,
    ...(pageMeta || {}),
    allRows: detailedAll,
    summary,
    teacherWise,
    monthly,
    semesterWise,
    totals: {
      lectures: new Set(detailedAll.map((r) => r.lectureId)).size,
      students: summary.length,
      present: totalsAgg.present, late: totalsAgg.late, absent: totalsAgg.absent,
      leave: totalsAgg.leave, notMarked: totalsAgg.notMarked,
      eligible: totalsAgg.eligible, percentage: totalsAgg.percentage,
      defaulters: summary.filter((s) => belowThreshold(s.attended, s.eligible, threshold)).length,
    },
    threshold,
    policy,
  };
}

/* Phase 10A: class-wise attendance for the dashboard, with a
   subject-wise breakdown inside every class. A "class" is
   Department · Programme · Session · Semester · Shift, split further
   by Class Group when students carry one (group-less students form
   the whole-class row). Every number comes from the same studentRows
   + summarise policy as the overview/reports — no second formula.
   `studentVisible(student)` and `subjectVisible(student, subject)`
   apply the caller's server-side scoping (a teacher sees only his
   assigned classes and, within them, his assigned subjects; an empty
   assignment subject list means all subjects, handled by the
   caller's predicate). Defaulter = eligible > 0 and percentage
   strictly below the threshold (exactly at it is NOT a defaulter).
   Classes sort worst-attendance first (no eligible lectures last),
   subjects likewise. */
function subjectCodeLookup(db) {
  const byDept = new Map(); const byName = new Map();
  (db.subjects || []).forEach((x) => {
    const k = `${x.name}|${x.department}`;
    if (!byDept.has(k)) byDept.set(k, x);
    if (!byName.has(x.name)) byName.set(x.name, x);
  });
  return (name, department) => {
    const s = byDept.get(`${name}|${department}`) || byName.get(name);
    return (s && s.code) || '';
  };
}

function classWiseAttendance(db, { threshold = 75, studentVisible = null, subjectVisible = null, idx: prebuiltIdx = null } = {}) {
  const idx = prebuiltIdx || buildIndex(db);
  const policy = policyOf(db);
  const codeOf = subjectCodeLookup(db);
  const rowIndex = makeRowIndex(db.lectures || []);
  const classes = new Map();
  /* Deactivated students stay in the aggregation exactly as in the
     overview/reports (their held lectures are history); isEligible
     already stops their denominator at the deactivation date. */
  (db.students || [])
    .filter((s) => !studentVisible || studentVisible(s))
    .forEach((s) => {
      const programme = s.programme || s.program || '';
      const groupName = s.groupName || '';
      const key = [s.department, programme, s.session, s.semester || '', s.shift, s.groupId || ''].join('|');
      if (!classes.has(key)) {
        classes.set(key, {
          key, department: s.department, programme, session: s.session,
          semester: s.semester || '', shift: s.shift, group: groupName,
          students: 0, counts: emptyCounts(), defaulters: 0, subjects: new Map(),
        });
      }
      const cls = classes.get(key);
      cls.students++;
      const mine = emptyCounts();
      const bySubject = new Map(); // subject -> { counts, lectureIds }
      studentRowsIndexed(idx, s, rowIndex).forEach((r) => {
        if (subjectVisible && !subjectVisible(s, r.lecture.subject)) return;
        addStatus(cls.counts, r.status);
        addStatus(mine, r.status);
        if (!bySubject.has(r.lecture.subject)) bySubject.set(r.lecture.subject, { counts: emptyCounts(), lectureIds: [] });
        const b = bySubject.get(r.lecture.subject);
        addStatus(b.counts, r.status);
        b.lectureIds.push(r.lecture.id);
      });
      const agg = countsAgg(mine, policy);
      if (belowThreshold(agg.attended, agg.eligible, threshold)) cls.defaulters++;
      bySubject.forEach((b, subject) => {
        if (!cls.subjects.has(subject)) {
          cls.subjects.set(subject, { subject, code: codeOf(subject, s.department), lectureIds: new Set(), counts: emptyCounts(), defaulters: 0 });
        }
        const e = cls.subjects.get(subject);
        b.lectureIds.forEach((id) => e.lectureIds.add(id));
        ['present', 'late', 'absent', 'leave', 'notMarked', 'eligible'].forEach((k) => { e.counts[k] += b.counts[k]; });
        const sagg = countsAgg(b.counts, policy);
        if (belowThreshold(sagg.attended, sagg.eligible, threshold)) e.defaulters++;
      });
    });
  const out = [...classes.values()].map((cls) => {
    const agg = countsAgg(cls.counts, policy);
    return {
      key: cls.key, department: cls.department, programme: cls.programme,
      session: cls.session, semester: cls.semester, shift: cls.shift, group: cls.group,
      students: cls.students, present: agg.present, late: agg.late, absent: agg.absent,
      leave: agg.leave, eligible: agg.eligible, attended: agg.attended,
      percentage: agg.percentage, defaulters: cls.defaulters,
      subjects: [...cls.subjects.values()].map((e) => {
        const sagg = countsAgg(e.counts, policy);
        return {
          subject: e.subject, code: e.code, lectures: e.lectureIds.size,
          present: sagg.present, late: sagg.late, absent: sagg.absent, leave: sagg.leave,
          eligible: sagg.eligible, attended: sagg.attended,
          percentage: sagg.percentage, defaulters: e.defaulters,
        };
      }).sort((a, b) => (a.eligible ? a.percentage : 101) - (b.eligible ? b.percentage : 101) || a.subject.localeCompare(b.subject)),
    };
  }).sort((a, b) => (a.eligible ? a.percentage : 101) - (b.eligible ? b.percentage : 101)
    || a.department.localeCompare(b.department) || a.programme.localeCompare(b.programme));
  return { threshold, classes: out };
}

/* Phase 10A: teacher-wise attendance for the dashboard — every
   teacher, expandable to one row per (subject × class) he teaches
   (e.g. ICT + CTI to BS-IT, Cloud Computing to BS-CS). Rows are the
   eligible student-rows of lectures carrying that teacherId, grouped
   by subject and the student's class; same policy as everywhere.
   `teacherVisible(teacherId)` applies server scoping (a teacher sees
   only himself). Teachers with no held lectures still appear with an
   empty breakdown when visible. */
function teacherWiseAttendance(db, { threshold = 75, teacherVisible = null, idx: prebuiltIdx = null } = {}) {
  const idx = prebuiltIdx || buildIndex(db);
  const policy = policyOf(db);
  const codeOf = subjectCodeLookup(db);
  const rowIndex = makeRowIndex(db.lectures || []);
  const teachers = new Map();
  (db.teachers || [])
    .filter((t) => t.active !== false)
    .filter((t) => !teacherVisible || teacherVisible(t.teacherId || t.id))
    .forEach((t) => {
      const id = t.teacherId || t.id;
      teachers.set(id, { teacherId: id, name: t.name, department: t.department || '', counts: emptyCounts(), entries: new Map() });
    });
  (db.students || []).forEach((s) => {
    const perEntry = new Map(); // key -> { counts, teacherId }
    studentRowsIndexed(idx, s, rowIndex).forEach((r) => {
      const t = teachers.get(r.lecture.teacherId);
      if (!t) return;
      const programme = s.programme || s.program || '';
      const semester = r.lecture.semester || s.semester || '';
      const key = [r.lecture.subject, s.department, programme, s.session, semester, s.shift, s.groupId || ''].join('|');
      if (!t.entries.has(key)) {
        t.entries.set(key, {
          key, subject: r.lecture.subject, code: codeOf(r.lecture.subject, s.department),
          department: s.department, programme, session: s.session, semester,
          shift: s.shift, group: s.groupName || '', lectureIds: new Set(), counts: emptyCounts(), defaulters: 0,
        });
      }
      const e = t.entries.get(key);
      e.lectureIds.add(r.lecture.id);
      addStatus(e.counts, r.status);
      addStatus(t.counts, r.status);
      if (!perEntry.has(key)) perEntry.set(key, { counts: emptyCounts(), teacherId: r.lecture.teacherId });
      addStatus(perEntry.get(key).counts, r.status);
    });
    perEntry.forEach((b, key) => {
      const agg = countsAgg(b.counts, policy);
      if (belowThreshold(agg.attended, agg.eligible, threshold)) {
        teachers.get(b.teacherId).entries.get(key).defaulters++;
      }
    });
  });
  const out = [...teachers.values()].map((t) => {
    const agg = countsAgg(t.counts, policy);
    return {
      teacherId: t.teacherId, name: t.name, department: t.department,
      eligible: agg.eligible, attended: agg.attended, percentage: agg.percentage,
      entries: [...t.entries.values()].map((e) => {
        const eagg = countsAgg(e.counts, policy);
        return {
          key: e.key, subject: e.subject, code: e.code, department: e.department,
          programme: e.programme, session: e.session, semester: e.semester,
          shift: e.shift, group: e.group, lectures: e.lectureIds.size,
          present: eagg.present, late: eagg.late, absent: eagg.absent, leave: eagg.leave,
          eligible: eagg.eligible, attended: eagg.attended,
          percentage: eagg.percentage, defaulters: e.defaulters,
        };
      }).sort((a, b) => (a.eligible ? a.percentage : 101) - (b.eligible ? b.percentage : 101)
        || a.subject.localeCompare(b.subject) || a.programme.localeCompare(b.programme)),
    };
  }).sort((a, b) => (a.eligible ? a.percentage : 101) - (b.eligible ? b.percentage : 101)
    || a.name.localeCompare(b.name));
  return { threshold, teachers: out };
}

module.exports = { pct, meetsThreshold, belowThreshold, scopeKey, sameScope, eachDate, buildIndex, isEligible, studentRows, makeRowIndex, studentRowsIndexed, summarise, studentStats, runReportQuery, policyOf, classWiseAttendance, teacherWiseAttendance };
