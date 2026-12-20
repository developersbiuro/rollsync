import React, { useCallback, useEffect, useRef, useState } from 'react';
import { askConfirm } from './ui.jsx';
import QRCode from 'qrcode';
import { api } from '../api.js';
import { I, todayLocal } from './Dashboard.jsx';

/* Dynamic QR Attendance (frontend).
   Teacher displays a short-lived QR (token rotates every
   refreshSeconds, 10 s by default); students scan it with their own
   phone camera; the server validates the token and marks attendance.
   This is separate from the printed ID-card QR (QrCard.jsx), which is
   untouched. QR rendering reuses the existing `qrcode` dependency and
   scanning reuses `jsqr` (lazy-loaded, same as the teacher ID-card
   scanner in TeacherPortal.jsx) — no new dependencies.

   API contract (backend):
     GET  /api/dynamic-qr/status
     POST /api/dynamic-qr/sessions {lectureId}
     GET  /api/dynamic-qr/sessions/:id/token
     GET  /api/dynamic-qr/sessions/:id/status
     POST /api/dynamic-qr/sessions/:id/end
     POST /api/dynamic-qr/scan {token}
     GET  /api/dynamic-qr/sessions?date=&status=   (admin)
   api.js excludes /api/dynamic-qr from its GET cache, so token and
   status polling always hit the server. */

let jsQRPromise = null;
const loadJsQR = () => (jsQRPromise ||= import('jsqr').then((m) => m.default));

/* Timestamps may arrive as epoch ms, epoch s, or ISO strings. */
function parseTs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const n = Number(v);
  if (Number.isFinite(n) && String(v).trim() !== '') return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
const fmtTime = (v) => {
  const t = parseTs(v);
  return t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
};
const fmtDate = (v) => {
  if (!v) return '—';
  const d = new Date(`${String(v).slice(0, 10)}T12:00:00`);
  return Number.isNaN(d.getTime()) ? String(v)
    : d.toLocaleDateString('en', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
};
const isEnded = (s) => /end|clos|expir|finish|stop/i.test(String((s && s.status) || ''));
const statusChip = (status) => {
  const s = String(status || '').toLowerCase();
  if (s === 'present') return 'present';
  if (s === 'late') return 'late';
  if (s === 'absent') return 'absent';
  if (s === 'leave') return 'leave';
  return 'none';
};

/* Feature flag: { enabled: null=loading | true | false, refreshSeconds }.
   A failed status call does not block the screen — the action itself
   will surface the server's answer. */
function useDynamicQrStatus() {
  const [state, setState] = useState({ enabled: null, refreshSeconds: 10 });
  useEffect(() => {
    let alive = true;
    api.get('/api/dynamic-qr/status')
      .then((r) => { if (alive) setState({ enabled: r.dynamicQrEnabled !== false, refreshSeconds: r.refreshSeconds || 10 }); })
      .catch(() => { if (alive) setState({ enabled: true, refreshSeconds: 10 }); });
    return () => { alive = false; };
  }, []);
  return state;
}

function DisabledNotice() {
  return (
    <div className="card dqr-disabled">
      <span className="dqr-disabled-ic">{I.qr(28)}</span>
      <h3>Dynamic QR Attendance is currently turned off</h3>
      <p className="muted">The Super Admin has disabled Dynamic QR attendance. Please use the regular attendance marking until it is switched back on.</p>
    </div>
  );
}

/* ============================ TEACHER ============================ */

const RESUME_KEY = 'rollsync_dynamic_qr_session';

export function TeacherDynamicQr({ teacher, goTo }) {
  const { enabled, refreshSeconds } = useDynamicQrStatus();
  const [lectures, setLectures] = useState(null);
  const [err, setErr] = useState('');
  const [startingId, setStartingId] = useState('');
  const [session, setSession] = useState(null);
  const [endedSession, setEndedSession] = useState(null);

  const loadLectures = useCallback(() => {
    const today = todayLocal();
    api.get(`/api/lectures/mine?date=${today}`)
      .then((r) => {
        const rows = (r.lectures || [])
          .filter((l) => !l.date || l.date === today)
          .sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
        setLectures(rows);
      })
      .catch((ex) => { setErr(ex.message); setLectures([]); });
  }, []);
  useEffect(() => { loadLectures(); }, [loadLectures]);

  /* Resume a still-running session after a page refresh / accidental
     navigation, so the teacher is never locked out of his own QR. */
  useEffect(() => {
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null'); } catch { saved = null; }
    if (!saved || !saved.id) return;
    api.get(`/api/dynamic-qr/sessions/${saved.id}/status`)
      .then((r) => {
        if (r.session && !isEnded(r.session)) setSession(r.session);
        else { try { sessionStorage.removeItem(RESUME_KEY); } catch { /* ignore */ } }
      })
      .catch(() => { try { sessionStorage.removeItem(RESUME_KEY); } catch { /* ignore */ } });
  }, []);

  async function start(lecture) {
    setErr(''); setEndedSession(null); setStartingId(lecture.id);
    try {
      const r = await api.post('/api/dynamic-qr/sessions', { lectureId: lecture.id });
      if (!r.session || !r.session.id) throw new Error('The server did not return an attendance session. Please try again.');
      try { sessionStorage.setItem(RESUME_KEY, JSON.stringify({ id: r.session.id })); } catch { /* ignore */ }
      setSession(r.session);
    } catch (ex) {
      setErr(ex.message || 'Could not start Dynamic QR attendance.');
    } finally { setStartingId(''); }
  }

  const onEnded = useCallback((finalSession) => {
    try { sessionStorage.removeItem(RESUME_KEY); } catch { /* ignore */ }
    setSession(null);
    setEndedSession(finalSession);
    loadLectures();
  }, [loadLectures]);

  if (enabled === false && !session) {
    return (<div><h3>Dynamic QR Attendance</h3><DisabledNotice /></div>);
  }
  if (session) {
    return <TeacherSessionScreen session={session} refreshSeconds={refreshSeconds} goTo={goTo} onEnded={onEnded} />;
  }

  return (
    <div>
      <div className="card">
        <h3><span className="dash-ic">{I.qr(20)}</span> Dynamic QR Attendance</h3>
        <p className="muted">
          Start attendance for one of today&apos;s lectures and show the QR code on the classroom screen.
          The code refreshes every {refreshSeconds} seconds, so a photo of it cannot be reused — students
          scan it with their own phone from <b>Scan Attendance QR</b> in their portal.
        </p>
        {err && <div className="error">{err}</div>}
        {endedSession && (
          <div className="success">
            Attendance session ended for <b>{endedSession.subjectName || 'the lecture'}</b>
            {endedSession.classLabel ? ` — ${endedSession.classLabel}` : ''}.{' '}
            <button type="button" className="link-btn" onClick={() => goTo && goTo('lectures')}>View Attendance</button>
          </div>
        )}
        <h4 className="dqr-subhead">Today&apos;s Lectures — {fmtDate(todayLocal())}</h4>
        {lectures === null && <p className="muted">Loading today&apos;s lectures…</p>}
        {lectures && lectures.length === 0 && (
          <p className="muted">No lectures assigned to you today. Timetable lectures appear here automatically; if a lecture is missing, check My Timetable or contact the Admin/HOD.</p>
        )}
        {(lectures || []).map((l) => {
          const canStart = l.status === 'Scheduled' || l.status === 'Open';
          return (
            <div className="roster-item" key={l.id}>
              <div>
                <b>{l.subjectCode && l.subjectCode !== l.subject ? `${l.subjectCode} — ${l.subject}` : l.subject}</b>
                <br />
                <span className="muted">
                  {[l.department, l.programme, l.session, l.semester ? `${l.semester} Sem` : '', l.shift,
                    l.groupName ? `Group ${l.groupName}` : '', l.room ? `Room ${l.room}` : '']
                    .filter(Boolean).join(' · ')}
                </span>
                {l.startTime && <><br /><span className="muted">{l.startTime}–{l.endTime}</span></>}
              </div>
              <div className="dqr-lecture-actions">
                <span className={`chip ${l.status === 'Open' ? 'present' : l.status === 'Cancelled' ? 'absent' : l.status === 'Closed' ? 'late' : 'none'}`}>{l.status}</span>
                {canStart
                  ? (
                    <button type="button" className="btn small amber" disabled={startingId === l.id} onClick={() => start(l)}>
                      {startingId === l.id ? 'Starting…' : 'Start Attendance'}
                    </button>
                  )
                  : <span className="muted">{l.status === 'Closed' ? 'Lecture closed' : 'Not available'}</span>}
              </div>
            </div>
          );
        })}
        <p className="muted" style={{ marginTop: 10 }}>
          Teacher: {teacher ? teacher.name : ''}. Students who cannot scan can still be marked from
          Mark Attendance (ID-card scan or roster) as usual.
        </p>
      </div>
    </div>
  );
}

function TeacherSessionScreen({ session: initialSession, refreshSeconds, goTo, onEnded }) {
  const [session, setSession] = useState(initialSession);
  const [qrImg, setQrImg] = useState('');
  const [expiresAt, setExpiresAt] = useState(null); // epoch ms, server clock
  const [offsetMs, setOffsetMs] = useState(0); // serverNow - clientNow
  const [windowSec, setWindowSec] = useState(refreshSeconds || 10);
  const [nowTick, setNowTick] = useState(Date.now());
  const [counts, setCounts] = useState(null);
  const [recentScans, setRecentScans] = useState([]);
  const [warnings, setWarnings] = useState({ duplicate: 0, invalid: 0 });
  const [err, setErr] = useState('');
  const [pollWarn, setPollWarn] = useState('');
  const [ending, setEnding] = useState(false);
  const tokenRef = useRef('');
  const timerRef = useRef(null);
  const aliveRef = useRef(true);
  const cardRef = useRef(null);

  const fetchToken = useCallback(async () => {
    try {
      const r = await api.get(`/api/dynamic-qr/sessions/${initialSession.id}/token`);
      if (!aliveRef.current) return;
      const serverNow = parseTs(r.serverNow);
      const exp = parseTs(r.expiresAt);
      if (serverNow) setOffsetMs(serverNow - Date.now());
      if (r.refreshSeconds) setWindowSec(r.refreshSeconds);
      if (exp) setExpiresAt(exp);
      setErr('');
      if (r.token && r.token !== tokenRef.current) {
        tokenRef.current = r.token;
        const img = await QRCode.toDataURL(String(r.token), { width: 720, margin: 2, errorCorrectionLevel: 'M' });
        if (aliveRef.current) setQrImg(img);
      }
      /* Align the next fetch to this token's expiry: wake just before
         it expires; if the server hands back the same token, wake
         again just after expiry for the rotated one. */
      const serverNowMs = serverNow || Date.now();
      const msLeft = exp ? exp - serverNowMs : (r.refreshSeconds || refreshSeconds || 10) * 1000;
      const delay = msLeft > 2500 ? msLeft - 1200 : Math.max(400, msLeft + 250);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(fetchToken, delay);
    } catch (ex) {
      if (!aliveRef.current) return;
      setErr(`Could not refresh the QR code (${ex.message || 'network error'}). Retrying… students should wait for the new code.`);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(fetchToken, 3000);
    }
  }, [initialSession.id, refreshSeconds]);

  const fetchStatus = useCallback(async () => {
    try {
      const r = await api.get(`/api/dynamic-qr/sessions/${initialSession.id}/status`);
      if (!aliveRef.current) return;
      if (r.session) setSession(r.session);
      if (r.counts) setCounts(r.counts);
      setRecentScans(Array.isArray(r.recentScans) ? r.recentScans : []);
      setWarnings({
        duplicate: (r.warnings && r.warnings.duplicate) || 0,
        invalid: (r.warnings && r.warnings.invalid) || 0,
      });
      setPollWarn('');
      if (r.session && isEnded(r.session)) onEnded(r.session);
    } catch {
      if (aliveRef.current) setPollWarn('Live counts could not be refreshed — check the connection. The QR code above is unaffected.');
    }
  }, [initialSession.id, onEnded]);

  useEffect(() => {
    aliveRef.current = true;
    fetchToken();
    fetchStatus();
    const poll = setInterval(fetchStatus, 5000);
    const tick = setInterval(() => setNowTick(Date.now()), 200);
    return () => {
      aliveRef.current = false;
      clearTimeout(timerRef.current);
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [fetchToken, fetchStatus]);

  async function endAttendance() {
    if (!await askConfirm('End Dynamic QR attendance for this lecture?\n\nStudents will no longer be able to scan. Attendance already marked stays saved; anyone not marked yet can still be marked from Mark Attendance.')) return;
    setEnding(true); setErr('');
    try {
      const r = await api.post(`/api/dynamic-qr/sessions/${initialSession.id}/end`, {});
      onEnded(r.session || { ...session, status: 'Ended' });
    } catch (ex) {
      setErr(ex.message || 'Could not end the session. Please try again.');
      setEnding(false);
    }
  }

  function fullscreen() {
    const el = cardRef.current;
    if (el && el.requestFullscreen) el.requestFullscreen().catch(() => {});
  }

  const msLeft = expiresAt ? Math.max(0, expiresAt - (nowTick + offsetMs)) : windowSec * 1000;
  const secLeft = Math.ceil(msLeft / 1000);
  const frac = Math.min(1, Math.max(0, msLeft / (windowSec * 1000)));
  const R = 30;
  const CIRC = 2 * Math.PI * R;
  const c = counts || { present: 0, late: 0, remaining: 0, total: 0 };

  return (
    <div>
      <div className="card dqr-session" ref={cardRef}>
        <div className="dqr-session-head">
          <div>
            <h3>{session.subjectName || 'Lecture Attendance'}</h3>
            <p className="muted" style={{ margin: 0 }}>
              {[session.classLabel, fmtDate(session.date), session.teacherName ? `Teacher: ${session.teacherName}` : '']
                .filter(Boolean).join(' · ')}
            </p>
          </div>
          <span className="chip present dqr-live"><span className="dqr-live-dot" /> Live</span>
        </div>

        {err && <div className="error">{err}</div>}

        <div className="dqr-qr-wrap">
          <div className="dqr-qr-box">
            {qrImg
              ? <img src={qrImg} alt="Dynamic attendance QR code — students scan this with their phone" />
              : <div className="dqr-qr-loading">Generating QR code…</div>}
          </div>
          <div className="dqr-countdown" aria-label={`QR code refreshes in ${secLeft} seconds`}>
            <svg width="76" height="76" viewBox="0 0 76 76" aria-hidden="true">
              <circle cx="38" cy="38" r={R} className="dqr-ring-track" />
              <circle cx="38" cy="38" r={R} className="dqr-ring-fill"
                strokeDasharray={CIRC} strokeDashoffset={CIRC * (1 - frac)} />
            </svg>
            <span className="dqr-countdown-num">{secLeft}</span>
          </div>
        </div>
        <p className="dqr-scan-hint">
          Students: open RollSync → <b>Scan Attendance QR</b> and point your camera at this code.
          It refreshes every {windowSec} seconds — scan the code currently on screen.
        </p>
        <div className="dqr-progress" aria-hidden="true">
          <div className="dqr-progress-fill" style={{ width: `${frac * 100}%` }} />
        </div>

        <div className="grid stats dqr-counts">
          <div className="stat"><div className="num">{c.present}</div><div className="lbl">Present</div></div>
          <div className="stat"><div className="num">{c.late}</div><div className="lbl">Late</div></div>
          <div className="stat"><div className="num">{c.remaining}</div><div className="lbl">Remaining</div></div>
          <div className="stat"><div className="num">{c.total}</div><div className="lbl">Total Students</div></div>
        </div>

        {(warnings.duplicate > 0 || warnings.invalid > 0) && (
          <div className="dqr-warnings" role="status">
            {warnings.duplicate > 0 && <span><b>{warnings.duplicate}</b> duplicate scan{warnings.duplicate === 1 ? '' : 's'} ignored (already marked)</span>}
            {warnings.invalid > 0 && <span><b>{warnings.invalid}</b> invalid / expired scan{warnings.invalid === 1 ? '' : 's'} rejected</span>}
          </div>
        )}
        {pollWarn && <p className="muted">{pollWarn}</p>}

        <div className="dqr-session-actions no-print">
          <button type="button" className="btn red" disabled={ending} onClick={endAttendance}>
            {ending ? 'Ending…' : 'End Attendance'}
          </button>
          <button type="button" className="btn ghost" onClick={fullscreen}>Full Screen</button>
          <button type="button" className="btn ghost" onClick={() => goTo && goTo('lectures')}>View Attendance</button>
        </div>
        <p className="muted">Keep this screen open while students scan. If the page refreshes, the session resumes here automatically.</p>
      </div>

      <div className="card">
        <h3>Recent Scans</h3>
        {recentScans.length === 0 && <p className="muted">No students have scanned yet. Names appear here as they mark attendance.</p>}
        {recentScans.map((s, i) => (
          <div className="roster-item" key={`${s.collegeRoll || s.studentName || i}-${s.at || i}`}>
            <div><b>{s.studentName || 'Student'}</b>{s.collegeRoll ? <span className="muted"> ({s.collegeRoll})</span> : null}</div>
            <div className="dqr-lecture-actions">
              <span className={`chip ${statusChip(s.status)}`}>{s.status || 'Present'}</span>
              <span className="muted">{fmtTime(s.at)}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* Compact QR panel shown ALONGSIDE the Digital Check-in monitor
   (owner 2026-12-17: "open check in k sath Qr Generate b ay jo
   10 sec bad refresh ho"). Auto-starts/resumes the ONE Dynamic QR
   session for the open lecture and rotates the code every
   refreshSeconds (10 s) — no extra navigation for the teacher. */
export function LectureQrPanel({ lectureId }) {
  const [qrImg, setQrImg] = useState('');
  const [secLeft, setSecLeft] = useState(10);
  const [windowSec, setWindowSec] = useState(10);
  const [err, setErr] = useState('');
  const [retryTick, setRetryTick] = useState(0);
  const [meta, setMeta] = useState(null);

  useEffect(() => {
    if (!lectureId) return undefined;
    let alive = true;
    let timer = null;
    let tick = null;
    let sessionId = null;
    let expiresAt = null;
    let offsetMs = 0;
    let lastToken = '';
    const schedule = (delay) => { clearTimeout(timer); timer = setTimeout(fetchToken, delay); };
    async function fetchToken() {
      try {
        if (!sessionId) {
          const r = await api.post('/api/dynamic-qr/sessions', { lectureId });
          if (!alive) return;
          sessionId = r.session && r.session.id;
          if (!sessionId) throw new Error('The server did not return a QR session.');
        }
        const r = await api.get(`/api/dynamic-qr/sessions/${sessionId}/token`);
        if (!alive) return;
        const serverNow = parseTs(r.serverNow);
        const exp = parseTs(r.expiresAt);
        if (serverNow) offsetMs = serverNow - Date.now();
        if (r.refreshSeconds) setWindowSec(r.refreshSeconds);
        if (alive) setMeta({ subject: r.subject, day: r.day, date: r.date, startTime: r.startTime, endTime: r.endTime, room: r.room, teacherName: r.teacherName });
        expiresAt = exp;
        setErr('');
        if (r.token && r.token !== lastToken) {
          lastToken = r.token;
          const img = await QRCode.toDataURL(String(r.token), { width: 640, margin: 2, errorCorrectionLevel: 'M' });
          if (alive) setQrImg(img);
        }
        const msLeft = exp ? exp - (serverNow || Date.now()) : (r.refreshSeconds || 10) * 1000;
        schedule(msLeft > 2000 ? msLeft - 900 : Math.max(350, msLeft + 250));
      } catch (ex) {
        if (!alive) return;
        /* Session ended / lecture closed: stop rotating, say so. */
        if (ex.code === 'SESSION_ENDED' || ex.code === 'LECTURE_NOT_OPEN') {
          setErr(ex.message || 'QR attendance is closed for this lecture.');
          setQrImg('');
          return;
        }
        setErr(`Could not refresh the QR code (${ex.message || 'network error'}). Retrying…`);
        schedule(3000);
      }
    }
    fetchToken();
    tick = setInterval(() => {
      if (expiresAt) setSecLeft(Math.max(0, Math.ceil((expiresAt - (Date.now() + offsetMs)) / 1000)));
    }, 200);
    return () => { alive = false; clearTimeout(timer); clearInterval(tick); };
  }, [lectureId, retryTick]);

  const frac = Math.min(1, Math.max(0, secLeft / (windowSec || 10)));
  return (
    <div style={{ textAlign: 'center', margin: '14px 0' }}>
      <h4 style={{ margin: '0 0 4px' }}><span className="dash-ic">{I.qr(18)}</span> Generate QR — refreshes every {windowSec} seconds</h4>
      {meta && meta.subject && (
        <p style={{ margin: '0 0 6px', fontWeight: 700 }}>
          {meta.subject} · {meta.day} {meta.date}{meta.startTime ? ` · ${meta.startTime}${meta.endTime ? `–${meta.endTime}` : ''}` : ''}{meta.room ? ` · Room ${meta.room}` : ''}{meta.teacherName ? ` · ${meta.teacherName}` : ''}
        </p>
      )}
      <p className="muted" style={{ margin: '0 0 6px' }}>
        Students who cannot Check In: open RollSync → <b>Scan Attendance QR</b> and scan this code.
        New code in <b>{secLeft}s</b> — a photo of it cannot be reused.
      </p>
      {err && (
        <div className="error" role="alert">{err}{' '}
          <button type="button" className="link-btn" onClick={() => { setErr(''); setRetryTick((t) => t + 1); }}>Retry</button>
        </div>
      )}
      <div className="dqr-qr-wrap">
        <div className="dqr-qr-box">
          {qrImg
            ? <img src={qrImg} alt="Attendance QR code — students scan this with their phone" style={{ width: 'min(72vw, 320px)' }} />
            : <div className="dqr-qr-loading">Generating QR code…</div>}
        </div>
        <div className="dqr-countdown" aria-label={`QR code refreshes in ${secLeft} seconds`}>
          <span className="dqr-countdown-num">{secLeft}</span>
        </div>
      </div>
      <div className="dqr-progress" aria-hidden="true" style={{ maxWidth: 360, margin: '10px auto 0' }}>
        <div className="dqr-progress-fill" style={{ width: `${frac * 100}%` }} />
      </div>
    </div>
  );
}

/* ============================ STUDENT ============================ */

const SCAN_MESSAGES = {
  expired: 'This QR code has expired. Look at the classroom screen and scan the new code now showing.',
  invalid: 'This is not a valid attendance QR code. Scan the Dynamic QR code shown by your teacher.',
  closed: 'Attendance for this lecture is closed. Please speak to your teacher.',
  'already-marked': 'Your attendance is already marked for this lecture. You do not need to scan again.',
  'not-enrolled': 'You are not enrolled in this class, so this QR code cannot mark your attendance. If this is wrong, contact your teacher or the Admin/HOD office.',
};

export function StudentScanQr({ student, goTo }) {
  const { enabled } = useDynamicQrStatus();
  const [camOn, setCamOn] = useState(false);
  const [starting, setStarting] = useState(false);
  const [facing, setFacing] = useState('environment');
  const [canSwitch, setCanSwitch] = useState(false);
  const [hint, setHint] = useState('');
  const [error, setError] = useState(null); // { code, message }
  const [result, setResult] = useState(null); // attendance object
  const [submitting, setSubmitting] = useState(false);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const busyRef = useRef(false);
  const lastTokenRef = useRef('');
  const lastDecodeAtRef = useRef(0);

  const stopCamera = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setCamOn(false);
  }, []);

  /* Stop the camera on unmount / tab switch and when the page is
     hidden, so the camera light never stays on in the background. */
  useEffect(() => () => stopCamera(), [stopCamera]);
  useEffect(() => {
    const onVis = () => { if (document.hidden) stopCamera(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [stopCamera]);

  async function submitToken(token) {
    if (busyRef.current) return;
    busyRef.current = true;
    setSubmitting(true);
    setError(null); setHint('');
    stopCamera();
    try {
      const r = await api.post('/api/dynamic-qr/scan', { token });
      const att = r.attendance || r;
      if (!att.subjectName && att.subject) att.subjectName = att.subject;
      if (r.alreadyMarked) att.alreadyMarked = true;
      setResult(att);
      if (navigator.vibrate) navigator.vibrate(120);
    } catch (ex) {
      const CODE_MAP = { TOKEN_EXPIRED: 'expired', INVALID_TOKEN: 'invalid', SESSION_ENDED: 'closed', SESSION_NOT_TODAY: 'closed', LECTURE_NOT_OPEN: 'closed', NOT_IN_CLASS: 'not-enrolled', ON_LEAVE: 'closed' };
      const code = CODE_MAP[ex.code] || ex.code || null;
      let message = SCAN_MESSAGES[code] || ex.message || 'Attendance could not be marked. Please scan again.';
      if (!ex.status) message = 'Network problem — your attendance was not submitted. Check your connection and scan the current code again.';
      setError({ code, message });
      lastTokenRef.current = '';
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  }

  function handleDecoded(text) {
    const token = String(text || '').trim();
    if (!token || busyRef.current) return;
    /* The printed ID-card QR (RS1.…) is for the teacher's scanner,
       not this screen — guide the student instead of submitting it. */
    if (/^RS1\./.test(token)) {
      setHint('That is an ID-card QR code. Scan the Dynamic QR code on your teacher\u2019s screen instead.');
      return;
    }
    if (token === lastTokenRef.current) return; // same code still in frame
    lastTokenRef.current = token;
    submitToken(token);
  }

  async function startCamera(nextFacing = facing) {
    setError(null); setHint(''); setResult(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setError({
        code: 'unsupported',
        message: 'Camera scanning is not supported in this browser. Open RollSync in Chrome (or the RollSync app) over a secure connection, or ask your teacher to mark you from the roster.',
      });
      return;
    }
    setStarting(true);
    try {
      const jsQR = await loadJsQR();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: nextFacing } },
        audio: false,
      });
      streamRef.current = stream;
      setFacing(nextFacing);
      setCamOn(true);
      /* Offer camera switching only when the device really has more
         than one camera (labels need permission, counts do not). */
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        setCanSwitch(devices.filter((d) => d.kind === 'videoinput').length > 1);
      } catch { setCanSwitch(false); }
      /* The <video> mounts with camOn; attach on the next frame. */
      requestAnimationFrame(() => {
        const v = videoRef.current;
        if (!v || streamRef.current !== stream) return;
        v.srcObject = stream;
        v.play().catch(() => {});
        const canvas = document.createElement('canvas');
        const tick = () => {
          if (!streamRef.current) return;
          const now = performance.now();
          if (v.readyState === v.HAVE_ENOUGH_DATA && !busyRef.current && now - lastDecodeAtRef.current > 120) {
            lastDecodeAtRef.current = now;
            const scale = Math.min(1, 720 / (v.videoWidth || 720));
            canvas.width = Math.round((v.videoWidth || 720) * scale);
            canvas.height = Math.round((v.videoHeight || 540) * scale);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(img.data, img.width, img.height);
            if (code && code.data) handleDecoded(code.data);
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        tick();
      });
    } catch (e) {
      stopCamera();
      const name = (e && e.name) || '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setError({
          code: 'permission',
          message: 'Camera permission was denied. Allow camera access for RollSync in your browser settings, then tap Open Camera again — or ask your teacher to mark you from the roster.',
        });
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setError({
          code: 'no-camera',
          message: 'No camera was found on this device. Use a phone with a camera, or ask your teacher to mark you from the roster.',
        });
      } else if (name === 'NotReadableError') {
        setError({
          code: 'busy',
          message: 'The camera is being used by another app. Close that app and tap Open Camera again.',
        });
      } else {
        setError({
          code: 'camera',
          message: 'The camera could not be started here (it needs a secure connection and camera permission). Try Chrome or the RollSync app, or ask your teacher to mark you from the roster.',
        });
      }
    } finally { setStarting(false); }
  }

  function switchCamera() {
    const next = facing === 'environment' ? 'user' : 'environment';
    stopCamera();
    startCamera(next);
  }

  if (enabled === false) {
    return (<div><h3>Scan Attendance QR</h3><DisabledNotice /></div>);
  }

  return (
    <div>
      <div className="card dqr-student">
        <h3><span className="dash-ic">{I.qr(20)}</span> Scan Attendance QR</h3>
        <p className="muted">
          Point your camera at the Dynamic QR code on your teacher&apos;s screen.
          The code changes every few seconds, so scan the one currently showing.
          {student && student.name ? <> Signed in as <b>{student.name}</b>{student.collegeRoll ? ` (${student.collegeRoll})` : ''}.</> : null}
        </p>

        {result ? (
          <div className="dqr-success" role="status">
            <span className="dqr-success-ic">{I.checkCircle(44)}</span>
            <h3>{result.alreadyMarked ? 'Already Marked' : 'Attendance Marked'}</h3>
            <div className="dqr-success-rows">
              <div><span>Subject</span><b>{result.subjectName || '—'}</b></div>
              <div><span>Date</span><b>{fmtDate(result.date)}</b></div>
              <div><span>Status</span><span className={`chip ${statusChip(result.status)}`}>{result.status || 'Present'}</span></div>
              <div><span>Time</span><b>{fmtTime(result.markedAt)}</b></div>
            </div>
            <div className="dqr-session-actions">
              <button type="button" className="btn amber" onClick={() => goTo && goTo('attendance')}>View My Attendance</button>
            </div>
          </div>
        ) : (
          <>
            {error && (
              <div className={error.code === 'already-marked' ? 'success' : 'error'} role="alert">
                {error.message}
              </div>
            )}
            {hint && !error && <div className="error" role="status">{hint}</div>}
            {submitting && <p className="muted">Marking your attendance…</p>}

            {camOn ? (
              <>
                <div className="dqr-camera">
                  <video ref={videoRef} className="dqr-video" muted playsInline autoPlay />
                  <div className="dqr-frame" aria-hidden="true"><span /><span /><span /><span /></div>
                </div>
                <p className="muted dqr-camera-hint">Hold the QR code inside the frame. Scanning is automatic.</p>
                <div className="dqr-session-actions">
                  <button type="button" className="btn red" onClick={stopCamera}>Close Camera</button>
                  {canSwitch && (
                    <button type="button" className="btn ghost" onClick={switchCamera}>
                      Switch Camera ({facing === 'environment' ? 'Rear' : 'Front'})
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="dqr-session-actions">
                <button type="button" className="btn amber dqr-open-camera" disabled={starting || submitting} onClick={() => startCamera()}>
                  {starting ? 'Opening Camera…' : error ? 'Scan Again' : 'Open Camera'}
                </button>
              </div>
            )}
            <p className="muted">
              No camera or permission problem? Your teacher can still mark you from the class roster
              or by scanning your ID card.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

/* ============================ ADMIN ============================ */

/* failedScans may be a total, a breakdown object, or a list — render
   whichever shape the server sends without breaking. */
function failedScanSummary(failedScans) {
  if (failedScans == null) return { total: 0, detail: '' };
  if (typeof failedScans === 'number') return { total: failedScans, detail: '' };
  if (Array.isArray(failedScans)) return { total: failedScans.length, detail: '' };
  const dup = failedScans.duplicate || 0;
  const inv = failedScans.invalid || 0;
  const exp = failedScans.expired || 0;
  const total = failedScans.total != null ? failedScans.total : dup + inv + exp;
  const parts = [];
  if (dup) parts.push(`${dup} duplicate`);
  if (inv) parts.push(`${inv} invalid`);
  if (exp) parts.push(`${exp} expired`);
  return { total, detail: parts.join(' · ') };
}

export function AdminDynamicQrSessions() {
  const { enabled, refreshSeconds } = useDynamicQrStatus();
  const [date, setDate] = useState(todayLocal());
  const [status, setStatus] = useState('');
  const [sessions, setSessions] = useState(null);
  const [failedScans, setFailedScans] = useState(null);
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    const p = new URLSearchParams();
    if (date) p.set('date', date);
    if (status) p.set('status', status);
    const qs = p.toString();
    api.get(`/api/dynamic-qr/sessions${qs ? `?${qs}` : ''}`)
      .then((r) => {
        setSessions(Array.isArray(r.sessions) ? r.sessions : []);
        setFailedScans(r.failedScans != null ? r.failedScans : null);
        setErr('');
      })
      .catch((ex) => { setErr(ex.message); setSessions([]); });
  }, [date, status]);
  useEffect(() => { setSessions(null); load(); }, [load]);

  const failed = failedScanSummary(failedScans);
  const activeCount = (sessions || []).filter((s) => !isEnded(s)).length;

  return (
    <div>
      <div className="card">
        <h3><span className="dash-ic">{I.qr(20)}</span> Dynamic QR Sessions</h3>
        <p className="muted">
          Teacher-run Dynamic QR attendance sessions (QR refreshes every {refreshSeconds} seconds).
          {enabled === false ? ' Dynamic QR is currently turned OFF — no new sessions can start.' : ''}
        </p>
        {err && <div className="error">{err}</div>}
        <div className="row no-print" style={{ alignItems: 'end', marginBottom: 10 }}>
          <div><label>Date</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <div><label>Status</label>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All Sessions</option>
              <option value="active">Active</option>
              <option value="ended">Ended</option>
            </select></div>
          <div style={{ flex: '0 0 auto' }}>
            <button type="button" className="btn ghost" onClick={load}>Refresh</button>
          </div>
        </div>

        <div className="grid stats dqr-counts">
          <div className="stat"><div className="num">{sessions ? sessions.length : '—'}</div><div className="lbl">Sessions</div></div>
          <div className="stat"><div className="num">{sessions ? activeCount : '—'}</div><div className="lbl">Active Now</div></div>
          <div className="stat"><div className="num">{failed.total}</div><div className="lbl">Failed Scans</div></div>
        </div>
        {failed.detail && <p className="muted">Failed scan breakdown: {failed.detail}.</p>}

        {sessions === null && <p className="muted">Loading sessions…</p>}
        {sessions && sessions.length === 0 && (
          <p className="muted">No Dynamic QR sessions for this filter. Sessions appear here when a teacher starts Dynamic QR attendance.</p>
        )}
        {sessions && sessions.length > 0 && (
          <div className="tbl-wrap">
            <table>
              <thead><tr>
                <th>Subject</th><th>Class</th><th>Teacher</th><th>Date</th>
                <th>Started</th><th>Ended</th><th>Marked</th><th>Status</th>
              </tr></thead>
              <tbody>
                {sessions.map((s) => {
                  const counts = s.counts || {};
                  const marked = counts.present != null || counts.late != null
                    ? `${(counts.present || 0) + (counts.late || 0)}${counts.total != null ? ` / ${counts.total}` : ''}`
                    : (s.markedCount != null ? String(s.markedCount) : '—');
                  return (
                    <tr key={s.id}>
                      <td>{s.subjectName || '—'}</td>
                      <td>{s.classLabel || '—'}</td>
                      <td>{s.teacherName || '—'}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(s.date)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmtTime(s.startedAt)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{s.endedAt ? fmtTime(s.endedAt) : '—'}</td>
                      <td>{marked}</td>
                      <td><span className={`chip ${isEnded(s) ? 'none' : 'present'}`}>{s.status || (isEnded(s) ? 'Ended' : 'Active')}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
