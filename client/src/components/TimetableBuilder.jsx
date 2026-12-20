import React, { useEffect, useState } from 'react';
import { askConfirm, askPrompt } from './ui.jsx';
import { api, departmentShort, SHIFTS, SEMESTER_VALUES, academicLists, programmesForDepartment, semestersForProgramme, fixSemesterFor } from '../api.js';
import { HelpButton } from './Help.jsx';
import { todayLocal } from './Dashboard.jsx';

/* Phase 10D — Timetable Builder. Grid modelled on the owner's paper
   date sheet: periods as columns (Morning 1-6, Evening 7-9, Friday
   timings automatic), class rows, each cell = subject code + group +
   teacher + room. Every field separate (Department / Programme /
   Session / Semester / Shift / Period / Room / Subject / Group /
   Teacher). Entries save as DRAFT first; Publish makes them live,
   generates lectures and notifies teachers. Drafts are invisible to
   teachers/students. Editing a published entry creates a revision. */

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const BLOCKS = [
  { id: 'mon-wed', label: 'Mon–Wed', days: ['Monday', 'Tuesday', 'Wednesday'] },
  { id: 'thu-sat', label: 'Thu–Sat', days: ['Thursday', 'Friday', 'Saturday'] },
];
const plusDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const classKey = (e) => [e.department, e.programme, e.session, e.semester, e.shift].join('|');
const subjectLabel = (e) => (e.subjectCode && e.subjectCode !== e.subject ? `${e.subjectCode} — ${e.subject}` : e.subject);

export function TimetableBuilder({ data }) {
  const lists = academicLists(data);
  const teachers = (data.teachers || []).filter((t) => t.active !== false);
  const subjectRecords = (data.subjects || []).filter((s) => s && typeof s === 'object' && s.active !== false);
  const [entries, setEntries] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [publications, setPublications] = useState([]);
  const [offerings, setOfferings] = useState([]);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [shift, setShift] = useState('Evening');
  const [dayView, setDayView] = useState('mon-wed'); // block id or day name
  const [filter, setFilter] = useState({ department: '', programme: '', session: '', semester: '' });
  const [showInactive, setShowInactive] = useState(false);
  const [editing, setEditing] = useState(null); // null | 'new' | entry id
  const [form, setForm] = useState(null);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  const viewDays = BLOCKS.find((b) => b.id === dayView)?.days || [dayView];
  const fridayView = viewDays.length === 1 && viewDays[0] === 'Friday';
  const templateFor = (sh, friday) => lists.periodTemplates.find((t) => t.shift === sh && t.dayType === (friday ? 'friday' : 'standard'))
    || lists.periodTemplates.find((t) => t.shift === sh);
  const periods = (templateFor(shift, fridayView) || {}).periods || [];

  async function load() {
    try {
      const [tt, off] = await Promise.all([api.get('/api/timetable'), api.get('/api/offerings').catch(() => ({ offerings: [] }))]);
      setEntries(tt.timetable || []);
      setPublications(tt.publications || []);
      setOfferings((off.offerings || []).filter((o) => o.active !== false));
    } catch (ex) { setErr(ex.message); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const visible = (entries || []).filter((e) => (showInactive || e.active !== false)
    && e.shift === shift && viewDays.includes(e.day)
    && (!filter.department || e.department === filter.department)
    && (!filter.programme || e.programme === filter.programme)
    && (!filter.session || e.session === filter.session)
    && (!filter.semester || e.semester === filter.semester));
  /* Rows: every class that has entries in view + the fully-filtered
     class (so an empty class still shows a row to click into). */
  const rowMap = new Map();
  for (const e of visible) rowMap.set(classKey(e), e);
  if (filter.department && filter.programme && filter.session && filter.semester) {
    const k = [filter.department, filter.programme, filter.session, filter.semester, shift].join('|');
    if (!rowMap.has(k)) rowMap.set(k, { department: filter.department, programme: filter.programme, session: filter.session, semester: filter.semester, shift });
  }
  const rows = [...rowMap.values()].sort((a, b) => classKey(a).localeCompare(classKey(b)));
  const drafts = (entries || []).filter((e) => e.active !== false && e.status === 'draft');

  const periodOf = (e) => {
    if (e.period) return Number(e.period);
    const hit = periods.find((p) => p.start === e.startTime);
    return hit ? Number(hit.number) : null;
  };
  const cellEntries = (row, period) => visible.filter((e) => classKey(e) === classKey(row) && periodOf(e) === Number(period.number));
  const offGrid = visible.filter((e) => !periodOf(e) || !periods.some((p) => Number(p.number) === periodOf(e)));

  function blankForm(prefill = {}) {
    const department = prefill.department || filter.department || lists.departments[0] || '';
    const programme = prefill.programme || filter.programme || programmesForDepartment(data, department)[0] || '';
    return {
      department, programme,
      session: prefill.session || filter.session || lists.sessions[0] || '',
      semester: fixSemesterFor(programme, prefill.semester || filter.semester || SEMESTER_VALUES[6]),
      shift, groupId: '', offeringId: '', subject: '', teacherId: teachers[0]?.teacherId || '',
      days: viewDays, period: prefill.period || '', startTime: prefill.startTime || '', endTime: prefill.endTime || '',
      room: '', roomId: '', lectureType: 'Theory', effectiveFrom: todayLocal(), effectiveTo: plusDays(120),
    };
  }
  function openNew(row, period) {
    const f = blankForm({ ...row, period: period ? String(period.number) : '', startTime: period?.start || '', endTime: period?.end || '' });
    setForm(f); setEditing('new'); setErr(''); setMsg('');
  }
  function openEdit(e) {
    setForm({ ...e, groupId: e.groupId || '', offeringId: e.offeringId || '', roomId: e.roomId || '', period: e.period ? String(e.period) : '', days: [e.day] });
    setEditing(e.id); setErr(''); setMsg('');
  }

  const onDept = (dept) => {
    const progs = programmesForDepartment(data, dept);
    const programme = progs.includes(form.programme) ? form.programme : (progs[0] || '');
    set({ department: dept, programme, semester: fixSemesterFor(programme, form.semester), groupId: '', offeringId: '' });
  };
  const groupChoices = form ? lists.groups.filter((g) => g.department === form.department && g.programme === form.programme
    && g.session === form.session && g.semester === form.semester && g.shift === form.shift) : [];
  const offeringChoices = form ? offerings.filter((o) => o.department === form.department && o.programme === form.programme
    && o.session === form.session && o.semester === form.semester && o.shift === form.shift
    && (o.groupId || '') === (form.groupId || '')) : [];
  /* University-wide catalogue: every active subject is selectable for
     any class — no department restriction (e.g. Islamiyat everywhere). */
  const deptSubjects = form ? subjectRecords : [];
  const onOffering = (id) => {
    const o = offerings.find((x) => x.id === id);
    if (!o) { set({ offeringId: '' }); return; }
    set({ offeringId: id, subject: o.subjectName });
  };
  const onPeriod = (period, days) => {
    const friday = (days || form.days).length === 1 && (days || form.days)[0] === 'Friday';
    const hit = ((templateFor(form.shift, friday) || {}).periods || []).find((x) => String(x.number) === String(period));
    set(hit ? { period, startTime: hit.start, endTime: hit.end } : { period });
  };

  async function save(asDraft) {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const warnings = [];
      if (editing === 'new') {
        let created = 0;
        for (const day of form.days) {
          const hit = ((templateFor(form.shift, day === 'Friday') || {}).periods || [])
            .find((x) => String(x.number) === String(form.period));
          const body = { ...form, day, status: asDraft ? 'draft' : 'published',
            ...(hit ? { startTime: hit.start, endTime: hit.end } : {}) };
          delete body.days;
          const r = await api.post('/api/timetable', body);
          if (r.warning) warnings.push(r.warning);
          created += 1;
        }
        setMsg(`${created} entr${created === 1 ? 'y' : 'ies'} saved as ${asDraft ? 'DRAFT — hidden from students/teachers until published' : 'published — lectures have been created'}.${warnings.length ? ` Note: ${warnings[0]}` : ''}`);
      } else {
        const body = { ...form, day: form.days[0] }; delete body.days; delete body.status;
        const r = await api.put(`/api/timetable/${editing}`, body);
        if (!asDraft && r.entry.status === 'draft') {
          const p = await api.post('/api/timetable/publish', { ids: [editing] });
          setMsg(`Entry published (${p.publication.id}) — lectures created and the teacher has been notified.`);
        } else {
          setMsg(r.entry.status === 'published'
            ? `Entry saved — revision ${r.entry.revision} is live; the previous revision is kept in history.`
            : 'Draft saved.');
        }
        if (r.warning) setMsg((m) => `${m} Note: ${r.warning}`);
      }
      setEditing(null); setForm(null);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  async function publishAll() {
    if (!await askConfirm(`Publish ${drafts.length} draft entr${drafts.length === 1 ? 'y' : 'ies'}?\n\nLectures will be created, teachers will be notified, and students will see the timetable.`)) return;
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/timetable/publish', {});
      setMsg(`Timetable published (${r.publication.id}): ${r.published} entries live, ${r.generation.created} lectures created. Teachers have been notified.${r.skippedApproval ? ` ${r.skippedApproval} draft(s) were skipped — pending approval, rejected, or not approved.` : ''}`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  async function archiveDrafts() {
    if (!await askConfirm(`Archive ${drafts.length} draft entr${drafts.length === 1 ? 'y' : 'ies'}?\n\nArchived entries leave all views; history is preserved and nothing is deleted.`)) return;
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/timetable/archive', { ids: drafts.map((d) => d.id), reason: 'Archived drafts from Timetable Builder' });
      setMsg(`${r.archived} draft entr${r.archived === 1 ? 'y' : 'ies'} archived.`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  const pendingApproval = (entries || []).filter((e) => e.active !== false && e.status === 'draft' && e.approvalStatus === 'pending');
  const approvedDrafts = (entries || []).filter((e) => e.active !== false && e.status === 'draft' && e.approvalStatus === 'approved');
  const rejectedDrafts = (entries || []).filter((e) => e.active !== false && e.status === 'draft' && e.approvalStatus === 'rejected');

  async function submitApproval(ids) {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/timetable/submit-approval', { ids });
      setMsg(`${r.submitted} draft entr${r.submitted === 1 ? 'y' : 'ies'} submitted for approval — pending entries cannot publish until approved.`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function decideApproval(ids, action) {
    let reason = '';
    if (action === 'reject') {
      reason = await askPrompt('Reject this timetable entry?\n\nReason (required — the submitter sees it):', '') || '';
      if (!reason.trim()) return;
    } else {
      reason = await askPrompt('Approve this timetable entry? It can then be published.\n\nNote (optional):', '') || '';
    }
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/timetable/approval-decision', { ids, action, reason: reason.trim() });
      setMsg(`${r.decided} entr${r.decided === 1 ? 'y' : 'ies'} ${action === 'approve' ? 'approved — ready to publish' : 'rejected — fix and resubmit'}.`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  async function act(e, action) {
    setErr(''); setMsg(''); setBusy(true);
    try {
      if (action === 'deactivate' && !await askConfirm(`Remove this entry?\n\n${subjectLabel(e)} — ${e.day} ${e.startTime}–${e.endTime}\nFuture Scheduled lectures that have not taken place will be removed. Lectures already held never change.`)) { setBusy(false); return; }
      await api.post(`/api/timetable/${e.id}/${action}`, {});
      setMsg(`Entry ${action === 'deactivate' ? 'removed (deactivated)' : 'reactivated'}.`);
      setEditing(null); setForm(null);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  if (entries === null && !err) return <div className="card">Loading…</div>;
  const editingEntry = editing && editing !== 'new' ? (entries || []).find((e) => e.id === editing) : null;

  return (
    <div className="card">
      <h3>Timetable Builder <HelpButton guide="timetable" /></h3>
      <p className="muted">A grid like the paper date sheet — periods in columns, classes in rows. Click an empty cell to add an entry — pick the subject from the university catalogue, the teacher and the room right here; no separate offering or assignment step. Save as <b>Draft</b> first, submit for <b>approval</b>, then <b>Publish</b> — publishing creates lectures and notifies teachers. Pending or rejected entries cannot publish. Morning has 6 lectures, Evening 3; Friday timings apply automatically.</p>
      {err && <div className="error">{err}</div>}
      {msg && <div className="ok">{msg}</div>}

      <div className="row" style={{ alignItems: 'end' }}>
        <div><label>Shift</label>
          <select value={shift} onChange={(e) => setShift(e.target.value)}>{(lists.shifts.length ? lists.shifts : SHIFTS).map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
        <div><label>Department</label>
          <select value={filter.department} onChange={(e) => setFilter((f) => ({ ...f, department: e.target.value, programme: '' }))}>
            <option value="">All departments</option>{lists.departments.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
        <div><label>Programme</label>
          <select value={filter.programme} onChange={(e) => setFilter((f) => ({ ...f, programme: e.target.value }))}>
            <option value="">All programmes</option>{programmesForDepartment(data, filter.department).map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
        <div><label>Session</label>
          <select value={filter.session} onChange={(e) => setFilter((f) => ({ ...f, session: e.target.value }))}>
            <option value="">All sessions</option>{lists.sessions.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
        <div><label>Semester</label>
          <select value={filter.semester} onChange={(e) => setFilter((f) => ({ ...f, semester: e.target.value }))}>
            <option value="">All semesters</option>{semestersForProgramme(SEMESTER_VALUES, filter.programme).map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
        <div style={{ flex: '0 0 auto' }}>
          <button className="primary" disabled={busy} onClick={() => openNew(null, null)}>+ Add Entry</button>
        </div>
      </div>

      <div className="tabs" role="tablist" aria-label="Day view">
        {BLOCKS.map((b) => (
          <button key={b.id} className={dayView === b.id ? 'active' : ''} onClick={() => setDayView(b.id)}>{b.label}</button>
        ))}
        {DAYS.map((d) => (
          <button key={d} className={dayView === d ? 'active' : ''} onClick={() => setDayView(d)}>{d.slice(0, 3)}</button>
        ))}
      </div>

      {drafts.length > 0 && (
        <div className="ok" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <span><b>{drafts.length} draft entr{drafts.length === 1 ? 'y' : 'ies'}</b> still to publish — drafts are hidden from students/teachers.
            {pendingApproval.length > 0 && <> <b>{pendingApproval.length} pending approval</b> (cannot publish yet).</>}
            {approvedDrafts.length > 0 && <> {approvedDrafts.length} approved.</>}
            {rejectedDrafts.length > 0 && <> {rejectedDrafts.length} rejected — fix and resubmit.</>}</span>
          <button className="primary" disabled={busy} onClick={publishAll}>Publish Timetable</button>
          <button className="btn" disabled={busy || drafts.every((d) => d.approvalStatus === 'pending')}
            onClick={() => submitApproval(drafts.filter((d) => d.approvalStatus !== 'pending').map((d) => d.id))}>Submit Drafts for Approval</button>
          <button className="btn ghost" disabled={busy} onClick={archiveDrafts}>Archive Drafts</button>
        </div>
      )}
      {pendingApproval.length > 0 && (
        <div className="card" style={{ margin: '12px 0', padding: 12 }}>
          <h4 style={{ margin: '0 0 6px' }}>Timetable Approval Queue — {pendingApproval.length} pending</h4>
          <p className="muted" style={{ marginTop: 0 }}>Approve entries that are fit to publish, or reject with a reason. Pending and rejected entries never publish; editing an entry resets its approval.</p>
          {pendingApproval.map((e) => (
            <div className="roster-item" key={e.id}>
              <div><b>{subjectLabel(e)}</b> <span className="muted">{e.programme} Sem {e.semester} · {e.shift} · {e.day} {e.startTime}–{e.endTime} · {e.teacherName}{e.room ? ` · Room ${e.room}` : ''}</span>
                <br /><span className="muted">Submitted by {e.approvalSubmittedBy || '—'}{e.approvalSubmittedAt ? ` · ${String(e.approvalSubmittedAt).slice(0, 16).replace('T', ' ')}` : ''}</span></div>
              <span style={{ display: 'inline-flex', gap: 6 }}>
                <button type="button" className="btn small green" disabled={busy} onClick={() => decideApproval([e.id], 'approve')}>Approve</button>
                <button type="button" className="btn small red" disabled={busy} onClick={() => decideApproval([e.id], 'reject')}>Reject</button>
                <button type="button" className="btn small ghost" disabled={busy} onClick={() => openEdit(e)}>View</button>
              </span>
            </div>
          ))}
          {pendingApproval.length > 1 && (
            <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn green" disabled={busy} onClick={() => decideApproval(pendingApproval.map((e) => e.id), 'approve')}>Approve All Pending</button>
            </p>
          )}
        </div>
      )}
      {rejectedDrafts.length > 0 && (
        <p className="muted">Rejected: {rejectedDrafts.map((e) => `${subjectLabel(e)} (${e.day} ${e.startTime}) — ${e.approvalDecisionReason || 'no reason recorded'} (by ${e.approvalDecidedBy || '—'})`).join('; ')}</p>
      )}
      {publications.length > 0 && (
        <p className="muted" style={{ fontSize: 12.5 }}>
          Last published: {publications[0].id} · {String(publications[0].at).slice(0, 16).replace('T', ' ')} · {publications[0].by} · {publications[0].count} entries
        </p>
      )}

      <div className="tbl-wrap tt-grid-wrap">
        <table className="tt-grid">
          <thead>
            <tr>
              <th>Class</th>
              {periods.map((p) => (
                <th key={p.number}>Period {p.number}<br /><span className="muted">{p.start}–{p.end}{fridayView ? ' (Fri)' : ''}</span></th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={classKey(row)}>
                <td className="tt-class">
                  <b>{row.programme}</b><br />
                  <span className="muted" title={row.department}>{departmentShort(row.department)}<br />{row.session} · Sem {row.semester} · {row.shift}</span>
                </td>
                {periods.map((p) => {
                  const cell = cellEntries(row, p);
                  return (
                    <td key={p.number} className={cell.length ? 'tt-cell filled' : 'tt-cell empty'}
                      onClick={() => { if (!cell.length) openNew(row, p); }}
                      title={cell.length ? '' : 'Click to add entry'}>
                      {cell.length === 0 && <span className="tt-plus">+</span>}
                      {cell.map((e) => (
                        <button type="button" key={e.id} className={`tt-entry ${e.status === 'draft' ? 'draft' : ''} ${e.active === false ? 'inactive' : ''}`}
                          onClick={(ev) => { ev.stopPropagation(); openEdit(e); }}>
                          <b>{e.subjectCode || e.subject}</b>
                          <br /><span>{e.teacherName}</span>
                          {e.room && <><br /><span className="muted">Room {e.room}</span></>}
                          {e.lectureType === 'Practical' && <><br /><span className="chip none">Practical</span></>}
                          {e.status === 'draft' && <><br /><span className="chip leave">Draft</span></>}
                          {e.approvalStatus === 'pending' && <><br /><span className="chip warn">Pending approval</span></>}
                          {e.approvalStatus === 'approved' && e.status === 'draft' && <><br /><span className="chip present">Approved</span></>}
                          {e.approvalStatus === 'rejected' && <><br /><span className="chip absent">Rejected</span></>}
                          {viewDays.length > 1 && <><br /><span className="muted">{e.day.slice(0, 3)} {e.startTime}–{e.endTime}</span></>}
                        </button>
                      ))}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && (
        <p className="muted">There are no timetable entries yet. Select a class above (Department, Programme, Session, Semester) to show its row — then click an empty cell to add the first entry, or tap "+ Add Entry".</p>
      )}
      {offGrid.length > 0 && (
        <p className="muted" style={{ fontSize: 12.5 }}>{offGrid.length} entr{offGrid.length === 1 ? 'y' : 'ies'} at a custom time (outside the period grid): {offGrid.map((e) => `${subjectLabel(e)} ${e.day} ${e.startTime}`).join('; ')}</p>
      )}
      <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontWeight: 400, marginTop: 8, whiteSpace: 'nowrap', width: 'auto' }}>
        <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
        Also show removed (inactive) entries
      </label>

      {editing !== null && form && (
        <div style={{ background: 'var(--panel2, #f6f8fb)', border: '1px solid var(--line, #dde3ec)', borderRadius: 10, padding: 12, margin: '14px 0' }}>
          <b>{editing === 'new' ? 'New Timetable Entry' : `Edit Entry ${editing}${editingEntry ? ` — ${editingEntry.status === 'draft' ? 'Draft' : `Published · Revision ${editingEntry.revision}`}` : ''}`}</b>
          <div className="row" style={{ alignItems: 'end', marginTop: 8 }}>
            <div><label>Department</label>
              <select value={form.department} onChange={(e) => onDept(e.target.value)}>{lists.departments.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
            <div><label>Programme</label>
              <select value={form.programme} onChange={(e) => set({ programme: e.target.value, semester: fixSemesterFor(e.target.value, form.semester), groupId: '', offeringId: '' })}>
                {programmesForDepartment(data, form.department).map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
            <div><label>Session</label>
              <select value={form.session} onChange={(e) => set({ session: e.target.value, groupId: '', offeringId: '' })}>{lists.sessions.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
            <div><label>Semester</label>
              <select value={form.semester} onChange={(e) => set({ semester: e.target.value, groupId: '', offeringId: '' })}>
                {semestersForProgramme(SEMESTER_VALUES, form.programme).map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
            <div><label>Shift</label>
              <select value={form.shift} onChange={(e) => set({ shift: e.target.value, groupId: '', offeringId: '', period: '' })}>
                {(lists.shifts.length ? lists.shifts : SHIFTS).map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
          </div>
          <div className="row" style={{ alignItems: 'end' }}>
            <div><label>Subject (university catalogue)</label>
              <select value={form.subject} onChange={(e) => set({ subject: e.target.value })}>
                <option value="">Select subject…</option>
                {[...new Set([...deptSubjects.map((s) => s.name), form.subject].filter(Boolean))].map((name) => {
                  const rec = deptSubjects.find((x) => x.name === name);
                  return <option key={name} value={name}>{rec && rec.code && rec.code !== name ? `${rec.code} — ${name}` : name}</option>;
                })}
              </select></div>
            <div><label>Teacher</label>
              <select value={form.teacherId} onChange={(e) => set({ teacherId: e.target.value })}>
                {teachers.map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
                {form.teacherId && !teachers.some((t) => t.teacherId === form.teacherId) && (
                  <option value={form.teacherId}>{form.teacherName || form.teacherId}</option>
                )}
              </select></div>
            <div><label>Lecture Type</label>
              <select value={form.lectureType || 'Theory'} onChange={(e) => set({ lectureType: e.target.value })}>
                <option>Theory</option><option>Practical</option><option>Lab</option><option>Tutorial</option></select></div>
            <div><label>Lecture Units</label>
              <input type="number" min="1" max="8" value={form.lectureUnits || ''} placeholder="Auto by duration" onChange={(e) => set({ lectureUnits: e.target.value })} /></div>
          </div>
          <div className="row" style={{ alignItems: 'end' }}>
            {editing === 'new' ? (
              <div style={{ flex: 2 }}><label>Days (day-block)</label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button type="button" className="btn small ghost" onClick={() => set({ days: BLOCKS[0].days })}>Mon–Wed</button>
                  <button type="button" className="btn small ghost" onClick={() => set({ days: BLOCKS[1].days })}>Thu–Sat</button>
                  {DAYS.map((d) => (
                    <label key={d} style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
                      <input type="checkbox" checked={(form.days || []).includes(d)}
                        onChange={(e) => set({ days: e.target.checked ? [...(form.days || []), d] : (form.days || []).filter((x) => x !== d) })} />
                      {d.slice(0, 3)}
                    </label>
                  ))}
                </div>
                <span className="muted" style={{ fontSize: 12.5 }}>Evening: one set of subjects Mon–Wed, the next set Thu–Sat. Friday timings apply automatically.</span>
              </div>
            ) : (
              <div><label>Day</label>
                <select value={form.days[0]} onChange={(e) => { set({ days: [e.target.value] }); onPeriod(form.period, [e.target.value]); }}>
                  {DAYS.map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
            )}
            <div><label>Period</label>
              <select value={form.period || ''} onChange={(e) => onPeriod(e.target.value)}>
                <option value="">Custom time</option>
                {((templateFor(form.shift, form.days.length === 1 && form.days[0] === 'Friday') || {}).periods || []).map((x) => (
                  <option key={x.number} value={x.number}>Period {x.number} ({x.start}–{x.end})</option>
                ))}
              </select></div>
            <div><label>Start Time</label>
              <input type="time" value={form.startTime} onChange={(e) => set({ startTime: e.target.value })} /></div>
            <div><label>End Time</label>
              <input type="time" value={form.endTime} onChange={(e) => set({ endTime: e.target.value })} /></div>
            <div><label>Room (exact classroom)</label>
              <input value={form.room || ''} onChange={(e) => {
                const name = e.target.value;
                const matches = lists.rooms.filter((r) => String(r.name).trim().toLowerCase() === name.trim().toLowerCase());
                set({ room: name, roomId: matches.length === 1 ? matches[0].id : '' });
              }} placeholder="e.g. 24" list="rollsync-rooms" />
              <datalist id="rollsync-rooms">{lists.rooms.map((r) => <option key={r.id} value={r.name}>{r.type} · {r.id}</option>)}</datalist>
              <span className="muted" style={{ fontSize: 12 }}>{form.roomId ? `Classroom ID ${form.roomId} — room conflicts and GPS use this ID.` : 'Pick a room from Academic Setup so conflicts and GPS use its unique ID.'}</span></div>
          </div>
          <div className="row" style={{ alignItems: 'end' }}>
            <div><label>Effective From</label>
              <input type="date" value={form.effectiveFrom} onChange={(e) => set({ effectiveFrom: e.target.value })} /></div>
            <div><label>Effective To</label>
              <input type="date" value={form.effectiveTo} onChange={(e) => set({ effectiveTo: e.target.value })} /></div>
          </div>
          {editingEntry && editingEntry.revisions && editingEntry.revisions.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <b>Revision history</b>
              <ul className="muted" style={{ fontSize: 12.5, margin: '4px 0' }}>
                {editingEntry.revisions.map((r, i) => (
                  <li key={i}>Revision {r.revision}: {subjectLabel(r)} — {r.day} {r.startTime}–{r.endTime}, {r.teacherName}{r.room ? `, Room ${r.room}` : ''} (superseded {String(r.supersededAt || '').slice(0, 16).replace('T', ' ')} by {r.supersededBy || '—'})</li>
                ))}
              </ul>
            </div>
          )}
          <p style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" disabled={busy} onClick={() => save(true)}>{busy ? 'Saving…' : 'Save as Draft'}</button>
            <button className="primary" disabled={busy} onClick={() => save(false)}>{busy ? 'Saving…' : 'Save & Publish'}</button>
            <button disabled={busy} onClick={() => { setEditing(null); setForm(null); }}>Cancel</button>
            {editingEntry && (
              <button disabled={busy} onClick={() => { setForm({ ...form, days: [form.days[0]] }); setEditing('new'); setMsg('Copying this entry — change the day, period or class, then save.'); }}>Copy Entry</button>
            )}
            {editingEntry && editingEntry.active !== false && (
              <button className="btn red" disabled={busy} onClick={() => act(editingEntry, 'deactivate')}>Remove Entry</button>
            )}
            {editingEntry && editingEntry.active === false && (
              <button className="btn green" disabled={busy} onClick={() => act(editingEntry, 'reactivate')}>Reactivate</button>
            )}
            {editingEntry && editingEntry.status === 'draft' && editingEntry.approvalStatus !== 'pending' && (
              <button className="btn" disabled={busy} onClick={() => submitApproval([editingEntry.id])}>Submit for Approval</button>
            )}
            {editingEntry && editingEntry.approvalStatus === 'pending' && (<>
              <button className="btn green" disabled={busy} onClick={() => decideApproval([editingEntry.id], 'approve')}>Approve</button>
              <button className="btn red" disabled={busy} onClick={() => decideApproval([editingEntry.id], 'reject')}>Reject</button>
            </>)}
          </p>
        </div>
      )}
    </div>
  );
}

/* Published timetable for teacher/student (drafts never reach here —
   the server filters them out of /api/timetable/mine). */
export function MyTimetable({ role }) {
  const [entries, setEntries] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [err, setErr] = useState('');
  const [sheet, setSheet] = useState(null);
  const [sheetParams, setSheetParams] = useState(null);
  const [dayIdx, setDayIdx] = useState(() => Math.min((new Date().getDay() + 6) % 7, 5));
  const [weekly, setWeekly] = useState(false);
  useEffect(() => {
    api.get('/api/timetable/mine').then((r) => { setEntries(r.timetable || []); setTemplates(r.periodTemplates || []); }).catch((ex) => setErr(ex.message));
  }, []);
  async function showSheet() {
    try {
      const first = (entries || [])[0] || {};
      const params = role === 'student' ? {} : { session: first.session, semester: first.semester, shift: first.shift };
      const r = await api.get(`/api/timetable/semester?${new URLSearchParams(params)}`);
      setSheet(r.sheet); setSheetParams(params);
    } catch (ex) { setErr(ex.message); }
  }
  if (entries === null && !err) return <div className="card">Loading…</div>;
  const byDay = DAYS.map((d) => [d, (entries || []).filter((e) => e.day === d)]).filter(([, l]) => l.length);
  return (
    <div className="card">
      <h3>{role === 'teacher' ? 'My Weekly Teaching Schedule' : 'My Weekly Timetable'} <HelpButton guide="myTimetable" /></h3>
      <p className="muted">{role === 'teacher'
        ? 'Your published teaching schedule from Monday to Saturday. Draft timetables are not shown here.'
        : 'The published timetable for your class, Monday to Saturday. Only the published timetable is shown.'}</p>
      {err && <div className="error">{err}</div>}
      {byDay.length === 0 && !err && <p className="muted">There is no published timetable yet. It will appear here once the Admin/HOD publishes one.</p>}
      {(() => {
        const todayName = DAYS[(new Date().getDay() + 6) % 7];
        const todays = (entries || []).filter((e) => e.day === todayName)
          .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)));
        const now = `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}`;
        const next = todays.find((e) => e.endTime > now);
        return todays.length ? (
          <p className="ok" style={{ marginTop: 10 }}>
            <b>Today ({todayName}):</b> {todays.map((e) => `${subjectLabel(e)} ${e.startTime}–${e.endTime}${e.room ? ` (Room ${e.room})` : ''}`).join(' · ')}
            {next ? <><br /><b>Next lecture:</b> {subjectLabel(next)} at {next.startTime}{next.room ? `, Room ${next.room}` : ''}.</> : <><br />All of today's lectures are finished.</>}
          </p>
        ) : null;
      })()}
      {(entries || []).length > 0 && (
        <p className="no-print" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          {!sheet && <button type="button" className="btn" onClick={showSheet}>View Full Semester Timetable</button>}
          {sheet && <>
            <button type="button" className="btn" onClick={() => window.print()}>Print Timetable (A4 Landscape)</button>
            <button type="button" className="btn secondary" onClick={() => downloadSheet(sheetParams, 'pdf').catch((ex) => setErr(ex.message))}>Download PDF</button>
            <button type="button" className="btn secondary" onClick={() => downloadSheet(sheetParams, 'csv').catch((ex) => setErr(ex.message))}>Download CSV</button>
            <button type="button" className="btn secondary" onClick={() => downloadSheet(sheetParams, 'xlsx').catch((ex) => setErr(ex.message))}>Download Excel</button>
            <button type="button" className="btn ghost" onClick={() => setSheet(null)}>Close Timetable</button>
          </>}
        </p>
      )}
      {sheet && <SemesterSheet sheet={sheet} />}
      {(entries || []).length > 0 && (
        <div className="tt-mobile no-print">
          <div className="tt-day-nav">
            <button aria-label="Previous day" onClick={() => setDayIdx((dayIdx + 5) % 6)}>‹</button>
            <b>{DAYS[dayIdx]}{DAYS[dayIdx] === DAYS[(new Date().getDay() + 6) % 7] ? ' (Today)' : ''}</b>
            <button aria-label="Next day" onClick={() => setDayIdx((dayIdx + 1) % 6)}>›</button>
          </div>
          {(entries || []).filter((e) => e.day === DAYS[dayIdx])
            .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)))
            .map((e) => (
              <div key={e.id} className="tt-lecture-card">
                <div className="tt-lc-time">{e.startTime}–{e.endTime}{e.period ? ` · Period ${e.period}` : ''}</div>
                <div className="tt-lc-subject">{subjectLabel(e)}</div>
                <div className="muted">{role === 'teacher' ? `${e.programme} · Sem ${e.semester} · ${e.shift}` : e.teacherName}{e.room ? ` · Room ${e.room}` : ''} · {e.lectureType || 'Theory'}</div>
              </div>
            ))}
          {(entries || []).filter((e) => e.day === DAYS[dayIdx]).length === 0 && (
            <p className="muted">No lectures scheduled for {DAYS[dayIdx]}.</p>
          )}
          <p><button className="btn small ghost" onClick={() => setWeekly(!weekly)}>{weekly ? 'Hide weekly overview' : 'View weekly overview'}</button></p>
        </div>
      )}

      <div className={`tt-weekly ${weekly ? 'show' : ''}`}>
      {(entries || []).length > 0 && (() => {
        const shift = (entries || [])[0]?.shift;
        const std = templates.find((t) => t.shift === shift && t.dayType === 'standard') || templates.find((t) => t.shift === shift);
        const fri = templates.find((t) => t.shift === shift && t.dayType === 'friday');
        const periodNums = [...new Set([...(std?.periods || []), ...(fri?.periods || [])].map((x) => Number(x.number))
          .concat((entries || []).map((e) => Number(e.period)).filter(Boolean)))].sort((a, b) => a - b);
        const cols = periodNums.length ? periodNums : [1];
        const timeFor = (day, n) => {
          const t = day === 'Friday' && fri ? fri : std;
          const hit = (t?.periods || []).find((x) => Number(x.number) === n);
          return hit ? `${hit.start}–${hit.end}` : '';
        };
        return (
          <div className="tbl-wrap" style={{ marginTop: 14 }}>
            <table className="tt-week-grid">
              <thead><tr><th>Day</th>{cols.map((n) => <th key={n}>Period {n}<br /><span className="muted" style={{ fontWeight: 400 }}>{timeFor('Monday', n)}</span></th>)}</tr></thead>
              <tbody>
                {DAYS.map((day) => (
                  <tr key={day}>
                    <td><b>{day}</b>{day === 'Friday' && fri ? <><br /><span className="muted">Friday timing</span></> : null}</td>
                    {cols.map((n) => {
                      const cell = (entries || []).filter((e) => e.day === day && Number(e.period) === n);
                      return <td key={n} style={{ verticalAlign: 'top', minWidth: 130 }}>
                        {cell.length ? cell.map((e) => (
                          <div key={e.id} style={{ borderLeft: '3px solid var(--teal,#159b79)', paddingLeft: 6, marginBottom: 6 }}>
                            <b>{e.subjectCode || e.subject}</b><br />{e.subject}<br />
                            <span className="muted">{role === 'teacher' ? `${e.programme} · Sem ${e.semester}` : e.teacherName}
                            {e.room ? ` · Room ${e.room}` : ''} · {e.lectureType || 'Theory'}
                            <br />{e.startTime}–{e.endTime}{e.lectureUnits ? ` · ${e.lectureUnits} unit${e.lectureUnits > 1 ? 's' : ''}` : ''}</span>
                          </div>)) : <span className="muted">Free Period{timeFor(day, n) ? <><br />{timeFor(day, n)}</> : null}</span>}
                      </td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })()}
      </div>
    </div>
  );
}

/* ===== Semester timetable sheet (printed college layout) ===== */
export function SemesterSheet({ sheet }) {
  const [day, setDay] = useState('All');
  if (!sheet) return null;
  const periods = day === 'Friday' && sheet.fridayPeriods.length ? sheet.fridayPeriods : sheet.periods;
  const subjectRows = (sheet.subjectRows || []).map((row) => ({
    ...row,
    cells: Object.fromEntries(Object.entries(row.cells || {}).map(([k, list]) => [k, day === 'All' ? list : list.filter((c) => c.day === day)])),
  })).filter((row) => day === 'All' || Object.values(row.cells).some((l) => l.length));
  return (
    <div className="tt-sheet print-area">
      <div className="tt-sheet-head">
        <div className="tt-sheet-sem">BS — Semester {sheet.semester} ({sheet.shift})<br /><span>{sheet.session}</span></div>
        <div className="tt-sheet-college">{sheet.college.toUpperCase()}
          {sheet.publishedAt && <span> ({String(sheet.publishedAt).slice(0, 10).split('-').reverse().join('-')})</span>}
          <div className="tt-sheet-sub">{sheet.programme || 'All Programmes'}{sheet.department ? ` · ${sheet.department}` : ''} · {sheet.status === 'draft' ? 'Draft preview' : 'Published'}{sheet.version ? ` · Version ${sheet.version}` : ''}{day !== 'All' ? ` · ${day}` : ' · Monday–Saturday'}</div>
        </div>
      </div>
      <div className="no-print" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '10px 0' }} role="tablist" aria-label="Timetable day">
        {['All', ...DAYS].map((d) => (
          <button key={d} type="button" role="tab" aria-selected={day === d}
            className={`btn small ${day === d ? '' : 'ghost'}`} onClick={() => setDay(d)}>{d === 'All' ? 'All Week' : d}</button>
        ))}
        {day === 'Friday' && <span className="muted" style={{ alignSelf: 'center' }}>Friday timings shown in the period headers.</span>}
      </div>
      <div className="tbl-wrap">
        <table className="tt-sheet-table">
          <thead>
            <tr>
              <th>No.</th><th>Subject</th><th>Class / Teacher</th>
              {periods.map((p) => <th key={p.number}>{p.start}–{p.end}<br /><span>Period {p.number}</span></th>)}
            </tr>
          </thead>
          <tbody>
            {subjectRows.map((row, i) => (
              <tr key={`${row.subjectCode}|${row.teacherId}|${row.programme}`}>
                <td>{i + 1}</td>
                <td><b>{row.subjectCode}</b><br /><span className="muted">{row.subject}{row.creditHours ? ` · ${row.creditHours} Cr Hr` : ''} · {row.lectureType}</span></td>
                <td>{row.programme}<br /><span className="muted" title={row.department}>{departmentShort(row.department)} · {row.teacherName}</span></td>
                {periods.map((p) => (
                  <td key={p.number}>
                    {(row.cells[String(p.number)] || []).map((c) => (
                      <div key={c.entryId} className="tt-sheet-cell">
                        <b>{day === 'All' ? c.day.slice(0, 3) : ''}</b> {c.startTime}–{c.endTime}
                        {c.room ? <span className="muted"> · Room {c.room}</span> : null}
                      </div>
                    ))}
                  </td>
                ))}
              </tr>
            ))}
            {subjectRows.length === 0 && <tr><td colSpan={3 + periods.length}>No timetable entries{day !== 'All' ? ` on ${day}` : ''} for this semester yet.</td></tr>}
            {sheet.fridayPeriods.length > 0 && day !== 'Friday' && (
              <tr className="tt-friday">
                <td colSpan={3}>FRIDAY TIMING</td>
                {sheet.periods.map((p, i) => <td key={p.number}>{sheet.fridayPeriods[i] ? `${sheet.fridayPeriods[i].start}–${sheet.fridayPeriods[i].end}` : ''}</td>)}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="tt-sheet-foot">
        {sheet.publishedBy && <span>Prepared / published by: <b>{sheet.publishedBy}</b></span>}
        {sheet.approvedBy && <span>Approved by: <b>{sheet.approvedBy}</b></span>}
        <span>Generated by RollSync from the published timetable records.</span>
      </div>
    </div>
  );
}

async function downloadSheet(params, format) {
  const qs = new URLSearchParams({ ...params, format }).toString();
  const { blob, filename } = await api.download(`/api/timetable/semester/export?${qs}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ===== Admin/HOD Timetable Management dashboard ===== */
export function TimetableManagement({ data }) {
  const lists = academicLists(data);
  const [mgmt, setMgmt] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState({ session: '', semester: '', shift: '', department: '', programme: '', status: '' });
  const [sheet, setSheet] = useState(null);
  const [sheetParams, setSheetParams] = useState(null);
  const [copyForm, setCopyForm] = useState(null);

  async function load(f = filter) {
    try {
      const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
      setMgmt(await api.get(`/api/timetable/management${qs ? `?${qs}` : ''}`));
    } catch (ex) { setErr(ex.message); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const applyFilter = (patch) => { const f = { ...filter, ...patch }; setFilter(f); load(f); };

  async function preview(doc, status = 'published') {
    setErr(''); setBusy(true);
    try {
      const params = { session: doc.session, semester: doc.semester, shift: doc.shift, status };
      const r = await api.get(`/api/timetable/semester?${new URLSearchParams(params)}`);
      setSheet(r.sheet); setSheetParams(params);
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function validate() {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/timetable/validate', {});
      setMsg(r.checked === 0 ? 'No draft entries to validate.'
        : r.canPublish ? `Validation passed for ${r.checked} draft entries — no critical conflicts.`
          : `Validation found ${r.critical} critical conflict(s) — publishing is blocked until they are fixed.`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function copy() {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/timetable/copy', copyForm);
      setMsg(`Copied as draft: ${r.created} entries created${r.skipped.length ? `, ${r.skipped.length} skipped (${r.skipped[0].reason})` : ''}. Review in the builder, validate, then publish.`);
      setCopyForm(null); await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }

  if (!mgmt && !err) return <div className="card">Loading…</div>;
  const s = mgmt?.stats || {};
  const stat = (n, l) => <div className="tt-stat"><div className="tt-stat-n">{n ?? 0}</div><div className="tt-stat-l">{l}</div></div>;
  return (
    <div className="card">
      <h3>Timetable Management</h3>
      <p className="muted">Semester-wise timetables: draft, validate, preview and publish. Publishing distributes automatically — every student of that semester sees it in their portal and teachers see their lectures. Critical conflicts block publishing.</p>
      {err && <div className="error">{err}</div>}
      {msg && <div className="ok">{msg}</div>}
      <div className="tt-stats">
        {stat(s.publishedTimetables, 'Published timetables')}
        {stat(s.draftTimetables, 'Draft timetables')}
        {stat(s.activeSemesters, 'Active semesters')}
        {stat(s.scheduledLectures, 'Scheduled lectures')}
        {stat(s.criticalConflicts, 'Critical conflicts')}
        {stat(s.unscheduledSubjects ?? s.unassignedOfferings, 'Subjects not scheduled')}
        {stat(s.archivedEntries, 'Archived entries')}
      </div>
      <div className="row" style={{ alignItems: 'end' }}>
        <div><label>Session</label><select value={filter.session} onChange={(e) => applyFilter({ session: e.target.value })}>
          <option value="">All sessions</option>{lists.sessions.map((d) => <option key={d}>{d}</option>)}</select></div>
        <div><label>Semester</label><select value={filter.semester} onChange={(e) => applyFilter({ semester: e.target.value })}>
          <option value="">All semesters</option>{SEMESTER_VALUES.map((d) => <option key={d}>{d}</option>)}</select></div>
        <div><label>Shift</label><select value={filter.shift} onChange={(e) => applyFilter({ shift: e.target.value })}>
          <option value="">All shifts</option>{(lists.shifts.length ? lists.shifts : SHIFTS).map((d) => <option key={d}>{d}</option>)}</select></div>
        <div><label>Department</label><select value={filter.department} onChange={(e) => applyFilter({ department: e.target.value, programme: '' })}>
          <option value="">All departments</option>{lists.departments.map((d) => <option key={d}>{d}</option>)}</select></div>
        <div><label>Status</label><select value={filter.status} onChange={(e) => applyFilter({ status: e.target.value })}>
          <option value="">All</option><option value="published">Published</option><option value="draft">Draft</option></select></div>
        <div style={{ flex: '0 0 auto' }}><button disabled={busy} onClick={validate}>Validate Drafts</button></div>
      </div>

      <div className="tbl-wrap" style={{ marginTop: 12 }}>
        <table>
          <thead><tr><th>Semester Timetable</th><th>Programmes</th><th>Entries</th><th>Status</th><th>Version</th><th>Last Published</th><th>Actions</th></tr></thead>
          <tbody>
            {(mgmt?.documents || []).map((d) => (
              <tr key={`${d.session}|${d.semester}|${d.shift}`}>
                <td><b>Semester {d.semester} ({d.shift})</b><br /><span className="muted">{d.session}</span></td>
                <td>{d.programmes.join(', ')}</td>
                <td>{d.published} published{d.draft ? ` · ${d.draft} draft` : ''}</td>
                <td><span className={`chip ${d.status === 'published' ? 'present' : 'leave'}`}>{d.status}</span></td>
                <td>{d.version || '—'}</td>
                <td>{d.publishedAt ? String(d.publishedAt).slice(0, 10) : '—'}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button className="btn small" disabled={busy} onClick={() => preview(d)}>Preview</button>{' '}
                  {d.draft > 0 && <button className="btn small" disabled={busy} onClick={() => preview(d, 'draft')}>Draft Preview</button>}{' '}
                  <button className="btn small ghost" disabled={busy} onClick={() => setCopyForm({
                    from: { session: d.session, semester: d.semester, shift: d.shift },
                    to: { session: d.session, semester: d.semester, shift: d.shift },
                    effectiveFrom: todayLocal(), effectiveTo: plusDays(120),
                  })}>Copy…</button>
                </td>
              </tr>
            ))}
            {(mgmt?.documents || []).length === 0 && <tr><td colSpan={7}>No timetables yet — add entries in the builder below, save as draft, then publish.</td></tr>}
          </tbody>
        </table>
      </div>

      {copyForm && (
        <div style={{ background: 'var(--panel2, #f6f8fb)', border: '1px solid var(--line, #dde3ec)', borderRadius: 10, padding: 12, marginTop: 12 }}>
          <b>Copy timetable as draft</b>
          <p className="muted" style={{ margin: '4px 0' }}>From Semester {copyForm.from.semester} ({copyForm.from.session}, {copyForm.from.shift}). The copy is a draft — validate and approve before publishing.</p>
          <div className="row" style={{ alignItems: 'end' }}>
            <div><label>Target Session</label><select value={copyForm.to.session} onChange={(e) => setCopyForm((c) => ({ ...c, to: { ...c.to, session: e.target.value } }))}>
              {lists.sessions.map((d) => <option key={d}>{d}</option>)}</select></div>
            <div><label>Target Semester</label><select value={copyForm.to.semester} onChange={(e) => setCopyForm((c) => ({ ...c, to: { ...c.to, semester: e.target.value } }))}>
              {SEMESTER_VALUES.map((d) => <option key={d}>{d}</option>)}</select></div>
            <div><label>Effective From</label><input type="date" value={copyForm.effectiveFrom} onChange={(e) => setCopyForm((c) => ({ ...c, effectiveFrom: e.target.value }))} /></div>
            <div><label>Effective To</label><input type="date" value={copyForm.effectiveTo} onChange={(e) => setCopyForm((c) => ({ ...c, effectiveTo: e.target.value }))} /></div>
            <div style={{ flex: '0 0 auto' }}>
              <button className="primary" disabled={busy} onClick={copy}>Copy as Draft</button>{' '}
              <button disabled={busy} onClick={() => setCopyForm(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {mgmt?.creditPlan && (
        <div style={{ marginTop: 18 }}>
          <b>Semester Lecture Planning — Credit Hours</b>
          <p className="muted" style={{ margin: '4px 0' }}>
            1 credit hour = {mgmt.creditPlan.lectureUnitsPerCreditHour} lecture units · Teaching weeks: {mgmt.creditPlan.teachingWeeks}.{' '}
            <button className="btn small ghost no-print" disabled={busy} onClick={async () => {
              const v = await askPrompt('Teaching weeks in the semester (1-52):', String(mgmt.creditPlan.teachingWeeks));
              if (v === null) return;
              try { setBusy(true); await api.post('/api/settings', { teachingWeeks: Number(v) }); setMsg('Teaching weeks updated.'); await load(); }
              catch (ex) { setErr(ex.message); } finally { setBusy(false); }
            }}>Change Teaching Weeks</button>
            Completed units count only closed lectures; cancelled lectures never count.
          </p>
          <p className="no-print" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {[['allocation', 'Allocation CSV'], ['completion', 'Completion CSV'], ['shortfall', 'Shortfall CSV'], ['workload', 'Workload CSV'], ['utilization', 'Room Utilization CSV']].map(([r, label]) => (
              <button key={r} className="btn small secondary" disabled={busy} onClick={async () => {
                try { const { blob, filename } = await api.download(`/api/timetable/credit-plan/export?report=${r}&format=csv`);
                  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
                  setTimeout(() => URL.revokeObjectURL(url), 4000); } catch (ex) { setErr(ex.message); }
              }}>{label}</button>
            ))}
            <button className="btn small secondary" disabled={busy} onClick={async () => {
              try { const { blob, filename } = await api.download('/api/timetable/credit-plan/export?report=completion&format=pdf');
                const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
                setTimeout(() => URL.revokeObjectURL(url), 4000); } catch (ex) { setErr(ex.message); }
            }}>Completion PDF</button>
          </p>
          <div className="tbl-wrap">
            <table>
              <thead><tr><th>Subject</th><th>Class</th><th>Cr Hr</th><th>Required</th><th>Weekly</th><th>Scheduled</th><th>Completed</th><th>Remaining</th><th>Progress</th><th>Teacher / Room</th><th>Status</th></tr></thead>
              <tbody>
                {(mgmt.creditPlan.rows || []).map((r, i) => (
                  <tr key={i}>
                    <td><b>{r.subjectCode || r.subject}</b><br /><span className="muted">{r.subject} · {r.lectureType}</span></td>
                    <td>{r.programme} · Sem {r.semester}<br /><span className="muted">{r.session} · {r.shift}</span></td>
                    <td>{r.creditHours ?? '—'}</td><td>{r.requiredUnits ?? '—'}</td>
                    <td>{r.weeklyUnits}{r.weeklyTarget !== null ? <span className="muted"> / {r.weeklyTarget}</span> : null}</td>
                    <td>{r.scheduledUnits}</td><td>{r.completedUnits}</td><td>{r.remainingUnits ?? '—'}</td>
                    <td>{r.progressPercent === null ? '—' : `${r.progressPercent}%`}</td>
                    <td>{r.teachers.join(', ')}<br /><span className="muted">{r.rooms.length ? `Room ${r.rooms.join(', ')}` : 'No room'}</span></td>
                    <td>{r.warning ? <span className="chip leave">{r.warning}</span> : <span className="chip present">On target</span>}</td>
                  </tr>
                ))}
                {(mgmt.creditPlan.rows || []).length === 0 && <tr><td colSpan={11}>No timetable entries yet — add entries in the builder to see credit-hour planning.</td></tr>}
              </tbody>
            </table>
          </div>
          {(mgmt.creditPlan.workload || []).length > 0 && (
            <p className="muted" style={{ marginTop: 8 }}>Teacher workload (weekly units): {mgmt.creditPlan.workload.map((w) => `${w.teacherName} ${w.weeklyUnits}`).join(' · ')}</p>
          )}
          {(mgmt.creditPlan.roomUtilization || []).length > 0 && (
            <p className="muted">Room utilization (weekly units): {mgmt.creditPlan.roomUtilization.map((r) => `Room ${r.room} ${r.weeklyUnits}`).join(' · ')}</p>
          )}
        </div>
      )}

      {(mgmt?.conflicts || []).length > 0 && (
        <div style={{ marginTop: 14 }}>
          <b>Conflicts &amp; warnings</b>
          <ul style={{ margin: '6px 0', paddingLeft: 18 }}>
            {mgmt.conflicts.slice(0, 20).map((c, i) => (
              <li key={i} className={c.severity === 'critical' ? '' : 'muted'}>
                <span className={`chip ${c.severity === 'critical' ? 'absent' : 'leave'}`}>{c.severity}</span> {c.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(mgmt?.unassignedOfferings || []).length > 0 && (
        <p className="muted" style={{ marginTop: 10 }}>Subjects with no teacher yet in the timetable: {mgmt.unassignedOfferings.slice(0, 8).map((o) => `${o.subject} (${o.programme} Sem ${o.semester})`).join('; ')}{mgmt.unassignedOfferings.length > 8 ? '; …' : ''} — add them directly as timetable entries above.</p>
      )}
      {(mgmt?.recentPublications || []).length > 0 && (
        <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
          Version history: {mgmt.recentPublications.map((p) => `${p.id} v${p.version || 1} · ${String(p.at).slice(0, 10)} · ${p.by} · ${p.count} entries${p.reason ? ` · ${p.reason}` : ''}`).join('  |  ')}
        </p>
      )}

      {sheet && (
        <div style={{ marginTop: 16 }}>
          <div className="no-print" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <button type="button" className="btn" onClick={() => window.print()}>Print Timetable (A4 Landscape)</button>
            <button disabled={busy} onClick={() => downloadSheet(sheetParams, 'pdf').catch((ex) => setErr(ex.message))}>Download PDF</button>
            <button disabled={busy} onClick={() => downloadSheet(sheetParams, 'csv').catch((ex) => setErr(ex.message))}>Download CSV</button>
            <button disabled={busy} onClick={() => downloadSheet(sheetParams, 'xlsx').catch((ex) => setErr(ex.message))}>Download Excel</button>
            <button onClick={() => setSheet(null)}>Close Preview</button>
          </div>
          <SemesterSheet sheet={sheet} />
        </div>
      )}
    </div>
  );
}
