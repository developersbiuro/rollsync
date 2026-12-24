import React, { useEffect, useState } from 'react';
import { api, departmentShort } from '../api.js';
import { HelpButton } from './Help.jsx';
import { todayLocal } from './Dashboard.jsx';

/* Phase 10D+ — Teacher Attendance. Owner: "HOD teacher ki attendance
   lgay". HOD/Super Admin marks each teacher Present / Absent / Late /
   Leave for a date, bulk save, mark-all-present quick action.
   Past-date changes need a reason (server-enforced, audit-logged).
   Teachers see only their own attendance + monthly summary. */

const STATUSES = ['Present', 'Absent', 'Late', 'Leave'];
const chipClass = (s) => (s === 'Present' ? 'present' : s === 'Absent' ? 'absent' : s === 'Late' || s === 'Leave' ? 'leave' : 'none');

export function TeacherAttendanceSection() {
  const [date, setDate] = useState(todayLocal());
  const [rows, setRows] = useState(null);
  const [marks, setMarks] = useState({});
  const [reason, setReason] = useState('');
  const [month, setMonth] = useState(todayLocal().slice(0, 7));
  const [summary, setSummary] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const isPast = date < todayLocal();

  async function load(d = date) {
    try {
      const r = await api.get(`/api/teacher-attendance?date=${d}`);
      setRows(r.teachers);
      const m = {};
      for (const t of r.teachers) m[t.teacherId] = { status: t.status || '', remarks: t.remarks || '' };
      setMarks(m);
    } catch (ex) { setErr(ex.message); }
  }
  async function loadSummary(mo = month) {
    try { const r = await api.get(`/api/teacher-attendance/summary?month=${mo}`); setSummary(r.rows); }
    catch (ex) { setErr(ex.message); }
  }
  useEffect(() => { load(); loadSummary(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const setMark = (id, patch) => setMarks((m) => ({ ...m, [id]: { ...m[id], ...patch } }));
  const markAllPresent = () => {
    const m = { ...marks };
    for (const t of rows || []) if (!m[t.teacherId]?.status) m[t.teacherId] = { ...m[t.teacherId], status: 'Present' };
    setMarks(m);
  };
  async function save() {
    const payload = Object.entries(marks)
      .filter(([, v]) => v.status)
      .map(([teacherId, v]) => ({ teacherId, status: v.status, remarks: v.remarks || '' }));
    if (!payload.length) { setErr('Mark at least one teacher Present/Absent/Late/Leave first.'); return; }
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/teacher-attendance', { date, marks: payload, reason });
      setMsg(`Teacher attendance saved for ${date}: ${r.created} new, ${r.updated} changed.`);
      setReason('');
      await load(); await loadSummary();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function exportCsv() {
    try {
      const { blob, filename } = await api.download(`/api/teacher-attendance/export?month=${month}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    } catch (ex) { setErr(ex.message); }
  }

  return (
    <div className="card">
      <h3>Teacher Attendance <HelpButton guide="teacherAttendance" /></h3>
      
      {err && <div className="error">{err}</div>}
      {msg && <div className="ok">{msg}</div>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div style={{ maxWidth: 220 }}><label>Date</label>
          <input type="date" value={date} max={todayLocal()}
            onChange={(e) => { setDate(e.target.value); load(e.target.value); }} /></div>
        <div style={{ flex: '0 0 auto' }}>
          <button className="btn" disabled={busy || !rows} onClick={markAllPresent}>Mark All Present</button>
        </div>
        <div style={{ flex: '0 0 auto' }}>
          <button className="primary" disabled={busy || !rows} onClick={save}>{busy ? 'Saving…' : 'Save Attendance'}</button>
        </div>
      </div>
      {isPast && (
        <div style={{ marginTop: 8 }}>
          <label>Reason (required for past-date changes)</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Register mistake, confirmed by the HOD" />
        </div>
      )}
      {rows === null ? <p className="muted">Loading…</p> : (
        <div className="tbl-wrap" style={{ marginTop: 12 }}>
          <table>
            <thead><tr><th>Teacher</th><th>Department</th><th>Status</th><th>Notes</th><th>Marked By</th></tr></thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.teacherId}>
                  <td><b>{t.name}</b><br /><span className="muted">{t.teacherId}</span></td>
                  <td title={t.department}>{departmentShort(t.department)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {STATUSES.map((s) => (
                        <button key={s} type="button"
                          className={`btn small ${marks[t.teacherId]?.status === s ? '' : 'ghost'}`}
                          style={marks[t.teacherId]?.status === s ? { background: 'var(--teal)', color: '#fff', borderColor: 'var(--teal)' } : {}}
                          onClick={() => setMark(t.teacherId, { status: s })}>{s}</button>
                      ))}
                    </div>
                  </td>
                  <td><input value={marks[t.teacherId]?.remarks || ''} placeholder="Optional"
                    onChange={(e) => setMark(t.teacherId, { remarks: e.target.value })} /></td>
                  <td className="muted">{t.markedBy || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <p className="muted">There are no active teachers.</p>}
        </div>
      )}

      <div style={{ borderTop: '1px dashed var(--line, #dde3ec)', marginTop: 18, paddingTop: 12 }}>
        <b>Monthly Summary</b>
        <div className="row" style={{ alignItems: 'end', marginTop: 8 }}>
          <div style={{ maxWidth: 220 }}><label>Month</label>
            <input type="month" value={month} onChange={(e) => { setMonth(e.target.value); loadSummary(e.target.value); }} /></div>
          <div style={{ flex: '0 0 auto' }}>
            <button className="btn" onClick={exportCsv}>Download CSV</button>
          </div>
        </div>
        {summary && (
          <div className="tbl-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead><tr><th>Teacher</th><th>Department</th><th>Present</th><th>Absent</th><th>Late</th><th>Leave</th><th>Total Days</th><th>%</th></tr></thead>
              <tbody>
                {summary.map((r) => (
                  <tr key={r.teacherId}>
                    <td><b>{r.name}</b><br /><span className="muted">{r.teacherId}</span></td>
                    <td title={r.department}>{departmentShort(r.department)}</td><td>{r.Present}</td><td>{r.Absent}</td>
                    <td>{r.Late}</td><td>{r.Leave}</td><td>{r.total}</td>
                    <td>{r.percentage === null ? '—' : `${r.percentage}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export function MyTeacherAttendance() {
  const [month, setMonth] = useState(todayLocal().slice(0, 7));
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  async function load(mo = month) {
    try { setData(await api.get(`/api/teacher-attendance/mine?month=${mo}`)); }
    catch (ex) { setErr(ex.message); }
  }
  useEffect(() => {
    load();
    const t = setInterval(() => load(), 15000);
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { clearInterval(t); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [month]); // eslint-disable-line react-hooks/exhaustive-deps
  const todayRec = data && (data.records || []).find((r) => r.date === todayLocal());
  return (
    <div className="card">
      <h3>My Attendance <HelpButton guide="myTeacherAttendance" /></h3>
      <p style={{ marginTop: 0 }}>Today: <b>{todayRec ? todayRec.status : 'Not marked yet'}</b> <span className="muted">(updates itself)</span></p>
      {err && <div className="error">{err}</div>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div style={{ maxWidth: 220 }}><label>Month</label>
          <input type="month" value={month} onChange={(e) => { setMonth(e.target.value); load(e.target.value); }} /></div>
      </div>
      {data && (
        <>
          <p style={{ marginTop: 12 }}>
            Present <b>{data.summary.Present}</b> · Absent <b>{data.summary.Absent}</b> · Late <b>{data.summary.Late}</b> · Leave <b>{data.summary.Leave}</b>
            {' '}· Total <b>{data.summary.total}</b> days
            {data.summary.percentage !== null && <> · <b>{data.summary.percentage}%</b></>}
          </p>
          <div className="tbl-wrap" style={{ marginTop: 8 }}>
            <table>
              <thead><tr><th>Date</th><th>Status</th><th>Notes</th><th>Marked By</th></tr></thead>
              <tbody>
                {data.records.map((r) => (
                  <tr key={r.id}>
                    <td>{r.date}</td>
                    <td><span className={`chip ${chipClass(r.status)}`}>{r.status}</span></td>
                    <td>{r.remarks || '—'}</td>
                    <td className="muted">{r.markedByName || r.markedBy || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.records.length === 0 && <p className="muted">No attendance has been marked this month yet.</p>}
          </div>
        </>
      )}
    </div>
  );
}
