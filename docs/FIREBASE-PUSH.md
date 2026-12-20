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
3. DONE 2026-12-20: owner uploaded `google-services.json`
   (malac.admin + malac.app + rollsync.teacher clients); Teacher
   build uses it byte-exact, Student/Admin builds append their
   registered client IDs. APKs rebuilt and shipped: Teacher
   v1.0.3 code 4, Student v1.0.5 code 6, Admin v1.0.2 code 3.
4. Project settings → Service accounts → Generate new private key.
5. Vercel project `qattend` → Settings → Environment Variables →
   `FIREBASE_SERVICE_ACCOUNT_JSON` = the whole JSON (or base64 of
   it). Redeploy. Never paste the key in chat.

Until then push is a quiet no-op and in-app notification +
WhatsApp link keep working. Notification permission uses the
Android built-in dialog (already requested by the apps).
