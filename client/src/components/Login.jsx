import React, { useEffect, useState } from 'react';
import { api, appKind } from '../api.js';
import AppVersionLine, { isInstalledApp } from './AppVersionLine.jsx';
import ForgotPassword from './ForgotPassword.jsx';
import { ROLLSYNC_LOGO } from '../assets/rollsyncLogo.js';

function EyeToggle({ show, onToggle }) {
  return (
    <button type="button" className="pw-toggle" onClick={onToggle} aria-label={show ? 'Hide password' : 'Show password'} title={show ? 'Hide password' : 'Show password'}>
      {show ? (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" /><line x1="1" y1="1" x2="23" y2="23" /></svg>
      ) : (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>
      )}
    </button>
  );
}

/* Owner 2026-12-22: single-connection download crawled at 80 KB/s, then
   3.2 KB/s, on his net while the server serves ~2 MB/s. Parallel fetch
   on ONE hostname still shares one HTTP/2 connection, so chunks are
   fetched round-robin from FOUR hostnames serving the same Vercel Blob
   file (each hostname = its own connection pool/edge route), 1 MB
   chunks, 16 workers, per-chunk retry on the next host. No silent
   fallback to the slow direct download — that is what put a 6-hour
   Chrome download on his screen; failure shows a retry message. */
const DL_HOSTS = [
  '',
  'https://qattend.vercel.app',
  'https://qattend.malac.pp.ua',
  'https://g4a1j0psga1djb3b.public.blob.vercel-storage.com',
];
function DesktopDownloadButton({ entrance }) {
  const file = entrance === 'admin' ? 'RollSync-Admin-Setup-1.0.3.exe' : 'RollSync-Teacher-Setup-1.0.3.exe';
  const [label, setLabel] = useState('');
  const [busyDl, setBusyDl] = useState(false);
  async function start(e) {
    e.preventDefault();
    if (busyDl) return;
    setBusyDl(true);
    setLabel('Fast download starting…');
    const t0 = Date.now();
    try {
      const head = await fetch('/' + file, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
      const total = Number((head.headers.get('content-range') || '').split('/')[1]);
      if (!head.ok || !total) throw new Error('range unsupported');
      const CHUNK = 1024 * 1024;
      const count = Math.ceil(total / CHUNK);
      const parts = new Array(count);
      let next = 0; let doneBytes = 0;
      async function worker() {
        while (next < count) {
          const i = next++;
          const startB = i * CHUNK; const endB = Math.min(total, startB + CHUNK) - 1;
          const want = endB - startB + 1;
          let lastErr;
          for (let attempt = 0; attempt < 6; attempt++) {
            try {
              const host = DL_HOSTS[(i + attempt) % DL_HOSTS.length];
              const r = await fetch(host + '/' + file, { headers: { Range: `bytes=${startB}-${endB}` }, cache: 'no-store' });
              if (r.status !== 206) throw new Error('range ' + r.status);
              const buf = await r.arrayBuffer();
              if (buf.byteLength !== want) throw new Error('short chunk');
              parts[i] = buf;
              lastErr = null; break;
            } catch (err) { lastErr = err; await new Promise((res) => setTimeout(res, 600 * (attempt + 1))); }
          }
          if (lastErr) throw lastErr;
          doneBytes += parts[i].byteLength;
          const mbps = doneBytes / 1048576 / Math.max(1, (Date.now() - t0) / 1000);
          setLabel(`Downloading… ${Math.round(doneBytes / total * 100)}% · ${mbps.toFixed(1)} MB/s — keep this tab open`);
        }
      }
      await Promise.all(Array.from({ length: 16 }, worker));
      const blob = new Blob(parts, { type: 'application/x-msdownload' });
      if (blob.size !== total) throw new Error('size mismatch');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = file;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      setLabel('Download complete — check your Downloads folder');
    } catch {
      setLabel('Fast download stopped — tap again to retry');
    } finally { setBusyDl(false); }
  }
  return (
    <a className="login-download-btn" href={'/' + file} download={file} onClick={start} aria-disabled={busyDl}>
      <span className="login-download-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
      </span>
      <span className="login-download-text">
        <span className="login-download-main">{entrance === 'admin' ? 'Download Admin Desktop App' : 'Download Teacher Desktop App'}</span>
        <span className="login-download-sub">{label || (entrance === 'admin' ? 'Windows .exe · 72.0 MB · fast download · Admin/HOD login only' : 'Windows .exe · 72.0 MB · fast download · teacher login only')}</span>
      </span>
    </a>
  );
}

export default function Login({ onLogin, notice, allowedModes, entrance }) {
  const modes = allowedModes && allowedModes.length ? allowedModes : ['teacher', 'admin'];
  const [mode, setMode] = useState(modes[0]);
  /* Student sub-views: 'login' | 'activate' | 'reset' (Phase 2 auth). */
  const [view, setView] = useState('login');
  const [teacherId, setTeacherId] = useState('');
  const [password, setPassword] = useState('');
  const [collegeRoll, setCollegeRoll] = useState('');
  const [gcRoll, setGcRoll] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);
  const [reqBusy, setReqBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  /* Phase 2 security (DP-B): when the admin account has MFA enabled,
     the server emails a 6-digit OTP and answers the password step
     with mfaRequired (+ the masked email); the form switches to the
     email-OTP step. No authenticator app (owner 2026-12-11). */
  const [mfaNeeded, setMfaNeeded] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaMaskedEmail, setMfaMaskedEmail] = useState('');
  const [mfaResendBusy, setMfaResendBusy] = useState(false);
  /* Unified Forgot Password (owner spec 2026-12-14): one common
     email-OTP workflow for Admin, Teacher and Student. The older
     per-role code-entry views below stay as the assisted fallback
     (staff-issued code / Super Admin approval). */
  const [showForgot, setShowForgot] = useState(false);
  /* Phase A: demo box shows only while demo logins are enabled
     (default true — preserved for Mam's testing; the server hides
     it when ENABLE_DEMO_LOGINS=false). */
  const [demoLogins, setDemoLogins] = useState(true);
  useEffect(() => {
    fetch('/api/health').then((r) => r.json())
      .then((h) => setDemoLogins(h.demoLogins !== false))
      .catch(() => setDemoLogins(true));
  }, []);

  function switchView(v) {
    setMfaNeeded(false);
    setMfaCode('');
    setMfaMaskedEmail('');
    setView(v);
    setError('');
    setDone('');
    setNewPassword('');
    setConfirmPassword('');
    setResetCode('');
  }

  /* HOD forgot password by email OTP (owner 2026-12-14, HOD only):
     the server emails a 6-digit OTP to the address on the HOD's
     record. The response is generic by design (the server never
     reveals whether a login ID exists); when email setup is still
     pending the server says so honestly and the Super Admin
     approval fallback below is the way. */
  const [otpBusy, setOtpBusy] = useState(false);
  async function requestAdminOtp() {
    setError('');
    setDone('');
    setOtpBusy(true);
    try {
      const r = await api.post('/api/auth/admin-reset-otp-request', { loginId: teacherId });
      setDone(r.message || 'If this login ID belongs to an HOD account with an email on record, an OTP code has been emailed.');
    } catch (err) {
      setError(err.message);
    } finally {
      setOtpBusy(false);
    }
  }

  /* Teacher forgot password by email OTP (owner 2026-12-14): same
     flow as the HOD — OTP to the email on the teacher's record;
     fallback is a Super Admin reset from Teacher Management. */
  async function requestTeacherOtp() {
    setError('');
    setDone('');
    setOtpBusy(true);
    try {
      const r = await api.post('/api/auth/teacher-reset-otp-request', { teacherId });
      setDone(r.message || 'If this Teacher ID belongs to a teacher account with an email on record, an OTP code has been emailed.');
    } catch (err) {
      setError(err.message);
    } finally {
      setOtpBusy(false);
    }
  }

  /* Phase 8 (Part 2, Addendum 1): fallback — an HOD with no email on
     record (or email unavailable) asks the Super Admin to approve a
     reset. The response is generic by design. */
  async function requestAdminReset() {
    setError('');
    setDone('');
    setReqBusy(true);
    try {
      const r = await api.post('/api/auth/admin-reset-request', { loginId: teacherId });
      setDone(r.message || 'Request received — the Super Admin has been asked to approve it.');
    } catch (err) {
      setError(err.message);
    } finally {
      setReqBusy(false);
    }
  }

  /* Resend the login OTP: a password-only submit asks the server for
     a fresh code (its 60-second cooldown answers honestly if the
     previous code was just sent). */
  async function resendMfaOtp() {
    setError(''); setDone(''); setMfaResendBusy(true);
    try {
      await api.post('/api/auth/admin-login', { adminId: teacherId, password });
    } catch (err) {
      if (err.data && err.data.mfaRequired) {
        if (err.data.maskedEmail) setMfaMaskedEmail(err.data.maskedEmail);
        setDone(err.message);
      } else setError(err.message);
    } finally { setMfaResendBusy(false); }
  }

  async function submit(e) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (mode === 'admin' && view === 'forgot') {
        if (newPassword !== confirmPassword) { setError('The two passwords do not match.'); setBusy(false); return; }
        await api.post('/api/auth/admin-reset-redeem', { loginId: teacherId, code: resetCode, newPassword });
        setPassword('');
        setResetCode('');
        switchView('login');
        setDone('Password updated — log in with your new password.');
      } else if (mode === 'admin') {
        try {
          const r = await api.post('/api/auth/admin-login', {
            adminId: teacherId, password,
            ...(mfaNeeded ? { mfaCode: mfaCode.trim() } : {}),
          }, entrance ? { 'X-RollSync-Entrance': entrance } : undefined);
          onLogin({ type: 'admin', admin: r.admin, token: r.token });
        } catch (err) {
          /* The server asks for the second factor (or refuses the
             code): stay on the MFA step and show its message. */
          if (err.data && err.data.mfaRequired) {
            setMfaNeeded(true);
            setMfaCode('');
            if (err.data.maskedEmail) setMfaMaskedEmail(err.data.maskedEmail);
            if (!mfaNeeded) setError('');
            else setError(err.message);
            return;
          }
          throw err;
        }
      } else if (mode === 'teacher' && view === 'forgot') {
        if (newPassword !== confirmPassword) { setError('The two passwords do not match.'); setBusy(false); return; }
        await api.post('/api/auth/teacher-reset-redeem', { teacherId, code: resetCode, newPassword });
        setPassword('');
        setResetCode('');
        switchView('login');
        setDone('Password updated — log in with your new password.');
      } else if (mode === 'teacher') {
        const r = await api.post('/api/auth/teacher-login', { teacherId, password }, entrance ? { 'X-RollSync-Entrance': entrance } : undefined);
        onLogin({ type: 'teacher', teacher: r.teacher, token: r.token });
      } else if (view === 'activate') {
        if (newPassword !== confirmPassword) { setError('The two passwords do not match.'); setBusy(false); return; }
        const devicePublicKey = appKind() === 'student'
          ? await import('./DigitalAttendance.jsx').then((m) => m.getDevicePublicKey())
          : undefined;
        const r = await api.post('/api/auth/student-activate', { collegeRoll, gcRoll, newPassword, devicePublicKey });
        onLogin({ type: 'student', student: r.student, token: r.token });
      } else if (view === 'reset') {
        if (newPassword !== confirmPassword) { setError('The two passwords do not match.'); setBusy(false); return; }
        await api.post('/api/auth/student-reset-password', { collegeRoll, code: resetCode, newPassword });
        setPassword('');
        setResetCode('');
        switchView('login');
        setDone('Password updated — log in with your new password.');
      } else {
        const devicePublicKey = appKind() === 'student'
          ? await import('./DigitalAttendance.jsx').then((m) => m.getDevicePublicKey())
          : undefined;
        const r = await api.post('/api/auth/student-login', { collegeRoll, password, devicePublicKey });
        onLogin({ type: 'student', student: r.student, token: r.token });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (showForgot) {
    return (
      <ForgotPassword
        onBack={() => setShowForgot(false)}
        onSuccess={(message) => {
          setShowForgot(false);
          setPassword('');
          switchView('login');
          setDone(message);
        }}
        onFallback={() => {
          setShowForgot(false);
          switchView(mode === 'student' ? 'reset' : 'forgot');
        }}
      />
    );
  }

  const studentView = mode === 'student' && view !== 'login';
  const adminForgot = mode === 'admin' && view === 'forgot';
  const teacherForgot = mode === 'teacher' && view === 'forgot';

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <div className="logo">
          <img className="brand-logo" src={ROLLSYNC_LOGO} alt="RollSync — Smart University Attendance System" />
          <div className="muted">Govt. Graduate College Samanabad Faisalabad</div>
        </div>

        <div className="tabs justify-center">
          {modes.includes('teacher') && <button type="button" className={mode === 'teacher' ? 'active' : ''} onClick={() => { setMode('teacher'); switchView('login'); }}>Teacher Login</button>}
          {modes.includes('student') && <button type="button" className={mode === 'student' ? 'active' : ''} onClick={() => { setMode('student'); switchView('login'); }}>Student Login</button>}
          {modes.includes('admin') && <button type="button" className={mode === 'admin' ? 'active' : ''} onClick={() => { setMode('admin'); switchView('login'); }}>Admin / HOD</button>}
        </div>

        {notice && <div className="login-notice">{notice}</div>}
        {done && <div className="success">{done}</div>}
        {error && <div className="error">{error}</div>}

        {mode === 'student' && view === 'activate' ? (
          <>
            <h3 className="mb-0.5 mt-1">Activate your account</h3>
            <p className="muted mt-0">First time here? Prove who you are with both roll numbers — printed on your college ID card — and set your password. You only do this once. If your GC Roll No. has not been issued yet, ask your teacher for a reset code or use Forgot Password with your registered email instead.</p>
            <label>College Roll No</label>
            <input value={collegeRoll} onChange={(e) => setCollegeRoll(e.target.value)} placeholder="e.g. 232838" required />
            <label>GC Roll No</label>
            <input value={gcRoll} onChange={(e) => setGcRoll(e.target.value)} placeholder="e.g. 113536" required />
            <label>New Password (at least 6 characters)</label>
            <div className="pw-wrap">
              <input type={showPassword ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="Choose a password" required minLength={6} />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <label>Confirm Password</label>
            <input type={showPassword ? 'text' : 'password'} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="Type it again" required minLength={6} />
          </>
        ) : mode === 'student' && view === 'reset' ? (
          <>
            <h3 className="mb-0.5 mt-1">Reset your password</h3>
            <p className="muted mt-0">Ask your teacher or the Super Admin to generate a reset code for you, then enter it here. The code works once and expires in 30 minutes.</p>
            <label>College Roll No</label>
            <input value={collegeRoll} onChange={(e) => setCollegeRoll(e.target.value)} placeholder="e.g. 232838" required />
            <label>Reset Code (6 digits)</label>
            <input value={resetCode} onChange={(e) => setResetCode(e.target.value)} placeholder="e.g. 482913" inputMode="numeric" required />
            <label>New Password (at least 6 characters)</label>
            <div className="pw-wrap">
              <input type={showPassword ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="Choose a new password" required minLength={6} />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <label>Confirm Password</label>
            <input type={showPassword ? 'text' : 'password'} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="Type it again" required minLength={6} />
          </>
        ) : mode === 'admin' && view === 'forgot' ? (
          <>
            <h3 className="mb-0.5 mt-1">HOD password reset</h3>
            <p className="muted mt-0"><b>Step 1:</b> enter your Login ID and tap <b>Email me an OTP code</b> — a 6-digit code is emailed only to your registered email address on record (shown masked after sending) (it works once and expires in 5 minutes). No email on record? Use <b>Request Super Admin approval</b> instead and enter the code he gives you (expires in 30 minutes). <b>Step 2:</b> enter the code and set your new password.</p>
            <label>Admin Login ID</label>
            <input value={teacherId} onChange={(e) => setTeacherId(e.target.value)} placeholder="e.g. hod-it" required />
            <button type="button" className="btn ghost mt-2.5 w-full" disabled={otpBusy} onClick={requestAdminOtp}>
              {otpBusy ? 'Sending…' : 'Step 1 — Email me an OTP code'}
            </button>
            <button type="button" className="btn ghost mt-2 w-full" disabled={reqBusy} onClick={requestAdminReset}>
              {reqBusy ? 'Sending…' : 'No email? Request Super Admin approval'}
            </button>
            <label>OTP / Reset Code (6 digits)</label>
            <input value={resetCode} onChange={(e) => setResetCode(e.target.value)} placeholder="e.g. 482913" inputMode="numeric" required />
            <label>New Password (at least 8 characters, with a letter and a number)</label>
            <div className="pw-wrap">
              <input type={showPassword ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="e.g. College2026" required minLength={8} />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <label>Confirm Password</label>
            <input type={showPassword ? 'text' : 'password'} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="Type it again" required minLength={8} />
          </>
        ) : mode === 'teacher' && view === 'forgot' ? (
          <>
            <h3 className="mb-0.5 mt-1">Teacher password reset</h3>
            <p className="muted mt-0"><b>Step 1:</b> enter your Teacher ID and tap <b>Email me an OTP code</b> — a 6-digit code is emailed only to your registered email address on record (shown masked after sending) (it works once and expires in 5 minutes). No email on record? Ask the Super Admin to reset your password. <b>Step 2:</b> enter the code and set your new password.</p>
            <label>Teacher ID</label>
            <input value={teacherId} onChange={(e) => setTeacherId(e.target.value)} placeholder="e.g. T-101" required />
            <button type="button" className="btn ghost mt-2.5 w-full" disabled={otpBusy} onClick={requestTeacherOtp}>
              {otpBusy ? 'Sending…' : 'Step 1 — Email me an OTP code'}
            </button>
            <label>OTP Code (6 digits)</label>
            <input value={resetCode} onChange={(e) => setResetCode(e.target.value)} placeholder="e.g. 482913" inputMode="numeric" required />
            <label>New Password (at least 8 characters, with a letter and a number)</label>
            <div className="pw-wrap">
              <input type={showPassword ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="e.g. College2026" required minLength={8} />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <label>Confirm Password</label>
            <input type={showPassword ? 'text' : 'password'} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="Type it again" required minLength={8} />
          </>
        ) : mode === 'student' ? (
          <>
            <label>College Roll No</label>
            <input value={collegeRoll} onChange={(e) => setCollegeRoll(e.target.value)} placeholder="e.g. 232838" required />
            <label>Password</label>
            <div className="pw-wrap">
              <input type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Your password" required />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <div className="mt-1.5 text-right">
              <button type="button" className="btn ghost sm" onClick={() => setShowForgot(true)}>Forgot Password?</button>
            </div>
            <p className="muted">Students log in with their College Roll No and the password they set at activation.</p>
          </>
        ) : (
          <>
            <label>{mode === 'admin' ? 'Admin ID' : 'Teacher ID'}</label>
            <input value={teacherId} onChange={(e) => setTeacherId(e.target.value)} placeholder={mode === 'admin' ? 'e.g. admin or hod-it' : 'e.g. T-101'} required />
            <label>Password</label>
            <div className="pw-wrap">
              <input type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Your password" required />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <div className="mt-1.5 text-right">
              <button type="button" className="btn ghost sm" onClick={() => setShowForgot(true)}>Forgot Password?</button>
            </div>
            {mode === 'admin' && mfaNeeded && (
              <>
                <label>Email OTP Code (MFA)</label>
                <input value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} placeholder="6-digit OTP code, or a recovery code" inputMode="numeric" autoComplete="one-time-code" required autoFocus />
                <p className="muted">An OTP has been sent to your email{mfaMaskedEmail ? <> (<b>{mfaMaskedEmail}</b>)</> : ''} — enter the 6-digit code. The code expires in 10 minutes. If the email does not arrive, a recovery code also works.</p>
                <button type="button" className="btn ghost sm" onClick={resendMfaOtp} disabled={mfaResendBusy}>
                  {mfaResendBusy ? 'Sending…' : 'Resend OTP'}
                </button>
              </>
            )}
            {mode === 'admin' && <p className="muted">The Super Admin and HOD accounts sign in here — full control over the whole college: all departments, teachers and reports.</p>}
          </>
        )}

        <button className="btn amber mt-3.5 w-full" disabled={busy}>
          {busy ? 'Please wait…' : studentView ? (view === 'activate' ? 'Activate & Login' : 'Set New Password') : (adminForgot || teacherForgot) ? 'Step 2 — Set New Password' : 'Login'}
        </button>

        {mode === 'teacher' && (
          <div className="mt-2.5 text-center">
            {view !== 'login' && (
              <button type="button" className="btn ghost sm" onClick={() => switchView('login')}>← Back to teacher login</button>
            )}
          </div>
        )}

        {mode === 'admin' && (
          <div className="mt-2.5 text-center">
            {view !== 'login' && (
              <button type="button" className="btn ghost sm" onClick={() => switchView('login')}>← Back to admin login</button>
            )}
          </div>
        )}

        {mode === 'student' && (
          <div className="mt-2.5 text-center">
            {view === 'login' ? (
              <>
                <button type="button" className="btn ghost sm" onClick={() => switchView('activate')}>First time? Activate your account</button>
              </>
            ) : (
              <button type="button" className="btn ghost sm" onClick={() => switchView('login')}>← Back to student login</button>
            )}
          </div>
        )}

        {/* Owner 2026-12-13: no download button inside the installed app */}
        {!isInstalledApp() && (
          <a className="login-download-btn" href={entrance === 'admin' ? '/RollSync-Admin.apk' : entrance === 'teacher' ? '/RollSync-Teacher.apk' : '/download'} download={entrance === 'admin' ? 'RollSync-Admin.apk' : entrance === 'teacher' ? 'RollSync-Teacher.apk' : undefined}>
            <span className="login-download-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12"/><path d="m6.5 10.5 5.5 5.5 5.5-5.5"/><path d="M4 20h16"/></svg>
            </span>
            <span className="login-download-text">
              <span className="login-download-main">{entrance === 'admin' ? 'Download Admin / HOD App' : entrance === 'teacher' ? 'Download Teacher App' : 'Download RollSync App'}</span>
              <span className="login-download-sub">{entrance === 'admin' ? 'Admin/HOD Android App · admin login only' : entrance === 'teacher' ? 'Teacher Android App · teacher login only' : 'Student Android App · Completely free'}</span>
            </span>
          </a>
        )}
        {!isInstalledApp() && (entrance === 'teacher' || entrance === 'admin') && (
          <DesktopDownloadButton entrance={entrance} />
        )}

        {demoLogins && (
        <div className="demo-box">
          <b>Demo logins</b>
          <br />Teacher: <b>T-101</b> / <b>Ayesha#101</b> (also T-102 / Bilal#102, T-103 / Fatima#103)
{modes.includes('student') && <><br />Student: College Roll <b>232838</b> + Password <b>113536</b> (Muhammad Abdullah)</>}
          {modes.includes('admin') && <><br />Super Admin: <b>admin</b> / <b>Admin#123</b></>}
        </div>
        )}

        <AppVersionLine />
      </form>
    </div>
  );
}
