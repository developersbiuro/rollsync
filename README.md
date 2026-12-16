# RollSync — Smart Attendance System

A lecture-wise smart attendance system for **Govt. Graduate College Samanabad Faisalabad**.
Students and teachers register once, every registered person gets a **personal QR ID card**, and
attendance is marked by **scanning that QR** in class. All data is saved **department-wise,
session-wise, shift-wise and subject-wise**.

**Stack (PaaS-based):** React.js + Vite (frontend) • Node.js + Express (backend) •
MongoDB Atlas (database, optional in demo mode) • hosted on Vercel (Platform as a Service).

---

## How attendance works

- A **class** = Department + Session + Shift. A class has **several lectures per day**.
- Each **lecture** = one Subject + the Teacher who teaches it.
- A teacher is **not** tied to one department or shift — one teacher takes 2–7 lectures a day
  across different departments, sessions, shifts and subjects (even 2 lectures of the same class).
- The teacher selects **Department + Session + Shift + Subject** in the Scanner Console, then
  scans students' QR cards (live camera, photo scan, or manual roster) — the scan marks
  attendance automatically for that lecture only.

## Portals

- **Super Admin** (Super Admin ID + password): full control over the whole college — not tied
  to any department, session or shift. Sees every department, student, lecture and report,
  manages teachers (add via Register, **reset a teacher's password**, remove a teacher),
  approves/rejects leaves, and can **reset the demo data** back to the original seed.
- **Teacher Portal** (Teacher ID + password): Dashboard with department/subject summaries,
  Registration (students, teachers, subjects — Department & Session are dropdowns with an
  "Other" option; a teacher's password is set at registration), printable QR ID cards,
  Scanner Console, Reports (daily register, per-lecture view, defaulters below 75%,
  today's absent list with WhatsApp alert links, CSV export), Leave approve/reject.
  A teacher can also **remove a student** (Register tab → Registered Students) — for a student
  who left the college or was registered by mistake; his QR card and all his attendance
  records are deleted with him. The Super Admin can remove students the same way.
- **Student Portal** (College Roll No + GC Roll No, no password — view only): own QR ID card
  with a **Print button** (the printed card carries the full college name at the top),
  overall and per-subject attendance %, today's lectures, calendar + lecture-by-lecture
  history, leave application form.

## Leave applications (international standard format)

Every leave application follows the general standard format of a formal application:
Applicant Name, Roll/ID (College Roll + GC Roll), Department, Session, Shift, **Semester**,
**Leave Type** (Sick Leave / Casual Leave / Emergency Leave / Other), From Date, To Date,
**Total Days** (auto-calculated), Reason, Contact Number during leave, Date of Application,
and **Status** (Pending / Approved / Rejected) with the **approver's name**. Teachers and the
Super Admin see each application in this full letter layout, not a one-line row.

On the student form, **Department**, **Session** and **Reason** are dropdowns (Department and
Session prefilled from the student's record), **Semester** is a dropdown (1st–8th), and the
Reason is picked from the standard list (Fever / Illness, Medical Appointment, Family Function,
Family Emergency, Personal Work, Other) with an optional free-text detail line. **Only students
submit leave applications**; teachers and the Super Admin can only view, approve or reject
them. **Printing is also the student's own action**: from the Student Portal he prints his own
QR ID card and his own submitted leave applications (as the formal letter) — there is no
teacher-side printing. Because the application is submitted **online**, the **Date of
Application is set automatically by the server at submission** (there is no date field to
fill) and the student's full name is applied as his **electronic signature**, stored on the
record with the signing timestamp and shown on the letter as "Electronically signed by
&lt;Student Name&gt; on &lt;date &amp; time&gt;". The **printed** copy is different on purpose:
instead of the electronic signature it carries blank **"Date: ________"** and
**"Signature: ________"** lines, so the student writes the date and signs by hand after
printing.

## Project structure

```
qattend-repo/
├── api/index.js       Vercel serverless entry → hands /api/* to the Express app
├── vercel.json        one-project deploy config (static client + /api function)
├── client/            React + Vite frontend
│   └── src/
│       ├── App.jsx            login gate + portal switch
│       ├── api.js             API helpers, dropdown lists, QR text, CSV export
│       └── components/
│           ├── Login.jsx          teacher / student / super admin login
│           ├── TeacherPortal.jsx  dashboard, register, QR cards, scanner, reports, leaves
│           ├── AdminPortal.jsx    super admin: everything + teacher management + demo reset
│           ├── StudentPortal.jsx  card, %, today's lectures, calendar, history, leave form
│           ├── LeaveLetter.jsx    the formal leave application letter (view + print)
│           └── QrCard.jsx         college-style ID card with real QR code
└── server/            Express API
    └── src/
        ├── index.js   all API routes (auth, registration, lectures, reports, leaves)
        ├── store.js   in-memory demo store, or MongoDB Atlas when MONGO_URI is set
        └── seed.js    demo data: 3 teachers, 8 students, ~13 days of lecture-wise history
```

## Setup & run

### 1) Server (API, port 5000)

```bash
cd server
npm install
npm start
```

### 2) Client (web app, port 5173)

```bash
cd client
npm install
npm run dev
```

Open **http://localhost:5173** — the dev server proxies `/api` to the Express server.

### 3) Database (optional)

Without any configuration the server runs in **demo mode** with in-memory seed data —
it works out of the box, and data resets when the server restarts.

For a permanent database, copy `.env.example` to `server/.env` and set your
MongoDB Atlas connection string:

```
MONGO_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/qattend?retryWrites=true&w=majority
```

With `MONGO_URI` set, the server loads data from Atlas (seeding it on first run) and
persists every change. If the connection fails, it falls back to demo mode automatically.

## Deploy on Vercel

The repo deploys as **one Vercel project**: the Vite client is built and served
statically, and `/api/*` requests run the same Express app as a serverless
function (`api/index.js` → `server/src/index.js`) on the same domain. The
`vercel.json` at the repo root already carries the build command and output
directory, so no project settings need changing.

1. Go to **vercel.com/new** and import this GitHub repository
   (leave the root directory as the repo root).
2. **No environment variables are needed** — without `MONGO_URI` the API runs
   in demo mode with the in-memory seed data, exactly like a fresh local run.
   (You can set `MONGO_URI` later, in Project → Settings → Environment
   Variables, if you want a permanent MongoDB Atlas database.)
3. Deploy — the app is live at `https://<project>.vercel.app`.

### Custom domain: qattend.malac.pp.ua

1. In the Vercel project, open **Settings → Domains → Add** and enter
   `qattend.malac.pp.ua`.
2. At the DNS host for `malac.pp.ua`, add the record Vercel asks for:

   | Type  | Name      | Value                  |
   | ----- | --------- | ---------------------- |
   | CNAME | `qattend` | `cname.vercel-dns.com` |

3. Wait until the domain shows **Valid Configuration** in Vercel (the HTTPS
   certificate is issued automatically). The app is then live at
   **https://qattend.malac.pp.ua**.

## Demo logins

| Portal  | Login | Details |
| ------- | ----- | ------- |
| Super Admin | Super Admin ID + password | **admin / Admin#123** |
| Teacher | Teacher ID + password | **T-101 / Ayesha#101** (Prof. Ayesha Khan — teaches 6 lectures across IT/CS/SE, Morning & Evening) • T-102 / Bilal#102 • T-103 / Fatima#103 |
| Student | College Roll No + GC Roll No (no password) | **232838 + 113536** (Muhammad Abdullah, IT, 2023-2027, Evening) |

Demo logins stay public for teacher testing until the owner decides
otherwise. The prepared switch is `ENABLE_DEMO_LOGINS=false` (Vercel
env var): seeded demo credentials then stop working and the login
demo box hides, while rotated (non-demo) passwords keep working.
Rotate the Super Admin password before flipping it. Browser
sessions use an HttpOnly cookie + CSRF double-submit (the installed
apps keep Bearer tokens), and integration secrets can be encrypted
at rest with `SETTINGS_ENCRYPTION_KEY`. Full detail:
[docs/SECURITY-PHASE-A.md](docs/SECURITY-PHASE-A.md).

## Notes

- Live camera scanning needs HTTPS (or localhost) and camera permission — on a phone,
  use the hosted page in Chrome. Photo Scan works everywhere.
- The QR on each ID card contains the student's complete data as text
  (name, both roll numbers, phone, department, session, shift), so a scan works
  even before the roster loads.
- Attendance percentage = (Present + approved Leave) ÷ total marked lectures × 100.
  Students below **75%** appear in the Defaulters list (Warning / Critical).

## Shared subjects, leave documents, daily maintenance (Phases 4+5)

- **Shared / common subjects:** a catalogue subject marked **Shared** (Academic
  Setup → Subjects) is ONE record that can be offered to classes of any
  department — e.g. THQ (Translation of Holy Quran) for BS-IT, BS-CS and
  BS English — restricted only by its programme applicability when listed.
  Normal subjects stay inside their own department; a shared subject's name
  and code cannot be duplicated/forked in another department.
- **Leave documents:** a student may attach one supporting document
  (PDF/JPG/PNG, max 5 MB, type verified server-side by content) to a leave
  application. Bytes live in the `leavedocuments` Mongo collection (no new
  paid service; free Atlas tier is 512 MB total, hence 5 MB/file, one per
  application, 20 per student). Only Admin/HOD, the assigned teacher and the
  owning student can download it; upload and access are audit-logged.
- **News / announcements:** news items accept a start date (scheduled —
  hidden and un-alerted until the start, then published + alerted once) and
  an expiry date (auto-archived on expiry, still visible in the manage
  list). Bell announcements accept start/expiry and auto-expire after
  30 days by default (audit retained).
- **Daily maintenance cron:** `vercel.json` schedules `GET /api/cron/daily`
  at 19:30 UTC (00:30 PKT): idempotent lecture generation from published
  timetable entries (one retry per entry, Admin/HOD in-app alert on
  failure), the news sweep, and announcement-expiry reporting. It requires
  the **`CRON_SECRET`** environment variable (Vercel sends it as
  `Authorization: Bearer …`); without it the endpoint answers 503 and does
  nothing. The secret is never committed. Honest free-tier limits: Vercel
  Hobby cron runs at most once per day and the exact minute can drift
  within the hour — generation-on-read remains the fallback between runs.
  The API function region is pinned to `bom1` (Mumbai, beside the Atlas
  cluster) to cut login/dashboard round-trip latency.
