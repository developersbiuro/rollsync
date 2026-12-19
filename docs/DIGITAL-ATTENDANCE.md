# RollSync Verified Digital Attendance — Architecture & Activation Guide

Status: **enabled in production by owner decision (2026-12-17)**
(`VERIFIED_DIGITAL_ATTENDANCE_ENABLED=true` in Vercel). Dynamic QR
and QR ID cards remain fallback attendance methods. Attendance is
online-only. Manual real-phone test script: `docs/GPS-PHONE-TEST.md`
(**NOT RUN** — GPS is not phone-verified until that script passes
on real phones in a real classroom; the Android wrapper is not in
this repository and could not be tested here).

## Settled GPS workflow (owner)
1. Teacher opens/starts the lecture and allows **foreground**
   location permission in the classroom. The Open flow has a radius
   selector: **10 m classroom (default) / 20 m large room / 30 m
   hall / 50 m big hall** — whitelist only, an invalid radius is a
   plain 400, never a silent default.
2. The radius is created from the **opener's location** (assigned
   teacher, or an Admin/HOD who opens/starts the lecture, from his
   own device — audited, source `admin-location`). A pre-configured
   classroom centre is **fallback only** and is labelled as a
   fallback (a manual map pin is never called GPS-verified).
3. **No GPS still opens the lecture** (desktop opener, permission
   denied, GPS off): fallback-only mode — Dynamic QR / manual
   marking, GPS centre Pending. It is never blocked.
4. Centre accuracy is shown after Open and in the monitor. Over
   30 m warns; refusal is only over the settled **150 m** usable
   limit. A failed centre update **preserves the last good
   centre**. Centre audit records old/new accuracy, radius and
   source — never coordinates. Opener centre coordinates are
   **purged when the session closes** and never exposed in API
   views.
5. **Attendance does not mark itself on app open.** The student
   taps **Check In**; only then is foreground location read (best
   fix over a few seconds via `watchPosition`, no background
   tracking). Web states are separate: unsupported / permission
   denied / GPS off-unavailable / timeout / approximate (best fix
   over ~500 m hints at setting Precise location). Android uses
   built-in permission dialogs only, one at a time.
6. Server decision: Verified iff a unique centre exists, fix age
   <= 30 s, accuracy usable <= 150 m (`normalAccuracyM` is clamped
   at 150 and settings can only tighten), and distance within
   radius + capped indoor allowance (student + centre accuracy,
   each capped at 25 m, total allowance capped at **+40 m**).
   Radius, allowance and effective radius are stored on the
   decision and shown as a badge. Everything else is Pending,
   Outside (worded as uncertain — not proof of absence), or Under
   Review. No path from "not configured" to Verified.
7. Late is counted from the actual `lecture.openedAt` (else GPS
   session `startedAt`), not the scheduled start time, on GPS,
   participation and review-approve paths.
8. Attempts: at most **5 submitted GPS attempts** per student per
   lecture; the 3rd Outside attempt alerts teacher + Admin/HOD
   once. A Digitally Verified decision is never downgraded by a
   retry, the review endpoint, or review confirm.
9. Pending / Outside / Under Review decisions appear in the
   **Pending GPS Review** list (teacher: own lectures; Admin/HOD:
   all). Confirm Present/Late per student or in bulk, with a
   reason, audited. Manual confirm is never labelled GPS-verified,
   preserves approved Leave, and marks through the shared marking
   transition (original method/time preserved).
10. Closing the lecture closes the GPS session (idempotent) and
    purges centre coordinates. Same-day reopen creates a **fresh
    GPS session with fresh centre capture**; the old session stays
    closed history, attempts/decisions per lecture carry over.
11. Wrong-place centre flag: **OFF by default, owner decision.**
    Behind `digitalAttendance.wrongPlaceFlagEnabled`; when on, a
    new centre is compared coarsely (distance band only) with the
    classroom fallback / open centre and flagged if far. Flag
    only — never blocks opening or check-in.

## Honest capability boundary
Verified Digital Attendance verifies the student account, the
registered device credential and a signed one-time challenge, plus
GPS evidence. It does **not** prove physical classroom presence
and is not fraud-proof: a student who lends his registered,
unlocked device to a friend can still be checked in by that
friend, and indoor GPS is imprecise and spoofable on some devices.
Heuristics (mock flag, 0 m accuracy, identical fix across several
students, impossible movement, capture outside the challenge
window, rapid distinct-fix bursts) only flag to Under Review —
they never verify anyone and never prove proxy attendance.
`capturedAt` is a sanity signal only; device clocks can lie.

Device key: ECDSA P-256 via **WebCrypto**, private key
non-extractable in IndexedDB. It is **not** Android Keystore
hardware-backed storage, and must never be described as such.
Play Integrity / App Attest are not configured (Limited Trust);
attestation is never claimed as proof of presence.

## What is implemented
- **StudentDevice**: one active primary device per student (one
  student, one bound mobile; a second student on a bound mobile is
  refused server-side and alerts teacher + Admin/HOD, aggregated
  with a count inside 10 minutes). Only the public key is stored.
- **Replacement/recovery**: a second device is Pending until
  assigned-teacher or Admin/HOD approval; approval revokes the old.
- **Check-in**: one-time server challenge bound to student +
  device + lecture + session; signature covers the location digest;
  challenge is consumed synchronously before any await inside the
  per-student lock; idempotency key + status reconciliation
  (by key, session or lecture) make retries safe. Official
  attendance has a DB unique index on (lectureId, studentId).
  Cross-instance uniqueness for decisions/check-ins/challenges
  still needs the collections migration in `migrationPlan.js`
  (boot-time mirror collections with unique indexes exist, but
  they are not the live write path) — owner approval pending, not
  run here.
- **Privacy**: raw student coordinates are never stored (only
  distance, accuracy, result, radius/allowance, and a location
  hash for identical-fix detection). Opener centre coordinates
  exist only while the session is open, then are purged. Audit
  and API views carry no centre/student coordinates; configured
  classroom fallback pins are Admin-visible configuration.
- **Participation challenges**: optional; completion only verifies
  a decision whose GPS result was already inside.
- **Review-request workflow**: student requests review with a
  reason; Admin/HOD approves/rejects, audited, student notified.

## API summary
- `GET /api/digital-attendance/status`
- `POST /api/digital-attendance/devices/register` (student)
- `GET /api/digital-attendance/devices` (Admin/HOD dashboard)
- `POST /api/digital-attendance/sessions` ·
  `POST .../sessions/:id/centre` · `POST .../sessions/:id/close`
  · `GET .../sessions/:id/status` (teacher assigned-only / Admin-HOD)
- `GET /api/digital-attendance/eligible` (student)
- `POST /api/digital-attendance/check-in/challenge` →
  `POST /api/digital-attendance/check-in`
- `GET /api/digital-attendance/check-in/status` (reconciliation)
- `GET /api/digital-attendance/pending-reviews` ·
  `POST /api/digital-attendance/decisions/:id/confirm` ·
  `POST /api/digital-attendance/pending-reviews/bulk-confirm`
- `POST /api/digital-attendance/decisions/:id/review` (Admin/HOD;
  cannot downgrade Verified)
- `POST /api/digital-attendance/decisions/:id/review-request` +
  Admin/HOD approve/reject
- Settings: `POST /api/settings {digitalAttendance:{...,
  wrongPlaceFlagEnabled}}` (wrong-place flag default OFF)

## Rollback
Set `VERIFIED_DIGITAL_ATTENDANCE_ENABLED` to anything but `true` —
GPS endpoints refuse with 503 and Dynamic QR / QR card attendance
continues unchanged. Historical records are preserved.
