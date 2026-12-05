// Run with: node --test tests/libraryHere.test.mjs
// A browser keeps a library only with its flag (libraryHere.js); the app always does. Without it nothing is written to the library stores
// except what an opened pack carries, and the screens that add to a library are not offered.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('libraryHere: the app yes; a browser only with the flag; no window (node) yes', async () => {
    const m = await import('../src/libraryHere.js');
    const ls = new Map();
    globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) };
    try {
        assert.equal(m.libraryHere(), true, 'no window: nothing to gate');
        globalThis.window = {};
        assert.equal(m.libraryHere(), false, 'a browser starts without a library');
        m.setBrowserLibraryOn(true);
        assert.equal(ls.get(m.BROWSER_LIBRARY_FLAG_KEY), '1');
        assert.equal(m.libraryHere(), true);
        m.setBrowserLibraryOn(false);
        assert.equal(ls.has(m.BROWSER_LIBRARY_FLAG_KEY), false);
        globalThis.window = { __TAURI__: {} };
        assert.equal(m.libraryHere(), true, 'the app always keeps a library');
    } finally { delete globalThis.window; delete globalThis.localStorage; }
});

test('without a library: writes outside an opened pack stop, and the library screens, rows and buttons are gated', () => {
    assert.match(src('audioSync/syncStore.js'), /if \(!libraryHere\(\) && !isPackKey\(songKey\)\) return null;/);
    assert.match(src('audioSync/audioFileStore.js'), /if \(!libraryHere\(\) && !isPackKey\(songKey\)\) throw/);
    const main = src('main.js');
    assert.match(main, /if \(libraryHere\(\)\) installFolderLibraryHook\(\);/);
    assert.match(main, /if \(libraryHere\(\)\) initSync\(\);/);
    assert.match(main, /if \(libraryHere\(\) && !globalThis\.majesticFolderLibrary\?\.enabled\) \{\n\s*migrateCorruptedCustomContainers/);   // and not with the folder library: the old library is never changed
    assert.match(main, /classList\?\.toggle\?\.\('no-library', !libraryHere\(\)\)/);
    assert.match(src('libraryModal.js'), /if \(!libraryHere\(\) && \['library', 'recents', 'setlists', 'openFile'\]\.includes\(activeView\)\)/);
    assert.match(src('saveToLibrary.js'), /Boolean\(libraryHere\(\) && file/);
    assert.match(src('songPin.js'), /libraryHere\(\) \? await pinTarget/);
    const settings = src('utils/settingsPage.js');
    assert.match(settings, /needsLibrary: true/);
    assert.match(settings, /if \(!isApp\(\)\) panes\.library\?\.appendChild\(group\('Library', makeBrowserLibraryRow\(\)\)\);/);
    for (const id of ['cloud', 'library', 'websearch', 'sound']) assert.match(settings, new RegExp(`id: '${id}',[^}]*needsLibrary: true`));
    assert.match(src('design.css'), /html\.no-library \.edit-sounds-btn/);
});
