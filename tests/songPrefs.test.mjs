// Run: node tests/songPrefs.test.mjs
// What a device remembers for a song follows a rename or move, and travels in a backup.
import assert from 'node:assert/strict';

const map = new Map();
globalThis.localStorage = {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
};

const { followTabSettings } = await import('../src/folderLibraryRename.js');
const { safeId } = await import('../src/looseStorage.js');
const key = (prefix, song) => prefix + safeId(`${song}_tab_abc`);

map.set(key('majestic_view_prefs_', 'Band/Album/Tune'), 'view');
map.set(key('gp_tab_adapt_', 'Band/Album/Tune'), 'adapt');
map.set(key('gp_tab_strings_guitar_', 'Band/Album/Tune'), '7');
map.set(key('majestic_view_prefs_', 'Band/Album/Tune 2'), 'other');

assert.equal(followTabSettings('Band/Album/Tune', 'Band/Live/Tune'), 3, 'the three settings of the song move');
assert.equal(map.get(key('gp_tab_adapt_', 'Band/Live/Tune')), 'adapt');
assert.equal(map.get(key('gp_tab_strings_guitar_', 'Band/Live/Tune')), '7');
assert.equal(map.has(key('gp_tab_adapt_', 'Band/Album/Tune')), false);
assert.equal(map.get(key('majestic_view_prefs_', 'Band/Album/Tune 2')), 'other', 'a song whose path only starts the same stays');

// A folder move names the songs inside it
followTabSettings('Band', 'Group', ['Band/Live/Tune']);
assert.equal(map.get(key('majestic_view_prefs_', 'Group/Live/Tune')), 'view');

const { collectSongPrefs, restoreSongPrefs } = await import('../src/songPrefsBackup.js');
map.set('stem_levels_band%20-%20tune_original', '{"a":0.5}');
map.set('majestic_view_prefs_unsaved-file-x', 'loose');
const prefs = collectSongPrefs();
assert.equal(prefs[key('majestic_view_prefs_', 'Group/Live/Tune')], 'view');
assert.equal(prefs['stem_levels_band%20-%20tune_original'], '{"a":0.5}');
assert.equal('majestic_view_prefs_unsaved-file-x' in prefs, false, 'a file outside the library is left out');

map.clear();
restoreSongPrefs({ ...prefs, debugMode: 'true' }, { wipe: false });
assert.equal(map.get(key('gp_tab_adapt_', 'Group/Live/Tune')), 'adapt');
assert.equal(map.get('stem_levels_band%20-%20tune_original'), '{"a":0.5}');
assert.equal(map.has('debugMode'), false, 'only per-song keys are restored');
console.log('songPrefs ok');
