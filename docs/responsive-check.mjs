// RollSync responsive check (2026-12-27).
// Usage: start the demo API (PORT=5000 node server/src/index.js) and
// serve client/dist with /api proxied to it on :4173, then:
//   npm i playwright-core   (any scratch folder)
//   node docs/responsive-check.mjs [baseUrl]
// Asserts: no horizontal page overflow and no page errors on public
// routes at 320/390/768/1024/1440 and Admin/Teacher sections at
// 320/390/1440 (demo logins, in-memory demo DB only).
import { chromium } from 'playwright-core';
const BASE = process.argv[2] || 'http://127.0.0.1:4173';
const exe = process.env.CHROMIUM_PATH || undefined;
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
let fail = 0, total = 0;
async function check(page, label) {
  total++;
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 1) { fail++; console.log('FAIL overflow', label, overflow); }
}
for (const w of [320, 390, 768, 1024, 1440]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 800 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => { fail++; console.log('FAIL pageerror', w, String(e).slice(0, 120)); });
  for (const r of ['/', '/about', '/features', '/download', '/teacher/download', '/admin/download', '/login', '/teacher', '/admin']) {
    await page.goto(BASE + r, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await check(page, `${r} @${w}`);
  }
  await ctx.close();
}
for (const w of [320, 390, 1440]) {
  for (const [role, path, id, pw, ids] of [
    ['admin', '/admin', 'admin', 'Admin#123', ['dashboard', 'students', 'teachers', 'timetable', 'lectures', 'reports', 'settings', 'profile']],
    ['teacher', '/teacher', 'T-101', 'Ayesha#101', ['dashboard', 'lectures', 'timetable', 'classes', 'profile']]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 800 } });
    const page = await ctx.newPage();
    page.on('pageerror', e => { fail++; console.log('FAIL pageerror', role, w, String(e).slice(0, 120)); });
    await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);
    const inputs = page.locator('input');
    await inputs.nth(0).fill(id); await inputs.nth(1).fill(pw);
    await page.getByRole('button', { name: /^(Login|Sign in)$/ }).first().click();
    await page.waitForTimeout(2000);
    for (const s of ids) {
      await page.evaluate(h => { location.hash = h; }, `#/${role}/${s}`);
      await check(page, `${role}/${s} @${w}`);
    }
    await ctx.close();
  }
}
await browser.close();
console.log(`responsive-check: ${total} checks, ${fail} failures`);
process.exit(fail ? 1 : 0);
