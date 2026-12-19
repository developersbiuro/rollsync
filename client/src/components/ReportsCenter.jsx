import React, { useEffect, useMemo, useState } from 'react';
import { HelpButton } from './Help.jsx';
import WhatsAppButton from './WhatsAppButton.jsx';
import { shortageMessage, attendanceMessage, absentMessage, senderName, waMeLink } from '../whatsapp.js';
import { formatPkPhone } from '../phone.js';
import { api, departmentShort, DEPARTMENTS, SESSIONS, SHIFTS, SEMESTER_VALUES, academicLists } from '../api.js';

/* ------------------------------------------------------------------ */
/* Reports Center — nine report views over ONE server computation     */
/* (GET /api/reports/query): Daily, Detailed Lecture-wise, Student    */
/* Summary, Subject-wise, Department-wise, Teacher-wise, Monthly,     */
/* Semester and Defaulters. All filters combine server-side; a        */
/* teacher's results are scoped to his own lectures by his token.     */
/*                                                                    */
/* Styling: the .rc-* classes in styles.css — restyled in Phase 6 to  */
/* match the main app theme exactly (pale blue-grey page, white       */
/* cards, app navy, app teal accents); the old cream/ivory/champagne  */
/* palette was removed at the owner's direction.                      */
/* ------------------------------------------------------------------ */

const VIEWS = [
  { key: 'daily', label: 'Daily' },
  { key: 'detailed', label: 'Detailed Lecture-wise' },
  { key: 'summary', label: 'Student Summary' },
  { key: 'subject', label: 'Subject-wise' },
  { key: 'department', label: 'Department-wise' },
  { key: 'teacher', label: 'Teacher-wise' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'semester', label: 'Semester' },
  { key: 'defaulters', label: 'Defaulters' },
];
const STATUSES = ['Present', 'Late', 'Absent', 'Leave', 'Not Marked'];
const PAGE_SIZE = 25;
const pct = (a, e) => (e ? Math.round((a / e) * 1000) / 10 : 0);

function sessionType() {
  try { return (JSON.parse(localStorage.getItem('qattend_session') || 'null') || {}).type || ''; } catch { return ''; }
}

export function StatusBadge({ status }) {
  const cls = status === 'Present' ? 'present' : status === 'Late' ? 'late' : status === 'Absent' ? 'absent' : status === 'Leave' ? 'leave' : 'notmarked';
  return <span className={`rc-badge ${cls}`}>{status}</span>;
}

/* Table with click-to-sort headers and 25-row pagination. */
function DataTable({ columns, rows, initialSort }) {
  const [sort, setSort] = useState(initialSort || null);
  const [page, setPage] = useState(0);
  useEffect(() => { setPage(0); }, [rows]);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col || !col.sortVal) return rows;
    const dir = sort.dir === 'desc' ? -1 : 1;
    return [...rows].sort((a, b) => {
      const va = col.sortVal(a); const vb = col.sortVal(b);
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
      return String(va ?? '').localeCompare(String(vb ?? '')) * dir;
    });
  }, [rows, sort, columns]);
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const pageRows = sorted.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  const toggle = (key) => setSort((s) => (s && s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  return (
    <div>
      <div className="rc-tblwrap">
        <table className="rc-table">
          <thead><tr>{columns.map((c) => (
            <th key={c.key} onClick={c.sortVal ? () => toggle(c.key) : undefined} className={c.sortVal ? 'sortable' : ''}>
              {c.label}{sort && sort.key === c.key ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}
            </th>
          ))}</tr></thead>
          <tbody>{pageRows.map((r, i) => (
            <tr key={r.__key || i}>{columns.map((c) => <td key={c.key}>{c.render(r)}</td>)}</tr>
          ))}</tbody>
        </table>
      </div>
      {sorted.length === 0 && <p className="muted" style={{ padding: '10px 2px' }}>No records match these filters.</p>}
      {sorted.length > 0 && (
        <div className="rc-pager">
          <span>{sorted.length} record(s) • Page {page + 1} of {pages}</span>
          <span>
            <button className="btn small ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>‹ Prev</button>{' '}
            <button className="btn small ghost" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next ›</button>
          </span>
        </div>
      )}
    </div>
  );
}

const num = (v) => (v == null ? '—' : v);
const pctCell = (v) => <b>{v}%</b>;

export default function ReportsCenter({ data }) {
  const role = sessionType();
  const isAdmin = role === 'admin';
  const [view, setView] = useState('daily');
  const [dailyDate, setDailyDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [filters, setFilters] = useState({
    from: '', to: '', department: '', session: '', semester: '', shift: '',
    subject: '', teacherId: '', status: '', collegeRoll: '',
  });
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [absent, setAbsent] = useState([]);

  const [expType, setExpType] = useState('summary');
  const [expFormat, setExpFormat] = useState('csv');
  const [preview, setPreview] = useState(null);
  const [expMsg, setExpMsg] = useState('');
  const [expErr, setExpErr] = useState('');
  const [expBusy, setExpBusy] = useState(false);
  const [history, setHistory] = useState([]);

  const deptOptions = useMemo(() => [...new Set([...academicLists(data).departments, ...(data.students || []).map((s) => s.department), ...(data.teachers || []).map((t) => t.department)])], [data]);
  const sessionOptions = useMemo(() => [...new Set([...academicLists(data).sessions, ...(data.students || []).map((s) => s.session)])], [data]);
  const semesterOptions = useMemo(() => academicLists(data).semesters, [data]);
  const subjectOptions = useMemo(() => (data.subjects || []).filter((s) => !filters.department || s.department === filters.department), [data, filters.department]);

  const effective = view === 'daily' ? { ...filters, from: dailyDate, to: dailyDate } : filters;
  const qs = useMemo(() => {
    const p = new URLSearchParams();
    Object.entries(effective).forEach(([k, v]) => { if (v) p.set(k, v); });
    return p.toString();
  }, [JSON.stringify(effective)]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setErr('');
    api.get(`/api/reports/query?${qs}`).then(setResult).catch((ex) => { setResult(null); setErr(ex.message); });
  }, [qs]);

  useEffect(() => {
    const p = new URLSearchParams();
    if (filters.department) p.set('department', filters.department);
    if (filters.session) p.set('session', filters.session);
    if (filters.shift) p.set('shift', filters.shift);
    api.get(`/api/reports/absent-today?${p.toString()}`).then((r) => setAbsent(r.absent || [])).catch(() => setAbsent([]));
  }, [filters.department, filters.session, filters.shift]);

  const loadHistory = () => api.get('/api/exports/history').then((r) => setHistory(r.history || [])).catch(() => {});
  useEffect(() => { loadHistory(); }, []); // braces: never return the promise (React would treat it as the cleanup and crash on unmount)

  const set = (k, v) => { setFilters((f) => ({ ...f, [k]: v })); setPreview(null); };

  const exportQs = useMemo(() => {
    const p = new URLSearchParams();
    Object.entries(filters).forEach(([k, v]) => { if (v) p.set(k, v); });
    return p.toString();
  }, [filters]);

  async function doPreview() {
    setExpErr(''); setExpMsg(''); setExpBusy(true);
    try {
      const r = await api.get(`/api/exports/preview?type=${expType}&${exportQs}`);
      setPreview(r);
    } catch (ex) { setExpErr(ex.message); }
    finally { setExpBusy(false); }
  }

  async function doDownload() {
    setExpErr(''); setExpMsg(''); setExpBusy(true);
    try {
      const { blob, filename } = await api.download(`/api/exports/download?type=${expType}&format=${expFormat}&${exportQs}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
      setExpMsg(`Downloaded ${filename}`);
      loadHistory();
    } catch (ex) { setExpErr(ex.message); }
    finally { setExpBusy(false); }
  }

  const threshold = result ? result.threshold : 75;
  const summary = result ? result.summary : [];
  const detailed = result ? result.lectures : [];
  /* Phase 5: the server result carries the active calculation policy;
     the client-side groupings below must follow it exactly like the
     shared server service does (default = Late counts as attended). */
  const lateCounts = !result || !result.policy || result.policy.lateCountsAsAttended !== false;
  const leaveExcluded = !result || !result.policy || result.policy.excludeApprovedLeave !== false;

  /* Client-side groupings for the Subject / Department / Semester views,
     derived from the same server result the other views use. */
  const subjectRows = useMemo(() => {
    const map = new Map();
    detailed.forEach((r) => {
      if (!map.has(r.subject)) map.set(r.subject, { subject: r.subject, lectures: new Set(), present: 0, late: 0, absent: 0, leave: 0, notMarked: 0, eligible: 0 });
      const g = map.get(r.subject);
      g.lectures.add(r.lectureId); g.eligible++;
      if (r.status === 'Present') g.present++; else if (r.status === 'Late') g.late++;
      else if (r.status === 'Absent') g.absent++; else if (r.status === 'Leave') g.leave++; else g.notMarked++;
    });
    return [...map.values()].map((g) => ({ ...g, lectures: g.lectures.size, percentage: pct(g.present + (lateCounts ? g.late : 0), g.eligible) }));
  }, [detailed, lateCounts]);

  const groupSummaryBy = (key) => {
    const map = new Map();
    summary.forEach((s) => {
      const k = s[key] || '—';
      if (!map.has(k)) map.set(k, { name: k, students: 0, present: 0, late: 0, absent: 0, leave: 0, eligible: 0, attended: 0 });
      const g = map.get(k);
      g.students++; g.present += s.present; g.late += s.late; g.absent += s.absent; g.leave += s.leave; g.eligible += s.eligible;
      g.attended += (s.attended != null ? s.attended : s.present + (lateCounts ? s.late : 0));
    });
    return [...map.values()].map((g) => ({ ...g, percentage: pct(g.attended, g.eligible) }));
  };
  const departmentRows = useMemo(() => groupSummaryBy('department'), [summary]); // eslint-disable-line react-hooks/exhaustive-deps
  /* Phase 7 (G-12): the Semester view prefers the server-provided
     `semesterWise` aggregate (rows grouped by the LECTURE's semester)
     when the response carries it, falling back to the client-side
     grouping by the student's current semester. */
  const semesterRows = useMemo(() => {
    if (result && Array.isArray(result.semesterWise) && result.semesterWise.length) {
      return result.semesterWise.map((r) => ({
        name: r.semester || r.name || '—',
        students: r.students,
        lectures: r.lectures,
        present: r.present || 0, late: r.late || 0, absent: r.absent || 0, leave: r.leave || 0,
        eligible: r.eligible || 0,
        percentage: r.percentage != null ? r.percentage : 0,
      }));
    }
    return groupSummaryBy('semester');
  }, [result, summary]); // eslint-disable-line react-hooks/exhaustive-deps
  const defaulterRows = useMemo(
    () => summary.filter((s) => s.eligible > 0 && s.percentage < threshold).sort((a, b) => a.percentage - b.percentage),
    [summary, threshold],
  );

  const dailyGroups = useMemo(() => {
    const map = new Map();
    detailed.forEach((r) => {
      if (!map.has(r.lectureId)) map.set(r.lectureId, { id: r.lectureId, subject: r.subject, teacherName: r.teacherName, department: r.department, session: r.session, shift: r.shift, rows: [] });
      map.get(r.lectureId).rows.push(r);
    });
    return [...map.values()];
  }, [detailed]);

  const studentCol = {
    key: 'student', label: 'Student', sortVal: (r) => r.studentName,
    render: (r) => <><b>{r.studentName}</b><br /><span className="muted">{r.collegeRoll}</span></>,
  };
  const summaryCols = [
    studentCol,
    { key: 'dept', label: 'Department', sortVal: (r) => r.department, render: (r) => r.department },
    { key: 'sem', label: 'Sem', sortVal: (r) => r.semester, render: (r) => r.semester },
    { key: 'present', label: 'Present', sortVal: (r) => r.present, render: (r) => num(r.present) },
    { key: 'late', label: 'Late', sortVal: (r) => r.late, render: (r) => num(r.late) },
    { key: 'absent', label: 'Absent', sortVal: (r) => r.absent, render: (r) => num(r.absent) },
    { key: 'leave', label: 'Leave', sortVal: (r) => r.leave, render: (r) => num(r.leave) },
    { key: 'eligible', label: 'Eligible', sortVal: (r) => r.eligible, render: (r) => num(r.eligible) },
    { key: 'pct', label: '%', sortVal: (r) => r.percentage, render: (r) => pctCell(r.percentage) },
  ];
  /* "Send on WhatsApp" (owner 2026-12-11): opens the logged-in
     staff member's OWN WhatsApp with the message prefilled — below
     threshold the shortage text, otherwise a plain contact text. */
  const waDetailedCol = {
    key: 'whatsapp', label: 'WhatsApp',
    render: (r) => {
      const sum = summary.find((x) => x.studentId === r.studentId);
      return (
        <WhatsAppButton phone={r.phone}
          message={sum && sum.eligible > 0 && sum.percentage < threshold
            ? shortageMessage({ studentName: r.studentName, percentage: sum.percentage, threshold, sender: senderName() })
            : attendanceMessage({ studentName: r.studentName, percentage: sum ? sum.percentage : null, threshold, sender: senderName() })} />
      );
    },
  };
  const waCol = {
    key: 'whatsapp', label: 'WhatsApp',
    render: (r) => (
      <WhatsAppButton phone={r.phone}
        message={r.eligible > 0 && r.percentage < threshold
          ? shortageMessage({ studentName: r.studentName, percentage: r.percentage, threshold, sender: senderName() })
          : attendanceMessage({ studentName: r.studentName, percentage: r.percentage, threshold, sender: senderName() })} />
    ),
  };

  return (
    <div className="reports-center">
      <div className="rc-head">
        <div>
          <h2>Reports Center <HelpButton guide="reports" /></h2>
          <p>Attendance % = ({lateCounts ? 'Present + Late' : 'Present only — Late does not count as attended'}) ÷ Eligible Lectures. {leaveExcluded ? 'Approved leave is excluded from eligible lectures' : 'Approved-leave lectures count in eligible lectures (policy setting)'}; pending / rejected leave has no effect.</p>
        </div>
      </div>

      <div className="rc-card">
        <div className="rc-filters">
          {view === 'daily' ? (
            <div><label>Date</label><input type="date" value={dailyDate} onChange={(e) => setDailyDate(e.target.value)} /></div>
          ) : (
            <>
              <div><label>From</label><input type="date" value={filters.from} onChange={(e) => set('from', e.target.value)} /></div>
              <div><label>To</label><input type="date" value={filters.to} onChange={(e) => set('to', e.target.value)} /></div>
            </>
          )}
          <div><label>Department</label>
            <select value={filters.department} onChange={(e) => set('department', e.target.value)}>
              <option value="">All Departments</option>{deptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
            </select></div>
          <div><label>Session</label>
            <select value={filters.session} onChange={(e) => set('session', e.target.value)}>
              <option value="">All Sessions</option>{sessionOptions.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          <div><label>Semester</label>
            <select value={filters.semester} onChange={(e) => set('semester', e.target.value)}>
              <option value="">All Semesters</option>{semesterOptions.map((s) => <option key={s} value={s}>{s} Semester</option>)}
            </select></div>
          <div><label>Shift</label>
            <select value={filters.shift} onChange={(e) => set('shift', e.target.value)}>
              <option value="">All Shifts</option>{academicLists(data).shifts.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          <div><label>Subject</label>
            <select value={filters.subject} onChange={(e) => set('subject', e.target.value)}>
              <option value="">All Subjects</option>{subjectOptions.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
            </select></div>
          {isAdmin && (
            <div><label>Teacher</label>
              <select value={filters.teacherId} onChange={(e) => set('teacherId', e.target.value)}>
                <option value="">All Teachers</option>{(data.teachers || []).map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
              </select></div>
          )}
          <div><label>Status</label>
            <select value={filters.status} onChange={(e) => set('status', e.target.value)}>
              <option value="">All Statuses</option>{STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          <div><label>College Roll No.</label>
            <input value={filters.collegeRoll} onChange={(e) => set('collegeRoll', e.target.value)} placeholder="e.g. 232838" /></div>
        </div>
        <div className="rc-tabs">
          {VIEWS.map((v) => (
            <button key={v.key} className={view === v.key ? 'active' : ''} onClick={() => setView(v.key)}>{v.label}</button>
          ))}
        </div>
      </div>

      {err && <div className="error">{err}</div>}
      {!result && !err && <div className="rc-card">Loading…</div>}

      {result && (
        <>
          <div className="rc-stats">
            <div className="rc-stat"><div className="n">{result.totals.lectures}</div><div className="l">Lectures</div></div>
            <div className="rc-stat"><div className="n">{result.totals.students}</div><div className="l">Students in Scope</div></div>
            <div className="rc-stat"><div className="n">{result.totals.percentage}%</div><div className="l">Overall Attendance</div></div>
            <div className="rc-stat"><div className="n">{result.totals.defaulters}</div><div className="l">Defaulters (below {threshold}%)</div></div>
          </div>

          <div className="rc-card">
            {view === 'daily' && (
              <div>
                <h3>Daily Register — {dailyDate}</h3>
                {dailyGroups.length === 0 && <p className="muted">No lectures on this date for these filters.</p>}
                {dailyGroups.map((g) => (
                  <div key={g.id} style={{ marginBottom: 14 }}>
                    <b>{g.subject}</b> <span className="muted">— {departmentShort(g.department)} • {g.session} • {g.shift} • {g.teacherName}</span>
                    <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {g.rows.map((r) => (
                        <span key={r.studentId} className="rc-chiprow">{r.studentName}: <StatusBadge status={r.status} /></span>
                      ))}
                    </div>
                  </div>
                ))}
                <h3 style={{ marginTop: 20 }}>Absent Today — WhatsApp Alerts</h3>
                {absent.map((a) => (
                  <div className="roster-item" key={a.student.id}>
                    <div><b>{a.student.name}</b><br /><span className="muted">{a.subject} • {formatPkPhone(a.student.phone)}</span></div>
                    <a className="btn small green" target="_blank" rel="noreferrer"
                      href={waMeLink(a.student.phone, absentMessage({ studentName: a.student.name, subject: a.subject, date: dailyDate, sender: senderName() }))}>Send on WhatsApp</a>
                  </div>
                ))}
                {absent.length === 0 && <p className="muted">No absents recorded today in this scope.</p>}
              </div>
            )}

            {view === 'detailed' && (
              <div>
                <h3>Detailed Lecture-wise Attendance</h3>
                <DataTable key={`det-${qs}`} rows={detailed} columns={[
                  { key: 'date', label: 'Date', sortVal: (r) => r.date, render: (r) => r.date },
                  { key: 'subject', label: 'Subject', sortVal: (r) => r.subject, render: (r) => r.subject },
                  { key: 'teacher', label: 'Teacher', sortVal: (r) => r.teacherName, render: (r) => r.teacherName },
                  studentCol,
                  { key: 'sem', label: 'Sem', sortVal: (r) => r.semester, render: (r) => r.semester },
                  { key: 'class', label: 'Class', sortVal: (r) => r.department, render: (r) => `${departmentShort(r.department)} • ${r.shift}` },
                  { key: 'status', label: 'Status', sortVal: (r) => r.status, render: (r) => <StatusBadge status={r.status} /> },
                  waDetailedCol,
                ]} />
              </div>
            )}

            {view === 'summary' && (
              <div>
                <h3>Student-wise Attendance Summary</h3>
                <DataTable key={`sum-${qs}`} rows={summary} columns={[...summaryCols, waCol]} initialSort={{ key: 'student', dir: 'asc' }} />
              </div>
            )}

            {view === 'subject' && (
              <div>
                <h3>Subject-wise Attendance</h3>
                <DataTable key={`sub-${qs}`} rows={subjectRows} columns={[
                  { key: 'subject', label: 'Subject', sortVal: (r) => r.subject, render: (r) => <b>{r.subject}</b> },
                  { key: 'lectures', label: 'Lectures', sortVal: (r) => r.lectures, render: (r) => num(r.lectures) },
                  { key: 'present', label: 'Present', sortVal: (r) => r.present, render: (r) => num(r.present) },
                  { key: 'late', label: 'Late', sortVal: (r) => r.late, render: (r) => num(r.late) },
                  { key: 'absent', label: 'Absent', sortVal: (r) => r.absent, render: (r) => num(r.absent) },
                  { key: 'eligible', label: 'Eligible', sortVal: (r) => r.eligible, render: (r) => num(r.eligible) },
                  { key: 'pct', label: '%', sortVal: (r) => r.percentage, render: (r) => pctCell(r.percentage) },
                ]} />
              </div>
            )}

            {view === 'department' && (
              <div>
                <h3>Department-wise Attendance</h3>
                <DataTable key={`dep-${qs}`} rows={departmentRows} columns={[
                  { key: 'name', label: 'Department', sortVal: (r) => r.name, render: (r) => <b>{r.name}</b> },
                  { key: 'students', label: 'Students', sortVal: (r) => r.students, render: (r) => num(r.students) },
                  { key: 'present', label: 'Present', sortVal: (r) => r.present, render: (r) => num(r.present) },
                  { key: 'late', label: 'Late', sortVal: (r) => r.late, render: (r) => num(r.late) },
                  { key: 'absent', label: 'Absent', sortVal: (r) => r.absent, render: (r) => num(r.absent) },
                  { key: 'eligible', label: 'Eligible', sortVal: (r) => r.eligible, render: (r) => num(r.eligible) },
                  { key: 'pct', label: '%', sortVal: (r) => r.percentage, render: (r) => pctCell(r.percentage) },
                ]} />
              </div>
            )}

            {view === 'teacher' && (
              <div>
                <h3>Teacher-wise Lecture Report</h3>
                <DataTable key={`tea-${qs}`} rows={result.teacherWise} columns={[
                  { key: 'teacher', label: 'Teacher', sortVal: (r) => r.teacherName, render: (r) => <><b>{r.teacherName}</b><br /><span className="muted">{r.teacherId}</span></> },
                  { key: 'lectures', label: 'Lectures', sortVal: (r) => r.lectures, render: (r) => num(r.lectures) },
                  { key: 'present', label: 'Present', sortVal: (r) => r.present, render: (r) => num(r.present) },
                  { key: 'late', label: 'Late', sortVal: (r) => r.late, render: (r) => num(r.late) },
                  { key: 'absent', label: 'Absent', sortVal: (r) => r.absent, render: (r) => num(r.absent) },
                  { key: 'eligible', label: 'Eligible', sortVal: (r) => r.eligible, render: (r) => num(r.eligible) },
                  { key: 'pct', label: 'Attendance %', sortVal: (r) => r.percentage, render: (r) => pctCell(r.percentage) },
                ]} />
              </div>
            )}

            {view === 'monthly' && (
              <div>
                <h3>Monthly Attendance Report</h3>
                <DataTable key={`mon-${qs}`} rows={result.monthly} columns={[
                  { key: 'month', label: 'Month', sortVal: (r) => r.month, render: (r) => <b>{r.month}</b> },
                  { key: 'lectures', label: 'Lectures', sortVal: (r) => r.lectures, render: (r) => num(r.lectures) },
                  { key: 'present', label: 'Present', sortVal: (r) => r.present, render: (r) => num(r.present) },
                  { key: 'late', label: 'Late', sortVal: (r) => r.late, render: (r) => num(r.late) },
                  { key: 'absent', label: 'Absent', sortVal: (r) => r.absent, render: (r) => num(r.absent) },
                  { key: 'leave', label: 'Leave', sortVal: (r) => r.leave, render: (r) => num(r.leave) },
                  { key: 'eligible', label: 'Eligible', sortVal: (r) => r.eligible, render: (r) => num(r.eligible) },
                  { key: 'pct', label: '%', sortVal: (r) => r.percentage, render: (r) => pctCell(r.percentage) },
                ]} />
              </div>
            )}

            {view === 'semester' && (
              <div>
                <h3>Semester Attendance Report</h3>
                <DataTable key={`sem-${qs}`} rows={semesterRows} columns={[
                  { key: 'name', label: 'Semester', sortVal: (r) => r.name, render: (r) => <b>{r.name} Semester</b> },
                  { key: 'students', label: 'Students', sortVal: (r) => r.students, render: (r) => num(r.students) },
                  { key: 'present', label: 'Present', sortVal: (r) => r.present, render: (r) => num(r.present) },
                  { key: 'late', label: 'Late', sortVal: (r) => r.late, render: (r) => num(r.late) },
                  { key: 'absent', label: 'Absent', sortVal: (r) => r.absent, render: (r) => num(r.absent) },
                  { key: 'eligible', label: 'Eligible', sortVal: (r) => r.eligible, render: (r) => num(r.eligible) },
                  { key: 'pct', label: '%', sortVal: (r) => r.percentage, render: (r) => pctCell(r.percentage) },
                ]} />
              </div>
            )}

            {view === 'defaulters' && (
              <div>
                <h3>Defaulter Report — below {threshold}%</h3>
                <DataTable key={`def-${qs}`} rows={defaulterRows} columns={[
                  ...summaryCols,
                  { key: 'risk', label: 'Status', render: (r) => <span className={`rc-badge ${r.percentage < 50 ? 'absent' : 'leave'}`}>{r.percentage < 50 ? 'Critical' : 'Warning'}</span> },
                  waCol,
                ]} initialSort={{ key: 'pct', dir: 'asc' }} />
              </div>
            )}
          </div>

          <div className="rc-card">
            <h3>Export</h3>
            <p className="muted">Exports are generated on the server from the same computation as this screen, with the filters above. Teachers export only their own lectures' data.</p>
            {expMsg && <div className="success">{expMsg}</div>}
            {expErr && <div className="error">{expErr}</div>}
            <div className="rc-filters">
              <div><label>Report Type</label>
                <select value={expType} onChange={(e) => { setExpType(e.target.value); setPreview(null); }}>
                  <option value="daily">Daily</option>
                  <option value="detailed">Detailed Lecture-wise</option>
                  <option value="summary">Student Summary</option>
                  <option value="subjectwise">Subject-wise</option>
                  <option value="departmentwise">Department-wise</option>
                  <option value="teacherwise">Teacher-wise</option>
                  <option value="monthly">Monthly</option>
                  <option value="semester">Semester</option>
                  <option value="defaulters">Defaulters</option>
                </select></div>
              <div><label>Format</label>
                <select value={expFormat} onChange={(e) => setExpFormat(e.target.value)}>
                  <option value="csv">CSV</option>
                  <option value="xlsx">Excel (XLSX)</option>
                  <option value="pdf">PDF</option>
                </select></div>
              <div style={{ flex: '0 0 auto' }}>
                <button className="btn ghost" disabled={expBusy} onClick={doPreview}>Preview</button>{' '}
                <button className="btn amber" disabled={expBusy} onClick={doDownload}>{expBusy ? 'Working…' : 'Download'}</button>
              </div>
            </div>
            {preview && (
              <div style={{ marginTop: 10 }}>
                <p><b>{preview.count}</b> record(s) • File: <b>{preview.filename}.{expFormat}</b>{preview.filtersLine ? <> • {preview.filtersLine}</> : null}</p>
                <div className="rc-tblwrap">
                  <table className="rc-table">
                    <thead><tr>{preview.headers.map((h) => <th key={h}>{h}</th>)}</tr></thead>
                    <tbody>{preview.sample.map((row, i) => (
                      <tr key={i}>{row.map((c, j) => <td key={j}>{String(c ?? '')}</td>)}</tr>
                    ))}</tbody>
                  </table>
                </div>
                {preview.count > preview.sample.length && <p className="muted">Showing the first {preview.sample.length} of {preview.count} records — the download contains all of them.</p>}
              </div>
            )}
          </div>

          <div className="rc-card">
            <h3>Export History</h3>
            {history.length === 0 && <p className="muted">No exports yet — downloads will be recorded here with who made them, when, and how many records they contained.</p>}
            {history.length > 0 && (
              <div className="rc-tblwrap">
                <table className="rc-table">
                  <thead><tr><th>When</th><th>By</th><th>Type</th><th>Format</th><th>Filters</th><th>Records</th></tr></thead>
                  <tbody>{history.slice(0, 25).map((h) => (
                    <tr key={h.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{new Date(h.at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                      <td>{h.byName} <span className="muted">({h.byRole})</span></td>
                      <td>{h.type}</td><td>{String(h.format).toUpperCase()}</td>
                      <td>{h.filters}</td><td>{h.rowCount}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
