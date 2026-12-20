import React, { useEffect, useState } from 'react';
import { askConfirm } from './ui.jsx';
import { HelpButton } from './Help.jsx';
import { api } from '../api.js';
import { I } from './Dashboard.jsx';

/* News section: college notices / events / holidays, published by
   the Super Admin or an HOD and read by the audience each item
   targets (the server filters by audience — this component only
   renders what it is given). Admins additionally manage items here:
   add / edit / archive / unarchive / delete, with archived and
   expired items in their own section below the live list. */

export const NEWS_CATEGORIES = ['Notice', 'Event', 'Holiday', 'Examination', 'General'];
export const NEWS_AUDIENCES = ['All', 'Students', 'Teachers', 'Staff'];

const CATEGORY_STYLE = {
  Notice: { background: '#dbeafe', color: '#1d4ed8' },
  Event: { background: '#dcfce7', color: 'var(--green)' },
  Holiday: { background: '#fef9c3', color: '#a16207' },
  Examination: { background: '#fee2e2', color: 'var(--red)' },
  General: { background: 'var(--light)', color: 'var(--muted)' },
};

const fmtNewsDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso).slice(0, 10)
    : d.toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' });
};

function NewsBadges({ item, isAdmin }) {
  return (
    <span className="news-badges">
      <span className="chip" style={CATEGORY_STYLE[item.category] || CATEGORY_STYLE.General}>{item.category}</span>
      {item.pinned && <span className="chip news-pin">{I.pin(12)} Pinned</span>}
      {isAdmin && <span className="chip none">For: {item.audience}</span>}
      {item.archived && <span className="chip cancelled">Archived</span>}
      {item.expired && <span className="chip warn">Expired</span>}
      {item.scheduled && <span className="chip leave">Scheduled</span>}
    </span>
  );
}

function NewsCard({ item, isAdmin, actions }) {
  return (
    <div className="card news-card">
      <div className="news-card-head">
        <h3 dir="auto">{item.title}</h3>
        <NewsBadges item={item} isAdmin={isAdmin} />
      </div>
      <p className="news-body" dir="auto">{item.body}</p>
      <div className="news-meta muted">
        <span>{fmtNewsDate(item.publishedAt || item.createdAt)}</span>
        <span>• by {item.authorName || 'Admin'}</span>
        {item.startsAt && <span>• starts {fmtNewsDate(item.startsAt)}</span>}
        {item.expiresAt && <span>• expires {fmtNewsDate(item.expiresAt)}</span>}
      </div>
      {actions && <div className="news-actions">{actions}</div>}
    </div>
  );
}

/* Compact latest-news card for the Admin / Teacher / Student
   dashboards — the newest live items for this reader, linking to
   the full News page. Archived/expired items never show here. */
export function LatestNews({ goTo, items: itemsProp = null }) {
  const [items, setItems] = useState(itemsProp);
  useEffect(() => { if (itemsProp) setItems(itemsProp); }, [itemsProp]);
  useEffect(() => {
    if (itemsProp) return undefined; // dashboard home payload already carries them
    let cancelled = false;
    api.get('/api/news')
      .then((r) => { if (!cancelled) setItems((r.news || []).filter((n) => !n.archived && !n.expired).slice(0, 3)); })
      .catch(() => { if (!cancelled) setItems([]); });
    return () => { cancelled = true; };
  }, [itemsProp]);
  return (
    <div className="card dash-card news-latest">
      <div className="dash-head">
        <h3><span className="dash-ic">{I.news(20)}</span> Latest Announcements</h3>
        <button className="link-btn" onClick={() => goTo && goTo('news')}>View All →</button>
      </div>
      {items === null && <p className="muted">Loading…</p>}
      {items !== null && items.length === 0 && (
        <p className="muted">No announcements yet — college notices and events will appear here.</p>
      )}
      {(items || []).map((n) => (
        <button key={n.id} className="news-latest-item" onClick={() => goTo && goTo('news')}>
          <span className="news-latest-title" dir="auto">
            {n.pinned && <span className="news-pin-ic">{I.pin(13)}</span>}
            {n.title}
          </span>
          <span className="news-latest-meta">
            <span className="chip" style={CATEGORY_STYLE[n.category] || CATEGORY_STYLE.General}>{n.category}</span>
            <span className="muted">{fmtNewsDate(n.publishedAt || n.createdAt)}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

const blankForm = () => ({
  title: '', body: '', category: 'Notice', audience: 'All', pinned: false, startsAt: '', expiresAt: '',
});

export function NewsSection({ isAdmin = false }) {
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(blankForm);
  const [busy, setBusy] = useState(false);

  const load = () => api.get('/api/news')
    .then((r) => setItems(r.news || []))
    .catch((ex) => { setErr(ex.message); setItems([]); });
  useEffect(() => { load(); }, []);

  const live = (items || []).filter((n) => !n.archived && !n.expired && !n.scheduled);
  const scheduled = (items || []).filter((n) => n.scheduled && !n.archived && !n.expired);
  const archived = (items || []).filter((n) => n.archived || n.expired);
  const q = search.trim().toLowerCase();
  const shown = live.filter((n) =>
    (category === 'All' || n.category === category)
    && (!q || `${n.title} ${n.body}`.toLowerCase().includes(q)));

  function openAdd() {
    setEditingId(null);
    setForm(blankForm());
    setShowForm(true);
    setMsg(''); setErr('');
  }
  function openEdit(item) {
    setEditingId(item.id);
    setForm({
      title: item.title, body: item.body, category: item.category,
      audience: item.audience, pinned: !!item.pinned,
      startsAt: item.startsAt ? String(item.startsAt).slice(0, 10) : '',
      expiresAt: item.expiresAt ? String(item.expiresAt).slice(0, 10) : '',
    });
    setShowForm(true);
    setMsg(''); setErr('');
    window.scrollTo({ top: 0 });
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setMsg(''); setErr('');
    const payload = { ...form, startsAt: form.startsAt || null, expiresAt: form.expiresAt || null };
    try {
      if (editingId) {
        await api.put(`/api/news/${editingId}`, payload);
        setMsg('Announcement updated.');
      } else {
        const r = await api.post('/api/news', payload);
        setMsg(r.scheduled
          ? `Announcement scheduled — it will publish and alert the audience on ${form.startsAt}.`
          : `Announcement published — alert sent to ${r.notified != null ? r.notified : 0} recipient(s).`);
      }
      setShowForm(false);
      setEditingId(null);
      setForm(blankForm());
      await load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function act(item, action) {
    setMsg(''); setErr('');
    if (action === 'delete' && !await askConfirm(`Delete this news permanently?\n\n"${item.title}"`)) return;
    try {
      if (action === 'delete') await api.del(`/api/news/${item.id}`);
      else await api.post(`/api/news/${item.id}/${action}`, {});
      setMsg(action === 'delete' ? 'Announcement deleted.' : action === 'archive' ? 'Announcement archived.' : 'Announcement restored to the live list.');
      await load();
    } catch (ex) { setErr(ex.message); }
  }

  const adminActions = (item) => (
    <>
      <button className="btn small ghost" onClick={() => openEdit(item)}>Edit</button>
      {item.archived
        ? <button className="btn small ghost" onClick={() => act(item, 'unarchive')}>Unarchive</button>
        : <button className="btn small ghost" onClick={() => act(item, 'archive')}>Archive</button>}
      <button className="btn small red" onClick={() => act(item, 'delete')}>Delete</button>
    </>
  );

  return (
    <div>
      <div className="news-head">
        <h3 className="news-title"><span className="dash-ic">{I.news(22)}</span> Announcements <HelpButton guide="news" /></h3>
        {isAdmin && !showForm && <button className="btn amber" onClick={openAdd}>+ Add Announcement</button>}
      </div>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}

      {isAdmin && showForm && (
        <form className="card news-form" onSubmit={submit}>
          <h3>{editingId ? 'Edit Announcement' : 'Add Announcement'}</h3>
          <div>
            <label>Title (English or Urdu — انگریزی یا اردو)</label>
            <input value={form.title} maxLength={200} required dir="auto"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="e.g. College will remain closed on Friday" />
          </div>
          <div>
            <label>Announcement text (English or Urdu — انگریزی یا اردو)</label>
            <textarea value={form.body} rows={4} maxLength={5000} required dir="auto"
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              placeholder="Write the full notice here…" />
          </div>
          <div className="row">
            <div>
              <label>Category</label>
              <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {NEWS_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label>Audience</label>
              <select value={form.audience} onChange={(e) => setForm({ ...form, audience: e.target.value })}>
                {NEWS_AUDIENCES.map((a) => (
                  <option key={a} value={a}>
                    {a === 'All' ? 'All (students + staff)' : a === 'Staff' ? 'Staff (teachers + admins)' : a}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label>Start date (optional)</label>
              <input type="date" value={form.startsAt}
                onChange={(e) => setForm({ ...form, startsAt: e.target.value })} />
            </div>
            <div>
              <label>Expiry date (optional)</label>
              <input type="date" value={form.expiresAt}
                onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} />
            </div>
            <div className="news-pin-toggle">
              <label>
                <input type="checkbox" checked={form.pinned}
                  onChange={(e) => setForm({ ...form, pinned: e.target.checked })} />
                {' '}Pin to top
              </label>
            </div>
          </div>
          {!editingId && (
            <p className="muted" style={{ marginTop: 8 }}>
              Publishing sends an in-app alert to the whole audience — for “All” and “Students”, every student gets the alert. A future start date schedules it: hidden until that date, then published + alerted automatically. Expired announcements auto-archive.
            </p>
          )}
          <div className="news-actions">
            <button className="btn amber" type="submit" disabled={busy}>
              {busy ? 'Please wait…' : editingId ? 'Save Changes' : 'Publish Announcement'}
            </button>
            <button className="btn ghost" type="button" disabled={busy}
              onClick={() => { setShowForm(false); setEditingId(null); }}>Cancel</button>
          </div>
        </form>
      )}

      <div className="news-tools">
        <div className="seg news-cats">
          {['All', ...NEWS_CATEGORIES].map((c) => (
            <button key={c} className={category === c ? 'active' : ''} onClick={() => setCategory(c)}>{c}</button>
          ))}
        </div>
        <div className="searchbox news-search">
          {I.search(18)}
          <input value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search announcements…" aria-label="Search announcements" />
        </div>
      </div>

      {items === null && <div className="card">Loading…</div>}
      {items !== null && shown.length === 0 && (
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            {live.length === 0
              ? 'No announcements yet — college notices, events and holiday announcements will appear here.'
              : 'No announcement matches this filter.'}
          </p>
        </div>
      )}
      {shown.map((item) => (
        <NewsCard key={item.id} item={item} isAdmin={isAdmin}
          actions={isAdmin ? adminActions(item) : null} />
      ))}

      {isAdmin && scheduled.length > 0 && (
        <div className="news-archived">
          <h3>Scheduled</h3>
          <p className="muted">Hidden from readers until the start date — then published and alerted automatically.</p>
          {scheduled.map((item) => (
            <NewsCard key={item.id} item={item} isAdmin actions={adminActions(item)} />
          ))}
        </div>
      )}

      {isAdmin && archived.length > 0 && (
        <div className="news-archived">
          <h3>Archived / Expired</h3>
          <p className="muted">These items are hidden from readers. Unarchive to show an archived item again; expired items need a new expiry date (Edit) to return.</p>
          {archived.map((item) => (
            <NewsCard key={item.id} item={item} isAdmin actions={adminActions(item)} />
          ))}
        </div>
      )}
    </div>
  );
}
