import React, { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { askConfirm } from './ui.jsx';
const StudentScanQr = lazyWithRetry(() => import('./DynamicQr.jsx').then((m) => ({ default: m.StudentScanQr })));
const StudentDigitalCheckIn = lazyWithRetry(() => import('./DigitalAttendance.jsx').then((m) => ({ default: m.StudentDigitalCheckIn })));
import { lazyWithRetry } from '../lazyRetry.js';
import { HelpButton } from './Help.jsx';
import { api, LEAVE_REASONS } from '../api.js';
import QrCard from './QrCard.jsx';
import { FingerprintStudent } from './Fingerprint.jsx';
import LeaveLetter, { LeaveDocumentButton } from './LeaveLetter.jsx';
import { ChangePassword } from './TeacherPortal.jsx';
import { I, HeroRow, StatCard, AttendanceChart, QuickActions, RecentActivity } from './Dashboard.jsx';
import { NewsSection, LatestNews } from './News.jsx';
import { MyTimetable } from './TimetableBuilder.jsx';
import PhoneInput from './PhoneInput.jsx';
import { PhotoPicker, useStudentPhoto } from './StudentPhoto.jsx';
import { formatPkPhone } from '../phone.js';
const StudentExamSlips = lazyWithRetry(() => import('./Examination.jsx').then((m) => ({ default: m.StudentExamSlips })));


function StudentNotifications() {
  const [list, setList] = useState(null);
  const [cat, setCat] = useState('All');
  const [err, setErr] = useState('');
  const load = () => api.get('/api/notifications?limit=50')
    .then((r) => setList(r.notifications || []))
    .catch((ex) => setErr(ex.message));
  /* Braces matter: useEffect(load) returns the promise, React stores
     it as cleanup and crashes ("n is not a function") on unmount —
     owner phone crash leaving Notifications (2026-12-19). */
  useEffect(() => { load(); }, []);
  async function markAll() {
    try { await api.post('/api/notifications/read-all', {}); } catch { /* list refresh below shows the real state */ }
    load();
  }
  if (list === null && !err) return <div className="card">Loading…</div>;
  return (
    <div className="card">
      <h3>Notifications</h3>
      {err && <div className="error">{err}</div>}
      {list && list.length === 0 && <p className="muted">No notifications yet. Lecture, attendance, leave and device updates will appear here. College announcements are in the Announcements tab.</p>}
      {list && list.some((n) => !n.read) && <p><button className="btn small ghost" onClick={markAll}>Mark all read</button></p>}
      <div className="row" style={{ marginBottom: 8 }}>
        {['All', 'Attendance', 'Timetable', 'Leave', 'Security', 'Announcements'].map((c) => (
          <button key={c} type="button" className={`btn small ${cat === c ? 'amber' : 'ghost'}`} onClick={() => setCat(c)}>{c}</button>
        ))}
      </div>
      {(list || []).filter((n) => {
        if (cat === 'All') return true;
        const t = String(n.type || '');
        if (cat === 'Attendance') return t.includes('attendance') || t.includes('dispute') || t === 'low-attendance';
        if (cat === 'Timetable') return t.includes('timetable') || t.includes('lecture');
        if (cat === 'Leave') return t.includes('leave');
        if (cat === 'Security') return t.includes('device') || t.includes('proxy') || t.includes('security');
        if (cat === 'Announcements') return t === 'news' || t.includes('announcement');
        return true;
      }).map((n) => (
        <div key={n.id} className={`notif-row ${n.read ? '' : 'unread'}`}>
          <b>{n.title}</b>
          <div>{n.message}</div>
          <div className="muted">{String(n.createdAt || '').slice(0, 16).replace('T', ' ')}</div>
        </div>
      ))}
    </div>
  );
}

function Calendar({ history }) {
  const [cursor, setCursor] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const byDate = useMemo(() => {
    const map = {};
    history.forEach((l) => {
      if (!map[l.date]) map[l.date] = [];
      /* Phase 7 (G-15): a cancelled lecture is its own calendar state,
         not "Not Marked". */
      map[l.date].push(l.lectureStatus === 'Cancelled' ? 'Cancelled' : l.status);
    });
    return map;
  }, [history]);

  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  const cls = (d) => {
    const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const st = byDate[key];
    if (!st) return 'day';
    if (st.every((x) => x === 'Cancelled')) return 'day cancelled';
    const marked = st.filter((x) => x !== 'Not Marked' && x !== 'Cancelled');
    if (!marked.length) return 'day';
    if (marked.every((x) => x === 'Present' || x === 'Late')) return 'day present';
    if (marked.every((x) => x === 'Absent')) return 'day absent';
    if (marked.every((x) => x === 'Leave')) return 'day leave';
    return 'day mixed';
  };

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3>Attendance Calendar</h3>
        <div>
          <button className="btn small ghost" onClick={() => setCursor(new Date(year, month - 1, 1))}>‹</button>{' '}
          <b>{cursor.toLocaleString('en', { month: 'long' })} {year}</b>{' '}
          <button className="btn small ghost" onClick={() => setCursor(new Date(year, month + 1, 1))}>›</button>
        </div>
      </div>
      <div className="cal">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <div key={d} className="dow">{d}</div>)}
        {cells.map((d, i) => d === null
          ? <div key={i} className="day empty" />
          : <div key={i} className={cls(d)}><span className="n">{d}</span></div>)}
      </div>
      <p className="muted" style={{ marginTop: 8 }}>Green = all lectures present • Red = absent • Yellow = leave • Orange = mixed day • Grey = lecture cancelled</p>
    </div>
  );
}

/* Student portal — tab state lives in the app shell (sidebar navigation):
   dashboard / card / attendance / apply / leaves. */
/* Phase 10F: Student My Subjects — the subject offerings for the
   student's own class/group (server-scoped GET /api/offerings),
   with the teacher(s) assigned to each. Read-only. */
function StudentMySubjects({ student }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get('/api/offerings')
      .then((r) => setRows(r.offerings || []))
      .catch((ex) => { setErr(ex.message); setRows([]); });
  }, []);
  return (
    <div className="card">
      <h3>My Subjects <HelpButton guide="studentMySubjects" /></h3>
      <p className="muted">
        {student.department} · {student.program} · {student.session} · {student.semester} Sem · {student.shift}
        {student.groupName ? ` · Group ${student.groupName}` : ''} — the subjects and teachers of this class.
      </p>
      {err && <div className="error">{err}</div>}
      {rows === null && <p className="muted">Loading…</p>}
      {rows !== null && rows.length === 0 && (
        <p className="muted">No subjects have been added for your class yet — they will appear here once the Admin/HOD publishes your class timetable.</p>
      )}
      {rows !== null && rows.length > 0 && (
        <div className="tbl-wrap">
          <table>
            <thead><tr><th>Subject</th><th>Code</th><th>Type</th><th>Teacher</th><th>Group</th></tr></thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.id}>
                  <td><b>{o.subjectName}</b></td>
                  <td>{o.subjectCode || '—'}</td>
                  <td>{o.subjectType || 'Theory'}</td>
                  <td>{o.teachers && o.teachers.length ? o.teachers.map((t) => t.teacherName).join(', ') : <span className="muted">No teacher assigned</span>}</td>
                  <td>{o.groupName ? `Group ${o.groupName}` : 'Whole class'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}


/* My Academics (owner 2026-12-19): enrollment + subjects + semester
   merged. Credit units: required = creditHours x 16 (configurable
   server-side), completed = Closed lectures only. */
function StudentAcademics() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => { api.get('/api/student/academics').then(setData).catch((ex) => setErr(ex.message)); }, []);
  if (!data && !err) return <div className="card">Loading…</div>;
  if (err) return <div className="card"><div className="error">{err}</div></div>;
  const e = data.enrollment; const sem = data.semester;
  return (
    <div>
      <div className="card">
        <h3>My Academics</h3>
        <div className="tbl-wrap"><table><tbody>
          <tr><td style={{ width: 180 }}><b>Student</b></td><td>{e.name} · College Roll {e.collegeRoll}{e.gcRoll ? ` · GC Roll ${e.gcRoll}` : ''}</td></tr>
          <tr><td><b>Department</b></td><td>{e.department}</td></tr>
          <tr><td><b>Programme</b></td><td>{e.program} · Session {e.session}</td></tr>
          <tr><td><b>Semester</b></td><td>{e.semester} Semester · {e.shift}{e.groupName ? ` · Group ${e.groupName}` : ' · Whole class'}</td></tr>
          <tr><td><b>Enrollment</b></td><td>{e.active ? 'Active' : 'Inactive'} · {sem.teachingWeeks} teaching weeks · {sem.subjectCount} subjects · {sem.totalCreditHours} total credit hours</td></tr>
          {(sem.startDate || sem.endDate) && <tr><td><b>Semester Dates</b></td><td>{sem.startDate || '—'} → {sem.endDate || '—'}</td></tr>}
        </tbody></table></div>
        <p className="muted" style={{ marginTop: 8 }}>1 credit hour = {sem.lectureUnitsPerCreditHour} lecture units. Enrollment changes are made by the college office only.</p>
      </div>
      <div className="card">
        <h3>My Subjects</h3>
        {data.subjects.length === 0 && <p className="muted">No subjects have been published for your class yet.</p>}
        {data.subjects.length > 0 && (
          <div className="tbl-wrap"><table>
            <thead><tr><th>Subject</th><th>Type</th><th>Credit Hours</th><th>Teacher</th><th>Lecture Units</th><th>Progress</th></tr></thead>
            <tbody>{data.subjects.map((x) => (
              <tr key={x.subjectId || x.subject}>
                <td><b>{x.subjectCode ? `${x.subjectCode} — ` : ''}{x.subject}</b>{x.warning ? <><br /><span className="muted">{x.warning}</span></> : null}</td>
                <td>{x.subjectType}</td>
                <td>{x.creditHours ?? 'Not recorded'}</td>
                <td>{x.teachers.length ? x.teachers.join(', ') : <span className="muted">No teacher assigned</span>}</td>
                <td>{x.requiredUnits == null ? '—' : `${x.completedUnits} of ${x.requiredUnits} completed · ${x.remainingUnits} remaining`}</td>
                <td>{x.progressPercent == null ? '—' : <span className="chip present">{x.progressPercent}%</span>}</td>
              </tr>))}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}

/* Security & Devices (owner 2026-12-19): registered device,
   replacement/lost requests, sessions, login activity, password. */
function StudentSecurity() {
  const [data, setData] = useState(null);
  const [sec, setSec] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({ kind: 'replacement', category: 'New Mobile', explanation: '' });
  const [busy, setBusy] = useState(false);
  const load = () => {
    api.get('/api/digital-attendance/my-device').then(setData).catch((ex) => setErr(ex.message));
    api.get('/api/auth/security').then(setSec).catch(() => {});
  };
  useEffect(() => { load(); }, []);
  async function submit(e) {
    e.preventDefault(); setBusy(true); setErr(''); setMsg('');
    try {
      const r = await api.post('/api/digital-attendance/my-device/request', form);
      setMsg(r.message); setForm({ ...form, explanation: '' }); load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function logoutOthers() {
    if (!await askConfirm('Sign out all other sessions? This device stays signed in.')) return;
    try { const r = await api.post('/api/auth/logout-others', {}); setMsg(r.message); load(); }
    catch (ex) { setErr(ex.message); }
  }
  const active = data && data.activeDevice;
  return (
    <div>
      <div className="card">
        <h3>Security &amp; Devices</h3>
        <p className="muted">Your account is linked to one primary mobile device. Attendance verification is only accepted from this registered device.</p>
        {err && <div className="error">{err}</div>}
        {msg && <div className="success">{msg}</div>}
        {!data && !err && <p className="muted">Loading device status…</p>}
        {data && (active ? (
          <div className="tbl-wrap"><table><tbody>
            <tr><td style={{ width: 180 }}><b>Registered Device</b></td><td>{active.label || active.platform} · {active.platform}</td></tr>
            <tr><td><b>Status</b></td><td><span className="chip present">{active.status}</span></td></tr>
            <tr><td><b>Registered</b></td><td>{active.registeredAt ? new Date(active.registeredAt).toLocaleString() : '—'}</td></tr>
            <tr><td><b>Last Used</b></td><td>{active.lastAuthenticatedAt ? new Date(active.lastAuthenticatedAt).toLocaleString() : '—'}</td></tr>
            <tr><td><b>Device Key</b></td><td>{active.keyFingerprint}</td></tr>
          </tbody></table></div>
        ) : <p className="muted">No active device is registered yet — it binds automatically on first Student app login.</p>)}
        {data && data.devices.length > 1 && (
          <div style={{ marginTop: 10 }}>
            <h4>Device History</h4>
            {data.devices.map((d) => (
              <div className="roster-item" key={d.id}>
                <div><b>{d.label || d.platform}</b> <span className="muted">key {d.keyFingerprint}{d.revocationReason ? ` · ${d.revocationReason}` : ''}</span></div>
                <span className={`chip ${d.status === 'Active' ? 'present' : d.status === 'Pending' ? 'leave' : 'none'}`}>{d.status}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="card">
        <h3>Request Device Replacement / Report Lost Device</h3>
        <p className="muted">A second device never becomes active automatically — Admin/HOD approval is required, and the old device is revoked only then.</p>
        <form onSubmit={submit}>
          <div className="row">
            <div><label>Request</label>
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value, category: e.target.value === 'lost' ? 'Lost' : 'New Mobile' })}>
                <option value="replacement">Request Device Replacement</option>
                <option value="lost">Report Lost Device</option>
              </select></div>
            <div><label>Reason</label>
              <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {['Lost', 'Stolen', 'Damaged', 'New Mobile', 'Factory Reset', 'Other'].map((c) => <option key={c} value={c}>{c}</option>)}
              </select></div>
          </div>
          <label>Explanation</label>
          <input value={form.explanation} onChange={(e) => setForm({ ...form, explanation: e.target.value })} placeholder="e.g. I bought a new mobile and need this account moved" required />
          <button className="btn amber" style={{ marginTop: 8 }} disabled={busy}>{busy ? 'Sending…' : 'Send Request'}</button>
        </form>
        {data && data.replacementRequests.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <h4>My Requests</h4>
            {data.replacementRequests.map((r) => (
              <div className="roster-item" key={r.id}>
                <div><b>{r.requestKind === 'lost' ? 'Lost device' : 'Replacement'}</b> — {r.reason}<br />
                  <span className="muted">{String(r.requestedAt || '').slice(0, 16).replace('T', ' ')}{r.reviewComment ? ` · ${r.reviewComment}` : ''}</span></div>
                <span className={`chip ${r.status === 'Pending' ? 'leave' : r.status === 'Approved' ? 'present' : 'absent'}`}>{r.status}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="card">
        <h3>Sessions &amp; Security Activity</h3>
        {sec && <p className="muted">{sec.sessions.length} active session{sec.sessions.length === 1 ? '' : 's'}.</p>}
        {sec && sec.sessions.map((x, i) => (
          <div className="roster-item" key={i}>
            <div>{x.current ? <b>This device</b> : 'Other session'}<br />
              <span className="muted">Signed in {x.createdAt ? new Date(x.createdAt).toLocaleString() : '—'} · last active {x.lastSeenAt ? new Date(x.lastSeenAt).toLocaleString() : '—'}</span></div>
            {x.current && <span className="chip present">Current</span>}
          </div>
        ))}
        {sec && sec.sessions.length > 1 && <button type="button" className="btn small ghost" onClick={logoutOthers}>Logout Other Sessions</button>}
        {data && data.securityActivity.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <h4>Device Activity</h4>
            {data.securityActivity.slice(0, 10).map((x) => (
              <div className="roster-item" key={x.id}>
                <div>{x.reason}<br /><span className="muted">{String(x.at || '').slice(0, 16).replace('T', ' ')}</span></div>
              </div>
            ))}
          </div>
        )}
        {sec && sec.loginHistory.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <h4>Login History</h4>
            {sec.loginHistory.slice(0, 10).map((x, i) => (
              <div className="roster-item" key={i}>
                <div>{x.type === 'login-success' ? 'Successful sign-in' : 'Failed sign-in attempt'}<br />
                  <span className="muted">{String(x.at || '').slice(0, 16).replace('T', ' ')}</span></div>
              </div>
            ))}
          </div>
        )}
      </div>
      <ChangePassword staff={false} />
    </div>
  );
}

export default function StudentPortal({ student, tab = 'dashboard', goTo, profileSection = 'details' }) {
  const [sum, setSum] = useState(null);
  const blankLeave = () => ({
    fromDate: '', toDate: '', leaveType: 'Casual Leave',
    reason: LEAVE_REASONS[0], reasonDetail: '',
    contact: formatPkPhone(student.phone),
  });
  const [leave, setLeave] = useState(blankLeave);
  const [leaveFile, setLeaveFile] = useState(null);
  const [printLeaveId, setPrintLeaveId] = useState(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  /* Phase 5 (Spec 2 Part 6): correction-request (dispute) form state. */
  const [disputeFor, setDisputeFor] = useState('');
  const [disputeForm, setDisputeForm] = useState({ requestedStatus: 'Present', reason: '' });
  const [dMsg, setDMsg] = useState('');
  const [dErr, setDErr] = useState('');
  const [pwChanged, setPwChanged] = useState(false);
  const [leaveTab, setLeaveTab] = useState('apply');
  const [showScan, setShowScan] = useState(false);

  function printCard() {
    setPrintLeaveId(null);
    setTimeout(() => window.print(), 60);
  }
  function printLeave(id) {
    setPrintLeaveId(id);
    setTimeout(() => window.print(), 60);
  }

  /* Normalize the summary shape: a missing/renamed field must
     degrade to an empty section, never crash the whole app. */
  const normalizeSum = (r) => (r && r.student ? {
    ...r,
    overall: r.overall || { present: 0, late: 0, absent: 0, leave: 0, total: 0, percentage: 0 },
    subjects: Array.isArray(r.subjects) ? r.subjects : [],
    todayLectures: Array.isArray(r.todayLectures) ? r.todayLectures : [],
    history: Array.isArray(r.history) ? r.history : [],
    leaves: Array.isArray(r.leaves) ? r.leaves : [],
    disputes: Array.isArray(r.disputes) ? r.disputes : [],
  } : null);
  const load = () => api.get(`/api/student/${student.id}/summary`).then((r) => setSum(normalizeSum(r))).catch(() => {});
  /* The braces matter: an effect must never RETURN the promise — React
     would store it as the cleanup function and crash the whole app
     ("x is not a function") when this component unmounts. */
  useEffect(() => { load(); }, [student.id]);

  /* Phase 7 (C19b / G-31): My Attendance filters — date range, subject
     and status are applied by re-calling the summary endpoint (the
     server filters the history). The unfiltered summary stays the
     source for the dashboard and the other tabs. */
  const [attFilters, setAttFilters] = useState({ from: '', to: '', subject: '', status: '' });
  const [fSum, setFSum] = useState(null);
  const attFiltered = !!(attFilters.from || attFilters.to || attFilters.subject || attFilters.status);
  useEffect(() => {
    if (!attFiltered) { setFSum(null); return; }
    let cancelled = false;
    const p = new URLSearchParams();
    if (attFilters.from) p.set('from', attFilters.from);
    if (attFilters.to) p.set('to', attFilters.to);
    if (attFilters.subject) p.set('subject', attFilters.subject);
    if (attFilters.status) p.set('status', attFilters.status);
    api.get(`/api/student/${student.id}/summary?${p.toString()}`)
      .then((r) => { if (!cancelled) setFSum(normalizeSum(r)); })
      .catch(() => { if (!cancelled) setFSum(null); });
    return () => { cancelled = true; };
  }, [attFilters, student.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Phase 7 (G-05): Profile tab — editable phone + feedback. */
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [pMsg, setPMsg] = useState('');
  const [pErr, setPErr] = useState('');
  const [pBusy, setPBusy] = useState(false);
  useEffect(() => { if (sum) { setPhone(formatPkPhone(sum.student.phone)); setEmail(sum.student.email || ''); } }, [sum && sum.student && sum.student.phone, sum && sum.student && sum.student.email]); // eslint-disable-line react-hooks/exhaustive-deps
  async function savePhone(e) {
    e.preventDefault();
    setPMsg(''); setPErr(''); setPBusy(true);
    try {
      await api.put('/api/student/profile', { phone: phone.trim(), email: email.trim() });
      setPMsg('Profile updated.');
      load();
    } catch (ex) { setPErr(ex.message); }
    finally { setPBusy(false); }
  }
  /* Student photo (owner 2026-12-12): optional — student uploads /
     replaces / removes his own photo from his profile; it appears
     on his ID card. */
  const myPhoto = useStudentPhoto(sum && sum.student);
  const [photoPick, setPhotoPick] = useState(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  async function savePhoto() {
    if (!photoPick) return;
    setPMsg(''); setPErr(''); setPhotoBusy(true);
    try {
      await api.post(`/api/students/${student.id}/photo`, { photo: { fileName: photoPick.fileName, dataBase64: photoPick.dataBase64 } });
      setPhotoPick(null);
      setPMsg('Photo uploaded — it will now appear on your ID card.');
      load();
    } catch (ex) { setPErr(ex.message); }
    finally { setPhotoBusy(false); }
  }
  async function removePhoto() {
    if (!await askConfirm('Remove your photo? Your initials will be shown on the ID card instead.')) return;
    setPMsg(''); setPErr(''); setPhotoBusy(true);
    try {
      await api.del(`/api/students/${student.id}/photo`);
      setPhotoPick(null);
      setPMsg('Photo removed.');
      load();
    } catch (ex) { setPErr(ex.message); }
    finally { setPhotoBusy(false); }
  }
  async function withdrawLeave(l) {
    if (!await askConfirm(`Withdraw this leave application?\n\n${l.leaveType || 'Leave'} — ${l.fromDate} → ${l.toDate}\n\nA withdrawn application can no longer be approved or rejected.`)) return;
    setMsg(''); setErr('');
    try {
      await api.post(`/api/leaves/${l.id}/withdraw`, {});
      setMsg('Leave application withdrawn.');
      load();
    } catch (ex) { setErr(ex.message); }
  }

  /* Temporary password (College Roll) first login: force a new
     strong password before anything else opens. */
  if (student.mustChangePassword && !pwChanged) {
    return (
      <div>
        <div className="error" style={{ marginBottom: 12 }}>You signed in with your temporary password (your College Roll No.). Please set a new strong password below to continue.</div>
        <ChangePassword staff={false} strong onChanged={() => { setPwChanged(true); load(); }} />
      </div>
    );
  }
  if (!sum) return <div className="card">Loading…</div>;
  /* Phase 7 (G-15): the warn threshold comes from the summary payload
     (the Admin's configured defaulter threshold), never hardcoded. */
  const threshold = sum.threshold != null ? sum.threshold : 75;
  const attSum = fSum || sum;
  const attByDate = {};
  attSum.history.forEach((l) => {
    if (!attByDate[l.date]) attByDate[l.date] = [];
    attByDate[l.date].push(l);
  });
  const attDates = Object.keys(attByDate).sort().reverse();

  const byDate = {};
  sum.history.forEach((l) => {
    if (!byDate[l.date]) byDate[l.date] = [];
    byDate[l.date].push(l);
  });
  const dates = Object.keys(byDate).sort().reverse();

  /* Own daily present-% for the last 5 class days with marked lectures.
     Phase 5: whether Late counts as attended follows the Admin's
     calculation policy, exactly like the server. */
  const lateCounts = !sum.policy || sum.policy.lateCountsAsAttended !== false;
  const mySeries = Object.keys(byDate).sort()
    .map((date) => {
      const day = byDate[date].filter((l) => l.status !== 'Not Marked');
      if (!day.length) return null;
      const present = day.filter((l) => l.status === 'Present' || (lateCounts && l.status === 'Late')).length;
      const d = new Date(`${date}T12:00:00`);
      return {
        date,
        present,
        marked: day.length,
        pct: Math.round((present / day.length) * 1000) / 10,
        l1: d.toLocaleDateString('en', { weekday: 'short' }),
        l2: `(${d.toLocaleDateString('en', { month: 'short' })} ${d.getDate()})`,
      };
    })
    .filter(Boolean)
    .slice(-5);

  const absentCount = sum.overall.absent || 0;

  const activity = [];
  sum.history
    .filter((l) => l.status !== 'Not Marked')
    .slice()
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, 4)
    .forEach((l) => activity.push({
      id: `h-${l.id}`,
      color: l.status === 'Present' || l.status === 'Late' ? 'teal' : l.status === 'Absent' ? 'red' : 'gold',
      icon: l.status === 'Present' || l.status === 'Late' ? I.checkCircle(16) : l.status === 'Absent' ? I.xCircle(16) : I.send(16),
      text: `Marked ${l.status} — ${l.subject}`,
      sub: `${l.date} • ${l.teacherName || ''}`,
      ts: new Date(`${l.date}T12:00:00`).getTime(),
    }));
  (sum.leaves || []).slice()
    .sort((a, b) => String(b.signedAt || b.appliedOn || '').localeCompare(String(a.signedAt || a.appliedOn || '')))
    .slice(0, 3)
    .forEach((l) => activity.push({
      id: `lv-${l.id}`,
      color: l.status === 'Pending' ? 'gold' : l.status === 'Approved' ? 'green' : 'red',
      icon: I.send(16),
      text: `Leave ${String(l.status).toLowerCase()} — ${l.leaveType || 'Leave'}`,
      sub: `${l.fromDate} → ${l.toDate} • ${l.reason}`,
      ts: new Date(l.signedAt || l.appliedOn || 0).getTime() || 0,
    }));
  activity.sort((a, b) => b.ts - a.ts);
  const recentActivity = activity.slice(0, 6);

  async function applyLeave(e) {
    e.preventDefault();
    setMsg(''); setErr('');
    try {
      /* Phase 5: optional supporting document (PDF/JPG/PNG ≤ 5 MB),
         sent as base64; the server verifies the real file type. */
      let document = null;
      if (leaveFile) {
        if (leaveFile.size > 5 * 1024 * 1024) { setErr('Document is larger than 5 MB — please compress the scan/photo and try again.'); return; }
        const dataBase64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
          reader.onerror = reject;
          reader.readAsDataURL(leaveFile);
        });
        document = { fileName: leaveFile.name, dataBase64 };
      }
      await api.post('/api/leaves', { studentId: student.id, ...leave, document });
      setMsg('Leave application submitted — your teacher will review it.'); setLeaveTab('mine');
      setLeave(blankLeave());
      setLeaveFile(null);
      load();
    } catch (ex) { setErr(ex.message); }
  }

  /* Phase 5 (Spec 2 Part 6): file a correction request against one of
     MY OWN records. The teacher/Admin decides; I never edit attendance
     myself. */
  const openDisputeLectures = new Set((sum.disputes || []).filter((d) => d.status === 'Pending').map((d) => d.lectureId));
  async function submitDispute(lectureId) {
    setDMsg(''); setDErr('');
    if (!disputeForm.reason.trim()) { setDErr('Please write the reason — what is wrong with this record?'); return; }
    try {
      await api.post('/api/disputes', { lectureId, requestedStatus: disputeForm.requestedStatus, reason: disputeForm.reason.trim() });
      setDMsg('Correction request sent — your teacher will review it.');
      setDisputeFor('');
      setDisputeForm({ requestedStatus: 'Present', reason: '' });
      load();
    } catch (ex) { setDErr(ex.message); }
  }

  const quick = [
    { label: 'Check In', icon: I.checkCircle(26), onClick: () => goTo && goTo('digital-checkin') },
    { label: 'View Timetable', icon: I.calendar(26), onClick: () => goTo && goTo('timetable') },
    { label: 'Attendance History', icon: I.list(26), onClick: () => goTo && goTo('attendance') },
    { label: 'Apply for Leave', icon: I.file(26), onClick: () => goTo && goTo('leave') },
  ];

  return (
    <div>
      {sum.student.active === false && (
        <div className="error">Your student account is currently <b>deactivated</b>. You can still view your record and history, but your QR card will not mark attendance. Please contact the college office or the Super Admin.</div>
      )}

      {tab === 'dashboard' && (
        <div>
          <HeroRow heading={<>Welcome back, <span>{sum.student.name}</span></>} goTo={goTo} />
          <div className="mb-4 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
            <StatCard color="gold" icon={I.checkCircle(26)} label="My Attendance" value={`${sum.overall.percentage}%`} />
            <StatCard color="teal" icon={I.check(26)} label="Present Lectures" value={sum.overall.present} />
            <StatCard color="red" icon={I.xCircle(26)} label="Absent Lectures" value={absentCount} />
            <StatCard color="navy" icon={I.book(26)} label="Held Lectures" value={sum.overall.total} />
            <StatCard color="teal" icon={I.clock(26)} label="Late" value={sum.overall.late || 0} />
            <StatCard color="gold" icon={I.send(26)} label="Approved Leave" value={sum.overall.leave || 0} />
          </div>
          <div className="mb-4 grid grid-cols-1 items-stretch gap-4 xl:grid-cols-[minmax(0,1.95fr)_minmax(0,1fr)]">
            <AttendanceChart
              series={mySeries}
              emptyText="No marked lectures yet — your chart appears once your attendance starts being marked."
            />
            <QuickActions items={quick} />
          </div>
          <div className="mb-4 grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.95fr)_minmax(0,1fr)]">
            <div className="card dash-card">
              <div className="dash-head">
                <h3><span className="dash-ic">{I.book(20)}</span> Today's Lectures</h3>
                <button className="link-btn" onClick={() => goTo && goTo('attendance')}>View All →</button>
              </div>
              {sum.todayLectures.length === 0 && <p className="muted">No lectures recorded today for your class. Open Check In when your teacher starts the lecture.</p>}
              {sum.todayLectures.map((l) => (
                <div className="roster-item" key={l.id}>
                  <div><b>{l.subject}</b><br /><span className="muted">{[l.teacherName, l.startTime && l.endTime ? `${l.startTime}–${l.endTime}` : l.startTime, l.room ? `Room ${l.room}` : ''].filter(Boolean).join(' · ')}</span></div>
                  {l.lectureStatus === 'Open' && l.status === 'Not Marked' && (
                    <button type="button" className="btn small amber" onClick={() => goTo && goTo('digital-checkin')}>Check In</button>
                  )}
                  {l.lectureStatus === 'Cancelled'
                    ? <span className="chip cancelled">Cancelled</span>
                    : <span className={`chip ${l.status === 'Not Marked' ? 'none' : (l.status || 'Not Marked').toLowerCase()}`}>{l.status}</span>}
                </div>
              ))}
            </div>
            <RecentActivity items={recentActivity} onViewAll={() => goTo && goTo('attendance')} />
          </div>
          <LatestNews goTo={goTo} />
          <Suspense fallback={null}><StudentExamSlips compact goTo={goTo} /></Suspense>
          <div className="card">
            <h3>Subject-wise Attendance</h3>
            <div className="tbl-wrap"><table><thead><tr><th>Subject</th><th>Attended</th><th>%</th></tr></thead>
              <tbody>{sum.subjects.map((s) => (
                <tr key={s.name}><td>{s.name}</td><td>{s.attended != null ? s.attended : s.present + (s.late || 0)}/{s.total}</td>
                  <td><span className={`chip ${s.percentage < threshold ? 'warn' : 'present'}`}>{s.percentage}%</span></td></tr>))}
              </tbody></table></div>
          </div>
        </div>
      )}

      {tab === 'scan-qr' && (
        <Suspense fallback={<div className="card">Loading…</div>}>
          <StudentScanQr student={sum.student} goTo={goTo} />
        </Suspense>
      )}
      {tab === 'digital-checkin' && (
        <div>
          <Suspense fallback={<div className="card">Loading…</div>}>
            <StudentDigitalCheckIn onScanQr={() => setShowScan((v) => !v)} scanOpen={showScan}>
            {showScan && (
              <div className="mb-3">
              <Suspense fallback={<p className="muted">Loading scanner…</p>}>
                <StudentScanQr student={sum.student} goTo={goTo} />
              </Suspense>
              </div>
            )}
            </StudentDigitalCheckIn>
          </Suspense>
        </div>
      )}
      {tab === 'fingerprint' && <FingerprintStudent />}
      {(tab === 'announcements' || tab === 'news') && <NewsSection />}
      {tab === 'notifications' && <StudentNotifications />}
      {(tab === 'academics' || tab === 'subjects' || tab === 'semester') && (<div><StudentAcademics /><Suspense fallback={<div className="card">Loading…</div>}><StudentExamSlips /></Suspense></div>)}
      {tab === 'security' && <StudentSecurity />}
      {tab === 'timetable' && <MyTimetable role="student" />}

      {tab === 'card' && (
        <div>
          <h3>My QR ID Card <HelpButton guide="myCard" /></h3>
          <div className={printLeaveId ? '' : 'print-area'}>
            <QrCard student={sum.student} />
          </div>
          <button className="btn amber no-print" style={{ marginTop: 10 }} onClick={printCard}>Print My ID Card</button>
          <p className="no-print" style={{ marginTop: 8 }}>
            <span className={`chip ${(sum.student.cardStatus || 'Active') === 'Active' ? 'present' : (sum.student.cardStatus === 'Lost' ? 'leave' : 'absent')}`}>Card {sum.student.cardStatus || 'Active'}</span>{' '}
            <span className="muted">Version {sum.student.cardVersion || 1}{sum.student.cardIssuanceId ? ` · ${sum.student.cardIssuanceId}` : ''}</span>
          </p>
          {(sum.student.cardStatus === 'Lost' || sum.student.cardStatus === 'Deactivated') && (
            <div className="error no-print" style={{ marginTop: 8 }}>Your card is {sum.student.cardStatus} — it will not mark attendance when scanned. Please contact the Admin/HOD office to reactivate or reissue it.</div>
          )}
          <p className="muted" style={{ marginTop: 8 }}>Show this card to your teacher — scanning it marks your attendance for that lecture. You can also print it and keep the paper copy in your pocket. If your card is lost, tell your teacher or the Admin/HOD office at once so it can be marked Lost and reissued.</p>
        </div>
      )}

      {tab === 'attendance' && (
        <div>
          <div className="card">
            <h3>Attendance &amp; Reports <HelpButton guide="myAttendance" /></h3>
            <div className="row" style={{ alignItems: 'end' }}>
              <div><label>From</label>
                <input type="date" value={attFilters.from} onChange={(e) => setAttFilters((f) => ({ ...f, from: e.target.value }))} /></div>
              <div><label>To</label>
                <input type="date" value={attFilters.to} onChange={(e) => setAttFilters((f) => ({ ...f, to: e.target.value }))} /></div>
              <div><label>Subject</label>
                <select value={attFilters.subject} onChange={(e) => setAttFilters((f) => ({ ...f, subject: e.target.value }))}>
                  <option value="">All Subjects</option>
                  {sum.subjects.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
                </select></div>
              <div><label>Status</label>
                <select value={attFilters.status} onChange={(e) => setAttFilters((f) => ({ ...f, status: e.target.value }))}>
                  <option value="">All Statuses</option>
                  {['Present', 'Late', 'Absent', 'Leave', 'Not Marked'].map((s) => <option key={s} value={s}>{s}</option>)}
                </select></div>
              {attFiltered && (
                <div style={{ flex: '0 0 auto' }}>
                  <button type="button" className="btn small ghost" onClick={() => setAttFilters({ from: '', to: '', subject: '', status: '' })}>Clear filters</button>
                </div>
              )}
            </div>
          </div>
          <div className="mb-4 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
            <StatCard color="gold" icon={I.checkCircle(26)} label="Attendance" value={`${attSum.overall.percentage}%`} />
            <StatCard color="teal" icon={I.check(26)} label="Present" value={attSum.overall.present} />
            <StatCard color="navy" icon={I.clock(26)} label="Late" value={attSum.overall.late || 0} />
            <StatCard color="red" icon={I.xCircle(26)} label="Absent" value={attSum.overall.absent || 0} />
            <StatCard color="gold" icon={I.send(26)} label="Approved Leave" value={attSum.overall.leave || 0} />
            <StatCard color="navy" icon={I.book(26)} label="Held Lectures" value={attSum.overall.total} />
          </div>
          <div className="card">
            <h3>Subject-wise Attendance</h3>
            <div className="tbl-wrap"><table><thead><tr><th>Subject</th><th>Held</th><th>Present</th><th>Late</th><th>Absent</th><th>Leave</th><th>%</th></tr></thead>
              <tbody>{attSum.subjects.map((s) => (
                <tr key={s.name}><td>{s.name}</td><td>{s.total}</td><td>{s.present}</td><td>{s.late || 0}</td><td>{s.absent || 0}</td><td>{s.leave || 0}</td>
                  <td><span className={`chip ${s.percentage < threshold ? 'warn' : 'present'}`}>{s.percentage}%</span></td></tr>))}
              </tbody></table></div>
          </div>
          <Calendar history={attSum.history} />
          <div className="card">
            <h3>History (lecture-by-lecture)</h3>
            <p className="muted">If a record looks wrong, use <b>Request Correction</b> next to it — your teacher reviews the request; attendance itself is never edited by students.</p>
            {dMsg && <div className="success">{dMsg}</div>}
            {dErr && <div className="error">{dErr}</div>}
            {attDates.map((d) => (
              <div key={d} style={{ marginBottom: 10 }}>
                <b>{d}</b>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4, alignItems: 'center' }}>
                  {attByDate[d].map((l) => (
                    <span key={l.id} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                      {l.lectureStatus === 'Cancelled'
                        ? <span className="chip cancelled">{l.subject}: Cancelled</span>
                        : <span className={`chip ${l.status === 'Not Marked' ? 'none' : (l.status || 'Not Marked').toLowerCase()}`}>{l.subject}: {l.status}</span>}
                      <span className="muted" style={{ fontSize: 12 }}>{[l.teacherName, l.startTime, l.room ? `Room ${l.room}` : ''].filter(Boolean).join(' · ')}</span>
                      {l.status !== 'Not Marked' && !openDisputeLectures.has(l.id) && disputeFor !== l.id && (
                        <button type="button" className="btn small ghost no-print" onClick={() => { setDisputeFor(l.id); setDisputeForm({ requestedStatus: ['Present', 'Late', 'Absent'].find((s) => s !== l.status), reason: '' }); setDMsg(''); setDErr(''); }}>Request Correction</button>
                      )}
                      {l.status !== 'Not Marked' && openDisputeLectures.has(l.id) && (
                        <span className="muted" style={{ fontSize: 12 }}>Correction requested — pending</span>
                      )}
                    </span>
                  ))}
                </div>
                {attByDate[d].some((l) => l.id === disputeFor) && (() => {
                  const lec = attByDate[d].find((l) => l.id === disputeFor);
                  return (
                    <div className="no-print" style={{ marginTop: 8, border: '1px dashed var(--border)', borderRadius: 10, padding: 10 }}>
                      <b>{lec.subject} ({lec.date})</b> — current status: <b>{lec.status}</b>
                      <div className="row" style={{ alignItems: 'end', marginTop: 6 }}>
                        <div style={{ maxWidth: 200 }}>
                          <label>Correct status should be</label>
                          <select value={disputeForm.requestedStatus} onChange={(e) => setDisputeForm({ ...disputeForm, requestedStatus: e.target.value })}>
                            {['Present', 'Late', 'Absent'].filter((s) => s !== lec.status).map((s) => <option key={s} value={s}>{s}</option>)}
                          </select>
                        </div>
                        <div>
                          <label>Reason (required)</label>
                          <input value={disputeForm.reason} onChange={(e) => setDisputeForm({ ...disputeForm, reason: e.target.value })} placeholder="e.g. I was present but my card was not scanned" />
                        </div>
                        <div style={{ flex: '0 0 auto' }}>
                          <button type="button" className="btn small amber" onClick={() => submitDispute(lec.id)}>Send Request</button>{' '}
                          <button type="button" className="btn small ghost" onClick={() => setDisputeFor('')}>Cancel</button>
                        </div>
                      </div>
                    </div>
                  );
                })()}
              </div>
            ))}
          </div>
          <div className="card">
            <h3>My Correction Requests</h3>
            {(sum.disputes || []).map((d) => (
              <div className="roster-item" key={d.id}>
                <div><b>{d.subject}</b> — {d.date}: {d.currentStatus} → {d.requestedStatus}<br />
                  <span className="muted">{d.reason}{d.status !== 'Pending' ? ` • Decided by ${d.decidedBy}` : ''}{d.decisionRemarks ? ` • Remarks: ${d.decisionRemarks}` : ''}</span></div>
                <span className={`chip ${d.status === 'Pending' ? 'leave' : d.status === 'Accepted' ? 'present' : 'absent'}`}>{d.status}</span>
              </div>
            ))}
            {(sum.disputes || []).length === 0 && <p className="muted">No correction requests yet.</p>}
          </div>
        </div>
      )}

      {(tab === 'leave' || tab === 'apply') && leaveTab === 'apply' && (
        <div className="card">
          <h3>Leave &amp; Requests <HelpButton guide="myLeave" /></h3>
          <div className="row" style={{ marginBottom: 10 }}>
            <button type="button" className={`btn small ${leaveTab === 'apply' ? 'amber' : 'ghost'}`} onClick={() => setLeaveTab('apply')}>Apply for Leave</button>
            <button type="button" className={`btn small ${leaveTab === 'mine' ? 'amber' : 'ghost'}`} onClick={() => setLeaveTab('mine')}>My Requests</button>
          </div>
          <p className="muted" style={{ marginBottom: 8 }}>
            <b>{sum.student.name}</b> • College Roll {sum.student.collegeRoll} • GC Roll {sum.student.gcRoll || '—'}<br />
            {sum.student.department} • Session {sum.student.session} • {sum.student.shift} Shift
          </p>
          {msg && <div className="success">{msg}</div>}
          {err && <div className="error">{err}</div>}
          <form onSubmit={applyLeave}>
            {/* Phase 5 (Spec 2 Part 12): the academic details are loaded
                from the student's profile and shown read-only — the
                server takes them from the profile whatever is sent. */}
            <div className="row">
              <div><label>Department</label><input value={sum.student.department || ''} readOnly /></div>
              <div><label>Programme</label><input value={sum.student.program || ''} readOnly /></div>
              <div><label>Session</label><input value={sum.student.session || ''} readOnly /></div>
            </div>
            <div className="row">
              <div><label>Semester</label><input value={sum.student.semester ? `${sum.student.semester} Semester` : ''} readOnly /></div>
              <div><label>Shift</label><input value={sum.student.shift || ''} readOnly /></div>
            </div>
            <p className="muted" style={{ marginBottom: 8 }}>These details come from your student profile — if any of them is wrong, please contact the college office.</p>
            <label>Leave Type</label>
            <select value={leave.leaveType} onChange={(e) => setLeave({ ...leave, leaveType: e.target.value })} required>
              {['Sick Leave', 'Casual Leave', 'Emergency Leave', 'Other'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <div className="row">
              <div><label>From Date</label><input type="date" value={leave.fromDate} onChange={(e) => setLeave({ ...leave, fromDate: e.target.value })} required /></div>
              <div><label>To Date</label><input type="date" value={leave.toDate} onChange={(e) => setLeave({ ...leave, toDate: e.target.value })} required /></div>
              <div><label>Total Days</label>
                <input value={leave.fromDate && leave.toDate ? Math.max(0, Math.round((new Date(leave.toDate) - new Date(leave.fromDate)) / 86400000) + 1) : ''} placeholder="Auto" readOnly />
              </div>
            </div>
            <label>Reason for Leave</label>
            <select value={leave.reason} onChange={(e) => setLeave({ ...leave, reason: e.target.value })} required>
              {LEAVE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <label>Details (optional)</label>
            <input value={leave.reasonDetail} onChange={(e) => setLeave({ ...leave, reasonDetail: e.target.value })} placeholder="Any extra detail about the reason…" />
            <label>Supporting Document (optional — medical certificate etc., PDF/JPG/PNG, max 5 MB)</label>
            <input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
              onChange={(e) => setLeaveFile(e.target.files && e.target.files[0] ? e.target.files[0] : null)} />
            {leaveFile && <p className="muted" style={{ marginTop: 4 }}>Attached: {leaveFile.name} ({Math.max(1, Math.round(leaveFile.size / 1024))} KB) — only your teachers and the Admin/HOD can view it.</p>}
            <label>Contact Number (during leave)</label>
            <PhoneInput value={leave.contact} onChange={(v) => setLeave({ ...leave, contact: v })} required />
            <p className="muted" style={{ marginTop: 6 }}>Date of Application: {new Date().toISOString().slice(0, 10)} — set automatically when you submit online, and your name ({student.name}) is applied as your electronic signature automatically. On the printed copy, the Date and Signature lines are left blank so you can write and sign by hand.</p>
            <button className="btn amber" style={{ marginTop: 6 }}>Submit Application</button>
          </form>
        </div>
      )}

      {((tab === 'leave' && leaveTab === 'mine') || tab === 'leaves') && (
        <div className="card">
          <h3>Leave &amp; Requests — My Requests</h3>
          <div className="row" style={{ marginBottom: 10 }}>
            <button type="button" className="btn small ghost" onClick={() => setLeaveTab('apply')}>Apply for Leave</button>
            <button type="button" className="btn small amber" onClick={() => setLeaveTab('mine')}>My Requests</button>
          </div>
          {msg && <div className="success">{msg}</div>}
          {err && <div className="error">{err}</div>}
          {sum.leaves.map((l) => (
            <div className="roster-item" key={l.id} style={l.status === 'Withdrawn' ? { opacity: 0.6 } : {}}>
              <div><b>{l.leaveType || 'Leave'}</b> — {l.fromDate} → {l.toDate} ({l.totalDays || 1} day{(l.totalDays || 1) > 1 ? 's' : ''})<br />
                <span className="muted">{l.reason}{l.reasonDetail ? ` — ${l.reasonDetail}` : ''}{l.semester ? ` • ${l.semester}` : ''}{l.decidedBy ? ` • Decided by: ${l.decidedBy}` : ''}{l.decisionReason ? ` • Remarks: ${l.decisionReason}` : ''}</span></div>
              <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <span className={`chip ${l.status === 'Approved' ? 'present' : l.status === 'Rejected' ? 'absent' : l.status === 'Withdrawn' ? 'none' : 'leave'}`}>{l.status}</span>
                {l.status === 'Pending' && (
                  <button type="button" className="btn small red no-print" onClick={() => withdrawLeave(l)}>Withdraw</button>
                )}
                <LeaveDocumentButton leave={l} />
                <button type="button" className="btn small no-print" onClick={() => printLeave(l.id)}>Print</button>
              </span>
            </div>
          ))}
          {sum.leaves.length === 0 && <p className="muted">No applications yet.</p>}
        </div>
      )}

      {tab === 'profile' && (
        <div>
          {profileSection === 'details' && (
          <div className="card">
            <h3>My Details</h3>
            <table><tbody>
              <tr><td style={{ width: 180 }}><b>Name</b></td><td>{sum.student.name}</td></tr>
              <tr><td><b>College Roll No</b></td><td>{sum.student.collegeRoll}</td></tr>
              <tr><td><b>GC Roll No</b></td><td>{sum.student.gcRoll || 'Not added yet'}</td></tr>
              <tr><td><b>Department</b></td><td>{sum.student.department}</td></tr>
              <tr><td><b>Programme</b></td><td>{sum.student.program || '—'}</td></tr>
              <tr><td><b>Semester</b></td><td>{sum.student.semester ? `${sum.student.semester} Semester` : '—'}</td></tr>
              <tr><td><b>Session</b></td><td>{sum.student.session}</td></tr>
              <tr><td><b>Shift</b></td><td>{sum.student.shift}</td></tr>
              <tr><td><b>Email</b></td><td>{sum.student.email || 'Not added yet'}</td></tr>
              <tr><td><b>Status</b></td><td>{sum.student.active === false ? 'Inactive (deactivated)' : 'Active'}</td></tr>
            </tbody></table>
            <p className="muted" style={{ marginTop: 8 }}>These details are kept by the college office — if any of them is wrong, please contact the office. You can update your phone number and email address yourself in the Edit Profile tab.</p>
            {!sum.student.email && <div className="error">Please add your email address in Edit Profile — it is required for every student.</div>}
          </div>
          )}
          {profileSection === 'edit' && (
          <div className="card">
            <h3>Edit Profile</h3>
            {pMsg && <div className="success">{pMsg}</div>}
            {pErr && <div className="error">{pErr}</div>}
            <form onSubmit={savePhone}>
              <div className="row" style={{ alignItems: 'end' }}>
                <div style={{ maxWidth: 280 }}>
                  <label>Phone Number</label>
                  <PhoneInput value={phone} onChange={setPhone} required />
                </div>
                <div style={{ maxWidth: 320 }}>
                  <label>Email Address</label>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="e.g. student@example.com" required />
                </div>
                <div style={{ flex: '0 0 auto' }}>
                  <button className="btn amber" disabled={pBusy}>{pBusy ? 'Saving…' : 'Save Profile'}</button>
                </div>
              </div>
            </form>
            <div style={{ marginTop: 16, borderTop: '1px dashed var(--line, #dde3ec)', paddingTop: 12 }}>
              <h4 style={{ margin: '0 0 8px' }}>My Photo (for ID Card)</h4>
              <PhotoPicker
                label="Browse Photo (optional)"
                value={photoPick || (myPhoto ? { preview: myPhoto } : null)}
                onChange={setPhotoPick}
              />
              <div className="row" style={{ marginTop: 10 }}>
                <button type="button" className="btn amber" disabled={photoBusy || !photoPick} onClick={savePhoto}>
                  {photoBusy ? 'Uploading…' : 'Upload Photo'}
                </button>
                {myPhoto && !photoPick && (
                  <button type="button" className="btn ghost" disabled={photoBusy} onClick={removePhoto}>Remove Photo</button>
                )}
              </div>
            </div>
          </div>
          )}
          {profileSection === 'notifications' && (
          <div className="card">
            <h3>Notifications</h3>
            <p className="muted">Lecture, attendance, leave, device and exam updates for your account.</p>
            <button type="button" className="btn amber" onClick={() => goTo && goTo('notifications')}>Open Notifications</button>
          </div>
          )}
          {profileSection === 'qr-card' && (
          <div className="card">
            <h3>My QR ID Card</h3>
            <div className={printLeaveId ? '' : 'print-area'}><QrCard student={sum.student} /></div>
            <button className="btn amber no-print" style={{ marginTop: 10 }} onClick={printCard}>Print My ID Card</button>
            <p className="muted" style={{ marginTop: 8 }}>
              <span className={`chip ${(sum.student.cardStatus || 'Active') === 'Active' ? 'present' : 'leave'}`}>Card {sum.student.cardStatus || 'Active'}</span>
              {' '}Version {sum.student.cardVersion || 1} — show this card to your teacher if GPS check-in is not possible.
            </p>
          </div>
          )}
        </div>
      )}

      {printLeaveId && sum.leaves.some((x) => x.id === printLeaveId) && (
        <div className="print-area print-leave-block">
          <LeaveLetter leave={sum.leaves.find((x) => x.id === printLeaveId)} />
        </div>
      )}
    </div>
  );
}
