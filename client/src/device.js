/* Phone-class detection that survives Chrome "Desktop site" mode
   (owner screenshot 2026-12-20: teacher dashboard in mobile Chrome
   showed the desktop sidebar squeezed, no bottom tabs, and the
   location card called the phone fix a "laptop location" because
   Desktop site swaps the UA to Linux desktop and the viewport to
   ~980px). UA alone is not enough: a small touch screen with a
   coarse pointer is a phone/tablet whatever the UA claims. A real
   laptop (even touch) has a large screen, so it stays desktop. */
export function isPhoneClass() {
  try {
    const ua = navigator.userAgent || '';
    /* The Windows desktop app (Electron, "RollSyncDesktop/x.y.z") is a
       real desktop: never phone-class. The old bare /RollSync/ match
       caught it too, so applyPhoneLayout zoomed the whole app ~4x on
       a laptop (owner screenshot 2026-12-22: login fields filled the
       maximized window) and DigitalAttendance called the laptop fix
       a phone fix. Only the Android app suffixes are phone-class. */
    if (/RollSyncDesktop\//i.test(ua)) return false;
    if (/Android|iPhone|iPad|iPod|Mobile|RollSync(?:App|Student|Teacher|Admin)\//i.test(ua)) return true;
    if (navigator.userAgentData && navigator.userAgentData.mobile) return true;
    const touch = (navigator.maxTouchPoints || 0) > 0;
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const smallScreen = Math.min(window.screen.width || 9999, window.screen.height || 9999) <= 900;
    return Boolean(touch && coarse && smallScreen);
  } catch { return false; }
}

/* Force the phone layout on a phone-class device even when the
   browser reports a desktop viewport (Desktop site mode): add the
   class the CSS keys off, and zoom the page so the ~980px desktop
   viewport lays out at phone width instead of tiny squeezed text. */
export function applyPhoneLayout() {
  try {
    if (!isPhoneClass()) return;
    document.documentElement.classList.add('phone-layout');
    const applyZoom = () => {
      const w = window.innerWidth || 0;
      document.documentElement.style.zoom = w > 760 ? String(Math.round((w / 430) * 100) / 100) : '';
    };
    applyZoom();
    window.addEventListener('resize', applyZoom);
    window.addEventListener('orientationchange', applyZoom);
  } catch { /* layout stays as-is */ }
}
