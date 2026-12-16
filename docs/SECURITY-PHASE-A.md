# RollSync — Phase A Security (2026-12-16)

Items 1–6 preparation. Owner decisions preserved: demo logins stay
public for Mam's testing until Abdullah decides; HODs are
college-wide; QR Cards stay; Dynamic QR active; GPS / fingerprint /
WhatsApp remain OFF; English UI; history preserved; no secrets in
the repo.

## 1. `ENABLE_DEMO_LOGINS` flag

- **Unset (default):** demo logins work exactly as before. Nothing
  changes for Mam's testing.
- **`ENABLE_DEMO_LOGINS=false`** (or `=0`) in Vercel env vars +
  redeploy: the seeded demo credentials stop working —
  Super Admin `admin` / seed password, teachers T-101…T-103 with
  seed passwords, seeded students (College Roll 232838…232845)
  with password = GC Roll. The login screen hides the demo box
  (via `/api/health` → `demoLogins: false`), existing sessions
  issued to a demo credential are refused, and demo-data reset is
  refused.
- **Rotated passwords are not demo logins.** If the Super Admin
  (or a teacher/student) has already changed the seed password,
  that account keeps working with the flag off — flipping the
  switch cannot lock the owner out of a rotated account. Before
  flipping it in production: rotate the Super Admin password,
  confirm a non-demo admin/HOD login works, then set the flag.
- **No weak seeding in production:** with the flag off and
  `MONGO_URI` set, a first-run/empty database is seeded WITHOUT
  demo accounts (structure/settings only), so no published
  credential is ever created. (A brand-new production database
  then needs its first admin created out-of-band — that is the
  point: no weak default.)
- Wrong passwords still get the generic 401 either way; the
  "demo logins are switched off" 403 only answers a *correct*
  demo credential, so the flag does not help enumerate accounts.

## 2. Browser cookie session + CSRF (Bearer kept for apps)

| Client | How it is recognised | Login response | Auth thereafter |
|---|---|---|---|
| Web browser | `X-RollSync-Client: web` (shipped client always sends it) | `rollsync_session` **HttpOnly** cookie (`Secure` on HTTPS, `SameSite=Lax`, `Path=/`, 30-day Max-Age) + readable `rollsync_csrf` cookie; **no token in JSON** | Cookie; mutations must send `X-CSRF-Token` matching the CSRF cookie (double-submit, constant-time compare) and an allowed/same `Origin` when present |
| Android APK / desktop | UA `RollSyncApp/x.y.z` / `RollSyncDesktop/x.y.z`, or `X-RollSync-Client: android\|desktop\|app` | Token in JSON (unchanged) | `Authorization: Bearer …` (unchanged; not ambient, so no CSRF) |
| Legacy header-less (backup script, curl, tests) | neither | Token in JSON + cookies set harmlessly | Bearer (unchanged) |

- The web client no longer stores the token in `localStorage`
  (profile only); session restore is `GET /api/auth/me`, which
  also re-issues the CSRF cookie if only it was cleared.
- Logout clears both cookies and deletes the server session.
- CSRF failure answers `403 { code: "CSRF_FAILED" }`.
- CORS now allows credentials for the existing origin allowlist
  only (same-origin use needs no CORS; the allowlist is unchanged).

## 3. Integration secrets encrypted at rest

- `SETTINGS_ENCRYPTION_KEY` (Vercel env var only): 32 bytes as
  64 hex chars (`openssl rand -hex 32`) or base64.
- With it set, the ZapClaw API key saved via Settings is stored
  as AES-256-GCM ciphertext (`enc:v1:…`, random IV, auth tag
  verified). A legacy plaintext key is migrated to ciphertext on
  the next settings save. The plaintext is never returned by any
  API — Settings/System Health expose only
  `whatsappConfigured`, `whatsappKeyEncrypted`,
  `whatsappKeySource`, `settingsEncryption`.
- `ZAPCLAW_API_KEY` env var, when set, overrides the stored key
  entirely (nothing secret in the database at all).
- **Without the key (today's production):** behaviour is exactly
  as before and the status honestly reports
  `settingsEncryption: "not-configured"` — nothing pretends to be
  encrypted. An invalid-length key reports `"invalid-key"`.
- **Losing the encryption key** makes a stored ciphertext
  unreadable (`whatsappKeySource: "stored-unreadable"`, WhatsApp
  treated as not configured); recovery is re-entering the ZapClaw
  key in Settings. Keep a copy of the key with the backup
  passphrase, outside the repo.

## 4. Dependencies

`npm audit`'s endpoint is policy-blocked in the ops sandbox
(403), so versions were checked against the registry directly
(`npm outdated` / `npm view`) and upgraded within the current
major: express 4.19.2→4.22.3, mongoose 8.5.1→8.24.15,
dotenv 16.4.5→16.6.1, cors 2.8.5→2.8.6, pdfkit 0.15.0→0.15.2,
vite 5.4.8→5.4.21, @vitejs/plugin-react 4.3.1→4.7.0
(root + server + client manifests kept in sync).
Breaking majors NOT taken (owner decision, separate phase):
React 19, Vite 8, Express 5, Mongoose 9, dotenv 18,
@vitejs/plugin-react 6. Re-run `npm audit` from a network that
allows it before the next release.

## 5/6. Duplicate audit + migration/rollback plan (prep only)

Nothing was migrated and no production index was added.

```bash
cd server
node scripts/duplicate-audit.js --file ~/workspace/rollsync-backups/<snapshot>.json
node scripts/migration-plan.js  --file ~/workspace/rollsync-backups/<snapshot>.json
```

Both are read-only on an exported copy (exit 1 = blocking
duplicates / gates not ready). On the 2026-12-16 backup copy:
**no blocking duplicates** (8 students, 3 teachers, 13 subjects,
153 lectures, 305 attendance; API-backup fidelity note: admins
are not exported, so admin checks saw 0 records). All 153
lectures are legacy (no period/time slot data).

The plan (printed in full by the script) covers: partial unique
indexes for College Roll / GC Roll / normalised email /
Teacher ID / admin login ID (blanks never clash, matching app
rules), and the lecture-identity v2 key adding the period/time
slot so the same subject+teacher+class can meet twice a day
without merging. Steps: owner approval → fresh verified backup →
clean duplicates by hand (never auto-merge history) → backfill
derived fields on a copy → dual-write deploy → create indexes
(v2 lecture index before dropping the old one) → live-verify
totals. Rollback: drop new indexes + previous build, or restore
the pre-migration snapshot; attendance history is never rewritten
in place.

## College name (owner, 2026-12-16)

Correct name: **Govt. Graduate College Samanabad Faisalabad** —
applied to site metadata, public pages, docs and defaults.
**Exception, by owner instruction:** the student ID card replica
(QR card screen + bulk ID-card PDF) still reads
"GOVT. POSTGRADUATE COLLEGE" and was deliberately NOT changed.
