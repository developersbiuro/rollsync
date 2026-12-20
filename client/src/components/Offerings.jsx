import React, { useEffect, useMemo, useState } from 'react';
import { askConfirm } from './ui.jsx';
import { HelpButton } from './Help.jsx';
import { api, academicLists, programmesForDepartment, semestersForProgramme, fixSemesterFor, groupsForScope } from '../api.js';

/* Phase 10B: Subject Offerings — which catalogue subject is taught to
   which exact class (department → programme → session → semester →
   shift → optional group) for a batch. The same subject can be
   offered in different semesters to different sessions (owner's
   "aagey peeche" rule) without duplicating the catalogue record.
   Writes are Admin/HOD on the server; this screen is theirs. */

const currentAcademicYear = () => {
  const now = new Date();
  const y = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
  return `${y}-${String(y + 1).slice(2)}`;
};

export function OfferingsSection({ data, refresh, goTo }) {
  const lists = academicLists(data);
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [extraSubjects, setExtraSubjects] = useState([]);
  const [preview, setPreview] = useState(null);
  const [filters, setFilters] = useState({ department: '', programme: '', session: '', semester: '', shift: '', status: '', search: '' });

  const defaultSession = useMemo(() => {
    const y = new Date().getFullYear();
    const parsed = lists.sessions.map((s) => ({ s, a: Number(String(s).split('-')[0]), b: Number(String(s).split('-')[1]) }));
    return (parsed.find((x) => x.b === y + 1) || parsed.find((x) => x.a <= y && y <= x.b) || parsed[0] || {}).s || '';
  }, [lists.sessions]);

  const blankForm = () => {
    const department = lists.departments[0] || '';
    const programme = programmesForDepartment(data, department)[0] || '';
    return {
      department, programme, session: defaultSession, semester: '1st',
      shift: lists.shifts.includes('Evening') ? 'Evening' : (lists.shifts[0] || ''),
      groupId: '', subjectId: '', academicYear: currentAcademicYear(),
      effectiveFrom: '', effectiveTo: '', status: 'Active',
    };
  };
  const [form, setForm] = useState(blankForm);
  const [addSub, setAddSub] = useState(null); // { name, code } when inline-adding

  async function load() {
    try {
      const r = await api.get('/api/offerings');
      setRows(r.offerings || []);
    } catch (ex) { setErr(ex.message); setRows([]); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const allSubjects = useMemo(() => [
    ...(data.subjects || []),
    ...extraSubjects.filter((x) => !(data.subjects || []).some((s) => s.id === x.id)),
  ], [data.subjects, extraSubjects]);

  /* Subject picker: this department's subjects plus SHARED/common
     subjects (Phase 4, e.g. THQ) whose programme applicability
     allows the chosen programme (none listed = all programmes).
     A normal subject of another department never appears. */
  const subjectOptions = useMemo(() => allSubjects.filter((s) => {
    if (!s || typeof s !== 'object' || s.active === false) return false;
    if (s.department === form.department) return true;
    if (s.shared !== true) return false;
    const progs = Array.isArray(s.programmes) ? s.programmes : [];
    return progs.length === 0
      || progs.some((p) => String(p).toLowerCase() === String(form.programme).toLowerCase());
  }), [allSubjects, form.department, form.programme]);

  const groupOptions = groupsForScope(data, form);
  const programmeOptions = programmesForDepartment(data, form.department);
  const semesterOptions = semestersForProgramme(lists.semesters, form.programme);

  function set(patch) {
    setForm((f) => {
      const next = { ...f, ...patch };
      if (patch.department !== undefined) {
        const progs = programmesForDepartment(data, next.department);
        if (!progs.includes(next.programme)) next.programme = progs[0] || '';
        next.subjectId = '';
        next.groupId = '';
      }
      if (patch.programme !== undefined || patch.department !== undefined) {
        next.semester = fixSemesterFor(next.programme, next.semester);
        next.groupId = '';
      }
      if (patch.session !== undefined || patch.semester !== undefined || patch.shift !== undefined) next.groupId = '';
      return next;
    });
  }

  async function save(e) {
    e.preventDefault();
    setBusy(true); setErr(''); setMsg('');
    try {
      const payload = { ...form, groupId: form.groupId || null, effectiveFrom: form.effectiveFrom || null, effectiveTo: form.effectiveTo || null };
      if (editingId) {
        await api.put(`/api/offerings/${editingId}`, payload);
        setMsg('Subject offering updated.');
      } else {
        await api.post('/api/offerings', payload);
        setMsg('Subject offering added. Add the next one, or assign a teacher to it.');
      }
      setEditingId(null);
      setForm((f) => ({ ...f, subjectId: '' })); // keep the class — adding a class's subjects one by one is the fast path
      await load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  function edit(o) {
    setEditingId(o.id);
    setErr(''); setMsg('');
    setForm({
      department: o.department, programme: o.programme, session: o.session,
      semester: o.semester, shift: o.shift, groupId: o.groupId || '',
      subjectId: o.subjectId, academicYear: o.academicYear || '',
      effectiveFrom: o.effectiveFrom || '', effectiveTo: o.effectiveTo || '',
      status: o.active === false ? 'Inactive' : 'Active',
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function toggleActive(o) {
    const action = o.active === false ? 'reactivate' : 'deactivate';
    if (!await askConfirm(`${action === 'deactivate' ? 'Deactivate' : 'Reactivate'} the offering "${o.subjectName}" for ${o.classLabel}? History is preserved either way.`)) return;
    setBusy(true); setErr(''); setMsg('');
    try {
      await api.post(`/api/offerings/${o.id}/${action}`, {});
      setMsg(`Offering ${action}d.`);
      await load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  /* Inline "+ Add new subject" — same pattern as the teacher
     assignment form: created in this department for this programme,
     selected immediately, no redirect. */
  async function createSubject() {
    if (!addSub || !addSub.name.trim()) { setErr('Type the new subject name first.'); return; }
    setBusy(true); setErr('');
    try {
      const r = await api.post('/api/subjects', {
        name: addSub.name.trim(), code: addSub.code.trim(),
        department: form.department, programmes: form.programme ? [form.programme] : [],
      });
      const sub = r.subject || r.record;
      if (sub) {
        setExtraSubjects((xs) => [...xs, sub]);
        setForm((f) => ({ ...f, subjectId: sub.id }));
      }
      setAddSub(null);
      setMsg(`Subject "${addSub.name.trim()}" added to the catalogue and selected.`);
      if (refresh) refresh();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function loadPreview() {
    setBusy(true); setErr('');
    try { setPreview(await api.get('/api/offerings/migration-preview')); }
    catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  const shown = (rows || []).filter((o) => {
    const eq = (v, f) => !f || String(v || '').toLowerCase() === String(f).toLowerCase();
    if (!eq(o.department, filters.department) || !eq(o.programme, filters.programme)
      || !eq(o.session, filters.session) || !eq(o.semester, filters.semester)
      || !eq(o.shift, filters.shift)) return false;
    if (filters.status && (filters.status === 'Inactive') !== (o.active === false)) return false;
    if (filters.search && !`${o.subjectName} ${o.subjectCode || ''} ${o.classLabel}`.toLowerCase().includes(filters.search.toLowerCase())) return false;
    return true;
  });
  const grouped = useMemo(() => {
    const m = new Map();
    shown.forEach((o) => {
      const key = `${o.department} — ${o.classLabel}`;
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(o);
    });
    return [...m.entries()];
  }, [shown]);

  const filterSelect = (key, label, options) => (
    <div>
      <label>{label}</label>
      <select value={filters[key]} onChange={(e) => setFilters((f) => ({ ...f, [key]: e.target.value }))}>
        <option value="">All</option>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    </div>
  );

  return (
    <div>
      <div className="card">
        <h3>{editingId ? 'Edit Subject Offering' : 'Add Subject Offering'} <HelpButton guide="offerings" /></h3>
        <p className="muted">
          Pick the class first (department → programme → session → semester → shift), then the subject.
          The same subject can be offered in a different semester to the next batch — add another offering;
          the catalogue record and the old batch stay untouched. After saving, the class stays selected so
          you can add that class&apos;s subjects one after another.
        </p>
        {err && <div className="error" style={{ marginBottom: 10 }}>{err}</div>}
        {msg && <div className="success" style={{ marginBottom: 10 }}>{msg}</div>}
        <form onSubmit={save}>
          <div className="row">
            <div>
              <label>Department</label>
              <select value={form.department} onChange={(e) => set({ department: e.target.value })} required>
                {lists.departments.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>
            <div>
              <label>Programme</label>
              <select value={form.programme} onChange={(e) => set({ programme: e.target.value })} required>
                {programmeOptions.length === 0 && <option value="">No programme in this department</option>}
                {programmeOptions.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
            <div>
              <label>Session (batch)</label>
              <select value={form.session} onChange={(e) => set({ session: e.target.value })} required>
                {lists.sessions.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label>Semester</label>
              <select value={form.semester} onChange={(e) => set({ semester: e.target.value })} required>
                {semesterOptions.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label>Shift</label>
              <select value={form.shift} onChange={(e) => set({ shift: e.target.value })} required>
                {lists.shifts.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label>Class group (optional)</label>
              <select value={form.groupId} onChange={(e) => set({ groupId: e.target.value })}>
                <option value="">Whole class</option>
                {groupOptions.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            </div>
          </div>
          <div className="row">
            <div style={{ flex: 2 }}>
              <label>Subject (code — name)</label>
              <select value={form.subjectId} onChange={(e) => set({ subjectId: e.target.value })} required>
                <option value="">Select subject…</option>
                {subjectOptions.map((s) => (
                  <option key={s.id} value={s.id}>{s.code && s.code !== s.name ? `${s.code} — ` : ''}{s.name}{s.shared === true ? ` (Shared${s.department !== form.department ? ` · ${s.department}` : ''})` : ''}</option>
                ))}
                {editingId && form.subjectId && !subjectOptions.some((s) => s.id === form.subjectId) && (
                  <option value={form.subjectId}>{(rows || []).find((o) => o.id === editingId)?.subjectName || 'Current subject'}</option>
                )}
              </select>
            </div>
            <div>
              <label>Academic year</label>
              <input value={form.academicYear} onChange={(e) => set({ academicYear: e.target.value })} placeholder="2026-27" />
            </div>
            <div>
              <label>Effective from (optional)</label>
              <input type="date" value={form.effectiveFrom} onChange={(e) => set({ effectiveFrom: e.target.value })} />
            </div>
            <div>
              <label>Effective to (optional)</label>
              <input type="date" value={form.effectiveTo} onChange={(e) => set({ effectiveTo: e.target.value })} />
            </div>
            <div>
              <label>Status</label>
              <select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                <option>Active</option>
                <option>Inactive</option>
              </select>
            </div>
          </div>
          {!addSub ? (
            <button type="button" className="btn small ghost" style={{ marginTop: 10 }}
              onClick={() => { setAddSub({ name: '', code: '' }); setErr(''); }}>
              + Add new subject
            </button>
          ) : (
            <div className="row" style={{ marginTop: 6, alignItems: 'end' }}>
              <div style={{ flex: 2 }}>
                <label>New subject name (in {form.department}{form.programme ? `, for ${form.programme}` : ''})</label>
                <input value={addSub.name} autoFocus onChange={(e) => setAddSub({ ...addSub, name: e.target.value })} placeholder="e.g. Cloud Computing" />
              </div>
              <div>
                <label>Code (optional)</label>
                <input value={addSub.code} onChange={(e) => setAddSub({ ...addSub, code: e.target.value })} placeholder="e.g. CIT-650" />
              </div>
              <div style={{ flex: '0 0 auto' }}>
                <button type="button" className="btn small" disabled={busy} onClick={createSubject}>Add &amp; select</button>
                {' '}
                <button type="button" className="btn small ghost" onClick={() => setAddSub(null)}>Cancel</button>
              </div>
            </div>
          )}
          <div style={{ marginTop: 14, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="btn" disabled={busy || !form.programme || !form.subjectId}>
              {editingId ? 'Save offering' : 'Add offering'}
            </button>
            {editingId && (
              <button type="button" className="btn ghost" onClick={() => { setEditingId(null); setForm(blankForm()); }}>
                Cancel edit
              </button>
            )}
          </div>
        </form>
      </div>

      <div className="card">
        <h3>Subject Offerings{rows ? ` — ${shown.length}${shown.length !== rows.length ? ` of ${rows.length}` : ''}` : ''}</h3>
        <div className="row" style={{ marginBottom: 10 }}>
          {filterSelect('department', 'Department', lists.departments)}
          {filterSelect('programme', 'Programme', lists.programmes)}
          {filterSelect('session', 'Session', lists.sessions)}
          {filterSelect('semester', 'Semester', lists.semesters)}
          {filterSelect('shift', 'Shift', lists.shifts)}
          {filterSelect('status', 'Status', ['Active', 'Inactive'])}
          <div>
            <label>Search</label>
            <input value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} placeholder="Subject or code…" />
          </div>
        </div>
        {rows === null && <p className="muted">Loading…</p>}
        {rows !== null && rows.length === 0 && (
          <p className="muted">
            No subject offerings yet. Add the first one above — pick a class, then its subjects one by one,
            exactly like a row of the paper timetable. Nothing is created automatically from the old
            teacher assignments (see the migration check below for why).
          </p>
        )}
        {rows !== null && rows.length > 0 && shown.length === 0 && (
          <p className="muted">No offerings match these filters.</p>
        )}
        {grouped.map(([label, items]) => (
          <div key={label} style={{ marginTop: 14 }}>
            <h4 style={{ margin: '0 0 6px' }}>{label}</h4>
            <div className="tbl-wrap">
              <table>
                <thead>
                  <tr><th>Subject</th><th>Academic year</th><th>Effective</th><th>Status</th><th>Actions</th></tr>
                </thead>
                <tbody>
                  {items.map((o) => (
                    <tr key={o.id} style={o.active === false ? { opacity: 0.55 } : undefined}>
                      <td><b>{o.subjectLabel || o.subjectName}</b>{o.subjectShared && <> <span className="chip present">Shared</span></>}
                        <div className="muted" style={{ fontSize: 12 }}>{o.classLabel}</div></td>
                      <td>{o.academicYear || '—'}</td>
                      <td>{o.effectiveFrom || o.effectiveTo ? `${o.effectiveFrom || '…'} → ${o.effectiveTo || '…'}` : '—'}</td>
                      <td>{o.active === false ? 'Inactive' : 'Active'}</td>
                      <td>
                        <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button type="button" className="btn small ghost" onClick={() => edit(o)}>Edit</button>
                          <button type="button" className="btn small ghost" disabled={busy} onClick={() => toggleActive(o)}>
                            {o.active === false ? 'Reactivate' : 'Deactivate'}
                          </button>
                          <button type="button" className="btn small ghost" onClick={() => goTo && goTo('teaching', { offeringId: o.id })}>
                            Assign Teacher →
                          </button>
                          <button type="button" className="btn small" onClick={() => goTo && goTo('teaching', { offeringId: o.id, schedule: true })}>
                            Assign &amp; Schedule →
                          </button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>

      <div className="card">
        <h3>Migration check (old teacher assignments)</h3>
        <p className="muted">
          Dry-run only: shows what the old checkbox assignments suggest, and why no offering is created
          automatically — the old scopes never recorded programme, semester, group or academic year, so
          deriving offerings would invent academic facts.
        </p>
        <button type="button" className="btn small ghost" disabled={busy} onClick={loadPreview}>
          Run migration check
        </button>
        {preview && (
          <div style={{ marginTop: 10 }}>
            <p className="muted">
              <b>{preview.candidates.length} candidate(s)</b> suggested by legacy assignments ·{' '}
              <b>{preview.wouldCreate} would be created automatically</b> · existing offerings: {preview.existingOfferings}.
            </p>
            <p className="muted">{preview.note}</p>
            {preview.candidates.length > 0 && (
              <div className="tbl-wrap">
                <table>
                  <thead><tr><th>Suggested subject</th><th>Legacy scope</th><th>Why it is not auto-created</th></tr></thead>
                  <tbody>
                    {preview.candidates.map((c, i) => (
                      <tr key={i}>
                        <td><b>{c.subjectName}</b><div className="muted" style={{ fontSize: 12 }}>{c.teacherName}</div></td>
                        <td>{c.department} · {c.session} · {c.shift}
                          {(c.inferredProgramme || c.inferredSemester) && (
                            <div className="muted" style={{ fontSize: 12 }}>
                              inferred: {c.inferredProgramme || '?'} · {c.inferredSemester || '?'} Sem
                            </div>
                          )}</td>
                        <td className="muted" style={{ fontSize: 12.5 }}>{c.blockers.join(' ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
