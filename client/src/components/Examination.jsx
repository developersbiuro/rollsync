import React, { useEffect, useState } from 'react';
import { api, departmentShort } from '../api.js';

/* Exam Authorization Slips.
   Admin/HOD: Examination section (cycle config, events, thresholds,
   eligibility, bulk generate/publish, review/override, verify,
   CSV/PDF reports). Teacher: threshold section inside My Classes
   (own assigned subjects/classes only — server enforced).
   Student: own published slips inside My Academics / Attendance &
   Reports + a dashboard card. No new teacher/student nav items. */

const SEMS = [1, 2, 3, 4, 5, 6, 7, 8];
const today = () => new Date().toISOString().slice(0, 10);

async function saveDownload(path) {
  const { blob, filename } = await api.download(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function SlipCard({ slip }) {
  const [err, setErr] = useState('');
  const eligible = slip.effectiveEligible;
  return (
    <div style={{ borderTop: '1px dashed var(--line, #dde3ec)', padding: '10px 0' }}>
      <b>{slip.eventName}</b>{' '}
      <span className={`chip ${eligible ? 'present' : 'absent'}`}>{eligible ? 'Eligible' : 'Not Eligible'}</span>{' '}
      <span className="muted">v{slip.version} · {slip.eventType} · {slip.cycle} cycle · exam {slip.startDate} to {slip.endDate} · cutoff {slip.cutoffDate}</span>
      <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>{slip.reason}</div>
      {slip.review && slip.review.status === 'overridden' && (
        <div className="muted" style={{ fontSize: 13 }}>HOD/Admin override by {slip.review.byName}: {slip.review.reason}</div>
      )}
      <div className="tbl-wrap" style={{ marginTop: 6 }}>
        <table>
          <thead><tr><th>Subject</th><th>Attended / Held</th><th>%</th><th>Threshold</th><th>Status</th></tr></thead>
          <tbody>
            {(slip.subjects || []).map((s) => (
              <tr key={s.subject}>
                <td><b>{s.subject}</b></td>
                <td>{s.attended}/{s.held}</td>
                <td>{s.percentage}%</td>
                <td>{s.threshold}%<br /><span className="muted" style={{ fontSize: 12 }}>{s.thresholdSource === 'admin' ? 'HOD/Admin locked' : s.thresholdSource === 'teacher' ? `Teacher${s.thresholdSetBy ? ` (${s.thresholdSetBy})` : ''}` : 'Admin default'}</span></td>
                <td><span className={`chip ${s.eligible ? 'present' : 'absent'}`}>{s.eligible ? 'Eligible' : 'Below threshold'}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
        Consolidated: {slip.consolidated.attended}/{slip.consolidated.held} ({slip.consolidated.percentage}%)
        {' '}· Verification code: <b>{slip.verificationCode}</b>
      </div>
      {err && <div className="error">{err}</div>}
      <button type="button" className="btn small amber" style={{ marginTop: 6 }}
        onClick={() => saveDownload(`/api/exam/slips/${slip.id}/pdf`).catch((ex) => setErr(ex.message))}>
        Download / Print Slip (PDF)
      </button>
    </div>
  );
}

export function StudentExamSlips({ compact = false, goTo }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get('/api/exam/my-slips').then(setData).catch((ex) => setErr(ex.message));
  }, []);
  if (compact) {
    if (!data || (!data.slips.length && !data.events.length)) return null;
    const latest = data.slips[0];
    return (
      <div className="card">
        <h3>Exam Authorization Slip</h3>
        {latest ? (
          <p>
            <b>{latest.eventName}</b>{' '}
            <span className={`chip ${latest.effectiveEligible ? 'present' : 'absent'}`}>
              {latest.effectiveEligible ? 'Eligible' : 'Not Eligible'}
            </span>{' '}
            <span className="muted">Consolidated attendance {latest.consolidated.percentage}% as of {latest.cutoffDate}.</span>
          </p>
        ) : (
          <p className="muted">An exam is published for your semester — your authorization slip will appear here once the college publishes it.</p>
        )}
        <button type="button" className="btn small ghost" onClick={() => goTo && goTo('academics')}>
          View Exam Slip
        </button>
      </div>
    );
  }
  return (
    <div className="card">
      <h3>Exam Authorization</h3>
      <p className="muted">Your published exam authorization slips. Eligibility is calculated subject-wise from attendance held up to the cutoff date.</p>
      {err && <div className="error">{err}</div>}
      {!data && !err && <p className="muted">Loading…</p>}
      {data && data.slips.length === 0 && (
        <p className="muted">
          {data.events.length
            ? 'An exam is published for your semester, but your slip has not been published yet. It will appear here once the college publishes it.'
            : 'No exam authorization slip has been published for your semester yet.'}
        </p>
      )}
      {data && data.slips.map((s) => <SlipCard key={s.id} slip={s} />)}
    </div>
  );
}

function ThresholdForm({ events, subjects, scopes, onSaved }) {
  const [form, setForm] = useState({
    examEventId: '', subject: '', department: '', programme: '', session: '',
    semester: '', shift: '', threshold: 75, reason: '',
  });
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!form.examEventId && events.length) setForm((f) => ({ ...f, examEventId: events[0].id }));
  }, [events]); // eslint-disable-line react-hooks/exhaustive-deps
  async function submit(e) {
    e.preventDefault(); setBusy(true); setErr(''); setMsg('');
    try {
      const r = await api.post('/api/exam/thresholds', { ...form, threshold: Number(form.threshold) });
      setMsg(`Threshold saved: ${r.threshold.subject} at ${r.threshold.threshold}%.`);
      setForm((f) => ({ ...f, reason: '' }));
      if (onSaved) onSaved();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  const opts = (key) => [...new Set((scopes || []).map((s) => s[key]).filter(Boolean))];
  return (
    <form onSubmit={submit}>
      {err && <div className="error">{err}</div>}
      {msg && <div className="success">{msg}</div>}
      <div className="row">
        <div><label>Exam Event</label>
          <select value={form.examEventId} onChange={(e) => setForm({ ...form, examEventId: e.target.value })} required>
            <option value="">Select exam…</option>
            {events.map((ev) => <option key={ev.id} value={ev.id}>{ev.name} ({ev.type}, {ev.cycle})</option>)}
          </select></div>
        <div><label>Subject</label>
          {subjects && subjects.length ? (
            <select value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} required>
              <option value="">Select subject…</option>
              {subjects.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          ) : (
            <input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} placeholder="Subject name" required />
          )}</div>
        <div style={{ maxWidth: 160 }}><label>Threshold %</label>
          <input type="number" min="0" max="100" step="0.5" value={form.threshold}
            onChange={(e) => setForm({ ...form, threshold: e.target.value })} required /></div>
      </div>
      <div className="row">
        {[['department', 'Department'], ['programme', 'Programme'], ['session', 'Session'], ['semester', 'Semester'], ['shift', 'Shift']].map(([key, label]) => (
          <div key={key}><label>{label} (optional scope)</label>
            {opts(key).length ? (
              <select value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })}>
                <option value="">All</option>
                {opts(key).map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            ) : (
              <input value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} placeholder="All" />
            )}</div>
        ))}
      </div>
      <label>Reason (required, recorded in audit log)</label>
      <input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })}
        placeholder="e.g. Department decision for this semester" required />
      <button className="btn amber" style={{ marginTop: 8 }} disabled={busy || !events.length}>
        {busy ? 'Saving…' : 'Save Threshold'}
      </button>
      {!events.length && <span className="muted" style={{ marginLeft: 8 }}>No exam event exists yet — Admin/HOD creates it in Examination.</span>}
    </form>
  );
}

export function TeacherExamThresholds({ teacher }) {
  /* Teacher simple issue (owner 2026-12-19): select own class +
     attendance %, press Issue Exam Slips — every student of the
     class gets a published slip and is notified. Nothing else. */
  const [classes, setClasses] = useState([]);
  const [classIdx, setClassIdx] = useState(0);
  const [threshold, setThreshold] = useState(75);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const build = (teaching) => {
      const map = new Map();
      const add = (scope) => {
        if (!scope.department || !scope.session || !scope.shift) return;
        const key = [scope.department, scope.programme || '', scope.session, scope.semester || '', scope.shift, scope.groupId || ''].join('|');
        if (!map.has(key)) map.set(key, scope);
      };
      (teaching || []).forEach((a) => add({
        department: a.department, programme: a.programme || '', session: a.session,
        semester: a.semester || '', shift: a.shift, groupId: a.groupId || null, groupName: a.groupName || '',
      }));
      (teacher.assignments || []).forEach((a) => add({
        department: a.department, programme: a.programme || '', session: a.session,
        semester: a.semester || '', shift: a.shift, groupId: null, groupName: '',
      }));
      setClasses([...map.values()]);
    };
    api.get('/api/teaching-assignments/mine')
      .then((r) => build(r.assignments || []))
      .catch(() => build([]));
    api.get('/api/exam/cycle')
      .then((r) => { if (r.examCycle) setThreshold(r.examCycle.defaultThreshold); })
      .catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const cls = classes[classIdx] || null;
  const classLabel = (c) => [c.department, c.programme, c.session, c.semester ? `${c.semester} Sem` : '', c.shift, c.groupName ? `Group ${c.groupName}` : ''].filter(Boolean).join(' · ');
  async function issue(e) {
    e.preventDefault();
    if (!cls) return;
    setBusy(true); setErr(''); setResult(null);
    try {
      const r = await api.post('/api/exam/teacher-issue', {
        department: cls.department, programme: cls.programme || '', session: cls.session,
        semester: cls.semester || '', shift: cls.shift, groupId: cls.groupId || null,
        threshold: Number(threshold),
      });
      setResult(r);
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  return (
    <div className="card">
      <h3>Exam Authorization Slips</h3>
      <p className="muted">
        Select your class, set the attendance percentage, and issue the slips.
        Every student of the class gets a published slip — eligible or not eligible with the reason —
        and is notified to download it from the Student app.
      </p>
      {err && <div className="error">{err}</div>}
      {classes.length === 0 && <p className="muted">No class is assigned yet — your classes will appear here once the timetable with your lectures is published.</p>}
      {classes.length > 0 && (
        <form onSubmit={issue}>
          <div className="row">
            <div><label>My Class</label>
              <select value={classIdx} onChange={(e) => setClassIdx(Number(e.target.value))} required>
                {classes.map((c, i) => <option key={i} value={i}>{classLabel(c)}</option>)}
              </select></div>
            <div style={{ maxWidth: 200 }}><label>Attendance % Required</label>
              <input type="number" min="0" max="100" step="0.5" value={threshold}
                onChange={(e) => setThreshold(e.target.value)} required /></div>
          </div>
          <button className="btn amber" style={{ marginTop: 10 }} disabled={busy}>
            {busy ? 'Issuing slips…' : 'Issue Exam Slips'}
          </button>
          <span className="muted" style={{ marginLeft: 8 }}>Attendance is counted up to today.</span>
        </form>
      )}
      {result && (
        <div style={{ marginTop: 12 }}>
          <div className="success">
            Slips issued: {result.eligible} eligible, {result.ineligible} not eligible at {result.threshold}%.
            Students have been notified.
          </div>
          <div className="tbl-wrap" style={{ marginTop: 8 }}>
            <table>
              <thead><tr><th>College Roll</th><th>Student</th><th>Attendance</th><th>Status</th><th>Slip</th></tr></thead>
              <tbody>
                {result.slips.map((s) => (
                  <tr key={s.id}>
                    <td>{s.collegeRoll}</td>
                    <td><b>{s.studentName}</b></td>
                    <td>{s.consolidated.attended}/{s.consolidated.held} ({s.consolidated.percentage}%)</td>
                    <td><span className={`chip ${s.effectiveEligible ? 'present' : 'absent'}`}>{s.effectiveEligible ? 'Eligible' : 'Not Eligible'}</span></td>
                    <td>
                      <button type="button" className="btn small ghost"
                        onClick={() => saveDownload(`/api/exam/slips/${s.id}/pdf`).catch((ex) => setErr(ex.message))}>
                        PDF
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function AdminSimpleIssue({ onIssued }) {
  /* Admin/HOD simple issue (owner 2026-12-19): select semester +
     attendance % -> slips for all departments of that semester. */
  const [semester, setSemester] = useState(7);
  const [threshold, setThreshold] = useState(75);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get('/api/exam/cycle')
      .then((r) => { if (r.examCycle) setThreshold(r.examCycle.defaultThreshold); })
      .catch(() => {});
  }, []);
  async function issue(e) {
    e.preventDefault();
    setBusy(true); setErr(''); setResult(null);
    try {
      const r = await api.post('/api/exam/admin-issue', { semester, threshold: Number(threshold) });
      setResult(r);
      if (onIssued) onIssued(r.event.id);
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  return (
    <div className="card">
      <h3>Issue Exam Slips — Whole Semester</h3>
      <p className="muted">
        Select the semester and attendance percentage. Slips for every department and class
        of that semester are generated and published, and students are notified.
      </p>
      {err && <div className="error">{err}</div>}
      <form onSubmit={issue}>
        <div className="row">
          <div style={{ maxWidth: 220 }}><label>Semester</label>
            <select value={semester} onChange={(e) => setSemester(Number(e.target.value))} required>
              {SEMS.map((n) => <option key={n} value={n}>{n}{n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'} Semester</option>)}
            </select></div>
          <div style={{ maxWidth: 220 }}><label>Attendance % Required</label>
            <input type="number" min="0" max="100" step="0.5" value={threshold}
              onChange={(e) => setThreshold(e.target.value)} required /></div>
        </div>
        <button className="btn amber" style={{ marginTop: 10 }} disabled={busy}>
          {busy ? 'Issuing slips…' : 'Issue Slips'}
        </button>
        <span className="muted" style={{ marginLeft: 8 }}>All departments · attendance counted up to today.</span>
      </form>
      {result && (
        <div style={{ marginTop: 12 }}>
          <div className="success">
            Slips issued for Semester {semester}: {result.eligible} eligible, {result.ineligible} not eligible
            {' '}at {result.threshold}%. Students have been notified.
          </div>
          <div className="tbl-wrap" style={{ marginTop: 8 }}>
            <table>
              <thead><tr><th>Department</th><th>Students</th><th>Eligible</th><th>Not Eligible</th></tr></thead>
              <tbody>
                {Object.entries(result.byDepartment || {}).map(([dept, c]) => (
                  <tr key={dept}><td><b>{dept}</b></td><td>{c.total}</td><td>{c.eligible}</td><td>{c.ineligible}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export function AdminExamination({ data }) {
  const [cycle, setCycle] = useState(null);
  const [events, setEvents] = useState([]);
  const [thresholds, setThresholds] = useState([]);
  const [eventId, setEventId] = useState('');
  const [eligibility, setEligibility] = useState(null);
  const [review, setReview] = useState([]);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [eventForm, setEventForm] = useState({
    name: '', type: 'final', cycle: 'odd', startDate: today(), endDate: today(), cutoffDate: today(),
  });
  const [verifyCode, setVerifyCode] = useState('');
  const [verifyResult, setVerifyResult] = useState(null);
  const [reviewReason, setReviewReason] = useState({});

  const load = async (keepEvent) => {
    try {
      const [ev, th] = await Promise.all([api.get('/api/exam/events'), api.get('/api/exam/thresholds')]);
      setEvents(ev.events || []); setCycle(ev.examCycle || null); setThresholds(th.thresholds || []);
      const id = keepEvent || eventId || (ev.events && ev.events[0] && ev.events[0].id) || '';
      if (id) { setEventId(id); loadEvent(id); }
    } catch (ex) { setErr(ex.message); }
  };
  const loadEvent = async (id) => {
    if (!id) { setEligibility(null); setReview([]); return; }
    try {
      const [el, rv] = await Promise.all([
        api.get(`/api/exam/events/${id}/eligibility`),
        api.get(`/api/exam/review?examEventId=${id}`),
      ]);
      setEligibility(el); setReview(rv.slips || []);
    } catch (ex) { setErr(ex.message); }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(fn, done) {
    setBusy(true); setErr(''); setMsg('');
    try { const r = await fn(); if (done) setMsg(done(r)); await load(eventId); }
    catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  const toggleSem = (which, n) => setCycle((c) => {
    const other = which === 'oddSemesters' ? 'evenSemesters' : 'oddSemesters';
    const has = c[which].includes(n);
    return {
      ...c,
      [which]: has ? c[which].filter((x) => x !== n) : [...c[which], n].sort((a, b) => a - b),
      [other]: c[other].filter((x) => x !== n),
    };
  });

  const subjects = ((data && data.subjects) || []).filter((s) => s.active !== false).map((s) => s.name);
  const event = events.find((e) => e.id === eventId);

  return (
    <div>
      <div className="card">
        <h3>Examination — Exam Authorization Slips</h3>
        <p className="muted">
          Issue slips for a whole semester below, review or override any slip, and verify slip codes.
          Advanced cycle, event and threshold settings are at the bottom if ever needed.
        </p>
        {err && <div className="error">{err}</div>}
        {msg && <div className="success">{msg}</div>}
      </div>

      <AdminSimpleIssue onIssued={(id) => load(id)} />

      <details className="card">
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Advanced settings (cycle, exam events, subject thresholds)</summary>
        <div style={{ marginTop: 12 }}>
      {cycle && (
        <div className="card">
          <h3>Semester Cycle &amp; Threshold Bounds</h3>
          <div className="row">
            <div>
              <label>Odd Cycle Semesters</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {SEMS.map((n) => (
                  <button key={n} type="button" className={`btn small ${cycle.oddSemesters.includes(n) ? 'amber' : 'ghost'}`}
                    onClick={() => toggleSem('oddSemesters', n)}>{n}</button>
                ))}
              </div>
            </div>
            <div>
              <label>Even Cycle Semesters</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {SEMS.map((n) => (
                  <button key={n} type="button" className={`btn small ${cycle.evenSemesters.includes(n) ? 'amber' : 'ghost'}`}
                    onClick={() => toggleSem('evenSemesters', n)}>{n}</button>
                ))}
              </div>
            </div>
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <div><label>Threshold Minimum %</label>
              <input type="number" min="0" max="100" value={cycle.thresholdMin}
                onChange={(e) => setCycle({ ...cycle, thresholdMin: e.target.value })} /></div>
            <div><label>Threshold Maximum %</label>
              <input type="number" min="0" max="100" value={cycle.thresholdMax}
                onChange={(e) => setCycle({ ...cycle, thresholdMax: e.target.value })} /></div>
            <div><label>Default Threshold %</label>
              <input type="number" min="0" max="100" value={cycle.defaultThreshold}
                onChange={(e) => setCycle({ ...cycle, defaultThreshold: e.target.value })} /></div>
          </div>
          <button type="button" className="btn amber" style={{ marginTop: 8 }} disabled={busy}
            onClick={() => run(() => api.put('/api/exam/cycle', {
              oddSemesters: cycle.oddSemesters, evenSemesters: cycle.evenSemesters,
              thresholdMin: Number(cycle.thresholdMin), thresholdMax: Number(cycle.thresholdMax),
              defaultThreshold: Number(cycle.defaultThreshold),
            }), () => 'Exam cycle and threshold bounds saved.')}>
            Save Cycle Settings
          </button>
          <p className="muted" style={{ marginTop: 6 }}>New exam events take their semester list from this cycle. Teachers may set subject thresholds only within these bounds.</p>
        </div>
      )}

      <div className="card">
        <h3>Create Exam Event</h3>
        <form onSubmit={(e) => {
          e.preventDefault();
          run(() => api.post('/api/exam/events', eventForm), (r) => {
            setEventId(r.event.id);
            return `Exam event created: ${r.event.name} (semesters ${r.event.semesters.join(', ')}).`;
          });
        }}>
          <div className="row">
            <div><label>Exam Name</label>
              <input value={eventForm.name} onChange={(e) => setEventForm({ ...eventForm, name: e.target.value })}
                placeholder="e.g. Final Examination Fall 2026" required /></div>
            <div style={{ maxWidth: 180 }}><label>Type</label>
              <select value={eventForm.type} onChange={(e) => setEventForm({ ...eventForm, type: e.target.value })}>
                <option value="midterm">Midterm</option>
                <option value="final">Final</option>
              </select></div>
            <div style={{ maxWidth: 180 }}><label>Semester Cycle</label>
              <select value={eventForm.cycle} onChange={(e) => setEventForm({ ...eventForm, cycle: e.target.value })}>
                <option value="odd">Odd semesters</option>
                <option value="even">Even semesters</option>
              </select></div>
          </div>
          <div className="row">
            <div><label>Exam Start Date</label>
              <input type="date" value={eventForm.startDate} onChange={(e) => setEventForm({ ...eventForm, startDate: e.target.value })} required /></div>
            <div><label>Exam End Date</label>
              <input type="date" value={eventForm.endDate} onChange={(e) => setEventForm({ ...eventForm, endDate: e.target.value })} required /></div>
            <div><label>Attendance Cutoff Date</label>
              <input type="date" value={eventForm.cutoffDate} onChange={(e) => setEventForm({ ...eventForm, cutoffDate: e.target.value })} required /></div>
          </div>
          <button className="btn amber" style={{ marginTop: 8 }} disabled={busy}>Create Exam Event (Draft)</button>
        </form>
      </div>

      <div className="card">
        <h3>Exam Events &amp; Slips</h3>
        {events.length === 0 && <p className="muted">No exam event yet — create one above.</p>}
        {events.length > 0 && (
          <>
            <label>Exam Event</label>
            <select value={eventId} onChange={(e) => { setEventId(e.target.value); loadEvent(e.target.value); }}>
              {events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.name} — {ev.type}, {ev.cycle} cycle (sem {ev.semesters.join(', ')}), cutoff {ev.cutoffDate}, {ev.status}
                </option>
              ))}
            </select>
            {event && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <button type="button" className="btn small amber" disabled={busy}
                  onClick={() => run(() => api.post(`/api/exam/events/${event.id}/generate`, {}),
                    (r) => `Generated ${r.generated} slip(s): ${r.eligible} eligible, ${r.ineligible} ineligible. Regeneration creates a new version and supersedes the old one.`)}>
                  Generate / Regenerate Slips
                </button>
                <button type="button" className="btn small" disabled={busy}
                  onClick={() => run(() => api.post(`/api/exam/events/${event.id}/publish-slips`, {}),
                    (r) => `Published ${r.published} slip(s); ${r.total} current slip(s) are now visible to students.`)}>
                  Publish Slips
                </button>
                <button type="button" className="btn small ghost" disabled={busy}
                  onClick={() => run(() => api.put(`/api/exam/events/${event.id}`, { status: event.status === 'published' ? 'draft' : 'published' }),
                    () => `Exam event is now ${event.status === 'published' ? 'draft' : 'published'}.`)}>
                  {event.status === 'published' ? 'Move Event to Draft' : 'Publish Event'}
                </button>
                <button type="button" className="btn small ghost"
                  onClick={() => saveDownload(`/api/exam/events/${event.id}/report.csv`).catch((ex) => setErr(ex.message))}>
                  Eligibility CSV
                </button>
                <button type="button" className="btn small ghost"
                  onClick={() => saveDownload(`/api/exam/events/${event.id}/report.pdf`).catch((ex) => setErr(ex.message))}>
                  Eligibility PDF
                </button>
              </div>
            )}
          </>
        )}
        {eligibility && (
          <>
            <p className="muted" style={{ marginTop: 10 }}>
              Eligibility as of {eligibility.event.cutoffDate}: {eligibility.summary.eligible} eligible,
              {' '}{eligibility.summary.ineligible} ineligible, {eligibility.summary.total} student(s) in cycle.
            </p>
            <div className="tbl-wrap">
              <table>
                <thead><tr><th>Roll</th><th>Student</th><th>Class</th><th>Consolidated</th><th>Subject-wise</th><th>Status</th></tr></thead>
                <tbody>
                  {eligibility.rows.map((r) => (
                    <tr key={r.studentId}>
                      <td>{r.collegeRoll}</td>
                      <td><b>{r.studentName}</b></td>
                      <td title={r.department}>{departmentShort(r.department)} · {r.programme} · {r.semester} Sem · {r.shift}</td>
                      <td>{r.consolidated.attended}/{r.consolidated.held} ({r.consolidated.percentage}%)</td>
                      <td>{r.subjects.map((s) => `${s.subject}: ${s.percentage}%/${s.threshold}% (${s.thresholdSource === 'admin' ? 'HOD/Admin locked' : s.thresholdSource === 'teacher' ? 'teacher' : 'default'})`).join(' · ') || 'No held lectures'}</td>
                      <td><span className={`chip ${r.eligible ? 'present' : 'absent'}`}>{r.eligible ? 'Eligible' : 'Not Eligible'}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {eligibility.rows.length === 0 && <p className="muted">No active students are in this exam cycle yet.</p>}
          </>
        )}
      </div>

      <div className="card">
        <h3>Subject-wise Thresholds</h3>
        <p className="muted">HOD/Admin decides thresholds and locks them — an HOD/Admin threshold overrides any teacher threshold. Teachers decide thresholds for their own assigned subjects/classes from My Classes; where neither is set, the Admin default applies.</p>
        <ThresholdForm events={events} subjects={subjects} scopes={[]} onSaved={() => load(eventId)} />
        {thresholds.length > 0 && (
          <div className="tbl-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead><tr><th>Exam</th><th>Subject</th><th>Scope</th><th>Threshold</th><th>Source</th><th>Set By</th><th>Reason</th></tr></thead>
              <tbody>
                {thresholds.map((t) => (
                  <tr key={t.id}>
                    <td>{(events.find((e) => e.id === t.examEventId) || {}).name || t.examEventId}</td>
                    <td><b>{t.subject}</b></td>
                    <td>{[t.department, t.programme, t.session, t.semester && `${t.semester} Sem`, t.shift].filter(Boolean).join(' · ') || 'All classes'}</td>
                    <td>{t.threshold}%</td>
                    <td>{t.locked ? <span className="chip warn">HOD/Admin locked</span> : <span className="chip present">Teacher</span>}</td>
                    <td>{t.setByName} ({t.setByRole})</td>
                    <td>{t.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

        </div>
      </details>

      <div className="card">
        <h3>HOD / Admin Review</h3>
        <p className="muted">Approve a slip as calculated, or override its eligibility. A reason is required and every decision is audited. Review covers the whole college.</p>
        {review.length === 0 && <p className="muted">No current slips for the selected exam — generate slips first.</p>}
        {review.map((s) => (
          <div key={s.id} style={{ borderTop: '1px dashed var(--line, #dde3ec)', padding: '10px 0' }}>
            <b>{s.studentName}</b> <span className="muted">Roll {s.collegeRoll} · slip v{s.version} · {s.status} · code {s.verificationCode}</span>{' '}
            <span className={`chip ${s.effectiveEligible ? 'present' : 'absent'}`}>{s.effectiveEligible ? 'Eligible' : 'Not Eligible'}</span>{' '}
            <span className="chip leave">{s.review.status}</span>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
              {s.reason} · Consolidated {s.consolidated.percentage}%
              {s.review.status !== 'pending' ? ` · ${s.review.status} by ${s.review.byName}: ${s.review.reason}` : ''}
            </div>
            <div className="row" style={{ alignItems: 'end', marginTop: 6 }}>
              <div><label>Review Reason (required)</label>
                <input value={reviewReason[s.id] || ''} placeholder="Reason for approval / override"
                  onChange={(e) => setReviewReason({ ...reviewReason, [s.id]: e.target.value })} /></div>
              <div style={{ flex: '0 0 auto', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button type="button" className="btn small ghost" disabled={busy}
                  onClick={() => run(() => api.post(`/api/exam/slips/${s.id}/review`, { action: 'approve', reason: reviewReason[s.id] || '' }),
                    () => `Slip approved for ${s.studentName}.`)}>Approve</button>
                <button type="button" className="btn small amber" disabled={busy}
                  onClick={() => run(() => api.post(`/api/exam/slips/${s.id}/review`, { action: 'override', eligible: true, reason: reviewReason[s.id] || '' }),
                    () => `${s.studentName} overridden to Eligible.`)}>Override: Eligible</button>
                <button type="button" className="btn small red" disabled={busy}
                  onClick={() => run(() => api.post(`/api/exam/slips/${s.id}/review`, { action: 'override', eligible: false, reason: reviewReason[s.id] || '' }),
                    () => `${s.studentName} overridden to Not Eligible.`)}>Override: Not Eligible</button>
                <button type="button" className="btn small ghost"
                  onClick={() => saveDownload(`/api/exam/slips/${s.id}/pdf`).catch((ex) => setErr(ex.message))}>Slip PDF</button>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="card">
        <h3>Verify Slip Code</h3>
        <div className="row" style={{ alignItems: 'end' }}>
          <div><label>Verification Code</label>
            <input value={verifyCode} onChange={(e) => setVerifyCode(e.target.value)} placeholder="RS-XXXX-XXXX-XXXX" /></div>
          <div style={{ flex: '0 0 auto' }}>
            <button type="button" className="btn amber" disabled={busy || !verifyCode.trim()}
              onClick={async () => {
                setErr(''); setVerifyResult(null);
                try { setVerifyResult(await api.get(`/api/exam/verify?code=${encodeURIComponent(verifyCode.trim())}`)); }
                catch (ex) { setErr(ex.message); }
              }}>Verify</button>
          </div>
        </div>
        {verifyResult && (verifyResult.slip ? (
          <p style={{ marginTop: 8 }}>
            <span className={`chip ${verifyResult.valid ? 'present' : 'absent'}`}>{verifyResult.valid ? 'Valid published slip' : 'Not valid'}</span>{' '}
            <b>{verifyResult.slip.studentName}</b> (Roll {verifyResult.slip.collegeRoll}) — {verifyResult.slip.eventName},
            {' '}v{verifyResult.slip.version}, {verifyResult.slip.status}
            {verifyResult.superseded ? ', superseded by a newer version' : ''},
            {' '}{verifyResult.effectiveEligible ? 'Eligible' : 'Not Eligible'}.
          </p>
        ) : <p className="error" style={{ marginTop: 8 }}>{verifyResult.error || 'No slip matches this code.'}</p>)}
      </div>
    </div>
  );
}
