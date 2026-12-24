import React, { Suspense, lazy, useEffect, useState } from 'react';
import { HelpButton } from './Help.jsx';
import { api, DEPARTMENTS, SESSIONS, SHIFTS, SEMESTER_VALUES, academicLists, departmentShort, programmesForDepartment, semestersForProgramme, fixSemesterFor } from '../api.js';
import { Dashboard, Register, QrCards, Leaves, Scanner, LecturesView, ChangePassword, PromoteClassPanel } from './TeacherPortal.jsx';
const SubjectCatalogue = lazy(() => import('./SubjectCatalogue.jsx').then((m) => ({ default: m.SubjectCatalogue })));
import { todayLocal } from './Dashboard.jsx';
const ReportsCenter = lazy(() => import('./ReportsCenter.jsx'));
const AdminTeacherLeaveQueue = lazy(() => import('./TeacherLeave.jsx').then((m) => ({ default: m.AdminTeacherLeaveQueue })));
import { NewsSection } from './News.jsx';
import PhoneInput from './PhoneInput.jsx';
import { PaginationControls, toast, askConfirm, askPrompt, askAlert } from './ui.jsx';
import { formatPkPhone } from '../phone.js';
const TimetableBuilder = lazy(() => import('./TimetableBuilder.jsx').then((m) => ({ default: m.TimetableBuilder })));
const TimetableManagement = lazy(() => import('./TimetableBuilder.jsx').then((m) => ({ default: m.TimetableManagement })));
const FingerprintAdmin = lazy(() => import('./Fingerprint.jsx').then((m) => ({ default: m.FingerprintAdmin })));
const TeacherAttendanceSection = lazy(() => import('./TeacherAttendance.jsx').then((m) => ({ default: m.TeacherAttendanceSection })));
const AdminDynamicQrSessions = lazy(() => import('./DynamicQr.jsx').then((m) => ({ default: m.AdminDynamicQrSessions })));
const AdminDigitalDevices = lazy(() => import('./DigitalAttendance.jsx').then((m) => ({ default: m.AdminDigitalDevices })));
const AdminExamination = lazy(() => import('./Examination.jsx').then((m) => ({ default: m.AdminExamination })));

/* Super Admin: the audit trail — attendance corrections (with old/new
   status and the required reason), card reissues and student
   deactivations/reactivations, each with who did it and when. */
function AuditLog() {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  /* Phase C (item 10): true server-side pagination + sorting
     (page/pageSize/sort/order on GET /api/audit); the action-type
     filter is server-side too, so counts are exact at any size. */
  const [actorFilter, setActorFilter] = useState('');
  const [fromFilter, setFromFilter] = useState('');
  const [toFilter, setToFilter] = useState('');
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sort, setSort] = useState('at');
  const [order, setOrder] = useState('desc');
  const [exporting, setExporting] = useState(false);
  async function exportCsv() {
    setExporting(true);
    try {
      const p = new URLSearchParams();
      if (actorFilter.trim()) p.set('actor', actorFilter.trim());
      if (fromFilter) p.set('from', fromFilter);
      if (toFilter) p.set('to', toFilter);
      if (typeFilter) p.set('type', typeFilter);
      const { blob, filename } = await api.download(`/api/audit/export?${p.toString()}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename || 'audit-log.csv'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (ex) { setErr(ex.message); } finally { setExporting(false); }
  }
  useEffect(() => { setPage(1); }, [actorFilter, fromFilter, toFilter, typeFilter, pageSize, sort, order]);
  useEffect(() => {
    const p = new URLSearchParams();
    if (actorFilter.trim()) p.set('actor', actorFilter.trim());
    if (fromFilter) p.set('from', fromFilter);
    if (toFilter) p.set('to', toFilter);
    if (typeFilter) p.set('type', typeFilter);
    p.set('page', String(page)); p.set('pageSize', String(pageSize));
    p.set('sort', sort); p.set('order', order);
    let cancelled = false;
    api.get(`/api/audit?${p.toString()}`)
      .then((r) => { if (!cancelled) { setRows(r.audit || []); setTotal(r.total != null ? r.total : (r.audit || []).length); } })
      .catch((ex) => { if (!cancelled) setErr(ex.message); });
    return () => { cancelled = true; };
  }, [actorFilter, fromFilter, toFilter, typeFilter, page, pageSize, sort, order]);
  const label = {
    'login-success': 'Signed in',
    'login-failed': 'Failed sign-in attempt',
    'logout': 'Signed out',
    'student-create': 'Student registered (card issued)',
    'student-import': 'CSV import',
    'class-semester-promotion': 'Class promoted to next semester',
    'attendance-correction': 'Attendance corrected',
    'card-reissue': 'Card reissued',
    'card-status': 'Card status changed',
    'student-deactivate': 'Student deactivated',
    'student-reactivate': 'Student reactivated',
    'leave-decision': 'Leave decided',
    'leave-conversion': 'Absent converted to Leave (approved leave)',
    'mark-all-absent': 'Mark All Unmarked Absent',
    'timetable-create': 'Timetable entry created',
    'timetable-publish': 'Timetable published',
    'timetable-revision': 'Timetable entry revised',
    'teacher-attendance-mark': 'Teacher attendance marked',
    'teacher-attendance-export': 'Teacher attendance exported',
    'timetable-update': 'Timetable entry updated',
    'timetable-deactivate': 'Timetable entry deactivated',
    'timetable-reactivate': 'Timetable entry reactivated',
    'lecture-generate': 'Lectures generated from timetable',
    'lecture-open': 'Lecture opened',
    'lecture-close': 'Lecture closed',
    'lecture-cancel': 'Lecture cancelled',
    'lecture-reopen': 'Lecture reopened',
    'student-activation': 'Student account activated',
    'student-password-reset': 'Student password reset (staff code)',
    'student-reset-code-issued': 'Student reset code issued',
    'password-change': 'Password changed',
    'mfa-enrolled': 'MFA enabled',
    'mfa-disabled': 'MFA disabled',
    'mfa-failed': 'MFA code refused',
    'mfa-recovery-used': 'MFA recovery code used',
    'mfa-recovery-regenerated': 'MFA recovery codes regenerated',
    'mfa-otp-sent': 'MFA OTP emailed',
    'mfa-legacy-disabled': 'Old authenticator MFA switched off',
    'backup-completed': 'Backup completed',
    'backup-failed': 'Backup failed',
    'teacher-create': 'Teacher created',
    'teacher-update': 'Teacher updated (assignments / permissions)',
    'teacher-deactivate': 'Teacher deactivated',
    'teacher-reactivate': 'Teacher reactivated',
    'teacher-password-reset': 'Teacher password reset by Admin',
    'student-edit': 'Student record edited',
    'settings-change': 'Settings changed',
    'whatsapp-alert': 'WhatsApp attendance alert',
    'news-create': 'News published',
    'news-edit': 'News edited',
    'news-archive': 'News archived',
    'news-unarchive': 'News unarchived',
    'news-delete': 'News deleted',
    'leave-override': 'Leave decision overridden by Admin',
    'leave-reversal': 'Leave attendance effect reversed',
    'leave-submitted': 'Leave applied',
    'dispute-decided': 'Correction request decided',
    'attendance-dispute': 'Correction requested by student',
    'academic-create': 'Academic record created',
    'academic-update': 'Academic record updated',
    'academic-deactivate': 'Academic record deactivated',
    'academic-reactivate': 'Academic record reactivated',
    'offering-create': 'Subject offering created',
    'offering-update': 'Subject offering updated',
    'offering-deactivate': 'Subject offering deactivated',
    'offering-reactivate': 'Subject offering reactivated',
    'audit-export': 'Audit log exported',
    'backup-completed': 'Scheduled backup completed',
    'backup-failed': 'Scheduled backup FAILED',
  };
  if (err) return <div className="card"><h3>Audit Log</h3><div className="error">{err}</div></div>;
  if (!rows) return <div className="card">Loading…</div>;
  const typeOptions = Object.keys(label).sort();
  const shown = rows;
  return (
    <div className="card">
      <h3>Audit Log — {total} entr{total === 1 ? 'y' : 'ies'} <HelpButton guide="audit" /></h3>
      <p className="muted">Every attendance change made after marking is recorded here with the old status, new status, the reason given, who made it and when. Sign-ins (successful and failed), registrations, imports, card reissues, settings changes and student deactivations are recorded too. Entries are append-only — they cannot be edited or deleted.</p>
      <div className="row mb-2.5 items-end">
        <div>
          <label>Filter by action</label>
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
            <option value="">All actions</option>
            {typeOptions.map((t) => <option key={t} value={t}>{label[t] || t}</option>)}
          </select>
        </div>
        <div>
          <label>Actor (name or ID)</label>
          <input value={actorFilter} onChange={(e) => setActorFilter(e.target.value)} placeholder="e.g. T-101" />
        </div>
        <div>
          <label>From</label>
          <input type="date" value={fromFilter} onChange={(e) => setFromFilter(e.target.value)} />
        </div>
        <div>
          <label>To</label>
          <input type="date" value={toFilter} onChange={(e) => setToFilter(e.target.value)} />
        </div>
        <button type="button" className="btn small" onClick={exportCsv} disabled={exporting}>
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
      </div>
      <div className="tbl-wrap">
      <table><thead><tr><th>When</th><th>Action</th><th>Student</th><th>Change</th><th>Reason</th><th>By</th></tr></thead>
        <tbody>{shown.map((a) => (
          <tr key={a.id}>
            <td style={{ whiteSpace: 'nowrap' }}>{new Date(a.at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
            <td>{label[a.type] || a.type}</td>
            <td>{a.studentName ? <>{a.studentName}<br /><span className="muted">{a.collegeRoll}</span></> : '—'}</td>
            <td>{a.oldStatus ? `${a.oldStatus} → ${a.newStatus}` : a.count ? `${a.count} student(s)` : a.decision || '—'}</td>
            <td>{a.reason || '—'}</td>
            <td>{a.actorName || a.actorId || a.actorRole || '—'}</td>
          </tr>))}
        </tbody></table>
      </div>
      {rows.length === 0 && <p className="muted">No audit entries yet — corrections, reissues and deactivations will appear here.</p>}
      <PaginationControls page={page} totalPages={Math.max(1, Math.ceil(total / pageSize))} total={total}
        pageSize={pageSize} onPage={setPage} onPageSize={setPageSize} label="entries"
        sort={sort} order={order} onSort={(sv, ov) => { setSort(sv); setOrder(ov); }}
        sortOptions={[
          { value: 'at', order: 'desc', label: 'Newest first' },
          { value: 'at', order: 'asc', label: 'Oldest first' },
          { value: 'actorName', order: 'asc', label: 'Actor A–Z' },
          { value: 'type', order: 'asc', label: 'Action A–Z' },
        ]} />
    </div>
  );
}

const PERMISSION_LABELS = {
  canRegisterStudents: 'Register students',
  canImportStudents: 'Import students (CSV)',
  canReissueCards: 'Reissue ID cards',
  canApproveLeaves: 'Approve / reject leaves',
  canViewReports: 'View reports & exports',
  canCreateLectures: 'Create lectures directly (ad-hoc marking)',
  canExportReports: 'Export Reports',
  canManageTimetable: 'Timetable Incharge — create / edit / publish timetable',
};

/* Phase 10F (Teachers-screen split): Faculty Management now holds
   teacher records + profile + permission toggles + lifecycle only.
   Subject assignment lives in Teaching Assignments (Teacher ->
   Subject -> Class -> Save). The legacy checkbox class scopes are
   shown READ-ONLY here with a clear label: they keep granting access
   server-side (10C dual-scope union — Prof. Ayesha/Bilal unaffected),
   and each row offers the path to convert it into a proper teaching
   assignment. No new checkbox scopes are created from this screen. */
function TeacherPermissionsEditor({ teacher, onSaved }) {
  const [permissions, setPermissions] = useState(() => ({ ...(teacher.permissions || {}) }));
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    setMsg(''); setErr(''); setBusy(true);
    try {
      const r = await api.put(`/api/teachers/${teacher.teacherId}`, { permissions });
      onSaved(r.teacher);
      setMsg(`Permissions saved for ${teacher.name}.`);
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  return (
    <div style={{ background: 'var(--panel2, #f6f8fb)', border: '1px solid var(--line, #dde3ec)', borderRadius: 10, padding: 12, margin: '6px 0' }}>
      <b>Permissions</b>
      <p className="muted" style={{ margin: '2px 0 8px' }}>What {teacher.name} is allowed to do inside his/her assigned classes.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 18px' }}>
        {Object.entries(PERMISSION_LABELS).map(([key, label]) => (
          <label key={key} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontWeight: 400 }}>
            <input type="checkbox" checked={(key === 'canManageTimetable' || key === 'canExportReports') ? permissions[key] === true : permissions[key] !== false} onChange={(e) => setPermissions((p) => ({ ...p, [key]: e.target.checked }))} /> {label}
          </label>
        ))}
      </div>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <button type="button" className="btn amber" style={{ marginTop: 10 }} onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save Permissions'}</button>
    </div>
  );
}

function TeacherManagement({ data, refresh, goTo }) {
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('');
  const [role, setRole] = useState('');
  const [rows, setRows] = useState(null);
  const [stats, setStats] = useState(null);
  const [menuId, setMenuId] = useState('');
  const [menuPos, setMenuPos] = useState(null);
  const [panel, setPanel] = useState(null); // {kind, teacher, data}
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ name: '', teacherId: '', email: '', phone: '', department: '', shift: 'Evening', designation: '', employmentStatus: '' });
  const [editForm, setEditForm] = useState(null);
  const [transferTo, setTransferTo] = useState('');
  const [legacy, setLegacy] = useState(null);

  const load = () => {
    const p = new URLSearchParams();
    if (search.trim()) p.set('search', search.trim());
    if (dept) p.set('department', dept);
    if (status) p.set('status', status);
    if (role) p.set('role', role);
    api.get(`/api/admin/teachers?${p}`).then((r) => { setRows(r.teachers || []); setStats(r.stats || null); }).catch((ex) => setErr(ex.message));
  };
  useEffect(load, [search, dept, status, role]); // eslint-disable-line
  const shown = rows || data.teachers;
  const departments = academicLists(data).departments;
  const inputCls = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-[#0A6E8C]';
  const labelCls = 'mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500';
  const btnCls = 'rounded-lg bg-[#0A6E8C] px-4 py-2 text-sm font-semibold text-white hover:bg-[#085A73]';
  const ghostCls = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50';

  async function run(fn, okMsg) {
    setMsg(''); setErr('');
    try { const r = await fn(); if (okMsg) setMsg(typeof okMsg === 'function' ? okMsg(r) : okMsg); load(); refresh(); return r; }
    catch (ex) { setErr(ex.message); return null; }
  }
  async function addTeacher(e) {
    e.preventDefault();
    const r = await run(() => api.post('/api/teachers', { ...form, phone: form.phone }),
      (res) => res.invitation && res.invitation.sent
        ? `Teacher ${form.name} added — activation code emailed to ${form.email}.`
        : `Teacher ${form.name} added. Email setup is pending, so no activation code was sent yet — use Reset Account Access after SMTP is set, or set a temporary password from Edit.`);
    if (r) { setAddOpen(false); setForm({ name: '', teacherId: '', email: '', phone: '', department: '', shift: 'Evening', designation: '', employmentStatus: '' }); }
  }
  async function openPanel(kind, t) {
    setMenuId(''); setMenuPos(null); setMsg(''); setErr('');
    try {
      if (kind === 'profile' || kind === 'schedule' || kind === 'workload') {
        const r = await api.get(`/api/teachers/${t.teacherId}/profile`);
        setPanel({ kind, teacher: t, data: r });
      } else if (kind === 'activity') {
        const r = await api.get(`/api/teachers/${t.teacherId}/activity`);
        setPanel({ kind, teacher: t, data: r });
      } else if (kind === 'edit') {
        setEditForm({ name: t.name || '', email: t.email || '', phone: formatPkPhone(t.phone), department: t.department || '', shift: t.shift || 'Evening', designation: t.designation || '', qualification: t.qualification || '', employmentStatus: t.employmentStatus || '', employeeId: t.employeeId || '' });
        setPanel({ kind, teacher: t, data: null });
      } else if (kind === 'transfer') {
        setTransferTo('');
        const r = await api.get(`/api/teachers/${t.teacherId}/transfer-preview`);
        setPanel({ kind, teacher: t, data: r });
      } else if (kind === 'permissions') {
        setPanel({ kind, teacher: t, data: null });
      }
    } catch (ex) { setErr(ex.message); }
  }
  async function previewTransfer(toId) {
    setTransferTo(toId);
    if (!toId || !panel) return;
    try { const r = await api.get(`/api/teachers/${panel.teacher.teacherId}/transfer-preview?toTeacherId=${encodeURIComponent(toId)}`); setPanel({ ...panel, data: r }); }
    catch (ex) { setErr(ex.message); }
  }
  async function doTransfer() {
    if (!transferTo) { setErr('Choose the new teacher first.'); return; }
    if (panel.data && panel.data.conflicts && panel.data.conflicts.length) { setErr('Resolve the conflicts shown before transferring.'); return; }
    const r = await run(() => api.post(`/api/teachers/${panel.teacher.teacherId}/reassign-future`, { toTeacherId: transferTo }),
      (res) => `Future lectures transferred — ${res.movedLectures} lecture(s) and ${res.movedEntries} timetable entr(ies) moved, ${res.skippedLectures + res.skippedEntries} skipped.`);
    if (r) setPanel(null);
  }
  async function resetAccess(t) {
    setMenuId(''); setMenuPos(null);
    if (!await askConfirm(`Reset account access for ${t.name} (${t.teacherId})?\n\nAll sessions will be signed out and a one-time code will be emailed to the registered email. The current password is never shown.`)) return;
    await run(() => api.post(`/api/teachers/${t.teacherId}/reset-access`, {}), (r) => r.message);
  }
  async function deactivate(t) {
    setMenuId(''); setMenuPos(null);
    try {
      const c = await api.get(`/api/teachers/${t.teacherId}/future-counts`);
      const future = (c.lectures || 0) + (c.timetableEntries || 0);
      const warn = future ? `\n\nThis teacher has ${c.lectures} future lecture(s) and ${c.timetableEntries} timetable entr(ies). Review or transfer these lectures before deactivation.` : '';
      if (!await askConfirm(`Deactivate ${t.name} (${t.teacherId})?${warn}\n\nLogin will be blocked and sessions signed out. History stays.`)) return;
      await run(() => api.put(`/api/teachers/${t.teacherId}`, { active: false }), `${t.name} deactivated — history preserved.`);
    } catch (ex) { setErr(ex.message); }
  }
  async function deleteTeacher(t) {
    setMenuId(''); setMenuPos(null);
    const confirmName = await confirmDeleteName('teacher', t.name);
    if (!confirmName) return;
    await run(() => api.del(`/api/teachers/${t.teacherId}`, { confirmName }), `Teacher ${t.name} deleted (mistaken account, nothing linked).`);
  }
  async function saveEdit(e) {
    e.preventDefault();
    const r = await run(() => api.put(`/api/teachers/${panel.teacher.teacherId}`, editForm), `Profile updated for ${editForm.name}.`);
    if (r) setPanel(null);
  }
  async function loadLegacy() {
    try { setLegacy(await api.get('/api/admin/teachers/legacy-scope-report')); } catch (ex) { setErr(ex.message); }
  }
  async function migrateLegacy() {
    if (!await askConfirm('Move every fully-covered teacher to timetable-based access? Legacy records stay preserved for audit. Unmatched teachers keep their access and are listed for review.')) return;
    const r = await run(() => api.post('/api/admin/teachers/legacy-scope-migrate', {}),
      (res) => `Legacy migration done — ${res.migrated.length} teacher(s) moved to timetable access, ${res.unmatched.length} unmatched kept for review.`);
    if (r) loadLegacy();
  }
  const menuIcons = {
    profile: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 14a7 7 0 0 0-7 7h14a7 7 0 0 0-7-7Z',
    edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z',
    schedule: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z',
    permissions: 'M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10Z',
    transfer: 'M17 3l4 4-4 4M21 7H9M7 21l-4-4 4-4M3 17h12',
    reset: 'M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6',
    activity: 'M3 12h4l3-8 4 16 3-8h4',
    deactivate: 'M18.4 6.6a9 9 0 1 1-12.8 0M12 2v10',
    reactivate: 'M22 11.1V12a10 10 0 1 1-5.9-9.1M22 4 12 14l-3-3',
    trash: 'M3 6h18M8 6V4h8v2m1 0-1 14H8L7 6m4 4v6m4-6v6',
  };
  const MenuIcon = ({ name, danger }) => (
    <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${danger ? 'bg-red-50 text-red-600' : 'bg-[#EAF3F9] text-[#0A6E8C]'}`}>
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={menuIcons[name]} /></svg>
    </span>
  );
  const MenuItem = ({ icon, label, hint, danger, onClick }) => (
    <button type="button" role="menuitem" onClick={onClick}
      className={`group flex w-full items-center gap-2.5 border-0 bg-transparent px-2.5 py-1.5 text-left outline-none transition-colors focus-visible:bg-[#EAF3F9] ${danger ? 'hover:bg-red-50 focus-visible:bg-red-50' : 'hover:bg-slate-50'}`}>
      <MenuIcon name={icon} danger={danger} />
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-sm font-medium leading-5 ${danger ? 'text-red-700' : 'text-slate-800'}`}>{label}</span>
        {hint && <span className="block truncate text-xs leading-4 text-slate-500">{hint}</span>}
      </span>
      <svg viewBox="0 0 24 24" className={`h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5 ${danger ? 'text-red-300' : 'text-slate-300'}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
    </button>
  );
  function toggleMenu(t, e) {
    if (menuId === t.teacherId) { setMenuId(''); setMenuPos(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const width = Math.min(288, window.innerWidth - 24);
    const height = Math.min(446, window.innerHeight - 24);
    const left = Math.max(12, Math.min(r.right - width, window.innerWidth - width - 12));
    const top = r.bottom + 8 + height <= window.innerHeight - 12 ? r.bottom + 8 : Math.max(12, r.top - height - 8);
    setMenuPos({ left, top, width, maxHeight: height });
    setMenuId(t.teacherId);
  }
  useEffect(() => {
    if (!menuId) return undefined;
    const close = () => { setMenuId(''); setMenuPos(null); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    document.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('resize', close); window.removeEventListener('scroll', close, true); document.removeEventListener('keydown', onKey); };
  }, [menuId]);
  const statCards = stats ? [
    ['Total Faculty', stats.total], ['Active Faculty', stats.active],
    ['Inactive Faculty', stats.inactive], ['Pending Invitations', stats.pendingInvitations],
  ] : [];

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-xl font-bold text-slate-900">Teacher Management <HelpButton guide="teachers" /></h3>
          <p className="mt-1 text-sm text-slate-500">Manage faculty profiles, account access and teaching assignments. Teaching load comes from the published timetable.</p>
        </div>
        <button type="button" className={btnCls} onClick={() => setAddOpen(!addOpen)}>+ Add Teacher</button>
      </div>
      {msg && <div className="success mt-3">{msg}</div>}
      {err && <div className="error mt-3">{err}</div>}

      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {statCards.map(([label, value]) => (
          <div key={label} className="rounded-lg border border-slate-200 border-l-4 border-l-[#19A7CE] bg-slate-50 px-4 py-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</div>
            <div className="text-2xl font-bold tabular-nums text-slate-900">{value}</div>
          </div>
        ))}
      </div>

      {addOpen && (
        <form onSubmit={addTeacher} className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <b className="text-slate-900">Add Teacher</b>
          <p className="mb-3 text-sm text-slate-500">The teacher sets their own password through a one-time activation code emailed to the official email. No password is typed here.</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div><label className={labelCls}>Full Name</label><input required className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div><label className={labelCls}>Teacher ID</label><input required className={inputCls} value={form.teacherId} onChange={(e) => setForm({ ...form, teacherId: e.target.value })} placeholder="e.g. T-105" /></div>
            <div><label className={labelCls}>Official Email</label><input required type="email" className={inputCls} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
            <div><label className={labelCls}>Mobile Number</label><PhoneInput value={form.phone} onChange={(v) => setForm({ ...form, phone: v })} /></div>
            <div><label className={labelCls}>Home Department</label>
              <select required className={inputCls} value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })}>
                <option value="">Select department…</option>{departments.map((d) => <option key={d} value={d}>{d}</option>)}
              </select></div>
            <div><label className={labelCls}>Shift</label>
              <select className={inputCls} value={form.shift} onChange={(e) => setForm({ ...form, shift: e.target.value })}>{SHIFTS.map((s) => <option key={s} value={s}>{s}</option>)}</select></div>
            <div><label className={labelCls}>Designation</label>
              <select className={inputCls} value={form.designation} onChange={(e) => setForm({ ...form, designation: e.target.value })}>
                <option value="">Not set</option>{(data.designations || []).map((d) => <option key={d} value={d}>{d}</option>)}
              </select></div>
            <div><label className={labelCls}>Employment Status</label>
              <select className={inputCls} value={form.employmentStatus} onChange={(e) => setForm({ ...form, employmentStatus: e.target.value })}>
                <option value="">—</option>{['Permanent', 'Contract', 'Visiting', 'Probation'].map((x) => <option key={x} value={x}>{x}</option>)}
              </select></div>
          </div>
          <div className="mt-4 flex gap-2">
            <button type="submit" className={btnCls}>Add Teacher &amp; Send Activation</button>
            <button type="button" className={ghostCls} onClick={() => setAddOpen(false)}>Cancel</button>
          </div>
        </form>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div><label className={labelCls}>Search name / ID / email</label><input className={inputCls} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search teachers…" /></div>
        <div><label className={labelCls}>Department</label>
          <select className={inputCls} value={dept} onChange={(e) => setDept(e.target.value)}><option value="">All Departments</option>{departments.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
        <div><label className={labelCls}>Account Status</label>
          <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option><option value="active">Active</option><option value="inactive">Inactive</option><option value="pending">Pending Invitation</option>
          </select></div>
        <div><label className={labelCls}>Role</label>
          <select className={inputCls} value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">All Roles</option><option value="teacher">Teacher</option><option value="hod">HOD</option><option value="incharge">Timetable Incharge</option>
          </select></div>
      </div>

      {panel && (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <div className="flex items-center justify-between gap-3">
            <b className="text-slate-900">
              {panel.kind === 'profile' && `Profile — ${panel.teacher.name} (${panel.teacher.teacherId})`}
              {panel.kind === 'schedule' && `Teaching Schedule — ${panel.teacher.name}`}
              {panel.kind === 'workload' && `Assigned Teaching Load — ${panel.teacher.name}`}
              {panel.kind === 'edit' && `Edit Details — ${panel.teacher.name}`}
              {panel.kind === 'transfer' && `Transfer Future Lectures — ${panel.teacher.name}`}
              {panel.kind === 'activity' && `Activity — ${panel.teacher.name}`}
              {panel.kind === 'permissions' && `Permissions — ${panel.teacher.name}`}
            </b>
            <button type="button" className={ghostCls} onClick={() => setPanel(null)}>Close</button>
          </div>
          {panel.kind === 'permissions' && <TeacherPermissionsEditor teacher={panel.teacher} onSaved={() => { load(); refresh(); }} />}
          {panel.kind === 'profile' && panel.data && (
            <div className="mt-3 grid gap-4 text-sm text-slate-700 md:grid-cols-3">
              <div><b className="text-slate-900">Personal</b><br />{panel.data.teacher.name}<br />{panel.data.teacher.teacherId}<br />{panel.data.teacher.email || 'No email'}<br />{formatPkPhone(panel.data.teacher.phone) || 'No phone'}</div>
              <div><b className="text-slate-900">Employment</b><br />{panel.data.teacher.department}<br />{panel.data.teacher.designation || 'Designation not set'}<br />{panel.data.teacher.employmentStatus || 'Status not set'}{panel.teacher.isHod ? <><br />HOD role (college-wide admin)</> : null}</div>
              <div><b className="text-slate-900">Account</b><br />{panel.data.teacher.active === false ? 'Inactive' : 'Active'}<br />Last login: {panel.data.teacher.lastLogin ? new Date(panel.data.teacher.lastLogin).toLocaleString() : 'Never'}<br />Timetable Incharge: {panel.data.permissions.canManageTimetable ? 'Yes' : 'No'}</div>
              <div className="md:col-span-3"><b className="text-slate-900">Teaching (from published timetable)</b><br />
                Subjects: {panel.data.teaching.subjects.join(', ') || 'None yet'}<br />
                Classes: {panel.data.teaching.classes.join(' | ') || 'None yet'}<br />
                Weekly entries: {panel.data.teaching.weeklyEntries} · Shifts: {panel.data.teaching.shifts.join(', ') || '—'}
                {panel.data.legacyScopes.length > 0 && <><br />Legacy scope: {panel.data.teacher.legacyScopeDisabled ? 'migrated — timetable access only' : 'still granting access (see migration report below)'}</>}
              </div>
            </div>
          )}
          {panel.kind === 'workload' && panel.data && (() => {
            const w = panel.data.teaching.workload || { weeklyLectures: 0, weeklyUnits: 0, teachingWeeks: 16, lectureUnitsPerCreditHour: 16, rows: [] };
            return (
              <div className="mt-3">
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  {[['Weekly Lectures', w.weeklyLectures], ['Lecture Units / Week', w.weeklyUnits], ['Subjects', panel.data.teaching.subjects.length], ['Classes', panel.data.teaching.classes.length]].map(([label, value]) => (
                    <div key={label} className="rounded-lg border border-slate-200 border-l-4 border-l-[#19A7CE] bg-white px-4 py-3">
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</div>
                      <div className="text-2xl font-bold tabular-nums text-slate-900">{value}</div>
                    </div>
                  ))}
                </div>
                <p className="mt-3 text-sm text-slate-500">From the published timetable only. 1 credit hour = {w.lectureUnitsPerCreditHour} lecture units over {w.teachingWeeks} teaching weeks.</p>
                {w.rows.length === 0
                  ? <p className="mt-2 text-sm text-slate-500">No published timetable entries for this teacher yet — assign lectures in Timetable &amp; Classrooms.</p>
                  : <div className="tbl-wrap mt-3 overflow-x-auto"><table className="w-full text-sm">
                      <thead><tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                        <th className="py-2 pr-3">Subject</th><th className="py-2 pr-3">Class</th><th className="py-2 pr-3">Days</th>
                        <th className="py-2 pr-3">Lectures / Week</th><th className="py-2 pr-3">Units / Week</th><th className="py-2 pr-3">Credit Hours</th>
                        <th className="py-2 pr-3">Required Units</th><th className="py-2">Scheduled Units</th></tr></thead>
                      <tbody>{w.rows.map((r, i) => (
                        <tr key={i} className="border-b border-slate-100">
                          <td className="py-2.5 pr-3"><b className="text-slate-900">{r.subjectCode ? `${r.subjectCode} — ` : ''}{r.subject}</b>
                            <div className="text-xs text-slate-500" title={r.department}>{departmentShort(r.department)}{r.rooms.length ? ` · Room ${r.rooms.join(', ')}` : ''}</div></td>
                          <td className="py-2.5 pr-3">{r.classLabel}</td>
                          <td className="py-2.5 pr-3">{r.days.join(', ') || '—'}</td>
                          <td className="py-2.5 pr-3 tabular-nums">{r.weeklyLectures}</td>
                          <td className="py-2.5 pr-3 tabular-nums">{r.weeklyUnits}</td>
                          <td className="py-2.5 pr-3 tabular-nums">{r.creditHours ?? 'Not recorded'}</td>
                          <td className="py-2.5 pr-3 tabular-nums">{r.requiredUnits ?? '—'}</td>
                          <td className="py-2.5 tabular-nums">{r.scheduledUnits}
                            {r.shortfallUnits > 0 && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">{r.shortfallUnits} short</span>}
                            {r.excessUnits > 0 && <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">{r.excessUnits} extra</span>}
                          </td>
                        </tr>))}</tbody></table></div>}
                <div className="mt-4 flex flex-wrap gap-2">
                  <button type="button" className={btnCls} onClick={() => goTo && goTo('timetable')}>Open Timetable &amp; Classrooms</button>
                  <button type="button" className={ghostCls} onClick={() => openPanel('schedule', panel.teacher)}>View Teaching Schedule</button>
                </div>
              </div>
            );
          })()}
          {panel.kind === 'schedule' && panel.data && (
            panel.data.teaching.schedule.length === 0
              ? <p className="mt-2 text-sm text-slate-500">No published timetable entries for this teacher yet.</p>
              : <div className="tbl-wrap mt-3"><table><thead><tr><th>Day</th><th>Time</th><th>Subject</th><th>Class</th><th>Room</th></tr></thead>
                <tbody>{panel.data.teaching.schedule.map((e, i) => <tr key={i}><td>{e.day}</td><td>{e.startTime}–{e.endTime}</td><td>{e.subject}</td><td>{e.classLabel}</td><td>{e.room || '—'}</td></tr>)}</tbody></table></div>
          )}
          {panel.kind === 'edit' && editForm && (
            <form onSubmit={saveEdit} className="mt-3">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div><label className={labelCls}>Full Name</label><input required className={inputCls} value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></div>
                <div><label className={labelCls}>Employee ID</label><input className={inputCls} value={editForm.employeeId} onChange={(e) => setEditForm({ ...editForm, employeeId: e.target.value })} /></div>
                <div><label className={labelCls}>Official Email</label><input required type="email" className={inputCls} value={editForm.email} onChange={(e) => setEditForm({ ...editForm, email: e.target.value })} /></div>
                <div><label className={labelCls}>Mobile Number</label><PhoneInput value={editForm.phone} onChange={(v) => setEditForm({ ...editForm, phone: v })} /></div>
                <div><label className={labelCls}>Home Department</label>
                  <select className={inputCls} value={editForm.department} onChange={(e) => setEditForm({ ...editForm, department: e.target.value })}>{departments.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
                <div><label className={labelCls}>Designation</label>
                  <select className={inputCls} value={editForm.designation} onChange={(e) => setEditForm({ ...editForm, designation: e.target.value })}>
                    <option value="">Not set</option>{(data.designations || []).map((d) => <option key={d} value={d}>{d}</option>)}
                    {editForm.designation && !(data.designations || []).includes(editForm.designation) && <option value={editForm.designation}>{editForm.designation}</option>}
                  </select></div>
                <div><label className={labelCls}>Qualification</label><input className={inputCls} value={editForm.qualification} onChange={(e) => setEditForm({ ...editForm, qualification: e.target.value })} /></div>
                <div><label className={labelCls}>Employment Status</label>
                  <select className={inputCls} value={editForm.employmentStatus} onChange={(e) => setEditForm({ ...editForm, employmentStatus: e.target.value })}>
                    <option value="">—</option>{['Permanent', 'Contract', 'Visiting', 'Probation'].map((x) => <option key={x} value={x}>{x}</option>)}
                  </select></div>
              </div>
              <div className="mt-4 flex gap-2"><button type="submit" className={btnCls}>Save Details</button><button type="button" className={ghostCls} onClick={() => setPanel(null)}>Cancel</button></div>
            </form>
          )}
          {panel.kind === 'transfer' && panel.data && (
            <div className="mt-3 text-sm text-slate-700">
              <p>{panel.data.lectures.length} future lecture(s) and {panel.data.entries.length} timetable entr(ies) will move. Completed lectures and history never change.</p>
              <div className="mt-3 max-w-sm"><label className={labelCls}>New Teacher</label>
                <select className={inputCls} value={transferTo} onChange={(e) => previewTransfer(e.target.value)}>
                  <option value="">Select a teacher…</option>
                  {data.teachers.filter((x) => x.teacherId !== panel.teacher.teacherId && x.active !== false).map((x) => <option key={x.teacherId} value={x.teacherId}>{x.name} ({x.teacherId})</option>)}
                </select></div>
              {panel.data.conflicts.length > 0 && <div className="error mt-3">{panel.data.conflicts.join(' ')}</div>}
              {(panel.data.entries.length > 0 || panel.data.lectures.length > 0) && (
                <div className="tbl-wrap mt-3"><table><thead><tr><th>When</th><th>Subject</th><th>Class</th><th>Room</th></tr></thead>
                  <tbody>
                    {panel.data.entries.map((e, i) => <tr key={`e${i}`}><td>{e.day} {e.startTime}–{e.endTime}</td><td>{e.subject}</td><td>{e.classLabel}</td><td>{e.room || '—'}</td></tr>)}
                    {panel.data.lectures.map((l, i) => <tr key={`l${i}`}><td>{l.date}</td><td>{l.subject}</td><td>{l.classLabel}</td><td>{l.room || '—'}</td></tr>)}
                  </tbody></table></div>
              )}
              <div className="mt-4 flex gap-2">
                <button type="button" className={btnCls} onClick={doTransfer} disabled={!transferTo || panel.data.conflicts.length > 0}>Confirm Transfer</button>
                <button type="button" className={ghostCls} onClick={() => setPanel(null)}>Cancel</button>
              </div>
            </div>
          )}
          {panel.kind === 'activity' && panel.data && (
            panel.data.rows.length === 0
              ? <p className="mt-2 text-sm text-slate-500">No recorded activity for this teacher yet.</p>
              : <div className="tbl-wrap mt-3"><table><thead><tr><th>When</th><th>Event</th><th>Actor</th><th>Description</th><th>Result</th></tr></thead>
                <tbody>{panel.data.rows.map((a) => <tr key={a.id}><td className="whitespace-nowrap">{new Date(a.at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td>{a.type}</td><td>{a.actor}</td><td>{a.description}</td><td>{a.result}</td></tr>)}</tbody></table></div>
          )}
        </div>
      )}

      <div className="tbl-wrap mt-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
            <th className="py-2 pr-3">Teacher</th><th className="py-2 pr-3">Teacher ID</th><th className="py-2 pr-3">Home Department</th>
            <th className="py-2 pr-3">Assigned Teaching Load</th><th className="py-2 pr-3">Account Status</th><th className="py-2 pr-3">Last Login</th><th className="py-2 text-right">Actions</th>
          </tr></thead>
          <tbody>
            {shown.map((t) => (
              <tr key={t.teacherId} className="border-b border-slate-100">
                <td className="py-3 pr-3"><b className="text-slate-900">{t.name}</b>{t.isHod && <span className="ml-2 rounded-full bg-[#EAF3F9] px-2 py-0.5 text-xs font-semibold text-[#0A6E8C]">HOD</span>}
                  {t.designation && <div className="text-xs text-slate-500">{t.designation}</div>}</td>
                <td className="py-3 pr-3 tabular-nums">{t.teacherId}</td>
                <td className="py-3 pr-3"><span title={t.department} className="inline-flex min-w-9 justify-center rounded-md bg-slate-100 px-2 py-1 text-xs font-bold tracking-wide text-slate-700">{departmentShort(t.department)}</span></td>
                <td className="py-3 pr-3">
                  <button type="button" onClick={() => openPanel('workload', t)} title={`View ${t.name}'s teaching load`}
                    className="group w-full min-w-44 rounded-lg border border-transparent bg-transparent px-2 py-1.5 text-left outline-none transition-colors hover:border-[#C9D6E2] hover:bg-[#EAF3F9]/60 focus-visible:border-[#0A6E8C]">
                    {t.teachingLoad && t.teachingLoad.entries > 0 ? <>
                      <span className="block text-sm font-semibold text-slate-800 group-hover:text-[#0C2239]">
                        {t.teachingLoad.entries} weekly lecture{t.teachingLoad.entries === 1 ? '' : 's'}
                        <span className="font-normal text-slate-500"> · {t.teachingLoad.weeklyUnits ?? t.teachingLoad.entries} units/week</span>
                      </span>
                      {t.teachingLoad.subjects.length > 0 && <span className="block truncate text-xs text-slate-500">{t.teachingLoad.subjects.join(', ')}</span>}
                    </> : <span className="text-sm text-slate-500">No lectures assigned</span>}
                  </button>
                </td>
                <td className="py-3 pr-3">{t.active === false
                  ? <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">Inactive</span>
                  : (t.activationPending || (!t.lastLogin && t.mustChangePassword))
                    ? <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">Pending Invitation</span>
                    : <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700">Active</span>}</td>
                <td className="py-3 pr-3 whitespace-nowrap">{t.lastLogin ? new Date(t.lastLogin).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Never'}</td>
                <td className="py-3 text-right">
                  <button type="button" aria-label={`Actions for ${t.name}`} aria-haspopup="menu" aria-expanded={menuId === t.teacherId}
                    className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border bg-white outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#19A7CE]/30 ${menuId === t.teacherId ? 'border-[#0A6E8C] text-[#0A6E8C] ring-2 ring-[#19A7CE]/15' : 'border-slate-300 text-slate-600 hover:border-[#0A6E8C] hover:text-[#0A6E8C]'}`}
                    onClick={(e) => toggleMenu(t, e)}>
                    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {menuId && menuPos && (() => {
        const t = shown.find((x) => x.teacherId === menuId);
        if (!t) return null;
        return (
          <>
            <button type="button" aria-label="Close actions menu" className="fixed inset-0 z-40 cursor-default border-0 bg-transparent p-0" onClick={() => { setMenuId(''); setMenuPos(null); }} />
            <div role="menu" aria-label={`Actions for ${t.name}`}
              className="fixed z-50 overflow-y-auto rounded-2xl border border-slate-200 bg-white p-1.5 shadow-[0_18px_45px_rgba(13,35,59,0.18)] ring-1 ring-slate-900/5"
              style={{ left: menuPos.left, top: menuPos.top, width: menuPos.width, maxHeight: menuPos.maxHeight }}>
              <div className="flex items-center gap-3 px-3 pb-2 pt-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#0D233B] text-xs font-bold tracking-wide text-white">
                  {t.name.split(/\s+/).filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase()}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-slate-900">{t.name}</span>
                  <span className="block truncate text-xs text-slate-500">{t.teacherId} · {departmentShort(t.department)}</span>
                </span>
              </div>
              <div className="mx-2 border-t border-slate-100" />
              <div className="py-1">
                <MenuItem icon="profile" label="View Profile" onClick={() => openPanel('profile', t)} />
                <MenuItem icon="edit" label="Edit Details" onClick={() => openPanel('edit', t)} />
                <MenuItem icon="schedule" label="View Teaching Schedule" onClick={() => openPanel('schedule', t)} />
                <MenuItem icon="permissions" label="Permissions" onClick={() => openPanel('permissions', t)} />
                <MenuItem icon="transfer" label="Transfer Future Lectures" onClick={() => openPanel('transfer', t)} />
                <MenuItem icon="activity" label="View Activity" onClick={() => openPanel('activity', t)} />
              </div>
              <div className="mx-2 border-t border-slate-100" />
              <div className="py-1">
                <MenuItem icon="reset" label="Reset Account Access" onClick={() => resetAccess(t)} />
                {t.active === false
                  ? <MenuItem icon="reactivate" label="Reactivate Account" onClick={() => { setMenuId(''); setMenuPos(null); run(() => api.put(`/api/teachers/${t.teacherId}`, { active: true }), `${t.name} reactivated.`); }} />
                  : <MenuItem icon="deactivate" label="Deactivate Account" danger onClick={() => deactivate(t)} />}
              </div>
              <div className="mx-2 border-t border-red-100" />
              <div className="py-1">
                <MenuItem icon="trash" label="Delete Mistaken Account" danger onClick={() => deleteTeacher(t)} />
              </div>
            </div>
          </>
        );
      })()}
      {shown.length === 0 && <p className="mt-3 text-sm text-slate-500">No teachers match these filters.</p>}

      <div className="mt-6 rounded-lg border border-slate-200 bg-slate-50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <b className="text-slate-900">Legacy Scope Migration</b>
            <p className="text-sm text-slate-500">Old checkbox class scopes are checked against the published timetable. Fully-covered teachers move to timetable-based access; unmatched keep access until reviewed. Records are preserved.</p>
          </div>
          <div className="flex gap-2">
            <button type="button" className={ghostCls} onClick={loadLegacy}>View Report</button>
            <button type="button" className={btnCls} onClick={migrateLegacy}>Migrate Covered Teachers</button>
          </div>
        </div>
        {legacy && (
          <div className="mt-3 text-sm text-slate-700">
            <p>{legacy.summary.teachersWithLegacy} teacher(s) with legacy scope · {legacy.summary.fullyCovered} fully covered · {legacy.summary.unmatched} unmatched · {legacy.summary.alreadyDisabled} already migrated.</p>
            {legacy.rows.map((r) => (
              <div key={r.teacherId} className="mt-2 border-t border-slate-200 pt-2">
                <b>{r.name} ({r.teacherId})</b> — {r.legacyScopeDisabled ? 'migrated, timetable access only' : r.fullyCovered ? 'covered by timetable, ready to migrate' : 'unmatched, access kept'}
                {r.scopes.filter((s) => !s.covered).map((s, i) => <div key={i} className="text-slate-500">{departmentShort(s.department)} · {s.session} · {s.shift} — missing timetable cover for: {s.missingSubjects.join(', ') || 'this class'}</div>)}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}


/* Super Admin marking attendance: the same scanner console teachers use,
   opened on behalf of a chosen teacher (lectures are recorded under that
   teacher, exactly as when the teacher marks them himself). */
function AdminScanner({ data }) {
  const [teacherId, setTeacherId] = useState('');
  const teacher = data.teachers.find((t) => t.teacherId === teacherId) || null;
  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Mark Attendance — Super Admin</h3>
        <p className="muted">Choose the teacher whose lecture you are marking. The scanner console below is the teacher's own console — the lecture is recorded under the selected teacher.</p>
        <div style={{ maxWidth: 340 }}>
          <label>Teacher</label>
          <select value={teacherId} onChange={(e) => setTeacherId(e.target.value)}>
            <option value="">Select a teacher…</option>
            {data.teachers.map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId}) — {departmentShort(t.department)} • {t.shift}</option>)}
          </select>
        </div>
      </div>
      {teacher
        ? <Scanner key={teacher.teacherId} data={data} teacher={teacher} />
        : <div className="card"><p className="muted">Select a teacher above to open the scanner console.</p></div>}
    </div>
  );
}

/* Attendance policy (Phase 5): the defaulter threshold AND the two
   calculation toggles live together — one card, one save. The
   toggles are read by the single shared calculation service on the
   server, so the dashboards, Reports Center, exports and the
   student portal all follow them at once. Both default ON, which is
   the behaviour the system has always had. */
function ThresholdSetting() {
  const [value, setValue] = useState('');
  const [lateCounts, setLateCounts] = useState(true);
  const [leaveExcluded, setLeaveExcluded] = useState(true);
  const [workloadWarn, setWorkloadWarn] = useState('6');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get('/api/settings').then((r) => {
      setValue(String(r.defaulterThreshold));
      setLateCounts(r.lateCountsAsAttended !== false);
      setLeaveExcluded(r.excludeApprovedLeave !== false);
      setWorkloadWarn(String(r.workloadWarningAssignments || 6));
    }).catch(() => {});
  }, []);
  async function save() {
    setMsg(''); setErr('');
    try {
      const r = await api.post('/api/settings', {
        defaulterThreshold: Number(value),
        lateCountsAsAttended: lateCounts,
        excludeApprovedLeave: leaveExcluded,
        workloadWarningAssignments: Number(workloadWarn),
      });
      setValue(String(r.defaulterThreshold));
      setLateCounts(r.lateCountsAsAttended !== false);
      setLeaveExcluded(r.excludeApprovedLeave !== false);
      setWorkloadWarn(String(r.workloadWarningAssignments || 6));
      setMsg('Attendance policy saved — every dashboard, report, export and student page now uses it.');
    } catch (ex) { setErr(ex.message); }
  }
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Attendance Policy &amp; Defaulter Threshold <HelpButton guide="settings" /></h3>
      <p className="muted">Students whose attendance percentage falls below the threshold appear in the Defaulter Report and defaulter exports. The two policy switches change how every percentage in the system is calculated.</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div style={{ maxWidth: 220 }}>
          <label>Defaulter Threshold (%)</label>
          <input type="number" min="1" max="100" value={value} onChange={(e) => setValue(e.target.value)} />
        </div>
        <div style={{ maxWidth: 260 }}>
          <label>Teacher workload warning (assignments)</label>
          <input type="number" min="1" max="100" value={workloadWarn} onChange={(e) => setWorkloadWarn(e.target.value)} />
          <span className="muted" style={{ fontSize: 12.5 }}>Workload warning level for teacher allocation in the timetable (warning only, never a hard block).</span>
        </div>
      </div>
      <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 12 }}>
        <input type="checkbox" checked={lateCounts} onChange={(e) => setLateCounts(e.target.checked)} style={{ marginTop: 3 }} />
        <span><b>Late counts as attended</b><br /><span className="muted">ON: percentage = (Present + Late) ÷ Eligible. OFF: Late no longer counts — percentage = Present ÷ Eligible.</span></span>
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 10 }}>
        <input type="checkbox" checked={leaveExcluded} onChange={(e) => setLeaveExcluded(e.target.checked)} style={{ marginTop: 3 }} />
        <span><b>Exclude approved leave from eligible lectures</b><br /><span className="muted">ON: a lecture on an approved-leave day is left out of the student&apos;s total. OFF: approved-leave lectures count in the total (shown as Leave, not attended).</span></span>
      </label>
      <div style={{ marginTop: 14 }}>
        <button className="btn amber" onClick={save}>Save Attendance Policy</button>
      </div>
    </div>
  );
}


/* Phase 10C: owner-approved demo dataset (the college Evening
   timetable) — Super Admin only; the card hides itself for HODs
   because the status endpoint refuses them. Seeding is idempotent
   and runs in phases; removal deletes ONLY demo-marked records. */
function DemoDataCard({ refresh }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [hidden, setHidden] = useState(false);
  async function load() {
    try { setStatus(await api.get('/api/admin/demo-data/status')); }
    catch { setHidden(true); }
  }
  useEffect(() => { load(); }, []);
  if (hidden) return null;
  async function seed() {
    if (!await askConfirm('Load the demo dataset (college Evening timetable: departments, subjects, teachers, students, offerings, assignments, timetable + coming lectures)?\n\nSafe to run again — it never duplicates. Take a backup first if this is production.')) return;
    setBusy(true); setErr(''); setMsg('Seeding demo data…');
    try {
      for (const phase of ['academic', 'people', 'offerings', 'assignments']) {
        const r = await api.post('/api/admin/demo-data/seed', { confirm: 'SEED DEMO DATA', phase });
        if (r.errors && r.errors.length) throw new Error(`${phase}: ${r.errors.slice(0, 3).join(' | ')}`);
        setMsg(`Demo seed: ${phase} done…`);
      }
      let offset = 0;
      for (;;) {
        const r = await api.post('/api/admin/demo-data/seed', { confirm: 'SEED DEMO DATA', phase: 'timetable', offset, limit: 50 });
        if (r.errors && r.errors.length) throw new Error(`timetable: ${r.errors.slice(0, 3).join(' | ')}`);
        setMsg(`Demo seed: timetable ${r.nextOffset}/${r.total}…`);
        if (r.done) break;
        offset = r.nextOffset;
      }
      setMsg('Demo dataset loaded. Every demo record is marked and can be removed below.');
      await load();
      if (refresh) refresh();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function remove() {
    if (!await askConfirm('Remove ALL demo data?\n\nOnly demo-marked records are deleted (demo teachers/students, offerings, assignments, timetable, generated lectures and their attendance). Real records stay untouched.')) return;
    setBusy(true); setErr(''); setMsg('');
    try {
      const r = await api.post('/api/admin/demo-data/remove', { confirm: 'REMOVE DEMO DATA' });
      const total = Object.values(r.removed || {}).reduce((a, b) => a + b, 0);
      setMsg(`Demo data removed (${total} records). Real data untouched.`);
      await load();
      if (refresh) refresh();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  const d = status && status.demo;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Demo Dataset — College Evening Timetable</h3>
      <p className="muted">
        The BS 5th (2024–28) + BS 7th (2023–27) Evening timetable with demo teachers, demo students,
        subject offerings, teaching assignments and generated lectures, so every feature can be tested.
        Demo teachers sign in as T-901… with password Demo#901… (forced change on first login);
        demo students are rolls 990001… with password Demo#123.
      </p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      {d && (
        <p className="muted">
          {status.seeded ? 'Loaded' : 'Not loaded'} — demo teachers {d.teachers}, students {d.students},
          subjects {d.subjects}, offerings {d.offerings}, assignments {d.teachingAssignments},
          timetable entries {d.timetable}, lectures {d.lectures}.
        </p>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn" disabled={busy} onClick={seed}>{busy ? 'Working…' : 'Load / top-up demo data'}</button>
        <button className="btn red" disabled={busy || !(status && status.seeded)} onClick={remove}>Remove demo data</button>
      </div>
    </div>
  );
}

/* Phase 8: WhatsApp attendance alerts (ZapClaw). When a student's
   attendance falls below the defaulter threshold, RollSync sends the
   "shortage" template; at or below 60% it sends the stronger
   "warning" template — at most once per tier per 7 days, and only
   when this card is configured (API key saved) AND switched on. The
   API key is write-only: the server never sends it back, this card
   only ever learns whether one is saved. */
const WA_SHORTAGE_TEMPLATE_TEXT = 'Hello {{1}}, your attendance is {{2}}%, which is below the college requirement of {{3}}%. Please improve your attendance, otherwise you may be placed on the defaulter list. — RollSync, Govt. Graduate College Samanabad Faisalabad';
const WA_WARNING_TEMPLATE_TEXT = 'URGENT — Attendance Warning: {{1}}, your attendance has fallen to only {{2}}% (required: {{3}}%). This is a critical level. Please correct your attendance immediately and contact your teacher. — RollSync, Govt. Graduate College Samanabad Faisalabad';
function WhatsAppAlertsCard() {
  const [enabled, setEnabled] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [shortageTemplate, setShortageTemplate] = useState('rollsync_attendance_shortage');
  const [warningTemplate, setWarningTemplate] = useState('rollsync_attendance_warning');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get('/api/settings').then((r) => {
      setEnabled(r.whatsappAlertsEnabled === true);
      setConfigured(r.whatsappConfigured === true);
      if (r.whatsappShortageTemplate) setShortageTemplate(r.whatsappShortageTemplate);
      if (r.whatsappWarningTemplate) setWarningTemplate(r.whatsappWarningTemplate);
    }).catch(() => {});
  }, []);
  async function save() {
    setMsg(''); setErr(''); setBusy(true);
    try {
      const body = {
        whatsappAlertsEnabled: enabled,
        whatsappShortageTemplate: shortageTemplate.trim(),
        whatsappWarningTemplate: warningTemplate.trim(),
      };
      if (clearKey) body.whatsappZapclawApiKey = null;
      else if (apiKey.trim()) body.whatsappZapclawApiKey = apiKey.trim();
      const r = await api.post('/api/settings', body);
      setConfigured(r.whatsappConfigured === true);
      setEnabled(r.whatsappAlertsEnabled === true);
      setApiKey(''); setClearKey(false);
      setMsg(r.whatsappConfigured
        ? 'WhatsApp alert settings saved.'
        : 'Settings saved — but no API key is saved yet, so WhatsApp messages will not be sent (the in-app warnings still work).');
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>WhatsApp Attendance Alerts</h3>
      <p className="muted">
        When a student&apos;s attendance falls below the defaulter threshold, RollSync messages him on WhatsApp
        (shortage alert), and again — more strongly — if it reaches 60% or below. At most one message per
        level every 7 days. The in-app warnings work whether or not WhatsApp is configured.
      </p>
      <p>
        Status: {configured
          ? <b style={{ color: 'var(--teal, #0e7a5f)' }}>Configured — API key saved</b>
          : <b style={{ color: '#b3541e' }}>Not configured</b>}
        {configured && !enabled && <span className="muted"> (saved, but the switch below is OFF — nothing will be sent)</span>}
      </p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 8 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} style={{ marginTop: 3 }} />
        <span><b>Send WhatsApp attendance alerts</b><br /><span className="muted">OFF: no WhatsApp messages are sent, whatever else is configured.</span></span>
      </label>
      <div className="row" style={{ alignItems: 'end', marginTop: 12 }}>
        <div>
          <label>ZapClaw API Key</label>
          <input type="password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setClearKey(false); }}
            placeholder={configured ? 'Saved — leave blank to keep it' : 'Paste the API key from ZapClaw → API keys'} autoComplete="off" />
          <span className="muted">The key is stored on the server only and is never shown again. {configured && (
            <button type="button" className="btn small" style={{ marginLeft: 6 }} onClick={() => { setClearKey(true); setApiKey(''); }}>Remove saved key</button>)}
            {clearKey && <span> — the saved key will be removed when you save.</span>}</span>
        </div>
      </div>
      <div className="row" style={{ alignItems: 'end', marginTop: 12 }}>
        <div>
          <label>Shortage Template Name (below threshold)</label>
          <input value={shortageTemplate} onChange={(e) => setShortageTemplate(e.target.value)} />
        </div>
        <div>
          <label>Warning Template Name (60% or below)</label>
          <input value={warningTemplate} onChange={(e) => setWarningTemplate(e.target.value)} />
        </div>
        <div style={{ flex: '0 0 auto' }}>
          <button className="btn amber" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save WhatsApp Settings'}</button>
        </div>
      </div>
      <div style={{ marginTop: 14 }}>
        <p className="muted" style={{ marginBottom: 6 }}>
          <b>Before messages can go out</b>, create these two templates in ZapClaw (WhatsApp → Templates) with
          exactly the names above and wait for Meta&apos;s approval. Variables: {'{{1}}'} = student name,
          {'{{2}}'} = attendance %, {'{{3}}'} = required %. Messages are sent <b>from the MALAC WhatsApp number
          +92 323 6016684</b> (the connected WhatsApp Business account). The ZapClaw free plan includes
          500 messages/month — the once-per-level-per-week rule keeps usage low.
        </p>
        <label>Shortage template text</label>
        <div className="muted" style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>{WA_SHORTAGE_TEMPLATE_TEXT}</div>
        <label>Warning template text</label>
        <div className="muted" style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 10px' }}>{WA_WARNING_TEMPLATE_TEXT}</div>
      </div>
    </div>
  );
}

/* Phase 5: Admin announcement — posts a real notification to every
   active teacher and/or student in the chosen audience. */
function AnnouncementCard() {
  const [audience, setAudience] = useState('all');
  const [message, setMessage] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function post() {
    setMsg(''); setErr('');
    if (!message.trim()) { setErr('Write the announcement first.'); return; }
    setBusy(true);
    try {
      const r = await api.post('/api/notifications/announce', {
        audience, message: message.trim(),
        startsAt: startsAt || null, expiresAt: expiresAt || null,
      });
      setMsg(`Announcement sent to ${r.sent} recipient(s). It appears under their bell icon${startsAt ? ` from ${startsAt}` : ''} and auto-expires ${String(r.expiresAt || '').slice(0, 10)}.`);
      setMessage(''); setStartsAt(''); setExpiresAt('');
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Post an Announcement</h3>
      <p className="muted">The announcement is delivered as a notification to the chosen audience — it appears under their bell icon.</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div style={{ maxWidth: 220 }}>
          <label>Audience</label>
          <select value={audience} onChange={(e) => setAudience(e.target.value)}>
            <option value="all">All (Teachers + Students)</option>
            <option value="teachers">Teachers only</option>
            <option value="students">Students only</option>
          </select>
        </div>
        <div>
          <label>Announcement</label>
          <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="e.g. College will remain closed tomorrow" />
        </div>
        <div style={{ maxWidth: 170 }}>
          <label>Show from (optional)</label>
          <input type="date" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
        </div>
        <div style={{ maxWidth: 170 }}>
          <label>Expires (default 30 days)</label>
          <input type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </div>
        <div style={{ flex: '0 0 auto' }}>
          <button className="btn amber" onClick={post} disabled={busy}>{busy ? 'Sending…' : 'Post Announcement'}</button>
        </div>
      </div>
    </div>
  );
}

/* Phase 3 (GAP-016): Academic Structure — the Super Admin manages
   Departments, Programmes, Sessions, Semesters and Subjects as
   database records. Values are created, edited and DEACTIVATED —
   never deleted: a deactivated value stays on every historical
   record and report, it simply stops being selectable in forms.
   Duplicate names (and subject codes within their context) are
   rejected by the server with a clear message. */
const ACADEMIC_KIND_META = [
  { kind: 'departments', label: 'Departments' },
  { kind: 'programmes', label: 'Programmes' },
  { kind: 'sessions', label: 'Sessions' },
  { kind: 'semesters', label: 'Semesters' },
  { kind: 'shifts', label: 'Shifts' },
  /* Subjects have their own dedicated Subject Catalogue page — no duplicate tab here. */
  { kind: 'groups', label: 'Class Groups' },
  { kind: 'rooms', label: 'Rooms' },
  { kind: 'periodTemplates', label: 'Period Templates' },
];
const TEMPLATE_DAY_LABELS = { standard: 'Mon to Thu (standard)', friday: 'Friday', examination: 'Examination', special: 'Special' };
/* Guarded delete confirmation: type the exact name. Returns the
   typed name, or null when cancelled/mismatched. Server re-checks
   the name AND refuses when anything is linked to the record. */
async function confirmDeleteName(label, name) {
  const typed = await askPrompt(`Delete ${label} "${name}" permanently?\n\nThis is only for a record created by mistake. If anything is linked to it (students, timetable, lectures, history), deletion will be refused — use Deactivate instead.\n\nType the exact name to confirm:`);
  if (typed === null) return null;
  if (typed.trim().toLowerCase() !== String(name).trim().toLowerCase()) {
    await askAlert(`Name did not match "${name}" — nothing was deleted.`);
    return null;
  }
  return typed.trim();
}
function AcademicStructure({ data, refresh }) {
  const [kind, setKind] = useState('departments');
  const blankForm = { name: '', department: '', code: '', programme: '', programmes: [], shared: false, semester: '', typicalSemester: '', session: '', teacherId: '', creditHours: '', theoryHours: '', practicalHours: '', subjectType: 'Theory', shift: '', rollFrom: '', rollTo: '', type: 'Classroom', latitude: '', longitude: '', radiusM: '10', reason: '', dayType: 'standard', periods: [{ number: 1, start: '08:00', end: '08:50' }] };
  const [form, setForm] = useState(blankForm);
  const [editingId, setEditingId] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);
  const acad = data.academic || {};
  const lists = academicLists(data);
  const allRows = kind === 'subjects' ? (data.subjects || []) : (acad[kind] || []);
  const unassignedCount = kind === 'subjects' ? allRows.filter((r) => !r.teacherId).length : 0;
  const rows = (kind === 'subjects' && onlyUnassigned) ? allRows.filter((r) => !r.teacherId) : allRows;
  const teacherById = (id) => (data.teachers || []).find((t) => t.teacherId === id) || null;
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const blank = blankForm;

  function switchKind(k) { setKind(k); setEditingId(''); setForm(blank); setMsg(''); setErr(''); setOnlyUnassigned(false); }
  function startEdit(r) {
    setEditingId(r.id);
    setForm({
      ...blankForm,
      name: r.name || '', department: r.department || '', code: r.code || '',
      programme: r.programme || '', programmes: Array.isArray(r.programmes) ? r.programmes : (r.programme ? [r.programme] : []),
      semester: r.semester || '', typicalSemester: r.typicalSemester || r.semester || '',
      session: r.session || '', teacherId: r.teacherId || '', shared: r.shared === true,
      creditHours: r.creditHours ?? '', theoryHours: r.theoryHours ?? '', practicalHours: r.practicalHours ?? '',
      subjectType: r.subjectType || 'Theory', shift: r.shift || '',
      rollFrom: r.rollFrom ?? '', rollTo: r.rollTo ?? '',
      type: r.type || 'Classroom', latitude: r.latitude ?? '', longitude: r.longitude ?? '', radiusM: r.radiusM ?? '10', reason: '', dayType: r.dayType || 'standard',
      periods: Array.isArray(r.periods) && r.periods.length ? r.periods.map((x) => ({ ...x })) : blankForm.periods,
    });
    setMsg(''); setErr('');
  }
  async function submit(e) {
    e.preventDefault();
    setMsg(''); setErr(''); setBusy(true);
    try {
      const payload = { ...form, periods: (form.periods || []).map((x) => ({ number: Number(x.number), start: x.start, end: x.end })) };
      if (editingId) { await api.put(`/api/academic/${kind}/${editingId}`, payload); setMsg(`"${form.name}" updated.`); }
      else { await api.post(`/api/academic/${kind}`, payload); setMsg(`"${form.name}" added.`); }
      setEditingId(''); setForm(blank);
      refresh();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  async function setActive(r, active) {
    setMsg(''); setErr('');
    /* Phase 7 (G-04): BEFORE deactivating, fetch the dependency
       counts and confirm with them named — history is always kept,
       but the Admin sees the impact first. Applies to every kind,
       subjects included. */
    if (!active) {
      try {
        const depRes = await api.get(`/api/academic/${kind}/${r.id}/dependencies`);
        const deps = depRes.dependencies || depRes || {};
        const nStudents = deps.students ?? deps.studentCount ?? 0;
        const nLectures = deps.lectures ?? deps.lectureCount ?? 0;
        const extra = Object.entries(deps)
          .filter(([k, v]) => !['students', 'studentCount', 'lectures', 'lectureCount'].includes(k) && typeof v === 'number' && v > 0)
          .map(([k, v]) => `${v} ${k}`);
        const kindLabel = { departments: 'department', programmes: 'programme', sessions: 'session', semesters: 'semester', subjects: 'subject', shifts: 'shift', groups: 'class group', rooms: 'room', periodTemplates: 'period template' }[kind] || 'record';
        const detail = [`${nStudents} students`, `${nLectures} lectures`, ...extra].join(' and ');
        if (!await askConfirm(`This ${kindLabel} has ${detail} on record. Deactivate anyway? History is kept.`)) return;
      } catch (ex) { setErr(ex.message); return; }
    }
    try {
      const res = await api.post(`/api/academic/${kind}/${r.id}/${active ? 'reactivate' : 'deactivate'}`, {});
      const deps = res.dependencies && Object.keys(res.dependencies).length
        ? ` (${Object.entries(res.dependencies).map(([k, v]) => `${v} ${k}`).join(', ')} on record — history is kept)`
        : '';
      setMsg(`"${r.name}" ${active ? 'reactivated' : 'deactivated'}${active ? '' : deps}.`);
      refresh();
    } catch (ex) { setErr(ex.message); }
  }

  async function deleteRecord(r) {
    setMsg(''); setErr('');
    const kindLabel = { departments: 'department', programmes: 'programme', sessions: 'session', semesters: 'semester', subjects: 'subject', shifts: 'shift', groups: 'class group', rooms: 'room', periodTemplates: 'period template' }[kind] || 'record';
    const confirmName = await confirmDeleteName(kindLabel, r.name);
    if (!confirmName) return;
    try {
      await api.del(`/api/academic/${kind}/${r.id}`, { confirmName });
      setMsg(`"${r.name}" deleted.`);
      if (editingId === r.id) { setEditingId(''); setForm(blank); }
      refresh();
    } catch (ex) { setErr(ex.message); }
  }

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Academic Structure <HelpButton guide="academic" /></h3>
      <p className="muted">Departments, programmes, sessions, semesters, shifts, subjects, class groups, rooms and period templates are managed here — registration forms, filters and reports read these records. Deactivate a value that is no longer offered; it stays on historical records. Delete is only for a record created by mistake — it is refused when anything is linked to it.</p>
      <div className="tabs">
        {ACADEMIC_KIND_META.map((m) => (
          <button key={m.kind} className={kind === m.kind ? 'active' : ''} onClick={() => switchKind(m.kind)}>{m.label}</button>
        ))}
      </div>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <form onSubmit={submit}>
        <div className="row">
          <div><label>{kind === 'subjects' ? 'Subject Name' : 'Name'}</label><input value={form.name} onChange={(e) => set('name', e.target.value)} required
            placeholder={kind === 'groups' ? 'e.g. 1-3' : kind === 'rooms' ? 'e.g. 24' : kind === 'periodTemplates' ? 'e.g. Evening — Mon to Thu' : kind === 'shifts' ? 'e.g. Evening' : ''} /></div>
          {kind === 'subjects' && (
            <>
              <div><label>Subject Code</label><input value={form.code} onChange={(e) => set('code', e.target.value)} placeholder="e.g. CIT-601" /></div>
              <div><label>Type</label>
                <select value={form.subjectType} onChange={(e) => set('subjectType', e.target.value)}>
                  {['Theory', 'Practical', 'Both'].map((x) => <option key={x} value={x}>{x}</option>)}
                </select></div>
              <div><label>Credit Hours</label><input type="number" min="0" max="30" step="0.5" value={form.creditHours} onChange={(e) => set('creditHours', e.target.value)} placeholder="e.g. 3" /></div>
            </>
          )}
          {kind === 'groups' && (
            <>
              <div><label>Department</label>
                <select value={form.department} onChange={(e) => setForm((f) => ({ ...f, department: e.target.value, programme: '' }))} required>
                  <option value="">Select…</option>
                  {lists.departments.map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div><label>Programme</label>
                <select value={form.programme} onChange={(e) => set('programme', e.target.value)}>
                  <option value="">All programmes</option>
                  {programmesForDepartment(data, form.department).map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div><label>Session</label>
                <select value={form.session} onChange={(e) => set('session', e.target.value)}>
                  <option value="">All sessions</option>
                  {lists.sessions.map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div><label>Semester</label>
                <select value={form.semester} onChange={(e) => set('semester', e.target.value)}>
                  <option value="">All semesters</option>
                  {lists.semesters.map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div><label>Shift</label>
                <select value={form.shift} onChange={(e) => set('shift', e.target.value)}>
                  <option value="">All shifts</option>
                  {lists.shifts.map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div><label>Roll No. From (optional)</label><input type="number" min="0" value={form.rollFrom} onChange={(e) => set('rollFrom', e.target.value)} placeholder="e.g. 232838" /></div>
              <div><label>Roll No. To (optional)</label><input type="number" min="0" value={form.rollTo} onChange={(e) => set('rollTo', e.target.value)} placeholder="e.g. 232860" /></div>
            </>
          )}
          {kind === 'rooms' && (
            <>
              <div><label>Room Type</label>
                <select value={form.type} onChange={(e) => set('type', e.target.value)}>
                  {['Classroom', 'Lab', 'Hall', 'Other'].map((x) => <option key={x} value={x}>{x}</option>)}
                </select></div>
              <div style={{ flexBasis: '100%' }}>
                <label>Classroom Centre (GPS geofence pin)</label>
                <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
                  <svg width="110" height="110" viewBox="0 0 110 110" role="img" aria-label={`Geofence circle, radius ${form.radiusM || 10} metres`}>
                    <circle cx="55" cy="55" r="46" fill="rgba(25,167,206,0.12)" stroke="#0A6E8C" strokeWidth="2" />
                    <circle cx="55" cy="55" r="4" fill="#0D233B" />
                    <line x1="55" y1="55" x2="101" y2="55" stroke="#0A6E8C" strokeDasharray="3 3" />
                    <text x="62" y="50" fontSize="11" fill="#243746">{form.radiusM || 10} m</text>
                  </svg>
                  <div className="muted" style={{ maxWidth: 420 }}>
                    The pin is the classroom centre. Students verify inside the {form.radiusM || 10} m circle
                    (best indoor fix, fresh location). Stand in the classroom centre and tap
                    “Use My Current Location”, or type coordinates.
                    <br />
                    <button type="button" className="btn secondary" style={{ marginTop: 8 }} onClick={() => {
                      if (!navigator.geolocation) { setErr('Location is not available in this browser.'); return; }
                      navigator.geolocation.getCurrentPosition(
                        (pos) => setForm((f) => ({ ...f, latitude: pos.coords.latitude.toFixed(6), longitude: pos.coords.longitude.toFixed(6) })),
                        () => setErr('Could not read current location — allow location permission and try again.'),
                        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
                      );
                    }}>Use My Current Location as Centre</button>
                  </div>
                </div>
              </div>
              <div><label>Centre Latitude</label><input type="number" step="any" value={form.latitude} onChange={(e) => set('latitude', e.target.value)} placeholder="31.450400" /></div>
              <div><label>Centre Longitude</label><input type="number" step="any" value={form.longitude} onChange={(e) => set('longitude', e.target.value)} placeholder="73.135000" /></div>
              <div><label>Radius (metres) — classroom fallback only</label>
                <select value={[10, 20, 30, 50].includes(Number(form.radiusM)) ? form.radiusM : '10'} onChange={(e) => set('radiusM', e.target.value)}>
                  <option value="10">10 m — Classroom (default)</option>
                  <option value="20">20 m — Large room</option>
                  <option value="30">30 m — Hall</option>
                  <option value="50">50 m — Big hall</option>
                </select></div>
              {editingId && <div><label>Reason for centre/radius change</label><input value={form.reason} onChange={(e) => set('reason', e.target.value)} placeholder="Required if centre or radius changes" /></div>}
            </>
          )}
          {kind === 'periodTemplates' && (
            <>
              <div><label>Day Type</label>
                <select value={form.dayType} onChange={(e) => set('dayType', e.target.value)}>
                  {Object.entries(TEMPLATE_DAY_LABELS).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select></div>
              <div><label>Shift</label>
                <select value={form.shift} onChange={(e) => set('shift', e.target.value)}>
                  <option value="">Any shift</option>
                  {lists.shifts.map((d) => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div style={{ flexBasis: '100%' }}>
                <label>Periods — like the paper timetable (number, start, end)</label>
                {(form.periods || []).map((per, i) => (
                  <div key={i} className="row" style={{ alignItems: 'end', marginBottom: 6 }}>
                    <div><label>Period No.</label><input type="number" min="1" max="30" value={per.number}
                      onChange={(e) => set('periods', form.periods.map((x, j) => (j === i ? { ...x, number: e.target.value } : x)))} /></div>
                    <div><label>Start</label><input type="time" value={per.start}
                      onChange={(e) => set('periods', form.periods.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} /></div>
                    <div><label>End</label><input type="time" value={per.end}
                      onChange={(e) => set('periods', form.periods.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} /></div>
                    <button type="button" className="btn small red" onClick={() => set('periods', form.periods.filter((_, j) => j !== i))} disabled={form.periods.length <= 1}>Remove</button>
                  </div>
                ))}
                <button type="button" className="btn small" onClick={() => {
                  const last = form.periods[form.periods.length - 1] || { number: 0, end: '08:00' };
                  set('periods', [...form.periods, { number: Number(last.number || 0) + 1, start: last.end || '08:00', end: last.end || '08:50' }]);
                }}>+ Add period</button>
              </div>
            </>
          )}
          {kind === 'programmes' && (
            <div><label>Department</label>
              <select value={form.department} onChange={(e) => set('department', e.target.value)}>
                {/* Phase 7 (C23): this explicit empty choice exists ONLY
                    here — an unassigned programme shows in no form
                    dropdown until the Admin assigns it a department. */}
                <option value="">— No department —</option>
                {lists.departments.map((d) => <option key={d} value={d}>{d}</option>)}
              </select></div>
          )}
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn amber" disabled={busy}>{busy ? 'Saving…' : editingId ? 'Save Changes' : 'Add'}</button>
          {editingId && <button type="button" className="btn ghost" onClick={() => { setEditingId(''); setForm(blank); }}>Cancel edit</button>}
        </div>
      </form>
      {kind === 'subjects' && (
        <p style={{ marginTop: 12 }}>
          <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontWeight: 400 }}>
            <input type="checkbox" checked={onlyUnassigned} onChange={(e) => setOnlyUnassigned(e.target.checked)} />
            Show only subjects with no teacher assigned ({unassignedCount} of {allRows.length})
          </label>
        </p>
      )}
      <div className="tbl-wrap" style={{ marginTop: 12 }}>
      <table><thead><tr><th>Name</th>{kind === 'subjects' && <><th>Department</th><th>Code</th><th>Type</th><th>Hours (Cr/Th/Pr)</th><th>Programmes</th><th>Typical Sem.</th><th>Assigned Teacher</th></>}{kind === 'programmes' && <th>Department</th>}{kind === 'groups' && <><th>Class</th><th>Roll Range</th></>}{kind === 'rooms' && <th>Type</th>}{kind === 'periodTemplates' && <><th>Day Type</th><th>Shift</th><th>Periods</th></>}<th>Status</th><th>Actions</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} style={r.active === false ? { opacity: 0.65 } : {}}>
            <td><b>{r.name}</b>{kind === 'subjects' && r.shared === true && <> <span className="chip present">Shared</span></>}</td>
            {kind === 'subjects' && <><td>{r.department}</td><td>{r.code || '—'}</td><td>{r.subjectType || 'Theory'}</td><td>{[r.creditHours, r.theoryHours, r.practicalHours].map((v) => (v === null || v === undefined ? '—' : v)).join(' / ')}</td><td>{(Array.isArray(r.programmes) && r.programmes.length ? r.programmes.join(', ') : r.programme) || '—'}</td><td>{r.typicalSemester || r.semester || '—'}</td>
              <td>{!r.teacherId
                ? <span className="chip absent">No teacher assigned</span>
                : (() => { const t = teacherById(r.teacherId); return t
                    ? (t.active === false ? <span className="chip absent">{t.name} — deactivated</span> : <span>{t.name} ({t.teacherId})</span>)
                    : <span className="chip absent">Unknown teacher ({r.teacherId})</span>; })()}</td></>}
            {kind === 'programmes' && <td>{r.department || <span className="chip warn">No department assigned</span>}</td>}
            {kind === 'groups' && <><td>{[r.department, r.programme, r.session, r.semester && `${r.semester} Sem`, r.shift].filter(Boolean).join(' · ') || '—'}</td><td>{r.rollFrom !== null && r.rollFrom !== undefined ? `${r.rollFrom} – ${r.rollTo ?? '…'}` : '—'}</td></>}
            {kind === 'rooms' && <td>{r.type || 'Classroom'}</td>}
            {kind === 'periodTemplates' && <><td>{TEMPLATE_DAY_LABELS[r.dayType] || r.dayType || '—'}</td><td>{r.shift || 'Any'}</td><td>{(r.periods || []).map((x) => `${x.number}: ${x.start}–${x.end}`).join(' · ') || '—'}</td></>}
            <td>{r.active === false ? <span className="chip absent">Inactive</span> : <span className="chip present">Active</span>}</td>
            <td><span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="btn small" onClick={() => startEdit(r)}>Edit</button>
              {r.active === false
                ? <button type="button" className="btn small green" onClick={() => setActive(r, true)}>Reactivate</button>
                : <button type="button" className="btn small red" onClick={() => setActive(r, false)}>Deactivate</button>}
              <button type="button" className="btn small red" onClick={() => deleteRecord(r)}>Delete</button>
            </span></td>
          </tr>))}
        </tbody></table>
      </div>
      {rows.length === 0 && <p className="muted">No records yet.</p>}
    </div>
  );
}

/* Phase 7 (G-09): System Health — the storage endpoint's view of the
   database: mode, legacy flag, document vs collection counts, the
   storage-migration stamp and the demo-reset state. Read-only. */
function SystemHealthCard() {
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() {
    setBusy(true); setErr('');
    try { setInfo(await api.get('/api/admin/storage')); }
    catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  useEffect(() => { load(); }, []);
  const countsRows = (obj) => {
    if (!obj || typeof obj !== 'object') return [];
    return Object.entries(obj).filter(([, v]) => typeof v === 'number' || typeof v === 'string');
  };
  const mig = info && info.storageMigration ? info.storageMigration : null;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>System Health</h3>
      <p className="muted">How the data is stored right now — the hybrid document/collection layout and the storage migration state. Read-only.</p>
      {err && <div className="error">{err}</div>}
      {!info && !err && <p className="muted">Loading…</p>}
      {info && (
        <div className="tbl-wrap"><table><tbody>
          <tr><td style={{ width: 220 }}><b>Database mode</b></td><td>{String(info.mode ?? info.dbMode ?? info.storageMode ?? '—')}</td></tr>
          <tr><td><b>Legacy storage</b></td><td>{info.legacy ? 'Yes — reading the legacy document arrays' : 'No'}</td></tr>
          <tr><td><b>Demo reset</b></td><td>{info.demoReset ? 'Enabled' : 'Disabled'}</td></tr>
          <tr><td><b>Storage migration</b></td><td>{mig ? <>{mig.verified ? 'Verified' : 'Not verified'}{mig.at ? ` • ${String(mig.at).slice(0, 16).replace('T', ' ')}` : ''}</> : '—'}</td></tr>
          {/* Phase 9A: last reported backup outcome + age. A failure —
              or no successful backup for over 36 hours — is flagged so
              a silently failing backup job cannot go unnoticed. */}
          <tr><td><b>Last backup</b></td><td>{(() => {
            const b = info.backupStatus;
            if (!b || !b.lastAt) return 'No backup report received yet';
            const when = String(b.lastAt).slice(0, 16).replace('T', ' ');
            const ageH = Math.max(0, Math.round((Date.now() - new Date(b.lastAt).getTime()) / 3600000));
            const stale = !b.lastSuccessAt || (Date.now() - new Date(b.lastSuccessAt).getTime()) > 36 * 3600000;
            return (
              <>
                {b.lastStatus === 'success' ? 'Completed' : 'FAILED'} • {when} ({ageH}h ago)
                {b.lastMethod ? ` • ${b.lastMethod}` : ''}
                {b.lastStatus === 'success' ? (b.lastEncrypted ? ' • Encrypted' : ' • Not encrypted') : ''}
                {b.lastStatus === 'failure' && b.lastError ? <><br /><span className="muted">{b.lastError}</span></> : null}
                {stale && b.lastStatus === 'success' ? <><br /><span className="muted">No successful backup in over 36 hours — check the backup job.</span></> : null}
              </>
            );
          })()}</td></tr>
          {Array.isArray(info.backupHistory) && info.backupHistory.length > 0 && (
            <tr><td><b>Backup history</b></td><td>
              {info.backupHistory.slice(0, 10).map((h, i) => (
                <div key={i} className="muted">
                  {h.status === 'success' ? '' : ''} {String(h.at || '').slice(0, 16).replace('T', ' ')}
                  {h.method ? ` • ${h.method}` : ''}{h.status === 'success' ? (h.encrypted ? ' • Encrypted' : ' • Not encrypted') : ` • ${h.error || 'failed'}`}
                </div>
              ))}
            </td></tr>
          )}
          {/* Phase 6 (production readiness): go-live checks, read-only.
              The server returns booleans/counts only — no secret values. */}
          {info.readiness && (() => {
            const r = info.readiness;
            return (<>
              <tr><td><b>Daily cron secret (CRON_SECRET)</b></td><td>{r.cronSecretConfigured ? 'Configured — daily lecture generation can run' : 'Not configured — set CRON_SECRET in Vercel env (generation-on-read still works)'}</td></tr>
              <tr><td><b>Backup encryption</b></td><td>{r.lastBackupEncrypted ? 'Last backup was encrypted' : 'Last backup not encrypted — set the backup passphrase in the backup job'}</td></tr>
              <tr><td><b>Demo accounts</b></td><td>{r.demoAccountsPresent
                ? `Present (Super Admin demo: ${r.demoAccounts.superAdmin ? 'yes' : 'no'}, demo teachers: ${r.demoAccounts.teachers}, demo student: ${r.demoAccounts.students}) — remove/rotate after teacher testing ends`
                : 'None detected'}</td></tr>
              <tr><td><b>Timetable</b></td><td>{r.timetablePublished} published • {r.timetableDraft} draft</td></tr>
              <tr><td><b>Offerings / Teaching assignments</b></td><td>{r.offerings} / {r.teachingAssignments}</td></tr>
              <tr><td><b>WhatsApp alerts</b></td><td>{r.whatsappAlertsEnabled ? 'Enabled' : 'Off'} • {r.whatsappConfigured ? 'API key saved' : 'no API key saved'} (activation needs owner approval + templates)</td></tr>
              <tr><td><b>MFA (Admin/HOD)</b></td><td>{r.mfaEnrolledAdmins} of {r.totalAdmins} enrolled (email OTP)</td></tr>
              <tr><td><b>Email OTP sending (SMTP)</b></td><td>{r.emailStatus && r.emailStatus.configured
                ? `Configured (${r.emailStatus.host || 'SMTP'}:${r.emailStatus.port}${r.emailStatus.secure ? ', TLS' : ', STARTTLS'}) — OTP emails can be sent`
                : `Email setup pending — missing ${(r.emailStatus && r.emailStatus.missing && r.emailStatus.missing.length ? r.emailStatus.missing.join(', ') : 'SMTP_HOST, SMTP_USER, SMTP_PASS')} in Vercel env (owner step: Gmail App Password as SMTP_PASS); MFA enrolment and password-reset OTP stay paused until then`}</td></tr>
              {r.monitoring && (
                <tr><td><b>Error monitoring</b></td><td>
                  Structured JSON error logs on (Vercel logs) • webhook {r.monitoring.webhookConfigured ? 'configured (ERROR_WEBHOOK_URL)' : 'not configured (optional ERROR_WEBHOOK_URL)'} • this instance: {r.monitoring.requests} requests, {r.monitoring.errors5xx} server errors
                  {r.monitoring.lastError ? <><br /><span className="muted">Last error: {String(r.monitoring.lastError.at).slice(0, 16).replace('T', ' ')} {r.monitoring.lastError.method} {r.monitoring.lastError.path} — {r.monitoring.lastError.message}</span></> : null}
                </td></tr>
              )}
              <tr><td><b>Demo reset endpoint</b></td><td>{r.demoReset ? 'Enabled (demo mode)' : 'Disabled in production'}</td></tr>
              <tr><td><b>Demo logins</b></td><td>{r.demoLoginsEnabled === false ? 'Switched OFF (ENABLE_DEMO_LOGINS=false) — seeded demo credentials refused' : 'On (default — for teacher testing; set ENABLE_DEMO_LOGINS=false after rotating the Super Admin password to switch off)'}</td></tr>
              <tr><td><b>Settings secret encryption</b></td><td>{r.settingsEncryption === 'configured'
                ? `Configured (AES-256-GCM)${r.whatsappKeyEncrypted ? ' — WhatsApp API key stored encrypted' : ''}`
                : r.settingsEncryption === 'invalid-key'
                  ? 'SETTINGS_ENCRYPTION_KEY is set but invalid (needs 32 bytes: 64 hex chars or base64)'
                  : 'Not configured — set SETTINGS_ENCRYPTION_KEY in Vercel env to encrypt the WhatsApp API key at rest'}</td></tr>
            </>);
          })()}
          {countsRows(info.documentCounts || info.document).map(([k, v]) => (
            <tr key={`doc-${k}`}><td><b>Document — {k}</b></td><td>{v}</td></tr>
          ))}
          {countsRows(info.collectionCounts || info.collections).map(([k, v]) => (
            <tr key={`col-${k}`}><td><b>Collection — {k}</b></td><td>{v}</td></tr>
          ))}
          {info.documentCount != null && <tr><td><b>Document records</b></td><td>{info.documentCount}</td></tr>}
          {info.collectionCount != null && <tr><td><b>Collection records</b></td><td>{info.collectionCount}</td></tr>}
        </tbody></table></div>
      )}
      <div style={{ marginTop: 10 }}>
        <button className="btn small ghost" onClick={load} disabled={busy}>{busy ? 'Refreshing…' : '↻ Refresh'}</button>
      </div>
    </div>
  );
}

/* Phase 2 security (DP-B): opt-in email-OTP two-factor
   authentication for the signed-in Super Admin / HOD account.
   Owner 2026-12-11: NO authenticator app, NO QR code, NO secret
   key — enrolment emails a test OTP to the account's address and
   the returned code turns MFA on; every login then emails a fresh
   OTP. Recovery codes shown ONCE. Disabling (or regenerating
   recovery codes) needs the password AND an emailed OTP (or a
   recovery code). Enabling/disabling signs out other sessions.
   When SMTP is not configured the card says so honestly. */
function MfaSettingsCard() {
  const [status, setStatus] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [setup, setSetup] = useState(null); // { maskedEmail } — OTP emailed, awaiting the code
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState(null);
  const [disableForm, setDisableForm] = useState(false);
  const [otpSentTo, setOtpSentTo] = useState('');

  async function load() {
    try {
      const st = await api.get('/api/auth/mfa/status');
      setStatus(st);
      if (st.email) setEmail((cur) => cur || st.email);
    } catch (ex) { setErr(ex.message); }
  }
  useEffect(() => { load(); }, []);

  async function startSetup(e) {
    e.preventDefault();
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/mfa/setup', { password, email: email.trim() });
      setSetup({ maskedEmail: r.maskedEmail });
      setPassword('');
      setMsg(r.otpSent === false
        ? 'An OTP has already been emailed — enter that code, or resend after a short wait.'
        : 'An OTP code has been sent to your email — enter it below.');
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function resendSetupOtp() {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/mfa/setup', { password, email: email.trim() });
      setSetup({ maskedEmail: r.maskedEmail });
      setMsg(r.otpSent === false
        ? `A code has already been sent — you can resend it after ${r.resendAfterSeconds || 60} seconds.`
        : 'A new OTP code has been emailed.');
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function enable(e) {
    e.preventDefault();
    setErr(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/mfa/enable', { code: code.trim() });
      setSetup(null); setCode('');
      setRecoveryCodes(r.recoveryCodes || []);
      setMsg('MFA is now ON for this account. At every login, an OTP code will be emailed to you after your password. Other signed-in sessions were signed out.');
      load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function sendChangeOtp(purpose) {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/mfa/send-code', { password, purpose });
      setOtpSentTo(r.maskedEmail || '');
      setMsg(r.otpSent === false
        ? 'An OTP has already been emailed — enter that code.'
        : 'An OTP code has been sent to your email — enter it below.');
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function disable(e) {
    e.preventDefault();
    setErr(''); setMsg(''); setBusy(true);
    try {
      await api.post('/api/auth/mfa/disable', { password, code: code.trim() });
      setDisableForm(false); setPassword(''); setCode(''); setRecoveryCodes(null); setOtpSentTo('');
      setMsg('MFA is now OFF for this account — login needs only the password again. Other signed-in sessions were signed out.');
      load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function regenerate() {
    setErr(''); setMsg(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/mfa/recovery-codes', { password, code: code.trim() });
      setDisableForm(false); setPassword(''); setCode(''); setOtpSentTo('');
      setRecoveryCodes(r.recoveryCodes || []);
      setMsg('New recovery codes generated — the previous set no longer works.');
      load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  const emailPending = status && status.emailConfigured === false;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Two-Factor Authentication (MFA) — Email OTP</h3>
      <p className="muted">
        Extra protection for your Super Admin / HOD account: after your password at login, a
        <b> 6-digit OTP code will be emailed to you</b> — no authenticator app, no QR code.
        It is <b>optional</b> and only for your own account — nobody else is affected.
      </p>
      {err && <div className="error">{err}</div>}
      {msg && <div className="success">{msg}</div>}
      {!status && !err && <p className="muted">Loading…</p>}
      {status && status.legacyDisabled && !status.enabled && (
        <div className="error">The old authenticator-app MFA has been retired — MFA now works by email OTP only. Enter your email below to turn it ON again; your login is not blocked.</div>
      )}
      {emailPending && (
        <div className="demo-box" style={{ textAlign: 'left' }}>
          <b>Email setup pending</b> — email sending is not configured on the server yet, so OTP
          emails cannot be sent and MFA enrolment is paused. Login works exactly as before.
          <br />Owner step: set <b>SMTP_HOST</b>, <b>SMTP_USER</b> and <b>SMTP_PASS</b> in the Vercel environment
          (an App Password for Gmail), then this card will become ready automatically.
        </div>
      )}
      {status && (
        <p>
          Status: {status.enabled
            ? <b>ON{status.enrolledAt ? ` since ${String(status.enrolledAt).slice(0, 10)}` : ''} — OTP is sent to {status.email} — {status.recoveryCodesRemaining} recovery code(s) left</b>
            : <b>OFF — login uses only your password</b>}
        </p>
      )}
      {recoveryCodes && recoveryCodes.length > 0 && (
        <div className="demo-box" style={{ textAlign: 'left' }}>
          <b>Recovery codes — save these now, they are shown only once.</b>
          <br />Each code works once if you cannot open your email. Keep them somewhere safe.
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 6, marginTop: 8, fontFamily: 'monospace' }}>
            {recoveryCodes.map((c) => <span key={c}>{c}</span>)}
          </div>
          <button type="button" className="btn ghost sm" style={{ marginTop: 10 }} onClick={() => setRecoveryCodes(null)}>I have saved them</button>
        </div>
      )}
      {status && !status.enabled && !setup && !emailPending && (
        <form onSubmit={startSetup}>
          <div style={{ maxWidth: 420, display: 'grid', gap: 10 }}>
            <div><label>Your email address (OTP yahi ayega)</label>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="e.g. you@gmail.com" required autoComplete="email" /></div>
            <div><label>Your current password</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Prove it is you" required autoComplete="current-password" /></div>
          </div>
          <button className="btn amber" style={{ marginTop: 12 }} disabled={busy}>{busy ? 'Sending OTP…' : 'Send OTP by Email'}</button>
        </form>
      )}
      {setup && (
        <div>
          <p><b>An OTP code has been sent to {setup.maskedEmail}.</b> Open your email and enter the 6-digit code below
            (the code expires in 10 minutes):</p>
          <form onSubmit={enable}>
            <div style={{ maxWidth: 420, display: 'grid', gap: 10 }}>
              <div><label>Email OTP code</label>
                <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="e.g. 482913" inputMode="numeric" autoComplete="one-time-code" required autoFocus /></div>
              <div><label>Password (required to resend if the code does not arrive)</label>
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Only needed for resend" autoComplete="current-password" /></div>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
              <button className="btn amber" disabled={busy}>{busy ? 'Please wait…' : 'Turn MFA ON'}</button>
              <button type="button" className="btn ghost" disabled={busy || !password} onClick={resendSetupOtp}>Resend OTP</button>
              <button type="button" className="btn ghost" onClick={() => { setSetup(null); setCode(''); }}>Cancel setup</button>
            </div>
          </form>
        </div>
      )}
      {status && status.enabled && !disableForm && (
        <button type="button" className="btn ghost" onClick={() => setDisableForm(true)}>Disable MFA / new recovery codes…</button>
      )}
      {status && status.enabled && disableForm && (
        <form onSubmit={disable}>
          <p className="muted">First enter your password to request an OTP by email, then enter the code and choose an option
            (a recovery code also works{otpSentTo ? <> — OTP sent to <b>{otpSentTo}</b></> : ''}):</p>
          <div style={{ maxWidth: 420, display: 'grid', gap: 10 }}>
            <div><label>Your current password</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" /></div>
            <div><label>Email OTP / recovery code</label>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit OTP code, or a recovery code" autoComplete="one-time-code" required /></div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <button type="button" className="btn ghost" disabled={busy || !password} onClick={() => sendChangeOtp('disable')}>Send OTP by Email</button>
            <button className="btn red" disabled={busy}>{busy ? 'Please wait…' : 'Turn MFA OFF'}</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={regenerate}>Generate new recovery codes</button>
            <button type="button" className="btn ghost" onClick={() => { setDisableForm(false); setPassword(''); setCode(''); setOtpSentTo(''); }}>Cancel</button>
          </div>
          <p className="muted">The same OTP also works for new recovery codes — first tap “Send OTP by Email”, then enter the code and tap “Generate new recovery codes”.</p>
        </form>
      )}
    </div>
  );
}

/* Master architecture (2026-12-15): Attendance Corrections — the
   student correction-request queue (disputes API), decidable here by
   Admin/HOD. Original + requested status, reason, remarks on reject;
   acceptance is audit-logged server-side, never a silent overwrite. */
function AttendanceCorrections() {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const [status, setStatus] = useState('Pending'); const [q, setQ] = useState('');
  const [remarks, setRemarks] = useState({}); const [busy, setBusy] = useState('');
  const [teacherReqs, setTeacherReqs] = useState([]);
  const load = () => {
    api.get('/api/disputes').then((r) => setRows(r.disputes || [])).catch((ex) => { setErr(ex.message); setRows([]); });
    api.get('/api/attendance-correction-requests').then((r) => setTeacherReqs(r.requests || [])).catch(() => {});
  };
  async function decideTeacher(r, decision) {
    const rem = (remarks[r.id] || '').trim();
    if (decision === 'Rejected' && !rem) { setErr('Remarks are required when rejecting.'); return; }
    setBusy(r.id); setErr(''); setMsg('');
    try {
      await api.post(`/api/attendance-correction-requests/${r.id}/decision`, { decision, remarks: rem });
      setMsg(`Teacher correction request ${decision.toLowerCase()} for ${r.studentName}.`);
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  useEffect(() => { load(); }, []);
  async function decide(d, decision) {
    const rem = (remarks[d.id] || '').trim();
    if (decision === 'Rejected' && !rem) { setErr('Remarks are required when rejecting — tell the student why.'); return; }
    setBusy(d.id); setErr(''); setMsg('');
    try {
      await api.post(`/api/disputes/${d.id}/decision`, { decision, remarks: rem });
      setMsg(`Request ${decision.toLowerCase()} for ${d.studentName}.`);
      await load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  const shown = (rows || []).filter((d) => (!status || d.status === status)
    && (!q.trim() || `${d.studentName} ${d.collegeRoll} ${d.subject}`.toLowerCase().includes(q.trim().toLowerCase())));
  return (
    <div className="card">
      <h3>Attendance Corrections</h3>
      <p className="muted">Correction requests from students and teachers (after the same-day editing deadline). Accepting updates the record with a full audit entry (original status, new status, reason, who decided); rejecting needs remarks for the student.</p>
      {msg && <div className="success">{msg}</div>}{err && <div className="error">{err}</div>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div style={{ maxWidth: 200 }}><label>Status</label>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option><option>Pending</option><option>Accepted</option><option>Rejected</option>
          </select></div>
        <div><label>Search student, roll or subject</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" /></div>
      </div>
      {rows === null ? <p className="muted">Loading…</p> : shown.length === 0
        ? <p className="muted">No {status ? status.toLowerCase() + ' ' : ''}correction requests.</p>
        : (
          <div className="tbl-wrap" style={{ marginTop: 12 }}><table>
            <thead><tr><th>Student</th><th>Lecture</th><th>Change</th><th>Reason</th><th>Status</th><th>Decision</th></tr></thead>
            <tbody>{shown.map((d) => (
              <tr key={d.id}>
                <td><b>{d.studentName}</b><br /><span className="muted">Roll {d.collegeRoll}</span></td>
                <td>{d.subject}<br /><span className="muted">{d.date} • {departmentShort(d.department)}</span></td>
                <td>{d.currentStatus || d.existingStatus || '—'} → <b>{d.requestedStatus}</b></td>
                <td>{d.reason}</td>
                <td><span className={`chip ${d.status === 'Accepted' ? 'present' : d.status === 'Rejected' ? 'absent' : 'none'}`}>{d.status}</span>
                  {d.decidedBy && <><br /><span className="muted">by {d.decidedBy}</span></>}</td>
                <td>{d.status === 'Pending' ? (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 220 }}>
                    <input placeholder="Remarks (required to reject)" value={remarks[d.id] || ''}
                      onChange={(e) => setRemarks((m) => ({ ...m, [d.id]: e.target.value }))} style={{ flex: '1 1 140px' }} />
                    <button type="button" className="btn small green" disabled={busy === d.id} onClick={() => decide(d, 'Accepted')}>Accept</button>
                    <button type="button" className="btn small red" disabled={busy === d.id} onClick={() => decide(d, 'Rejected')}>Reject</button>
                  </div>) : <span className="muted">{d.decisionRemarks || '—'}</span>}</td>
              </tr>))}
            </tbody></table></div>)}
      <h4 style={{ marginTop: 18 }}>Teacher correction requests (after same-day deadline)</h4>
      {teacherReqs.length === 0 ? <p className="muted">No teacher correction requests.</p> : (
        <div className="tbl-wrap"><table>
          <thead><tr><th>Student</th><th>Lecture</th><th>Change</th><th>Reason</th><th>Requested by</th><th>Status</th><th>Decision</th></tr></thead>
          <tbody>{teacherReqs.map((r) => (
            <tr key={r.id}>
              <td><b>{r.studentName}</b><br /><span className="muted">Roll {r.collegeRoll}</span></td>
              <td>{r.subject}<br /><span className="muted">{r.date} • {departmentShort(r.department)}</span></td>
              <td>{r.currentStatus} → <b>{r.requestedStatus}</b></td>
              <td>{r.reason}</td><td>{r.requestedByName}</td>
              <td><span className={`chip ${r.status === 'Approved' ? 'present' : r.status === 'Rejected' ? 'absent' : 'none'}`}>{r.status}</span>
                {r.decidedBy && <><br /><span className="muted">by {r.decidedBy}</span></>}</td>
              <td>{r.status === 'Pending' ? (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 220 }}>
                  <input placeholder="Remarks (required to reject)" value={remarks[r.id] || ''}
                    onChange={(e) => setRemarks((m) => ({ ...m, [r.id]: e.target.value }))} style={{ flex: '1 1 140px' }} />
                  <button type="button" className="btn small green" disabled={busy === r.id} onClick={() => decideTeacher(r, 'Approved')}>Approve</button>
                  <button type="button" className="btn small red" disabled={busy === r.id} onClick={() => decideTeacher(r, 'Rejected')}>Reject</button>
                </div>) : <span className="muted">{r.decisionRemarks || '—'}</span>}</td>
            </tr>))}
          </tbody></table></div>)}
    </div>
  );
}

/* Attendance Records — read-only detailed records with search and
   status/date filters, from the same server report query that powers
   Reports & Exports (one calculation service, no second copy). */
function AttendanceRecords() {
  const [result, setResult] = useState(null); const [err, setErr] = useState('');
  const [q, setQ] = useState(''); const [status, setStatus] = useState('');
  const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  /* Phase C (item 10): server-side pagination + sorting + search
     over the detailed records (GET /api/reports/query?page=…).
     Summary/totals on that endpoint still cover the full result. */
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sort, setSort] = useState('date');
  const [order, setOrder] = useState('desc');
  useEffect(() => { setPage(1); }, [q, status, from, to, pageSize, sort, order]);
  useEffect(() => {
    const p = new URLSearchParams();
    if (from) p.set('from', from); if (to) p.set('to', to); if (status) p.set('status', status);
    if (q.trim()) p.set('search', q.trim());
    p.set('page', String(page)); p.set('pageSize', String(pageSize));
    p.set('sort', sort); p.set('order', order);
    let cancelled = false;
    api.get(`/api/reports/query?${p.toString()}`)
      .then((r) => { if (!cancelled) setResult(r); })
      .catch((ex) => { if (!cancelled) setErr(ex.message); });
    return () => { cancelled = true; };
  }, [from, to, status, q, page, pageSize, sort, order]);
  const rows = (result && result.lectures) || [];
  const total = result && result.detailedTotal != null ? result.detailedTotal : rows.length;
  return (
    <div className="card">
      <h3>Attendance Records</h3>
      <p className="muted">Every marked record in scope, newest first. Corrections go through Attendance Corrections — records are never edited silently here.</p>
      {err && <div className="error">{err}</div>}
      <div className="row items-end">
        <div><label>Search student, roll, subject or teacher</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" /></div>
        <div className="max-w-[170px]"><label>Status</label>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option><option>Present</option><option>Late</option><option>Absent</option><option>Leave</option><option>Not Marked</option>
          </select></div>
        <div className="max-w-[170px]"><label>From</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div className="max-w-[170px]"><label>To</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
      </div>
      {!result && !err ? <p className="muted">Loading…</p> : rows.length === 0
        ? <p className="muted">No attendance records match these filters.</p>
        : (
          <div className="tbl-wrap mt-3"><table>
            <thead><tr><th>Date</th><th>Student</th><th>Subject</th><th>Teacher</th><th>Class</th><th>Status</th><th>Source</th></tr></thead>
            <tbody>{rows.map((r, i) => (
              <tr key={r.id || `${r.lectureId}-${r.studentId}-${i}`}>
                <td className="whitespace-nowrap">{r.date}</td>
                <td><b>{r.studentName}</b><br /><span className="muted">Roll {r.collegeRoll}</span></td>
                <td>{r.subject}</td><td>{r.teacherName}</td>
                <td>{departmentShort(r.department)} • {r.shift} • Sem {r.semester}</td>
                <td><span className={`chip ${r.status === 'Not Marked' ? 'none' : String(r.status).toLowerCase()}`}>{r.status}</span></td>
                <td>{r.method || r.source || r.attendanceSource || '—'}</td>
              </tr>))}
            </tbody></table>
          </div>)}
      {result && (
        <PaginationControls page={page} totalPages={Math.max(1, Math.ceil(total / pageSize))} total={total}
          pageSize={pageSize} onPage={setPage} onPageSize={setPageSize} label="records"
          sort={sort} order={order} onSort={(sv, ov) => { setSort(sv); setOrder(ov); }}
          sortOptions={[
            { value: 'date', order: 'desc', label: 'Newest first' },
            { value: 'date', order: 'asc', label: 'Oldest first' },
            { value: 'studentName', order: 'asc', label: 'Student A–Z' },
            { value: 'subject', order: 'asc', label: 'Subject A–Z' },
            { value: 'status', order: 'asc', label: 'Status A–Z' },
          ]} />
      )}
    </div>
  );
}

/* Notifications — full-page list of the signed-in user's real
   notifications (same system as the bell), with mark-read actions. */
function NotificationsPage() {
  const [rows, setRows] = useState(null); const [err, setErr] = useState('');
  const load = () => api.get('/api/notifications?limit=100')
    .then((r) => setRows(r.notifications || [])).catch((ex) => { setErr(ex.message); setRows([]); });
  useEffect(() => { load(); }, []);
  async function markRead(n) {
    try { await api.post(`/api/notifications/${n.id}/read`, {}); } catch { /* list reload shows truth */ }
    load();
  }
  async function markAll() {
    try { await api.post('/api/notifications/read-all', {}); } catch { /* reload below */ }
    load();
  }
  const unread = (rows || []).filter((n) => !n.read).length;
  return (
    <div className="card">
      <h3>Notifications</h3>
      <p className="muted">Timetable publications, leave and correction decisions, announcements and attendance warnings sent to you.</p>
      {err && <div className="error">{err}</div>}
      {unread > 0 && <button type="button" className="btn small ghost" onClick={markAll}>Mark all read ({unread})</button>}
      {rows === null ? <p className="muted">Loading…</p> : rows.length === 0
        ? <p className="muted">No notifications yet.</p>
        : rows.map((n) => (
          <div key={n.id} className={`flex justify-between gap-3 border-b border-line py-2.5 ${n.read ? 'opacity-75' : ''}`}>
            <div><b>{n.title}</b>{!n.read && <span className="chip present ml-2">New</span>}
              <div>{n.message}</div>
              <span className="muted">{String(n.createdAt || '').slice(0, 16).replace('T', ' ')}</span></div>
            {!n.read && <button type="button" className="btn small ghost" onClick={() => markRead(n)}>Mark read</button>}
          </div>))}
    </div>
  );
}

/* User Roles & Permissions — the enforced permission matrix (backend
   is the authority) plus a live data-integrity check. Owner decision
   kept: HOD is college-wide full admin except HOD-account management. */
function RolesPermissions({ data }) {
  const [integrity, setIntegrity] = useState(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true); setErr('');
    try { setIntegrity(await api.get('/api/admin/integrity')); }
    catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  const matrix = [
    ['Manage faculties, departments, programmes, sessions', 'Yes', 'Yes', 'No', 'No'],
    ['Create HOD accounts', 'Yes', 'No', 'No', 'No'],
    ['Manage teachers & designations', 'Yes', 'Yes', 'Own profile', 'No'],
    ['Register / edit students', 'Yes', 'Yes', 'Assigned classes', 'Own profile'],
    ['Subject catalogue & timetable allocation', 'Yes', 'Yes', 'View assigned', 'View enrolled'],
    ['Timetable create / publish', 'Yes', 'Yes', 'View own', 'View own'],
    ['Start Dynamic QR attendance', 'Yes', 'Yes', 'Assigned lectures', 'Scan only'],
    ['Decide corrections & leave', 'Yes', 'Yes', 'Own lectures', 'Request only'],
    ['Reports & exports', 'University-wide', 'University-wide', 'Assigned classes', 'Own records'],
    ['Settings & audit logs', 'Yes', 'Yes', 'No', 'No'],
  ];
  return (
    <div>
      <div className="card">
        <h3>User Roles &amp; Permissions</h3>
        <p className="muted">Enforced by the backend on every API — hiding a menu item is never the only protection. Per the owner&apos;s decision, HODs hold college-wide admin rights (only HOD-account management is Super Admin only); designations such as Course Coordinator grant nothing until a responsibility is explicitly assigned in Teacher Management.</p>
        <div className="tbl-wrap"><table>
          <thead><tr><th>Capability</th><th>Admin</th><th>HOD</th><th>Teacher</th><th>Student</th></tr></thead>
          <tbody>{matrix.map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={i}>{i === 0 ? <b>{c}</b> : c}</td>)}</tr>)}</tbody>
        </table></div>
        <p className="muted" style={{ marginTop: 10 }}>Current accounts: {(data.teachers || []).length} teachers, {(data.students || []).length} students, {(data.subjects || []).length} subjects.</p>
      </div>
      <div className="card" style={{ marginTop: 16 }}>
        <h3>Data Integrity Check</h3>
        <p className="muted">Read-only scan for duplicates (rolls, emails, subject code/name, teacher IDs, lecture identity, devices), orphan references and duplicate attendance. Nothing is changed — each issue shows its solution.</p>
        {err && <div className="error">{err}</div>}
        <button type="button" className="btn amber" disabled={busy} onClick={check}>{busy ? 'Checking…' : 'Run Integrity Check'}</button>
        {integrity && (
          <div style={{ marginTop: 12 }}>
            <p>{integrity.ok ? <b style={{ color: '#16845b' }}>All checks passed.</b> : <b style={{ color: '#c64f55' }}>Issues found — see below.</b>}</p>
            <div className="tbl-wrap"><table>
              <thead><tr><th>Check</th><th>Result</th><th>Solution</th></tr></thead>
              <tbody>{integrity.checks.map((c) => (
                <tr key={c.name}><td>{c.name}</td>
                  <td>{c.count === 0 ? <span className="chip present">OK</span> : <span className="chip absent">{c.count} issue(s)</span>}
                    {c.examples && c.examples.length > 0 && <span className="muted"> — {c.examples.join(', ')}</span>}</td>
                  <td className="muted">{c.count === 0 ? '—' : (c.solution || 'Correct or deactivate the mistaken record.')}</td></tr>))}
              </tbody></table></div>
          </div>)}
      </div>
    </div>
  );
}

/* My Profile (Admin/HOD): identity + password + MFA. */
function AdminProfile({ admin, section = 'details' }) {
  const a = admin || {};
  return (
    <div>
      {section === 'details' && (
      <div className="card">
        <h3>My Details</h3>
        <div className="tbl-wrap"><table><tbody>
          <tr><td><b>Name</b></td><td>{a.name || '—'}</td></tr>
          <tr><td><b>Login ID</b></td><td>{a.loginId || '—'}</td></tr>
          <tr><td><b>Role</b></td><td>{a.role === 'hod' ? 'HOD' : 'Super Admin'}</td></tr>
          <tr><td><b>Department</b></td><td>{a.department || '—'}</td></tr>
          <tr><td><b>Email</b></td><td>{a.email || 'Not set — add it so password recovery by email OTP can reach you.'}</td></tr>
          <tr><td><b>Phone</b></td><td>{a.phone || '—'}</td></tr>
        </tbody></table></div>
      </div>
      )}
      {section === 'password-mfa' && (<><ChangePassword /><MfaSettingsCard /></>)}
    </div>
  );
}

/* Settings: own password + defaulter threshold + demo-data reset + audit log.
   GAP-013: the Reset Demo Data card only exists when the server says
   the demo reset is enabled (non-production). In production the
   endpoint 404s and this card never renders. */
function Settings({ onReset, msg, data, refresh }) {
  const [demoReset, setDemoReset] = useState(false);
  const [tab, setTab] = useState('attendance');
  useEffect(() => {
    fetch('/api/health').then((r) => r.json()).then((h) => setDemoReset(!!h.demoReset)).catch(() => setDemoReset(false));
  }, []);
  const tabs = [
    ['university', 'University'], ['academic', 'Academic'], ['timetable', 'Timetable'],
    ['attendance', 'Attendance'], ['security', 'Security'], ['export', 'Export'],
  ];
  return (
    <div>
      <div className="settings-tabs" role="tablist" aria-label="Settings sections">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id}
            className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      {msg && <div className="success">{msg}</div>}
      {tab === 'university' && (
        <div className="card"><h3>University Settings</h3>
          <p className="muted">Govt. Graduate College Samanabad Faisalabad — timezone Asia/Karachi. Institution identity, logo and contact details are managed in Faculty &amp; Department Management and Academic Setup; the supplied RollSync branding is used as-is everywhere.</p>
          <AnnouncementCard />
        </div>)}
      {tab === 'academic' && (
        <div className="card"><h3>Academic Settings</h3>
          <p className="muted">Sessions, semesters, programmes, sections/groups, rooms and period templates live in Academic Setup; the subject catalogue has its own section. Deactivation preserves history; Delete is only for mistaken records with nothing linked.</p>
          <DemoDataCard refresh={refresh} />
        </div>)}
      {tab === 'timetable' && (
        <div className="card"><h3>Timetable Settings</h3>
          <p className="muted">Working days, shift timings, separate Friday timings and break periods are configured through Period Templates in Academic Setup; teacher/room/group conflict rules are enforced on every save and block publishing while critical conflicts remain.</p>
          <HolidaysCard />
        </div>)}
      {tab === 'attendance' && (<><ThresholdSetting /><WhatsAppAlertsCard /></>)}
      {tab === 'security' && (<>
        <SystemHealthCard /><MfaSettingsCard /><ChangePassword />
        {demoReset && (
          <div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div><h3 style={{ margin: 0 }}>Demo Data</h3>
              <span className="muted">Restore the original demo seed — every registration, attendance record and leave added since will be lost.</span></div>
            <button className="btn red" onClick={onReset}>Reset Demo Data</button>
          </div>)}
      </>)}
      {tab === 'export' && (
        <div className="card"><h3>Export Settings</h3>
          <p className="muted">CSV/XLSX/PDF exports are role-restricted (teachers need the export permission), formula-guarded, and every export is audit-logged with its filters. Export history and downloads live in Reports &amp; Exports; the audit trail itself exports from Audit Logs.</p>
        </div>)}
    </div>
  );
}

/* Super Admin portal: everything a teacher sees (unrestricted — Dashboard and
   Reports already span all departments/sessions/shifts), plus teacher
   management, the scanner, lectures and settings. Tab state lives in the
   app shell (sidebar navigation). */
/* Phase 4 (GAP-009): the weekly timetable — recurring entries from
   which actual lectures are generated (30-day horizon, idempotent;
   generated lectures appear in the teacher's My Lectures as Scheduled).
   Super Admin only. Every rule — end after start, teacher / class
   conflicts, duplicates, inactive teacher or subject — is enforced by
   the server, and its error message is shown as-is. */
/* Phase 7 (G-01): Holidays — Admin-managed college holidays. Adding
   one can auto-cancel that date's scheduled lectures (the server
   reports how many); deactivating a holiday keeps it on record.
   Admin only — this card renders inside the Timetable screen. */
function HolidaysCard() {
  const [holidays, setHolidays] = useState(null);
  const [form, setForm] = useState({ date: '', name: '' });
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() {
    try { const r = await api.get('/api/holidays'); setHolidays(Array.isArray(r) ? r : (r.holidays || [])); }
    catch (ex) { setErr(ex.message); setHolidays([]); }
  }
  useEffect(() => { load(); }, []);
  async function add(e) {
    e.preventDefault();
    setMsg(''); setErr(''); setBusy(true);
    try {
      const r = await api.post('/api/holidays', { date: form.date, name: form.name.trim() });
      const auto = r.autoCancelled != null ? r.autoCancelled : (r.generation && r.generation.cancelled) || 0;
      setMsg(`Holiday "${form.name.trim()}" added for ${form.date}.${auto ? ` ${auto} scheduled lecture(s) were auto-cancelled.` : ''}`);
      setForm({ date: '', name: '' });
      load();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  async function deleteHoliday(h) {
    setMsg(''); setErr('');
    const confirmName = await confirmDeleteName('holiday', h.name);
    if (!confirmName) return;
    try { await api.del(`/api/holidays/${h.id}`, { confirmName }); setMsg(`Holiday "${h.name}" deleted.`); load(); }
    catch (ex) { setErr(ex.message); }
  }
  async function setHolidayActive(h, active) {
    setMsg(''); setErr('');
    try {
      await api.put(`/api/holidays/${h.id}`, { active });
      setMsg(`Holiday "${h.name}" ${active ? 'reactivated' : 'deactivated'}.`);
      load();
    } catch (ex) { setErr(ex.message); }
  }
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Holidays</h3>
      <p className="muted">College holidays — no lectures are generated on a holiday, and adding one auto-cancels that date's still-scheduled lectures (lectures already held are never touched).</p>
      {msg && <div className="success">{msg}</div>}
      {err && <div className="error">{err}</div>}
      <form onSubmit={add}>
        <div className="row" style={{ alignItems: 'end' }}>
          <div style={{ maxWidth: 220 }}><label>Date</label>
            <input type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} required /></div>
          <div><label>Holiday name</label>
            <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Eid-ul-Fitr" required /></div>
          <div style={{ flex: '0 0 auto' }}>
            <button className="btn amber" disabled={busy}>{busy ? 'Adding…' : 'Add Holiday'}</button>
          </div>
        </div>
      </form>
      {holidays === null ? <p className="muted" style={{ marginTop: 10 }}>Loading…</p> : (
        <div className="tbl-wrap" style={{ marginTop: 12 }}>
          <table><thead><tr><th>Date</th><th>Holiday</th><th>Status</th><th></th></tr></thead>
            <tbody>{holidays.map((h) => (
              <tr key={h.id} style={h.active === false ? { opacity: 0.6 } : {}}>
                <td style={{ whiteSpace: 'nowrap' }}>{h.date}</td>
                <td>{h.name}</td>
                <td>{h.active === false ? <span className="chip none">Inactive</span> : <span className="chip present">Active</span>}</td>
                <td><span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>{h.active === false
                  ? <button type="button" className="btn small green" onClick={() => setHolidayActive(h, true)}>Reactivate</button>
                  : <button type="button" className="btn small red" onClick={() => setHolidayActive(h, false)}>Deactivate</button>}
                  <button type="button" className="btn small red" onClick={() => deleteHoliday(h)}>Delete</button></span></td>
              </tr>))}
            </tbody></table>
        </div>
      )}
      {holidays && holidays.length === 0 && <p className="muted">No holidays recorded yet.</p>}
    </div>
  );
}

/* Phase 10D: the old entry-by-entry TimetableManager was replaced by
   the date-sheet grid in TimetableBuilder.jsx (draft → publish). */

/* Phase 8 (Part 2): HOD (Head of Department) admin accounts — visible
   ONLY to the root Super Admin (the sidebar item is filtered in
   App.jsx and every route below is requireSuperAdmin on the server).
   An HOD holds FULL admin rights; only admin-account management is
   root-only. Accounts are never deleted — deactivation is the only
   removal. The section also carries the forgot-password approvals
   (Addendum 1): approving a request shows the one-time code ONCE,
   here, for the Super Admin to hand to the HOD. */
function HodManagement({ data }) {
  const [admins, setAdmins] = useState(null);
  const [requests, setRequests] = useState([]);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [form, setForm] = useState({ name: '', loginId: '', department: '', password: '', phone: '', email: '', teacherId: '', canManageTimetable: false });
  const [newPw, setNewPw] = useState({});
  const [editId, setEditId] = useState('');
  const [editForm, setEditForm] = useState({ name: '', department: '', phone: '', email: '', teacherId: '', canManageTimetable: false });
  const [issued, setIssued] = useState(null); // { code, name, loginId, expiresAt } — shown once
  const departments = academicLists(data).departments;

  async function load() {
    try {
      const [a, r] = await Promise.all([api.get('/api/admins'), api.get('/api/admin-reset-requests')]);
      setAdmins(a.admins || []);
      setRequests(r.requests || []);
    } catch (ex) { setErr(ex.message); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function createHod(e) {
    e.preventDefault();
    setMsg(''); setErr('');
    try {
      const r = await api.post('/api/admins', form);
      setMsg(`HOD account created for ${r.admin.name} (${r.admin.loginId}) — he/she signs in with the initial password and must set a new one at first login.`);
      setForm({ name: '', loginId: '', department: '', password: '', phone: '', email: '', teacherId: '', canManageTimetable: false });
      load();
    } catch (ex) { setErr(ex.message); }
  }

  async function resetPassword(a) {
    const pw = (newPw[a.loginId] || '').trim();
    if (!pw) { setErr(`Type a new password for ${a.name} first.`); return; }
    setMsg(''); setErr('');
    try {
      await api.post(`/api/admins/${a.id}/reset-password`, { password: pw });
      setMsg(`Password reset for ${a.name} (${a.loginId}) — he/she logs in with the new password and must replace it at login. All his/her sessions were signed out.`);
      setNewPw((m) => ({ ...m, [a.loginId]: '' }));
      load();
    } catch (ex) { setErr(ex.message); }
  }

  async function toggleActive(a) {
    setMsg(''); setErr('');
    if (a.active !== false) {
      if (!await askConfirm(`Deactivate HOD "${a.name}" (${a.loginId})?\n\nHe/she will be logged out everywhere and cannot log in until reactivated. His/her history stays untouched.`)) return;
    }
    try {
      await api.post(`/api/admins/${a.id}/${a.active === false ? 'reactivate' : 'deactivate'}`, {});
      setMsg(a.active === false ? `${a.name} (${a.loginId}) reactivated.` : `${a.name} (${a.loginId}) deactivated — all sessions signed out.`);
      load();
    } catch (ex) { setErr(ex.message); }
  }

  async function deleteHod(a) {
    setMsg(''); setErr('');
    const confirmName = await confirmDeleteName('HOD account', a.name);
    if (!confirmName) return;
    try {
      await api.del(`/api/admins/${a.id}`, { confirmName });
      setMsg(`HOD account "${a.name}" (${a.loginId}) deleted.`);
      load();
    } catch (ex) { setErr(ex.message); }
  }
  function startEdit(a) {
    setEditId(a.id);
    setEditForm({ name: a.name, department: a.department || '', phone: formatPkPhone(a.phone), email: a.email || '', teacherId: a.teacherId || '', canManageTimetable: a.canManageTimetable === true });
    setMsg(''); setErr('');
  }
  async function saveEdit(a) {
    setMsg(''); setErr('');
    try {
      const r = await api.put(`/api/admins/${a.id}`, editForm);
      setMsg(`Saved — ${r.admin.name} (${r.admin.loginId}), home department ${r.admin.department || '—'}.`);
      setEditId('');
      load();
    } catch (ex) { setErr(ex.message); }
  }

  async function decide(r, action) {
    setMsg(''); setErr('');
    try {
      if (action === 'approve') {
        const res = await api.post(`/api/admin-reset-requests/${r.id}/approve`, {});
        setIssued({ code: res.code, name: res.name, loginId: res.loginId, expiresAt: res.expiresAt });
        setMsg(`Request approved for ${res.name} (${res.loginId}). Give him/her the code below — it is shown only once and expires in 30 minutes.`);
      } else {
        if (!await askConfirm(`Reject the password reset request from ${r.name} (${r.loginId})?`)) return;
        await api.post(`/api/admin-reset-requests/${r.id}/reject`, {});
        setMsg(`Request from ${r.name} (${r.loginId}) rejected.`);
      }
      load();
    } catch (ex) { setErr(ex.message); }
  }

  const pending = requests.filter((r) => r.status === 'pending');
  const decided = requests.filter((r) => r.status !== 'pending');

  return (
    <div>
      <div className="card">
        <h3>Manage HODs — {admins ? admins.filter((a) => a.role === 'hod').length : '…'} <HelpButton guide="hods" /></h3>
        <p className="muted">An <b>HOD (Head of Department)</b> is a <b>full admin</b> — the whole panel, all departments, all reports — exactly like you. The only thing an HOD cannot do is manage admin accounts: creating, editing, deactivating or resetting HODs, and approving password-reset requests, stays with the Super Admin alone. Delete is only for a mistaken HOD account that has never been used; otherwise deactivate to keep history.</p>
        {msg && <div className="success">{msg}</div>}
        {err && <div className="error">{err}</div>}
        <div className="tbl-wrap">
          <table><thead><tr><th>Name</th><th>Login ID</th><th>Role</th><th>Email (reset OTP)</th><th>Phone</th><th>Home Department</th><th>Linked Teacher</th><th>Can Manage Timetable</th><th>Status</th><th>Last Login</th><th>Reset Password</th><th>Actions</th></tr></thead>
            <tbody>{(admins || []).map((a) => (
              <React.Fragment key={a.id}>
                <tr>
                  <td><b>{a.name}</b></td><td>{a.loginId || a.id}</td>
                  <td>{a.role === 'superadmin' ? <b>Super Admin</b> : 'HOD'}</td>
                  <td>{a.email || '—'}</td>
                  <td>{formatPkPhone(a.phone) || '—'}</td>
                  <td>{a.department || '—'}</td>
                  <td>{a.teacherId || <span className="muted">Auto (email/name)</span>}</td>
                  <td>{a.role === 'superadmin' ? 'Yes (Super Admin)' : (a.canManageTimetable ? <b>Yes — granted</b> : <span className="muted">No</span>)}</td>
                  <td>{a.active === false ? <span style={{ color: 'var(--red, #c0392b)' }}><b>Deactivated</b></span> : <span style={{ color: 'var(--green, #1e8449)' }}><b>Active</b></span>}</td>
                  <td>{a.lastLogin ? new Date(a.lastLogin).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Never'}</td>
                  <td>{a.role === 'superadmin' ? <span className="muted">—</span> : (
                    <span style={{ display: 'flex', gap: 6 }}>
                      <input type="text" placeholder="New password" value={newPw[a.loginId] || ''}
                        onChange={(e) => setNewPw((m) => ({ ...m, [a.loginId]: e.target.value }))} />
                      <button className="btn small amber" onClick={() => resetPassword(a)}>Reset</button>
                    </span>
                  )}</td>
                  <td>{a.role === 'superadmin' ? <span className="muted">Root account</span> : (
                    <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button className="btn small ghost" onClick={() => (editId === a.id ? setEditId('') : startEdit(a))}>Edit</button>
                      <button className={`btn small ${a.active === false ? 'amber' : 'red'}`} onClick={() => toggleActive(a)}>{a.active === false ? 'Reactivate' : 'Deactivate'}</button>
                      <button className="btn small red" onClick={() => deleteHod(a)}>Delete</button>
                    </span>
                  )}</td>
                </tr>
                {editId === a.id && (
                  <tr><td colSpan={8}>
                    <div className="row" style={{ alignItems: 'end' }}>
                      <div><label>Name</label>
                        <input value={editForm.name} onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))} /></div>
                      <div><label>Home Department</label>
                        <select value={editForm.department} onChange={(e) => setEditForm((f) => ({ ...f, department: e.target.value }))}>
                          <option value="">Select a department…</option>
                          {departments.map((d) => <option key={d} value={d}>{d}</option>)}
                        </select></div>
                      <div><label>Email (password-reset OTP)</label>
                        <input type="email" value={editForm.email} onChange={(e) => setEditForm((f) => ({ ...f, email: e.target.value }))} placeholder="e.g. hod@example.com" required /></div>
                      <div><label>Phone (optional)</label>
                        <PhoneInput value={editForm.phone} onChange={(v) => setEditForm((f) => ({ ...f, phone: v }))} /></div>
                      <div><label>Linked Teacher (own lectures/timetable)</label>
                        <select value={editForm.teacherId} onChange={(e) => setEditForm((f) => ({ ...f, teacherId: e.target.value }))}>
                          <option value="">Auto-match by email / phone / name</option>
                          {(data.teachers || []).filter((t) => t.active !== false).map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
                        </select></div>
                      <div><label>Can manage timetable (create / edit / publish)</label>
                        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input type="checkbox" checked={!!editForm.canManageTimetable} onChange={(e) => setEditForm((f) => ({ ...f, canManageTimetable: e.target.checked }))} />
                          Grant timetable access
                        </label></div>
                      <button className="btn small amber" onClick={() => saveEdit(a)}>Save</button>
                      <button className="btn small ghost" onClick={() => setEditId('')}>Cancel</button>
                    </div>
                  </td></tr>
                )}
              </React.Fragment>
            ))}</tbody>
          </table>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <h3>Add HOD</h3>
        <p className="muted">The HOD signs in from the same Admin login with his Login ID. The initial password is temporary — he must set his own at first login.</p>
        <form onSubmit={createHod}>
          <div className="row" style={{ alignItems: 'end' }}>
            <div><label>Full Name</label>
              <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Prof. Imran Sheikh" required /></div>
            <div><label>Login ID</label>
              <input value={form.loginId} onChange={(e) => setForm((f) => ({ ...f, loginId: e.target.value }))} placeholder="e.g. hod-it" required /></div>
            <div><label>Home Department</label>
              <select value={form.department} onChange={(e) => setForm((f) => ({ ...f, department: e.target.value }))} required>
                <option value="">Select a department…</option>
                {departments.map((d) => <option key={d} value={d}>{d}</option>)}
              </select></div>
            <div><label>Initial Password (at least 8 characters, with a letter and a number)</label>
              <input type="text" value={form.password} onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} placeholder="e.g. College2026" required minLength={8} /></div>
            <div><label>Email (password-reset OTP)</label>
              <input type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} placeholder="e.g. hod@example.com" required /></div>
            <div><label>Phone (optional)</label>
              <PhoneInput value={form.phone} onChange={(v) => setForm((f) => ({ ...f, phone: v }))} /></div>
            <div><label>Linked Teacher (own lectures/timetable)</label>
              <select value={form.teacherId} onChange={(e) => setForm((f) => ({ ...f, teacherId: e.target.value }))}>
                <option value="">Auto-match by email / phone / name</option>
                {(data.teachers || []).filter((t) => t.active !== false).map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
              </select></div>
            <div><label>Can manage timetable (create / edit / publish)</label>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={!!form.canManageTimetable} onChange={(e) => setForm((f) => ({ ...f, canManageTimetable: e.target.checked }))} />
                Grant timetable access
              </label></div>
            <button className="btn amber">Add HOD</button>
          </div>
        </form>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <h3>Password Reset Requests — {pending.length} pending</h3>
        <p className="muted">An HOD who forgets his password gets a 6-digit OTP by email (to the address on his record) from the login screen. This approval route is the fallback when there is no email: <b>your approval</b> issues a one-time code (30 minutes, single use) that is shown to you once, here, to hand to the HOD.</p>
        {issued && (
          <div className="success" style={{ marginBottom: 10 }}>
            One-time reset code for <b>{issued.name} ({issued.loginId})</b>: <b style={{ fontSize: 20, letterSpacing: 2 }}>{issued.code}</b>
            <br />Valid until {new Date(issued.expiresAt).toLocaleString([], { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}. It will not be shown again — if it is lost, reject/ignore this request and ask the HOD to request a new one.
            <div style={{ marginTop: 6 }}><button className="btn small ghost" onClick={() => setIssued(null)}>Dismiss</button></div>
          </div>
        )}
        {pending.length === 0 && decided.length === 0 && <p className="muted">No reset requests yet.</p>}
        {pending.length > 0 && (
          <div className="tbl-wrap">
            <table><thead><tr><th>HOD</th><th>Login ID</th><th>Requested</th><th>Decide</th></tr></thead>
              <tbody>{pending.map((r) => (
                <tr key={r.id}>
                  <td><b>{r.name}</b></td><td>{r.loginId}</td>
                  <td>{new Date(r.requestedAt).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                  <td><span style={{ display: 'flex', gap: 6 }}>
                    <button className="btn small amber" onClick={() => decide(r, 'approve')}>Approve &amp; Show Code</button>
                    <button className="btn small red" onClick={() => decide(r, 'reject')}>Reject</button>
                  </span></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {decided.length > 0 && (
          <div className="tbl-wrap" style={{ marginTop: 10 }}>
            <table><thead><tr><th>HOD</th><th>Login ID</th><th>Status</th><th>Decided</th></tr></thead>
              <tbody>{decided.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td><td>{r.loginId}</td>
                  <td style={{ textTransform: 'capitalize' }}>{r.status}</td>
                  <td>{r.decidedAt ? new Date(r.decidedAt).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}


/* University platform: Faculties (University → Faculty → Department)
   and explicit teacher responsibilities. Designations are labels;
   coordinator/advisor access exists only via these assignments. */
function FacultiesCard({ data, refresh }) {
  const [form, setForm] = useState({ name: '', code: '' });
  const [msg, setMsg] = useState(''); const [err, setErr] = useState('');
  const faculties = data.faculties || [];
  async function add(e) {
    e.preventDefault(); setMsg(''); setErr('');
    try { await api.post('/api/faculties', form); setForm({ name: '', code: '' }); setMsg('Faculty added.'); refresh(); }
    catch (ex) { setErr(ex.message); }
  }
  async function toggle(f) {
    setMsg(''); setErr('');
    try { await api.post(`/api/faculties/${f.id}/${f.active === false ? 'reactivate' : 'deactivate'}`, {}); refresh(); }
    catch (ex) { setErr(ex.message); }
  }
  async function deleteFaculty(f) {
    setMsg(''); setErr('');
    const confirmName = await confirmDeleteName('faculty', f.name);
    if (!confirmName) return;
    try { await api.del(`/api/faculties/${f.id}`, { confirmName }); setMsg(`Faculty "${f.name}" deleted.`); refresh(); }
    catch (ex) { setErr(ex.message); }
  }
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Faculties</h3>
      <p className="muted">University → Faculty → Department. Link a department to its faculty in Academic Structure; deactivating a faculty keeps history.</p>
      {msg && <div className="success">{msg}</div>}{err && <div className="error">{err}</div>}
      <form onSubmit={add} className="flex flex-wrap gap-2 items-end">
        <div><label>Faculty name</label><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Faculty of Sciences" required /></div>
        <div><label>Code (optional)</label><input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="e.g. FS" /></div>
        <button className="btn primary" type="submit">Add Faculty</button>
      </form>
      {faculties.length === 0 && <p className="muted" style={{ marginTop: 10 }}>No faculties yet.</p>}
      {faculties.map((f) => (
        <div key={f.id} className="flex flex-wrap items-center gap-2 py-2" style={{ borderTop: '1px dashed var(--line, #dde3ec)' }}>
          <b>{f.name}</b>{f.code ? <span className="muted">({f.code})</span> : null}
          <span className="muted">{f.departmentCount ?? 0} department(s)</span>
          <span className={`chip ${f.active === false ? 'none' : 'present'}`}>{f.active === false ? 'Inactive' : 'Active'}</span>
          <button className="btn small" onClick={() => toggle(f)}>{f.active === false ? 'Reactivate' : 'Deactivate'}</button>
          <button className="btn small red" onClick={() => deleteFaculty(f)}>Delete</button>
        </div>
      ))}
    </div>
  );
}

function ResponsibilitiesCard({ data, refresh }) {
  const [form, setForm] = useState({ teacherId: '', type: 'course-coordinator', subjectId: '', program: '', department: '' });
  const [msg, setMsg] = useState(''); const [err, setErr] = useState('');
  const [workload, setWorkload] = useState(null);
  const teachers = (data.teachers || []).filter((t) => t.active !== false);
  async function assign(e) {
    e.preventDefault(); setMsg(''); setErr('');
    try {
      await api.post(`/api/teachers/${form.teacherId}/responsibilities`, form);
      setMsg('Responsibility assigned.'); refresh();
    } catch (ex) { setErr(ex.message); }
  }
  async function remove(t, r) {
    setMsg(''); setErr('');
    try { await api.post(`/api/teachers/${t.teacherId}/responsibilities/${r.id}/remove`, {}); setMsg('Responsibility removed.'); refresh(); }
    catch (ex) { setErr(ex.message); }
  }
  async function showWorkload(id) {
    setErr('');
    try { setWorkload(await api.get(`/api/teachers/${id}/workload`)); } catch (ex) { setErr(ex.message); }
  }
  const withResp = teachers.filter((t) => Array.isArray(t.responsibilities) && t.responsibilities.length);
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>Responsibilities &amp; Workload</h3>
      <p className="muted">Course Coordinator, Program Coordinator and Academic Advisor access is assigned explicitly here — a designation alone grants nothing. Check workload before assigning more.</p>
      {msg && <div className="success">{msg}</div>}{err && <div className="error">{err}</div>}
      <form onSubmit={assign} className="flex flex-wrap gap-2 items-end">
        <div><label>Teacher</label>
          <select value={form.teacherId} onChange={(e) => setForm({ ...form, teacherId: e.target.value })} required>
            <option value="">Select teacher</option>
            {teachers.map((t) => <option key={t.teacherId} value={t.teacherId}>{t.name} ({t.teacherId})</option>)}
          </select></div>
        <div><label>Responsibility</label>
          <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
            <option value="course-coordinator">Course Coordinator</option>
            <option value="program-coordinator">Program Coordinator</option>
            <option value="academic-advisor">Academic Advisor</option>
          </select></div>
        {form.type === 'course-coordinator' && (
          <div><label>Subject</label>
            <select value={form.subjectId} onChange={(e) => setForm({ ...form, subjectId: e.target.value })} required>
              <option value="">Select subject</option>
              {(data.subjects || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select></div>
        )}
        {form.type !== 'academic-advisor' && (
          <div><label>Programme</label>
            <select value={form.program} onChange={(e) => setForm({ ...form, program: e.target.value })}>
              <option value="">Any</option>
              {academicLists(data).programmes.map((x) => <option key={x} value={x}>{x}</option>)}
            </select></div>
        )}
        <button className="btn primary" type="submit">Assign</button>
        {form.teacherId && <button className="btn" type="button" onClick={() => showWorkload(form.teacherId)}>View Workload</button>}
      </form>
      {workload && (
        <p className="muted" style={{ marginTop: 10 }}>
          <b>{workload.teacher.name}</b>: {workload.subjectCount} subject(s), {workload.sectionCount} section(s),
          {' '}{workload.weeklyLectures} lecture(s)/week, theory {workload.theoryHours}h, practical {workload.practicalHours}h
          {workload.conflictsCount ? `, ${workload.conflictsCount} timetable conflict(s)` : ', no timetable conflicts'}
          {workload.overWorkloadWarning ? ' — over the workload warning threshold' : ''}.
        </p>
      )}
      {withResp.length === 0 && <p className="muted" style={{ marginTop: 10 }}>No responsibilities assigned yet.</p>}
      {withResp.map((t) => (
        <div key={t.teacherId} className="py-2" style={{ borderTop: '1px dashed var(--line, #dde3ec)' }}>
          <b>{t.name}</b>
          {t.responsibilities.map((r) => (
            <span key={r.id} className="chip present" style={{ marginLeft: 8 }}>
              {String(r.type).replace(/-/g, ' ')}{r.subjectName ? `: ${r.subjectName}` : ''}{r.program ? ` · ${r.program}` : ''}
              <button className="link-btn" style={{ marginLeft: 6 }} onClick={() => remove(t, r)}>Remove</button>
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}


/* Dedicated Student Promotion page (Academic Management) — moved out
   of the old mixed Register/Subject screen. Cycle guidance + the
   existing preview/confirm workflow + promotion history (audit). */
function StudentPromotionPage({ data, refresh }) {
  const [history, setHistory] = useState([]);
  useEffect(() => { api.get('/api/classes/promotion-history').then((r) => setHistory(r.history || [])).catch(() => {}); }, []);
  return (
    <div>
      <div className="card">
        <h3 style={{ marginBottom: 4 }}>Student Semester Promotion</h3>
        <p className="muted" style={{ marginTop: 0 }}>Promote eligible enrolled students to their next semester while preserving previous academic and attendance history. The college runs four semesters at a time — Odd cycle: 1st, 3rd, 5th, 7th · Even cycle: 2nd, 4th, 6th, 8th. Preview first, review exceptions, then confirm. Deactivated students are never promoted automatically.</p>
        <PromoteClassPanel data={data} refresh={refresh} isAdmin />
      </div>
      <div className="card">
        <h3>Promotion History</h3>
        {history.length === 0 ? <p className="muted">No class promotion has been recorded yet.</p> : (
          <div className="table-wrap"><table><thead><tr><th>Date</th><th>Promoted By</th><th>Students</th><th>Detail</th></tr></thead>
            <tbody>{history.map((h) => (
              <tr key={h.id}><td>{h.at ? new Date(h.at).toLocaleString() : '—'}</td><td>{h.actorName || '—'}</td><td>{h.count ?? '—'}</td><td>{h.reason}</td></tr>
            ))}</tbody></table></div>
        )}
      </div>
    </div>
  );
}

export default function AdminPortal({ data, refresh, tab = 'dashboard', preset = null, goTo, admin, profileSection = 'details' }) {
  const [epoch, setEpoch] = useState(0);
  const [msg, setMsg] = useState('');
  /* Phase 8 (Part 2): an admin flagged mustChangePassword (a newly
     created HOD, or one the Super Admin reset) lands on — and stays
     on — the change-password screen until a successful change clears
     it, exactly like the teacher gate. The server enforces the same
     rule on every protected route; this screen is its client face. */
  const [pwChanged, setPwChanged] = useState(false);
  const mustChange = !pwChanged && !!(admin && admin.mustChangePassword);
  if (mustChange) {
    return (
      <div>
        <div className="error" style={{ marginBottom: 12 }}>Your password must be changed before continuing — please set a new password below.</div>
        <ChangePassword onChanged={() => {
          setPwChanged(true);
          try {
            const s = JSON.parse(localStorage.getItem('qattend_session') || 'null');
            if (s && s.admin) { s.admin.mustChangePassword = false; localStorage.setItem('qattend_session', JSON.stringify(s)); }
          } catch { /* the in-memory state above already cleared the gate for this session */ }
          if (refresh) refresh();
        }} />
      </div>
    );
  }

  async function resetDemo() {
    if (!await askConfirm('Reset ALL demo data back to the original seed?\n\nEvery registration, attendance record and leave added since will be lost.')) return;
    const r = await api.post('/api/admin/reset-demo', {});
    // The reset wipes all sessions; the server returns a fresh token for
    // this Super Admin — swap it into the saved session so the console
    // keeps working without a fresh login.
    if (r && r.token) {
      try {
        const s = JSON.parse(localStorage.getItem('qattend_session') || 'null');
        if (s) { s.token = r.token; if (r.admin) s.admin = r.admin; localStorage.setItem('qattend_session', JSON.stringify(s)); }
      } catch { /* session will simply ask for login again */ }
    }
    setMsg('Demo data has been reset to the original seed.');
    setEpoch((e) => e + 1);
    refresh();
  }

  return (
    <div key={epoch}>
      <Suspense fallback={<div className="card">Loading…</div>}>
      {tab === 'dashboard' && <Dashboard data={data} goTo={goTo} />}
      {tab === 'scanner' && <AdminScanner data={data} />}
      {tab === 'dynamic-qr' && <AdminDynamicQrSessions />}
      {tab === 'digital-devices' && <AdminDigitalDevices />}
      {tab === 'teachers' && (<><TeacherManagement data={data} refresh={refresh} goTo={goTo} /><ResponsibilitiesCard data={data} refresh={refresh} /></>)}
      {tab === 'hods' && <HodManagement data={data} />}
      {(tab === 'students' || tab === 'register') && <Register data={data} refresh={refresh} role="admin" preset={preset} />}
      {tab === 'subjects' && <SubjectCatalogue refresh={refresh} />}
      {tab === 'promotion' && <StudentPromotionPage data={data} refresh={refresh} />}
      {tab === 'lectures' && <LecturesView data={data} admin={admin} />}
      {tab === 'timetable' && (<><TimetableManagement data={data} /><TimetableBuilder data={data} /><HolidaysCard /></>)}
      {tab === 'examination' && <AdminExamination data={data} />}
      {tab === 'teacher-attendance' && <TeacherAttendanceSection />}
      {tab === 'cards' && <QrCards data={data} refresh={refresh} />}
      {tab === 'fingerprint' && <FingerprintAdmin data={data} />}
      {tab === 'news' && <NewsSection isAdmin />}
      {tab === 'reports' && <ReportsCenter data={data} />}
      {tab === 'leaves' && (<><AdminTeacherLeaveQueue data={data} /><Leaves approverName="Super Admin" isAdmin data={data} /></>)}
      {tab === 'academic' && (<><AcademicStructure data={data} refresh={refresh} /><FacultiesCard data={data} refresh={refresh} /></>)}
      {tab === 'settings' && <Settings onReset={resetDemo} msg={msg} data={data} refresh={refresh} />}
      {tab === 'corrections' && <AttendanceCorrections />}
      {tab === 'records' && <AttendanceRecords />}
      {tab === 'notifications' && <NotificationsPage />}
      {tab === 'audit' && <AuditLog />}
      {tab === 'roles' && <RolesPermissions data={data} />}
      {tab === 'profile' && <AdminProfile admin={admin} section={profileSection} />}
      </Suspense>
    </div>
  );
}
