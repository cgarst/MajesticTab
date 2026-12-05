import test from 'node:test';
import assert from 'node:assert/strict';
import { isLooseStorageKey, moveTabSettings } from '../src/looseStorage.js';
import { looseFileKey, songKeyFor, FILE_KEY_MARK } from '../src/songKey.js';
import { getTabStorageId, LOOSE_TAB_MARK } from '../src/utils/sessionOverrides.js';
import { slotFileKey } from '../src/audioSync/slotKeys.js';
import { storageKey } from '../src/audioSync/syncStore.js';
import { scoreSyncKey } from '../src/audioSync/anchors.js';

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

test('everything filed under a directly opened file is found for removal', () => {
    const key = looseFileKey('My Song~2.gp5', 1234, 'Artist - Title');
    assert.ok(isLooseStorageKey(key));
    assert.ok(isLooseStorageKey(scoreSyncKey(key, 'a'.repeat(64))));
    assert.ok(isLooseStorageKey(slotFileKey(key, 'original')));
    assert.ok(isLooseStorageKey(storageKey(key, { kind: 'youtube', videoId: 'abc' })));
    assert.ok(isLooseStorageKey(`gp_hidden_tracks_guitar_${getTabStorageId({ name: 'a.gp' }).replace(/[^a-z0-9_-]/g, '_')}`));
});

test('library data is left alone', () => {
    const key = songKeyFor({ artist: 'Artist', title: 'My file~ 12' });
    assert.ok(!isLooseStorageKey(key));
    assert.ok(!isLooseStorageKey(slotFileKey(key, 'original')));
    assert.ok(!isLooseStorageKey(looseFileKey('book.pdf', 10, 'Book', FILE_KEY_MARK)), 'a library book keeps its data');
    assert.equal(getTabStorageId({ libraryBook: true, name: 'book.pdf' }), 'book.pdf');
    const id = getTabStorageId({ librarySongId: 's1', tabId: 't1', name: 'a.gp' });
    assert.equal(id, 's1_tab_t1');
    assert.equal(getTabStorageId({ librarySongId: 's1', name: 'a.gp' }), 'a.gp');
});

test('Save to library moves the per-tab settings to the saved tab', () => {
    const storage = memory();
    const from = getTabStorageId({ name: 'a.gp' });
    assert.ok(from.startsWith(LOOSE_TAB_MARK));
    storage.setItem('gp_tab_adapt_unsaved-file-a_gp', '{"enabled":false}');
    moveTabSettings(from, 's1_tab_t1', storage);
    assert.equal(storage.getItem('gp_tab_adapt_s1_tab_t1'), '{"enabled":false}');
    assert.equal(storage.getItem('gp_tab_adapt_unsaved-file-a_gp'), null);
});
