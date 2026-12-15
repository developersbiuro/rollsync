'use strict';
/* Vendor adapter interface for the Local Scanner Service.
   NO reader model/SDK is confirmed yet — this file documents the
   contract a future vendor integration must implement. It contains
   no SDK calls and must never fake identification results.

   A compliant adapter (running on the teacher PC, beside the
   reader) implements:
     connect()            -> { ok, deviceInfo }   open reader via vendor SDK
     identify()           -> { verified, biometricUserId, quality? }
                             1:N identification inside the reader;
                             templates stay in the reader, never sent out
     enroll(biometricUserId) -> { ok }            register finger in reader
     deleteTemplate(biometricUserId) -> { ok }    revoke in reader
     disconnect()         -> void
   The service then POSTs only the verified result to RollSync:
     POST /api/fingerprint/events
     headers: x-device-id, x-device-secret (HTTPS)
     body: { eventId (unique UUID), sessionId, biometricUserId,
             verified: true, timestamp (ISO) }
   Raw fingerprint images/templates are never transmitted or stored. */
function createAdapter() {
  throw new Error('No fingerprint reader SDK configured — select a 1:N reader with a documented SDK first (see docs/FINGERPRINT.md).');
}
module.exports = { createAdapter };
