import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Modal, PaginationControls, askConfirm } from './ui.jsx';

/* Dedicated Subject Catalogue (owner spec 2026-12-19). This page
   manages ONLY central subject records from GET /api/subjects —
   student/teacher registration and semester promotion live on their
   own pages and never render here. Subject form stays simple
   (owner rule): Name + Code + Type + Credit Hours. */
export function SubjectCatalogue({ refresh }) {
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(null);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState('name');
  const [order, setOrder] = useState('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [editing, setEditing] = useState(null); // null | 'new' | subject
  const [viewing, setViewing] = useState(null);
  const [form, setForm] = useState({ name: '', code: '', subjectType: 'Theory', creditHours: '', description: '' });

  const load = () => {
    const p = new URLSearchParams({ page, pageSize, sort, order });
    if (search.trim()) p.set('search', search.trim());
    if (type) p.set('type', type);
    if (status) p.set('status', status);
    api.get(`/api/subjects?${p}`).then((r) => {
      setRows(r.subjects || []); setTotal(r.total || 0); setSummary(r.summary || null);
    }).catch((ex) => setErr(ex.message));
  };
  useEffect(load, [search, type, status, sort, order, page, pageSize]); // eslint-disable-line
  useEffect(() => { setPage(1); }, [search, type, status, pageSize]);

  const openForm = (sub) => {
    setEditing(sub || 'new');
    setForm(sub
      ? { name: sub.name || '', code: sub.code || '', subjectType: sub.subjectType || 'Theory', creditHours: sub.creditHours ?? '', description: sub.description || '' }
      : { name: '', code: '', subjectType: 'Theory', creditHours: '', description: '' });
  };

  async function save(e) {
    e.preventDefault(); setErr(''); setMsg('');
    try {
      const body = { name: form.name.trim(), code: form.code.trim(), subjectType: form.subjectType, creditHours: form.creditHours, description: form.description };
      if (editing === 'new') { await api.post('/api/subjects', body); setMsg(`Subject "${body.name}" added to the catalogue.`); }
      else { await api.put(`/api/academic/subjects/${editing.id}`, body); setMsg(`Subject "${body.name}" updated — the change is in the change history.`); }
      setEditing(null); load(); if (refresh) refresh();
    } catch (ex) { setErr(ex.message); }
  }

  async function archive(sub) {
    const restore = sub.active === false;
    if (!await askConfirm(restore
      ? `Restore subject "${sub.name}"? It can be selected for new timetable entries again.`
      : `Archive subject "${sub.name}"? Historical timetable, attendance and exam records stay exactly as they are; it just cannot be picked for new timetable entries until restored.`)) return;
    setErr(''); setMsg('');
    try {
      await api.post(`/api/subjects/${sub.id}/archive`, { restore });
      setMsg(`Subject "${sub.name}" ${restore ? 'restored' : 'archived'}.`);
      load(); if (refresh) refresh();
    } catch (ex) { setErr(ex.message); }
  }

  const card = (label, value) => (
    <div style={{ border: '1px solid var(--line, #dde3ec)', borderRadius: 10, padding: '10px 14px', minWidth: 130 }}>
      <div style={{ fontSize: 22, fontWeight: 800 }}>{value ?? '—'}</div>
      <div className="muted" style={{ fontSize: 12 }}>{label}</div>
    </div>
  );

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ marginBottom: 4 }}>Subject Catalogue</h3>
          <p className="muted" style={{ marginTop: 0 }}>Manage the university&apos;s central subject library. One subject record is reused across departments, programmes and semesters through timetable entries.</p>
        </div>
        <button type="button" className="btn amber" onClick={() => openForm(null)}>+ Add Subject</button>
      </div>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 }}>
        {card('Total Subjects', summary?.total)}
        {card('Active Subjects', summary?.active)}
        {card('Inactive Subjects', summary?.inactive)}
        {card('Theory Subjects', summary?.theory)}
        {card('Practical / Lab Subjects', summary?.practicalLab)}
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <div><label>Search by name or code</label><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. Cloud or CIT-601" /></div>
        <div><label>Type</label>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All types</option>
            {['Theory', 'Practical', 'Both', 'Lab', 'Tutorial'].map((t) => <option key={t} value={t}>{t}</option>)}
          </select></div>
        <div><label>Status</label>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option><option value="active">Active</option><option value="inactive">Hidden / Not Active</option>
          </select></div>
      </div>
      {total === 0 ? (
        <p className="muted" style={{ marginTop: 16 }}>{search || type || status ? 'No subjects match these filters.' : 'No subjects have been added to the catalogue yet.'}</p>
      ) : (
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table><thead><tr><th>#</th><th>Subject Code</th><th>Subject Name</th><th>Type</th><th>Credit Hours</th><th>Status</th><th>Last Updated</th><th>Actions</th></tr></thead>
            <tbody>
              {rows.map((s, i) => (
                <tr key={s.id}>
                  <td>{(page - 1) * pageSize + i + 1}</td>
                  <td>{s.code || '—'}</td>
                  <td><b>{s.name}</b>{s.shared ? <> <span className="chip present">Shared</span></> : null}</td>
                  <td>{s.subjectType || 'Theory'}</td>
                  <td>{s.creditHours ?? '—'}</td>
                  <td>{s.active === false ? <span className="chip none">Archived</span> : <span className="chip present">Active</span>}</td>
                  <td>{s.updatedAt ? new Date(s.updatedAt).toLocaleDateString() : '—'}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button type="button" className="btn small ghost" onClick={() => setViewing(s)}>View</button>{' '}
                    <button type="button" className="btn small ghost" onClick={() => openForm(s)}>Edit</button>{' '}
                    <button type="button" className="btn small ghost" onClick={() => archive(s)}>{s.active === false ? 'Restore' : 'Archive'}</button>
                  </td>
                </tr>
              ))}
            </tbody></table>
        </div>
      )}
      <PaginationControls page={page} totalPages={Math.max(1, Math.ceil(total / pageSize))} total={total}
        pageSize={pageSize} onPage={setPage} onPageSize={setPageSize}
        sort={sort} order={order} onSort={(s, o) => { setSort(s); setOrder(o); }}
        sortOptions={[{ value: 'name', order: 'asc', label: 'Subject Name A–Z' }, { value: 'code', order: 'asc', label: 'Subject Code A–Z' }, { value: 'creditHours', order: 'desc', label: 'Credit Hours' }]}
        label="subjects" />
      {editing && (
        <Modal title={editing === 'new' ? 'Add Subject' : `Edit Subject — ${editing.name}`} onClose={() => setEditing(null)}>
          <form onSubmit={save}>
            <label>Subject Name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
            <div className="row">
              <div><label>Subject Code</label><input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="e.g. CIT-601" /></div>
              <div><label>Type</label>
                <select value={form.subjectType} onChange={(e) => setForm({ ...form, subjectType: e.target.value })}>
                  {['Theory', 'Practical', 'Both', 'Lab', 'Tutorial'].map((t) => <option key={t} value={t}>{t}</option>)}
                </select></div>
              <div><label>Credit Hours</label><input type="number" min="0" max="30" step="0.5" value={form.creditHours} onChange={(e) => setForm({ ...form, creditHours: e.target.value })} placeholder="e.g. 3" /></div>
            </div>
            <label>Description (optional)</label>
            <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <button className="btn amber" style={{ marginTop: 14 }}>{editing === 'new' ? 'Add Subject' : 'Save Changes'}</button>
          </form>
        </Modal>
      )}
      {viewing && (
        <Modal title={viewing.name} onClose={() => setViewing(null)}>
          <p><b>Code:</b> {viewing.code || '—'}<br />
            <b>Type:</b> {viewing.subjectType || 'Theory'}<br />
            <b>Credit Hours:</b> {viewing.creditHours ?? 'Not recorded'}<br />
            <b>Status:</b> {viewing.active === false ? 'Archived' : 'Active'}<br />
            {viewing.description ? <><b>Description:</b> {viewing.description}<br /></> : null}
            <span className="muted">Department, teacher, class and semester are connected through timetable entries — not stored on the catalogue record.</span></p>
        </Modal>
      )}
    </div>
  );
}
