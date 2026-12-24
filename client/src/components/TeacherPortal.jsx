import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { HelpButton } from './Help.jsx';
import { Modal, PaginationControls, askConfirm, askPrompt } from './ui.jsx';
/* Perf: jsQR (~130 KB) loads only when the scanner opens. */
let jsQRPromise = null;
const loadJsQR = () => (jsQRPromise ||= import('jsqr').then((m) => m.default));
import { api, departmentShort, DEPARTMENTS, SESSIONS, SHIFTS, PROGRAMS, DEFAULT_PROGRAM, SEMESTER_VALUES, academicLists, programmesForDepartment, semestersForProgramme, semesterMaxForProgramme, fixSemesterFor } from '../api.js';
const QrCard = lazy(() => import('./QrCard.jsx'));
import LeaveLetter, { LeaveDocumentButton } from './LeaveLetter.jsx';
import WhatsAppButton from './WhatsAppButton.jsx';
import PhoneInput from './PhoneInput.jsx';
import { PhotoPicker, StudentAvatar, useStudentPhoto } from './StudentPhoto.jsx';
import { formatPkPhone, canonicalPkPhone, isValidPkMobile } from '../phone.js';
import { leaveMessage, senderName } from '../whatsapp.js';
const ReportsCenter = lazy(() => import('./ReportsCenter.jsx'));
import { NewsSection, LatestNews } from './News.jsx';
const MyTimetable = lazy(() => import('./TimetableBuilder.jsx').then((m) => ({ default: m.MyTimetable })));
const TimetableManagement = lazy(() => import('./TimetableBuilder.jsx').then((m) => ({ default: m.TimetableManagement })));
const TimetableBuilder = lazy(() => import('./TimetableBuilder.jsx').then((m) => ({ default: m.TimetableBuilder })));
const TeacherExamThresholds = lazy(() => import('./Examination.jsx').then((m) => ({ default: m.TeacherExamThresholds })));
const FingerprintTeacher = lazy(() => import('./Fingerprint.jsx').then((m) => ({ default: m.FingerprintTeacher })));
const MyTeacherAttendance = lazy(() => import('./TeacherAttendance.jsx').then((m) => ({ default: m.MyTeacherAttendance })));
const TeacherDynamicQr = lazy(() => import('./DynamicQr.jsx').then((m) => ({ default: m.TeacherDynamicQr })));
const LectureQrPanel = lazy(() => import('./DynamicQr.jsx').then((m) => ({ default: m.LectureQrPanel })));
const TeacherDigitalAttendance = lazy(() => import('./DigitalAttendance.jsx').then((m) => ({ default: m.TeacherDigitalAttendance })));
const CentrePairingPanel = lazy(() => import('./DigitalAttendance.jsx').then((m) => ({ default: m.CentrePairingPanel })));
const SetLectureLocation = lazy(() => import('./DigitalAttendance.jsx').then((m) => ({ default: m.SetLectureLocation })));
const TeacherLeaveSelfService = lazy(() => import('./TeacherLeave.jsx').then((m) => ({ default: m.TeacherLeaveSelfService })));
const AttendanceRegister = lazy(() => import('./AttendanceRegister.jsx'));
import {
  I, HeroRow, StatCard, AttendanceChart, QuickActions, TodayLectures, RecentActivity,
  todayLocal, lectureProgress, relDay, dayLabel,
} from './Dashboard.jsx';

const today = () => new Date().toISOString().slice(0, 10);

/* A pairing link/code is the only reason to surface the location card
   on an otherwise normal teacher dashboard. */
function pendingLocationCode() {
  try {
    const q = new URLSearchParams(window.location.search).get('setLocation')
      || new URLSearchParams((window.location.hash.split('?')[1] || '')).get('setLocation')
      || sessionStorage.getItem('rollsync-set-location-code') || '';
    return /^\d{6}$/.test(q) ? q : '';
  } catch { return ''; }
}

/* Dropdown with a standard list + values already in data + "Other" free text. */
function ListDropdown({ label, value, onChange, options }) {
  const [other, setOther] = useState(false);
  const isOther = other || (value && !options.includes(value));
  return (
    <div>
      <label>{label}</label>
      {isOther ? (
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={`Type ${label}`} />
      ) : (
        <select
          value={value}
          onChange={(e) => {
            if (e.target.value === '__other__') { setOther(true); onChange(''); }
            else onChange(e.target.value);
          }}
        >
          <option value="">Select…</option>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
          <option value="__other__">Other (type new)</option>
        </select>
      )}
    </div>
  );
}

function ScopeFilters({ data, scope, setScope, includeSubject, allowAll }) {
  const deptOptions = useMemo(() => [...new Set([...academicLists(data).departments, ...data.students.map((s) => s.department), ...data.teachers.map((t) => t.department)])], [data]);
  const sessionOptions = useMemo(() => [...new Set([...academicLists(data).sessions, ...data.students.map((s) => s.session)])], [data]);
  const subjectOptions = useMemo(() => data.subjects.filter((s) => !scope.department || s.department === scope.department), [data, scope.department]);
  return (
    <div className="row">
      <div>
        <label>Department</label>
        <select value={scope.department} onChange={(e) => setScope({ ...scope, department: e.target.value, subject: '' })}>
          {allowAll && <option value="">All Departments</option>}
          {deptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      </div>
      <div>
        <label>Session</label>
        <select value={scope.session} onChange={(e) => setScope({ ...scope, session: e.target.value })}>
          {allowAll && <option value="">All Sessions</option>}
          {sessionOptions.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      <div>
        <label>Shift</label>
        <select value={scope.shift} onChange={(e) => setScope({ ...scope, shift: e.target.value })}>
          {allowAll && <option value="">All Shifts</option>}
          {academicLists(data).shifts.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      {includeSubject && (
        <div>
          <label>Subject</label>
          <select value={scope.subject} onChange={(e) => setScope({ ...scope, subject: e.target.value })}>
            <option value="">All Subjects / All Lectures</option>
            {subjectOptions.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

/* Phase 10A: class-wise attendance card (owner: "dashboard me class
   wise attendance ho, phir sb class ki subject wise"). Server-scoped:
   Admin/HOD see every class, a teacher only his assigned classes and
   subjects. Worst class first; tapping a class expands its
   subject-wise breakdown. Numbers come from the one stats policy. */
function ClassWiseAttendance({ goTo, data: dataProp = null }) {
  const [data, setData] = useState(dataProp);
  const [open, setOpen] = useState('');
  const [view, setView] = useState('class');
  useEffect(() => { if (dataProp) setData(dataProp); }, [dataProp]);
  useEffect(() => {
    if (dataProp) return; // dashboard home payload already carries it
    api.get('/api/dashboard/class-attendance').then(setData).catch(() => setData({ classes: [] }));
  }, [dataProp]);
  if (!data) return null;
  const classes = data.classes || [];
  const shown = classes.slice(0, 10);
  const pctCell = (c) => (c.eligible ? `${c.percentage}%` : '—');
  return (
    <div className="card">
      <h3>{view === 'class' ? 'Class-wise Attendance' : 'Teacher-wise Attendance'} <HelpButton guide="dashboard" /></h3>
      <div className="row" style={{ marginBottom: 8 }}>
        <button className={`btn small ${view === 'class' ? '' : 'ghost'}`} onClick={() => { setView('class'); setOpen(''); }}>Class-wise</button>
        <button className={`btn small ${view === 'teacher' ? '' : 'ghost'}`} onClick={() => { setView('teacher'); setOpen(''); }}>Teacher-wise</button>
      </div>
      <p className="muted" style={{ marginTop: -6 }}>
        {view === 'class'
          ? 'Weakest class first. Tap a class to see its subject-wise attendance.'
          : 'Tap a teacher to see subject-wise attendance in every class they teach.'}
        {data.threshold ? ` Defaulter = below ${data.threshold}%.` : ''}
      </p>
      {view === 'teacher' ? (
        !(data.teachers || []).length ? <p className="muted">No teachers yet.</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Teacher</th><th>Subjects × Classes</th><th>Attendance</th><th /></tr></thead>
              <tbody>
                {(data.teachers || []).map((t) => (
                  <React.Fragment key={t.teacherId}>
                    <tr onClick={() => setOpen(open === t.teacherId ? '' : t.teacherId)} style={{ cursor: 'pointer' }}>
                      <td><strong>{t.name}</strong><div className="muted" title={t.department}>{departmentShort(t.department)}</div></td>
                      <td>{t.entries.length}</td>
                      <td><strong>{t.eligible ? `${t.percentage}%` : '—'}</strong>{t.eligible ? <div className="muted">{t.attended}/{t.eligible}</div> : null}</td>
                      <td>{open === t.teacherId ? '▾' : '▸'}</td>
                    </tr>
                    {open === t.teacherId && (
                      <tr>
                        <td colSpan={4} style={{ background: 'var(--surface-2, rgba(127,127,127,0.06))' }}>
                          {!t.entries.length ? <span className="muted">No lectures held yet.</span> : (
                            <div className="table-wrap">
                              <table>
                                <thead><tr><th>Subject</th><th>Class</th><th>Lectures</th><th>Attendance</th><th>Defaulters</th></tr></thead>
                                <tbody>
                                  {t.entries.map((e) => (
                                    <tr key={e.key}>
                                      <td>{e.subject}{e.code ? <span className="muted"> ({e.code})</span> : null}</td>
                                      <td>{[e.programme || e.department, e.session, e.semester ? `${e.semester} Semester` : '', e.shift, e.group ? `Group ${e.group}` : ''].filter(Boolean).join(' · ')}</td>
                                      <td>{e.lectures}</td>
                                      <td><strong>{e.eligible ? `${e.percentage}%` : '—'}</strong>{e.eligible ? <span className="muted"> ({e.attended}/{e.eligible})</span> : null}</td>
                                      <td>{e.defaulters || 0}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (<>
      {!classes.length ? <p className="muted">No classes yet.</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Class</th><th>Students</th><th>Attendance</th><th>Defaulters</th><th /></tr></thead>
            <tbody>
              {shown.map((c) => (
                <React.Fragment key={c.key}>
                  <tr onClick={() => setOpen(open === c.key ? '' : c.key)} style={{ cursor: 'pointer' }}>
                    <td>
                      <strong>{c.programme || c.department}</strong>
                      <div className="muted">
                        {[c.department, c.session, c.semester ? `${c.semester} Semester` : '', c.shift, c.group ? `Group ${c.group}` : ''].filter(Boolean).join(' · ')}
                      </div>
                    </td>
                    <td>{c.students}</td>
                    <td><strong>{pctCell(c)}</strong>{c.eligible ? <div className="muted">{c.attended}/{c.eligible}</div> : null}</td>
                    <td>{c.defaulters || 0}</td>
                    <td>{open === c.key ? '▾' : '▸'}</td>
                  </tr>
                  {open === c.key && (
                    <tr>
                      <td colSpan={5} style={{ background: 'var(--surface-2, rgba(127,127,127,0.06))' }}>
                        {!c.subjects.length ? <span className="muted">No lectures held for this class yet.</span> : (
                          <div className="table-wrap">
                            <table>
                              <thead><tr><th>Subject</th><th>Lectures</th><th>Attendance</th><th>Defaulters</th></tr></thead>
                              <tbody>
                                {c.subjects.map((s) => (
                                  <tr key={s.subject}>
                                    <td>{s.subject}{s.code ? <span className="muted"> ({s.code})</span> : null}</td>
                                    <td>{s.lectures}</td>
                                    <td><strong>{s.eligible ? `${s.percentage}%` : '—'}</strong>{s.eligible ? <span className="muted"> ({s.attended}/{s.eligible})</span> : null}</td>
                                    <td>{s.defaulters || 0}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {classes.length > shown.length && (
        <button className="btn small ghost" style={{ marginTop: 8 }} onClick={() => goTo && goTo('reports')}>
          View all {classes.length} classes in Reports
        </button>
      )}
      </>)}
    </div>
  );
}


/* Owner 2026-12-19: assigned teacher approves new-device replacement
   for own-class students (Dashboard + My Classes, no new nav item). */
export function DeviceApprovals() {
  const [items, setItems] = useState(null);
  const [msg, setMsg] = useState('');
  const load = () => api.get('/api/digital-attendance/device-requests')
    .then((r) => setItems(r.pendingDevices || [])).catch(() => setItems([]));
  useEffect(() => { load(); }, []);
  if (!items || items.length === 0) return null;
  const act = async (dev, action) => {
    if (!await askConfirm(`${action === 'approve' ? 'Approve' : 'Reject'} new device for ${dev.studentName} (${dev.collegeRoll})?${action === 'approve' ? ' The old device will stop working for attendance.' : ''}`)) return;
    try {
      await api.post(`/api/digital-attendance/devices/${dev.id}/replacement/${action}`, {});
      setMsg(`Device ${action}d for ${dev.studentName}.`); load();
    } catch (e) { setMsg(e.message); }
  };
  return (
    <div className="card" style={{ borderLeft: '4px solid var(--teal, #159b79)' }}>
      <h3>New Device Approvals ({items.length})</h3>
      <p className="muted">Students in your assigned classes who logged in on a new mobile. Approve to make the new mobile their attendance device (old mobile stops working), or Reject to keep the current device.</p>
      {msg && <p className="muted">{msg}</p>}
      {items.map((dev) => (
        <div key={dev.id} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', borderTop: '1px dashed var(--line, #dde3ec)', padding: '10px 0' }}>
          <span style={{ flex: '1 1 220px' }}><b>{dev.studentName}</b> <span className="muted">({dev.collegeRoll}) · {dev.platform || 'mobile'} · requested {dev.registeredAt ? new Date(dev.registeredAt).toLocaleString() : ''}</span></span>
          <button type="button" className="btn small" onClick={() => act(dev, 'approve')}>Approve New Device</button>
          <button type="button" className="btn small ghost" onClick={() => act(dev, 'reject')}>Reject</button>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------ Dashboard ------------------------------ */
/* Mockup-style home for staff: personalised hero + live clock, real-data
   stat cards, daily present-% chart, quick actions, today's lectures and
   a recent-activity feed. The previous scope-filter overview (department /
   subject tables) is kept below as the "College Overview" section.
   Admin passes teacher=null (whole college); a teacher sees his own day. */
export function Dashboard({ data, teacher = null, goTo }) {
  const isAdmin = !teacher;
  const [scope, setScope] = useState({ department: '', session: '', shift: '', subject: '' });
  /* Phase 7 (G-08): optional From/To range for the College Overview —
     when set, the server restricts the overview's lecture set to it. */
  const [ovRange, setOvRange] = useState({ from: '', to: '' });
  const [ov, setOv] = useState(null);
  const [range, setRange] = useState('week');
  const [activity, setActivity] = useState([]);
  const [locationCode, setLocationCode] = useState(pendingLocationCode);
  const [locationRefresh, setLocationRefresh] = useState(0);
  /* Perf (2026-12-10): ONE /api/dashboard/home request replaces the
     thirteen dashboard fetches (overview x2, class-attendance,
     absent-today, register today + per-day series, leaves, audit,
     news) that queued behind each other and left Latest News /
     College Overview on "Loading..." for 20-30 s on cold starts.
     The api.js SWR cache makes revisits/reloads render instantly;
     the cache-updated event swaps in revalidated data silently. */
  const [home, setHome] = useState(() => api.peek('/api/dashboard/home'));
  useEffect(() => {
    let cancelled = false;
    api.get('/api/dashboard/home').then((r) => { if (!cancelled) setHome(r); }).catch(() => {});
    const onUpdated = (e) => {
      if (e.detail && e.detail.path === '/api/dashboard/home') {
        const fresh = api.peek('/api/dashboard/home');
        if (fresh) setHome(fresh);
      }
    };
    window.addEventListener('rollsync-cache-updated', onUpdated);
    return () => { cancelled = true; window.removeEventListener('rollsync-cache-updated', onUpdated); };
  }, [teacher, data]);
  const ovAll = home ? home.overview : null;
  const absentToday = home && home.absentToday != null ? home.absentToday : 0;
  const todayLecs = home ? (home.todayLectures || []) : [];
  const series = home && home.series
    ? (home.series[range] || []).map((d) => ({ ...d, ...dayLabel(d.date) }))
    : [];

  useEffect(() => {
    const scoped = scope.department || scope.session || scope.shift || scope.subject || ovRange.from || ovRange.to;
    if (!scoped) { setOv(home ? home.overview : null); return; }
    const p = new URLSearchParams(scope);
    if (ovRange.from) p.set('from', ovRange.from);
    if (ovRange.to) p.set('to', ovRange.to);
    api.get(`/api/overview?${p.toString()}`).then(setOv).catch(() => setOv(null));
  }, [scope.department, scope.session, scope.shift, scope.subject, ovRange.from, ovRange.to, home]);

  useEffect(() => {
    const items = [];
    const leaves = (home && home.activity && home.activity.leaves) || [];
    leaves.forEach((l) => items.push({
      id: `lv-${l.id}`,
      color: l.status === 'Pending' ? 'gold' : l.status === 'Approved' ? 'green' : 'red',
      icon: I.send(16),
      text: `${l.studentName} — leave ${String(l.status).toLowerCase()}`,
      sub: `${relDay(l.signedAt || (l.appliedOn ? `${l.appliedOn}T09:00:00` : ''))} • ${l.leaveType} • ${l.reason}`,
      ts: new Date(l.signedAt || l.appliedOn || 0).getTime() || 0,
    }));
    if (isAdmin) {
      const label = {
        'attendance-correction': 'Attendance corrected',
        'card-reissue': 'Card reissued',
        'student-deactivate': 'Student deactivated',
        'student-reactivate': 'Student reactivated',
        'leave-decision': 'Leave decided',
        'leave-conversion': 'Absent converted to Leave',
        'mark-all-absent': 'Lecture closed (mark all absent)',
      };
      const audit = (home && home.activity && home.activity.audit) || [];
      audit.forEach((a) => items.push({
        id: `au-${a.id}`, color: 'navy', icon: I.info(16),
        text: `${label[a.type] || a.type}${a.studentName ? ` — ${a.studentName}` : ''}`,
        sub: `${relDay(a.at)}${a.actorName ? ` • by ${a.actorName}` : ''}`,
        ts: new Date(a.at).getTime() || 0,
      }));
    }
    todayLecs.forEach((l) => {
      const p = lectureProgress(l);
      if (p.marked > 0) items.push({
        id: `lec-${l.id}`, color: p.status === 'Completed' ? 'teal' : 'navy', icon: I.checkCircle(16),
        text: `${l.subject} — ${p.present}/${p.total} present`,
        sub: `Today • ${l.teacherName || ''} • ${p.status}`,
        ts: 0,
      });
    });
    items.sort((a, b) => b.ts - a.ts);
    setActivity(items.slice(0, 6));
  }, [home, isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  const lectureRows = todayLecs.map((l) => ({ ...l, ...lectureProgress(l) }));
  /* Server-computed distinct-student + present counts (dashboard
     payload no longer embeds rosters); roster fallback for safety. */
  const classStudents = new Set();
  let presentToday = 0;
  if (home && home.todaySummary) {
    presentToday = home.todaySummary.presentToday || 0;
  } else {
    todayLecs.forEach((l) => (l.roster || []).forEach((s) => {
      classStudents.add(s.id);
      if (s.status === 'Present' || s.status === 'Late') presentToday++;
    }));
  }
  const classStudentCount = home && home.todaySummary ? (home.todaySummary.classStudents || 0) : classStudents.size;
  const seriesPresent = series.reduce((a, d) => a + d.present, 0);
  const seriesMarked = series.reduce((a, d) => a + d.marked, 0);
  const myRate = seriesMarked ? `${Math.round((seriesPresent / seriesMarked) * 1000) / 10}%` : '–';

  /* Teacher dashboard real counts (owner 2026-12-19): upcoming /
     completed / active sessions / assigned classes from backend. */
  const [tStats, setTStats] = useState(null);
  useEffect(() => {
    if (!teacher) return undefined;
    let cancelled = false;
    Promise.all([
      api.get('/api/lectures/mine?all=1&pageSize=200').catch(() => ({ lectures: [] })),
      api.get('/api/teaching-assignments/mine').catch(() => ({ assignments: [] })),
    ]).then(([lr, ar]) => {
      if (cancelled) return;
      const lecs = lr.lectures || []; const todayStr = todayLocal();
      const classKeys = new Set((ar.assignments || []).map((a) => [a.department, a.programme, a.session, a.semester, a.shift, a.groupId || ''].join('|')));
      (teacher.assignments || []).forEach((a) => classKeys.add([a.department, a.programme || '', a.session, a.semester || '', a.shift, a.groupId || ''].join('|')));
      setTStats({
        upcoming: lecs.filter((l) => l.status === 'Scheduled' && l.date >= todayStr).length,
        completed: lecs.filter((l) => l.status === 'Closed' && l.date === todayStr).length,
        active: lecs.filter((l) => l.status === 'Open').length,
        missingCentre: lecs.filter((l) => l.status === 'Open' && (!l.gpsCentre || l.gpsCentre.centreStatus !== 'ready')),
        classes: classKeys.size,
        next: lecs.filter((l) => (l.status === 'Scheduled' || l.status === 'Open') && l.date >= todayStr)
          .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.startTime || '').localeCompare(String(b.startTime || '')))[0] || null,
      });
    });
    return () => { cancelled = true; };
  }, [teacher, locationRefresh]);
  const showLocationCard = !isAdmin
    && (!!locationCode || !!(tStats && tStats.missingCentre && tStats.missingCentre.length));
  const quick = isAdmin ? [
    { label: 'Live Attendance & Devices', icon: I.checkCircle(26), onClick: () => goTo && goTo('digital-devices') },
    { label: 'Scan Student Card (Fallback)', icon: I.qr(26), onClick: () => goTo && goTo('scanner') },
    { label: 'Add Student', icon: I.userPlus(26), onClick: () => goTo && goTo('register', { kind: 'student' }) },
    { label: 'Create Report', icon: I.chart(26), onClick: () => goTo && goTo('reports') },
    { label: 'Leave Requests', icon: I.calendar(26), onClick: () => goTo && goTo('leaves') },
  ] : [
    { label: 'My Lectures', icon: I.clock(26), onClick: () => goTo && goTo('lectures') },
    { label: 'My Timetable', icon: I.calendar(26), onClick: () => goTo && goTo('timetable') },
    { label: 'My Classes', icon: I.users(26), onClick: () => goTo && goTo('classes') },
    { label: 'Notifications', icon: I.bell(26), onClick: () => goTo && goTo('notifications') },
  ];

  return (
    <div>
      <HeroRow
        heading={isAdmin ? <>Welcome to <span>RollSync</span></> : <>Welcome back, <span>{teacher.name}</span></>}
        showReports={isAdmin} goTo={goTo}
      />
{showLocationCard && (
        <Suspense fallback={null}>
          <SetLectureLocation
            lectureName={tStats && tStats.missingCentre && tStats.missingCentre[0]
              ? tStats.missingCentre[0].subject : ''}
            onDone={() => { setLocationCode(''); setLocationRefresh((n) => n + 1); }}
          />
        </Suspense>
      )}
      {!isAdmin && <DeviceApprovals />}
      <div className="mb-4 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {isAdmin ? (
          <>
            <StatCard color="navy" icon={I.users(26)} label="Total Students" value={ovAll ? ovAll.counts.students : '–'} />
            <StatCard color="green" icon={I.cap(26)} label="Total Teachers" value={ovAll ? ovAll.counts.teachers : '–'} />
            <StatCard color="red" icon={I.xCircle(26)} label="Absent Today" value={absentToday} />
            <StatCard color="gold" icon={I.checkCircle(26)} label="Attendance Rate" value={ovAll ? `${ovAll.overall.percentage}%` : '–'} />
          </>
        ) : (
          <>
            <StatCard color="navy" icon={I.clock(26)} label="Today's Lectures" value={todayLecs.length} />
            <StatCard color="teal" icon={I.calendar(26)} label="Upcoming Lectures" value={tStats ? tStats.upcoming : '–'} />
            <StatCard color="green" icon={I.checkCircle(26)} label="Completed Today" value={tStats ? tStats.completed : '–'} />
            <StatCard color="gold" icon={I.users(26)} label="Active Attendance Sessions" value={tStats ? tStats.active : '–'} />
            <StatCard color="navy" icon={I.users(26)} label="Total Assigned Classes" value={tStats ? tStats.classes : '–'} />
            <StatCard color="green" icon={I.users(26)} label="Total Assigned Students" value={classStudentCount} />
          </>
        )}
      </div>
      <div className="mb-4 grid grid-cols-1 items-stretch gap-4 xl:grid-cols-[minmax(0,1.95fr)_minmax(0,1fr)]">
        <AttendanceChart
          series={series}
          tabs={[{ key: 'week', label: 'This Week' }, { key: 'month', label: 'This Month' }]}
          activeTab={range}
          onTabChange={setRange}
          emptyText="No marked attendance in this range yet — the chart fills in as lectures are marked."
        />
        <QuickActions items={quick} />
      </div>
      {!isAdmin && tStats && tStats.next && (
        <div className="card"><h3>Next Assigned Lecture</h3>
          <p className="muted"><b>{tStats.next.subjectCode ? `${tStats.next.subjectCode} — ` : ''}{tStats.next.subject}</b> · {tStats.next.date} {tStats.next.startTime || ''}–{tStats.next.endTime || ''}{tStats.next.room ? ` · Room ${tStats.next.room}` : ''} · {tStats.next.status}</p>
          <button type="button" className="btn small" onClick={() => goTo && goTo('lectures')}>Open My Lectures</button>
        </div>
      )}
      <div className="mb-4 grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.95fr)_minmax(0,1fr)]">
        <TodayLectures lectures={lectureRows} onViewAll={() => goTo && goTo('lectures')} />
        <RecentActivity items={activity} onViewAll={() => goTo && goTo(isAdmin ? 'settings' : 'notifications')} />
      </div>
      <LatestNews goTo={goTo} items={home ? home.news : null} />
      <ClassWiseAttendance goTo={goTo} data={home ? home.classAttendance : null} />

      {isAdmin && (<>
      <div className="card">
        <h3>College Overview</h3>
        <ScopeFilters data={data} scope={scope} setScope={setScope} includeSubject allowAll />
        <div className="row" style={{ marginTop: 8 }}>
          <div style={{ maxWidth: 220 }}>
            <label>From</label>
            <input type="date" value={ovRange.from} onChange={(e) => setOvRange((r) => ({ ...r, from: e.target.value }))} />
          </div>
          <div style={{ maxWidth: 220 }}>
            <label>To</label>
            <input type="date" value={ovRange.to} onChange={(e) => setOvRange((r) => ({ ...r, to: e.target.value }))} />
          </div>
          {(ovRange.from || ovRange.to) && (
            <div style={{ flex: '0 0 auto' }}>
              <button className="btn small ghost" onClick={() => setOvRange({ from: '', to: '' })}>Clear dates</button>
            </div>
          )}
        </div>
      </div>
      {!ov ? <div className="card">Loading…</div> : (
        <>
          <div className="grid stats">
            <div className="stat"><div className="num">{ov.counts.students}</div><div className="lbl">Students</div></div>
            <div className="stat"><div className="num">{ov.counts.teachers}</div><div className="lbl">Teachers</div></div>
            <div className="stat"><div className="num">{ov.counts.subjects}</div><div className="lbl">Subjects</div></div>
            <div className="stat"><div className="num">{ov.counts.todayLectures}</div><div className="lbl">Lectures Today</div></div>
            <div className="stat"><div className="num">{ov.today.percentage}%</div><div className="lbl">Present Today</div></div>
            <div className="stat"><div className="num">{ov.overall.percentage}%</div><div className="lbl">Overall Attendance</div></div>
          </div>
          <div className="grid two" style={{ marginTop: 14 }}>
            <div className="card">
              <h3>Department-wise Attendance</h3>
              <div className="tbl-wrap">
              <table><thead><tr><th>Department</th><th>Lectures</th><th>Present</th><th>%</th></tr></thead>
                <tbody>{ov.byDepartment.map((d) => <tr key={d.name}><td>{d.name}</td><td>{d.lectures}</td><td>{d.present}/{d.total}</td><td><b>{d.percentage}%</b></td></tr>)}</tbody></table>
              </div>
            </div>
            <div className="card">
              <h3>Subject-wise Attendance</h3>
              <div className="tbl-wrap">
              <table><thead><tr><th>Subject</th><th>Lectures</th><th>Present</th><th>%</th></tr></thead>
                <tbody>{ov.bySubject.map((d) => <tr key={d.name}><td>{d.name}</td><td>{d.lectures}</td><td>{d.present}/{d.total}</td><td><b>{d.percentage}%</b></td></tr>)}</tbody></table>
              </div>
            </div>
          </div>
        </>
      )}
      </>)}
    </div>
  );
}

/* Phase 4 (GAP-010): the lecture lifecycle list — Scheduled and Open
   lectures from today onward (for a teacher: his own; for the Super
   Admin: everyone's, with Cancel / Reopen). Open starts marking,
   Close locks it (unmarked students are marked Absent as part of the
   close, after confirmation). Closed lectures reopen only by the
   Super Admin, with a reason; Cancel needs a reason too. Both are
   audit-logged by the server. */
function LifecycleLectures({ teacher = null, data = null, admin = null }) {
  const [rows, setRows] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const isAdmin = !teacher;
  const isHod = !!(admin && admin.role === 'hod'); // owner: HOD sees only his own lectures
  const [lecScope, setLecScope] = useState(null);
  /* Phase 7 (C19c): server-backed lecture filters. */
  const [fDate, setFDate] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fDept, setFDept] = useState('');
  const [fSession, setFSession] = useState('');
  const [fShift, setFShift] = useState('');
  const [fTeacher, setFTeacher] = useState('');
  /* Phase C (item 10): server-side pagination + sorting. */
  const [lecPage, setLecPage] = useState(1);
  const [lecPageSize, setLecPageSize] = useState(50);
  const [lecSort, setLecSort] = useState('date');
  const [lecOrder, setLecOrder] = useState('asc');
  const [lecTotal, setLecTotal] = useState(0);
  const [lecSummary, setLecSummary] = useState(null);
  const [lecTab, setLecTab] = useState('Default');
  /* Phase2: radius selector in the Open flow (10 m default). */
  const [openRadiusM, setOpenRadiusM] = useState(10);
  useEffect(() => { setLecPage(1); }, [showAll, fDate, fStatus, fDept, fSession, fShift, fTeacher, lecPageSize, lecSort, lecOrder]);
  /* Phase 7 (G-02): per-lecture reassign target (Admin only). */
  const [reassignTo, setReassignTo] = useState({});
  /* Owner 2026-12-20: QR generate option must be clearly visible on
     the Open lecture row itself — not only in the panel further
     down the page. */
  const [qrLecture, setQrLecture] = useState(null);
  /* Owner 2026-12-20: "button wagera kuch bhi nahi portal par" —
     Use my phone must sit ON the Open lecture row + banner. */
  const [phoneLecture, setPhoneLecture] = useState(null);
  const [phoneSession, setPhoneSession] = useState(null);
  const [phoneBusy, setPhoneBusy] = useState('');
  async function useMyPhone(l) {
    setErr(''); setPhoneBusy(l.id);
    try {
      const r = await api.post('/api/digital-attendance/sessions', { lectureId: l.id, radiusM: openRadiusM });
      if (r.session && r.session.centreStatus === 'ready') {
        setMsg(`GPS centre is already set for ${l.subject} (${r.session.gpsCentreChip || 'OK'}). Students can tap Check In.`);
        load(); return;
      }
      setPhoneLecture(l); setPhoneSession(r.session);
    } catch (ex) { setErr(ex.message); } finally { setPhoneBusy(''); }
  }
  useEffect(() => {
    if (!phoneSession || phoneSession.centreStatus === 'ready') return undefined;
    const t = setInterval(() => {
      api.get(`/api/digital-attendance/sessions/${phoneSession.id}/status`)
        .then((r) => { setPhoneSession(r.session); if (r.session.centreStatus === 'ready') load(); })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(t);
  }, [phoneSession && phoneSession.id, phoneSession && phoneSession.centreStatus]); // eslint-disable-line react-hooks/exhaustive-deps
  const lecDeptOptions = data ? academicLists(data).departments : DEPARTMENTS;
  const lecSessionOptions = data ? academicLists(data).sessions : SESSIONS;
  const lecTeachers = data ? (data.teachers || []) : [];

  async function load() {
    try {
      const p = new URLSearchParams();
      if (fStatus) { p.set('status', fStatus); p.set('all', '1'); }
      else if (showAll) { p.set('status', 'Scheduled,Open,Closed,Cancelled'); p.set('all', '1'); }
      if (fDate) p.set('date', fDate);
      if (isAdmin && fDept) p.set('department', fDept);
      if (isAdmin && fSession) p.set('session', fSession);
      if (isAdmin && fShift) p.set('shift', fShift);
      if (isAdmin && !isHod && fTeacher) p.set('teacherId', fTeacher);
      p.set('page', String(lecPage)); p.set('pageSize', String(lecPageSize));
      p.set('sort', lecSort); p.set('order', lecOrder);
      const qs = p.toString();
      const r = await api.get(`/api/lectures/mine${qs ? `?${qs}` : ''}`);
      setRows(r.lectures); if (r.summary) setLecSummary(r.summary); if (r.scope) setLecScope(r.scope);
      setLecTotal(r.total != null ? r.total : (r.lectures || []).length);
    } catch (ex) { setErr(ex.message); setRows([]); }
  }
  useEffect(() => { load(); }, [showAll, fDate, fStatus, fDept, fSession, fShift, fTeacher, lecPage, lecPageSize, lecSort, lecOrder]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Phase 7 (G-02): change a Scheduled/Open lecture's teacher. Server
     errors (ineligible teacher etc.) are shown verbatim. */
  async function reassignLecture(l) {
    const to = reassignTo[l.id] || '';
    if (!to) { setErr('Choose the new teacher for this lecture first.'); return; }
    setErr(''); setMsg('');
    try {
      await api.post(`/api/lectures/${l.id}/reassign`, { teacherId: to });
      setMsg(`Lecture reassigned: ${l.subject} (${l.date}) now belongs to ${to}.`);
      load();
    } catch (ex) { setErr(ex.message); }
  }

  /* Phase B (features 8/9): makeup lecture creation and
     rescheduling. Teachers create makeups for their own lectures
     and FILE rescheduling requests (Admin/HOD decide); Admin/HOD
     reschedule directly. Slot + reason are asked plainly; the
     server conflict-checks teacher/class/room and answers with a
     readable message when the slot clashes. */
  async function promptSlot(l, title) {
    const date = await askPrompt(`${title}\n\n${l.subject} — currently ${l.date} ${l.startTime || ''}–${l.endTime || ''}\n\nDate (YYYY-MM-DD):`, l.date) || '';
    if (!date.trim()) return null;
    const startTime = await askPrompt('Start time (HH:MM, 24-hour):', l.startTime || '16:00') || '';
    if (!startTime.trim()) return null;
    const endTime = await askPrompt('End time (HH:MM, 24-hour):', l.endTime || '16:50') || '';
    if (!endTime.trim()) return null;
    const room = await askPrompt('Room (exact classroom name from Academic Setup; blank = no room):', l.room || '') || '';
    const reason = await askPrompt('Reason (required, saved in the audit log):', '') || '';
    if (!reason.trim()) return null;
    return { date: date.trim(), startTime: startTime.trim(), endTime: endTime.trim(), room: room.trim(), reason: reason.trim() };
  }
  async function makeupLecture(l) {
    const slot = await promptSlot(l, 'Schedule a makeup lecture based on this lecture?');
    if (!slot) return;
    setErr(''); setMsg('');
    try {
      const r = await api.post('/api/lectures/makeup', { basedOnLectureId: l.id, ...slot });
      setMsg(`Makeup lecture scheduled: ${r.lecture.subject} on ${r.lecture.date} ${r.lecture.startTime}–${r.lecture.endTime}. Students have been notified.`);
      load();
    } catch (ex) { setErr(ex.message); }
  }
  async function rescheduleLecture(l) {
    const slot = await promptSlot(l, isAdmin ? 'Reschedule this lecture?' : 'Request rescheduling of this lecture? The Admin/HOD will decide.');
    if (!slot) return;
    setErr(''); setMsg('');
    try {
      if (isAdmin) {
        const r = await api.post(`/api/lectures/${l.id}/reschedule`, slot);
        setMsg(`Lecture rescheduled: ${r.lecture.subject} is now on ${r.lecture.date} ${r.lecture.startTime}–${r.lecture.endTime}. Students have been notified.`);
      } else {
        await api.post('/api/lecture-reschedule-requests', { lectureId: l.id, ...slot });
        setMsg('Rescheduling request submitted — the Admin/HOD office will decide. See My Leave & Reschedule for its status.');
      }
      load();
    } catch (ex) { setErr(ex.message); }
  }

  async function act(l, action, opts = {}) {
    setErr(''); setMsg('');
    try {
      if (action === 'open') {
        /* Automatic GPS attendance: the selected radius (10 m
           default) is created from the opener's foreground
           location. No GPS (desktop/denied/off) still opens the
           lecture fallback-only — QR/manual, centre Pending. */
        const { captureForegroundLocationDetailed } = await import('./DigitalAttendance.jsx');
        const locResult = await captureForegroundLocationDetailed();
        const teacherLocation = locResult.fix;
        const r = await api.post(`/api/lectures/${l.id}/open`, { teacherLocation, radiusM: openRadiusM });
        const aa = r.automaticAttendance || {};
        const sess = aa.session || {};
        setMsg(aa.geofenceConfigured
          ? `Lecture opened: ${l.subject} (${l.date}). Centre accuracy ${sess.centreAccuracyM != null ? `${sess.centreAccuracyM} m` : 'recorded'}${sess.centreAccuracyWarning ? ` — ${sess.centreAccuracyWarning}` : ''} Students notified — they tap Check In within the ${sess.radiusM || openRadiusM} m radius plus capped indoor allowance.`
          : `Lecture opened: ${l.subject} (${l.date}). Fallback only — Dynamic QR / manual marking (GPS centre Pending). ${locResult.state !== 'ok' ? locResult.message : (aa.warning || '')} Location is not usable on this device — use Digital Check-in below → Use my phone to set it from your phone, or students will wait for confirmation.`);
        if (opts.fromGenerateQr) setQrLecture(l); /* owner: QR sirf Generate QR press par */
        else if (!aa.geofenceConfigured && sess.id) { setPhoneLecture(l); setPhoneSession(sess); } /* owner: laptop Open -> WhatsApp link khud samne */
      } else if (action === 'close') {
        try {
          await api.post(`/api/lectures/${l.id}/close`, {});
          setMsg(`Lecture closed: ${l.subject} (${l.date}).`);
        } catch (ex) {
          if (!/not marked yet/.test(ex.message)) throw ex;
          if (!await askConfirm(`${ex.message}\n\nOK = mark the unmarked students Absent and close the lecture.`)) return;
          const r = await api.post(`/api/lectures/${l.id}/close`, { markRemainingAbsent: true });
          setMsg(`Lecture closed: ${l.subject} (${l.date}) — ${r.markedAbsent} unmarked student(s) marked Absent.`);
        }
      } else if (action === 'cancel') {
        const reason = await askPrompt(`${l.subject} — ${l.date}\n\nA cancelled lecture never counts in attendance percentages. The reason is saved in the audit log.`, '', { title: 'Cancel Lecture', label: 'Reason for cancelling', required: true, confirmLabel: 'Cancel Lecture', danger: true, placeholder: 'Why is this lecture being cancelled?' }) || '';
        if (!reason.trim()) return;
        await api.post(`/api/lectures/${l.id}/cancel`, { reason: reason.trim() });
        setMsg(`Lecture cancelled: ${l.subject} (${l.date}).`);
      } else if (action === 'reopen') {
        const reason = await askPrompt(`${l.subject} — ${l.date}\n\nIt goes back to Open and marking resumes. The reason is saved in the audit log.`, '', { title: 'Reopen Lecture', label: 'Reason for reopening', required: true, confirmLabel: 'Reopen Lecture', placeholder: 'Why is this lecture being reopened?' }) || '';
        if (!reason.trim()) return;
        const { captureForegroundLocationDetailed } = await import('./DigitalAttendance.jsx');
        const locResult = await captureForegroundLocationDetailed();
        const teacherLocation = locResult.fix;
        const r = await api.post(`/api/lectures/${l.id}/reopen`, { reason: reason.trim(), teacherLocation, radiusM: openRadiusM });
        const aa = r.automaticAttendance || {};
        const sess = aa.session || {};
        setMsg(aa.geofenceConfigured
          ? `Lecture reopened: ${l.subject} (${l.date}) with a fresh GPS session. Centre accuracy ${sess.centreAccuracyM != null ? `${sess.centreAccuracyM} m` : 'recorded'}${sess.centreAccuracyWarning ? ` — ${sess.centreAccuracyWarning}` : ''}`
          : `Lecture reopened: ${l.subject} (${l.date}). Fallback only — Dynamic QR / manual marking (GPS centre Pending). ${locResult.state !== 'ok' ? locResult.message : (aa.warning || '')}`);
        if (opts.fromGenerateQr) setQrLecture(l);
        else if (!aa.geofenceConfigured && sess.id) { setPhoneLecture(l); setPhoneSession(sess); }
      }
      load();
    } catch (ex) { setErr(ex.message); }
  }

  const chipFor = (s) => (s === 'Open' ? 'present' : s === 'Cancelled' ? 'absent' : s === 'Closed' ? 'late' : 'none');
  /* Owner (10C): teacher view is LECTURE-WISE — Morning section,
     Evening section, lectures in period order labelled 1st Lecture,
     2nd Lecture, 3rd Lecture… with the college period number (from
     the period templates, e.g. Evening Period 7-10) and time. */
  const ordinal = (n) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'} Lecture`;
  const periodOf = (l) => {
    const templates = data ? academicLists(data).periodTemplates : [];
    for (const t of templates) {
      if (t.shift && l.shift && t.shift !== l.shift) continue;
      const hit = (t.periods || []).find((p) => (p.start || p.startTime) === l.startTime && (p.end || p.endTime) === l.endTime);
      if (hit) return hit.number || hit.period || null;
    }
    return null;
  };
  const grouped = (() => {
    const byDateShift = new Map();
    [...(rows || [])]
      .sort((a, b) => String(a.date).localeCompare(String(b.date))
        || String(a.shift).localeCompare(String(b.shift))
        || String(a.startTime || '').localeCompare(String(b.startTime || '')))
      .forEach((l) => {
        const key = `${l.date}|${l.shift || ''}`;
        if (!byDateShift.has(key)) byDateShift.set(key, { date: l.date, shift: l.shift || '', lectures: [] });
        byDateShift.get(key).lectures.push(l);
      });
    return [...byDateShift.values()];
  })();
  const subjectLabel = (l) => (l.subjectCode && l.subjectCode !== l.subject ? `${l.subjectCode} — ${l.subject}` : l.subject);
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h3>{teacher || isHod ? 'My Lectures' : 'Lectures — Scheduled & Open'} <HelpButton guide="lectures" /></h3>
      <p className="muted">{isHod ? 'Only your own lectures are shown here — no other teacher\'s lectures. ' : ''}Your lectures in order — <b>1st Lecture, 2nd Lecture, 3rd Lecture…</b> within Morning and Evening, with period number and time. Open a lecture when the class starts — attendance can only be marked while it is Open — and Close it when the class ends.</p>
      {isHod && lecScope && !lecScope.linked && <div className="error">Your HOD account is not linked to a teacher record yet, so no lectures can be shown. Ask the Super Admin to link your teacher record in HOD Management.</div>}
      {err && <div className="error">{err}</div>}
{msg && <div className="ok">{msg}</div>}
      {(rows || []).filter((l) => l.status === 'Open' && (!l.gpsCentre || l.gpsCentre.centreStatus !== 'ready')).map((l) => (
        <div key={`centre-${l.id}`} role="alert" className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3">
          <div className="min-w-[220px] flex-1 text-sm text-amber-900">
            <b>GPS centre: not set</b> — {subjectLabel(l)} ({l.date}). <b>Open from your phone</b> — open the lecture from your phone and GPS sets itself. Opened from a laptop? Tap the button and send the WhatsApp link to your phone.
          </div>
          <button type="button" className="btn" disabled={phoneBusy === l.id} onClick={() => useMyPhone(l)}>
            {phoneBusy === l.id ? 'Opening…' : 'Use my phone — Set Location'}
          </button>
        </div>
      ))}
      {teacher && lecSummary && (
        <p><b>Today {lecSummary.today}</b> · Upcoming {lecSummary.upcoming} · Open sessions {lecSummary.openSessions} · Completed {lecSummary.completed} · Cancelled {lecSummary.cancelled} · Pending requests {lecSummary.pendingRequests}</p>
      )}
      <div style={{ maxWidth: 360, margin: '6px 0' }}>
        <label>Attendance radius when opening a lecture (from your location)</label>
        <select value={openRadiusM} onChange={(e) => setOpenRadiusM(Number(e.target.value))}>
          <option value={10}>10 m — Classroom (default)</option>
          <option value={20}>20 m — Large room</option>
          <option value={30}>30 m — Hall (about 100–150 students)</option>
          <option value={50}>50 m — Big hall (about 200 students)</option>
        </select>
        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Open from your phone and the GPS centre sets itself — no code needed. From a laptop, the WhatsApp link appears automatically.</div>
      </div>
      {teacher && (
        <div className="row no-print" style={{ gap: 6, margin: '6px 0' }}>
          {[['Default', '', false], ['Today', '', false], ['Upcoming', 'Scheduled', false], ['Completed', 'Closed', true], ['Cancelled', 'Cancelled', true]].map(([label, st, all]) => (
            <button key={label} type="button" className={`btn small ${lecTab === label ? '' : 'ghost'}`}
              onClick={() => { setLecTab(label); setFStatus(st); setShowAll(all); setFDate(label === 'Today' ? todayLocal() : ''); }}>{label}</button>
          ))}
        </div>
      )}
      <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', margin: '6px 0' }}>
        <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show closed &amp; cancelled lectures too
      </label>
      <div className="row no-print mb-2.5 items-end">
        <div><label>Date</label>
          <input type="date" value={fDate} onChange={(e) => setFDate(e.target.value)} /></div>
        <div><label>Status</label>
          <select value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
            <option value="">Default (Scheduled, Open &amp; today’s Closed)</option>
            {['Scheduled', 'Open', 'Closed', 'Cancelled'].map((s) => <option key={s} value={s}>{s}</option>)}
          </select></div>
        {isAdmin && (<>
          <div><label>Department</label>
            <select value={fDept} onChange={(e) => setFDept(e.target.value)}>
              <option value="">All Departments</option>
              {lecDeptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
            </select></div>
          <div><label>Session</label>
            <select value={fSession} onChange={(e) => setFSession(e.target.value)}>
              <option value="">All Sessions</option>
              {lecSessionOptions.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          <div><label>Shift</label>
            <select value={fShift} onChange={(e) => setFShift(e.target.value)}>
              <option value="">All Shifts</option>
              {academicLists(data).shifts.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          {!isHod && <div><label>Teacher</label>
            <select value={fTeacher} onChange={(e) => setFTeacher(e.target.value)}>
              <option value="">All Teachers</option>
              {lecTeachers.map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
            </select></div>}
        </>)}
      </div>
      {rows === null ? <p className="muted">Loading…</p> : grouped.map((g) => (
        <div key={`${g.date}|${g.shift}`} style={{ marginTop: 14 }}>
          <h4 style={{ margin: '0 0 6px' }}>{g.shift ? `${g.shift} — ` : ''}{g.date}</h4>
          <div className="tbl-wrap">
            <table><thead><tr><th>Lecture</th><th>Time</th><th>Subject</th><th>Class</th><th>Room</th>{isAdmin && !isHod && <th>Teacher</th>}<th>Marked</th><th>Status</th><th></th></tr></thead>
              <tbody>{g.lectures.map((l, i) => (
                <tr key={l.id}>
                  <td style={{ whiteSpace: 'nowrap' }}><b>{ordinal(i + 1)}</b>{periodOf(l) ? <><br /><span className="muted">Period {periodOf(l)}</span></> : null}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{l.startTime ? `${l.startTime}–${l.endTime}` : '—'}</td>
                  <td>{subjectLabel(l)}{l.kind === 'makeup' ? <><br /><span className="chip leave">Makeup</span></> : l.timetableId ? <><br /><span className="muted">Timetable</span></> : <><br /><span className="muted">Ad-hoc</span></>}</td>
                  <td title={l.department}>{departmentShort(l.department)}<br /><span className="muted">{[l.programme, l.session, l.semester ? `${l.semester} Sem` : '', l.groupName ? `Group ${l.groupName}` : ''].filter(Boolean).join(' · ')}</span></td>
                  <td>{l.room || '—'}</td>
                  {isAdmin && !isHod && <td>{l.teacherName}</td>}
                  <td>{l.marked}/{l.total}</td>
                  <td><span className={`chip ${chipFor(l.status)}`}>{l.status}</span>{l.status === 'Cancelled' && l.cancelReason ? <><br /><span className="muted">{l.cancelReason}</span></> : null}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {l.status === 'Scheduled' && <button className="btn green" style={{ minHeight: 44, padding: '10px 22px', fontWeight: 800 }} onClick={() => act(l, 'open')}>Open Lecture</button>}
                    {(l.status === 'Scheduled' || l.status === 'Closed' || l.status === 'Cancelled') && <> <button className="btn small" onClick={() => makeupLecture(l)}>Makeup</button></>}
                    {(l.status === 'Scheduled' || l.status === 'Open') && <> <button type="button" className="btn small" onClick={async () => { if (l.status === 'Open') setQrLecture(l); else if (await askConfirm(`Generate QR for ${l.subject}?\n\nThe lecture is not open yet — it will be opened first (Check In + QR), then the QR code will appear.`)) act(l, 'open', { fromGenerateQr: true }); }} title="Generate the attendance QR code (refreshes every 10 seconds)">{I.qr(14)} Generate QR</button></>}
                    {l.status === 'Scheduled' && <> <button className="btn small ghost" onClick={() => rescheduleLecture(l)}>{isAdmin ? 'Reschedule' : 'Request Reschedule'}</button></>}
                    {l.status === 'Open' && (!l.gpsCentre || l.gpsCentre.centreStatus !== 'ready') && <> <button type="button" className="btn small" style={{ background: '#b45309', borderColor: '#b45309', fontWeight: 800 }} disabled={phoneBusy === l.id} onClick={() => useMyPhone(l)} title="Set the lecture GPS location from your phone">{phoneBusy === l.id ? 'Opening…' : 'Use my phone'}</button></>}
                    {l.status === 'Open' && l.gpsCentre && l.gpsCentre.centreStatus === 'ready' && <> <span className="chip present">{l.gpsCentre.gpsCentreChip}</span></>}
                    {l.status === 'Open' && <button className="btn small red" onClick={() => act(l, 'close')}>Close</button>}
                    {isAdmin && (l.status === 'Scheduled' || l.status === 'Open') && <> <button className="btn small ghost" onClick={() => act(l, 'cancel')}>Cancel</button></>}
                    {l.status === 'Closed' && (isAdmin || (l.reopenDeadline && l.reopenDeadline.canReopenToday)) && <> <button className="btn small amber" onClick={() => act(l, 'reopen')}>Reopen</button></>}
                    {isAdmin && !isHod && (l.status === 'Scheduled' || l.status === 'Open') && (
                      <span style={{ display: 'inline-flex', gap: 4, marginLeft: 6, alignItems: 'center' }}>
                        <select value={reassignTo[l.id] || ''} onChange={(e) => setReassignTo((m) => ({ ...m, [l.id]: e.target.value }))} aria-label="New teacher for this lecture">
                          <option value="">Reassign to…</option>
                          {lecTeachers.filter((t) => t.active !== false && t.teacherId !== l.teacherId).map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
                        </select>
                        <button className="btn small" onClick={() => reassignLecture(l)}>Reassign</button>
                      </span>
                    )}
                  </td>
                </tr>))}
              </tbody></table>
          </div>
        </div>
      ))}
      {qrLecture && (
        <Modal title={`Generate QR — ${subjectLabel(qrLecture)}`} onClose={() => setQrLecture(null)}>
          <p className="muted" style={{ marginTop: 0 }}>Digital Check-in is open for this lecture. Students who cannot Check In can scan this QR code — it refreshes every 10 seconds.</p>
          <Suspense fallback={<p className="muted">Generating QR code…</p>}>
            <LectureQrPanel lectureId={qrLecture.id} />
          </Suspense>
          <button type="button" className="btn ghost" onClick={() => setQrLecture(null)}>Hide QR</button>
        </Modal>
      )}
{phoneLecture && phoneSession && (
        <Modal title={`Use my phone — ${subjectLabel(phoneLecture)}`} onClose={() => { setPhoneLecture(null); setPhoneSession(null); load(); }}>
          {phoneSession.centreStatus === 'ready' ? (
            <div>
              <div className="ok">Location set from your phone — {phoneSession.gpsCentreChip}. Students can now tap Check In.</div>
              <button type="button" className="btn" onClick={() => { setPhoneLecture(null); setPhoneSession(null); load(); }}>Done</button>
            </div>
          ) : (
            <Suspense fallback={<p className="muted">Loading…</p>}>
              <CentrePairingPanel session={phoneSession} autoStart />
            </Suspense>
          )}
        </Modal>
      )}
      {rows && rows.length > 0 && (
        <PaginationControls page={lecPage} totalPages={Math.max(1, Math.ceil(lecTotal / lecPageSize))} total={lecTotal}
          pageSize={lecPageSize} onPage={setLecPage} onPageSize={setLecPageSize} label="lectures"
          sort={lecSort} order={lecOrder} onSort={(sv, ov) => { setLecSort(sv); setLecOrder(ov); }}
          sortOptions={[
            { value: 'date', order: 'asc', label: 'Date (earliest first)' },
            { value: 'date', order: 'desc', label: 'Date (latest first)' },
            { value: 'subject', order: 'asc', label: 'Subject A–Z' },
            { value: 'startTime', order: 'asc', label: 'Start time' },
          ]} />
      )}
      {rows && rows.length === 0 && <p className="muted">No {showAll ? '' : 'scheduled or open '}lectures{teacher ? ' assigned to you' : ''} right now. Timetable lectures appear here automatically; ad-hoc lectures appear once marking starts.</p>}
    </div>
  );
}

/* ------------------------------ Lectures ------------------------------ */
/* Read-only lecture list for one date (from the real register data).
   Teachers see only their own lectures; the Super Admin sees all. */
export function LecturesView({ teacher = null, data = null, admin = null }) {
  const [date, setDate] = useState(todayLocal());
  const [lectures, setLectures] = useState(null);
  useEffect(() => {
    setLectures(null);
    api.get(`/api/reports/register?date=${date}`).then((r) => {
      let ls = r.lectures || [];
      if (teacher) ls = ls.filter((l) => l.teacherId === teacher.teacherId);
      setLectures(ls);
    }).catch(() => setLectures([]));
  }, [date, teacher]);
  const rows = (lectures || []).map((l) => ({ ...l, ...lectureProgress(l) }));
  return (
    <div>
      <LifecycleLectures teacher={teacher} data={data} admin={admin} />
      {teacher && (
        <Suspense fallback={<div className="card">Loading attendance…</div>}>
          {/* Owner 2026-12-19: Digital Check-in + Dynamic QR merged
              INTO My Lectures — open lecture shows live attendance,
              student list, pending exceptions and the 10-second
              refreshing QR alongside check-in. No separate nav. */}
          <TeacherDigitalAttendance />
        </Suspense>
      )}
      <Suspense fallback={<div className="card">Loading register…</div>}>
        <AttendanceRegister teacher={teacher} />
      </Suspense>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{teacher ? 'Lecture Register' : 'Lecture Register'}</h3>
        <div className="row">
          <div style={{ maxWidth: 220 }}>
            <label>Date</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
        </div>
        <p className="muted" style={{ marginTop: 8 }}>
          The register for one day, from the actual attendance records.
          Status follows marking progress: Upcoming (nothing marked), Ongoing (partly marked), Completed (whole class marked).
        </p>
      </div>
      {lectures === null
        ? <div className="card">Loading…</div>
        : <TodayLectures lectures={rows} title={`Lectures — ${date}`} />}
    </div>
  );
}

/* ---------------------------- CSV import ------------------------------- */
/* Minimal CSV parser (handles quoted fields and commas inside quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQ = false;
  const push = () => { row.push(cell); cell = ''; };
  const endRow = () => { push(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false; }
      else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') push();
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) endRow();
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

const CSV_FIELDS = ['name', 'collegeRoll', 'phone', 'email', 'department', 'program', 'semester', 'session', 'shift'];
const CSV_GC_ROLL = ['gcRoll']; // optional — new students receive it later
const CSV_OPTIONAL = []; // program + semester are required (no silent defaults); there is no group column

/* Bulk import with PREVIEW: rows are parsed and validated on screen first —
   duplicates (against the system and inside the file) and incomplete rows
   are flagged with row-level errors. Nothing is saved until the user
   confirms, and only the valid rows are sent. */
export function CsvImport({ data, refresh, onDone }) {
  const [preview, setPreview] = useState(null); // [{ values, ok, error }]
  const [result, setResult] = useState(null);
  const [rejected, setRejected] = useState([]); // [{ row, values, error }] — for the error report
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [dlBusy, setDlBusy] = useState('');

  function onFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    setErr(''); setResult(null); setRejected([]);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const rows = parseCsv(String(reader.result || ''));
        if (rows.length < 2) { setErr('That CSV has no data rows. The first row must be the header: name, collegeRoll, phone, email, department, session, shift (gcRoll, program and semester are optional)'); return; }
        const header = rows[0].map((h) => String(h).toLowerCase().replace(/[^a-z]/g, ''));
        const colFor = (f) => header.findIndex((h) => h === f.toLowerCase() || h.includes(f.toLowerCase()));
        const idx = {};
        CSV_FIELDS.forEach((f) => { idx[f] = colFor(f); });
        CSV_GC_ROLL.forEach((f) => { idx[f] = colFor(f); });
        CSV_OPTIONAL.forEach((f) => { idx[f] = colFor(f); });
        if (idx.name < 0 || idx.collegeRoll < 0) { setErr('Could not find the "name" and "collegeRoll" columns in that CSV header.'); return; }
        const existing = new Set(data.students.map((s) => s.collegeRoll));
        const seenInFile = new Set();
        const parsed = rows.slice(1).map((r, i) => {
          const values = {};
          CSV_FIELDS.forEach((f) => { values[f] = idx[f] >= 0 ? String(r[idx[f]] ?? '').trim() : ''; });
          values.gcRoll = idx.gcRoll >= 0 ? String(r[idx.gcRoll] ?? '').trim() : '';
          CSV_OPTIONAL.forEach((f) => {
            const raw = idx[f] >= 0 ? String(r[idx[f]] ?? '').trim() : '';
            values[f] = f === 'program' ? raw || DEFAULT_PROGRAM
              : f === 'semester' ? (SEMESTER_VALUES.includes(raw) ? raw : '7th')
              : raw;
          });
          const missing = CSV_FIELDS.filter((f) => !values[f]);
          let error = '';
          if (values.phone && isValidPkMobile(values.phone)) values.phone = canonicalPkPhone(values.phone);
          if (missing.length) error = `Missing: ${missing.join(', ')}`;
          else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) error = `Invalid email "${values.email}"`;
          else if (!isValidPkMobile(values.phone)) error = `Invalid phone "${values.phone}" — enter it in 03XX-XXXXXXX format`;
          else if (existing.has(values.collegeRoll)) error = `College Roll ${values.collegeRoll} is already registered`;
          else if (seenInFile.has(values.collegeRoll)) error = `College Roll ${values.collegeRoll} is repeated in this file`;
          if (!error) seenInFile.add(values.collegeRoll);
          return { row: i + 2, values, ok: !error, error };
        });
        setPreview(parsed);
      } catch { setErr('Could not read that file — please choose a valid .csv file.'); }
    };
    reader.readAsText(file);
  }

  async function confirmImport() {
    const rows = preview || [];
    if (!rows.some((p) => p.ok)) return;
    setBusy(true); setErr('');
    try {
      /* Phase 6: ALL previewed rows are sent — the server re-validates
         every one and reports each rejection, so the final counts and
         the downloadable error report cover the whole file, including
         the rows the on-screen preview had already flagged. Server
         results come back in the same order as the rows sent. */
      const r = await api.post('/api/students/bulk', { students: rows.map((p) => p.values) });
      const rej = [];
      rows.forEach((p, i) => {
        const sr = (r.results || [])[i];
        if (sr && !sr.ok) rej.push({ row: p.row, values: p.values, error: sr.error });
        else if (sr && sr.ok && !p.ok) { /* server accepted a preview-flagged row — counts as imported */ }
      });
      setRejected(rej);
      setResult(r);
      setPreview(null);
      refresh();
      if (onDone) onDone(`CSV import finished — ${r.imported} imported, ${r.duplicates ?? 0} duplicate(s) skipped, ${r.failed ?? 0} failed.`);
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function downloadTemplate() {
    setDlBusy('template'); setErr('');
    try {
      const { blob, filename } = await api.download('/api/students/import-template');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    } catch (ex) { setErr(ex.message); }
    finally { setDlBusy(''); }
  }

  async function downloadErrorReport() {
    if (!rejected.length) return;
    setDlBusy('report'); setErr('');
    try {
      const { blob, filename } = await api.downloadPost('/api/students/import-error-report', { rows: rejected });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    } catch (ex) { setErr(ex.message); }
    finally { setDlBusy(''); }
  }

  const readyCount = (preview || []).filter((p) => p.ok).length;
  const badCount = (preview || []).length - readyCount;

  return (
    <div style={{ marginTop: 22, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
      <h3>Import Students from CSV</h3>
      <p className="muted">CSV columns: <b>name, collegeRoll, phone, email, department, program, semester, session, shift</b> (first row = header; program e.g. BS-IT and semester 1st–8th are required — no defaults are applied). Optional <b>gcRoll</b> (leave blank if not issued yet — add it later from Edit). The file is imported atomically: if any row fails, nothing is imported. Enter phone numbers in <b>03XX-XXXXXXX</b> format (+92 numbers also work and are converted automatically). You will see a preview with duplicate and invalid rows flagged before anything is saved.</p>
      {err && <div className="error">{err}</div>}
      <div className="row" style={{ gap: 8 }}>
        <label className="btn ghost" style={{ textAlign: 'center', margin: 0, display: 'inline-block' }}>
          Choose CSV file<input type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={onFile} />
        </label>
        <button type="button" className="btn ghost" disabled={dlBusy === 'template'} onClick={downloadTemplate}>
          {dlBusy === 'template' ? 'Preparing…' : 'Download sample template'}
        </button>
      </div>
      {result && (
        <div className="success" style={{ marginTop: 10 }}>
          Import complete: <b>{result.imported}</b> imported, <b>{result.duplicates ?? 0}</b> duplicate(s) skipped, <b>{result.failed ?? 0}</b> failed — {(result.imported ?? 0) + (result.duplicates ?? 0) + (result.failed ?? 0)} row(s) processed in total.
          {rejected.map((x) => <div key={x.row}>Row {x.row}: {x.error}</div>)}
          {rejected.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <button type="button" className="btn ghost" disabled={dlBusy === 'report'} onClick={downloadErrorReport}>
                {dlBusy === 'report' ? 'Preparing…' : `Download error report (${rejected.length} rejected row${rejected.length === 1 ? '' : 's'})`}
              </button>
            </div>
          )}
        </div>
      )}
      {preview && (
        <div style={{ marginTop: 12 }}>
          <p><b>{readyCount}</b> row(s) ready to import, <b>{badCount}</b> row(s) with errors (these will be skipped).</p>
          <div style={{ maxHeight: 320, overflow: 'auto' }}>
            <table><thead><tr><th>Row</th><th>Name</th><th>College Roll</th><th>GC Roll</th><th>Email</th><th>Department</th><th>Program</th><th>Semester</th><th>Session</th><th>Shift</th><th>Status</th></tr></thead>
              <tbody>{preview.map((p) => (
                <tr key={p.row} style={p.ok ? {} : { background: '#fef2f2' }}>
                  <td>{p.row}</td><td>{p.values.name}</td><td>{p.values.collegeRoll}</td><td>{p.values.gcRoll || '—'}</td><td>{p.values.email}</td>
                  <td title={p.values.department}>{departmentShort(p.values.department)}</td><td>{p.values.program}</td><td>{p.values.semester}</td><td>{p.values.session}</td><td>{p.values.shift}</td>
                  <td>{p.ok ? <span className="chip present">Ready</span> : <span className="chip absent">{p.error}</span>}</td>
                </tr>))}
              </tbody></table>
          </div>
          <div className="row" style={{ marginTop: 10 }}>
            <button type="button" className="btn amber" disabled={busy || readyCount === 0} onClick={confirmImport}>
              {busy ? 'Importing…' : `✔ Confirm Import — ${readyCount} student(s)`}
            </button>
            <button type="button" className="btn ghost" onClick={() => setPreview(null)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/* --------------------------- Student edit ---------------------------- */
/* Phase 3 (GAP-011): Super Admin edits a student's record. Every field
   is validated by the server (College Roll conflicts answer 409) and
   academic-field changes are audit-logged old → new. The form makes
   the same promise the server keeps: past attendance never changes. */
function StudentEditForm({ student, data, onClose, onSaved, canChangeStatus = true }) {
  const [form, setForm] = useState({
    name: student.name || '', collegeRoll: student.collegeRoll || '', gcRoll: student.gcRoll || '',
    phone: formatPkPhone(student.phone), email: student.email || '', department: student.department || '', program: student.program || DEFAULT_PROGRAM,
    semester: student.semester || '7th', session: student.session || '', shift: student.shift || '',
    active: student.active !== false,
  });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const existingPhoto = useStudentPhoto(student);
  const [photo, setPhoto] = useState(null);
  const [photoRemoved, setPhotoRemoved] = useState(false);
  const lists = academicLists(data);
  const deptOptions = [...new Set([...lists.departments, student.department].filter(Boolean))];
  /* Phase 6 cascade: programmes follow the selected department and
     semesters follow the programme. The student's OWN current values
     are always in the lists, so a record with a legacy combination
     still loads untouched — a reset happens only when the user
     actually changes the department or programme. */
  /* Phase 7 (C23): STRICT programme list — a programme with no
     department assigned is offered in NO dropdown. A legacy record
     whose stored programme is unassigned (or belongs to another
     department) keeps the form loadable: the stored value is shown
     as a disabled current-value option with a note, never silently
     dropped and never offered as a fresh choice. */
  const strictProgramOptions = programmesForDepartment(data, form.department);
  const legacyProgram = student.program && !strictProgramOptions.includes(student.program) ? student.program : null;
  const programOptions = strictProgramOptions;
  const sessionOptions = [...new Set([...lists.sessions, student.session].filter(Boolean))];
  const semesterOptions = [...new Set([...semestersForProgramme(lists.semesters, form.program), student.semester].filter(Boolean))];
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const onDeptChange = (v) => {
    const progs = programmesForDepartment(data, v);
    setForm((f) => {
      const program = progs.includes(f.program) ? f.program : (progs[0] || f.program);
      return { ...f, department: v, program, semester: fixSemesterFor(program, f.semester) };
    });
  };
  const onProgramChange = (v) => setForm((f) => ({ ...f, program: v, semester: fixSemesterFor(v, f.semester) }));

  async function save(e) {
    e.preventDefault();
    setErr(''); setBusy(true);
    try {
      const payload = { ...form };
      /* College/GC Roll are Admin-only identity fields — a teacher
         edit never sends them (the server refuses changes too). */
      if (!canChangeStatus) { delete payload.collegeRoll; delete payload.gcRoll; }
      if (photo) payload.photo = { fileName: photo.fileName, dataBase64: photo.dataBase64 };
      else if (photoRemoved) payload.photoRemove = true;
      const r = await api.put(`/api/students/${student.id}`, payload);
      onSaved(r.student, r.changed);
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  return (
    <div className="my-3 rounded-[10px] border border-line bg-paper p-3">
      <p className="muted mb-2 mt-0.5">Saved to the student's record and written to the audit log (old → new). Attendance history is never changed by an edit — if the student's class changes, his past lectures stay as they were recorded.</p>
      {err && <div className="error">{err}</div>}
      <form onSubmit={save}>
        <div className="row">
          <div><label>Full Name</label><input value={form.name} onChange={(e) => set('name', e.target.value)} required /></div>
          <div><label>College Roll No</label><input value={form.collegeRoll} onChange={(e) => set('collegeRoll', e.target.value)} required disabled={!canChangeStatus} title={canChangeStatus ? undefined : 'Only the Super Admin can change the College Roll No.'} /></div>
          {canChangeStatus
            ? <div><label>GC Roll No (optional)</label><input value={form.gcRoll} onChange={(e) => set('gcRoll', e.target.value)} placeholder="Add later if not issued yet" /></div>
            : <div><label>GC Roll No</label><input value="Admin only" disabled title="Only the Super Admin can change the GC Roll No." /></div>}
          <div><label>Phone Number</label><PhoneInput value={form.phone} onChange={(v) => set('phone', v)} required /></div>
          <div><label>Email Address</label><input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} placeholder="e.g. student@example.com" required /></div>
        </div>
        <div className="row">
          <ListDropdown label="Department" value={form.department} onChange={onDeptChange} options={deptOptions} />
          <div>
            <label>Program</label>
            <select value={form.program} onChange={(e) => onProgramChange(e.target.value)} required>
              {legacyProgram && <option value={legacyProgram} disabled>{legacyProgram} (current — no department assigned)</option>}
              {programOptions.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            {legacyProgram && <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>Current programme “{legacyProgram}” has no department assigned, so it is not offered in dropdowns — pick a programme above to change it, or ask the Super Admin to assign it a department in Settings → Academic Structure.</div>}
          </div>
          <div>
            <label>Semester</label>
            <select value={form.semester} onChange={(e) => set('semester', e.target.value)} required>
              {semesterOptions.map((x) => <option key={x} value={x}>{x} Semester</option>)}
            </select>
          </div>
          <ListDropdown label="Session" value={form.session} onChange={(v) => set('session', v)} options={sessionOptions} />
          <div>
            <label>Shift</label>
            <select value={form.shift} onChange={(e) => set('shift', e.target.value)} required>
              <option value="">Select…</option>
              {academicLists(data).shifts.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </div>
          {canChangeStatus && (
          <div>
            <label>Status</label>
            <select value={form.active ? 'active' : 'inactive'} onChange={(e) => set('active', e.target.value === 'active')}>
              <option value="active">Active</option>
              <option value="inactive">Inactive (deactivated)</option>
            </select>
          </div>
          )}
        </div>
        <div style={{ marginTop: 10 }}>
          <PhotoPicker
            label="Student Photo (optional — shown on the ID card)"
            value={photo || (!photoRemoved && existingPhoto ? { preview: existingPhoto } : null)}
            onChange={(v) => { setPhoto(v); setPhotoRemoved(!v && !!existingPhoto); }}
          />
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn amber" disabled={busy}>{busy ? 'Saving…' : 'Save Changes'}</button>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        </div>
      </form>
      {Array.isArray(student.enrollmentHistory) && student.enrollmentHistory.length > 0 && (
        <div style={{ marginTop: 12, borderTop: '1px dashed var(--line, #dde3ec)', paddingTop: 10 }}>
          <b>Enrollment History</b>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {student.enrollmentHistory.map((h, i) => (
              <li key={i} style={{ marginBottom: 4 }}>
                <span className="muted">{String(h.at || h.date || '').slice(0, 10) || '—'}</span>{' — '}
                {fmtEnrollScope(h.from)} → {fmtEnrollScope(h.to)}
                {h.source ? <span className="muted"> • {h.source}</span> : null}
                {h.by ? <span className="muted"> • by {h.by}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/* --------------------- Phase 7 (G-29): reset codes -------------------- */
/* Staff-issued one-time reset code for a student's forgotten password.
   The code is returned by the server ONCE — it is shown in a modal so
   the staff member can read it out / hand it to the student, and it is
   never stored or shown again. Shared by the Admin and Teacher
   register tables (the server enforces teacher scope). */
export function ResetCodeButton({ student }) {
  const [issued, setIssued] = useState(null); // { code, expiresAt }
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function issue() {
    setErr(''); setBusy(true);
    try {
      const r = await api.post(`/api/students/${student.id}/issue-reset-code`, {});
      setIssued({ code: r.code || r.resetCode || '', expiresAt: r.expiresAt || r.expiry || '' });
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  return (
    <>
      <button type="button" className="btn small" disabled={busy} onClick={issue}>{busy ? 'Issuing…' : 'Reset Code'}</button>
      {err && <span className="error" style={{ display: 'block', marginTop: 4 }}>{err}</span>}
      {issued && (
        <Modal title="Password Reset Code" onClose={() => setIssued(null)}>
          <div className="text-center">
            <p className="muted">For <b>{student.name}</b> (College Roll {student.collegeRoll})</p>
            <div style={{ fontSize: 40, fontWeight: 800, letterSpacing: 6, margin: '14px 0', color: 'var(--navy)' }}>{issued.code}</div>
            <p><b>Valid for 30 minutes, single use.</b></p>
            <p className="muted">Give this code to the student — he enters it on the login page under “Forgot password?”. <b>It will not be shown again</b> — if it is lost, issue a new one.</p>
            <button type="button" className="btn amber" onClick={() => setIssued(null)}>Done</button>
          </div>
        </Modal>
      )}
    </>
  );
}

/* Phase 7 (C21): one enrollment-history scope (from/to on a student's
   enrollmentHistory entries) rendered as a short readable summary. */
function fmtEnrollScope(s) {
  if (!s) return '—';
  if (typeof s === 'string') return s;
  return [s.department, s.program, s.semester ? `Sem ${s.semester}` : '', s.session, s.shift].filter(Boolean).join(' · ') || '—';
}

/* ------------------------------ Register ------------------------------- */
export function Register({ data, refresh, role = 'teacher', preset = null, teacher = null }) {
  const [kind, setKind] = useState('student');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState('');
  const blankForm = { name: '', collegeRoll: '', gcRoll: '', phone: '', department: '', program: DEFAULT_PROGRAM, semester: '7th', session: '', shift: '', groupId: '', teacherId: '', password: '', employeeId: '', email: '', designation: '', qualification: '', employmentStatus: '', departmentMemberships: [] };
  const [form, setForm] = useState(blankForm);
  const [photo, setPhoto] = useState(null);
  /* Phase 3: the student being edited (Super Admin) and the extra
     managed-record fields of the subject form (GAP-016). */
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteConfirmName, setDeleteConfirmName] = useState('');
  const [deleteRequests, setDeleteRequests] = useState([]);
  const sessionAdminRole = (() => { try { const sess = JSON.parse(localStorage.getItem('qattend_session') || 'null'); return sess && sess.admin ? sess.admin.role : ''; } catch { return ''; } })();
  const isSuperAdmin = role === 'admin' && sessionAdminRole === 'superadmin';
  const blankSubExtra = { code: '', programme: '', programmes: [], semester: '', typicalSemester: '', session: '', teacherId: '', creditHours: '', theoryHours: '', practicalHours: '', subjectType: 'Theory' };
  const [subExtra, setSubExtra] = useState(blankSubExtra);

  /* Shell navigation presets: the sidebar's Students/Subjects items and the
     topbar search land here with a form kind and/or a student-list filter. */
  useEffect(() => {
    if (!preset) return;
    /* Phase 9A: never preset a teacher into the subject/teacher forms. */
    setKind('student'); /* dedicated Student Management page — never subject/teacher forms */
    if (preset.search !== undefined) setFilter(preset.search || '');
  }, [preset]);

  /* Phase 7 (C19d): server-backed student filters — search +
     department + status. While any filter is set, the table reads
     GET /api/students?search&department&status (teachers get scoped
     results server-side); with no filters the bootstrap table is the
     default unfiltered view. */
  const [fDept, setFDept] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [serverStudents, setServerStudents] = useState(null);
  const [stuTotal, setStuTotal] = useState(null);
  /* Phase C (item 10): the student table is server-paginated and
     server-sorted (GET /api/students?page&pageSize&sort&order);
     the bootstrap list remains the instant first paint / fallback. */
  const [stuPage, setStuPage] = useState(1);
  const [stuPageSize, setStuPageSize] = useState(25);
  const [stuSort, setStuSort] = useState('name');
  const [stuOrder, setStuOrder] = useState('asc');
  useEffect(() => { setStuPage(1); }, [filter, fDept, fStatus, stuPageSize, stuSort, stuOrder]);
  useEffect(() => {
    let cancelled = false;
    const p = new URLSearchParams();
    if (filter.trim()) p.set('search', filter.trim());
    if (fDept) p.set('department', fDept);
    if (fStatus) p.set('status', fStatus);
    p.set('page', String(stuPage)); p.set('pageSize', String(stuPageSize));
    p.set('sort', stuSort); p.set('order', stuOrder);
    api.get(`/api/students?${p.toString()}`)
      .then((r) => {
        if (cancelled) return;
        setServerStudents(Array.isArray(r) ? r : (r.students || []));
        setStuTotal(r && r.total != null ? r.total : null);
      })
      .catch(() => { if (!cancelled) { setServerStudents(null); setStuTotal(null); } });
    return () => { cancelled = true; };
  }, [filter, fDept, fStatus, stuPage, stuPageSize, stuSort, stuOrder, data.students.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownStudents = serverStudents || data.students.filter((s) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return [s.name, s.collegeRoll, s.gcRoll, s.phone, s.email, s.department, s.program, s.session]
      .some((v) => String(v || '').toLowerCase().includes(q));
  });
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const deptOptions = useMemo(() => [...new Set([...academicLists(data).departments, ...data.students.map((s) => s.department), ...data.teachers.map((t) => t.department), ...data.subjects.map((s) => s.department)])], [data]);
  /* Phase 6 cascade: the programme list follows the department being
     picked, and the semester list follows the programme (ADP → 1st–4th).
     Changing a parent resets a child that is no longer valid. */
  /* Phase 7 (C23): STRICT programme list — programmes with no
     department assigned appear in no form dropdown (the current
     form value is NOT appended back in). */
  const programOptions = useMemo(() => programmesForDepartment(data, form.department), [data, form.department]);
  const sessionOptions = useMemo(() => [...new Set([...academicLists(data).sessions, ...data.students.map((s) => s.session)])], [data]);
  const allSemesters = useMemo(() => [...new Set([...academicLists(data).semesters, ...data.students.map((s) => s.semester).filter(Boolean)])], [data]);
  const semesterOptions = useMemo(() => semestersForProgramme(allSemesters, form.program), [allSemesters, form.program]);
  const subjectSemesterOptions = useMemo(() => semestersForProgramme(allSemesters, subExtra.programme), [allSemesters, subExtra.programme]);
  const onDeptChange = (v) => {
    const progs = programmesForDepartment(data, v);
    setForm((f) => {
      const program = progs.includes(f.program) ? f.program : (progs[0] || DEFAULT_PROGRAM);
      return { ...f, department: v, program, semester: fixSemesterFor(program, f.semester) };
    });
  };
  const onProgramChange = (v) => setForm((f) => ({ ...f, program: v, semester: fixSemesterFor(v, f.semester) }));
  const isAdmin = role === 'admin';
  /* Phase 2 permission toggles (set by the Super Admin): a teacher
     without the register/import permission does not get the forms —
     the server refuses the calls too; this just avoids a dead form. */
  const canRegister = isAdmin || !teacher || !teacher.permissions || teacher.permissions.canRegisterStudents !== false;
  const canImport = isAdmin || !teacher || !teacher.permissions || teacher.permissions.canImportStudents !== false;

  /* Super Admin only: deactivate keeps the student's record and history but
     blocks all marking; reactivate restores him fully. Teachers cannot
     remove or deactivate students at all (server enforces this too). */
  async function setStudentActive(s, active) {
    const verb = active ? 'Reactivate' : 'Deactivate';
    if (!await askConfirm(`${verb} student "${s.name}" (College Roll ${s.collegeRoll})?\n\n${active
      ? 'He will be able to be marked again and his QR card will work.'
      : 'His record, QR card and full attendance history are KEPT, but he cannot be marked and his card will not scan until reactivated.'}`)) return;
    setMsg(''); setErr('');
    try {
      await api.post(`/api/students/${s.id}/${active ? 'reactivate' : 'deactivate'}`, {});
      setMsg(`Student "${s.name}" ${active ? 'reactivated' : 'deactivated'}.`);
      refresh();
    } catch (ex) { setErr(ex.message); }
  }

  /* Owner 2026-12-12: delete with Super Admin approval. Teacher/HOD
     sends a request; Super Admin approves/rejects here (pending
     section) and deletes directly himself. History guard server-side. */
  const loadDeleteRequests = async () => {
    if (role !== 'admin') return;
    try { const r = await api.get('/api/student-delete-requests'); setDeleteRequests(r.requests || []); } catch { /* section stays empty */ }
  };
  useEffect(() => { loadDeleteRequests(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  async function confirmDelete() {
    if (!deleting) return;
    setMsg(''); setErr('');
    try {
      if (isSuperAdmin) {
        await api.del(`/api/students/${deleting.id}`, { confirmName: deleteConfirmName.trim() });
        setMsg(`Student "${deleting.name}" has been deleted (registered by mistake, no attendance history).`);
      } else {
        const r = await api.post(`/api/students/${deleting.id}/delete-request`, { reason: deleteReason.trim() });
        setMsg(r.alreadyPending
          ? `A delete request for student "${deleting.name}" is already pending with the Super Admin.`
          : `Delete request sent to the Super Admin — student "${deleting.name}" will be deleted after approval.`);
      }
      setDeleting(null); setDeleteReason(''); refresh(); loadDeleteRequests();
    } catch (ex) { setErr(ex.message); setDeleting(null); }
  }
  async function decideDeleteRequest(r, decision) {
    setMsg(''); setErr('');
    try {
      await api.post(`/api/student-delete-requests/${r.id}/${decision}`, {});
      setMsg(decision === 'approve'
        ? `Student "${r.studentName}" has been deleted — the request was approved.`
        : `Delete request rejected — student "${r.studentName}"'s record remains.`);
      refresh(); loadDeleteRequests();
    } catch (ex) { setErr(ex.message); loadDeleteRequests(); }
  }

  async function submit(e) {
    e.preventDefault();
    setMsg(''); setErr('');
    try {
      if (kind === 'student') { await api.post('/api/students', photo ? { ...form, photo: { fileName: photo.fileName, dataBase64: photo.dataBase64 } } : form); setPhoto(null); setMsg(`Student "${form.name}" registered — QR ID card is ready in the QR Cards tab. Temporary password is the College Roll No. (${form.collegeRoll}); tell the student to log in with it and set a new strong password at first login. If the GC Roll is not issued yet, add it later from Edit.`); }
      if (kind === 'teacher') { await api.post('/api/teachers', form); setMsg(`Teacher "${form.name}" registered with ID ${form.teacherId}.`); }
      if (kind === 'subject') { await api.post('/api/subjects', { name: form.name, department: form.department, code: subExtra.code, programmes: subExtra.programmes, typicalSemester: subExtra.typicalSemester, session: subExtra.session, creditHours: subExtra.creditHours, theoryHours: subExtra.theoryHours, practicalHours: subExtra.practicalHours, subjectType: subExtra.subjectType, teacherId: subExtra.teacherId || undefined }); setMsg(`Subject "${form.name}" added.`); setSubExtra(blankSubExtra); }
      setForm(blankForm);
      refresh();
    } catch (ex) { setErr(ex.message); }
  }

  return (
    <div className="card">
      <h3>Student Management <HelpButton guide="register" /></h3>
      <p className="muted">Register and manage students only. Teachers are managed under Teacher Management, subjects under Subject Catalogue, and semester promotion under Student Promotion.</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      {kind === 'student' && !canRegister ? (
        <p className="muted" style={{ margin: '10px 0' }}>Student registration is switched off for your account by the Super Admin. You can still view the registered students below — ask the Super Admin if you need to register a student.</p>
      ) : (
      <form onSubmit={submit}>
        <label>{kind === 'subject' ? 'Subject Name' : 'Full Name'}</label>
        <input value={form.name} onChange={(e) => set('name', e.target.value)} required />
        {kind === 'student' && (
          <div className="row">
            <div><label>College Roll No</label><input value={form.collegeRoll} onChange={(e) => set('collegeRoll', e.target.value)} required /></div>
            <div><label>GC Roll No (optional)</label><input value={form.gcRoll} onChange={(e) => set('gcRoll', e.target.value)} placeholder="Leave blank if not issued yet" /><div className="muted" style={{ fontSize: 12, marginTop: 2 }}>New students get their GC Roll later — it can be added any time from Edit.</div></div>
            <div><label>Phone Number</label><PhoneInput value={form.phone} onChange={(v) => set('phone', v)} required /></div>
            <div><label>Email Address</label><input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} placeholder="e.g. student@example.com" required /></div>
          </div>
        )}
        {kind === 'teacher' && (
          <>
          <div className="row">
            <div><label>Teacher ID</label><input value={form.teacherId} onChange={(e) => set('teacherId', e.target.value)} placeholder="e.g. T-104" required /></div>
            <div><label>Password — at least 8 characters, letter + number (teacher sets his own at first login)</label><input value={form.password} onChange={(e) => set('password', e.target.value)} required /></div>
            <div><label>Employee ID (optional)</label><input value={form.employeeId} onChange={(e) => set('employeeId', e.target.value)} /></div>
            <div><label>Email Address (password-reset OTP)</label><input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} placeholder="e.g. teacher@example.com" required /></div>
            <div><label>Phone (optional)</label><PhoneInput value={form.phone} onChange={(v) => set('phone', v)} /></div>
            <div><label>Designation (optional)</label><input value={form.designation} onChange={(e) => set('designation', e.target.value)} placeholder="e.g. Lecturer" /></div>
            <div><label>Qualification (optional)</label><input value={form.qualification} onChange={(e) => set('qualification', e.target.value)} placeholder="e.g. MS Computer Science" /></div>
            <div><label>Employment Status</label>
              <select value={form.employmentStatus} onChange={(e) => set('employmentStatus', e.target.value)}>
                <option value="">—</option>
                {['Permanent', 'Contract', 'Visiting', 'Probation'].map((x) => <option key={x} value={x}>{x}</option>)}
              </select></div>
          </div>
          <div style={{ marginTop: 8 }}><label>Also serves these departments (optional)</label>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              {deptOptions.filter((d) => d !== form.department).map((dept) => (
                <label key={dept} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontWeight: 400 }}>
                  <input type="checkbox" checked={form.departmentMemberships.includes(dept)}
                    onChange={(e) => set('departmentMemberships', e.target.checked ? [...form.departmentMemberships, dept] : form.departmentMemberships.filter((d) => d !== dept))} /> {dept}
                </label>
              ))}
            </div></div>
          </>
        )}
        <div className="row">
          {kind !== 'subject' && <ListDropdown label="Department" value={form.department} onChange={onDeptChange} options={deptOptions} />}
          {kind === 'student' && <ListDropdown label="Program" value={form.program} onChange={onProgramChange} options={programOptions} />}
          {kind === 'student' && (
            <div>
              <label>Semester</label>
              <select value={form.semester} onChange={(e) => set('semester', e.target.value)} required>
                {semesterOptions.map((s) => <option key={s} value={s}>{s} Semester</option>)}
              </select>
            </div>
          )}
          {kind === 'student' && <ListDropdown label="Session" value={form.session} onChange={(v) => set('session', v)} options={sessionOptions} />}
          {kind === 'subject' && (
            <>
              <div><label>Subject Code</label><input value={subExtra.code} onChange={(e) => setSubExtra((x) => ({ ...x, code: e.target.value }))} placeholder="e.g. IT-301" /></div>
              <div><label>Type</label>
                <select value={subExtra.subjectType} onChange={(e) => setSubExtra((x) => ({ ...x, subjectType: e.target.value }))}>
                  {['Theory', 'Practical', 'Both'].map((x) => <option key={x} value={x}>{x}</option>)}
                </select></div>
              <div><label>Credit Hours</label><input type="number" min="0" max="30" step="0.5" value={subExtra.creditHours} onChange={(e) => setSubExtra((x) => ({ ...x, creditHours: e.target.value }))} placeholder="e.g. 3" /></div>
            </>
          )}
          {kind !== 'subject' && (
            <div>
              <label>Shift</label>
              <select value={form.shift} onChange={(e) => set('shift', e.target.value)} required>
                <option value="">Select…</option>
                {academicLists(data).shifts.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
          )}
        </div>
        {kind === 'student' && (
          <div style={{ marginTop: 12 }}>
            <PhotoPicker value={photo} onChange={setPhoto} label="Student Photo (optional — for the ID card)" />
          </div>
        )}
        <button className="btn amber" style={{ marginTop: 14 }}>Register {kind}</button>
      </form>
      )}

      {kind === 'student' && (canImport
        ? <CsvImport data={data} refresh={refresh} onDone={(m) => { setMsg(m); setErr(''); }} />
        : <p className="muted" style={{ marginTop: 12 }}>CSV import is switched off for your account by the Super Admin.</p>)}

      {editing && (
        <Modal title={`Edit Student — ${editing.name}`} wide onClose={() => setEditing(null)}>
            <StudentEditForm
              key={editing.id}
              student={editing}
              data={data}
              canChangeStatus={isAdmin}
              onClose={() => setEditing(null)}
              onSaved={(st, changed) => { setEditing(null); setMsg(changed ? `Student "${st.name}" updated — the change is recorded in the audit log.` : 'No changes were made.'); refresh(); }}
            />
        </Modal>
      )}
      {isSuperAdmin && deleteRequests.some((r) => r.status === 'Pending') && (
        <div style={{ background: '#fff7e6', border: '1px solid #f0d9a0', borderRadius: 10, padding: 12, margin: '14px 0' }}>
          <b>Student Delete Requests — Approval Needed ({deleteRequests.filter((r) => r.status === 'Pending').length})</b>
          {deleteRequests.filter((r) => r.status === 'Pending').map((r) => (
            <div key={r.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
              <span><b>{r.studentName}</b> (College Roll {r.collegeRoll}) — requested by {r.requestedByName}{r.reason ? `: "${r.reason}"` : ''}</span>
              <button type="button" className="btn small red" onClick={() => decideDeleteRequest(r, 'approve')}>Approve — Delete</button>
              <button type="button" className="btn small ghost" onClick={() => decideDeleteRequest(r, 'reject')}>Reject</button>
            </div>
          ))}
          <p className="muted" style={{ margin: '6px 0 0' }}>Deletion of a student with attendance history will not be approved — use Deactivate instead.</p>
        </div>
      )}
      <h3 className="mt-[22px]">Registered Students — {stuTotal != null ? stuTotal : shownStudents.length}</h3>
      {filter.trim() && (
        <div className="filter-note">
          <span className="chip none">Search: “{filter.trim()}” — {shownStudents.length} match{shownStudents.length === 1 ? '' : 'es'}</span>
          <button type="button" className="btn small ghost" onClick={() => setFilter('')}>Clear search</button>
        </div>
      )}
      {isAdmin
        ? <p className="muted">Deactivate a student who has left the college: his record and attendance history are kept, but he can no longer be marked and his QR card stops working. You can reactivate him any time.</p>
        : <p className="muted">Only the Super Admin can deactivate or remove a student. If a student has left the college, please ask the Super Admin — his history is never deleted by teachers.</p>}
      <div className="row no-print" style={{ alignItems: 'end', marginBottom: 10 }}>
        <div><label>Search students</label>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name, roll, phone…" /></div>
        <div><label>Department</label>
          <select value={fDept} onChange={(e) => setFDept(e.target.value)}>
            <option value="">All Departments</option>
            {deptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select></div>
        <div><label>Status</label>
          <select value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select></div>
      </div>
      <div className="tbl-wrap">
      <table><thead><tr><th>Student</th><th>College Roll</th><th>GC Roll</th><th>Department</th><th>Program</th><th>Semester</th><th>Session</th><th>Shift</th><th>Group</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>{shownStudents.map((s) => (
          <tr key={s.id} style={s.active === false ? { opacity: 0.65 } : {}}>
            <td><StudentAvatar student={s} /><b>{s.name}</b><br /><span className="muted">{formatPkPhone(s.phone)}</span></td>
            <td>{s.collegeRoll}</td><td>{s.gcRoll || '—'}</td><td title={s.department}>{departmentShort(s.department)}</td><td>{s.program || DEFAULT_PROGRAM}</td><td>{s.semester || '7th'}</td><td>{s.session}</td><td>{s.shift}</td><td>{s.groupName || '—'}</td>
            <td>{s.active === false ? <span className="chip absent">Inactive</span> : <span className="chip present">Active</span>}</td>
            <td><span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {s.active !== false && <ResetCodeButton student={s} />}
              <button type="button" className="btn small" onClick={() => setEditing(editing && editing.id === s.id ? null : s)}>Edit</button>
              <button type="button" className="btn small red" onClick={() => { setDeleting(s); setDeleteReason(''); setDeleteConfirmName(''); }}>Delete</button>
              {isAdmin && (s.active === false
                ? <button type="button" className="btn small green" onClick={() => setStudentActive(s, true)}>Reactivate</button>
                : <button type="button" className="btn small red" onClick={() => setStudentActive(s, false)}>Deactivate</button>)}
            </span></td>
          </tr>))}
        </tbody></table>
      </div>
      <PaginationControls page={stuPage} totalPages={Math.max(1, Math.ceil((stuTotal != null ? stuTotal : shownStudents.length) / stuPageSize))}
        total={stuTotal != null ? stuTotal : shownStudents.length}
        pageSize={stuPageSize} onPage={setStuPage} onPageSize={setStuPageSize} label="students"
        sort={stuSort} order={stuOrder} onSort={(sv, ov) => { setStuSort(sv); setStuOrder(ov); }}
        sortOptions={[
          { value: 'name', order: 'asc', label: 'Name A–Z' },
          { value: 'name', order: 'desc', label: 'Name Z–A' },
          { value: 'collegeRoll', order: 'asc', label: 'College Roll' },
          { value: 'department', order: 'asc', label: 'Department A–Z' },
          { value: 'semester', order: 'asc', label: 'Semester' },
        ]} />
      {data.students.length === 0 && <p className="muted">No students registered yet.</p>}
      {data.students.length > 0 && shownStudents.length === 0 && <p className="muted">No students match that search.</p>}
      {deleting && (
        <Modal title={isSuperAdmin ? 'Delete this student?' : 'Request delete approval?'} onClose={() => setDeleting(null)}>
            <p><b>{deleting.name}</b> (College Roll {deleting.collegeRoll})</p>
            <p className="muted">{isSuperAdmin
              ? 'This is only for a student registered by mistake. If the student has attendance history, deletion is blocked — use Deactivate instead.'
              : 'The delete request will go to the Super Admin. The student is deleted only after approval, and a student with attendance history cannot be deleted.'}</p>
            {isSuperAdmin && (
              <div><label>Type the student's exact name to confirm</label>
                <input value={deleteConfirmName} onChange={(e) => setDeleteConfirmName(e.target.value)} placeholder={deleting.name} /></div>
            )}
            {!isSuperAdmin && (
              <div><label>Reason (optional)</label>
                <input value={deleteReason} onChange={(e) => setDeleteReason(e.target.value)} placeholder="e.g. Registered twice by mistake" /></div>
            )}
            <div className="row mt-3.5">
              <button type="button" className="btn red" disabled={isSuperAdmin && deleteConfirmName.trim().toLowerCase() !== deleting.name.trim().toLowerCase()} onClick={confirmDelete}>{isSuperAdmin ? 'Yes, Delete' : 'Send Request'}</button>
              <button type="button" className="btn ghost" onClick={() => setDeleting(null)}>Cancel</button>
            </div>
        </Modal>
      )}
    </div>
  );
}

/* -------------------- Phase 6: promote a whole class -------------------- */
/* Owner item: when a class finishes a semester, promote EVERY active
   student of the class to the next semester in one action. Only the
   students' current semester changes — attendance history and totals
   never move, and semester reports keep reading the semester from the
   lecture itself. A teacher sees only his assigned scopes here; the
   server enforces the same boundary. */
export function PromoteClassPanel({ data, refresh, isAdmin = false, teacher = null }) {
  const lists = academicLists(data);
  const assignments = (!isAdmin && teacher && Array.isArray(teacher.assignments)) ? teacher.assignments : null;
  const deptOptions = assignments ? [...new Set(assignments.map((a) => a.department).filter(Boolean))] : lists.departments;
  const sessionOptions = assignments ? [...new Set(assignments.map((a) => a.session).filter(Boolean))] : lists.sessions;
  const shiftOptions = assignments ? [...new Set(assignments.map((a) => a.shift).filter(Boolean))] : lists.shifts;
  const [sel, setSel] = useState({ department: '', programme: '', session: '', shift: '', fromSemester: '' });
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const set = (k, v) => { setPreview(null); setSel((s) => ({ ...s, [k]: v })); };
  const onDept = (v) => {
    const progs = programmesForDepartment(data, v);
    setSel((s) => ({ ...s, department: v, programme: progs.includes(s.programme) ? s.programme : '', fromSemester: '' }));
  };
  const onProg = (v) => setSel((s) => ({ ...s, programme: v, fromSemester: '' }));
  const programmeOptions = programmesForDepartment(data, sel.department);
  const semesterOptions = semestersForProgramme(lists.semesters, sel.programme);
  const ready = sel.department && sel.programme && sel.session && sel.shift && sel.fromSemester;
  const fromIdx = SEMESTER_VALUES.indexOf(sel.fromSemester);
  const max = semesterMaxForProgramme(sel.programme);
  const isFinal = fromIdx >= 0 && fromIdx + 1 >= max;
  const toSemester = ready && !isFinal ? SEMESTER_VALUES[fromIdx + 1] : '';
  const count = ready ? data.students.filter((s) => s.active !== false && s.department === sel.department && s.program === sel.programme && s.session === sel.session && s.shift === sel.shift && (s.semester || '7th') === sel.fromSemester).length : 0;
  const nextSubjects = toSemester ? (data.subjects || []).filter((s) => (s.programme || '') === sel.programme && (s.semester || '') === toSemester) : [];

  async function loadPreview() {
    setMsg(''); setErr(''); setBusy(true);
    try { setPreview(await api.post('/api/classes/promote-semester/preview', sel)); }
    catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function promote() {
    if (!ready || isFinal) return;
    if (!await askConfirm(`Promote this class to the next semester?\n\n${sel.department} / ${sel.programme} / ${sel.session} / ${sel.shift}\n${sel.fromSemester} → ${toSemester}\n${count} active student(s) will move to the ${toSemester} semester.\n\nAttendance history, lectures and percentages are NOT changed.`)) return;
    setMsg(''); setErr(''); setBusy(true);
    try {
      const r = await api.post('/api/classes/promote-semester', sel);
      setMsg(`Class promoted: ${r.promotedCount} student(s) moved from ${r.fromSemester} to ${r.toSemester} semester. The ${r.toSemester} semester subjects now apply to this class.`);
      if (refresh) refresh();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  if (assignments && assignments.length === 0) {
    return (
      <div style={{ borderTop: '1px dashed var(--line, #dde3ec)', marginTop: 22, paddingTop: 14 }}>
        <h3>Promote Class to Next Semester</h3>
        <p className="muted">No classes are assigned to you yet — the Super Admin assigns classes before you can promote them.</p>
      </div>
    );
  }
  return (
    <div style={{ borderTop: '1px dashed var(--line, #dde3ec)', marginTop: 22, paddingTop: 14 }}>
      <h3>Promote Class to Next Semester</h3>
      <p className="muted">When a class completes its semester, promote the whole class at once — every active student moves to the next semester and that semester's subjects apply. Attendance history is never changed by a promotion.</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <div className="row">
        <div><label>Department</label>
          <select value={sel.department} onChange={(e) => onDept(e.target.value)}>
            <option value="">Select…</option>{deptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select></div>
        <div><label>Programme</label>
          <select value={sel.programme} onChange={(e) => onProg(e.target.value)}>
            <option value="">Select…</option>{programmeOptions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select></div>
        <div><label>Session</label>
          <select value={sel.session} onChange={(e) => set('session', e.target.value)}>
            <option value="">Select…</option>{sessionOptions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select></div>
        <div><label>Shift</label>
          <select value={sel.shift} onChange={(e) => set('shift', e.target.value)}>
            <option value="">Select…</option>{shiftOptions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select></div>
        <div><label>Current Semester</label>
          <select value={sel.fromSemester} onChange={(e) => set('fromSemester', e.target.value)}>
            <option value="">Select…</option>{semesterOptions.map((d) => <option key={d} value={d}>{d} Semester</option>)}
          </select></div>
      </div>
      {ready && (
        <div style={{ marginTop: 10 }}>
          {isFinal ? (
            <p className="muted"><b>{sel.fromSemester}</b> is the final semester of {sel.programme} — this class cannot be promoted further.</p>
          ) : (
            <>
              <p style={{ margin: '4px 0' }}><b>{count}</b> active student(s) in this class are in the <b>{sel.fromSemester}</b> semester → they will move to <b>{toSemester}</b>.</p>
              <p className="muted" style={{ margin: '4px 0' }}>
                {toSemester} semester subjects for {sel.programme}: {nextSubjects.length
                  ? nextSubjects.map((s) => s.name).join(', ')
                  : `none recorded yet — add them under Academic Structure / Register (subjects with programme ${sel.programme} and semester ${toSemester}).`}
              </p>
              {!preview && <button type="button" className="btn" onClick={loadPreview} disabled={busy || count === 0}>{busy ? 'Checking…' : 'Preview Promotion'}</button>}
              {preview && (
                <div style={{ margin: '8px 0' }}>
                  <p style={{ margin: '4px 0' }}><b>{preview.eligibleCount}</b> eligible student(s): {preview.students.map((st) => `${st.name} (${st.collegeRoll})`).join(', ') || 'none'}.</p>
                  {preview.ineligible.length > 0 && <p className="muted" style={{ margin: '4px 0' }}>Not promoted: {preview.ineligible.map((x) => `${x.name ? `${x.name} (${x.collegeRoll}) — ` : ''}${x.reason}`).join(' ')}</p>}
                  <button type="button" className="btn amber" onClick={promote} disabled={busy || preview.eligibleCount === 0}>{busy ? 'Promoting…' : `Confirm — Promote ${preview.eligibleCount} student(s) to ${toSemester} Semester`}</button>
                </div>
              )}
              {count === 0 && <span className="muted" style={{ marginLeft: 8 }}>No active students match this class + semester.</span>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ QR Cards ------------------------------- */
export function QrCards({ data, refresh, teacher = null }) {
  /* Phase 2 toggle: card reissue can be switched off per teacher. */
  const canReissue = !teacher || !teacher.permissions || teacher.permissions.canReissueCards !== false;
  /* Phase 3: card-status changes + full card history are Admin/HOD
     only (this component renders without `teacher` in the Admin
     portal). Teachers see the current status and keep reissue. */
  const isAdmin = !teacher;
  /* Bulk teacher data no longer carries QR payloads — a teacher
     reveals ONE card at a time via the audit-logged card-print
     route. Admin data still carries payloads. */
  const [revealed, setRevealed] = useState({});
  async function revealCard(s) {
    setMsg(''); setErr('');
    try {
      const r = await api.get(`/api/students/${s.id}/card-print`);
      setRevealed((m) => ({ ...m, [s.id]: r.student }));
    } catch (ex) { setErr(ex.message); }
  }
  const [history, setHistory] = useState(null);
  const [historyFor, setHistoryFor] = useState(null);
  const [f, setF] = useState({ department: '', shift: '', program: '', session: '', semester: '' });
  const [pdfBusy, setPdfBusy] = useState(false);
  const deptOptions = [...new Set([...academicLists(data).departments, ...data.students.map((x) => x.department)])];
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const list = data.students.filter((s) => (!f.department || s.department === f.department) && (!f.shift || s.shift === f.shift)
    && (!f.program || s.program === f.program) && (!f.session || s.session === f.session)
    && (!f.semester || String(s.semester ?? '') === String(f.semester)));
  /* Owner 2026-12-15: HOD/Admin download print-ready ID cards PDF —
     bulk for the current filter, or a single card. Audit-logged. */
  async function downloadCardsPdf(single) {
    setMsg(''); setErr(''); setPdfBusy(true);
    try {
      const p = new URLSearchParams();
      if (single) p.set('ids', single.id);
      else Object.entries(f).forEach(([k, v]) => { if (v) p.set(k, v); });
      const { blob, filename } = await api.download(`/api/students/cards/pdf?${p.toString()}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename || 'RollSync-ID-Cards.pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setMsg(single ? `ID card PDF downloaded for ${single.name}.` : `ID cards PDF downloaded — ${list.length} card(s), 8 per A4 page. Print and cut on the dashed guides.`);
    } catch (ex) { setErr(ex.message); } finally { setPdfBusy(false); }
  }

  /* Reissue = regenerate the same card for a lost/damaged one. The QR still
     carries only the College Roll No.; the reissue is audit-logged. */
  async function reissue(s) {
    /* Phase 7 (G-20): the reissue reason is collected and stored with
       the audit entry, instead of an auto-generated text. Cancel on
       the prompt aborts the reissue. */
    const reason = await askPrompt(`Reissue the QR ID card for "${s.name}" (College Roll ${s.collegeRoll})?\n\nUse this when the student's card is lost or damaged. The new card gets a new QR code — the old card and any shared screenshots will stop scanning.\n\nReason (optional):`, '');
    if (reason === null) return;
    setMsg(''); setErr('');
    try {
      const r = await api.post(`/api/students/${s.id}/reissue-card`, { reason: reason.trim() });
      setMsg(`Card reissued for ${s.name} — card version ${r.cardVersion} (${r.cardIssuanceId}), status Active. The previous version is marked Reissued in the card history. The student can print the fresh card from his portal.`);
      if (refresh) refresh();
    } catch (ex) { setErr(ex.message); }
  }

  async function setCardStatus(s, status) {
    const verb = status === 'Active' ? 'Reactivate' : status === 'Lost' ? 'Mark as Lost' : 'Deactivate';
    const reason = await askPrompt(`${verb} the QR ID card for "${s.name}" (College Roll ${s.collegeRoll}, card v${s.cardVersion || 1}${s.cardIssuanceId ? `, ${s.cardIssuanceId}` : ''})?\n\n${status === 'Active' ? 'The card will scan normally again.' : 'Scans of this card will be refused until it is reactivated or reissued.'}\n\nReason (optional):`, '');
    if (reason === null) return;
    setMsg(''); setErr('');
    try {
      const r = await api.post(`/api/students/${s.id}/card-status`, { status, reason: reason.trim() });
      setMsg(`Card for ${s.name} is now ${r.card.status} (version ${r.card.version}, ${r.card.issuanceId}).`);
      if (historyFor === s.id) loadHistory(s);
      if (refresh) refresh();
    } catch (ex) { setErr(ex.message); }
  }

  async function loadHistory(s) {
    setMsg(''); setErr('');
    try {
      const r = await api.get(`/api/students/${s.id}/card`);
      setHistoryFor(s.id); setHistory(r);
    } catch (ex) { setErr(ex.message); }
  }

  const cardChip = (s) => {
    const st = s.cardStatus || 'Active';
    const cls = st === 'Active' ? 'present' : st === 'Lost' ? 'leave' : 'absent';
    return <span className={`chip ${cls}`}>Card {st}</span>;
  };

  return (
    <div className="card">
      <h3>QR ID Cards <HelpButton guide="cards" /></h3>
      <div className="row no-print">
        <div><label>Department</label>
          <select value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })}>
            <option value="">All</option>{deptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select></div>
        <div><label>Shift</label>
          <select value={f.shift} onChange={(e) => setF({ ...f, shift: e.target.value })}>
            <option value="">All</option>{academicLists(data).shifts.map((s) => <option key={s} value={s}>{s}</option>)}
          </select></div>
        <div><label>Programme</label>
          <select value={f.program} onChange={(e) => setF({ ...f, program: e.target.value })}>
            <option value="">All</option>{[...new Set(data.students.map((x) => x.program).filter(Boolean))].map((s) => <option key={s} value={s}>{s}</option>)}
          </select></div>
        <div><label>Session</label>
          <select value={f.session} onChange={(e) => setF({ ...f, session: e.target.value })}>
            <option value="">All</option>{academicLists(data).sessions.map((s) => <option key={s} value={s}>{s}</option>)}
          </select></div>
        <div><label>Semester</label>
          <select value={f.semester} onChange={(e) => setF({ ...f, semester: e.target.value })}>
            <option value="">All</option>{academicLists(data).semesters.map((s) => <option key={s} value={s}>{s}</option>)}
          </select></div>
      </div>
      {isAdmin && (
        <div className="no-print" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 }}>
          <button type="button" className="btn amber" disabled={pdfBusy || list.length === 0} onClick={() => downloadCardsPdf(null)}>
            {pdfBusy ? 'Preparing PDF…' : `Download ID Cards PDF (${list.length} student${list.length === 1 ? '' : 's'})`}
          </button>
          <span className="muted">Print-ready A4 — 8 cards per page with cut guides, photo and secret QR on each card. Set the filters above for one class/semester, or leave All for every student.</span>
        </div>
      )}
      <p className="muted" style={{ marginTop: 8 }}>Admin/HOD can download the print-ready cards PDF above; each student can also print his own card from the Student Portal. Each QR code carries the College Roll No. with a secret card code. A Lost or Deactivated card is refused when scanned; reissuing creates a new version with a new secret code, so the old card and any shared screenshots stop working. Old cards printed before this update must be reprinted from the Student Portal.</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <div className="cards-grid" style={{ marginTop: 14 }}>
        {list.map((s) => (
          <div key={s.id}>
            <QrCard student={revealed[s.id] || s} />
            <div className="no-print" style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              {cardChip(s)}
              <span className="muted">v{s.cardVersion || 1}{s.cardIssuanceId ? ` · ${s.cardIssuanceId}` : ''}</span>
              {s.active === false && <span className="chip absent">Inactive — will not scan</span>}
              {!isAdmin && !revealed[s.id] && <button type="button" className="btn small ghost" onClick={() => revealCard(s)}>Show QR Card</button>}
              {isAdmin && <button type="button" className="btn small ghost" disabled={pdfBusy} onClick={() => downloadCardsPdf(s)}>Download Card PDF</button>}
              {canReissue && <button type="button" className="btn small ghost" onClick={() => reissue(s)}>Reissue Card</button>}
              {isAdmin && (s.cardStatus || 'Active') !== 'Lost' && <button type="button" className="btn small ghost" onClick={() => setCardStatus(s, 'Lost')}>Mark Lost</button>}
              {isAdmin && (s.cardStatus || 'Active') !== 'Deactivated' && <button type="button" className="btn small ghost" onClick={() => setCardStatus(s, 'Deactivated')}>Deactivate Card</button>}
              {isAdmin && (s.cardStatus || 'Active') !== 'Active' && <button type="button" className="btn small ghost" onClick={() => setCardStatus(s, 'Active')}>Reactivate Card</button>}
              {isAdmin && <button type="button" className="btn small ghost" onClick={() => (historyFor === s.id ? (setHistoryFor(null), setHistory(null)) : loadHistory(s))}>{historyFor === s.id ? 'Hide History' : 'Card History'}</button>}
            </div>
            {isAdmin && historyFor === s.id && history && (
              <div className="no-print" style={{ marginTop: 8, fontSize: 13 }}>
                <b>Card history — {history.studentName} (College Roll {history.collegeRoll})</b>
                <div className="muted">Current: {history.card.status} · version {history.card.version} · {history.card.issuanceId}</div>
                {(history.issuances || []).map((i, ix) => (
                  <div key={`i${ix}`} style={{ marginTop: 4 }}>
                    <span className={`chip ${i.status === 'Active' ? 'present' : i.status === 'Lost' ? 'leave' : i.status === 'Reissued' ? 'none' : 'absent'}`}>{i.status}</span>{' '}
                    v{i.version}{i.issuanceId ? ` · ${i.issuanceId}` : ' · issuance ID not recorded'} · {i.kind === 'reissue' ? 'Reissued' : 'Issued'}
                    {i.at ? ` ${new Date(i.at).toLocaleString()}` : ' (date not recorded)'}
                    {i.byName ? ` by ${i.byName}` : ''}{i.reason ? ` — ${i.reason}` : ''}
                  </div>
                ))}
                {(history.events || []).map((e, ix) => (
                  <div key={`e${ix}`} style={{ marginTop: 4 }}>
                    <span className={`chip ${e.status === 'Active' ? 'present' : e.status === 'Lost' ? 'leave' : 'absent'}`}>{e.status}</span>{' '}
                    status set {e.at ? new Date(e.at).toLocaleString() : ''}{e.byName ? ` by ${e.byName}` : ''}{e.reason ? ` — ${e.reason}` : ''}
                  </div>
                ))}
                {(history.issuances || []).length === 0 && (history.events || []).length === 0 && <div className="muted">No card events recorded yet.</div>}
              </div>
            )}
          </div>
        ))}
        {list.length === 0 && <p className="muted">No students in this filter.</p>}
      </div>
    </div>
  );
}

/* ------------------------------- Scanner ------------------------------- */
export function Scanner({ data, teacher }) {
  const [scope, setScope] = useState({ department: teacher.department || '', session: '', shift: teacher.shift || '', subject: '' });
  const [roster, setRoster] = useState([]);
  /* Phase 4: the lecture behind this roster (null = no lecture yet —
     the first mark creates an ad-hoc "instant" lecture, already Open).
     Its lifecycle status gates every marking control below; the server
     enforces the same rules. */
  const [lecture, setLecture] = useState(null);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');
  const [camOn, setCamOn] = useState(false);
  const [openRadiusM, setOpenRadiusM] = useState(10);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const busyRef = useRef(false);

  const ready = scope.department && scope.session && scope.shift && scope.subject;
  const lecStatus = lecture ? (lecture.status || 'Closed') : null;
  const markingOpen = !lecture || lecStatus === 'Open';
  const lectureId = lecture ? lecture.id : undefined;

  async function loadRoster() {
    if (!ready) return;
    const r = await api.post('/api/lectures/roster', { ...scope, teacherId: teacher.teacherId, date: today() });
    setRoster(r.roster);
    setLecture(r.lecture || null);
  }
  useEffect(() => { loadRoster().catch(() => {}); }, [scope.department, scope.session, scope.shift, scope.subject]);

  async function openLecture() {
    if (!lecture) return;
    try {
      const { captureForegroundLocationDetailed } = await import('./DigitalAttendance.jsx');
      const locResult = await captureForegroundLocationDetailed();
      const teacherLocation = locResult.fix;
      const r = await api.post(`/api/lectures/${lecture.id}/open`, { teacherLocation, radiusM: openRadiusM });
      setErr('');
      const aa = r.automaticAttendance || {};
      const sess = aa.session || {};
      setStatus(aa.geofenceConfigured
        ? `✔ Lecture opened — marking is live for ${lecture.subject}. Centre accuracy ${sess.centreAccuracyM != null ? `${sess.centreAccuracyM} m` : 'recorded'}${sess.centreAccuracyWarning ? ` — ${sess.centreAccuracyWarning}` : ''} Students notified to tap Check In within the ${sess.radiusM || openRadiusM} m radius plus capped indoor allowance.`
        : `✔ Lecture opened — marking is live for ${lecture.subject}. Fallback only — Dynamic QR / manual marking (GPS centre Pending). ${locResult.state !== 'ok' ? locResult.message : (aa.warning || '')}`);
    } catch (ex) { setErr(ex.message); }
    loadRoster();
  }

  async function closeLecture() {
    if (!lecture) return;
    const unmarked = roster.filter((s) => !s.status && s.active !== false).length;
    try {
      if (unmarked > 0) {
        if (!await askConfirm(`Close this lecture?\n\n${unmarked} student(s) are not marked yet. They will be marked ABSENT as part of this close.\n\nAfter closing, you can reopen it today until 11:59 PM; after that only an Attendance Correction Request (Admin/HOD approval) is possible.\n\nContinue?`)) return;
        await api.post(`/api/lectures/${lecture.id}/close`, { markRemainingAbsent: true });
        setStatus(`✔ Lecture closed — ${unmarked} unmarked student(s) marked Absent.`);
      } else {
        if (!await askConfirm(`Close this lecture?\n\nAfter closing, you can reopen it today until 11:59 PM; after that only an Attendance Correction Request (Admin/HOD approval) is possible.\n\nContinue?`)) return;
        await api.post(`/api/lectures/${lecture.id}/close`, {});
        setStatus('✔ Lecture closed.');
      }
      setErr('');
    } catch (ex) { setErr(ex.message); }
    loadRoster();
  }

  async function mark(student, st) {
    // Changing a status that is already marked is a correction: the server
    // requires a reason and writes it to the audit log.
    let reason = '';
    if (student.status && student.status !== st) {
      reason = await askPrompt(`Change ${student.name}'s attendance from ${student.status} to ${st}?\n\nA reason is required — it is saved in the audit log for the Super Admin.`, '') || '';
      if (!reason.trim()) { setErr('Correction cancelled — a reason is required to change marked attendance.'); return; }
    }
    try {
      const r = await api.post('/api/attendance/mark', { ...scope, teacherId: teacher.teacherId, date: today(), lectureId, studentId: student.id, status: st, reason });
      setErr('');
      setStatus(r.alreadyMarked
        ? `ℹ ${r.studentName} — already marked ${st} for this lecture (no change).`
        : `✔ ${r.studentName} — ${st} (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`);
      if (navigator.vibrate) navigator.vibrate(120);
    } catch (ex) { setErr(ex.message); }
    loadRoster();
  }

  /* Versioned QR: the server validates roll + card version + secret
     token. Old/tampered/Lost/Deactivated cards are rejected; a second
     scan in the same lecture → "Already marked present". */
  async function handleScanText(text) {
    const roll = String(text || '').trim();
    if (!roll) return;
    /* Phase 4: a scan is a mark — while this lecture is not Open the
       server would refuse it anyway; say so once instead of per scan. */
    if (lecture && lecStatus !== 'Open') {
      setStatus('');
      setErr(lecStatus === 'Scheduled'
        ? 'Lecture is not open — open the lecture before scanning.'
        : lecStatus === 'Closed' ? 'Lecture closed — scanning is locked.' : 'Lecture cancelled — scanning is locked.');
      return;
    }
    try {
      const r = await api.post('/api/attendance/scan', { ...scope, teacherId: teacher.teacherId, date: today(), lectureId, roll });
      setErr('');
      if (r.alreadyMarked) {
        setStatus(`ℹ ${r.studentName} — Already marked present for this lecture.`);
      } else {
        setStatus(`✔ ${r.studentName} — Present (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`);
        if (navigator.vibrate) navigator.vibrate(120);
      }
    } catch (ex) {
      setStatus('');
      setErr(ex.message);
    }
    loadRoster();
  }

  async function startCamera() {
    setErr('');
    try {
      const jsQR = await loadJsQR();
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setCamOn(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play();
          const canvas = document.createElement('canvas');
          const tick = () => {
            const v = videoRef.current;
            if (v && v.readyState === v.HAVE_ENOUGH_DATA && !busyRef.current) {
              canvas.width = v.videoWidth; canvas.height = v.videoHeight;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(v, 0, 0);
              const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const code = jsQR(img.data, img.width, img.height);
              if (code && code.data) { busyRef.current = true; handleScanText(code.data); setTimeout(() => { busyRef.current = false; }, 1500); }
            }
            rafRef.current = requestAnimationFrame(tick);
          };
          tick();
        }
      }, 100);
    } catch (e) {
      setErr('Camera not available here (needs HTTPS / Chrome with camera permission). Use Photo Scan or the roster below.');
    }
  }
  function stopCamera() {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    setCamOn(false);
  }
  useEffect(() => () => stopCamera(), []);

  function photoScan(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = async () => {
      const jsQR = await loadJsQR();
      const canvas = document.createElement('canvas');
      canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(d.data, d.width, d.height);
      if (code && code.data) { setErr(''); handleScanText(code.data); }
      else setErr('No QR code found in that photo — try a clearer photo.');
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(file);
    e.target.value = '';
  }

  async function markAllAbsent() {
    const unmarked = roster.filter((s) => !s.status && s.active !== false).length;
    if (unmarked === 0) { setStatus('No unmarked students left in this lecture — nothing to mark absent.'); return; }
    // A deliberate bulk action — it always needs an explicit confirmation
    // first. It never touches students who are already marked, and
    // deactivated students are never marked. (Phase 4: this no longer
    // closes the lecture — use Close Lecture for that.)
    if (!await askConfirm(`Mark All Unmarked Absent?\n\n${unmarked} unmarked student(s) will be marked ABSENT for this lecture (${scope.subject}). Students already marked keep their status. The lecture stays open.\n\nContinue?`)) return;
    try {
      await api.post('/api/attendance/mark-all-absent', { ...scope, teacherId: teacher.teacherId, date: today(), lectureId });
      setStatus(`All unmarked students marked Absent for this lecture (${unmarked}). The lecture is still open.`);
      setErr('');
    } catch (ex) { setErr(ex.message); }
    loadRoster();
  }

  const presentCount = roster.filter((s) => s.status === 'Present').length;
  const lateCount = roster.filter((s) => s.status === 'Late').length;
  return (
    <div className="card">
      <h3>Scanner Console — {teacher.name} ({teacher.teacherId}) <HelpButton guide="attendance" /></h3>
      <p className="muted">Select the lecture you are taking: Department + Session + Shift + Subject. Only that class's students can be marked.</p>
      <ScopeFilters data={data} scope={scope} setScope={setScope} includeSubject />
      {!ready && <div className="error" style={{ marginTop: 10 }}>Select Department, Session, Shift and Subject to open the roster.</div>}
      {err && <div className="error">{err}</div>}
      {status && <div className="success">{status}</div>}
      {ready && (
        <>
          {lecture && (
            <div style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span className={`chip ${lecStatus === 'Open' ? 'present' : lecStatus === 'Cancelled' ? 'absent' : lecStatus === 'Closed' ? 'late' : 'none'}`}>Lecture: {lecStatus}</span>
              {lecture.startTime && <span className="muted">{lecture.startTime}–{lecture.endTime}{lecture.room ? ` · Room ${lecture.room}` : ''}{lecture.timetableId ? ' · from Timetable' : ''}</span>}
              {lecStatus === 'Scheduled' && (
                <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <select aria-label="Attendance radius" value={openRadiusM} onChange={(e) => setOpenRadiusM(Number(e.target.value))}>
                    <option value={10}>10 m Classroom</option>
                    <option value={20}>20 m Large room</option>
                    <option value={30}>30 m Hall</option>
                    <option value={50}>50 m Big hall</option>
                  </select>
                  <button className="btn small green" onClick={openLecture}>Open Lecture</button>
                </span>
              )}
              {lecStatus === 'Open' && <button className="btn small red" onClick={closeLecture}>Close Lecture</button>}
              {lecStatus === 'Scheduled' && <span className="muted">Open the lecture to start marking — marking is refused while it is Scheduled.</span>}
              {lecStatus === 'Closed' && <span className="muted">Marking is locked. You can reopen this lecture today until 11:59 PM; after that use an Attendance Correction Request for Admin/HOD approval.</span>}
              {lecStatus === 'Cancelled' && <span className="muted">This lecture was cancelled{lecture.cancelReason ? `: ${lecture.cancelReason}` : ''} — it does not count in attendance.</span>}
            </div>
          )}
          <div className="row" style={{ marginTop: 12 }}>
            {!camOn
              ? <button className="btn amber" disabled={!markingOpen} onClick={startCamera}>Scan with Camera</button>
              : <button className="btn red" onClick={stopCamera}>Stop Camera</button>}
            <label className="btn ghost" style={{ textAlign: 'center', margin: 0, ...(markingOpen ? {} : { opacity: 0.5, pointerEvents: 'none' }) }}>
              Photo Scan<input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={photoScan} />
            </label>
            <button className="btn ghost" disabled={!markingOpen} onClick={markAllAbsent}>Mark All Unmarked Absent</button>
          </div>
          {camOn && <div style={{ marginTop: 12 }}><video ref={videoRef} className="scan-video" muted playsInline /></div>}
          <h3 style={{ marginTop: 18 }}>Class Roster — {presentCount}/{roster.length} present{lateCount ? ` • ${lateCount} late` : ''}</h3>
          {roster.map((s) => (
            <div className="roster-item" key={s.id} style={s.active === false ? { opacity: 0.6 } : {}}>
              <div><b>{s.name}</b> <span className="muted">({s.collegeRoll})</span></div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                {s.active === false
                  ? <span className="chip absent">Inactive — cannot be marked</span>
                  : (<>
                    {s.status ? <span className={`chip ${s.status.toLowerCase()}`}>{s.status}</span> : <span className="chip none">Not marked</span>}
                    {/* Phase 4 gating: while Scheduled/Cancelled nothing can be
                        marked; while Closed only an existing mark can be
                        corrected (with a reason) — new marks are refused. */}
                    <button className="btn small green" disabled={lecture ? (lecStatus === 'Open' ? false : !(lecStatus === 'Closed' && s.status)) : false} onClick={() => mark(s, 'Present')}>Present</button>
                    <button className="btn small amber" disabled={lecture ? (lecStatus === 'Open' ? false : !(lecStatus === 'Closed' && s.status)) : false} onClick={() => mark(s, 'Late')}>Late</button>
                    <button className="btn small red" disabled={lecture ? (lecStatus === 'Open' ? false : !(lecStatus === 'Closed' && s.status)) : false} onClick={() => mark(s, 'Absent')}>Absent</button>
                  </>)}
              </div>
            </div>
          ))}
          {roster.length === 0 && <p className="muted">No students registered in this class yet.</p>}
        </>
      )}
    </div>
  );
}

/* -------------------------------- Leaves ------------------------------- */
/* Phase 5: the Super Admin's formal override — the ONLY way an
   already-made leave decision can change. A reason is mandatory;
   the server keeps the full decision history on the record and
   applies/reverses the attendance effects of the final decision. */
function LeaveOverrideForm({ leave, onDone }) {
  const target = leave.status === 'Approved' ? 'Rejected' : 'Approved';
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit() {
    setErr('');
    if (!reason.trim()) { setErr('A reason is required to override a decision.'); return; }
    if (!await askConfirm(`Change this leave from ${leave.status} to ${target}? The attendance effects will follow the new decision.`)) return;
    setBusy(true);
    try {
      await api.post(`/api/leaves/${leave.id}/override`, { status: target, reason: reason.trim() });
      setReason('');
      onDone();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  return (
    <div className="no-print" style={{ marginTop: 8, borderTop: '1px dashed var(--border)', paddingTop: 8 }}>
      {err && <div className="error">{err}</div>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div>
          <label>Override reason (required)</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this decision being changed?" />
        </div>
        <div style={{ flex: '0 0 auto' }}>
          <button className="btn small amber" onClick={submit} disabled={busy}>
            {busy ? 'Saving…' : `Override to ${target}`}
          </button>
        </div>
      </div>
    </div>
  );
}

/* The decision trail under a decided leave: the current decision
   (who, when, why) and every earlier decision it replaced. */
function LeaveDecisionTrail({ leave }) {
  const history = Array.isArray(leave.decisionHistory) ? leave.decisionHistory : [];
  if (leave.status === 'Pending' && history.length === 0) return null;
  return (
    <div className="muted" style={{ fontSize: 12.5, margin: '2px 0 14px' }}>
      {leave.status !== 'Pending' && (
        <div>
          <b>{leave.status}</b> by {leave.decidedBy || '—'}
          {leave.decidedAt ? ` • ${String(leave.decidedAt).slice(0, 16).replace('T', ' ')}` : ''}
          {leave.decisionReason ? ` • Reason: ${leave.decisionReason}` : ''}
        </div>
      )}
      {history.map((h, i) => (
        <div key={i}>Earlier: {h.decision} by {h.decidedBy || '—'}{h.at ? ` • ${String(h.at).slice(0, 16).replace('T', ' ')}` : ''}{h.reason ? ` • Reason: ${h.reason}` : ''}</div>
      ))}
    </div>
  );
}

export function Leaves({ approverName = '', isAdmin = false, data = null }) {
  const [leaves, setLeaves] = useState([]);
  /* Phase 7 (G-28): optional decision remarks, one shared input per
     application, sent as the decision's reason. */
  const [remarks, setRemarks] = useState({});
  const [decideErr, setDecideErr] = useState('');
  /* Phase 7 (C19a): server-backed filters — status / date range /
     student. The student filter passes studentId only when the typed
     roll number matches exactly one student in the loaded list;
     otherwise the loaded list is narrowed on the client. */
  const [fStatus, setFStatus] = useState('');
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');
  const [fStudent, setFStudent] = useState('');
  const matchedStudents = fStudent.trim() && data
    ? (data.students || []).filter((s) => String(s.collegeRoll) === fStudent.trim())
    : [];
  const studentIdParam = matchedStudents.length === 1 ? matchedStudents[0].id : '';
  const load = () => {
    const p = new URLSearchParams();
    if (fStatus) p.set('status', fStatus);
    if (fFrom) p.set('from', fFrom);
    if (fTo) p.set('to', fTo);
    if (studentIdParam) p.set('studentId', studentIdParam);
    const qs = p.toString();
    return api.get(`/api/leaves${qs ? `?${qs}` : ''}`).then((r) => setLeaves(r.leaves)).catch(() => {});
  };
  useEffect(() => { load(); }, [fStatus, fFrom, fTo, studentIdParam]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownLeaves = studentIdParam || !fStudent.trim() ? leaves : leaves.filter((l) => {
    const q = fStudent.trim().toLowerCase();
    return String(l.studentName || '').toLowerCase().includes(q) || String(l.collegeRoll || '').toLowerCase().includes(q);
  });
  async function decide(id, status) {
    // decidedBy is taken from the session token on the server.
    /* Phase 9A: rejection remarks are mandatory (server enforces too). */
    if (status === 'Rejected' && !(remarks[id] || '').trim()) {
      setDecideErr('Remarks are required when rejecting a leave application — tell the student why.');
      return;
    }
    setDecideErr('');
    try {
      await api.post(`/api/leaves/${id}/decision`, { status, reason: (remarks[id] || '').trim() });
      setRemarks((m) => ({ ...m, [id]: '' }));
      load();
    } catch (ex) { setDecideErr(ex.message); }
  }
  return (
    <div>
      <div className="card">
        <h3>Leave Applications <HelpButton guide="leaves" /></h3>
        <div className="row no-print" style={{ alignItems: 'end', marginBottom: 10 }}>
          <div><label>Status</label>
            <select value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
              <option value="">All</option>
              {['Pending', 'Approved', 'Rejected', 'Withdrawn'].map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          <div><label>From</label>
            <input type="date" value={fFrom} onChange={(e) => setFFrom(e.target.value)} /></div>
          <div><label>To</label>
            <input type="date" value={fTo} onChange={(e) => setFTo(e.target.value)} /></div>
          <div><label>Student (roll no. or name)</label>
            <input value={fStudent} onChange={(e) => setFStudent(e.target.value)} placeholder="e.g. 232838" /></div>
        </div>
        {decideErr && <div className="error">{decideErr}</div>}
        {shownLeaves.map((l) => (
          <div key={l.id}>
            <LeaveLetter
              leave={l}
              footerExtra={(
                <span className="no-print" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  {l.status === 'Pending' && (<>
                    <input value={remarks[l.id] || ''} onChange={(e) => setRemarks((m) => ({ ...m, [l.id]: e.target.value }))}
                      placeholder="Remarks (required to reject)" style={{ minWidth: 180 }} />
                    <button className="btn small green" onClick={() => decide(l.id, 'Approved')}>Approve</button>
                    <button className="btn small red" onClick={() => decide(l.id, 'Rejected')}>Reject</button>
                  </>)}
                  {/* "Send on WhatsApp": decided → decision text,
                      pending → plain contact text; opens the logged-in
                      staff member's own WhatsApp. Phone from the
                      student record, else the leave contact number. */}
                  <LeaveDocumentButton leave={l} />
                  <WhatsAppButton
                    phone={((data && data.students) || []).find((s) => s.id === l.studentId || String(s.collegeRoll) === String(l.collegeRoll))?.phone || l.contact}
                    message={leaveMessage({ studentName: l.studentName, status: l.status, fromDate: l.fromDate, toDate: l.toDate, sender: senderName() })} />
                </span>
              )}
            />
            <LeaveDecisionTrail leave={l} />
            {isAdmin && l.status !== 'Pending' && l.status !== 'Withdrawn' && <LeaveOverrideForm leave={l} onDone={load} />}
          </div>
        ))}
        {shownLeaves.length === 0 && <p className="muted">No leave applications.</p>}
      </div>
      <DisputesPanel />
    </div>
  );
}

/* Phase 5 (Spec 2 Part 6): student correction requests. The lecture's
   teacher (or the Super Admin) accepts — the requested status is
   applied through the normal correction mechanics — or rejects with
   remarks. The server enforces who may decide what. */
export function DisputesPanel() {
  const [disputes, setDisputes] = useState([]);
  const [remarks, setRemarks] = useState({});
  const [err, setErr] = useState('');
  const load = () => api.get('/api/disputes').then((r) => setDisputes(r.disputes || [])).catch(() => {});
  useEffect(() => { load(); }, []); // braces: never return the promise (React would treat it as the cleanup and crash on unmount)
  async function decide(d, decision) {
    setErr('');
    const rem = (remarks[d.id] || '').trim();
    if (decision === 'Rejected' && !rem) { setErr('Remarks are required when rejecting a request — tell the student why.'); return; }
    try {
      await api.post(`/api/disputes/${d.id}/decision`, { decision, remarks: rem });
      load();
    } catch (ex) { setErr(ex.message); }
  }
  if (disputes.length === 0) return null;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Attendance Correction Requests</h3>
      <p className="muted">Students who believe a record is wrong file these requests. Accepting applies the requested status (audit-logged, the student is notified); rejecting needs remarks.</p>
      {err && <div className="error">{err}</div>}
      {disputes.map((d) => (
        <div key={d.id} style={{ borderTop: '1px solid var(--border)', padding: '10px 0' }}>
          <div>
            <b>{d.studentName}</b> <span className="muted">({d.collegeRoll})</span> — {d.subject}, {d.date}:{' '}
            <b>{d.currentStatus}</b> → <b>{d.requestedStatus}</b>{' '}
            <span className={`chip ${d.status === 'Pending' ? 'leave' : d.status === 'Accepted' ? 'present' : 'absent'}`}>{d.status}</span>
          </div>
          <div className="muted" style={{ fontSize: 13 }}>Reason: {d.reason}</div>
          {d.status === 'Pending' ? (
            <div className="row no-print" style={{ alignItems: 'end', marginTop: 6 }}>
              <div>
                <label>Remarks (required to reject)</label>
                <input value={remarks[d.id] || ''} onChange={(e) => setRemarks((m) => ({ ...m, [d.id]: e.target.value }))} placeholder="Remarks for the student" />
              </div>
              <div style={{ flex: '0 0 auto' }}>
                <button className="btn small green" onClick={() => decide(d, 'Accepted')}>Accept &amp; Apply</button>{' '}
                <button className="btn small red" onClick={() => decide(d, 'Rejected')}>Reject</button>
              </div>
            </div>
          ) : (
            <div className="muted" style={{ fontSize: 12.5 }}>
              Decided by {d.decidedBy}{d.decisionRemarks ? ` • Remarks: ${d.decisionRemarks}` : ''}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/* --------------------------- Change Password ---------------------------- */
/* Password field with the same show/hide eye toggle as the login screen. */
function PasswordField({ label, value, onChange, placeholder }) {
  const [show, setShow] = useState(false);
  return (
    <div>
      <label>{label}</label>
      <div className="pw-wrap">
        <input type={show ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder || ''} autoComplete="off" />
        <button type="button" className="pw-toggle" onClick={() => setShow((s) => !s)} aria-label={show ? 'Hide password' : 'Show password'} title={show ? 'Hide password' : 'Show password'}>
          {show ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" /><line x1="1" y1="1" x2="23" y2="23" /></svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>
          )}
        </button>
      </div>
    </div>
  );
}

/* Self-service password change (Teacher + Super Admin). The server
   verifies the current password, stores the new one as a scrypt hash
   and signs out the user's other sessions — this session stays signed
   in. Used by the teacher's My Account tab and the admin Settings. */
/* Phase 2 security (DP-H): staff accounts (Admin/HOD/Teacher) need
   8+ characters with a letter and a number; students keep 6. The
   server enforces the same rule — this is the friendly pre-check. */
export function ChangePassword({ onChanged = null, staff = true, strong = false }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setMsg(''); setErr('');
    if ((staff || strong) && (next.length < 8 || !/[A-Za-z]/.test(next) || !/\d/.test(next))) {
      setErr('Password must be at least 8 characters long and include at least one letter and one number (e.g. College2026).');
      return;
    }
    if (!staff && !strong && next.length < 6) { setErr('New password must be at least 6 characters long.'); return; }
    if (next === current) { setErr('New password must be different from your current password.'); return; }
    if (next !== confirm) { setErr('New password and Confirm New Password do not match.'); return; }
    setBusy(true);
    try {
      await api.post('/api/auth/change-password', { currentPassword: current, newPassword: next });
      setMsg('Password updated — you stay signed in here; any other signed-in sessions were signed out.');
      setCurrent(''); setNext(''); setConfirm('');
      if (onChanged) onChanged();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Change Password</h3>
      <p className="muted">Choose a new password for your own account. You will need your current password. {staff
        ? 'Staff password: at least 8 characters, with at least one letter and one number (e.g. College2026).'
        : strong ? 'New password: at least 8 characters, with at least one letter and one number (e.g. College2026).'
        : 'The new password must be at least 6 characters.'}</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <form onSubmit={submit}>
        <div style={{ maxWidth: 420, display: 'grid', gap: 10 }}>
          <PasswordField label="Current Password" value={current} onChange={setCurrent} placeholder="Your current password" />
          <PasswordField label="New Password" value={next} onChange={setNext} placeholder={(staff || strong) ? 'At least 8 characters, letter + number' : 'At least 6 characters'} />
          <PasswordField label="Confirm New Password" value={confirm} onChange={setConfirm} placeholder="Type the new password again" />
        </div>
        <button className="btn amber" style={{ marginTop: 14 }} disabled={busy}>
          {busy ? 'Updating…' : 'Update Password'}
        </button>
      </form>
    </div>
  );
}

const TEACHER_PERMISSION_LABELS = {
  canRegisterStudents: 'Register students',
  canImportStudents: 'Import students (CSV)',
  canReissueCards: 'Reissue ID cards',
  canApproveLeaves: 'Approve / reject leaves',
  canViewReports: 'View reports & exports',
  canCreateLectures: 'Create lectures directly (ad-hoc marking)',
  canExportReports: 'Export Reports',
};

/* Phase 7 (G-24): the teacher's own assignments + permission toggles,
   read from his bootstrap teacher record — previously he could only
   learn his scope by hitting 403s. Read-only. */
export function MyAssignmentsCard({ teacher }) {
  const assignments = Array.isArray(teacher.assignments) ? teacher.assignments : [];
  const perms = teacher.permissions || {};
  /* Phase 10C: teaching assignments (offering-based) sit alongside the
     legacy checkbox scopes — both grant access (union). */
  const [teaching, setTeaching] = useState([]);
  useEffect(() => {
    api.get('/api/teaching-assignments/mine')
      .then((r) => setTeaching(r.assignments || []))
      .catch(() => setTeaching([]));
  }, []);
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>My Assignments &amp; Permissions</h3>
      <p className="muted">The classes the Super Admin has assigned to you, and what your account is allowed to do. Only the Super Admin can change these.</p>
      {assignments.length === 0 && teaching.length === 0 && <p className="muted">No classes are assigned to you yet.</p>}
      {teaching.length > 0 && (
        <div className="tbl-wrap" style={{ marginBottom: 12 }}>
          <table><thead><tr><th>Teaching assignment (subject)</th><th>Class</th><th>Period</th></tr></thead>
            <tbody>{teaching.map((a) => (
              <tr key={a.id}>
                <td><b>{a.subjectLabel}</b></td>
                <td title={a.department}>{departmentShort(a.department)} · {a.classLabel}</td>
                <td>{a.startDate || a.endDate ? `${a.startDate || '…'} → ${a.endDate || '…'}` : '—'}</td>
              </tr>
            ))}</tbody></table>
        </div>
      )}
      {assignments.length > 0 && (
        <div className="tbl-wrap">
          <table><thead><tr><th>Department</th><th>Session</th><th>Shift</th><th>Subjects</th></tr></thead>
            <tbody>{assignments.map((a, i) => (
              <tr key={i}>
                <td title={a.department}>{departmentShort(a.department)}</td><td>{a.session}</td><td>{a.shift}</td>
                <td>{Array.isArray(a.subjects) && a.subjects.length ? a.subjects.join(', ') : 'All subjects'}</td>
              </tr>
            ))}</tbody></table>
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {Object.entries(TEACHER_PERMISSION_LABELS).map(([key, label]) => {
          const on = perms[key] !== false;
          return (
            <span key={key} className={`chip ${on ? 'present' : 'none'}`}>{label}: {on ? 'Enabled' : 'Disabled'}</span>
          );
        })}
      </div>
    </div>
  );
}

/* Teacher's own account page: profile summary + change password. */
export function MyAccount({ teacher, onPasswordChanged = null, section = 'all' }) {
  const [email, setEmail] = useState(teacher.email || '');
  const [emailPassword, setEmailPassword] = useState('');
  const [eMsg, setEMsg] = useState('');
  const [eErr, setEErr] = useState('');
  const [eBusy, setEBusy] = useState(false);
  async function saveEmail(e) {
    e.preventDefault();
    setEMsg(''); setEErr(''); setEBusy(true);
    try {
      await api.put('/api/teacher/profile', { email: email.trim(), currentPassword: emailPassword });
      setEmailPassword('');
      setEMsg('Email address saved — password-reset OTP codes will be sent here.');
    } catch (ex) { setEErr(ex.message); }
    finally { setEBusy(false); }
  }
  return (
    <div>
      {(section === 'all' || section === 'details') && (
      <div className="card">
        <h3>My Details <HelpButton guide="account" /></h3>
        {!teacher.email && <div className="error">Please add your email address — it is required, and your password-reset OTP code is sent there if you forget your password.</div>}
        {eMsg && <div className="success">{eMsg}</div>}
        {eErr && <div className="error">{eErr}</div>}
        <table><tbody>
          <tr><td style={{ width: 180 }}><b>Name</b></td><td>{teacher.name}</td></tr>
          <tr><td><b>Teacher ID</b></td><td>{teacher.teacherId}</td></tr>
          <tr><td><b>Email</b></td><td>{teacher.email || 'Not added yet'}</td></tr>
          <tr><td><b>Department</b></td><td>{teacher.department}</td></tr>
          <tr><td><b>Designation</b></td><td>{teacher.designation || 'Teacher'}</td></tr>
          <tr><td><b>Shift</b></td><td>{teacher.shift}</td></tr>
        </tbody></table>
        <form onSubmit={saveEmail}>
          <div className="row" style={{ alignItems: 'end', marginTop: 10 }}>
            <div style={{ maxWidth: 320 }}>
              <label>Email Address</label>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="e.g. teacher@example.com" required />
            </div>
            <div style={{ maxWidth: 320 }}>
              <label>Current Password (to confirm email change)</label>
              <input type="password" value={emailPassword} onChange={(e) => setEmailPassword(e.target.value)} autoComplete="current-password" required={email.trim().toLowerCase() !== String(teacher.email || '').toLowerCase()} />
            </div>
            <div style={{ flex: '0 0 auto' }}>
              <button className="btn amber" disabled={eBusy}>{eBusy ? 'Saving…' : 'Save Email'}</button>
            </div>
          </div>
        </form>
      </div>
      )}
      {(section === 'all' || section === 'assignments') && <MyAssignmentsCard teacher={teacher} />}
      {(section === 'all' || section === 'password') && <ChangePassword onChanged={onPasswordChanged} />}
    </div>
  );
}

/* Phase 7 (G-06): My Subjects — the teacher's subjects grouped by
   class scope, from the bootstrap subjects + his assignments +
   GET /api/lectures/mine?all=1. Read-only. A subject is his when it
   appears in an assignment's subjects[] or its teacherId is him. */
export function MySubjects({ teacher, data }) {
  const [lectures, setLectures] = useState(null);
  const [teaching, setTeaching] = useState([]);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get('/api/lectures/mine?all=1').then((r) => setLectures(r.lectures || [])).catch((ex) => { setErr(ex.message); setLectures([]); });
    /* Phase 10C: offering-based teaching assignments also make a
       subject "mine", with its exact class (programme/semester/group). */
    api.get('/api/teaching-assignments/mine').then((r) => setTeaching(r.assignments || [])).catch(() => setTeaching([]));
  }, []);
  const subjects = data.subjects || [];
  const subjectByName = (name) => subjects.find((s) => s.name === name) || null;
  const teacherNameById = (id) => {
    const t = (data.teachers || []).find((x) => x.teacherId === id);
    return t ? t.name : id;
  };
  /* Groups: key = department|session|shift. From assignments first,
     then subjects assigned to him by teacherId that no assignment row
     already covers. */
  const groups = new Map();
  const addToGroup = (scope, subjName) => {
    const key = `${scope.department}|${scope.programme || ''}|${scope.session || ''}|${scope.semester || ''}|${scope.shift || ''}|${scope.groupName || ''}`;
    if (!groups.has(key)) groups.set(key, { ...scope, subjects: [] });
    const g = groups.get(key);
    if (!g.subjects.some((x) => x.name === subjName)) g.subjects.push(subjectByName(subjName) || { name: subjName });
  };
  (teacher.assignments || []).forEach((a) => {
    (a.subjects || []).forEach((name) => addToGroup(a, name));
  });
  teaching.forEach((a) => addToGroup(a, a.subjectName));
  subjects.filter((s) => s.teacherId === teacher.teacherId).forEach((s) => {
    const covered = [...groups.values()].some((g) => g.subjects.some((x) => x.name === s.name));
    if (!covered) addToGroup({ department: s.department || teacher.department || '', session: s.session || '', shift: teacher.shift || '' }, s.name);
  });
  const groupList = [...groups.values()];
  const hasAny = groupList.some((g) => g.subjects.length > 0);
  return (
    <div className="card">
      <h3>My Subjects <HelpButton guide="mySubjects" /></h3>
      <p className="muted">The subjects assigned to you, grouped by class. Lecture counts and recent lectures come from your own lectures.</p>
      {err && <div className="error">{err}</div>}
      {lectures === null && <p className="muted">Loading…</p>}
      {lectures !== null && !hasAny && <p className="muted">No subjects are assigned to you yet — the Admin/HOD allocates you subjects in the published timetable.</p>}
      {lectures !== null && groupList.map((g, gi) => (
        <div key={gi} style={{ borderTop: gi ? '1px dashed var(--line, #dde3ec)' : 'none', padding: '10px 0' }}>
          <b>{g.department}</b>{g.programme ? <span className="muted"> • {g.programme}</span> : null}{g.session ? <span className="muted"> • {g.session}</span> : null}{g.semester ? <span className="muted"> • {g.semester} Sem</span> : null}{g.shift ? <span className="muted"> • {g.shift}</span> : null}{g.groupName ? <span className="muted"> • Group {g.groupName}</span> : null}
          {g.subjects.map((s) => {
            const mine = (lectures || []).filter((l) => l.subject === s.name && l.teacherId === teacher.teacherId)
              .slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
            const state = !s.teacherId
              ? <span className="chip none">No teacher assigned on the subject record</span>
              : s.teacherId === teacher.teacherId
                ? <span className="chip present">Assigned to me</span>
                : <span className="chip warn">Assigned to {teacherNameById(s.teacherId)}</span>;
            return (
              <div key={s.name} style={{ margin: '8px 0 8px 12px' }}>
                <div><b>{s.name}</b> {state} <span className="muted">• {mine.length} lecture(s)</span></div>
                {mine.slice(0, 5).map((l) => (
                  <div key={l.id} className="muted" style={{ fontSize: 13, marginLeft: 12 }}>
                    {l.date} — {l.status}{l.startTime ? ` • ${l.startTime}–${l.endTime}` : ''}
                  </div>
                ))}
                {mine.length === 0 && <div className="muted" style={{ fontSize: 13, marginLeft: 12 }}>No lectures yet.</div>}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/* Phase 10F: My Classes — every class this teacher teaches, grouped
   by exact class scope: teaching assignments (subject + programme /
   semester / group) plus legacy checkbox scopes (labelled). Student
   counts come from the teacher-scoped bootstrap students. */
export function MyClasses({ teacher, data, preset = null }) {
  const [teaching, setTeaching] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get('/api/teaching-assignments/mine')
      .then((r) => setTeaching(r.assignments || []))
      .catch((ex) => { setErr(ex.message); setTeaching([]); });
  }, []);
  const [openClass, setOpenClass] = useState(null);
  const searchQ = String((preset && preset.search) || '').trim().toLowerCase();
  const students = data.students || [];
  const rosterOf = (scope) => students.filter((s) => s.active !== false
    && s.department === scope.department
    && (!scope.programme || s.program === scope.programme)
    && (!scope.session || s.session === scope.session)
    && (!scope.semester || s.semester === scope.semester)
    && (!scope.shift || s.shift === scope.shift)
    && (!scope.groupId || s.groupId === scope.groupId))
    .sort((a, b) => String(a.collegeRoll).localeCompare(String(b.collegeRoll), undefined, { numeric: true }));
  const countStudents = (scope) => students.filter((s) => s.active !== false
    && s.department === scope.department
    && (!scope.programme || s.program === scope.programme)
    && (!scope.session || s.session === scope.session)
    && (!scope.semester || s.semester === scope.semester)
    && (!scope.shift || s.shift === scope.shift)
    && (!scope.groupId || s.groupId === scope.groupId)).length;
  const classes = new Map();
  const addClass = (scope, subjectLabel, legacy) => {
    const key = [scope.department, scope.programme || '', scope.session || '', scope.semester || '', scope.shift || '', scope.groupId || ''].join('|');
    if (!classes.has(key)) classes.set(key, { ...scope, subjects: [], legacy: false });
    const c = classes.get(key);
    if (legacy) c.legacy = true;
    if (subjectLabel && !c.subjects.includes(subjectLabel)) c.subjects.push(subjectLabel);
  };
  (teaching || []).forEach((a) => addClass(a, a.subjectLabel, false));
  (teacher.assignments || []).forEach((a) => {
    const names = Array.isArray(a.subjects) && a.subjects.length ? a.subjects : ['All subjects'];
    names.forEach((n) => addClass(a, n, true));
  });
  const list = [...classes.values()].sort((a, b) =>
    String(a.department).localeCompare(String(b.department))
    || String(a.programme || '').localeCompare(String(b.programme || ''))
    || String(a.session || '').localeCompare(String(b.session || '')));
  return (
    <div>
    <DeviceApprovals />
    <Suspense fallback={<div className="card">Loading…</div>}><TeacherExamThresholds teacher={teacher} data={data} /></Suspense>
    <div className="card">
      <h3>My Classes <HelpButton guide="myClasses" /></h3>
      <p className="muted">Every class you teach — with its exact scope, subjects and student count.</p>
      {err && <div className="error">{err}</div>}
      {teaching === null && <p className="muted">Loading…</p>}
      {teaching !== null && list.length === 0 && (
        <p className="muted">No class is assigned yet — it will appear here once the Admin/HOD publishes a timetable with your lectures.</p>
      )}
      {list.map((c, i) => (
        <div key={i} style={{ borderTop: i ? '1px dashed var(--line, #dde3ec)' : 'none', padding: '10px 0' }}>
          <b>{c.department}</b>
          {c.programme ? <span className="muted"> • {c.programme}</span> : null}
          {c.session ? <span className="muted"> • {c.session}</span> : null}
          {c.semester ? <span className="muted"> • {c.semester} Sem</span> : null}
          {c.shift ? <span className="muted"> • {c.shift}</span> : null}
          {c.groupName ? <span className="muted"> • Group {c.groupName}</span> : null}
          {c.legacy && <span className="chip warn" style={{ marginLeft: 8 }}>Legacy scope</span>}
          <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
            {countStudents(c)} enrolled student(s) · Assigned subjects: {c.subjects.join(', ') || '—'}
          </div>
          <button type="button" className="btn small ghost" style={{ marginTop: 6 }}
            onClick={() => setOpenClass(openClass === i ? null : i)}>
            {openClass === i ? 'Hide Student Roster' : 'View Student Roster'}
          </button>
          {(openClass === i || searchQ) && (() => {
            const roster = rosterOf(c).filter((st) => !searchQ
              || st.name.toLowerCase().includes(searchQ) || String(st.collegeRoll).includes(searchQ));
            if (searchQ && roster.length === 0) return null;
            return (
              <div className="tbl-wrap" style={{ marginTop: 8 }}>
                <table><thead><tr><th>College Roll</th><th>Student Name</th><th>Semester</th><th>Shift</th></tr></thead>
                  <tbody>{roster.map((st) => (
                    <tr key={st.id}><td>{st.collegeRoll}</td><td>{st.name}</td><td>{st.semester || '—'}</td><td>{st.shift || '—'}</td></tr>
                  ))}</tbody></table>
                {roster.length === 0 && <p className="muted">No enrolled students in this class yet.</p>}
              </div>
            );
          })()}
        </div>
      ))}
    </div>
    </div>
  );
}

/* University platform: My Semesters — assignments grouped session →
   semester, plus workload summary and explicitly assigned
   responsibilities (coordinator/advisor scope from the backend). */
export function MySemesters({ teacher, data }) {
  const [teaching, setTeaching] = useState(null);
  const [workload, setWorkload] = useState(null);
  const [resp, setResp] = useState(null);
  useEffect(() => {
    api.get('/api/teaching-assignments/mine').then((r) => setTeaching(r.assignments || [])).catch(() => setTeaching([]));
    api.get(`/api/teachers/${teacher.teacherId}/workload`).then(setWorkload).catch(() => setWorkload(null));
    api.get('/api/teacher/responsibilities').then(setResp).catch(() => setResp(null));
  }, [teacher.teacherId]);
  const bySession = new Map();
  const add = (session, semester, label) => {
    const s = session || 'Current session';
    if (!bySession.has(s)) bySession.set(s, new Map());
    const sem = semester ? `${semester} Sem` : 'Semester not set';
    if (!bySession.get(s).has(sem)) bySession.get(s).set(sem, []);
    if (label && !bySession.get(s).get(sem).includes(label)) bySession.get(s).get(sem).push(label);
  };
  (teaching || []).forEach((a) => add(a.session, a.semester, a.subjectLabel || a.subjectName));
  (teacher.assignments || []).forEach((a) => (a.subjects || []).forEach((n) => add(a.session, a.semester, n)));
  const respList = (resp && resp.responsibilities) || [];
  return (
    <div>
      <div className="card">
        <h3>My Semesters</h3>
        <p className="muted">Your assigned subjects grouped by academic session and semester.</p>
        {teaching === null && <p className="muted">Loading…</p>}
        {teaching !== null && bySession.size === 0 && <p className="muted">No semester assignments yet.</p>}
        {[...bySession.entries()].map(([session, sems]) => (
          <div key={session} className="py-2">
            <b>Academic Session {session}</b>
            {[...sems.entries()].map(([sem, subs]) => (
              <div key={sem} className="my-1.5 ml-3">
                <b>{sem}:</b> <span className="muted">{subs.join(', ') || '—'}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {workload && (
        <div className="card">
          <h3>My Workload</h3>
          <p className="muted">
            {workload.subjectCount ?? 0} subject(s) · {workload.sectionCount ?? 0} section(s) ·
            {' '}{workload.weeklyLectures ?? 0} lecture(s)/week · Theory {workload.theoryHours ?? 0}h ·
            {' '}Practical {workload.practicalHours ?? 0}h
            {workload.conflictsCount ? ` · ${workload.conflictsCount} timetable conflict(s)` : ' · No timetable conflicts'}
          </p>
        </div>
      )}
      <div className="card">
        <h3>My Responsibilities</h3>
        {respList.length === 0 && <p className="muted">No additional responsibility (Course Coordinator, Program Coordinator or Academic Advisor) is assigned to you. A designation alone does not grant extra access — the Admin assigns responsibilities explicitly.</p>}
        {respList.map((r, i) => (
          <div key={r.id || i} style={{ padding: '8px 0', borderTop: i ? '1px dashed var(--line, #dde3ec)' : 'none' }}>
            <b>{String(r.type || '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}</b>
            <span className="muted"> — {[r.subjectName, r.program, r.department].filter(Boolean).join(' · ') || 'Assigned scope'}</span>
            {Array.isArray(r.advisees) && r.advisees.length > 0 && (
              <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                Advisees: {r.advisees.map((s) => `${s.name} (${s.collegeRoll})${typeof s.percentage === 'number' ? ` ${s.percentage}%` : ''}`).join(', ')}
              </div>
            )}
            {r.summary && <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>{r.summary}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}


/* Teacher Notifications (owner 2026-12-19): real notification list
   (lecture reminders, timetable changes, attendance/proxy alerts,
   announcements) + announcements + leave decisions merged here —
   no separate nav items. */
export function TeacherNotifications({ teacher, data }) {
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  const load = () => api.get('/api/notifications?limit=100')
    .then((r) => setItems(r.notifications || []))
    .catch((ex) => { setErr(ex.message); setItems([]); });
  useEffect(() => { load(); }, []); /* braces: never return the promise as cleanup */
  async function markAll() {
    try { await api.post('/api/notifications/read-all', {}); } catch { /* list refresh below */ }
    load();
  }
  return (
    <div>
      <div className="card">
        <h3>Notifications</h3>
        <p className="muted">Lecture reminders, timetable changes, attendance session updates, proxy alerts and administrative announcements.</p>
        {err && <div className="error">{err}</div>}
        {items === null && <p className="muted">Loading…</p>}
        {items && items.length === 0 && <p className="muted">No notifications yet.</p>}
        {items && items.some((n) => !n.read) && (
          <button type="button" className="btn small ghost" onClick={markAll}>Mark all read</button>
        )}
        {(items || []).map((n) => (
          <div key={n.id} className="roster-item">
            <div><b>{n.title}</b>{!n.read && <span className="chip present" style={{ marginLeft: 8 }}>New</span>}
              <br /><span className="muted">{n.message}</span>
              <br /><span className="muted" style={{ fontSize: 12 }}>{String(n.createdAt || '').slice(0, 16).replace('T', ' ')}</span></div>
          </div>
        ))}
      </div>
      <Suspense fallback={<div className="card">Loading…</div>}>
        <NewsSection />
        <Leaves approverName={teacher.name} data={data} />
      </Suspense>
    </div>
  );
}

/* Teacher Security (owner 2026-12-19): change password, active
   sessions, logout other sessions, login history — all real API. */
export function TeacherSecurity() {
  const [sec, setSec] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const load = () => api.get('/api/auth/security')
    .then(setSec).catch((ex) => setErr(ex.message));
  useEffect(() => { load(); }, []); /* braces: never return the promise as cleanup */
  async function logoutOthers() {
    setErr(''); setMsg('');
    try {
      const r = await api.post('/api/auth/logout-others', {});
      setMsg(r.message || 'Other sessions signed out.');
      load();
    } catch (ex) { setErr(ex.message); }
  }
  return (
    <div>
      <div className="card">
        <h3>Security</h3>
        <p className="muted">Your signed-in sessions and recent login activity. Sessions sign out automatically after 12 hours without activity.</p>
        {err && <div className="error">{err}</div>}
        {msg && <div className="success">{msg}</div>}
        {!sec && !err && <p className="muted">Loading…</p>}
        {sec && (
          <>
            <h4>Active Sessions ({sec.sessions.length})</h4>
            {sec.sessions.map((x, i) => (
              <div key={i} className="roster-item">
                <div><b>{x.current ? 'This session' : 'Signed-in session'}</b>
                  <br /><span className="muted">Signed in {String(x.createdAt || '').slice(0, 16).replace('T', ' ')} · Last active {String(x.lastSeenAt || '').slice(0, 16).replace('T', ' ')}</span></div>
                {x.current && <span className="chip present">Current</span>}
              </div>
            ))}
            {sec.sessions.length > 1 && (
              <button type="button" className="btn small red" onClick={logoutOthers} style={{ marginTop: 8 }}>
                Logout Other Sessions
              </button>
            )}
            <h4 style={{ marginTop: 16 }}>Login History</h4>
            {sec.loginHistory.length === 0 && <p className="muted">No login activity recorded yet.</p>}
            {sec.loginHistory.map((h, i) => (
              <div key={i} className="roster-item">
                <div><b>{h.type === 'login-success' ? 'Signed in' : 'Failed sign-in attempt'}</b>
                  <br /><span className="muted">{String(h.at || '').slice(0, 16).replace('T', ' ')}{h.reason ? ` · ${h.reason}` : ''}</span></div>
              </div>
            ))}
          </>
        )}
      </div>
      <ChangePassword />
    </div>
  );
}

/* ------------------------------- Portal -------------------------------- */
/* Tab state lives in the app shell (sidebar navigation); this component
   simply renders the view the shell selected. */
export default function TeacherPortal({ teacher, data, refresh, tab = 'dashboard', preset = null, goTo, profileSection = 'details' }) {
  /* Phase 7 (C6): a teacher whose record carries mustChangePassword
     (new account, or an Admin reset) lands on — and stays on — the
     change-password screen until a successful change clears it. The
     flag is re-read from the refreshed bootstrap record when present. */
  const [pwChanged, setPwChanged] = useState(false);
  const freshTeacher = (data.teachers || []).find((t) => t.teacherId === teacher.teacherId);
  const mustChange = !pwChanged && (freshTeacher && typeof freshTeacher.mustChangePassword === 'boolean'
    ? freshTeacher.mustChangePassword
    : !!teacher.mustChangePassword);
  if (mustChange) {
    return (
      <div>
        <div className="error" style={{ marginBottom: 12 }}>Your password must be changed before continuing — please set a new password below.</div>
        <MyAccount teacher={teacher} onPasswordChanged={() => { setPwChanged(true); if (refresh) refresh(); }} />
      </div>
    );
  }
  return (
    <div>
      <Suspense fallback={<div className="card">Loading…</div>}>
      {/* Exact Teacher Portal sections (owner 2026-12-19). Legacy
          tabs (subjects/semesters/register/cards/dynamic-qr/
          digital-attendance/leaves/news/reports) no longer render
          here — their data/workflows live inside the sections
          below or the Admin Portal; unknown tabs show Dashboard. */}
      {(tab === 'dashboard' || !['lectures', 'timetable', 'classes', 'profile', 'notifications', 'security'].includes(tab))
        && <Dashboard data={data} teacher={teacher} goTo={goTo} />}
      {tab === 'lectures' && <LecturesView teacher={teacher} data={data} />}
      {tab === 'timetable' && (<><MyTimetable role="teacher" />{teacher && teacher.permissions && teacher.permissions.canManageTimetable === true && (<><div className="card"><h3>Timetable Incharge</h3><p className="muted">Super Admin ne aap ko timetable banane ki access di hai — create, edit aur publish yahan se karein.</p></div><TimetableManagement data={data} /><TimetableBuilder data={data} /></>)}</>)}
      {tab === 'classes' && <MyClasses teacher={teacher} data={data} preset={preset} />}
      {tab === 'profile' && (
        <div>
          {['details', 'assignments', 'password'].includes(profileSection) && (
            <MyAccount teacher={teacher} section={profileSection} />
          )}
          {profileSection === 'semesters' && <MySemesters teacher={teacher} data={data} />}
          {profileSection === 'leave' && (
            <Suspense fallback={<div className="card">Loading…</div>}>
              <TeacherLeaveSelfService teacher={teacher} data={data} />
            </Suspense>
          )}
        </div>
      )}
      {tab === 'notifications' && <TeacherNotifications teacher={teacher} data={data} />}
      {tab === 'security' && <TeacherSecurity />}
      </Suspense>
    </div>
  );
}
