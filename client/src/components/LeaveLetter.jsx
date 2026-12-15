import React, { useState } from 'react';
import { formatPkPhone } from '../phone.js';
import { api } from '../api.js';

/* Phase 5 (leave documents): view/download the attached supporting
   document (PDF/JPG/PNG ≤ 5 MB). The server authorizes every
   access (Admin/HOD, assigned teacher, owning student) and
   audit-logs it; this button only fetches with the session token. */
export function LeaveDocumentButton({ leave }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!leave || !leave.document) return null;
  async function open() {
    setBusy(true); setErr('');
    try {
      const { blob, filename } = await api.download(`/api/leaves/${leave.id}/document`);
      const url = URL.createObjectURL(blob);
      const win = window.open(url, '_blank');
      if (!win) {
        const a = document.createElement('a');
        a.href = url; a.download = filename; a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }
  const kb = Math.max(1, Math.round((leave.document.size || 0) / 1024));
  return (
    <span className="no-print" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
      <button type="button" className="btn small ghost" onClick={open} disabled={busy}>
        {busy ? 'Opening…' : `${leave.document.fileName} (${kb} KB)`}
      </button>
      {err && <span className="error" style={{ padding: '2px 8px' }}>{err}</span>}
    </span>
  );
}

// The formal leave application letter (international standard format).
// Used in the Teacher / Super Admin leave view and when a student prints
// his own submitted application from the Student Portal.
export default function LeaveLetter({ leave: l, footerExtra = null }) {
  return (
    <div className="leave-app">
      <div className="la-head">
        <div className="t1">GOVT. POSTGRADUATE COLLEGE — SAMANABAD, FAISALABAD</div>
        <div className="t2">LEAVE APPLICATION</div>
      </div>
      <table>
        <tbody>
          <tr><td className="k">Applicant Name</td><td><b>{l.studentName}</b></td></tr>
          <tr><td className="k">Roll / ID</td><td>College Roll No: {l.collegeRoll} • GC Roll No: {l.gcRoll || '—'}</td></tr>
          <tr><td className="k">Department</td><td>{l.department || '—'}</td></tr>
          <tr><td className="k">Session / Shift</td><td>{l.session || '—'} • {l.shift || '—'}</td></tr>
          <tr><td className="k">Semester</td><td>{l.semester || '—'}</td></tr>
          <tr><td className="k">Leave Type</td><td>{l.leaveType || 'Other'}</td></tr>
          <tr><td className="k">Leave Period</td><td>{l.fromDate} to {l.toDate} — <b>{l.totalDays || 1} day{(l.totalDays || 1) > 1 ? 's' : ''}</b></td></tr>
          <tr><td className="k">Contact (during leave)</td><td>{formatPkPhone(l.contact) || '—'}</td></tr>
          <tr><td className="k">Date of Application</td><td>{l.appliedOn}</td></tr>
        </tbody>
      </table>
      <div className="la-reason"><b>Reason:</b> {l.reason}{l.reasonDetail ? ` — ${l.reasonDetail}` : ''}</div>
      {l.document && <div className="la-reason"><b>Attached document:</b> {l.document.fileName}</div>}
      <div className="la-sign">
        <div className="sig-name">{l.signedBy || l.studentName}</div>
        <div className="sig-line">Signature of the Applicant</div>
        <div className="sig-note">
          Electronically signed by {l.signedBy || l.studentName}
          {l.signedAt ? ` on ${new Date(l.signedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ` on ${l.appliedOn}`}
        </div>
      </div>
      {/* Print only: blank lines — the student writes the date and signs by hand after printing. */}
      <div className="la-sign-print">
        <span>Date: ____________________</span>
        <span>Signature: ____________________</span>
      </div>
      <div className="la-foot">
        <span>
          <b>Status:</b>{' '}
          <span className={`chip ${l.status === 'Approved' ? 'present' : l.status === 'Rejected' ? 'absent' : 'leave'}`}>{l.status}</span>
          {l.decidedBy && <span className="muted"> — by {l.decidedBy}</span>}
        </span>
        {footerExtra}
      </div>
    </div>
  );
}
