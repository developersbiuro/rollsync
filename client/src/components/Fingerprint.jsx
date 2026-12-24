import React, { useCallback, useEffect, useState } from 'react';
import { askConfirm } from './ui.jsx';
import { api } from '../api.js';

/* Fingerprint attendance UI (hardware-independent layer).
   The feature stays OFF until a compatible 1:N reader is connected
   and tested (FINGERPRINT_ATTENDANCE_ENABLED). QR attendance remains
   the active method meanwhile — this screen says so plainly. */

function FlagBanner({ enabled }) {
  return (
    <div className="card" style={{ borderLeft: `4px solid ${enabled ? 'var(--teal)' : 'var(--amber, #d69a35)'}` }}>
      <strong>{enabled ? 'Fingerprint attendance is enabled.' : 'Fingerprint attendance is not enabled yet.'}</strong>
      <p style={{ margin: '6px 0 0' }}>
        {enabled
          ? 'Registered readers can mark attendance for an active session.'
          : 'It activates after a compatible fingerprint reader is connected and tested. QR attendance remains the active method.'}
      </p>
    </div>
  );
}

export function FingerprintAdmin({ data }) {
  const [status, setStatus] = useState(null);
  const [devices, setDevices] = useState([]);
  const [enrollments, setEnrollments] = useState([]);
  const [form, setForm] = useState({ name: '', location: '', department: '' });
  const [enroll, setEnroll] = useState({ studentId: '', biometricUserId: '', status: 'Enrolled' });
  const [secret, setSecret] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try {
      const [s, d, e] = await Promise.all([
        api.get('/api/fingerprint/status'), api.get('/api/fingerprint/devices'), api.get('/api/fingerprint/enrollments'),
      ]);
      setStatus(s); setDevices(d.devices || []); setEnrollments(e.enrollments || []);
    } catch (ex) { setErr(ex.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (fn, okMsg) => {
    setErr(''); setMsg('');
    try { const r = await fn(); if (r.deviceSecret) setSecret(r.deviceSecret); setMsg(okMsg); await load(); }
    catch (ex) { setErr(ex.message); }
  };
  const students = (data && data.students) || [];
  return (
    <div>
      <h2>Fingerprint Devices &amp; Enrollment</h2>
      <FlagBanner enabled={status && status.fingerprintEnabled} />
      {msg && <div className="alert success" role="status">{msg}</div>}
      {err && <div className="alert error" role="alert">{err}</div>}
      {secret && (
        <div className="card">
          <strong>Device secret (shown once — save it in the Local Scanner Service):</strong>
          <div style={{ wordBreak: 'break-all', marginTop: 6 }}><code>{secret}</code></div>
          <button className="btn" onClick={() => setSecret('')}>I have saved it</button>
        </div>
      )}
      <div className="card">
        <h3>Register a reader</h3>
        <label>Device name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. IT Lab Reader 1" /></label>
        <label>Location<input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="Campus / classroom" /></label>
        <label>Department<input value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} placeholder="Optional" /></label>
        <button className="btn primary" onClick={() => act(() => api.post('/api/fingerprint/devices', form), 'Reader registered.')}>Register reader</button>
      </div>
      <div className="card">
        <h3>Registered readers</h3>
        {devices.length === 0 ? <p>No fingerprint reader registered yet.</p> : (
          <table className="table"><thead><tr><th>Name</th><th>Location</th><th>Status</th><th>Last seen</th><th>Actions</th></tr></thead>
            <tbody>{devices.map((d) => (
              <tr key={d.id}><td>{d.name} ({d.id})</td><td>{d.location || '—'}</td>
                <td>{d.credentialRevoked ? 'Device key cancelled' : d.active ? 'Active' : 'Deactivated'}</td>
                <td>{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : 'Never'}</td>
                <td>
                  {d.active
                    ? <button className="btn" onClick={() => act(() => api.post(`/api/fingerprint/devices/${d.id}/deactivate`, {}), 'Reader deactivated.')}>Deactivate</button>
                    : <button className="btn" onClick={() => act(() => api.post(`/api/fingerprint/devices/${d.id}/activate`, {}), 'Reader activated.')}>Activate</button>}
                  <button className="btn" onClick={() => act(() => api.post(`/api/fingerprint/devices/${d.id}/rotate-credential`, {}), 'New device secret issued.')}>New secret</button>
                  <button className="btn danger" onClick={async () => { if (await askConfirm('Cancel the secret key for this reader? It will stop working at once.')) act(() => api.post(`/api/fingerprint/devices/${d.id}/revoke-credential`, {}), 'Device key cancelled.'); }}>Revoke</button>
                </td></tr>
            ))}</tbody></table>
        )}
      </div>
      <div className="card">
        <h3>Add Student Fingerprint</h3>
        <p>Only the reader&apos;s biometric user ID is stored in RollSync — never fingerprint images or templates.</p>
        <label>Student
          <select value={enroll.studentId} onChange={(e) => setEnroll({ ...enroll, studentId: e.target.value })}>
            <option value="">Select student…</option>
            {students.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.collegeRoll})</option>)}
          </select></label>
        <label>Fingerprint ID (from reader)<input value={enroll.biometricUserId} onChange={(e) => setEnroll({ ...enroll, biometricUserId: e.target.value })} /></label>
        <label>Status
          <select value={enroll.status} onChange={(e) => setEnroll({ ...enroll, status: e.target.value })}>
            {['Enrolled', 'Fingerprint Not Added Yet', 'Fingerprint Could Not Be Added', 'Fingerprint Removed', 'Fingerprint Not Added'].map((s) => <option key={s}>{s}</option>)}
          </select></label>
        <button className="btn primary" onClick={() => act(() => api.post('/api/fingerprint/enrollments', enroll), 'Fingerprint saved.')}>Save fingerprint</button>
        {enrollments.length > 0 && (
          <table className="table"><thead><tr><th>Student</th><th>College Roll</th><th>Status</th><th>Fingerprint ID</th></tr></thead>
            <tbody>{enrollments.map((e) => <tr key={e.studentId}><td>{e.studentName}</td><td>{e.collegeRoll}</td><td>{e.status}</td><td>{e.biometricUserId || '—'}</td></tr>)}</tbody></table>
        )}
      </div>
    </div>
  );
}

export function FingerprintTeacher() {
  const [status, setStatus] = useState(null);
  const [devices, setDevices] = useState([]);
  const [lectures, setLectures] = useState([]);
  const [lectureId, setLectureId] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [session, setSession] = useState(null);
  const [view, setView] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    (async () => {
      try {
        const s = await api.get('/api/fingerprint/status'); setStatus(s);
        const mine = await api.get('/api/lectures/mine?status=Open');
        setLectures(mine.lectures || []);
      } catch (ex) { setErr(ex.message); }
    })();
  }, []);
  useEffect(() => {
    if (!session) return undefined;
    const tick = async () => { try { setView(await api.get(`/api/fingerprint/sessions/${session.id}`)); } catch {} };
    tick();
    const t = setInterval(tick, 4000);
    return () => clearInterval(t);
  }, [session]);
  const start = async () => {
    setErr('');
    try {
      const r = await api.post('/api/fingerprint/sessions', { lectureId, deviceId });
      setSession(r.session);
    } catch (ex) { setErr(ex.message); }
  };
  const end = async () => {
    try { await api.post(`/api/fingerprint/sessions/${session.id}/end`, {}); setSession(null); setView(null); }
    catch (ex) { setErr(ex.message); }
  };
  return (
    <div>
      <h2>Fingerprint Attendance</h2>
      <FlagBanner enabled={status && status.fingerprintEnabled} />
      {err && <div className="alert error" role="alert">{err}</div>}
      {!session ? (
        <div className="card">
          <label>Open lecture
            <select value={lectureId} onChange={(e) => setLectureId(e.target.value)}>
              <option value="">Select an open lecture…</option>
              {lectures.map((l) => <option key={l.id} value={l.id}>{l.subject} — {l.date} ({l.department})</option>)}
            </select></label>
          <label>Reader device ID<input value={deviceId} onChange={(e) => setDeviceId(e.target.value)} placeholder="e.g. FPD-1 (from Admin)" /></label>
          <button className="btn primary" disabled={!lectureId || !deviceId} onClick={start}>Start Fingerprint Attendance</button>
          {lectures.length === 0 && <p>No open lecture right now — open a lecture from My Lectures first.</p>}
        </div>
      ) : (
        <div className="card">
          <h3>Session active — students may place their finger on the reader</h3>
          {view && view.lecture && <p>{view.lecture.subject} · {view.lecture.date} · Reader: {view.device ? view.device.name : session.deviceId} · Last seen: {view.device && view.device.lastSeenAt ? new Date(view.device.lastSeenAt).toLocaleTimeString() : 'not connected yet'}</p>}
          {view && <p>Scanned: {view.counts.scanned} · Present: {view.counts.present} · Late: {view.counts.late} · Duplicates: {view.counts.duplicates} · Rejected: {view.counts.rejected}</p>}
          {view && view.recent.length > 0 && (
            <table className="table"><thead><tr><th>Time</th><th>Student</th><th>Result</th></tr></thead>
              <tbody>{view.recent.map((r, i) => <tr key={i}><td>{new Date(r.at).toLocaleTimeString()}</td><td>{r.studentName || 'Unknown'} {r.collegeRoll ? `(${r.collegeRoll})` : ''}</td><td>{r.result}{r.attendanceStatus ? ` — ${r.attendanceStatus}` : ''}{r.reason ? ` — ${r.reason}` : ''}</td></tr>)}</tbody></table>
          )}
          <button className="btn danger" onClick={end}>End Attendance Session</button>
        </div>
      )}
    </div>
  );
}

export function FingerprintStudent() {
  const [status, setStatus] = useState(null);
  useEffect(() => { api.get('/api/fingerprint/status').then(setStatus).catch(() => {}); }, []);
  return (
    <div>
      <h2>Fingerprint Setup</h2>
      <FlagBanner enabled={status && status.fingerprintEnabled} />
      <div className="card">
        <p>Your fingerprint status: <strong>{status && status.enrollment ? status.enrollment.status : '…'}</strong></p>
        <p>Your fingerprint is added by the Admin office on the college reader. RollSync never stores your fingerprint image.</p>
      </div>
    </div>
  );
}
