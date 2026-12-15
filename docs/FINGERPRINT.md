# RollSync Fingerprint Attendance — Integration Guide

Status: **hardware-independent layer implemented, feature flag OFF.**
RollSync is **not fingerprint-ready** until a real 1:N reader is
connected, enrolled, tested and approved by the owner. QR attendance
remains the active method.

## Architecture
Student finger → 1:N fingerprint reader (templates stay in reader)
→ Local Scanner Service on teacher PC (vendor adapter,
`server/src/fingerprintAdapter.js`) → authenticated HTTPS →
RollSync backend → existing database → teacher dashboard/reports.
Raw fingerprint images/templates are never sent or stored; RollSync
stores only the reader's `biometricUserId` ↔ student mapping.

## What reader to buy (hardware requirements)
- True **one-to-many (1:N) identification** on-device (not only 1:1 verify)
- Documented **SDK/API** for Windows (or the teacher-PC OS), with
  enroll / identify / delete-template functions
- Template storage inside the reader or vendor secure module
- Capacity ≥ total students (plan 2–5× current strength), FAR/FRR specs published
- USB or Ethernet; vendor support + driver updates
Do not buy a reader without confirming SDK + 1:N in writing from the vendor.

## API (device → RollSync, HTTPS)
Headers: `x-device-id: FPD-n`, `x-device-secret: <shown once at registration>`
- `POST /api/fingerprint/heartbeat` → last-seen update
- `POST /api/fingerprint/events` body:
  `{ eventId, sessionId, biometricUserId, verified: true, timestamp }`
  Unique `eventId` = idempotent; timestamp must be within ±5 minutes
  (replay protection). Backend validates: flag on, device active +
  credential valid, session active + device assigned, lecture Open,
  enrollment Enrolled, student active + in class scope, no duplicate
  (unique lecture+student), approved leave never overwritten.
  Late threshold: `settings.fingerprintLateAfterMinutes` after lecture start.

## Admin / Teacher / Student UI
- Admin → Fingerprint Devices: register/activate/deactivate/revoke/
  rotate reader credentials; enrollment mapping + states
  (Not Enrolled / Pending / Enrolled / Failed / Revoked).
- Teacher → Fingerprint Attendance: start/end session for an open
  lecture, live counts + recent scans + rejection reasons.
- Student → Fingerprint: own enrollment status only.

## Attendance source
New records carry `attendanceSource`: Fingerprint / QR / Manual /
Leave. Historical QR records are preserved unchanged.

## Security & privacy checklist
- [x] No templates/images stored or transmitted
- [x] Device secrets hashed (SHA-256), shown once, revocable/rotatable
- [x] Replay protection + idempotent event IDs
- [x] Role-based access (teachers cannot enroll/manage devices)
- [x] Audit log: device, enrollment, session, marks, rejections
- [ ] Inform students / institutional biometric policy + consent
- [ ] Retention/deletion policy for reader templates on leaving
- [ ] Supervised alternative for failed scans (manual marking exists)

## Deployment / rollback
1. Buy compatible reader, confirm SDK. 2. Build Local Scanner
Service against adapter interface. 3. Pilot one classroom with
`FINGERPRINT_ATTENDANCE_ENABLED=true` in Vercel env. 4. Run the
20 acceptance tests with real hardware. 5. Owner approval →
fingerprint primary; only then disable new QR marking.
Rollback: set the flag OFF — QR/manual behaviour is unchanged;
fingerprint data is additive and can stay.
