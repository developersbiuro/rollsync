import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

/* Owner spec 2026-12-19: daily attendance register + monthly
   register, merged inside My Lectures (no new sidebar item).
   Same-day edits (until 23:59:59 Asia/Karachi on the day the
   lecture was opened) need a reason; after that the teacher files
   an Attendance Correction Request for Admin/HOD approval. The
   server enforces both — this screen only reflects it. */
const STATUSES = ['Present', 'Late', 'Absent', 'Leave', 'Excused'];
const chip = (s) => (s === 'Present' ? 'present' : s === 'Late' ? 'late' : s === 'Absent' ? 'absent' : s === 'Leave' || s === 'Excused' ? 'leave' : 'none');
const todayLocal = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });

export default function AttendanceRegister({ teacher = null }) {
  const [date, setDate] = useState(todayLocal());
  const [lectures, setLectures] = useState([]);
  const [lectureId, setLectureId] = useState('');
  const [reg, setReg] = useState(null);
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const [q, setQ] = useState(''); const [filter, setFilter] = useState('All');
  const [edit, setEdit] = useState({}); // studentId -> {status, reason}
  const [month, setMonth] = useState(todayLocal().slice(0, 7));
  const [monthly, setMonthly] = useState(null);
  const [requests, setRequests] = useState([]);

  useEffect(() => {
    api.get(`/api/reports/register?date=${date}`).then((r) => {
      let ls = r.lectures || [];
      if (teacher) ls = ls.filter((l) => l.teacherId === teacher.teacherId);
      setLectures(ls);
      setLectureId((cur) => (ls.some((l) => l.id === cur) ? cur : (ls[0] ? ls[0].id : '')));
    }).catch((ex) => setErr(ex.message));
  }, [date, teacher]);

  const loadReg = () => {
    if (!lectureId) { setReg(null); return; }
    api.get(`/api/lectures/${lectureId}/register`).then(setReg).catch((ex) => setErr(ex.message));
  };
  useEffect(loadReg, [lectureId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    api.get('/api/attendance-correction-requests').then((r) => setRequests(r.requests || [])).catch(() => {});
  }, [msg]);

  async function applyEdit(row) {
    const e = edit[row.studentId] || {};
    const status = e.status || row.status;
    const reason = (e.reason || '').trim();
    if (!reason) { setErr('A reason is required for every register change.'); return; }
    setErr(''); setMsg('');
    try {
      if (reg.canEdit) {
        const r = await api.post(`/api/lectures/${lectureId}/register/edit`, { studentId: row.studentId, status, reason });
        setReg(r); setMsg(`${row.name}: ${r.oldStatus} → ${r.newStatus} saved with audit history.`);
      } else {
        await api.post('/api/attendance-correction-requests', { lectureId, studentId: row.studentId, requestedStatus: status, reason });
        setMsg(`Correction request sent for ${row.name} — Admin/HOD will decide.`);
      }
      setEdit((m) => ({ ...m, [row.studentId]: {} }));
    } catch (ex) { setErr(ex.message); }
  }

  async function loadMonthly() {
    setErr('');
    try { setMonthly(await api.get(`/api/reports/monthly-register?month=${month}`)); }
    catch (ex) { setErr(ex.message); }
  }
  useEffect(() => { loadMonthly(); }, [month]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = (reg ? reg.rows : []).filter((r) =>
    (filter === 'All' || r.status === filter || (filter === 'Pending' && /Pending|Uncertain|Exception/.test(r.verification)))
    && (!q.trim() || `${r.name} ${r.collegeRoll}`.toLowerCase().includes(q.trim().toLowerCase())));
  const h = reg ? reg.header : null;
  const s = reg ? reg.summary : null;

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Daily Attendance Register</h3>
        <p className="muted">Every eligible student of the lecture, from real records. Same-day changes need a reason and are audit-logged; after 11:59 PM (Asia/Karachi) on the day the lecture was opened, changes go as a correction request to Admin/HOD.</p>
        {msg && <div className="success">{msg}</div>}{err && <div className="error">{err}</div>}
        <div className="row no-print" style={{ alignItems: 'end' }}>
          <div style={{ maxWidth: 200 }}><label>Date</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <div><label>Lecture</label>
            <select value={lectureId} onChange={(e) => setLectureId(e.target.value)}>
              {lectures.length === 0 && <option value="">No lectures on this date</option>}
              {lectures.map((l) => <option key={l.id} value={l.id}>{l.subject} — {l.department} {l.semester ? `${l.semester} Sem` : ''} {l.startTime || ''} ({l.status})</option>)}
            </select></div>
          <div style={{ maxWidth: 220 }}><label>Search roll or name</label>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" /></div>
          <div style={{ maxWidth: 170 }}><label>Filter</label>
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {['All', 'Present', 'Late', 'Absent', 'Leave', 'Pending', 'Unmarked'].map((f) => <option key={f}>{f}</option>)}
            </select></div>
          <button type="button" className="btn small" onClick={() => window.print()}>Print Register</button>
        </div>
        {h && (
          <p className="muted" style={{ marginTop: 10 }}>
            <b>{h.institution}</b><br />
            {h.subjectCode ? `${h.subjectCode} — ` : ''}{h.subject} · {h.department}{h.programme ? ` · ${h.programme}` : ''}{h.semester ? ` · ${h.semester} Semester` : ''} · Session {h.session} · {h.shift}<br />
            {h.day}, {h.date}{h.period ? ` · Period ${h.period}` : ''}{h.startTime ? ` · ${h.startTime}–${h.endTime}` : ''}{h.room ? ` · Room ${h.room}` : ''} · {h.group} · Teacher: {h.teacher} · <span className={`chip ${chip(h.status === 'Open' ? 'Present' : h.status === 'Closed' ? 'Late' : 'none')}`}>{h.status}</span>
            <br />Editing deadline: {reg.editDeadline.deadline} — {reg.canEdit ? 'you can edit today with a reason.' : 'direct editing is locked; use a correction request.'}
          </p>
        )}
        {s && <p><b>Total {s.total}</b> · Present {s.present} · Late {s.late} · Absent {s.absent} · Leave {s.leave + s.excused} · Pending verification {s.pending} · Not marked {s.notMarked}</p>}
        {reg && (rows.length === 0 ? <p className="muted">No students match.</p> : (
          <div className="tbl-wrap"><table>
            <thead><tr><th>No.</th><th>Roll No.</th><th>Student</th><th>Group</th><th>Check-in</th><th>Status</th><th>Verification</th><th className="no-print">Change (reason required)</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.studentId}>
                <td>{r.no}</td><td>{r.collegeRoll}</td><td><b>{r.name}</b>{!r.active && <span className="muted"> (deactivated)</span>}</td>
                <td>{r.group}</td>
                <td>{r.checkInTime ? new Date(r.checkInTime).toLocaleTimeString('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit' }) : '—'}</td>
                <td><span className={`chip ${chip(r.status)}`}>{r.status}</span>{r.source && <><br /><span className="muted">{r.source}</span></>}</td>
                <td>{r.verification}{r.remarks && <><br /><span className="muted">{r.remarks}</span></>}</td>
                <td className="no-print">
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 260 }}>
                    <select aria-label={`New status for ${r.name}`} value={(edit[r.studentId] || {}).status || (STATUSES.includes(r.status) ? r.status : 'Present')}
                      onChange={(e) => setEdit((m) => ({ ...m, [r.studentId]: { ...(m[r.studentId] || {}), status: e.target.value } }))}>
                      {STATUSES.map((x) => <option key={x}>{x}</option>)}
                    </select>
                    <input placeholder="Reason" value={(edit[r.studentId] || {}).reason || ''}
                      onChange={(e) => setEdit((m) => ({ ...m, [r.studentId]: { ...(m[r.studentId] || {}), reason: e.target.value } }))} style={{ flex: '1 1 110px' }} />
                    <button type="button" className="btn small" onClick={() => applyEdit(r)}>{reg.canEdit ? 'Save' : 'Request Correction'}</button>
                  </div>
                </td>
              </tr>))}
            </tbody></table></div>
        ))}
        {reg && reg.history && reg.history.length > 0 && (
          <details style={{ marginTop: 12 }}><summary>Change history ({reg.history.length})</summary>
            <ul className="muted">{reg.history.map((x, i) => (
              <li key={i}>{x.at ? new Date(x.at).toLocaleString('en-GB', { timeZone: 'Asia/Karachi' }) : ''} — {x.studentName} {x.oldStatus ? `${x.oldStatus} → ` : ''}{x.newStatus} by {x.by}: {x.reason}</li>
            ))}</ul></details>
        )}
        {requests.length > 0 && (
          <details style={{ marginTop: 8 }}><summary>My correction requests ({requests.length})</summary>
            <ul className="muted">{requests.slice(0, 20).map((r) => (
              <li key={r.id}>{r.date} {r.subject} — {r.studentName}: {r.currentStatus} → {r.requestedStatus} · <b>{r.status}</b>{r.decidedBy ? ` by ${r.decidedBy}` : ''}{r.decisionRemarks ? ` (${r.decisionRemarks})` : ''}</li>
            ))}</ul></details>
        )}
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Monthly Attendance Register</h3>
        <div className="row no-print" style={{ alignItems: 'end' }}>
          <div style={{ maxWidth: 200 }}><label>Month</label>
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></div>
          <button type="button" className="btn small" onClick={() => window.print()}>Print / PDF</button>
          <a className="btn small ghost" href={`/api/reports/monthly-register?month=${month}&format=csv`}>Download CSV</a>
        </div>
        {!monthly ? <p className="muted">Loading…</p> : monthly.columns.length === 0
          ? <p className="muted">No held lectures in {month}.</p>
          : (
            <div className="tbl-wrap" style={{ marginTop: 10 }}><table>
              <thead><tr><th>Roll</th><th>Student</th>{monthly.columns.map((c) => <th key={c.lectureId} title={c.subject}>{c.date.slice(5)}<br /><span className="muted">{c.subjectCode || c.subject}</span></th>)}<th>P</th><th>L</th><th>A</th><th>%</th></tr></thead>
              <tbody>{monthly.rows.map((r) => (
                <tr key={r.studentId}><td>{r.collegeRoll}</td><td><b>{r.name}</b></td>
                  {r.cells.map((c, i) => <td key={i}><span className={`chip ${chip(c || 'none')}`}>{c ? c[0] : '—'}</span></td>)}
                  <td>{r.present}</td><td>{r.late}</td><td>{r.absent}</td><td>{r.percentage == null ? '—' : `${r.percentage}%`}</td></tr>
              ))}</tbody></table></div>
          )}
      </div>
    </div>
  );
}
