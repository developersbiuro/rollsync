# Phase B — Timetable Approval, Makeup/Reschedule, Teacher Leave, GPS Fail-Closed

Dynamic QR remains the selected attendance method. Verified Digital
Attendance (GPS) and fingerprint attendance remain **OFF** by default;
this phase hardens them, it does not enable them.

## 7. Timetable approval queue

Draft entries carry `approvalStatus`: `not-submitted` → `pending` →
`approved` / `rejected`, with submitter, approver/rejecter, decision
reason and full `approvalHistory`.

- `POST /api/timetable/submit-approval` `{ ids, reason? }` (Admin/HOD)
- `POST /api/timetable/approval-decision` `{ ids, action: "approve"|"reject", reason }`
  (Admin/HOD; rejection requires a reason; approval re-runs conflict
  validation, so a conflicted entry cannot be approved)
- `GET /api/timetable` returns `approvalQueue` (pending entries) and
  `approvalRequired`.
- **Pending/rejected entries can never publish** — an explicit publish
  selection containing one is refused (409 `APPROVAL_REQUIRED`);
  publish-all skips them and reports `skippedApproval`. Publications
  stamp the approvals (status, decided-by) into the publication record.
- Editing a pending/approved/rejected entry voids the decision back to
  `not-submitted` (history preserved).
- Backward compatibility: a never-submitted draft may still publish
  directly while `TIMETABLE_APPROVAL_REQUIRED` is off, so the existing
  Admin/HOD workflow is unchanged. Set
  `TIMETABLE_APPROVAL_REQUIRED=true` (owner decision) to make approval
  mandatory for every draft. Already-published entries are untouched.

UI: Timetable Management shows the approval queue, pending/approved/
rejected chips, submit/approve/reject actions and rejected reasons.

## 8. Makeup / reschedule lectures

- `POST /api/lectures/makeup` — teacher (own assigned scope) or
  Admin/HOD (chosen teacher). `basedOnLectureId` or explicit scope;
  reason required; teacher/class/classroom-ID conflict checks;
  audit + teacher/class notifications. Makeup lectures are marked
  `kind: "makeup"` with `makeupOf` / `makeupReason`.
- `POST /api/lectures/:id/reschedule` — Admin/HOD only. Scheduled,
  unmarked lectures only; conflict-checked; the original slot is
  preserved in `rescheduleHistory`; audit + notifications.
- Screens: My Lectures → **Makeup**, **Reschedule** (Admin/HOD) /
  **Request Reschedule** (teacher).

Note: the lecture identity key (date+class+subject+teacher) cannot yet
hold the same subject twice in one day; a same-day makeup for a subject
already lectured that day is refused with a plain explanation until the
owner-approved slot-aware identity migration runs.

## 9. Teacher leave + rescheduling requests

- `GET/POST /api/teacher-leaves`, `POST /api/teacher-leaves/:id/withdraw`
  (teacher self-service; affected lectures computed server-side;
  overlapping pending/approved leave refused; substitute validated).
- `POST /api/teacher-leaves/:id/decision` (Admin/HOD): approve/reject
  (rejection remarks required), set coverage note + substitute.
  Approval marks teacher attendance **Leave** for dates not already
  marked (existing Present/Late/Absent marks are never overwritten;
  skipped dates are reported). Teacher + substitute notified; audited.
- `GET/POST /api/lecture-reschedule-requests`,
  `.../:id/withdraw`, `.../:id/decision` — teacher requests a move of
  his own Scheduled lecture (conflict pre-check, one pending request
  per lecture); Admin/HOD approve (re-checked at decision time) or
  reject with remarks.
- Screens: teacher **My Leave & Reschedule**; Admin/HOD **Leaves** tab
  shows the teacher-leave + rescheduling-request queues above student
  leaves.

## Final-audit fixes (GPS / digital attendance, still OFF)

- **Fail-closed:** only `geofence.result === "inside"` can produce
  *Digitally Verified*. `not-configured` / `ambiguous` / `missing` /
  `inconclusive` / `stale` / boundary / poor-accuracy all stay
  **Pending** (regression-tested). Participation confirmation can no
  longer override a non-inside GPS result.
- **Classroom unique-ID matching:** geofences bind to `roomId`;
  matching uses the session/lecture `roomId` only — no room-name, no
  department fallback. A second active fence for one classroom is
  refused; several active fences (legacy data) evaluate `ambiguous` →
  Pending. Legacy fences without `roomId` are inert until an Admin
  binds them (Edit geofence → classroom + reason). Timetable entries,
  generated lectures and room conflicts also carry/compare `roomId`
  (`resolveRoomRef`: unknown ID or ambiguous bare name refused).
- **One GPS policy everywhere:** `distance + accuracy <= radius`,
  accuracy `<= 5 m`, fix age `<= 30 s` — enforced in evaluation,
  clamped in settings, validated in the client before signing.
- **Location-bound signature:** the device signs
  `challenge:loc:SHA256(canonical location)`; a swapped location fails
  `BAD_SIGNATURE`. Legacy unbound signatures are refused (safe: the
  feature is off, no live client depends on them).
- **Privacy:** raw student coordinates are never stored (legacy
  `lastCheckInLocation` is purged on sight). Impossible-movement
  detection uses classroom-centre distance + elapsed time only.
- **Attestation** is reported honestly as `not-configured` (Limited
  Trust) in status + decision evidence — never as proof.
- **Concurrent check-in:** per-student in-process lock + idempotency
  replay; official attendance already has the DB unique index.
  Cross-instance uniqueness for digital records needs the
  collections/index migration in `server/src/migrationPlan.js`
  (prep-only; duplicate-audit gates in `duplicateAudit.js`) — **not**
  run in production without owner approval and a fresh backup.
- `Permissions-Policy: geolocation=(self)` on the site and API
  (camera stays `(self)`, microphone off).
- Subject catalogue is university-wide: Name + Code + Type + Credit
  Hours, department optional on create (both APIs) and clearable on
  edit.

Tests: `server/test/phase-b.test.js` (approval, room-ID conflicts,
subject catalogue, makeup/reschedule/requests/leave, GPS fail-closed,
participation bypass, concurrent check-in, headers, role boundaries)
plus updated `digital-attendance.test.js`.
