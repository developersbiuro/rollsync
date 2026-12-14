'use strict';
/* Final gap analysis 2026-12-14: cross-instance freshness.
   A warm serverless instance must notice another instance's write
   (docVersion bump) and reload instead of serving its stale
   cold-start document forever; a stale saveNow must report
   ok:false instead of silently discarding the mutation. */
const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/store');

function fakeModel(initial) {
  const cell = { doc: structuredClone(initial) };
  return {
    cell,
    findOne: () => ({ lean: async () => ({ key: 'main', data: structuredClone(cell.doc) }) }),
    updateOne: async (_filter, update) => { cell.doc = structuredClone(update.data); return { acknowledged: true, matchedCount: 1 }; },
  };
}

test('refreshIfStale reloads when another instance wrote; stale saveNow reports failure', async () => {
  await store.init();
  const base = structuredClone(store.getDB());
  base.docVersion = 5;
  base.teachers = [{ id: 'T-1', name: 'Before' }];
  store._replaceDB(structuredClone(base));
  const fake = fakeModel(base);
  store._setPersistenceForTest(fake);
  try {
    // Align loadedVersion with the stored document, then a save
    // succeeds and there is nothing newer to refresh.
    await store.refreshIfStale(true);
    const saved = await store.saveNow();
    assert.equal(saved.ok, true);
    assert.equal(await store.refreshIfStale(true), false);

    // Another instance writes: docVersion jumps, teacher renamed.
    fake.cell.doc = structuredClone(store.getDB());
    fake.cell.doc.docVersion = (fake.cell.doc.docVersion || 0) + 3;
    fake.cell.doc.teachers = [{ id: 'T-1', name: 'After' }];

    // A stale local mutation must NOT silently succeed.
    store.getDB().teachers = [{ id: 'T-1', name: 'Stale local edit' }];
    const staleSave = await store.saveNow();
    assert.equal(staleSave.ok, false);
    assert.equal(staleSave.stale, true);
    // The stored (newer) document wins and is now loaded.
    assert.equal(store.getDB().teachers[0].name, 'After');

    // And refreshIfStale picks up the next external write too.
    fake.cell.doc = structuredClone(store.getDB());
    fake.cell.doc.docVersion += 1;
    fake.cell.doc.teachers = [{ id: 'T-1', name: 'Third' }];
    assert.equal(await store.refreshIfStale(true), true);
    assert.equal(store.getDB().teachers[0].name, 'Third');
  } finally {
    store.reset();
    store._setPersistenceForTest(null);
  }
});
