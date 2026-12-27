# RollSync responsive audit — 2026-12-27

Owner spec implemented with settled owner rules overriding spec
conflicts: role APKs (Student/Teacher/Admin, not all-role), mobile
NO sidebar (bottom nav + flat Profile, Logout in Profile), topbar
logo + theme + notification only, final v3 icons/logo (not the
"R with check" set), navy/teal/silver palette + light/dark theme,
LATER/UPDATE popup + system installer, easy English, to-the-point
screens, Lectures Filter drawer. Layout/CSS only — no business
logic, permissions, API, routes or data changed. ID card untouched.

## Audit (before)
Headless Chromium, built client + in-memory demo API (demo logins;
no production data touched).
- Public/login/download: 13 routes x 320/360/390/412/430/600/768/
  1024/1280/1440/1920/2560 + landscape 740x360, 915x412, 1024x600.
- Admin: all 23 sections; Teacher: all 7 sections — at 320/390/768/
  1440, plus dark dashboard at 390.
- Page-level horizontal overflow: 0 everywhere. Page errors: 0.
- Real findings: Admin Lectures header help button clipped at 320px
  (right edge 370px); desktop sidebar items 38px tall (32 small
  targets on the worst screen); tabs wrapped into rows on phones;
  no text-size-adjust / scroll-padding for keyboard + sticky bars;
  password eye toggle and theme toggle under 44px; Admin bottom-nav
  "Announcements" label broke mid-word at 390px.
- Wide tables (students/teachers/HODs/subjects/timetable/lectures
  register) sit inside their own scroll regions — page never
  scrolls sideways. The lectures register matrix is intentionally
  wide inside its scroll wrap.
- Student portal interior could not be entered in the demo browser
  (device binding); Student entry/download screen checked at 390px.
  Student cards share the labelled-card CSS verified on Teacher.

## Foundation fixes (client/src/styles.css, appended block)
- text-size-adjust 100%; scroll-padding for sticky topbar/bottom
  nav; inputs get scroll-margin so the keyboard does not hide them.
- Long words/Urdu: overflow-wrap + dir=auto already in markup,
  unicode-bidi plaintext, announcement line-height.
- Tap targets: sidebar items, password toggle, theme toggle,
  breadcrumb, tabs/segmented (40px desktop, 44px coarse pointer),
  small buttons 44px on touch.
- Tabs/filter rows scroll horizontally on small screens instead of
  wrapping; active items stay reachable.
- Lectures header wraps at <=480px (320px clip fixed).
- Fluid page/card padding <=900px; modal fits 100dvh with margin;
  landscape-short rules; 1920px+ content capped (1600px portal,
  1280px public); print hides theme/notification/filter/update
  chrome and avoids splitting cards/rows.
- Bottom-nav labels no longer break mid-word.

Already in place from earlier passes and verified, not redone:
viewport-fit=cover with zoom allowed, 100dvh, safe-area insets,
bottom-nav content padding, 16px inputs on phones (no focus zoom),
labelled mobile cards, dark theme + server-saved preference,
notification center panel, Filter drawer, pull-to-refresh.

## After
Same audit re-run: 287 checks, page overflow 0 at every width,
page errors 0, worst small-target count 32 -> 10 (remaining are
desktop mouse-sized segmented/tab buttons; touch gets 44px).
Client build passes. Automated check: docs/responsive-check.mjs.

## Honest limits / needs a real device
- No real Android phone, iPhone, Windows scaling, Samsung Internet
  or Firefox/WebKit engine was available — Chromium headless only.
  Android font "Largest", browser zoom 200%, keyboard-open forms,
  camera/QR, GPS and APK WebView behaviour still need Abdullah's
  phone/PC confirmation.
- Lighthouse was not run (no Lighthouse in this environment);
  bundle chunk warning pre-exists (index ~700 kB, APK assets are
  separate files).
- Student portal interior, exam slip print and ID-card print were
  not re-screenshotted in this pass (device binding / print path).
