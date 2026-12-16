# Phase C — UX (10–12) + Operations (13–16)

Settled decisions unchanged: Dynamic QR is the selected attendance
method; Verified Digital Attendance (GPS) and fingerprint stay
**OFF**; HODs are college-wide; QR Cards stay; fixed app text is
English; the humanized Tailwind design stays; demo logins are
controlled only by the `ENABLE_DEMO_LOGINS` flag; the college name
is Govt. Graduate College Samanabad and the ID-card design is
unchanged. No production migration was run.

## 10. Server-side pagination + sorting

Shared helper `server/src/pagination.js`. Rule: **opt-in only** —
with no page parameters every endpoint returns its historic shape
and order; unknown sort fields are ignored, never an error; page
sizes are capped. Every paginated response also carries
`total / page / pageSize / totalPages`.

| List | Endpoint | Sort fields | UI |
|---|---|---|---|
| Students | `GET /api/students?page&pageSize&sort&order` | name, collegeRoll, department, session, semester, shift | Register table (25/page) |
| Attendance records | `GET /api/reports/query?page&pageSize&sort&order&search` | date, studentName, subject, status, collegeRoll, teacherName | Attendance Records (50/page, newest first) |
| Audit logs | `GET /api/audit?page&pageSize&sort&order` (+ legacy `limit/offset`, default newest-first 500) | at, actorName, type | Audit Log (50/page; type filter now server-side) |
| Lectures | `GET /api/lectures/mine?page&pageSize&sort&order` (+ legacy `limit`) | date, subject, startTime, department, teacherName | Lectures / My Lectures (50/page) |

Attendance records note: pagination/search/sort apply **only to
the detailed rows**. Summary, teacher-wise, monthly, semester-wise
and totals always cover the full filtered result, and callers that
send no page parameters (Reports Center groupings, exports) get
the exact historic response. Lectures are sliced **before** the
marked/total enrichment, so a page costs one page of lookups.
Role guards are unchanged (students: staff only, teacher-scoped;
audit: Admin/HOD only) and are regression-tested.

Shared UI: `PaginationControls` in `client/src/components/ui.jsx`
(Prev/Next, page size 10/25/50/100, sort select, "Showing X–Y of
Z").

## 11. Modal focus-trap, toast stacking, URL deep links

- `useFocusTrap` + shared `Modal` (`client/src/components/ui.jsx`):
  Tab cycles inside the dialog, Escape closes, initial focus moves
  in, focus returns to the opener on close. Wired into: Help
  guides, the iPhone install steps, the photo cropper, the
  student delete-confirm, reset-code and student-edit dialogs
  (the last three now use the shared `Modal`). No other fixed
  overlays remain in the client (verified by grep); native
  `window.prompt/confirm` flows are unchanged. The
  global Escape handler also covers `.help-overlay`.
- Toasts: `ToastProvider` stacks up to 4 (newest on top,
  auto-dismiss 5 s / 8 s for errors, `aria-live`, manual dismiss).
  Legacy code can fire one via
  `window.dispatchEvent(new CustomEvent('rollsync-toast', {detail:{message,type}}))`
  or the exported `toast()` helper. Currently wired: back-online
  notice, audit CSV download. Inline success/error banners remain
  as they were (they sit next to the form that produced them).
- Deep links: **hash routing** inside the portal —
  `#/admin/audit`, `#/teacher/lectures`, `#/student/attendance`,
  `#/admin/students`, `#/admin/subjects`, etc. (one per sidebar
  item). Sidebar/bottom-nav/notification navigation writes the
  hash; Back/Forward and refresh land on the right section.
  Role guard: a link naming another role's section (or an unknown
  section, or HOD Management for a non-Super-Admin) falls back to
  the signed-in user's own dashboard; the API still enforces every
  permission server-side. Hash (not pathname) is deliberate: the
  public routes (`/`, `/about`, …, `/login`, `/download`), the
  APK WebView and the desktop app are untouched — no server
  rewrites, no pathname changes.

## 12. Tailwind migration (progressive, honest remainder)

Tailwind v4 utilities (theme tokens in `client/src/tailwind.css`,
**no Preflight** — `styles.css` remains the base design system and
is still imported; nothing was removed blindly).

Converted in this phase (highest-traffic surfaces):

- New shared primitives (`ui.jsx`): modal, toasts, pagination.
- Login: all inline styles → utilities (spacing identical).
- Audit Log + Attendance Records: filter rows, table wrappers,
  pagination/sort controls.
- Notifications page rows; Lectures filter row; student-delete
  modal; photo-cropper overlay.

Remainder (documented, not hidden): the design-system classes in
`styles.css` (~1,966 lines: shell/sidebar, hero/stat cards,
tables, chips, timetable grid, QR card, public site, reports
`.rc-*`) still carry most screens — AdminPortal and TeacherPortal
alone hold ~260 inline-style spots between them. These are
deliberately **not** mass-converted: they encode the settled
humanized design, and a blind class swap risks visual regression
with no browser available here to screenshot-verify. Convert
screen-by-screen with a visual check each time; new surfaces
should be Tailwind-first.

## 13. Email — clear failures, honest SMTP status

- `mailer.status()`: `{ configured, missing: [env names], host,
  port, secure, user (masked), from (masked) }` — never a secret
  value. Surfaced in `GET /api/auth/mfa/status`, the
  email-setup-pending 503 body, System Health
  (`GET /api/admin/storage` → `readiness.emailStatus`), and the System
  Health card now names exactly which variables are missing.
- `mailer.friendlyError(err)`: one clear sentence per failure kind
  — not configured, sign-in rejected (535/App Password), cannot
  reach server (DNS/refused), timeout, recipient refused (550),
  TLS mismatch — used by MFA enrolment/send-code and the
  setup-pending response. Raw SMTP replies stay in audit/logs.
- **Real inbox test: PENDING owner step.** No `SMTP_*` variables
  exist in this sandbox (checked), so no real email could be sent
  or received here. The not-configured path is live-tested
  (honest 503, `emailSetupPending: true`, nothing pretend-sent).
  Owner step: set `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`,
  `SMTP_USER` and `SMTP_PASS` (Gmail **App Password**) in Vercel,
  then request one Forgot-Password OTP and confirm inbox delivery
  (check Spam once). Until then Forgot Password / MFA / HOD and
  teacher reset OTPs stay paused with the assisted-recovery
  fallback — exactly as the UI says.

## 14. Health / monitoring + free-tier limits

- `GET /api/health` verified and enriched: `ok, app, date, db,
  demoReset, demoLogins` (unchanged) plus `uptimeSec`,
  `emailConfigured` (boolean only) and `monitoring { requests,
  errors5xx, lastErrorAt, webhookConfigured }`.
- `server/src/monitoring.js`: every server error is one structured
  JSON log line (searchable in Vercel logs, no paid service);
  optional `ERROR_WEBHOOK_URL` POSTs the same **redacted** event
  (method, path without query string, status, scrubbed message —
  no bodies/headers/tokens/personal data), fire-and-forget with a
  3 s timeout. Per-instance counters feed health + System Health
  and are labelled as resetting on cold start — not durable
  metrics. The error tail reports through it; 4xx/5xx are counted.
- Note: Vercel Hobby runtime-log retention is short (~1 hour per
  current plan docs) — for durable error history set
  `ERROR_WEBHOOK_URL` to a receiver the owner controls.

### Free-tier limits and upgrade triggers

Figures checked 2026-12-16 against current plan documentation
summaries; treat as **estimates — verify in the Atlas/Vercel
dashboards before paying for anything**.

**MongoDB Atlas M0 (free):** 512 MB storage (data + indexes,
uncompressed), 100 operations/second, 500 connections, 10 GB in +
10 GB out per rolling 7 days, one free cluster per project,
paused after ~30 days with no connections, no automated backups.

**Vercel Hobby (free):** 100 GB fast data transfer/month, 10 GB
fast origin transfer, 1M CDN requests, 1M function invocations,
4 CPU-hours active CPU, 360 GB-hours provisioned memory, 300 s
max function duration, cron at most once/day (fires within the
hour), ~1 hour runtime-log retention, 100 deployments/day.
Hobby is also **personal/non-commercial use only** in Vercel's
terms — a college production deployment should confirm plan
eligibility with the owner; that is a terms question, not a
technical limit, and no change was made here.

Upgrade triggers (act when any is hit, in this order):

1. Atlas storage > ~400 MB (80% of 512 MB) or sustained throttling
   at 100 ops/s during class hours → Atlas Flex (next tier up).
2. Vercel usage > ~80% of any monthly allowance (watch Active CPU
   and function invocations first — every API call is an
   invocation) → Vercel Pro.
3. Need cron more often than daily, log retention beyond an hour
   without a webhook, or a second region → Vercel Pro.
4. Any real-data go-live decision: automated backups (Atlas paid
   tier) or keep the existing scheduled encrypted backup job
   verified in System Health — M0 has none built in.

## 15. Browser tests + APK inspection

- **Edge/Firefox: PENDING — no binaries in this sandbox**
  (`firefox`, `microsoft-edge`, `google-chrome`, `chromium` all
  absent; only `unzip`/`openssl` available). Nothing was claimed
  as browser-tested. The client production build passes and the
  new UX is source-asserted in tests; a real Edge + Firefox pass
  (login, hash deep link refresh, modal Tab trap, pagination)
  still needs a machine with those browsers — owner's laptop is
  the natural place.
- **APK binary inspection** (`client/dist/RollSync.apk`, identical
  md5 to `rollsync-apk-build/out/RollSync.apk`; no
  aapt/apksigner in sandbox, so manifest/dex/cert were read with
  unzip + strings + openssl):
  - Package `com.rollsync.app`, versionCode **7**, versionName
    **1.0.6** (matches `/api/app/version` android block and the
    `RollSyncApp/1.0.6` WebView UA in the dex).
  - minSdk 24, targetSdk 34, `usesCleartextTraffic=false`.
  - Permissions: INTERNET, ACCESS_NETWORK_STATE, CAMERA,
    READ_MEDIA_IMAGES, READ_MEDIA_VIDEO,
    READ_EXTERNAL_STORAGE (maxSdk 32), REQUEST_INSTALL_PACKAGES,
    POST_NOTIFICATIONS, RECEIVE_BOOT_COMPLETED. No location, no
    microphone, no contacts/SMS.
  - Signing: v1+v2+v3 (`X-Android-APK-Signed: 2, 3`), RSA-2048,
    SHA256withRSA, subject/issuer
    `C=PK, ST=Punjab, L=Faisalabad, O=Muhammad Abdullah,
    OU=RollSync, CN=RollSync`, valid 2026-12-11 → 2054-04-28.
    SHA-256 of the APK file:
    `f94b0879b229eff6fdf9b2fb1519a2c0dc59f76d55f98b7ad8517856f4fe9fce`.
  - WebView (source + dex agree): JavaScript + DOM storage on,
    file access **off**, content access on, SSL errors always
    cancelled (never proceed), camera permission granted
    video-only and only to the RollSync host, update check
    against `https://rollsync.malac.pp.ua/api/app/version`.
  - Flag for owner (not changed): `android:allowBackup="true"` —
    consider `false` in a future APK build so app data (session
    token storage) is excluded from device backups. Needs a new
    signed build + version bump; do it with the next APK release.

## 16. Desktop updater v1.0.5 — verified in code + endpoint

- `GET /api/app/version` (public, `Cache-Control: no-store`)
  returns `desktop: { version: '1.0.5', downloadUrl:
  'https://rollsync.malac.pp.ua/RollSync-Setup.exe' }` and the
  Android block above — contract-tested.
- Desktop source (`rollsync-desktop/main.js`, package version
  1.0.5) contains the 100%-download fix: inactivity timeout (90 s,
  reset per chunk) instead of a fixed socket timeout; completion
  decided by byte count vs Content-Length; stream errors after
  the full body arrived are ignored once flushed; unique temp
  filename (antivirus lock avoidance); installer verified (MZ
  header + size, ~15 s retry while AV scans); launch retried
  once; failures logged to `update.log` and shown with the real
  reason plus Try Again / Open Download Page.
- Not re-tested on a real Windows machine in this sandbox — the
  code path and version contract are verified; the install-over
  behaviour remains as previously owner-tested for v1.0.5.

## Tests

- New: `server/test/phase-c.test.js` — 9 tests (pagination helper,
  students/audit/lectures/records pagination+sorting+role guards,
  email status/messages, health/monitoring redaction, updater
  contract, client source assertions for 11–12).
- Client production build (`npm run build`) passes; Tailwind
  utilities verified present in the CSS bundle.
- Full suite: **before 227/228, after 236/237** (+9 Phase C
  tests). The single failure in both runs is the pre-existing
  `phase10c assignments` assertion (expects subject
  "Programming Fundamentals" for seed `SUB-2`, which is
  "Database Systems" in `seed.js`) — verified failing identically
  on the pre-Phase-C code and recorded in the checklist since
  Phase A; not changed here. Client build `index-C4lDV9p1.js`.
