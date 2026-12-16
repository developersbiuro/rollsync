'use strict';
/* Platform app attestation interfaces — Verified Digital Attendance.
 *
 * HONEST BOUNDARY: Play Integrity (Android) and App Attest (iOS)
 * cannot be completed from this codebase alone. They need:
 *  - Android: a Google Play Console app + Play Integrity API enabled
 *    on a Google Cloud project, service-account credentials, and a
 *    native (or Flutter/React Native) build distributed through Play
 *    that requests integrity tokens bound to our server nonce.
 *  - iOS: an Apple Developer account, App Attest entitlement in a
 *    native build, and server-side attestation/assertion validation
 *    against Apple's root CA with the app's Team ID + Bundle ID.
 * Until those accounts/builds exist, these verifiers return
 * { status: 'not-configured' } — they NEVER fake an accepted verdict.
 * The attendance engine treats that as Limited Trust (or Pending when
 * policy requires attestation), never as proof of presence.
 *
 * Config placeholders (set in Vercel env when accounts exist):
 *  PLAY_INTEGRITY_PACKAGE_NAME, PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON
 *  APP_ATTEST_TEAM_ID, APP_ATTEST_BUNDLE_ID, APP_ATTEST_ENVIRONMENT
 */

function playIntegrityConfigured() {
  return !!(String(process.env.PLAY_INTEGRITY_PACKAGE_NAME || '').trim()
    && String(process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON || '').trim());
}
function appAttestConfigured() {
  return !!(String(process.env.APP_ATTEST_TEAM_ID || '').trim()
    && String(process.env.APP_ATTEST_BUNDLE_ID || '').trim());
}

/* Verify a Play Integrity token. When configured, this must call
   Google's decodeIntegrityToken endpoint with the service account,
   then check: requestDetails.nonce === expectedNonce, package name,
   appRecognitionVerdict, deviceRecognitionVerdict, token freshness.
   Tiered trust: MEETS_DEVICE_INTEGRITY / MEETS_BASIC_INTEGRITY /
   MEETS_STRONG_INTEGRITY map to tiers; older genuine devices are not
   auto-rejected for missing the highest tier. */
async function verifyPlayIntegrity({ token, expectedNonce } = {}) {
  if (!playIntegrityConfigured()) {
    return { status: 'not-configured', tier: 'Limited Trust', reason: 'Play Integrity is not configured yet (Play Console app + service account required).' };
  }
  if (!token || !expectedNonce) return { status: 'rejected', tier: 'Untrusted', reason: 'Missing integrity token or nonce.' };
  /* Real Google API call is intentionally not stubbed with a fake
     success: until the native build + credentials are wired and
     tested on a real device, report not-configured. */
  return { status: 'not-configured', tier: 'Limited Trust', reason: 'Play Integrity credentials present but server verification not yet enabled/tested.' };
}

/* Verify an Apple App Attest attestation/assertion. When configured,
   this must validate the attestation object against Apple's App
   Attest root CA, check rpIdHash (TeamID.BundleID), challenge,
   credential public key, then assertions with monotonic counter. */
async function verifyAppAttest({ attestation, assertion, expectedChallenge } = {}) {
  if (!appAttestConfigured()) {
    return { status: 'not-configured', tier: 'Limited Trust', reason: 'App Attest is not configured yet (Apple Developer account + native iOS build required).' };
  }
  if ((!attestation && !assertion) || !expectedChallenge) return { status: 'rejected', tier: 'Untrusted', reason: 'Missing App Attest evidence or challenge.' };
  return { status: 'not-configured', tier: 'Limited Trust', reason: 'App Attest identifiers present but server verification not yet enabled/tested.' };
}

async function verifyAttestation(platform, evidence, expectedNonce) {
  const p = String(platform || '').toLowerCase();
  if (p === 'android') return verifyPlayIntegrity({ token: evidence && evidence.token, expectedNonce });
  if (p === 'ios') return verifyAppAttest({ attestation: evidence && evidence.attestation, assertion: evidence && evidence.assertion, expectedChallenge: expectedNonce });
  return { status: 'not-configured', tier: 'Limited Trust', reason: 'Web/other platform — no platform attestation available.' };
}

module.exports = { verifyAttestation, verifyPlayIntegrity, verifyAppAttest, playIntegrityConfigured, appAttestConfigured };
