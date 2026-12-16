# RollSync Verified Digital Attendance — Architecture & Activation Guide

Status: **enabled in production by owner decision (2026-12-17)**
(`VERIFIED_DIGITAL_ATTENDANCE_ENABLED=true` in Vercel). Dynamic QR
and QR ID cards remain fallback attendance methods.

## Automatic session, student taps Check In (owner, final)
1. Teacher opens/starts the lecture and allows **foreground**
   location permission in the classroom.
2. Backend creates the GPS session automatically and notifies
   enrolled students. The **10 m radius is created from the
   teacher's location** (fresh fix, accuracy 5 m or better). A
   pre-configured classroom centre is **fallback only**.
3. **Attendance does not mark itself on app open.** The student
   opens RollSync and taps **Check In**; only then is his
   foreground location read (no background tracking).
4. Backend verifies identity, registered device, signed one-time
   challenge, enrollment, session and GPS: Verified iff accuracy
   <= 5 m, fix age <= 30 s and distance + accuracy <= 10 m from the
   teacher centre. It then records Present/Late automatically.
5. Teacher location unavailable/poor: session opens, centre stays
   Pending, Admin/HOD are alerted, student check-ins stay Pending
   (fail-closed), and the teacher uses **Retry / Update Lecture
   Location** while the lecture is active (audited). Centre
   coordinates are never exposed in API views; student coordinates
   are never stored.
6. Closing the lecture closes the session. Pending decisions stay
   Pending for review — never auto-absent/fraud.

## Honest capability boundary
Verified Digital Attendance verifies the student account, the
registered device credential and a signed one-time challenge. It does
**not** prove physical classroom presence and is not fraud-proof: a
student who lends his registered, unlocked device to a friend can
still be checked in by that friend. Reports keep the evidence source
(Digital Check-in + Device Authentication + App Attestation +
Participation Challenge) separate from the policy attendance status.

## What is implemented
- **StudentDevice**: one active primary device per student; statuses
  Pending / Active / Limited Trust / Revoked / Suspended. Only the
  ECDSA P-256 / Ed25519 **public** key is stored; the private key
  stays on the device (Android Keystore / iOS Secure Enclave in a
  native build; WebCrypto in the current web/Android shell).
- **Replacement/recovery**: registering a second device creates a
  Pending device + recovery request; Admin/HOD approval revokes the
  old device and activates the new one. Rejection revokes the
  pending device. Every step is audited and the student is notified.
- **Lecture sessions**: teacher (assigned-only) or Admin/HOD starts
  one session per lecture/date from the timetable lecture; closing
  ends check-in. Pending decisions stay Pending for review — never
  auto-converted to absent/fraud.
- **Check-in**: server issues a one-time challenge bound to student +
  device + lecture + session with expiry; the app signs it; the
  server verifies signature, enrollment scope, session, device
  status, replay and idempotency key before deciding.
- **Decision engine**: Pending / Digitally Verified / No Check-in /
  Rejected / Exception / Under Review. Digitally Verified writes the
  official attendance record (source `Verified Digital Attendance`,
  Present/Late by the existing late policy) unless policy
  `countsAsPresent` is off; approved Leave is never overwritten
  (decision becomes Exception).
- **Participation challenges**: optional, configurable count
  (Settings → digitalAttendance.participationChallenges). Teacher
  issues, student signs in-app; missing response stays Pending.
- **Teacher monitor**: live decision counts + list, no per-student
  manual verification. **Admin/HOD**: device counts, recovery queue,
  revoke, decision review with reason.
- **Audit/security events**: device registration/replacement/
  revocation, check-in accepted/rejected, participation, decision
  review — append-only audit, no key/signature material logged.
- **Student screens**: Digital Check-in (device status, today's
  eligible lectures, Check In, confirmation prompts) in the student
  portal / Android app shell, alongside My Timetable, My Subjects,
  My Attendance, My QR Card and profile.

## Attestation — NOT completed (accounts + native builds required)
`server/src/attestation.js` defines the verifier interfaces and
returns `not-configured` (Limited Trust tier) until real credentials
and builds exist. It never fakes an accepted verdict.
- **Android Play Integrity** needs: Google Play Console app,
  Play Integrity API on a Google Cloud project, service-account
  credentials (`PLAY_INTEGRITY_PACKAGE_NAME`,
  `PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON`), and a Play-distributed
  native/Flutter/React Native build requesting tokens bound to the
  server nonce. Tiered trust (basic/device/strong integrity); older
  genuine devices are not auto-rejected.
- **iOS App Attest** needs: Apple Developer account, App Attest
  entitlement in a native iOS build, Team ID + Bundle ID
  (`APP_ATTEST_TEAM_ID`, `APP_ATTEST_BUNDLE_ID`,
  `APP_ATTEST_ENVIRONMENT`), server validation against Apple's root
  CA with assertion counters. **No iOS app can be built or verified
  in the current environment** (no macOS/Xcode/Apple account).
- Policy `attestationPolicy: 'required'` keeps decisions Pending
  until attestation is accepted; default `limited-allowed` verifies
  on device signature with the attestation gap recorded as evidence.

## API summary
- `GET /api/digital-attendance/status`
- `POST /api/digital-attendance/devices/register` (student)
- `POST /api/digital-attendance/devices/:id/revoke` (own student / Admin-HOD)
- `GET /api/digital-attendance/devices` (Admin/HOD dashboard)
- `POST /api/digital-attendance/recovery/:id/approve|reject` (Admin/HOD)
- `POST /api/digital-attendance/sessions` · `POST .../sessions/:id/close`
  · `GET .../sessions/:id/status` (teacher assigned-only / Admin-HOD)
- `GET /api/digital-attendance/eligible` (student)
- `POST /api/digital-attendance/check-in/challenge` → `{challengeId, message, expiresAt}`
- `POST /api/digital-attendance/check-in` `{challengeId, signature, idempotencyKey, attestation?}`
- `POST /api/digital-attendance/participation/issue` (staff) ·
  `GET .../participation/pending` · `POST .../participation/respond` (student)
- `POST /api/digital-attendance/decisions/:id/review` (Admin/HOD, reason required)
- Settings: `POST /api/settings {digitalAttendance:{participationChallenges, challengeExpirySeconds, attestationPolicy, countsAsPresent}}`

## Activation checklist (pilot → production)
1. Build native student app (Flutter/React Native) with Keystore /
   Secure Enclave keys, passkey/device-PIN unlock, push prompts.
2. Play Console + Play Integrity; Apple Developer + App Attest;
   wire and test `attestation.js` on real devices (genuine, tampered,
   rooted/emulator, replay, counter cases).
3. `VERIFIED_DIGITAL_ATTENDANCE_ENABLED=true` set in Vercel
   production by owner decision; run the real-phone classroom
   test (teacher centre + student tap) and watch Pending rates.
4. Owner approval → gradual rollout. Dynamic QR / QR cards stay
   available as fallback; historical QR records are preserved.
5. Rollback: set the flag to anything but `true` — endpoints refuse
   with 503 and QR attendance continues unchanged.

## GPS classroom geofence
Admin-configured classrooms (`/api/digital-attendance/geofences`):
name, building, floor, room, latitude, longitude, radius (default
10 m), department, policy (required/optional), Active/Inactive.
Lecture matching: room first, then department. The student app reads
foreground location only at check-in (permission explanation shown;
no background tracking). Server haversine distance; accuracy policy
configurable (`digitalAttendance.geofence`): <=10 m normal,
10-25 m Pending, >25 m inconclusive Pending; stale fixes rejected
asking for a fresh fix; mock-location and impossible-movement flags
go to Under Review; outside a required geofence is Rejected; missing
location under a required policy is Pending. Decisions store
distance + accuracy + result only — raw coordinates are not retained
(device keeps only its last check-in point, overwritten, for the
movement check). Indoor GPS is imprecise and can be spoofed on some
devices: geofence evidence supports, never proves, presence. Same
Enabled by owner 2026-12-17; real-classroom phone pilot still recommended (indoor GPS accuracy varies).

## Final GPS workflow (owner, exact)
Reference point = classroom CENTRE pin, set in Academic Setup →
Classrooms (centre latitude/longitude, radius default 10 m, circle
preview, "Use My Current Location as Centre") or as a named
geofence in Student Devices. Radius/centre changes require a reason
and are audited. Preferred accuracy <= 5 m, freshness <= 30 s
(configurable). Decision, server-side:
- **Digitally Verified** iff accuracy <= 5 m AND fresh AND
  distance + accuracy <= radius. Wording: "Location-based
  attendance verified".
- **Pending** if accuracy > 5 m, boundary overlap
  (distance - accuracy <= radius < distance + accuracy), stale or
  unavailable fix.
- **Outside Geofence** iff fresh + sufficient accuracy AND
  distance - accuracy > radius.
- **Rejected** is reserved for security failures (bad signature,
  replay, revoked device, ineligible lecture).
- Mock location / impossible movement / approved-leave conflict:
  **Exception Under Review**. No check-in after closure:
  **No Check-in** (review path).
Timing (server time, configurable `checkInWindow`): check-in opens
5 minutes before lecture start, normal check-in closes 15 minutes
after start. Review-request workflow: student requests review with
a reason (Pending/Outside/Exception), Admin/HOD approves
(→ Digitally Verified + attendance record) or rejects; audited and
student notified.
