import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

const { newDownload, fileKey } = await import('../src/downloadsWatch.js');
const { startPendingSearch, readPendingSearch, clearPendingSearch, fitsSearch } = await import('../src/searchHandback.js');
const { setGuideTarget, claimForGuide } = await import('../src/bulkFill/guideTarget.js');

const file = (name, modified, size = 10) => ({ name, size, modified });

test('a download is offered only when new, finished and not dismissed', () => {
    const old = file('old.gp5', 1);
    const fresh = file('new.gp5', 2);
    const state = { baseline: new Set([fileKey(old)]), dismissed: new Set(), last: new Set() };
    assert.equal(newDownload([old, fresh], state), null, 'not yet seen twice');
    state.last = new Set([fileKey(old), fileKey(fresh)]);
    assert.equal(newDownload([old, fresh], state), fresh);
    assert.equal(newDownload([file('new.gp5', 2, 20)], state), null, 'still growing');
    assert.equal(newDownload([file('new.gp5', 2, 0)], { ...state, last: new Set([fileKey(file('new.gp5', 2, 0))]) }), null);
    state.dismissed.add(fileKey(fresh));
    assert.equal(newDownload([old, fresh], state), null);
});

test('a waiting search takes only its own kind of file', () => {
    startPendingSearch({ kind: 'audio', songId: 's', title: 'Song' });
    assert.equal(readPendingSearch().kind, 'audio');
    assert.ok(fitsSearch('a.MP3', 'audio'));
    assert.ok(!fitsSearch('a.gp5', 'audio'));
    assert.ok(!fitsSearch('a.mp3', 'tab'));
    assert.ok(!fitsSearch('a.mpak', 'tab'));
    assert.ok(fitsSearch('a.mpak', 'tab', { picked: true }));
    clearPendingSearch();
    assert.equal(readPendingSearch(), null);
});

test('a waiting dialog is handed only files of its kind', async () => {
    const taken = [];
    setGuideTarget({ kind: 'tab', accept: async (f) => { taken.push(f.name); return true; } });
    assert.equal(await claimForGuide({ name: 'a.mp3' }), false);
    assert.equal(await claimForGuide({ name: 'a.gp5' }), true);
    setGuideTarget(null);
    assert.deepEqual(taken, ['a.gp5']);
});
