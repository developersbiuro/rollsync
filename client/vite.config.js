import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { PWA_MANIFEST, serviceWorkerSource } from './pwa.js';
import { PWA_ICONS } from './pwaIcons.js';
import { ROLLSYNC_APK_BASE64 } from './apkAsset.js';
import { FAVICONS } from './faviconIcons.js';
import { FAVICON_V16 } from './faviconV16.js';
import { ROLE_ICONS } from './roleIcons.js';

/* APK base64 lives in .txt parts read via fs (not JS modules) so
   esbuild does not parse ~15 MB of string literals (build OOM). */
const clientDir = dirname(fileURLToPath(import.meta.url));
const apkBase64 = (role) => [1, 2].map((i) =>
  readFileSync(join(clientDir, `${role}ApkAssetPart${i}.txt`), 'utf8')).join('');
const ROLLSYNC_STUDENT_APK_BASE64 = apkBase64('student');
const ROLLSYNC_TEACHER_APK_BASE64 = apkBase64('teacher');
const ROLLSYNC_ADMIN_APK_BASE64 = apkBase64('admin');

/* PWA emit: manifest, service worker and icons are generated at build
   time from text sources (pwa.js + pwaIcons.js base64) so the repo
   stays text-only for snapshot pushes while the deployed site serves
   real files. The service-worker cache name carries a hash of the
   emitted bundle file names, so every deploy is a new cache version
   and installed apps update instead of going stale. */
function rollsyncPwa() {
  return {
    name: 'rollsync-pwa',
    generateBundle(_options, bundle) {
      const names = Object.keys(bundle).sort().join('|');
      const buildId = createHash('sha256').update(names).digest('hex').slice(0, 12);
      const emit = (fileName, source) =>
        this.emitFile({ type: 'asset', fileName, source });
      emit('robots.txt', 'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /teacher\nDisallow: /login\nDisallow: /api/\n\nSitemap: https://rollsync.malac.pp.ua/sitemap.xml\n');
      emit('sitemap.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + ['/','/about','/features','/how-it-works','/contact','/privacy','/terms','/download'].map(u=>'<url><loc>https://rollsync.malac.pp.ua'+u+'</loc><changefreq>weekly</changefreq></url>').join('') + '</urlset>\n');
      emit('582d25be5af5a416ff3bfa7f1d044d74.txt', '582d25be5af5a416ff3bfa7f1d044d74');
      /* Android App Links (owner 2026-12-20): /teacher, /admin and
         /download links open the installed Teacher/Admin/Student app
         directly; without the app they stay on the web page. */
      emit('.well-known/assetlinks.json', JSON.stringify(['com.rollsync.teacher','com.rollsync.admin','com.rollsync.student','com.rollsync.app'].map(package_name => ({ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name, sha256_cert_fingerprints: ['EA:64:09:40:8E:EA:D4:9E:24:56:64:70:D1:4B:D2:6F:2F:41:C2:2C:25:5A:B2:C5:86:E8:1B:8B:5C:E7:21:E3'] } })), null, 2));
      emit('manifest.webmanifest', JSON.stringify(PWA_MANIFEST, null, 2));
      emit('sw.js', serviceWorkerSource(buildId, Object.keys(bundle).filter((n) => /^assets\/.*\.(js|css)$/.test(n)).sort().map((n) => '/' + n)));
      emit('icons/icon-192.png', Buffer.from(PWA_ICONS.icon192, 'base64'));
      emit('icons/icon-512.png', Buffer.from(PWA_ICONS.icon512, 'base64'));
      emit('icons/icon-maskable-512.png', Buffer.from(PWA_ICONS.iconMaskable512, 'base64'));
      emit('icons/apple-touch-icon.png', Buffer.from(PWA_ICONS.appleTouch180, 'base64'));
      /* Favicon: Student cap-ok final (owner 2026-12-24). Versioned file names bust
         the old browser favicon cache; favicon.ico covers browsers
         that request it by default. */
      emit('favicon-v14-16.png', Buffer.from(FAVICONS.png16, 'base64'));
      emit('favicon-v14-32.png', Buffer.from(FAVICONS.png32, 'base64'));
      emit('favicon-v14-48.png', Buffer.from(FAVICONS.png48, 'base64'));
      /* Favicon v16 (owner 2026-12-25): transparent BIG mark, light/dark
         browser variants — clearly visible on both, no white square. */
      for (const theme of ['light', 'dark'])
        for (const size of [16, 32, 48])
          emit(`favicon-v16-${theme}-${size}.png`, Buffer.from(FAVICON_V16[`${theme}${size}`], 'base64'));
      emit('favicon.ico', Buffer.from(FAVICON_V16.ico, 'base64'));
      /* Role favicons: Cap-ok final RS (owner 2026-12-24). main.jsx swaps
         them in on /admin, /teacher and /download with ?v=14. */
      for (const role of ['admin', 'teacher', 'student']) {
        emit(`favicon-${role}-32.png`, Buffer.from(ROLE_ICONS[role].png32, 'base64'));
        emit(`favicon-${role}-48.png`, Buffer.from(ROLE_ICONS[role].png48, 'base64'));
        emit(`icons/icon-${role}-180.png`, Buffer.from(ROLE_ICONS[role].png180, 'base64'));
        emit(`icons/icon-${role}-192.png`, Buffer.from(ROLE_ICONS[role].png192, 'base64'));
      }
      /* Android APK (signed, com.rollsync.app) — served at /RollSync.apk
         so the /download page button downloads it directly. */
      emit('RollSync.apk', Buffer.from(ROLLSYNC_APK_BASE64, 'base64'));
      /* Student-only APK (com.rollsync.student) — /RollSync-Student.apk */
      emit('RollSync-Student.apk', Buffer.from(ROLLSYNC_STUDENT_APK_BASE64, 'base64'));
      /* Owner 2026-12-20: /teacher = Teacher app only, /admin = Admin/HOD app only */
      emit('RollSync-Teacher.apk', Buffer.from(ROLLSYNC_TEACHER_APK_BASE64, 'base64'));
      emit('RollSync-Admin.apk', Buffer.from(ROLLSYNC_ADMIN_APK_BASE64, 'base64'));
      /* Versioned name: CDN cache purani APK pakar leti thi (owner 2026-12-24 Admin auto-update na ana) — update URL hamesha versioned. */
      emit('RollSync-Admin-1.0.15.apk', Buffer.from(ROLLSYNC_ADMIN_APK_BASE64, 'base64'));
    },
  };
}

// The dev server proxies /api to the Express server on port 5000.
export default defineConfig({
  plugins: [react(), tailwindcss(), rollsyncPwa()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:5000',
    },
  },
});
