import React, { useEffect, useMemo, useState } from 'react';
import { askConfirm } from './ui.jsx';
import { HelpButton } from './Help.jsx';
import { api, departmentShort, academicLists } from '../api.js';

/* Phase 10C: Teaching Assignments. Owner's field rule (from his date
   sheet): every column is its OWN labelled field — Department,
   Programme, Session, Semester, Shift, Group, Subject, Teacher —
   nothing crammed into one combined dropdown. The class fields
   cascade (each pick narrows the next), exactly like the Offerings
   form; the Subject field then lists only that class's offerings.
   Legacy checkbox scopes keep working alongside (union scope). */

const BLANK_CLASS = { department: '', programme: '', session: '', semester: '', shift: '', groupId: '' };

export function TeachingAssignmentsSection({ data, preset = null }) {
  const [rows, setRows] = useState(null);
  const [offerings, setOfferings] = useState([]);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [search, setSearch] = useState('');
  const [cls, setCls] = useState(BLANK_CLASS);
  const [form, setForm] = useState({
    teacherId: preset?.teacherId || preset?.convertScope?.teacherId || '', offeringId: preset?.offeringId || '',
    startDate: '', endDate: '', status: 'Active', assignmentRole: 'Lead Teacher',
  });
  /* Phase 10F: "Assign Teacher & Schedule" — same class/subject/
     teacher fields, plus day-block + period + room, saved in one
     atomic server call (conflict = nothing created). */
  const [mode, setMode] = useState(preset?.schedule ? 'schedule' : 'assign');
  const today = new Date().toISOString().slice(0, 10);
  const [sched, setSched] = useState({
    dayBlock: 'Mon-Wed', singleDay: 'Monday', period: '',
    room: '', lectureType: 'Theory',
    effectiveFrom: today,
    effectiveTo: new Date(Date.now() + 120 * 86400000).toISOString().slice(0, 10),
    status: 'draft',
  });

  const teachers = useMemo(
    () => (data.teachers || []).filter((t) => t.active !== false)
      .slice().sort((a, b) => String(a.name).localeCompare(String(b.name))),
    [data.teachers],
  );

  async function load() {
    try {
      const [a, o] = await Promise.all([
        api.get('/api/teaching-assignments'),
        api.get('/api/offerings'),
      ]);
      setRows(a.assignments || []);
      setOfferings((o.offerings || []).filter((x) => x.active !== false));
    } catch (ex) { setErr(ex.message); setRows([]); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* Prefill from an offering (Offerings → Assign Teacher, or Edit):
     every class field shows its own value. */
  function applyOffering(o) {
    if (!o) return;
    setCls({
      department: o.department || '', programme: o.programme || '',
      session: o.session || '', semester: o.semester || '',
      shift: o.shift || '', groupId: o.groupId || '',
    });
    setForm((f) => ({ ...f, offeringId: o.id }));
  }
  useEffect(() => {
    if (preset?.offeringId && offerings.length) {
      applyOffering(offerings.find((o) => o.id === preset.offeringId));
    }
    if (preset?.convertScope) {
      const c = preset.convertScope;
      setCls({ department: c.department || '', programme: '', session: c.session || '', semester: '', shift: c.shift || '', groupId: '' });
      setMsg(`Converting legacy scope: ${c.department} · ${c.session} · ${c.shift}. Select Programme, Semester, Group and Subject, then Assign — legacy access keeps working as before.`);
    }
  }, [preset?.offeringId, offerings.length]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Cascading options: each field lists only values that exist in
     offerings matching the fields picked before it. */
  const uniq = (vals) => [...new Set(vals.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
  const matchUpTo = (o, upto) => {
    const order = ['department', 'programme', 'session', 'semester', 'shift', 'groupId'];
    return order.slice(0, upto).every((k) => !cls[k] || String(o[k] || '') === String(cls[k]));
  };
  const deptOptions = uniq(offerings.map((o) => o.department));
  const progOptions = uniq(offerings.filter((o) => matchUpTo(o, 1)).map((o) => o.programme));
  const sessionOptions = uniq(offerings.filter((o) => matchUpTo(o, 2)).map((o) => o.session));
  const semesterOptions = uniq(offerings.filter((o) => matchUpTo(o, 3)).map((o) => o.semester));
  const shiftOptions = uniq(offerings.filter((o) => matchUpTo(o, 4)).map((o) => o.shift));
  const groupOptions = useMemo(() => {
    const seen = new Map();
    offerings.filter((o) => matchUpTo(o, 5)).forEach((o) => {
      const key = o.groupId || '';
      if (!seen.has(key)) seen.set(key, o.groupName || 'Whole class');
    });
    return [...seen.entries()].map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }, [offerings, cls]); // eslint-disable-line react-hooks/exhaustive-deps
  const subjectOptions = offerings.filter((o) => matchUpTo(o, 6)
    && String(o.groupId || '') === String(cls.groupId || ''));
  const selectedOffering = offerings.find((o) => o.id === form.offeringId) || null;

  function setClassField(key, value) {
    const order = ['department', 'programme', 'session', 'semester', 'shift', 'groupId'];
    const next = { ...cls, [key]: value };
    /* Changing an earlier field resets the later ones. */
    order.slice(order.indexOf(key) + 1).forEach((k) => { next[k] = ''; });
    setCls(next);
    setForm((f) => ({ ...f, offeringId: '' }));
  }

  async function save(e, workloadOverride = false) {
    if (e) e.preventDefault();
    setBusy(true); setErr(''); setMsg('');
    const payload = {
      teacherId: form.teacherId, offeringId: form.offeringId,
      startDate: form.startDate || null, endDate: form.endDate || null,
      status: form.status, assignmentRole: form.assignmentRole || 'Lead Teacher', workloadOverride,
    };
    try {
      if (editingId) await api.put(`/api/teaching-assignments/${editingId}`, payload);
      else await api.post('/api/teaching-assignments', payload);
      setMsg(editingId ? 'Teaching assignment updated.' : 'Teacher assigned. Pick the next subject/teacher, or check the list below.');
      setEditingId(null);
      setForm((f) => ({ ...f, teacherId: '', offeringId: '', startDate: '', endDate: '', status: 'Active' }));
      await load();
    } catch (ex) {
      if (ex.code === 'WORKLOAD_WARNING' || /Workload warning/.test(ex.message || '')) {
        if (await askConfirm(`${ex.message}\n\nAssign anyway?`)) {
          setBusy(false);
          return save(null, true);
        }
      } else setErr(ex.message);
    } finally { setBusy(false); }
    return undefined;
  }

  /* Period options from the managed templates for the chosen shift
     (Morning Period 1-6, Evening Period 7-9). Friday rows take the
     Friday template's times for the same period number. */
  const templates = academicLists(data).periodTemplates || [];
  const stdTemplate = templates.find((t) => t.shift === cls.shift && t.dayType !== 'friday')
    || templates.find((t) => t.shift === cls.shift);
  const friTemplate = templates.find((t) => t.shift === cls.shift && t.dayType === 'friday');
  const periodOptions = (stdTemplate?.periods || []).slice().sort((a, b) => a.number - b.number);
  const DAY_BLOCKS = {
    'Mon-Wed': ['Monday', 'Tuesday', 'Wednesday'],
    'Thu-Sat': ['Thursday', 'Friday', 'Saturday'],
    'Mon-Fri': ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    single: null,
  };
  function scheduleRows() {
    const days = sched.dayBlock === 'single' ? [sched.singleDay] : DAY_BLOCKS[sched.dayBlock];
    const period = periodOptions.find((p) => String(p.number) === String(sched.period));
    if (!days || !period) return null;
    return days.map((day) => {
      const src = day === 'Friday' && friTemplate
        ? (friTemplate.periods || []).find((p) => p.number === period.number) || period
        : period;
      return { day, period: period.number, startTime: src.start, endTime: src.end };
    });
  }

  async function saveSchedule(workloadOverride = false) {
    const rows = scheduleRows();
    if (!rows) { setErr('Select a period — the period list comes from the class Shift (Morning 1-6, Evening 7-9).'); return; }
    setBusy(true); setErr(''); setMsg('');
    try {
      const r = await api.post('/api/assign-and-schedule', {
        teacherId: form.teacherId, offeringId: form.offeringId,
        startDate: form.startDate || null, endDate: form.endDate || null,
        workloadOverride,
        schedule: rows, room: sched.room.trim(), lectureType: sched.lectureType,
        effectiveFrom: sched.effectiveFrom, effectiveTo: sched.effectiveTo,
        status: sched.status,
      });
      setMsg(`Done — ${r.assignment.subjectLabel} ${r.assignmentCreated ? 'assigned to' : 'was already assigned to'} ${r.assignment.teacherName}, and ${r.entries.length} timetable entr${r.entries.length === 1 ? 'y' : 'ies'} saved as ${sched.status === 'published' ? 'published' : 'draft'} (${r.entries.map((e) => `${e.day} ${e.startTime}`).join(', ')}).${sched.status === 'draft' ? ' Open the Timetable Builder to publish.' : ''}`);
      await load();
    } catch (ex) {
      if (ex.code === 'WORKLOAD_WARNING' || /Workload warning/.test(ex.message || '')) {
        if (await askConfirm(`${ex.message}\n\nAssign anyway?`)) {
          setBusy(false);
          return saveSchedule(true);
        }
      } else setErr(ex.message);
    } finally { setBusy(false); }
    return undefined;
  }

  function edit(a) {
    setEditingId(a.id);
    setErr(''); setMsg('');
    setForm({
      teacherId: a.teacherId, offeringId: a.offeringId,
      startDate: a.startDate || '', endDate: a.endDate || '',
      status: a.active === false ? 'Inactive' : 'Active',
    });
    applyOffering(offerings.find((o) => o.id === a.offeringId) || a);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function toggleActive(a) {
    const action = a.active === false ? 'reactivate' : 'deactivate';
    if (!await askConfirm(`${action === 'deactivate' ? 'Deactivate' : 'Reactivate'} ${a.teacherName} → ${a.subjectLabel} (${a.classLabel})? History is preserved either way.`)) return;
    setBusy(true); setErr(''); setMsg('');
    try {
      await api.post(`/api/teaching-assignments/${a.id}/${action}`, {});
      setMsg(`Teaching assignment ${action}d.`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  const shown = (rows || []).filter((a) => {
    if (!search.trim()) return true;
    const needle = search.trim().toLowerCase();
    return `${a.teacherName} ${a.teacherId} ${a.subjectCode || ''} ${a.subjectName} ${a.department} ${a.classLabel}`
      .toLowerCase().includes(needle);
  });

  const classField = (label, key, options, placeholder) => (
    <div>
      <label>{label}</label>
      <select value={cls[key]} onChange={(e) => setClassField(key, e.target.value)}>
        <option value="">{placeholder}</option>
        {options.map((v) => <option key={v} value={v}>{v}</option>)}
      </select>
    </div>
  );

  return (
    <div>
      <div className="card">
        <h3>{editingId ? 'Edit Teaching Assignment' : 'Assign Teacher'} <HelpButton guide="teaching" /></h3>
        <p className="muted">
          Pick the class field by field — Department, Programme, Session, Semester, Shift, Group —
          then the Subject, then the Teacher. A teacher must belong to the class&apos;s department.
        </p>
        {err && <div className="error" style={{ marginBottom: 10 }}>{err}</div>}
        {msg && <div className="success" style={{ marginBottom: 10 }}>{msg}</div>}
        <form onSubmit={save}>
          <div className="row">
            {classField('Department', 'department', deptOptions, 'Select department…')}
            {classField('Programme', 'programme', progOptions, 'Select programme…')}
            {classField('Session', 'session', sessionOptions, 'Select session…')}
            {classField('Semester', 'semester', semesterOptions, 'Select semester…')}
            {classField('Shift', 'shift', shiftOptions, 'Select shift…')}
            <div>
              <label>Group</label>
              <select value={cls.groupId} onChange={(e) => setClassField('groupId', e.target.value)}>
                <option value="">Whole class / select group…</option>
                {groupOptions.filter((g) => g.id).map((g) => (
                  <option key={g.id} value={g.id}>Group {g.name}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="row">
            <div style={{ flex: 2 }}>
              <label>Subject</label>
              <select value={form.offeringId} onChange={(e) => setForm({ ...form, offeringId: e.target.value })} required>
                <option value="">Select subject…</option>
                {subjectOptions.map((o) => (
                  <option key={o.id} value={o.id}>{o.subjectLabel || o.subjectName}</option>
                ))}
                {form.offeringId && !subjectOptions.some((o) => o.id === form.offeringId) && selectedOffering && (
                  <option value={selectedOffering.id}>{selectedOffering.subjectLabel || selectedOffering.subjectName}</option>
                )}
              </select>
              {offerings.length === 0 && (
                <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                  No active subject offerings yet — add them under Subject Offerings first, then assign teachers here.
                </div>
              )}
              {offerings.length > 0 && cls.department && subjectOptions.length === 0 && (
                <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                  No subject offered for this class selection yet — check the fields above, or add the offering under Subject Offerings.
                </div>
              )}
            </div>
            <div style={{ flex: 2 }}>
              <label>Teacher</label>
              <select value={form.teacherId} onChange={(e) => setForm({ ...form, teacherId: e.target.value })} required>
                <option value="">Select teacher…</option>
                {teachers.map((t) => (
                  <option key={t.teacherId} value={t.teacherId}>
                    {t.name} ({t.teacherId}) — {departmentShort(t.department)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="row">
            <div>
              <label>Start date (optional)</label>
              <input type="date" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
            </div>
            <div>
              <label>End date (optional)</label>
              <input type="date" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
            </div>
            <div>
              <label>Status</label>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                <option>Active</option>
                <option>Inactive</option>
              </select>
            </div>
            <div>
              <label>Assignment Role</label>
              <select value={form.assignmentRole || 'Lead Teacher'} onChange={(e) => setForm({ ...form, assignmentRole: e.target.value })}>
                <option>Lead Teacher</option>
                <option>Co-teacher</option>
              </select>
            </div>
          </div>
          {!editingId && (
            <div style={{ marginTop: 14, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <b>Mode:</b>
              <button type="button" className={`btn small ${mode === 'assign' ? '' : 'ghost'}`} onClick={() => setMode('assign')}>Assign Only</button>
              <button type="button" className={`btn small ${mode === 'schedule' ? '' : 'ghost'}`} onClick={() => setMode('schedule')}>Assign &amp; Schedule (with timetable)</button>
            </div>
          )}
          {!editingId && mode === 'schedule' && (
            <div style={{ marginTop: 10 }}>
              <div className="row">
                <div>
                  <label>Days</label>
                  <select value={sched.dayBlock} onChange={(e) => setSched({ ...sched, dayBlock: e.target.value })}>
                    <option value="Mon-Wed">Mon–Wed (first 3 days)</option>
                    <option value="Thu-Sat">Thu–Sat (agle 3 din)</option>
                    <option value="Mon-Fri">Mon–Fri</option>
                    <option value="single">Ek din…</option>
                  </select>
                </div>
                {sched.dayBlock === 'single' && (
                  <div>
                    <label>Day</label>
                    <select value={sched.singleDay} onChange={(e) => setSched({ ...sched, singleDay: e.target.value })}>
                      {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                )}
                <div>
                  <label>Period{cls.shift ? ` (${cls.shift})` : ''}</label>
                  <select value={sched.period} onChange={(e) => setSched({ ...sched, period: e.target.value })} required>
                    <option value="">Select period…</option>
                    {periodOptions.map((p) => (
                      <option key={p.number} value={p.number}>Period {p.number} — {p.start}–{p.end}</option>
                    ))}
                  </select>
                  {cls.shift && periodOptions.length === 0 && (
                    <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>This shift has no period template — create one in Academic Setup.</div>
                  )}
                </div>
                <div>
                  <label>Room</label>
                  <input value={sched.room} onChange={(e) => setSched({ ...sched, room: e.target.value })}
                    placeholder="e.g. 24" list="assign-schedule-rooms" />
                  <datalist id="assign-schedule-rooms">
                    {(academicLists(data).rooms || []).map((r) => <option key={r.id || r.name} value={r.name} />)}
                  </datalist>
                </div>
                <div>
                  <label>Lecture Type</label>
                  <select value={sched.lectureType} onChange={(e) => setSched({ ...sched, lectureType: e.target.value })}>
                    <option>Theory</option>
                    <option>Practical</option>
                  </select>
                </div>
              </div>
              <div className="row">
                <div>
                  <label>Timetable From</label>
                  <input type="date" value={sched.effectiveFrom} onChange={(e) => setSched({ ...sched, effectiveFrom: e.target.value })} required />
                </div>
                <div>
                  <label>Timetable To</label>
                  <input type="date" value={sched.effectiveTo} onChange={(e) => setSched({ ...sched, effectiveTo: e.target.value })} required />
                </div>
                <div>
                  <label>Timetable Status</label>
                  <select value={sched.status} onChange={(e) => setSched({ ...sched, status: e.target.value })}>
                    <option value="draft">Draft (hidden from students)</option>
                    <option value="published">Published (lectures ban jayenge)</option>
                  </select>
                </div>
              </div>
              <p className="muted" style={{ fontSize: 13 }}>
                Friday timings apply automatically on Fridays. If a teacher/class/room is double-booked,
                nothing will be saved — the reason will be shown on screen.
              </p>
            </div>
          )}
          <div style={{ marginTop: 14, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!editingId && mode === 'schedule' ? (
              <button type="button" className="btn" disabled={busy || !form.teacherId || !form.offeringId || !sched.period}
                onClick={() => saveSchedule(false)}>
                {busy ? 'Saving…' : 'Assign Teacher & Schedule'}
              </button>
            ) : (
              <button type="submit" className="btn" disabled={busy || !form.teacherId || !form.offeringId}>
                {editingId ? 'Save assignment' : 'Assign Teacher'}
              </button>
            )}
            {editingId && (
              <button type="button" className="btn ghost" onClick={() => {
                setEditingId(null);
                setCls(BLANK_CLASS);
                setForm({ teacherId: '', offeringId: '', startDate: '', endDate: '', status: 'Active' });
              }}>Cancel edit</button>
            )}
          </div>
        </form>
      </div>

      <div className="card">
        <h3>Teaching Assignments{rows ? ` — ${shown.length}${shown.length !== rows.length ? ` of ${rows.length}` : ''}` : ''}</h3>
        <div className="row" style={{ marginBottom: 10 }}>
          <div>
            <label>Search</label>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Teacher, subject code or class…" />
          </div>
        </div>
        {rows === null && <p className="muted">Loading…</p>}
        {rows !== null && rows.length === 0 && (
          <p className="muted">
            No teaching assignments yet. Assign the first teacher above — the old checkbox class scopes
            keep working in parallel, so nobody loses access while you add these.
          </p>
        )}
        {rows !== null && rows.length > 0 && shown.length === 0 && <p className="muted">No assignments match this search.</p>}
        {shown.length > 0 && (
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>Teacher</th><th>Subject</th><th>Department</th><th>Programme</th>
                  <th>Session</th><th>Semester</th><th>Shift</th><th>Group</th>
                  <th>Period</th><th>Status</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => (
                  <tr key={a.id} style={a.active === false ? { opacity: 0.55 } : undefined}>
                    <td><b>{a.teacherName}</b><div className="muted" style={{ fontSize: 12 }}>{a.teacherId}{a.demoData ? ' · demo' : ''}</div></td>
                    <td><b>{a.subjectLabel}</b></td>
                    <td title={a.department}>{departmentShort(a.department)}</td>
                    <td>{a.programme}</td>
                    <td>{a.session}</td>
                    <td>{a.semester}</td>
                    <td>{a.shift}</td>
                    <td>{a.groupName ? `Group ${a.groupName}` : 'Whole class'}</td>
                    <td>{a.startDate || a.endDate ? `${a.startDate || '…'} → ${a.endDate || '…'}` : '—'}</td>
                    <td>{a.active === false ? 'Inactive' : 'Active'}{a.workloadOverride ? <div className="muted" style={{ fontSize: 12 }}>workload override</div> : null}</td>
                    <td>
                      <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button type="button" className="btn small ghost" onClick={() => edit(a)}>Edit</button>
                        {a.active !== false && (
                          <button type="button" className="btn small" onClick={() => {
                            setEditingId(null);
                            setMode('schedule');
                            setForm((f) => ({ ...f, teacherId: a.teacherId, offeringId: a.offeringId }));
                            applyOffering(offerings.find((o) => o.id === a.offeringId) || a);
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                          }}>Schedule →</button>
                        )}
                        <button type="button" className="btn small ghost" disabled={busy} onClick={() => toggleActive(a)}>
                          {a.active === false ? 'Reactivate' : 'Deactivate'}
                        </button>
                      </span>
                    </td>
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
