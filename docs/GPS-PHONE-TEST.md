# RollSync GPS Digital Check-in — Manual Phone Test Script

Status: **NOT RUN** (written 2026-12-19, Phase 2). No result in this
file has been observed on a real phone yet. Do not mark any step
passed from server tests, a desktop browser, or an emulator — only
from the installed Student app / teacher phone in a real classroom.
The Android wrapper is not in this repository, so wrapper behaviour
(permission dialogs, WebView geolocation) could not be tested here.

Record for each run: date/time (PKT), teacher phone model + Android
version, student phone model + Android version, app version shown
in-app, classroom/hall, radius chosen, centre accuracy shown, and
the exact result wording on each screen. Screenshot failures.

## Before starting
1. Teacher and at least 3 students signed in on their own phones.
   Each student mobile bound to that one student only.
2. Location ON, Precise location allowed for RollSync (not
   Approximate). Note what the built-in Android dialog shows.
3. One desktop/laptop browser signed in as teacher (no GPS) for
   the fallback-only test.

## A. Open flow, radius, centre accuracy (G1/G2/cross)
1. Teacher opens a lecture from My Lectures. Confirm the radius
   selector is visible before opening, default 10 m; choose 20 m
   for this run.
2. Allow location in the built-in dialog. Confirm the opened
   message shows centre accuracy in metres and the 20 m radius.
3. If centre accuracy is over 30 m, confirm a warning is shown but
   the lecture still opens (refusal is only over 150 m).
4. In Digital Check-in monitor, confirm centre accuracy, source
   label and the radius + allowance = effective badge are shown,
   and the rotating QR is beside the monitor.
5. Tap Retry / Update Lecture Location with location permission
   denied. Confirm the last good centre is preserved and the
   message says so; students can still check in.
6. Desktop test: open another lecture from the desktop browser
   with no location. Confirm it opens labelled fallback-only
   (Dynamic QR / manual, GPS centre Pending), not blocked.
7. Admin/HOD in the room sets the centre from his own phone
   (Digital Check-in / centre update). Confirm source reads
   Admin/HOD opener location and students can then check in.

## B. Student check-in states (G5)
For each state, tap Check In and record the exact message; the
result must stay Pending (never Absent, never Present):
1. Location OFF. 2. Permission denied. 3. Approximate location
   (accuracy roughly over 500 m — message must hint at Precise).
4. Indoors far from a window until GPS times out / stays poor
   (over 150 m). 5. Normal in-class tap: Verified + Present/Late.
Confirm the app samples for a few seconds and uses the best fix
(accuracy improves while waiting), and no custom grey permission
box appears — only Android's built-in dialog, one at a time.

## C. Outside, attempts, review (G6/G7)
1. One student taps Check In from outside the building: result
   wording must say location *appears* outside and is not proof
   of absence, with QR / Request Review options.
2. Repeat Outside taps: at the 3rd Outside, teacher + Admin/HOD
   get one repeated-outside alert. At 5 total GPS attempts the
   next tap is refused with the attempt-limit message pointing to
   QR/manual/review.
3. Teacher opens Pending GPS Review: the student is listed with
   attempts and radius/allowance badge. Confirm Present with a
   reason; student sees confirmed, record shows manual confirm
   (not GPS-verified).
4. Bulk: select two Pending students, Confirm Selected Late with
   one reason. Confirm both records and audit entries.
5. A student on approved Leave stays Leave after a confirm
   attempt. A Digitally Verified student cannot be downgraded.

## D. Close, reopen, purge (G11/G14)
1. Close the lecture. Confirm session closed; Pending stays
   Pending. Close again — no error, already closed.
2. Reopen same day with a fresh location and a different radius.
   Confirm a fresh GPS session (students see Check In again),
   centre accuracy shown again, old attempts still counted.
3. Confirm no screen or API response shows centre coordinates.

## E. Proxy and binding sanity (G13)
1. Second student tries to log in / check in on a bound mobile:
   refused, teacher/Admin alert names both students. Repeat
   twice more within 10 minutes: alerts aggregate (count shown),
   no notification spam.
2. Dynamic QR fallback still marks a student whose GPS stays
   Pending; QR ID card still works. Attendance is online-only:
   aeroplane mode gives an honest offline message, no fake mark.

## F. Laptop opener + phone-assisted centre (2026-12-20) — NOT RUN
1. Teacher opens lecture from a laptop (Wi-Fi location, accuracy
   over 150 m). Confirm teacher banner: "Location is not usable
   ... Set it from your phone", chip "GPS centre: not set",
   lecture fallback-only, Dynamic QR visible.
2. Student beside the laptop taps Check In: Pending in amber,
   "Waiting for your teacher to set the class location...", no
   teacher instructions, and GPS attempts used does NOT increase.
3. Teacher taps "Use my phone" on the laptop: 6-digit code + QR,
   2-minute countdown. On the teacher phone (same account) open
   Set lecture location, scan or enter the code, read location,
   confirm. Laptop updates to "GPS centre: OK X m (phone)".
4. Same student taps Check In again: Verified. A student 100 m
   away: Outside. A student with Approximate-only permission:
   Pending with Precise hint.
5. Wrong teacher phone and a student phone try the code: refused.
   Reused code and code after 2 minutes: refused with plain text.
6. Teacher phone with GPS off / Approximate-only / no signal:
   clear message, code not burned, QR/manual still works.
7. Pending students panel: confirm one Present and bulk-confirm
   the rest with a reason; audit shows manual confirm.

## Sign-off
- [ ] All steps run on real phones in a real classroom/hall
- [ ] Failures listed with screenshots and exact wording
- [ ] Owner confirms result before anyone calls GPS phone-verified
