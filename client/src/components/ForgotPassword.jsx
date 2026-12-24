import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { ROLLSYNC_LOGO } from '../assets/rollsyncLogo.js';
import { ROLLSYNC_LOGO_DARK_THEME } from '../assets/rollsyncLogoDark.js';

/* Unified Forgot Password (owner spec 2026-12-14): ONE common
   workflow for Admin, Teacher and Student.
   Step 1: registered email → Send OTP (generic confirmation, the
   server never reveals whether an account exists).
   Step 2: six-digit OTP with expiry countdown, Resend OTP
   (cooldown) and Change Email.
   Step 3: new + confirm password, show/hide, strength indicator,
   policy: min 8, uppercase, lowercase, number, special character.
   Success returns to the Login page. No access to the registered
   email → contact the Admin for assisted recovery (fallback links
   keep the existing staff-issued code / Super Admin approval
   flows reachable). */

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

const RULES = [
  { label: 'At least 8 characters', test: (p) => p.length >= 8 },
  { label: 'An uppercase letter', test: (p) => /[A-Z]/.test(p) },
  { label: 'A lowercase letter', test: (p) => /[a-z]/.test(p) },
  { label: 'A number', test: (p) => /\d/.test(p) },
  { label: 'A special character (e.g. # @ !)', test: (p) => /[^A-Za-z0-9]/.test(p) },
];

function StrengthMeter({ password }) {
  const passed = RULES.filter((r) => r.test(password)).length;
  const label = !password ? '' : passed <= 2 ? 'Weak' : passed <= 4 ? 'Medium' : 'Strong';
  const color = passed <= 2 ? '#c0392b' : passed <= 4 ? '#d48806' : '#1e8e4f';
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ height: 8, borderRadius: 6, background: '#e6ebf2', overflow: 'hidden' }} aria-hidden="true">
        <div style={{ height: '100%', width: `${(passed / RULES.length) * 100}%`, background: color, transition: 'width .25s' }} />
      </div>
      {label && <div className="muted" style={{ marginTop: 4 }}>Password strength: <b style={{ color }}>{label}</b></div>}
      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
        {RULES.map((r) => (
          <li key={r.label} className="muted" style={{ color: r.test(password) ? '#1e8e4f' : undefined }}>
            {r.test(password) ? '✓' : '○'} {r.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function ForgotPassword({ onBack, onSuccess, onFallback }) {
  const [step, setStep] = useState('email'); // email | otp | password
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [resendIn, setResendIn] = useState(0);
  const timer = useRef(null);

  useEffect(() => {
    timer.current = setInterval(() => {
      setSecondsLeft((s) => Math.max(0, s - 1));
      setResendIn((s) => Math.max(0, s - 1));
    }, 1000);
    return () => clearInterval(timer.current);
  }, []);

  const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  async function sendOtp(e) {
    if (e) e.preventDefault();
    setError(''); setDone(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/forgot-password/request', { email: email.trim() });
      setDone(r.message || 'If this email address is registered, a 6-digit OTP has been sent to it.');
      setSecondsLeft(r.expiresInSeconds || 300);
      setResendIn(r.resendAfterSeconds || 60);
      setOtp('');
      setStep('otp');
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  }

  async function verifyOtp(e) {
    e.preventDefault();
    setError(''); setDone(''); setBusy(true);
    try {
      const r = await api.post('/api/auth/forgot-password/verify', { email: email.trim(), otp: otp.trim() });
      setResetToken(r.resetToken);
      setSecondsLeft(r.expiresInSeconds || 300);
      setStep('password');
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  }

  async function resetPassword(e) {
    e.preventDefault();
    setError(''); setDone('');
    if (newPassword !== confirmPassword) { setError('The two passwords do not match.'); return; }
    setBusy(true);
    try {
      const r = await api.post('/api/auth/forgot-password/reset', {
        email: email.trim(), resetToken, newPassword, confirmPassword,
      });
      onSuccess(r.message || 'Password reset successfully — log in with your new password.');
    } catch (err) {
      setError(err.message);
      if (err.data && err.data.restart) { setStep('email'); setResetToken(''); setOtp(''); }
    } finally { setBusy(false); }
  }

  return (
    <div className="login-wrap">
      <form
        className="login-card"
        onSubmit={step === 'email' ? sendOtp : step === 'otp' ? verifyOtp : resetPassword}
      >
        <div className="logo">
          <img className="brand-logo logo-light-theme" src={ROLLSYNC_LOGO} alt="RollSync — Smart University Attendance System" /><img className="brand-logo logo-dark-theme" src={ROLLSYNC_LOGO_DARK_THEME} alt="" aria-hidden="true" />
          <div className="muted">Govt. Graduate College Samanabad Faisalabad</div>
        </div>

        {done && <div className="success">{done}</div>}
        {error && <div className="error">{error}</div>}

        {step === 'email' && (
          <>
            <h3 style={{ margin: '4px 0 2px' }}>Forgot Your Password?</h3>
            <p className="muted" style={{ marginTop: 0 }}>
              Enter your registered email address to receive a password reset OTP.
              This works for Admin, Teacher and Student accounts.
            </p>
            <label>Registered Email Address</label>
            <input
              type="email" value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder="e.g. you@example.com" autoComplete="email" required autoFocus
            />
            <button className="btn amber" style={{ width: '100%', marginTop: 14 }} disabled={busy}>
              {busy ? 'Sending…' : 'Send OTP'}
            </button>
            <p className="muted" style={{ marginTop: 12 }}>
              No access to your registered email? Contact the Admin (Super Admin / college
              office) for identity verification and assisted account recovery.
            </p>
            {onFallback && (
              <div style={{ textAlign: 'center' }}>
                <button type="button" className="btn ghost sm" onClick={onFallback}>
                  Use a staff-issued reset code instead
                </button>
              </div>
            )}
          </>
        )}

        {step === 'otp' && (
          <>
            <h3 style={{ margin: '4px 0 2px' }}>Enter OTP Code</h3>
            <p className="muted" style={{ marginTop: 0 }}>
              If <b>{email.trim()}</b> is a registered email address, a 6-digit OTP has been
              sent to it. The code works once
              {secondsLeft > 0 ? <> and expires in <b>{mmss(secondsLeft)}</b></> : <> and has now <b>expired</b> — resend a new code</>}.
            </p>
            <label>OTP Code (6 digits)</label>
            <input
              value={otp} onChange={(e) => setOtp(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
              placeholder="e.g. 482913" inputMode="numeric" autoComplete="one-time-code"
              required autoFocus style={{ letterSpacing: 6, fontSize: 20, textAlign: 'center' }}
            />
            <button className="btn amber" style={{ width: '100%', marginTop: 14 }} disabled={busy || otp.length !== 6}>
              {busy ? 'Verifying…' : 'Verify OTP'}
            </button>
            <div style={{ marginTop: 10, textAlign: 'center' }}>
              <button type="button" className="btn ghost sm" disabled={busy || resendIn > 0} onClick={() => sendOtp()}>
                {resendIn > 0 ? `Resend OTP in ${resendIn}s` : 'Resend OTP'}
              </button>{' '}
              <button
                type="button" className="btn ghost sm"
                onClick={() => { setStep('email'); setOtp(''); setError(''); setDone(''); }}
              >
                Change Email
              </button>
            </div>
          </>
        )}

        {step === 'password' && (
          <>
            <h3 style={{ margin: '4px 0 2px' }}>Create New Password</h3>
            <p className="muted" style={{ marginTop: 0 }}>
              OTP verified. Set your new password
              {secondsLeft > 0 ? <> within <b>{mmss(secondsLeft)}</b></> : ''}.
            </p>
            <label>New Password</label>
            <div className="pw-wrap">
              <input
                type={showPassword ? 'text' : 'password'} value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Choose a strong password" autoComplete="new-password" required autoFocus
              />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            <StrengthMeter password={newPassword} />
            <label>Confirm New Password</label>
            <div className="pw-wrap">
              <input
                type={showPassword ? 'text' : 'password'} value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Type it again" autoComplete="new-password" required
              />
              <EyeToggle show={showPassword} onToggle={() => setShowPassword((s) => !s)} />
            </div>
            {confirmPassword && newPassword !== confirmPassword && (
              <p className="muted" style={{ color: '#c0392b' }}>The two passwords do not match.</p>
            )}
            <button
              className="btn amber" style={{ width: '100%', marginTop: 14 }}
              disabled={busy || !RULES.every((r) => r.test(newPassword)) || newPassword !== confirmPassword}
            >
              {busy ? 'Resetting…' : 'Reset Password'}
            </button>
          </>
        )}

        <div style={{ marginTop: 12, textAlign: 'center' }}>
          <button type="button" className="btn ghost sm" onClick={onBack}>← Back to Login</button>
        </div>
      </form>
    </div>
  );
}
