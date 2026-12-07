// Run with: node --test tests/storageLibraryDocs.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { toProfileDoc, fromProfileDoc, emptyLibraryDoc, LIBRARY_FORMAT } from '../src/storage/libraryDocs.js';

test('profile keeps settings but not the per-song data that packs carry; soundfont list has no bytes', () => {
    const doc = toProfileDoc({
        settings: { theme: 'dark', ytCache: { yt_track_x: 'id' }, audioSync: { k: 1 }, gpTabStrings: { gp_tab_strings_a: '6' } },
        soundFonts: [{ id: 's1', name: 'Piano.sf2', size: 10, addedAt: 1, data: new ArrayBuffer(10) }],
    });
    assert.deepEqual(Object.keys(doc.settings).sort(), ['gpTabStrings', 'theme']);
    assert.equal(doc.soundFonts[0].data, undefined);
    const back = fromProfileDoc(JSON.parse(JSON.stringify(doc)));
    assert.equal(back.settings.theme, 'dark');
    assert.throws(() => fromProfileDoc({ ...doc, version: 9 }), /newer version/);
});

test('the library document of a backup is empty', () => {
    const doc = emptyLibraryDoc({ now: 5 });
    assert.deepEqual([doc.format, doc.songs, doc.recents, doc.setlists, doc.updatedAt], [LIBRARY_FORMAT, [], [], [], 5]);
});
