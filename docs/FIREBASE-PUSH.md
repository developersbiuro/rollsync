# RollSync real push (FCM) — setup

Code is ready: server `src/push.js` (FCM HTTP v1), token register
`POST /api/push/register`, Send-to-my-phone pushes only the opener
teacher, tap opens `/teacher?setLocation=pending`. APKs carry
FirebaseMessagingService + `RollSyncApp.getPushToken()` bridge.

## One-time Firebase steps (owner account developersbiuro@gmail.com)
1. Firebase console → existing project **malac-be8d0** (or a new
   RollSync project — if new, use its service account below).
2. Add three Android apps: `com.rollsync.teacher`,
   `com.rollsync.student`, `com.rollsync.admin`.
3. Download `google-services.json` and give it to Muse to rebuild
   the three APKs (placeholder file in build dirs must be replaced).
4. Project settings → Service accounts → Generate new private key.
5. Vercel project `qattend` → Settings → Environment Variables →
   `FIREBASE_SERVICE_ACCOUNT_JSON` = the whole JSON (or base64 of
   it). Redeploy. Never paste the key in chat.

Until then push is a quiet no-op and in-app notification +
WhatsApp link keep working. Notification permission uses the
Android built-in dialog (already requested by the apps).
