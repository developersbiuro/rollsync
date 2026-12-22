'use strict';
/* Owner screenshots 2026-12-22 (twice): Teacher desktop exe login
   zoomed ~3.7x, fields filled the window. Cause: the role-locked
   Teacher/Admin exes send the same UA tokens as their Android APKs
   ("RollSyncTeacher/x.y.z" / "RollSyncAdmin/x.y.z"), so phone-class
   detection treated the Electron laptop app as a phone and
   applyPhoneLayout zoomed it. The Electron/Windows UA must never be
   phone-class; the Android APK UA must stay phone-class. */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ELECTRON = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

async function phoneClass(ua, { touch = 0, coarse = false, screen = [1920, 1080] } = {}) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: ua, maxTouchPoints: touch }, configurable: true,
  });
  globalThis.window = {
    innerWidth: 1580,
    screen: { width: screen[0], height: screen[1] },
    matchMedia: () => ({ matches: coarse }),
    addEventListener: () => {},
  };
  const { isPhoneClass } = await import('../../client/src/device.js');
  return isPhoneClass();
}

test('Teacher/Admin/all-role desktop exes are never phone-class', async () => {
  assert.equal(await phoneClass(`${ELECTRON} RollSyncTeacher/1.0.2`), false);
  assert.equal(await phoneClass(`${ELECTRON} RollSyncAdmin/1.0.2`), false);
  assert.equal(await phoneClass(`${ELECTRON} RollSyncDesktop/1.0.5`), false);
  /* Touch laptop, coarse pointer, small screen, Windows scaling:
     still a desktop, still no phone zoom. */
  assert.equal(await phoneClass(`${ELECTRON} RollSyncTeacher/1.0.2`,
    { touch: 10, coarse: true, screen: [1366, 768] }), false);
  /* Even if the Electron token ever disappears, Windows + app token
     is a desktop. */
  assert.equal(await phoneClass(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36 RollSyncTeacher/1.0.2'), false);
});

test('Android APKs stay phone-class', async () => {
  assert.equal(await phoneClass(`${ANDROID} RollSyncTeacher/1.0.3`), true);
  assert.equal(await phoneClass(`${ANDROID} RollSyncAdmin/1.0.2`), true);
  assert.equal(await phoneClass(`${ANDROID} RollSyncStudent/1.0.5`), true);
  assert.equal(await phoneClass(`${ANDROID} RollSyncApp/1.0.8`), true);
});

test('phone in Desktop-site mode stays phone-class; plain laptop browser does not', async () => {
  const desktopSite = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  assert.equal(await phoneClass(desktopSite,
    { touch: 5, coarse: true, screen: [412, 915] }), true);
  assert.equal(await phoneClass(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36'), false);
});
