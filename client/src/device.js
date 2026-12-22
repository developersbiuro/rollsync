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
    /* The Windows desktop apps are real desktops: never phone-class,
       whatever touch/DPR/window size the laptop reports. The all-role
       exe sends "RollSyncDesktop/x.y.z", but the role-locked Teacher
       and Admin exes send "RollSyncTeacher/x.y.z" / "RollSyncAdmin/x.y.z"
       — the SAME tokens as their Android APKs, so the token alone
       cannot tell exe from APK. The Electron shell is the tell: its
       UA carries "Electron/<ver>" on "Windows NT", while the APK
       WebView UA carries "Android ... Mobile". A 2026-12-22 fix that
       only exempted RollSyncDesktop therefore never reached the
       Teacher exe and the login stayed zoomed ~3.7x on the owner's
       laptop (second screenshot same day). Exempt every Electron /
       Windows-desktop UA before any phone rule below can fire. */
    if (/Electron\//i.test(ua)) return false;
    if (/RollSyncDesktop\//i.test(ua)) return false;
    if (/Windows NT|Macintosh/i.test(ua) && /RollSync(?:Teacher|Admin|App|Student)\//i.test(ua)) return false;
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
    if (!isPhoneClass()) {
      /* Desktop: actively clear any phone zoom/class so a stale
         application in this document can never linger. */
      document.documentElement.classList.remove('phone-layout');
      document.documentElement.style.zoom = '';
      return;
    }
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
