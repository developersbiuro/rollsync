'use strict';
/* Owner 2026-12-17: non-exportable device private key, old
   binding must not break. Legacy extractable JWK in
   localStorage migrates to a non-extractable CryptoKey in
   IndexedDB with the SAME public key (server binding intact),
   signature still verifies, export is refused, and the
   localStorage copy is removed. New keys are generated
   non-extractable directly. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('crypto');

function fakeLocalStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    has: (k) => map.has(k),
  };
}
/* Minimal IndexedDB fake: object store holding the record by
   reference (real IDB structured-clones CryptoKeys, preserving
   non-extractability — the property under test). */
function fakeIndexedDB() {
  const data = new Map();
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore() {},
    close() {},
    transaction() {
      const tx = { oncomplete: null, onerror: null, onabort: null };
      tx.objectStore = () => ({
        get(key) {
          const req = {};
          queueMicrotask(() => { req.result = data.get(key); req.onsuccess && req.onsuccess(); queueMicrotask(() => tx.oncomplete && tx.oncomplete()); });
          return req;
        },
        put(value, key) {
          const req = {};
          queueMicrotask(() => { data.set(key, value); req.result = key; req.onsuccess && req.onsuccess(); queueMicrotask(() => tx.oncomplete && tx.oncomplete()); });
          return req;
        },
      });
      return tx;
    },
  };
  return {
    data,
    open() {
      const req = { result: db };
      queueMicrotask(() => { req.onsuccess && req.onsuccess(); });
      return req;
    },
  };
}

test('legacy JWK migrates to non-extractable IndexedDB key, same public key, localStorage copy removed', async () => {
  const { deviceKeyPair, LEGACY_KEY_STORE } = await import('../../client/src/deviceKey.js');
  const subtle = webcrypto.subtle;
  /* Simulate an already-bound mobile: extractable legacy key. */
  const legacy = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await subtle.exportKey('jwk', legacy.privateKey);
  const publicSpki = Buffer.from(await subtle.exportKey('spki', legacy.publicKey)).toString('base64');
  const localStorage = fakeLocalStorage({ [LEGACY_KEY_STORE]: JSON.stringify({ privateJwk, publicSpki }) });
  const indexedDB = fakeIndexedDB();
  const deps = { crypto: webcrypto, indexedDB, localStorage, fresh: true };

  const migrated = await deviceKeyPair(deps);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.publicSpki, publicSpki, 'same public key => server binding preserved');
  assert.equal(migrated.privateKey.extractable, false);
  await assert.rejects(() => subtle.exportKey('jwk', migrated.privateKey), 'private key cannot be exported');
  assert.equal(localStorage.has(LEGACY_KEY_STORE), false, 'extractable localStorage copy removed');
  assert.ok(indexedDB.data.get('primary'), 'record stored in IndexedDB');
  assert.equal(indexedDB.data.get('primary').privateKey.extractable, false);

  /* Signature from migrated key verifies against the original
     public key — check-in/login proof unchanged. */
  const msg = new TextEncoder().encode('rollsync-device-register:v1:' + publicSpki);
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, migrated.privateKey, msg);
  assert.equal(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, legacy.publicKey, sig, msg), true);

  /* Next app open: loads from IndexedDB, same key, no legacy. */
  const again = await deviceKeyPair(deps);
  assert.equal(again.publicSpki, publicSpki);
  assert.equal(again.privateKey.extractable, false);
});

test('new bind generates non-extractable key directly, nothing extractable stored', async () => {
  const { deviceKeyPair, LEGACY_KEY_STORE } = await import('../../client/src/deviceKey.js');
  const localStorage = fakeLocalStorage();
  const indexedDB = fakeIndexedDB();
  const fresh = await deviceKeyPair({ crypto: webcrypto, indexedDB, localStorage, fresh: true });
  assert.equal(fresh.privateKey.extractable, false);
  await assert.rejects(() => webcrypto.subtle.exportKey('jwk', fresh.privateKey));
  assert.equal(localStorage.has(LEGACY_KEY_STORE), false);
  assert.equal(indexedDB.data.get('primary').publicSpki, fresh.publicSpki);
});
