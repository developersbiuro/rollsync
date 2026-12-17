/* RollSync device key (owner 2026-12-17: non-exportable, old
   binding must not break).
   The ECDSA P-256 private key is a NON-EXTRACTABLE WebCrypto
   CryptoKey stored in IndexedDB — it can sign but can never be
   exported/copied out of the app. Existing bound mobiles keep
   the SAME key pair: the legacy extractable JWK in localStorage
   is imported once as non-extractable, signature-verified
   against the stored public key, saved to IndexedDB, read back
   and re-verified, and only then is the localStorage copy
   removed. The public key (SPKI) is unchanged, so the server
   binding, login refusal for a second student, and check-in
   signatures all keep working with no re-bind.
   Honest limit: this is browser/WebView storage, NOT Android
   Keystore hardware-backed storage. */

export const LEGACY_KEY_STORE = 'rollsync_digital_device_key_v1';
const DB_NAME = 'rollsync-device-key';
const DB_VERSION = 1;
const STORE = 'keys';
const RECORD_ID = 'primary';

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' };

function idbOpen(indexedDB) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}
function idbTx(db, mode, run) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let result;
    const req = run(store);
    if (req) {
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}
async function idbGet(indexedDB) {
  const db = await idbOpen(indexedDB);
  try { return await idbTx(db, 'readonly', (s) => s.get(RECORD_ID)); }
  finally { if (db.close) db.close(); }
}
async function idbPut(indexedDB, record) {
  const db = await idbOpen(indexedDB);
  try { await idbTx(db, 'readwrite', (s) => s.put(record, RECORD_ID)); }
  finally { if (db.close) db.close(); }
}

/* Prove the private key really matches the stored public key
   before trusting/migrating it: sign a probe, verify with SPKI. */
async function verifyPair(subtle, privateKey, publicSpki) {
  const probe = new TextEncoder().encode('rollsync-device-key-probe:v1');
  const sig = await subtle.sign(SIGN_ALG, privateKey, probe);
  const publicKey = await subtle.importKey('spki', unb64(publicSpki), ALG, false, ['verify']);
  return subtle.verify(SIGN_ALG, publicKey, sig, probe);
}

let cached = null;

export function deviceKeyPair(deps = {}) {
  if (!deps.fresh && cached) return cached;
  const subtle = (deps.crypto || globalThis.crypto).subtle;
  const indexedDB = deps.indexedDB !== undefined ? deps.indexedDB : globalThis.indexedDB;
  const localStorage = deps.localStorage !== undefined ? deps.localStorage : globalThis.localStorage;
  const work = (async () => {
    /* 1. Already migrated / newly generated: IndexedDB record. */
    if (indexedDB) {
      try {
        const saved = await idbGet(indexedDB);
        if (saved && saved.privateKey && saved.publicSpki
            && saved.privateKey.extractable === false
            && await verifyPair(subtle, saved.privateKey, saved.publicSpki)) {
          /* A leftover legacy copy (interrupted migration) is
             safe to drop now that IndexedDB is proven good. */
          try { localStorage && localStorage.removeItem(LEGACY_KEY_STORE); } catch { /* ignore */ }
          return { privateKey: saved.privateKey, publicSpki: saved.publicSpki, migrated: false };
        }
      } catch { /* fall through to legacy/new */ }
    }
    /* 2. Legacy bound mobile: same key pair, imported
       non-extractable, verified, stored, read back, verified
       again — only then remove the extractable localStorage
       copy. Public key unchanged => binding preserved. */
    try {
      const saved = JSON.parse((localStorage && localStorage.getItem(LEGACY_KEY_STORE)) || 'null');
      if (saved && saved.privateJwk && saved.publicSpki) {
        const privateKey = await subtle.importKey('jwk', saved.privateJwk, ALG, false, ['sign']);
        if (privateKey.extractable !== false) throw new Error('key still extractable');
        if (!await verifyPair(subtle, privateKey, saved.publicSpki)) throw new Error('legacy key mismatch');
        if (indexedDB) {
          await idbPut(indexedDB, { privateKey, publicSpki: saved.publicSpki, migratedAt: new Date().toISOString() });
          const back = await idbGet(indexedDB);
          if (!back || !back.privateKey || back.privateKey.extractable !== false
              || back.publicSpki !== saved.publicSpki
              || !await verifyPair(subtle, back.privateKey, back.publicSpki)) {
            throw new Error('IndexedDB read-back verification failed');
          }
          try { localStorage.removeItem(LEGACY_KEY_STORE); } catch { /* ignore */ }
          return { privateKey: back.privateKey, publicSpki: back.publicSpki, migrated: true };
        }
        /* No IndexedDB: keep the same key non-extractable in
           memory for this session; never write it back as JWK. */
        return { privateKey, publicSpki: saved.publicSpki, migrated: true };
      }
    } catch { /* corrupt legacy record: generate fresh below */ }
    /* 3. New bind: generate non-extractable directly. Only the
       public key ever leaves the device. */
    const pair = await subtle.generateKey(ALG, false, ['sign', 'verify']);
    const publicSpki = b64(await subtle.exportKey('spki', pair.publicKey));
    if (indexedDB) {
      try {
        await idbPut(indexedDB, { privateKey: pair.privateKey, publicSpki, migratedAt: new Date().toISOString() });
      } catch { /* in-memory only this session; no extractable fallback */ }
    }
    return { privateKey: pair.privateKey, publicSpki, migrated: false };
  })();
  if (!deps.fresh) {
    cached = work;
    work.catch(() => { if (cached === work) cached = null; });
  }
  return work;
}

export async function signWithDeviceKey(message, deps = {}) {
  const subtle = (deps.crypto || globalThis.crypto).subtle;
  const { privateKey } = await deviceKeyPair(deps);
  return subtle.sign(SIGN_ALG, privateKey, new TextEncoder().encode(message));
}
