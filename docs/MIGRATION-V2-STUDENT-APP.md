# DB Migration v2 + Student App (owner-approved 2026-12-16)

## Migration (runs idempotently at boot, `server/src/records.js`)
- Fresh backup before: `rollsync-backup-2026-12-16T18-21-07-526Z.json`
  (API mode; duplicate audit clean, all gates READY).
- Lecture identity v2: `slotKey` backfilled (period, else start time,
  else `''` legacy), `uniq_lecture_identity_v2` created, old 7-field
  index dropped. Same subject+teacher+class twice a day = two lectures.
  Legacy no-slot marking lookup still finds the scheduled lecture.
- Identity collections `students` / `teachers` / `admins` (identity
  fields only, never password hashes) with unique indexes:
  college roll, GC roll (partial), emailNormalized (partial),
  teacherId, loginId. Main document stays source of truth; mirrors
  sync at boot, so MongoDB rejects duplicate identities at sync as
  well as the app-level guards.
- Digital collections `attendancedecisions`, `attendancecheckins`,
  `attendancechallenges`, `studentdevices` with the plan's unique
  indexes. GPS/digital attendance remains OFF.
- Rollback: drop the new indexes/mirror collections, redeploy the
  previous lecture key; `slotKey`/`emailNormalized` are additive.
  Full rollback: restore the pre-migration backup. Attendance and
  lecture history are never rewritten or deleted.

## Student APK + staff entrance
- Student-only app: package `com.rollsync.student`, v1.0.0 (code 1),
  signed with the existing RollSync release keystore (same key as
  `com.rollsync.app`, so future student updates install over).
  Download: `/RollSync-Student.apk` (primary on /download).
  UA `RollSyncStudent/1.0.0`; update check reads
  `/api/app/version` → `androidStudent`. Staff sessions are refused
  inside it; login shows Student tab only.
- Existing all-role APK `com.rollsync.app` v1.0.6 unchanged at
  `/RollSync.apk` (secondary "Staff / All-Role App" on /download);
  existing installs and their update path are untouched.
- Web staff entrance: `/admin` accepts Admin/HOD + Teacher, refuses
  student accounts with a clear message. `/login` keeps all tabs.
