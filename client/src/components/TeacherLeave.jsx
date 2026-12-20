import React, { useCallback, useEffect, useState } from 'react';
import { askConfirm, askPrompt } from './ui.jsx';
import { api } from '../api.js';
import { I, todayLocal } from './Dashboard.jsx';

/* Phase B (feature 9) — teacher leave self-service and lecture
   rescheduling requests.
   Teacher: apply for own leave (with coverage/substitute note),
   withdraw while pending, see decisions; see/withdraw own
   rescheduling requests (filed from My Lectures).
   Admin/HOD: decide teacher leaves with a coverage note and
   substitute, and decide rescheduling requests — approving a
   request moves the lecture after a fresh conflict check.
   The server enforces every rule; this screen only presents it. */

const LEAVE_TYPES = ['Sick Leave', 'Casual Leave', 'Emergency Leave', 'Other'];
const chipFor = (s) => (s === 'Approved' ? 'present' : s === 'Rejected' ? 'absent' : s === 'Withdrawn' ? 'none' : 'leave');
const slotText = (x) => (x ? `${x.date} ${x.startTime || ''}–${x.endTime || ''}${x.room ? ` · Room ${x.room}` : ''}` : '—');

function AffectedLectures({ leave }) {
  if (!leave.affectedLectures || leave.affectedLectures.length === 0) {
    return <span className="muted">No scheduled lectures in this range.</span>;
  }
  return (
    <span className="muted">
      Affected: {leave.affectedLectures.map((l) => `${l.subject} (${l.date}${l.startTime ? ` ${l.startTime}` : ''})`).join('; ')}
    </span>
  );
}

export function TeacherLeaveSelfService({ teacher, data }) {
  const teachers = (data && data.teachers) || [];
  const [leaves, setLeaves] = useState(null);
  const [requests, setRequests] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    leaveType: 'Casual Leave', fromDate: todayLocal(), toDate: todayLocal(),
    reason: '', coverageNote: '', substituteTeacherId: '',
  });
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  const load = useCallback(() => {
    api.get('/api/teacher-leaves').then((r) => setLeaves(r.leaves || [])).catch((ex) => { setErr(ex.message); setLeaves([]); });
    api.get('/api/lecture-reschedule-requests').then((r) => setRequests(r.requests || [])).catch(() => setRequests([]));
  }, []);
  useEffect(() => { load(); }, [load]);

  async function apply(e) {
    e.preventDefault();
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/teacher-leaves', form);
      setMsg(`Leave application submitted (${r.leave.fromDate} to ${r.leave.toDate}) — the Admin/HOD office will decide. ${r.leave.affectedLectures.length} lecture(s) are affected.`);
      setForm((f) => ({ ...f, reason: '', coverageNote: '', substituteTeacherId: '' }));
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function withdrawLeave(leave) {
    if (!await askConfirm(`Withdraw your leave application (${leave.fromDate} to ${leave.toDate})?`)) return;
    setErr(''); setMsg('');
    try { await api.post(`/api/teacher-leaves/${leave.id}/withdraw`, {}); setMsg('Leave application withdrawn.'); load(); }
    catch (ex) { setErr(ex.message); }
  }
  async function withdrawRequest(request) {
    if (!await askConfirm(`Withdraw the rescheduling request for ${request.subject}?`)) return;
    setErr(''); setMsg('');
    try { await api.post(`/api/lecture-reschedule-requests/${request.id}/withdraw`, {}); setMsg('Rescheduling request withdrawn.'); load(); }
    catch (ex) { setErr(ex.message); }
  }

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3><span className="dash-ic">{I.calendar(20)}</span> My Leave</h3>
        <p className="muted">Apply for your own leave here. The Admin/HOD decides; name a substitute and add a coverage note so your lectures are covered. Approved leave is marked in teacher attendance automatically.</p>
        {err && <div className="error" role="alert">{err}</div>}
        {msg && <div className="success" role="status">{msg}</div>}
        <form onSubmit={apply}>
          <div className="row" style={{ alignItems: 'end' }}>
            <div><label>Leave Type</label>
              <select value={form.leaveType} onChange={(e) => set({ leaveType: e.target.value })}>
                {LEAVE_TYPES.map((t) => <option key={t}>{t}</option>)}
              </select></div>
            <div><label>From Date</label><input type="date" value={form.fromDate} onChange={(e) => set({ fromDate: e.target.value })} required /></div>
            <div><label>To Date</label><input type="date" value={form.toDate} onChange={(e) => set({ toDate: e.target.value })} required /></div>
            <div><label>Substitute Teacher (optional)</label>
              <select value={form.substituteTeacherId} onChange={(e) => set({ substituteTeacherId: e.target.value })}>
                <option value="">No substitute named</option>
                {teachers.filter((t) => t.teacherId !== (teacher && teacher.teacherId)).map((t) => (
                  <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>
                ))}
              </select></div>
          </div>
          <div className="row">
            <div><label>Reason</label><input value={form.reason} onChange={(e) => set({ reason: e.target.value })} required placeholder="Why do you need leave?" /></div>
            <div><label>Coverage Note (optional)</label><input value={form.coverageNote} onChange={(e) => set({ coverageNote: e.target.value })} placeholder="e.g. Sir Bilal will take my Evening lectures" /></div>
          </div>
          <p style={{ marginTop: 12 }}>
            <button type="submit" className="btn" disabled={busy}>{busy ? 'Submitting…' : 'Submit Leave Application'}</button>
          </p>
        </form>
        <h4>My Applications</h4>
        {leaves === null && <p className="muted">Loading…</p>}
        {leaves && leaves.length === 0 && <p className="muted">No leave applications yet.</p>}
        {(leaves || []).map((l) => (
          <div className="roster-item" key={l.id}>
            <div>
              <b>{l.leaveType}</b> <span className="muted">{l.fromDate} to {l.toDate} · {l.totalDays} day(s)</span>{' '}
              <span className={`chip ${chipFor(l.status)}`}>{l.status}</span>
              <br /><span className="muted">{l.reason}</span>
              <br /><AffectedLectures leave={l} />
              {l.substituteTeacherName && <><br /><span className="muted">Substitute: {l.substituteTeacherName}</span></>}
              {l.coverageNote && <><br /><span className="muted">Coverage: {l.coverageNote}</span></>}
              {l.decidedBy && <><br /><span className="muted">Decided by {l.decidedBy}{l.decisionReason ? ` — ${l.decisionReason}` : ''}</span></>}
            </div>
            {l.status === 'Pending' && (
              <button type="button" className="btn small ghost" onClick={() => withdrawLeave(l)}>Withdraw</button>
            )}
          </div>
        ))}
      </div>

      <div className="card">
        <h3><span className="dash-ic">{I.clock(20)}</span> My Lecture Rescheduling Requests</h3>
        <p className="muted">File a request from <b>My Lectures</b> (Reschedule button on a scheduled lecture). The Admin/HOD decides — the lecture moves only after approval, and students are notified.</p>
        {requests === null && <p className="muted">Loading…</p>}
        {requests && requests.length === 0 && <p className="muted">No rescheduling requests yet.</p>}
        {(requests || []).map((r) => (
          <div className="roster-item" key={r.id}>
            <div>
              <b>{r.subject}</b> <span className={`chip ${chipFor(r.status)}`}>{r.status}</span>
              <br /><span className="muted">{slotText(r.from)} → {slotText(r.to)}</span>
              <br /><span className="muted">{r.reason}</span>
              {r.decidedBy && <><br /><span className="muted">Decided by {r.decidedBy}{r.decisionReason ? ` — ${r.decisionReason}` : ''}</span></>}
            </div>
            {r.status === 'Pending' && (
              <button type="button" className="btn small ghost" onClick={() => withdrawRequest(r)}>Withdraw</button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function AdminTeacherLeaveQueue({ data }) {
  const teachers = (data && data.teachers) || [];
  const [leaves, setLeaves] = useState(null);
  const [requests, setRequests] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [coverage, setCoverage] = useState({}); // leaveId -> { note, substituteTeacherId, reason }

  const load = useCallback(() => {
    api.get('/api/teacher-leaves').then((r) => setLeaves(r.leaves || [])).catch((ex) => { setErr(ex.message); setLeaves([]); });
    api.get('/api/lecture-reschedule-requests').then((r) => setRequests(r.requests || [])).catch(() => setRequests([]));
  }, []);
  useEffect(() => { load(); }, [load]);

  const cov = (id) => coverage[id] || {};
  const setCov = (id, patch) => setCoverage((m) => ({ ...m, [id]: { ...(m[id] || {}), ...patch } }));

  async function decideLeave(leave, status) {
    const c = cov(leave.id);
    const reason = (c.reason || '').trim();
    if (status === 'Rejected' && !reason) { setErr('Remarks are required when rejecting — tell the teacher why.'); return; }
    setErr(''); setMsg(''); setBusy(leave.id);
    try {
      const r = await api.post(`/api/teacher-leaves/${leave.id}/decision`, {
        status, reason,
        ...(c.note !== undefined ? { coverageNote: c.note } : {}),
        ...(c.substituteTeacherId !== undefined ? { substituteTeacherId: c.substituteTeacherId } : {}),
      });
      setMsg(`Leave ${status.toLowerCase()} for ${leave.teacherName}.${status === 'Approved' ? ` Teacher attendance marked Leave for ${r.markedLeaveDates.length} date(s)${r.skippedDates.length ? `; already-marked dates left unchanged: ${r.skippedDates.map((x) => `${x.date} (${x.status})`).join(', ')}` : ''}.` : ''}`);
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function decideRequest(request, status) {
    let reason = '';
    if (status === 'Rejected') {
      reason = await askPrompt(`Reject the rescheduling request for ${request.subject}?\n\nReason (required — the teacher sees it):`, '') || '';
      if (!reason.trim()) return;
    }
    setErr(''); setMsg(''); setBusy(request.id);
    try {
      await api.post(`/api/lecture-reschedule-requests/${request.id}/decision`, { status, reason: reason.trim() });
      setMsg(`Rescheduling request ${status.toLowerCase()} — ${request.subject} ${status === 'Approved' ? `moved to ${slotText(request.to)}; students notified` : 'stays at its current slot'}.`);
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }

  const pendingLeaves = (leaves || []).filter((l) => l.status === 'Pending');
  const decidedLeaves = (leaves || []).filter((l) => l.status !== 'Pending').slice(0, 10);
  const pendingRequests = (requests || []).filter((r) => r.status === 'Pending');
  const decidedRequests = (requests || []).filter((r) => r.status !== 'Pending').slice(0, 10);

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3><span className="dash-ic">{I.calendar(20)}</span> Teacher Leave Applications{pendingLeaves.length ? ` — ${pendingLeaves.length} pending` : ''}</h3>
        <p className="muted">Teachers apply for their own leave. Approve with a coverage note and substitute where needed; approval marks teacher attendance Leave (already-marked dates are never overwritten).</p>
        {err && <div className="error" role="alert">{err}</div>}
        {msg && <div className="success" role="status">{msg}</div>}
        {leaves === null && <p className="muted">Loading…</p>}
        {leaves && pendingLeaves.length === 0 && <p className="muted">No pending teacher leave applications.</p>}
        {pendingLeaves.map((l) => (
          <div key={l.id} style={{ borderTop: '1px solid var(--line, #dde3ec)', padding: '10px 0' }}>
            <b>{l.teacherName}</b> <span className="muted">({l.teacherId}) · {l.leaveType} · {l.fromDate} to {l.toDate} · {l.totalDays} day(s)</span>
            <br /><span className="muted">{l.reason}</span>
            <br /><AffectedLectures leave={l} />
            <div className="row" style={{ alignItems: 'end', marginTop: 8 }}>
              <div><label>Substitute Teacher</label>
                <select value={cov(l.id).substituteTeacherId !== undefined ? cov(l.id).substituteTeacherId : (l.substituteTeacherId || '')}
                  onChange={(e) => setCov(l.id, { substituteTeacherId: e.target.value })}>
                  <option value="">No substitute</option>
                  {teachers.filter((t) => t.active !== false && t.teacherId !== l.teacherId).map((t) => (
                    <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>
                  ))}
                </select></div>
              <div><label>Coverage Note</label>
                <input value={cov(l.id).note !== undefined ? cov(l.id).note : (l.coverageNote || '')}
                  onChange={(e) => setCov(l.id, { note: e.target.value })} placeholder="How are the lectures covered?" /></div>
              <div><label>Remarks (required to reject)</label>
                <input value={cov(l.id).reason || ''} onChange={(e) => setCov(l.id, { reason: e.target.value })} placeholder="Decision remarks" /></div>
            </div>
            <p style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button type="button" className="btn small green" disabled={busy === l.id} onClick={() => decideLeave(l, 'Approved')}>Approve Leave</button>
              <button type="button" className="btn small red" disabled={busy === l.id} onClick={() => decideLeave(l, 'Rejected')}>Reject</button>
            </p>
          </div>
        ))}
        {decidedLeaves.length > 0 && (
          <>
            <h4>Recent Decisions</h4>
            {decidedLeaves.map((l) => (
              <div className="roster-item" key={l.id}>
                <div><b>{l.teacherName}</b> <span className="muted">{l.leaveType} · {l.fromDate} to {l.toDate}</span>{' '}
                  <span className={`chip ${chipFor(l.status)}`}>{l.status}</span>
                  {l.decidedBy && <><br /><span className="muted">By {l.decidedBy}{l.decisionReason ? ` — ${l.decisionReason}` : ''}{l.substituteTeacherName ? ` · Substitute: ${l.substituteTeacherName}` : ''}</span></>}
                </div>
              </div>
            ))}
          </>
        )}
      </div>

      <div className="card">
        <h3><span className="dash-ic">{I.clock(20)}</span> Lecture Rescheduling Requests{pendingRequests.length ? ` — ${pendingRequests.length} pending` : ''}</h3>
        <p className="muted">Teachers ask to move a scheduled lecture. Approving re-checks teacher, class and room conflicts at decision time, then moves the lecture and notifies students.</p>
        {requests === null && <p className="muted">Loading…</p>}
        {requests && pendingRequests.length === 0 && <p className="muted">No pending rescheduling requests.</p>}
        {pendingRequests.map((r) => (
          <div className="roster-item" key={r.id}>
            <div>
              <b>{r.subject}</b> <span className="muted">{r.teacherName} ({r.teacherId})</span>
              <br /><span className="muted">{slotText(r.from)} → {slotText(r.to)}</span>
              <br /><span className="muted">{r.reason}</span>
            </div>
            <span style={{ display: 'inline-flex', gap: 6 }}>
              <button type="button" className="btn small green" disabled={busy === r.id} onClick={() => decideRequest(r, 'Approved')}>Approve &amp; Move</button>
              <button type="button" className="btn small red" disabled={busy === r.id} onClick={() => decideRequest(r, 'Rejected')}>Reject</button>
            </span>
          </div>
        ))}
        {decidedRequests.length > 0 && (
          <>
            <h4>Recent Decisions</h4>
            {decidedRequests.map((r) => (
              <div className="roster-item" key={r.id}>
                <div><b>{r.subject}</b> <span className="muted">{r.teacherName} · {slotText(r.from)} → {slotText(r.to)}</span>{' '}
                  <span className={`chip ${chipFor(r.status)}`}>{r.status}</span></div>
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
