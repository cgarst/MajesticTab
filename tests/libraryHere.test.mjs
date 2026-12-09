// Run with: node --test tests/libraryHere.test.mjs
// The app keeps a library; a web browser does not (libraryHere.js). Without it nothing is written to the library stores
// except what an opened pack carries, and the screens that add to a library are not offered.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('libraryHere: the app yes; a browser no; no window (node) yes', async () => {
    const m = await import('../src/libraryHere.js');
    try {
        assert.equal(m.libraryHere(), true, 'no window: nothing to gate');
        globalThis.window = {};
        assert.equal(m.libraryHere(), false, 'a browser keeps no library');
        globalThis.window = { __TAURI__: {} };
        assert.equal(m.libraryHere(), true, 'the app always keeps a library');
    } finally { delete globalThis.window; }
});

test('without a library: writes outside an opened pack stop, and the library screens, rows and buttons are gated', () => {
    assert.match(src('audioSync/syncStore.js'), /if \(!libraryHere\(\) && !isPackKey\(songKey\)\) return null;/);
    assert.match(src('audioSync/audioFileStore.js'), /if \(!libraryHere\(\) && !isPackKey\(songKey\)\) throw/);
    const main = src('main.js');
    assert.match(main, /if \(libraryHere\(\)\) installFolderLibraryHook\(\);/);
    assert.match(main, /classList\?\.toggle\?\.\('no-library', !libraryHere\(\)\)/);
    assert.match(src('libraryModal.js'), /if \(!libraryHere\(\) && \['library', 'recents', 'setlists', 'openFile'\]\.includes\(activeView\)\)/);
    assert.match(src('saveToLibrary.js'), /Boolean\(libraryHere\(\) && file/);
    assert.match(src('songPin.js'), /libraryHere\(\) \? await pinTarget/);
    const settings = src('utils/settingsPage.js');
    assert.match(settings, /needsLibrary: true/);
    for (const id of ['library', 'websearch', 'sound']) assert.match(settings, new RegExp(`id: '${id}',[^}]*needsLibrary: true`));
    assert.match(src('design.css'), /html\.no-library \.edit-sounds-btn/);
});
