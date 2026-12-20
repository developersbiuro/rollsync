import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { askPrompt } from './ui.jsx';
import QRCode from 'qrcode';
import { api } from '../api.js';
import { I, todayLocal } from './Dashboard.jsx';
import { deviceKeyPair } from '../deviceKey.js';
import { isPhoneClass } from '../device.js';
/* Rotating attendance QR shown alongside the open-lecture Check-in
   monitor (owner 2026-12-17) — lazy so the QR code stays out of the
   student chunk. */
const LectureQrPanel = lazy(() => import('./DynamicQr.jsx').then((m) => ({ default: m.LectureQrPanel })));

/* Verified Digital Attendance (frontend).
   Device-bound student check-in: this device holds an ECDSA P-256
   key pair (WebCrypto); the private key never leaves the device,
   the server stores only the public key and verifies a signature
   over a one-time challenge. The backend makes every attendance
   decision — this screen never shows Present before the server
   answers. It verifies account + registered device; it does not
   by itself prove physical classroom presence.
   Behind VERIFIED_DIGITAL_ATTENDANCE_ENABLED (default OFF): while
   off, screens show an honest notice and Dynamic QR / QR ID card
   attendance remains the active method. */

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
/* Device private key: non-extractable CryptoKey in IndexedDB
   (client/src/deviceKey.js). Legacy localStorage JWK keys are
   migrated in place — same key pair/public key, so existing
   bindings keep working; the extractable copy is then removed. */
/* WebCrypto ECDSA signatures are raw r||s; the server verifies DER. */
function rawToDer(raw) {
  const bytes = new Uint8Array(raw);
  const half = bytes.length / 2;
  const enc = (part) => {
    let p = [...part];
    while (p.length > 1 && p[0] === 0) p = p.slice(1);
    if (p[0] & 0x80) p = [0, ...p];
    return [0x02, p.length, ...p];
  };
  const body = [...enc(bytes.slice(0, half)), ...enc(bytes.slice(half))];
  return b64(new Uint8Array([0x30, body.length, ...body]).buffer);
}
async function signMessage(message) {
  const { privateKey } = await deviceKeyPair();
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(message));
  return rawToDer(sig);
}

/* Foreground location ONLY at check-in — no background tracking.
   Resolves null when denied/unavailable/invalid; the server then
   decides Pending (GPS can never verify without a valid fix).
   Client-side validation mirrors the server policy (ranges,
   finite accuracy, fix no older than 30 s) so a bad fix is caught
   here with a plain message instead of a mysterious Pending —
   but the server re-validates everything; this is UX, not trust. */
function validFix(pos) {
  if (!pos || !pos.coords) return null;
  const { latitude, longitude, accuracy } = pos.coords;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  if (!Number.isFinite(accuracy) || accuracy < 0) return null;
  const ts = Number(pos.timestamp);
  if (!Number.isFinite(ts) || Date.now() - ts > 30000 || ts - Date.now() > 60000) return null;
  return {
    latitude, longitude,
    accuracyM: Math.round(accuracy * 10) / 10,
    capturedAt: new Date(ts).toISOString(),
    /* Server refuses a desktop/laptop fix as the GPS centre —
       Wi-Fi/IP location can be kilometres wrong. */
    /* Touch + small screen counts as phone even in Chrome
       Desktop-site mode (desktop UA) — owner 2026-12-20. */
    deviceType: isPhoneClass() ? 'phone' : 'desktop',
  };
}
export function captureForegroundLocationDetailed() {
  /* G5 web location states, kept separate so the screen can say
     exactly what to fix: unsupported / denied (permission) /
     unavailable (GPS off or no signal) / timeout / approximate
     (best fix over ~500 m — usually "Approximate" permission
     instead of Precise) / ok. Best-fix acquisition: watch up to
     20 seconds, keep the most accurate fresh fix (indoor GPS
     improves over a few seconds); stops early on an excellent
     fix (<=10 m) or a usable fix (<=30 m after 8 s). Foreground
     only, never continuous tracking. Android's built-in
     permission dialog is the only prompt — no custom boxes. */
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ fix: null, state: 'unsupported', message: 'Location is not available in this browser/app — use the teacher QR or manual marking (fallback only).' });
      return;
    }
    const startedAt = Date.now();
    let best = null; let done = false; let readings = 0; let lastError = null;
    const finish = () => {
      if (done) return; done = true;
      try { navigator.geolocation.clearWatch(watchId); } catch { /* ignore */ }
      if (best) {
        best.diagnostics = { readings, durationMs: Date.now() - startedAt, bestAccuracyM: best.accuracyM };
        if (best.accuracyM > 500) {
          resolve({ fix: best, state: 'approximate', accuracyM: best.accuracyM,
            message: `Your location accuracy is about ${Math.round(best.accuracyM)} m, which looks like Approximate location. Open the app/browser site settings, set Location to Precise, then tap Check In again. This attempt stays Pending, not Absent.` });
        } else resolve({ fix: best, state: 'ok', accuracyM: best.accuracyM, message: '' });
        return;
      }
      if (lastError && lastError.code === 1) {
        resolve({ fix: null, state: 'denied', message: 'Location permission is denied. Allow Precise foreground location for RollSync in the system dialog / app settings, then tap Check In again — or use the teacher QR.' });
      } else if (lastError && lastError.code === 3) {
        resolve({ fix: null, state: 'timeout', message: 'GPS timed out before a usable fix arrived. Move near a window, wait a few seconds and tap Check In again — or use the teacher QR.' });
      } else {
        resolve({ fix: null, state: 'unavailable', message: 'GPS/Location appears OFF or unavailable. Turn Location ON, allow Precise foreground location, move near a window and tap Check In again — or use the teacher QR.' });
      }
    };
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        readings += 1;
        const fix = validFix(pos);
        if (fix && (!best || fix.accuracyM < best.accuracyM)) best = fix;
        if (best && best.accuracyM <= 10) finish();
        else if (best && best.accuracyM <= 30 && Date.now() - startedAt >= 8000) finish();
      },
      (err) => {
        lastError = err;
        /* Denied will not recover by waiting; unavailable/timeout
           may (GPS warming up), so keep watching until the cap. */
        if (err && err.code === 1 && !best) finish();
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    );
    setTimeout(finish, 20000);
  });
}
export async function captureForegroundLocation() {
  const r = await captureForegroundLocationDetailed();
  return r.fix;
}
/* G8 badge text: radius + allowance = effective radius. */
export function radiusBadge({ radiusM, allowanceM, effectiveRadiusM, maxEffectiveRadiusM } = {}) {
  const r = radiusM || 10;
  if (effectiveRadiusM != null && allowanceM != null)
    return `${r} m radius + ${allowanceM} m allowance = ${effectiveRadiusM} m effective`;
  return `${r} m radius + up to 40 m indoor allowance${maxEffectiveRadiusM ? ` (max ${maxEffectiveRadiusM} m effective)` : ''}`;
}
/* Canonical location string — must match the server verbatim
   (daCanonicalLocation in server/src/index.js). The check-in
   signature covers message + ':loc:' + SHA-256(canonical), so
   the signed challenge is bound to this exact fix. */
function canonicalLocation(location) {
  if (!location) return 'loc:v1:none';
  return `loc:v1:${Number(location.latitude).toFixed(7)}:${Number(location.longitude).toFixed(7)}:${Number(location.accuracyM).toFixed(1)}:${location.capturedAt}:${location.mock === true ? 1 : 0}`;
}
async function locationDigest(location) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalLocation(location)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function useDigitalStatus() {
  const [state, setState] = useState({ enabled: null, note: '' });
  useEffect(() => {
    let alive = true;
    api.get('/api/digital-attendance/status')
      .then((r) => { if (alive) setState({ enabled: r.digitalAttendanceEnabled === true, note: r.note || '' }); })
      .catch(() => { if (alive) setState({ enabled: false, note: '' }); });
    return () => { alive = false; };
  }, []);
  return state;
}
function DisabledNotice() {
  return (
    <div className="card">
      <h3>Verified Digital Attendance</h3>
      <p className="muted">
        GPS check-in is <b>not enabled on the server yet</b>. Attendance continues through
        <b> Dynamic QR</b> and the <b>QR ID card</b> until the owner switches it on.
      </p>
    </div>
  );
}

/* Auto-bind (owner 2026-12-17: "1 hi student 1 mobile se bind hi
   nhi ho raha"): binding used to happen ONLY if the student found
   and tapped the manual "Register This Device" button, so in
   practice no mobile was ever bound. Now the first successful
   student login inside the installed app registers THIS mobile
   automatically: key pair generated on-device, public key sent to
   the backend, becomes the Active primary device. Idempotent —
   the same key returns alreadyRegistered; a second student on the
   same mobile is refused by the server (DEVICE_BOUND_OTHER_STUDENT);
   a second mobile for the same student becomes a Pending
   replacement needing Admin/HOD approval. Returns a plain result
   object; never throws. */
export async function getDevicePublicKey() {
  const { publicSpki } = await deviceKeyPair();
  return publicSpki;
}
let bindInFlight = null;
export function ensureDeviceBound() {
  if (bindInFlight) return bindInFlight;
  bindInFlight = (async () => {
    try {
      const { publicSpki } = await deviceKeyPair();
      const signature = await signMessage(`rollsync-device-register:v1:${publicSpki}`);
      const r = await api.post('/api/digital-attendance/devices/register', {
        platform: /Android/i.test(navigator.userAgent) ? 'android' : 'web',
        label: navigator.userAgent.slice(0, 60), publicKey: publicSpki, signature,
      });
      return { ok: true, device: r.device || null, alreadyRegistered: !!r.alreadyRegistered, pendingReview: !!r.pendingReview, message: r.message || '' };
    } catch (ex) {
      return { ok: false, code: ex.code || '', message: ex.message || 'Device binding failed — check your internet connection and reopen the app.' };
    } finally {
      bindInFlight = null;
    }
  })();
  return bindInFlight;
}

/* ============================ STUDENT ============================ */
export function StudentDigitalCheckIn({ children = null, onScanQr = null, scanOpen = false } = {}) {
  const { enabled, note } = useDigitalStatus();
  const [lectures, setLectures] = useState(null);
  const [device, setDevice] = useState(undefined);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [challenges, setChallenges] = useState([]);
  const [stage, setStage] = useState('');
  const [msgKind, setMsgKind] = useState('success');

  const load = useCallback(() => {
    api.get('/api/digital-attendance/eligible')
      .then((r) => { setLectures(r.lectures || []); setDevice(r.device || null); })
      .catch((ex) => { setErr(ex.message); setLectures([]); });
    api.get('/api/digital-attendance/participation/pending')
      .then((r) => setChallenges(r.challenges || []))
      .catch(() => setChallenges([]));
  }, []);
  useEffect(() => { if (!enabled) return undefined; const t = setInterval(load, 10000); return () => clearInterval(t); }, [enabled, load]);
  useEffect(() => { if (enabled) load(); else if (enabled === false) api.get('/api/digital-attendance/status').then((r) => setDevice(r.myDevice || null)).catch(() => setDevice(null)); }, [enabled, load]);
  /* Auto-bind on first sight of this screen too (login auto-bind in
     App.jsx is primary; this covers older installs / web). */
  const [autoBindTried, setAutoBindTried] = useState(false);
  useEffect(() => {
    if (device !== null || autoBindTried) return;
    setAutoBindTried(true);
    ensureDeviceBound().then((r) => {
      if (r.ok) { setDevice(r.device); setMsg(r.pendingReview ? 'This mobile is recorded as a replacement device — Admin/HOD approval is needed before it can mark attendance.' : 'This mobile is now bound to your account for attendance.'); }
      else setErr(r.message);
    });
  }, [device, autoBindTried]);

  async function registerDevice() {
    setBusy('register'); setErr(''); setMsg('');
    try {
      const { publicSpki } = await deviceKeyPair();
      const signature = await signMessage(`rollsync-device-register:v1:${publicSpki}`);
      const r = await api.post('/api/digital-attendance/devices/register', {
        platform: /Android/i.test(navigator.userAgent) ? 'android' : 'web', label: navigator.userAgent.slice(0, 60), publicKey: publicSpki, signature,
      });
      setMsg(r.message || 'This device is now your registered attendance device.');
      if (enabled) load(); else setDevice(r.device || null);
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function reconcileAttempt(key, sessionId) {
    try {
      const r = await api.get(`/api/digital-attendance/check-in/status?idempotencyKey=${encodeURIComponent(key)}&sessionId=${encodeURIComponent(sessionId)}`);
      if (r.found) { try { localStorage.removeItem('rollsync_pending_checkin'); } catch { /* ignore */ } setMsg(r.message); load(); return true; }
      setMsg(r.message || 'No check-in reached the server — it is safe to tap Check In again.');
      return false;
    } catch { setMsg('Your check-in status is being verified. Please wait while we confirm the result. Do not submit repeatedly.'); return false; }
  }
  useEffect(() => {
    if (!enabled) return;
    try {
      const pending = JSON.parse(localStorage.getItem('rollsync_pending_checkin') || 'null');
      if (pending && pending.key && Date.now() - pending.at < 30 * 60000) reconcileAttempt(pending.key, pending.sessionId);
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  async function checkIn(lecture) {
    setBusy(lecture.sessionId); setErr(''); setMsg('');
    /* Stable idempotency key for THIS attempt: a timeout retry or
       app restart reconciles against the same key, never duplicates. */
    const idempotencyKey = `chk-${lecture.sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    try { localStorage.setItem('rollsync_pending_checkin', JSON.stringify({ key: idempotencyKey, sessionId: lecture.sessionId, at: Date.now() })); } catch { /* ignore */ }
    try {
      setStage('Checking your registered device…');
      const { publicSpki } = await deviceKeyPair();
      const ch = await api.post('/api/digital-attendance/check-in/challenge', { sessionId: lecture.sessionId, devicePublicKey: publicSpki });
      if (ch.alreadyVerified) { setMsg(`Already verified for ${ch.subject} today.`); try { localStorage.removeItem('rollsync_pending_checkin'); } catch { /* ignore */ } load(); return; }
      setStage('Getting your current location…');
      const locResult = await captureForegroundLocationDetailed();
      const location = locResult.fix;
      if (locResult.state !== 'ok') setMsg(locResult.message);
      else if (location && location.accuracyM > 150) setMsg(`Your GPS accuracy is ${Math.round(location.accuracyM)} m, too poor to verify yet (usable up to 150 m). Move near a window, wait for GPS to improve and tap Check In again, or scan the teacher QR.`);
      setStage('Verifying classroom distance…');
      const signature = await signMessage(`${ch.message}:loc:${await locationDigest(location)}`);
      setStage('Confirming attendance with the university server…');
      const { diagnostics, ...fix } = location || {};
      const r = await api.post('/api/digital-attendance/check-in', {
        challengeId: ch.challengeId, signature, location: location ? fix : null,
        diagnostics: diagnostics || null, idempotencyKey,
      });
      try { localStorage.removeItem('rollsync_pending_checkin'); } catch { /* ignore */ }
      setMsgKind(r.decision === 'Digitally Verified' ? 'success' : 'pending');
      setMsg(r.decision === 'Digitally Verified'
        ? `Attendance confirmed. You are marked ${r.attendanceStatus || 'Present'}.`
        : (r.message || `Decision: ${r.decision}`));
      load();
    } catch (ex) {
      if (ex.code === 'NETWORK_TIMEOUT' || ex.code === 'NETWORK_OFFLINE') {
        setMsg('We could not confirm your check-in because the server did not respond. Checking your attendance status before another submission is made…');
        await reconcileAttempt(idempotencyKey, lecture.sessionId);
      } else {
        try { localStorage.removeItem('rollsync_pending_checkin'); } catch { /* ignore */ }
        setErr(ex.message || 'Check-in failed — attendance is not recorded until the server confirms.');
      }
    } finally { setBusy(''); setStage(''); }
  }
  async function requestReview(lecture) {
    const reason = await askPrompt('Why should this attendance be reviewed?');
    if (!reason) return;
    setBusy(lecture.sessionId); setErr(''); setMsg('');
    try {
      const r = await api.post(`/api/digital-attendance/decisions/${lecture.decisionId}/review-request`, { reason });
      setMsg(`Review requested — decision: ${r.decision}. The Admin/HOD office will decide.`);
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function respond(challenge) {
    setBusy(challenge.challengeId); setErr(''); setMsg('');
    try {
      const signature = await signMessage(challenge.message);
      const r = await api.post('/api/digital-attendance/participation/respond', { challengeId: challenge.challengeId, signature });
      setMsg(`Confirmation received — decision: ${r.decision}.`);
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }

  if (enabled === null) return <div className="card">Loading…</div>;
  if (!enabled) return (
    <div>
      <DisabledNotice />
      <div className="card">
        <h3>Your Bound Mobile</h3>
        <p className="muted">This phone binds to your account automatically on first login. Only one student can use one mobile for attendance.</p>
        {err && <div className="error" role="alert">{err}</div>}
        {msg && <div className={msgKind === 'pending' ? 'dqr-warnings' : 'success'} role="status">{msg}</div>}
        {device ? <p className="muted"><b>{device.platform}</b> · {device.status} · key {device.keyFingerprint}</p>
          : <button type="button" className="btn" disabled={busy === 'register'} onClick={registerDevice}>{busy === 'register' ? 'Registering…' : 'Register This Device'}</button>}
      </div>
    </div>
  );
  return (
    <div>
      <div className="card">
        <h3><span className="dash-ic">{I.checkCircle(20)}</span> Check In</h3>
        {/* Owner: Check In aur QR scan front properly — dono baray
            actions sab se upar, mobile par bina scroll nazar ayen. */}
        <div className="mb-3 grid grid-cols-2 gap-3">
          {(() => {
            const first = (lectures || []).find((l) => l.checkInAvailable && device);
            return (
              <button type="button" disabled={!first || busy === first.sessionId}
                onClick={() => first && checkIn(first)}
                className="flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-xl border-0 bg-[#0f766e] px-3 py-3 text-white shadow-sm transition hover:bg-[#115e59] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600">
                <span className="flex items-center gap-2 text-lg font-extrabold leading-tight">{I.checkCircle(22)} Check In</span>
                <span className="text-xs font-medium opacity-90">{first ? first.subject : (lectures === null ? 'Loading…' : 'No lecture open')}</span>
              </button>
            );
          })()}
          <button type="button" onClick={() => onScanQr && onScanQr()}
            className="flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-xl border-2 border-[#0d233b] bg-white px-3 py-3 text-[#0d233b] shadow-sm transition hover:bg-slate-50">
            <span className="flex items-center gap-2 text-lg font-extrabold leading-tight">{I.qr(22)} {scanOpen ? 'Hide Scanner' : 'Scan QR'}</span>
            <span className="text-xs font-medium text-slate-500">Scan the teacher's QR</span>
          </button>
        </div>
        {children}
        {err && <div className="error" role="alert">{err}</div>}
        {msg && <div className={msgKind === 'pending' ? 'dqr-warnings' : 'success'} role="status">{msg}</div>}
        {device === null && (
          <div>
            <p className="muted">Binding this mobile to your account… Only one primary device is active at a time.</p>
            <button type="button" className="btn" disabled={busy === 'register'} onClick={registerDevice}>
              {busy === 'register' ? 'Registering…' : 'Register This Device'}
            </button>
          </div>
        )}
        <h4 style={{ marginTop: 12 }}>Open Lectures</h4>
        {lectures === null && <p className="muted">Loading open lectures…</p>}
        {lectures && lectures.length === 0 && <p className="muted">No lecture is open right now. When your teacher starts the lecture, it will appear here.</p>}
        {(lectures || []).map((l) => (
          <div className="roster-item" key={l.sessionId}>
            <div>
              <b>{l.subject}</b><br />
              <span className="muted">{[l.date, l.teacherName, l.startTime, l.room ? `Room ${l.room}` : ''].filter(Boolean).join(' · ')}</span>
              <br /><span className="muted">{l.geofenceConfigured
                ? `Lecture location ready (${l.centreSourceLabel || l.centreSource}, ${radiusBadge(l)}${l.centreAccuracyM != null ? `, centre accuracy ${l.centreAccuracyM} m` : ''}) — tap Check In.`
                : 'Waiting for your teacher to set the class location. You can scan the QR on the teacher\'s screen instead, or tap Request Review.'}</span>
              {l.maxAttempts ? <><br /><span className="muted">GPS attempts used: {l.attempts || 0} of {l.maxAttempts}</span></> : null}
              {l.decision && <><br /><span className={`chip ${l.decision === 'Digitally Verified' ? 'present' : l.decision === 'Outside Geofence' ? 'absent' : 'leave'}`}>{l.decision}{l.attendanceStatus ? ` · ${l.attendanceStatus}` : ''}</span></>}
              {l.decisionReason && l.geofenceConfigured && <><br /><span className="muted">{l.decisionReason}</span></>}
            </div>
            {l.decisionId && ['Pending', 'Outside Geofence', 'Exception Under Review'].includes(l.decision) && (
              <button type="button" className="btn secondary" disabled={busy === l.sessionId} onClick={() => requestReview(l)}>Request Review</button>
            )}
            {l.checkInAvailable && device && (
              <button type="button" className="btn small" disabled={busy === l.sessionId} onClick={() => checkIn(l)}>
                {busy === l.sessionId ? (stage || 'Verifying…') : 'Check In'}
              </button>
            )}
          </div>
        ))}
      </div>
      {challenges.length > 0 && (
        <div className="card">
          <h3>Additional Confirmation Required</h3>
          {challenges.map((c) => (
            <div className="roster-item" key={c.challengeId}>
              <div>Confirm your attendance for the current lecture before {new Date(c.expiresAt).toLocaleTimeString()}.</div>
              <button type="button" className="btn" disabled={busy === c.challengeId} onClick={() => respond(c)}>
                {busy === c.challengeId ? 'Confirming…' : 'Confirm Attendance'}
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="card">
        <details>
          <summary style={{ cursor: 'pointer', fontWeight: 700 }}>Get Help</summary>
          <p className="muted">Attendance does not mark itself. Inside the classroom, tap <b>Check In</b> for the open lecture. Your location is read only for that tap — there is no background tracking — and the server checks that you are within the lecture radius of your teacher's location before recording Present/Late.</p>
          <p className="muted"><b>Location not detected?</b> Turn GPS/Location ON, allow precise foreground location for RollSync, step near a window or closer to your teacher, wait a few seconds and tap Check In again. A Pending result is not Absent, and retrying will not create duplicate attendance. If it still stays Pending, use Request Review or the Dynamic QR fallback above.</p>
          <h4>Registered Device</h4>
          {device === undefined && <p className="muted">Loading device status…</p>}
          {device === null && <p className="muted">This mobile is being bound to your account. Only one primary device is active at a time.</p>}
          {device && (
            <p className="muted">
              <b>{device.platform}</b> · {device.status} · key {device.keyFingerprint}
              {device.lastAuthenticatedAt ? ` · last used ${new Date(device.lastAuthenticatedAt).toLocaleString()}` : ''}
              <br />Lost this device? Ask the Admin/HOD office — a replacement needs review before it can mark attendance.
            </p>
          )}
        </details>
      </div>
    </div>
  );
}


/* Phone-assisted centre: laptop shows code+QR, teacher phone
   (same account) sets the centre. Code is 2-minute, one-time. */
export function CentrePairingPanel({ session, onDone, autoStart = false }) {
  const [pairing, setPairing] = useState(null);
  const [qrImg, setQrImg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!pairing) return undefined;
    const tick = () => setLeft(Math.max(0, Math.round((Date.parse(pairing.expiresAt) - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [pairing]);
  async function create() {
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/api/digital-attendance/sessions/${session.id}/centre-pairing`, {});
      setPairing(r);
      try { setQrImg(await QRCode.toDataURL(r.qrPayload, { width: 280, margin: 2 })); } catch { setQrImg(''); }
      if (onDone) onDone();
    } catch (ex) { setErr(ex.message); } finally { setBusy(false); }
  }
  useEffect(() => { if (autoStart && session && session.centreStatus !== 'ready' && !pairing && !busy) create(); }, [autoStart, session && session.id]); // eslint-disable-line react-hooks/exhaustive-deps
  /* Laptop live status: poll until the phone sets the centre. */
  useEffect(() => {
    if (!pairing || !session) return undefined;
    const t = setInterval(async () => {
      try {
        const r = await api.get(`/api/digital-attendance/sessions/${session.id}/status`);
        if (r.session && r.session.centreStatus === 'ready') { clearInterval(t); if (onDone) onDone(); }
      } catch { /* keep polling */ }
    }, 4000);
    return () => clearInterval(t);
  }, [pairing && pairing.pairingId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!session || session.centreStatus === 'ready') return null;
  return (
    <div className="dqr-warnings" role="alert" style={{ display: 'block' }}>
      <b>{session.teacherCentreWarning || 'Location is not usable. Set it from your phone, or students will wait for confirmation.'}</b>
      <div style={{ marginTop: 8 }}>
        <button type="button" className="btn" disabled={busy} onClick={create}>
          {busy ? 'Sending…' : pairing ? 'Send Again to My Phone' : 'Send to My Phone'}
        </button>
      </div>
      {err && <div className="error" role="alert">{err} <button type="button" className="btn small" onClick={create}>Retry</button></div>}
      {pairing && (
        <div style={{ marginTop: 10, textAlign: 'center' }}>
          <p className="muted"><b>Sent to your RollSync Teacher app</b> — open the app on your phone and tap <b>Set Location from This Phone</b>. No code to type. WhatsApp / QR fallback below.</p>
          <div style={{ fontSize: 40, fontWeight: 800, letterSpacing: 8 }}>{pairing.code}</div>
          {qrImg && <img src={qrImg} alt="Pairing QR code — scan with your phone" style={{ width: 220, maxWidth: '70vw' }} />}
          <p className="muted">{left > 0 ? `Link works for ${Math.floor(left/60)}:${String(left%60).padStart(2,'0')}. This screen updates itself when your phone sets the location.` : 'Link expired — tap Create New Code below.'}</p>
          {left > 0 && (() => { const link = `${window.location.origin}/teacher?setLocation=${pairing.code}`; const text = `RollSync: set my lecture location from this phone (login as the same teacher, link expires in 10 minutes): ${link}`; return (
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap', marginTop: 8 }}>
              <a className="btn" style={{ background: '#128c4a', borderColor: '#128c4a', textDecoration: 'none', fontSize: 18, fontWeight: 800, padding: '14px 26px', minHeight: 52 }} target="_blank" rel="noreferrer" href={`https://wa.me/?text=${encodeURIComponent(text)}`}>Send Link on WhatsApp</a>
              <a className="btn secondary" style={{ textDecoration: 'none' }} href={`mailto:?subject=${encodeURIComponent('RollSync — set lecture location')}&body=${encodeURIComponent(text)}`}>Send by Email</a>
              <button type="button" className="btn secondary" onClick={async () => { try { await navigator.clipboard.writeText(link); setCopied(true); } catch { setCopied(false); } }}>{copied ? 'Link Copied' : 'Copy Link'}</button>
            </div>); })()}
        </div>
      )}
    </div>
  );
}

export function SetLectureLocation({ lectureName = '', onDone = null } = {}) {
  const [code, setCode] = useState(() => {
    try {
      const q = new URLSearchParams(window.location.search).get('setLocation')
        || new URLSearchParams((window.location.hash.split('?')[1] || '')).get('setLocation');
      if (q && /^\d{6}$/.test(q)) { sessionStorage.setItem('rollsync-set-location-code', q); return q; }
      return sessionStorage.getItem('rollsync-set-location-code') || '';
    } catch { return ''; }
  });
  const [qrPayload, setQrPayload] = useState('');
  const [fix, setFix] = useState(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [camOn, setCamOn] = useState(false);
  const [pending, setPending] = useState(null);
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try { const r = await api.get('/api/digital-attendance/centre-pairing/pending'); if (!stop) setPending(r.pending || null); } catch { /* ignore */ }
    };
    load(); const t = setInterval(load, 5000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const stopCamera = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    streamRef.current = null; setCamOn(false);
  }, []);
  useEffect(() => stopCamera, [stopCamera]);
  async function scan() {
    setErr(''); setMsg('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErr('Camera scanning is not supported here — enter the 6-digit code instead.'); return;
    }
    try {
      const jsQR = (await import('jsqr')).default;
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      streamRef.current = stream; setCamOn(true);
      requestAnimationFrame(() => {
        const v = videoRef.current; if (!v) return;
        v.srcObject = stream; v.play().catch(() => {});
        const canvas = document.createElement('canvas');
        const tick = () => {
          if (!streamRef.current) return;
          if (v.readyState === v.HAVE_ENOUGH_DATA) {
            const scale = Math.min(1, 720 / (v.videoWidth || 720));
            canvas.width = Math.round((v.videoWidth || 720) * scale);
            canvas.height = Math.round((v.videoHeight || 540) * scale);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const found = jsQR(img.data, img.width, img.height);
            if (found && /^rollsync-centre:v1:/.test(found.data || '')) {
              setQrPayload(found.data);
              const m = /:(\d{6})$/.exec(found.data); if (m) setCode(m[1]);
              setMsg('Code received — reading your location…'); setTimeout(() => readLocation(true), 300);
              stopCamera(); return;
            }
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        tick();
      });
    } catch { setErr('Camera could not be started — allow camera access, or enter the 6-digit code instead.'); }
  }
  const autoTriedRef = useRef(false);
  async function submitFix(f, codeOverride) {
    setBusy('confirm'); setErr('');
    try {
      const { diagnostics, ...location } = f;
      const r = await api.post('/api/digital-attendance/centre-pairing/redeem',
        pending && !codeOverride && code.length !== 6
          ? { pairingId: pending.pairingId, location }
          : { code: (codeOverride || code).trim(), qrPayload: qrPayload || undefined, location });
      setMsg('Location set — students can now tap Check In.');
      if (onDone) setTimeout(onDone, 1600);
      setCode(''); setQrPayload(''); setFix(null); try { sessionStorage.removeItem('rollsync-set-location-code'); } catch { /* ignore */ }
      return true;
    } catch (ex) { setMsg(''); setErr(`${ex.message} Tap the button below to retry.`); return false; }
    finally { setBusy(''); }
  }
  async function readLocation(auto = false) {
    setBusy('loc'); setErr(''); if (!auto) setMsg('');
    const r = await captureForegroundLocationDetailed();
    setBusy('');
    if (!r.fix) { setErr(`${r.message} Turn Location ON and tap Retry.`); return null; }
    setFix(r.fix);
    if (r.fix.accuracyM <= 50 && code.length === 6) { await submitFix(r.fix); return r.fix; }
    setMsg(r.state === 'approximate' || r.fix.accuracyM > 150
      ? `Accuracy about ${Math.round(r.fix.accuracyM)} m — Choose Precise location, then tap Retry.`
      : `Phone location read — accuracy ${r.fix.accuracyM} m. Tap Confirm.`);
    return r.fix;
  }
  async function confirm() {
    if (code.length !== 6 && !pending) { setErr('This link looks old — on the laptop, tap Send to My Phone again.'); return; }
    const f = fix || await readLocation();
    if (f) await submitFix(f);
  }
  /* One tap: best-fix read, then auto-submit (accuracy up to the
     practical 150 m indoor limit; poorer stays retryable). */
  async function oneTap() {
    setBusy('loc'); setErr(''); setMsg('Reading your location… tap Allow if asked.');
    const r = await captureForegroundLocationDetailed();
    setBusy('');
    if (!r.fix) { setMsg(''); setErr(`${r.message} Turn Location ON and tap again.`); return; }
    setFix(r.fix);
    if (r.fix.accuracyM > 150) { setMsg(''); setErr(`Accuracy about ${Math.round(r.fix.accuracyM)} m — too poor. Move near a window, choose Precise location, then tap again.`); return; }
    await submitFix(r.fix);
  }
  /* Owner: link khulte hi location khud read, achi accuracy par
     khud confirm — permission ke ilawa koi tap nahi. */
  useEffect(() => {
    if (code.length === 6 && !autoTriedRef.current) { autoTriedRef.current = true; setMsg('Reading your location… tap Allow if asked.'); readLocation(true); }
  }, [code]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="card" style={{ border: '1px solid #d97706', background: '#fffbeb' }}>
      <h3>Set lecture location</h3>
      <p className="muted">{lectureName
        ? <>Your open <b>{lectureName}</b> lecture still needs its class location. </>
        : null}If you opened it on a laptop, scan the laptop QR code or enter its 6-digit code, then allow location on this phone. Only the lecture teacher (or Admin/HOD) can set it.</p>
      {err && <div className="error" role="alert">{err}</div>}
      {msg && <div className="success" role="status">{msg}</div>}
      <details style={{ maxWidth: 320 }}>
        <summary className="muted">Type the code yourself</summary>
        <label>6-digit code from the laptop</label>
        <input inputMode="numeric" maxLength={6} value={code}
          onChange={(e) => { setCode(e.target.value.replace(/\D/g, '')); setQrPayload(''); }}
          placeholder="123456" style={{ fontSize: 22, letterSpacing: 6 }} />
      </details>
      {camOn && <video ref={videoRef} muted playsInline autoPlay style={{ width: '100%', maxWidth: 420, marginTop: 10 }} />}
      {pending && (
        <button type="button" className="btn" style={{ width: '100%', fontWeight: 800, fontSize: 17, minHeight: 54, marginTop: 12 }}
          disabled={busy === 'confirm' || busy === 'loc'} onClick={oneTap}>
          {busy === 'loc' ? 'Reading location…' : busy === 'confirm' ? 'Setting…' : `Set Location from This Phone${pending.subject ? ` — ${pending.subject}` : ''}`}
        </button>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 12 }}>
        <button type="button" className="btn secondary" onClick={camOn ? stopCamera : scan}>{camOn ? 'Stop Camera' : 'Scan QR Code'}</button>
        {code.length === 6 && (
          <button type="button" className="btn" style={{ fontWeight: 800, minHeight: 44 }} disabled={busy === 'confirm' || busy === 'loc'} onClick={confirm}>
            {busy === 'loc' ? 'Reading location…' : busy === 'confirm' ? 'Setting…' : err ? 'Retry — Set Location' : 'Confirm — Set Location'}
          </button>
        )}
      </div>
      {fix && <p className="muted">Accuracy: <b>{fix.accuracyM} m</b>{fix.accuracyM > 150 ? ' — too poor to use (over 150 m). Move near a window and read again.' : ''}</p>}
    </div>
  );
}

/* ============================ TEACHER ============================ */
export function TeacherDigitalAttendance() {
  const { enabled } = useDigitalStatus();
  const [lectures, setLectures] = useState(null);
  const [session, setSession] = useState(null);
  const [counts, setCounts] = useState(null);
  const [decisions, setDecisions] = useState([]);
  const [roster, setRoster] = useState([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [rooms, setRooms] = useState([]);
  const [classroomId, setClassroomId] = useState('');
  const [radiusM, setRadiusM] = useState(10);
  const [qrFor, setQrFor] = useState(null);

  const loadLectures = useCallback(() => {
    const today = todayLocal();
    /* Today's lectures PLUS any lecture the teacher has Open on
       another date (future/makeup) — Open = live now (owner rule). */
    Promise.all([
      api.get(`/api/lectures/mine?date=${today}`),
      api.get('/api/lectures/mine?status=Open'),
    ]).then(([a, b]) => {
      const byId = new Map();
      [...(a.lectures || []), ...(b.lectures || [])].forEach((l) => byId.set(l.id, l));
      setLectures([...byId.values()].filter((l) => !l.date || l.date === today || l.status === 'Open')
        .sort((x, y) => String(x.date || '').localeCompare(String(y.date || ''))
          || String(x.startTime || '').localeCompare(String(y.startTime || ''))));
    }).catch((ex) => { setErr(ex.message); setLectures([]); });
  }, []);
  useEffect(() => { if (enabled) loadLectures(); }, [enabled, loadLectures]);
  useEffect(() => {
    if (!enabled) return;
    api.get('/api/academic').then((r) => setRooms((r.rooms || []).filter((x) => x.active !== false))).catch(() => setRooms([]));
  }, [enabled]);

  const refresh = useCallback((id) => {
    api.get(`/api/digital-attendance/sessions/${id}/status`)
      .then((r) => { setSession(r.session); setCounts(r.counts); setDecisions(r.decisions || []); setRoster(r.roster || []); })
      .catch((ex) => setErr(ex.message));
  }, []);
  useEffect(() => {
    if (!session || session.status !== 'Open') return undefined;
    const t = setInterval(() => refresh(session.id), 5000);
    return () => clearInterval(t);
  }, [session, refresh]);

  const [msg, setMsg] = useState('');
  async function start(lecture) {
    setBusy(lecture.id); setErr(''); setMsg('');
    try {
      /* The 10 m radius is created from the teacher's foreground
         location at lecture start — permission is asked here, in
         the classroom, never in the background. */
      const locResult = await captureForegroundLocationDetailed();
      const teacherLocation = locResult.fix;
      if (!teacherLocation) setMsg(`${locResult.message} The lecture still opens in fallback-only mode (Dynamic QR / manual marking, GPS centre Pending).`);
      const r = await api.post('/api/digital-attendance/sessions', {
        lectureId: lecture.id, teacherLocation, radiusM,
        ...(classroomId ? { roomId: classroomId } : {}),
      });
      setSession(r.session); setCounts(r.counts); refresh(r.session.id);
      if (r.warning) setMsg(r.warning);
      else if (teacherLocation) setMsg(`Lecture location set (centre accuracy ${teacherLocation.accuracyM} m${teacherLocation.accuracyM > 30 ? ' — over 30 m, usable up to 150 m but boundary check-ins may stay Pending' : ''}) — students notified to tap Check In within the ${radiusM} m radius plus capped indoor allowance.`);
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function updateCentre() {
    setBusy('centre'); setErr(''); setMsg('');
    try {
      const locResult = await captureForegroundLocationDetailed();
      const teacherLocation = locResult.fix;
      if (!teacherLocation) { setErr(`${locResult.message} Any last good centre is preserved; otherwise QR/manual fallback applies.`); return; }
      const r = await api.post(`/api/digital-attendance/sessions/${session.id}/centre`, { teacherLocation, radiusM });
      setSession(r.session); setMsg([r.message, r.warning].filter(Boolean).join(' ')); refresh(session.id);
    } catch (ex) { setErr(ex.message); refresh(session.id); } finally { setBusy(''); }
  }
  async function close() {
    setBusy('close'); setErr('');
    try {
      const r = await api.post(`/api/digital-attendance/sessions/${session.id}/close`, {});
      setSession(r.session); setCounts(r.counts); refresh(r.session.id);
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }

  if (enabled === null) return <div className="card">Loading…</div>;
  if (!enabled) return <DisabledNotice />;
  return (
    <div>
    <div className="card">
      <h3><span className="dash-ic">{I.checkCircle(20)}</span> Verified Digital Attendance</h3>
      <p className="muted">Opening/starting your lecture creates the GPS session automatically and notifies students. The <b>radius is created from your location</b> — allow foreground location permission in the classroom/hall. Students tap Check In on their registered device and the server verifies each tap; no manual verification per student. A configured classroom centre is fallback only.</p>
      <div style={{ maxWidth: 360, marginBottom: 10 }}><label>Attendance radius (from your location)</label>
        <select value={radiusM} onChange={(e) => setRadiusM(Number(e.target.value))}>
          <option value={10}>10 m — Classroom (default)</option>
          <option value={20}>20 m — Large room</option>
          <option value={30}>30 m — Hall (about 100–150 students)</option>
          <option value={50}>50 m — Big hall (about 200 students)</option>
        </select>
        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Stand near the centre of the hall for the best result. You can change the radius and refresh your location while the lecture is open; every change is recorded.</div></div>
      <div style={{ maxWidth: 360, marginBottom: 10 }}><label>Fallback classroom (only if your location is unavailable)</label>
        <select value={classroomId} onChange={(e) => setClassroomId(e.target.value)}>
          <option value="">Use the lecture&apos;s scheduled room</option>
          {rooms.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.id})</option>)}
        </select></div>
      {err && <div className="error" role="alert">{err}</div>}
      {msg && <div className="success" role="status">{msg}</div>}
      {!session && (
        <div>
          <h4>Today&apos;s Lectures</h4>
          {lectures === null && <p className="muted">Loading…</p>}
          {lectures && lectures.length === 0 && <p className="muted">No lectures assigned to you today.</p>}
          {(lectures || []).map((l) => (
            <div key={l.id}>
              <div className="roster-item">
                <div><b>{l.subject}</b><br /><span className="muted">{[l.department, l.session, l.shift, l.date, l.startTime, l.status].filter(Boolean).join(' · ')}</span></div>
                <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="btn" disabled={busy === l.id || l.status !== 'Open'} onClick={() => start(l)}>
                    {busy === l.id ? 'Starting…' : l.status === 'Open' ? 'Start Attendance' : 'Open Lecture First'}
                  </button>
                  {l.status === 'Open' && <button type="button" className="btn secondary" onClick={() => setQrFor(qrFor === l.id ? null : l.id)}>{qrFor === l.id ? 'Hide QR' : 'Generate QR'}</button>}
                </span>
              </div>
              {l.status === 'Open' && qrFor === l.id && (
                <Suspense fallback={<p className="muted">Generating QR code…</p>}>
                  <LectureQrPanel lectureId={l.id} />
                </Suspense>
              )}
            </div>
          ))}
        </div>
      )}
      {session && (
        <div>
          <h4>{session.subject} — {session.status}</h4>
          <p><span className={`chip ${session.centreStatus === 'ready' ? 'present' : 'leave'}`}>{session.gpsCentreChip || (session.centreStatus === 'ready' ? 'GPS centre: OK' : 'GPS centre: not set')}</span></p>
          {session.status === 'Open' && <CentrePairingPanel session={session} onDone={() => refresh(session.id)} />}
          <p className="muted">{session.centreStatus === 'ready'
            ? `Lecture location ready — ${radiusBadge(session)} from ${session.centreSourceLabel || 'opener location'}${session.centreAccuracyM != null ? ` (centre accuracy ${session.centreAccuracyM} m)` : ''}. Students tap Check In.${session.centreAccuracyWarning ? ` ${session.centreAccuracyWarning}` : ''}${session.wrongPlaceFlag && session.wrongPlaceFlag.flagged ? ` Wrong-place flag: ${session.wrongPlaceFlag.note}` : ''}`
            : `Fallback only — Dynamic QR / manual marking. GPS centre Pending — ${session.centreReason || 'student GPS check-ins will stay Pending until you (or an Admin/HOD in the room) update the lecture location.'}`}</p>
          {session.status === 'Open' && session.lectureId && (
            <Suspense fallback={<p className="muted">Generating QR code…</p>}>
              <LectureQrPanel lectureId={session.lectureId} />
            </Suspense>
          )}
          {session.status === 'Open' && (
            <button type="button" className="btn secondary" disabled={busy === 'centre'} onClick={updateCentre} style={{ marginBottom: 10 }}>
              {busy === 'centre' ? 'Reading location…' : 'Retry / Update Lecture Location'}
            </button>
          )}
          {counts && (
            <p className="muted">
              Expected: <b>{counts.expected ?? '—'}</b> · Digitally Verified: <b>{counts['Digitally Verified'] || 0}</b> ·
              Pending: <b>{counts.Pending || 0}</b> · Outside Geofence: <b>{counts['Outside Geofence'] || 0}</b> ·
              No Check-in: <b>{counts['No Check-in'] || 0}</b> · Rejected: <b>{counts.Rejected || 0}</b> ·
              Under Review: <b>{counts['Exception Under Review'] || counts['Under Review'] || 0}</b>
            </p>
          )}
          {roster.length === 0 && decisions.length === 0 && <p className="muted">No check-ins yet.</p>}
          {(roster.length ? roster : decisions).map((d) => (
            <div className="roster-item" key={d.id}>
              <div><b>{d.studentName}</b> <span className="muted">{d.collegeRoll}</span></div>
              <span className="chip present">{d.status}{d.attendanceStatus ? ` · ${d.attendanceStatus}` : ''}</span>
            </div>
          ))}
          {session.status === 'Open' && (
            <button type="button" className="btn" disabled={busy === 'close'} onClick={close}>
              {busy === 'close' ? 'Closing…' : 'Close Attendance'}
            </button>
          )}
        </div>
      )}
    </div>
    <SetLectureLocation />
    <PendingReviewList />
    </div>
  );
}

/* Phase2 G6: Pending review list — teacher (own lectures) and
   Admin/HOD (all) confirm Present/Late per student or in bulk,
   with a reason. Manual confirm is never labelled GPS-verified;
   Leave and Digitally Verified are preserved by the server. */
export function PendingReviewList() {
  const [rows, setRows] = useState(null);
  const [selected, setSelected] = useState({});
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(() => {
    api.get('/api/digital-attendance/pending-reviews')
      .then((r) => setRows(r.pendingReviews || []))
      .catch((ex) => { setErr(ex.message); setRows([]); });
  }, []);
  useEffect(() => { load(); }, [load]);
  async function confirmOne(row, status) {
    const reason = await askPrompt(`Confirm ${row.studentName} (${row.collegeRoll}) as ${status} for ${row.subject}?\nReason (required, audit log):`, 'Student was present in class; GPS stayed Pending.');
    if (!reason || !reason.trim()) return;
    setBusy(row.id); setErr(''); setMsg('');
    try {
      await api.post(`/api/digital-attendance/decisions/${row.id}/confirm`, { status, reason: reason.trim() });
      setMsg(`${row.studentName} confirmed ${status}.`); load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function confirmBulk(status) {
    const ids = Object.keys(selected).filter((id) => selected[id]);
    if (!ids.length) { setErr('Select at least one Pending student first.'); return; }
    const reason = await askPrompt(`Confirm ${ids.length} selected student(s) as ${status}?\nReason (required, audit log):`, 'Students were present in class; GPS stayed Pending.');
    if (!reason || !reason.trim()) return;
    setBusy('bulk'); setErr(''); setMsg('');
    try {
      const r = await api.post('/api/digital-attendance/pending-reviews/bulk-confirm', { decisionIds: ids, status, reason: reason.trim() });
      setMsg(`Bulk confirm: ${r.confirmed} confirmed ${status}${r.failed ? `, ${r.failed} not confirmed (see list — Leave/Verified are preserved)` : ''}.`);
      setSelected({}); load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  return (
    <div className="card">
      <h3>Pending GPS Review{rows && rows.length ? ` (${rows.length})` : ''}</h3>
      <p className="muted">Pending / Outside / Under Review check-ins. Confirming records Present/Late manually with a reason — it is <b>not</b> labelled GPS-verified. Approved Leave and Digitally Verified records are never overwritten. Outside GPS is uncertain indoors, not proof of absence.</p>
      {err && <div className="error" role="alert">{err}</div>}
      {msg && <div className="success" role="status">{msg}</div>}
      {rows === null && <p className="muted">Loading…</p>}
      {rows && rows.length === 0 && <p className="muted">No Pending GPS decisions to review.</p>}
      {rows && rows.length > 0 && (
        <p>
          <button type="button" className="btn" disabled={busy === 'bulk'} onClick={() => confirmBulk('Present')}>Confirm Selected Present</button>{' '}
          <button type="button" className="btn secondary" disabled={busy === 'bulk'} onClick={() => confirmBulk('Late')}>Confirm Selected Late</button>{' '}
          <button type="button" className="btn secondary" onClick={load}>Refresh</button>
        </p>
      )}
      {(rows || []).map((r) => (
        <div className="roster-item" key={r.id}>
          <div>
            <label style={{ display: 'inline' }}>
              <input type="checkbox" checked={!!selected[r.id]} onChange={(e) => setSelected((x) => ({ ...x, [r.id]: e.target.checked }))} />{' '}
              <b>{r.studentName}</b>
            </label>{' '}
            <span className="muted">{r.collegeRoll} · {r.subject} · {r.date} · {r.status} · attempts {r.attempts || 0}/5</span>
            {r.geofence && <><br /><span className="muted">GPS: {r.geofence.result}{r.geofence.distanceM != null ? `, ${r.geofence.distanceM} m` : ''}{r.geofence.accuracyM != null ? `, accuracy ${r.geofence.accuracyM} m` : ''} · {radiusBadge(r.geofence)}{r.geofence.reason ? ` — ${r.geofence.reason}` : ''}</span></>}
            {r.reviewRequest && r.reviewRequest.status === 'Pending' && <><br /><span className="muted">Student review request: {r.reviewRequest.reason}</span></>}
          </div>
          <span>
            <button type="button" className="btn" disabled={busy === r.id} onClick={() => confirmOne(r, 'Present')}>Confirm Present</button>{' '}
            <button type="button" className="btn secondary" disabled={busy === r.id} onClick={() => confirmOne(r, 'Late')}>Confirm Late</button>
          </span>
        </div>
      ))}
    </div>
  );
}

/* ============================ ADMIN / HOD ============================ */
export function AdminDigitalDevices() {
  const { enabled } = useDigitalStatus();
  const [data, setData] = useState(null);
  const [geofences, setGeofences] = useState([]);
  const [unconfigured, setUnconfigured] = useState([]);
  const [monitoring, setMonitoring] = useState(null);
  const [reviewRequests, setReviewRequests] = useState([]);
  const [geoForm, setGeoForm] = useState({ name: '', building: '', buildingId: '', floor: '', roomId: '', roomNumber: '', latitude: '', longitude: '', accuracyM: '', radiusM: '10', policy: 'required', source: 'manual-map-pin' });
  const [rooms, setRooms] = useState([]);
  const [wrongPlaceFlag, setWrongPlaceFlag] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(() => {
    api.get('/api/digital-attendance/status')
      .then((r) => setWrongPlaceFlag(!!(r.settings && r.settings.wrongPlaceFlagEnabled)))
      .catch(() => {});
    api.get('/api/digital-attendance/devices')
      .then(setData)
      .catch((ex) => setErr(ex.message));
    api.get('/api/digital-attendance/geofences')
      .then((r) => { setGeofences(r.geofences || []); setUnconfigured(r.unconfiguredClassrooms || []); setMonitoring(r.monitoring || null); })
      .catch(() => setGeofences([]));
    api.get('/api/digital-attendance/review-requests')
      .then((r) => setReviewRequests(r.reviewRequests || []))
      .catch(() => setReviewRequests([]));
    api.get('/api/academic')
      .then((r) => setRooms((r.rooms || []).filter((x) => x.active !== false)))
      .catch(() => setRooms([]));
  }, []);
  useEffect(() => { if (enabled !== null) load(); }, [enabled, load]);

  async function review(id, action) {
    setBusy(id); setErr('');
    try { await api.post(`/api/digital-attendance/recovery/${id}/${action}`, {}); load(); }
    catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function replacementDevice(id, action) {
    setBusy(id); setErr('');
    try { await api.post(`/api/digital-attendance/devices/${id}/replacement/${action}`, {}); load(); }
    catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function deviceAction(id, action) {
    setBusy(id); setErr('');
    try { await api.post(`/api/digital-attendance/devices/${id}/${action}`, {}); load(); }
    catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function revoke(id) {
    setBusy(id); setErr('');
    try { await api.post(`/api/digital-attendance/devices/${id}/revoke`, { reason: 'Revoked by Admin/HOD' }); load(); }
    catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }

  async function addGeofence(e) {
    e.preventDefault(); setBusy('geofence'); setErr('');
    try {
      await api.post('/api/digital-attendance/geofences', {
        ...geoForm, latitude: Number(geoForm.latitude), longitude: Number(geoForm.longitude),
        radiusM: geoForm.radiusM === '' ? 10 : Number(geoForm.radiusM),
      });
      setGeoForm({ name: '', building: '', buildingId: '', floor: '', roomId: '', roomNumber: '', latitude: '', longitude: '', accuracyM: '', radiusM: '10', policy: 'required', source: 'manual-map-pin' });
      load();
    } catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function decideReview(id, action) {
    setBusy(id); setErr('');
    try { await api.post(`/api/digital-attendance/decisions/${id}/review-request/${action}`, {}); load(); }
    catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  async function toggleGeofence(g) {
    setBusy(g.id); setErr('');
    try { await api.post(`/api/digital-attendance/geofences/${g.id}/${g.status === 'Active' ? 'deactivate' : 'activate'}`, {}); load(); }
    catch (ex) { setErr(ex.message); } finally { setBusy(''); }
  }
  if (enabled === null) return <div className="card">Loading…</div>;
  const pending = (data && data.recoveryRequests || []).filter((r) => r.status === 'Pending');
  const pendingDevices = (data && data.devices || []).filter((d) => d.status === 'Pending' && !pending.some((r) => r.newDeviceId === d.id));
  return (
    <div>
      {!enabled && <DisabledNotice />}
      <div className="card">
        <h3><span className="dash-ic">{I.key(20)}</span> Student Devices — Verified Digital Attendance</h3>
        {err && <div className="error" role="alert">{err}</div>}
        {!data && !err && <p className="muted">Loading…</p>}
        {data && (
          <p className="muted">
            Active: <b>{data.counts.Active || 0}</b> · Pending: <b>{data.counts.Pending || 0}</b> ·
            Limited Trust: <b>{data.counts['Limited Trust'] || 0}</b> · Revoked: <b>{data.counts.Revoked || 0}</b> ·
            Suspended: <b>{data.counts.Suspended || 0}</b>
            <br />Decisions — Digitally Verified: <b>{data.decisions['Digitally Verified'] || 0}</b> ·
            Pending: <b>{data.decisions.Pending || 0}</b> · Rejected: <b>{data.decisions.Rejected || 0}</b>
          </p>
        )}
      </div>
      {data && (
        <div className="card">
          <h3>Device Replacement Requests{pending.length + pendingDevices.length > 0 ? ` (${pending.length + pendingDevices.length} pending)` : ''}</h3>
          {pending.length === 0 && pendingDevices.length === 0 && (
            <p className="muted">No pending replacement request. When a student logs in on a new mobile while his old mobile is still bound, the new mobile appears here as Pending — Approve makes it the active device and revokes the old one; Reject keeps the old device.</p>
          )}
          {pending.map((r) => (
            <div className="roster-item" key={r.id}>
              <div><b>{r.studentName}</b> <span className="muted">{r.collegeRoll} · {r.reason}</span><br />
                <span className="muted">Old device: {r.oldDevice ? `${r.oldDevice.platform} · ${r.oldDevice.status} · key ${r.oldDevice.keyFingerprint}` : 'none'} → New device: {r.newDevice ? `${r.newDevice.platform} · Pending · key ${r.newDevice.keyFingerprint}` : r.newDeviceId}</span></div>
              <span>
                <button type="button" className="btn" disabled={busy === r.id} onClick={() => review(r.id, 'approve')}>Approve Replacement</button>{' '}
                <button type="button" className="btn secondary" disabled={busy === r.id} onClick={() => review(r.id, 'reject')}>Reject</button>
              </span>
            </div>
          ))}
          {pendingDevices.map((d) => (
            <div className="roster-item" key={d.id}>
              <div><b>{d.studentName}</b> <span className="muted">{d.collegeRoll} · Pending replacement device</span><br />
                <span className="muted">New device: {d.platform} · Pending · key {d.keyFingerprint}</span></div>
              <span>
                <button type="button" className="btn" disabled={busy === d.id} onClick={() => replacementDevice(d.id, 'approve')}>Approve Replacement</button>{' '}
                <button type="button" className="btn secondary" disabled={busy === d.id} onClick={() => replacementDevice(d.id, 'reject')}>Reject</button>
              </span>
            </div>
          ))}
        </div>
      )}
      {data && (data.proxyAlerts || []).length > 0 && (
        <div className="card">
          <h3>Proxy Alerts</h3>
          {(data.proxyAlerts || []).map((a) => (
            <div className="roster-item" key={a.id}>
              <div><b>{a.studentName}</b> <span className="muted">{a.collegeRoll} · {new Date(a.at).toLocaleString()}{(a.proxyCount || 1) > 1 ? ` · ${a.proxyCount} attempts in 10 minutes (aggregated)` : ''}</span><br />
                <span className="muted">{a.reason}</span></div>
            </div>
          ))}
        </div>
      )}
      {reviewRequests.length > 0 && (
        <div className="card">
          <h3>Attendance Review Requests</h3>
          {reviewRequests.map((r) => (
            <div className="roster-item" key={r.id}>
              <div><b>{r.studentName}</b> <span className="muted">{r.collegeRoll} · {r.subject} · {r.date} · {r.status}</span><br />
                <span className="muted">{r.reviewRequest.reason}{r.geofence ? ` · GPS: ${r.geofence.result}${r.geofence.distanceM !== null ? `, ${r.geofence.distanceM} m` : ''}` : ''}</span></div>
              <span>
                <button type="button" className="btn" disabled={busy === r.id} onClick={() => decideReview(r.id, 'approve')}>Approve</button>{' '}
                <button type="button" className="btn secondary" disabled={busy === r.id} onClick={() => decideReview(r.id, 'reject')}>Reject</button>
              </span>
            </div>
          ))}
        </div>
      )}
      <SetLectureLocation />
      <PendingReviewList />
      <div className="card">
        <h3>Wrong-Place Centre Flag (owner decision)</h3>
        <p className="muted">Default <b>OFF</b>. When ON, a newly set lecture centre is compared coarsely with the classroom fallback centre and flagged if it looks far away. Flag only — it never blocks opening a lecture or a student check-in, and no coordinates are recorded in the flag. Turn it on only on the owner's decision.</p>
        <label>
          <input type="checkbox" checked={wrongPlaceFlag} disabled={busy === 'wrongplace'}
            onChange={async (e) => {
              const v = e.target.checked; setBusy('wrongplace'); setErr('');
              try { await api.post('/api/settings', { digitalAttendance: { wrongPlaceFlagEnabled: v } }); setWrongPlaceFlag(v); }
              catch (ex) { setErr(ex.message); } finally { setBusy(''); }
            }} /> Enable wrong-place centre flag
        </label>
      </div>
      {monitoring && (
        <div className="card">
          <h3>GPS Monitoring</h3>
          <p className="muted">Classrooms: <b>{monitoring.totalClassrooms}</b> · Fallback configured: <b>{monitoring.configuredGeofences}</b> · Missing: <b>{monitoring.missingGeofences}</b> · Pending verification: <b>{monitoring.pendingVerification}</b> · Inactive: <b>{monitoring.inactiveGeofences}</b> · GPS exceptions: <b>{monitoring.gpsExceptions}</b></p>
          {(monitoring.recentExceptions || []).map((x) => (
            <div className="roster-item" key={x.id}><div><b>{x.studentName}</b> <span className="muted">{x.collegeRoll} · {x.subject} · {x.date} · {x.status}{x.reason ? ` — ${x.reason}` : ''}</span></div></div>
          ))}
        </div>
      )}
      <div className="card">
        <h3>Classroom Centre Fallback (optional)</h3>
        <p className="muted">Primary centre is the <b>teacher&apos;s location at lecture start</b> with a 10 m radius. Classroom centres here are <b>fallback only</b> when the teacher location is unavailable or poor. Student coordinates are read only when the student taps Check In and are never stored. The app samples location for a few seconds and uses the best fix; indoor accuracy up to 150 m is usable with a capped allowance around the radius, so students in the classroom verify while someone far away does not.</p>
        {unconfigured.length > 0 && (
          <div className="error" role="alert" style={{ marginBottom: 10 }}>
            <b>{unconfigured.length} classroom(s) have no fallback centre:</b> {unconfigured.map((c) => c.name).join(', ')}.
            That is fine while the teacher location works — set a centre below only as backup. Coordinates are never invented; stand at the classroom centre and enter the real reading.
          </div>
        )}
        <form onSubmit={addGeofence}>
          <div className="row">
            <div><label>Classroom Name</label><input value={geoForm.name} onChange={(e) => setGeoForm((f) => ({ ...f, name: e.target.value }))} required placeholder="e.g. IT Lab 1" /></div>
            <div><label>Building</label><input value={geoForm.building} onChange={(e) => setGeoForm((f) => ({ ...f, building: e.target.value }))} /></div>
            <div><label>Floor</label><input value={geoForm.floor} onChange={(e) => setGeoForm((f) => ({ ...f, floor: e.target.value }))} /></div>
            <div><label>Classroom (exact room — GPS matches by its unique ID)</label>
              <select value={geoForm.roomId} onChange={(e) => setGeoForm((f) => ({ ...f, roomId: e.target.value }))} required>
                <option value="">Select classroom…</option>
                {rooms.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.id})</option>)}
              </select>
              {rooms.length === 0 && <span className="muted">No rooms yet — add classrooms in Academic Setup (Rooms) first.</span>}</div>
            <div><label>Latitude</label><input type="number" step="any" value={geoForm.latitude} onChange={(e) => setGeoForm((f) => ({ ...f, latitude: e.target.value }))} required placeholder="31.450400" /></div>
            <div><label>Longitude</label><input type="number" step="any" value={geoForm.longitude} onChange={(e) => setGeoForm((f) => ({ ...f, longitude: e.target.value }))} required placeholder="73.135000" /></div>
            <div><label>Radius (metres)</label>
              <select value={geoForm.radiusM} onChange={(e) => setGeoForm((f) => ({ ...f, radiusM: e.target.value }))}>
                <option value="10">10 m — Classroom (default)</option>
                <option value="20">20 m — Large room</option>
                <option value="30">30 m — Hall</option>
                <option value="50">50 m — Big hall</option>
              </select></div>
            <div><label>Location Source</label>
              <select value={geoForm.source} onChange={(e) => setGeoForm((f) => ({ ...f, source: e.target.value }))}>
                <option value="manual-map-pin">Admin Verified Manual Map Pin</option>
                <option value="gps-capture">GPS capture at classroom centre</option>
              </select></div>
            <div><label>GPS Accuracy (metres, if captured)</label><input type="number" step="any" value={geoForm.accuracyM} onChange={(e) => setGeoForm((f) => ({ ...f, accuracyM: e.target.value }))} /></div>
            <div><label>Policy</label>
              <select value={geoForm.policy} onChange={(e) => setGeoForm((f) => ({ ...f, policy: e.target.value }))}>
                <option value="required">Required</option>
                <option value="optional">Optional</option>
              </select></div>
          </div>
          <button type="button" className="btn secondary" disabled={busy === 'geoloc'} onClick={async () => { setBusy('geoloc'); const fix = await captureForegroundLocation(); setBusy(''); if (fix) setGeoForm((f) => ({ ...f, latitude: String(fix.latitude), longitude: String(fix.longitude), accuracyM: String(fix.accuracyM), source: 'gps-capture' })); else setErr('Location could not be read — stand at the classroom centre, turn GPS on and try again, or enter a manual map pin.'); }}>{busy === 'geoloc' ? 'Getting location…' : 'Use My Current Location'}</button>{' '}
          <button type="submit" className="btn" disabled={busy === 'geofence'}>{busy === 'geofence' ? 'Saving…' : 'Add Geofence'}</button>
        </form>
        {geofences.length === 0 && <p className="muted">No classroom geofences configured yet.</p>}
        {geofences.map((g) => (
          <div className="roster-item" key={g.id}>
            <div><b>{g.name}</b> <span className="muted">{[g.building, g.floor, g.room ? `Room ${g.room}` : '', g.roomId || 'No classroom ID — cannot match (bind it by editing)', `${g.radiusM} m`, g.sourceLabel, g.verificationStatus, g.accuracyM != null ? `accuracy ${g.accuracyM} m` : '', g.policy, g.status, g.history && g.history.length ? `${g.history.length} change(s) in history` : ''].filter(Boolean).join(' · ')}</span></div>
            <button type="button" className="btn secondary" disabled={busy === g.id} onClick={() => toggleGeofence(g)}>{g.status === 'Active' ? 'Deactivate' : 'Activate'}</button>
          </div>
        ))}
      </div>
      {data && (
        <div className="card">
          <h3>Registered Devices</h3>
          {data.devices.length === 0 && <p className="muted">No student devices registered yet.</p>}
          {data.devices.map((d) => (
            <div className="roster-item" key={d.id}>
              <div>
                <b>{d.studentName}</b> <span className="muted">{d.collegeRoll} · {d.platform} · {d.status}{d.primary ? ' · primary' : ''} · key {d.keyFingerprint}</span>
              </div>
              {d.status !== 'Revoked' && (
                <span>
                  {d.status === 'Pending'
                    ? <button type="button" className="btn" disabled={busy === d.id} onClick={() => replacementDevice(d.id, 'approve')}>Approve Replacement</button>
                    : d.status === 'Suspended'
                    ? <button type="button" className="btn secondary" disabled={busy === d.id} onClick={() => deviceAction(d.id, 'activate')}>Re-activate</button>
                    : <button type="button" className="btn secondary" disabled={busy === d.id} onClick={() => deviceAction(d.id, 'suspend')}>Suspend</button>}{' '}
                  <button type="button" className="btn secondary" disabled={busy === d.id} onClick={() => revoke(d.id)}>Revoke</button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
