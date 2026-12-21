// Run with: node --test tests/webSeed.test.mjs
// What a browser on Remote access starts from (src/webSeed.js, and the settings rule in src/webRemote.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { settingsToSend, mergeRecents } from '../src/webSeed.js';

const memory = (init = {}) => {
    const map = new Map(Object.entries(init));
    return {
        get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null,
        getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k),
    };
};

// Loads the page script as a browser would, with the computer answering `theirs`
function load(storage, theirs) {
    class Ask { open() {} setRequestHeader() {} send() { this.status = 200; this.responseText = JSON.stringify({ storage: theirs }); } }
    const context = vm.createContext({ localStorage: storage, XMLHttpRequest: Ask, console });
    vm.runInContext(fs.readFileSync(new URL('../src/webRemote.js', import.meta.url), 'utf8'), context);
}

test('the computer keeps its own setup to itself', () => {
    const sent = settingsToSend(memory({ majestictab_theme: 'dark', majestictab_web_host: '1', majestictab_library_folder: 'D:/x', majestictab_update_channel: 'alpha', majestictab_soundfont_selection: '["a"]', majestictab_folder_library: '1' }));
    assert.deepEqual(Object.keys(sent).sort(), ['majestictab_folder_library', 'majestictab_soundfont_selection', 'majestictab_theme']);
});

test('a setting follows the computer until the browser changes it', () => {
    const storage = memory();
    load(storage, { a: '1', b: '1', c: '1' });
    storage.setItem('b', 'mine');
    storage.removeItem('c');
    load(storage, { a: '2', b: '2', c: '2' });
    assert.equal(storage.getItem('a'), '2');
    assert.equal(storage.getItem('b'), 'mine');
    assert.equal(storage.getItem('c'), null);
    load(storage, { b: '3' });
    assert.equal(storage.getItem('a'), null, 'gone on the computer, and untouched here');
    assert.equal(storage.getItem('b'), 'mine');
});

test('a value the browser had before is its own, and per-song settings merge one by one', () => {
    const key = 'majestictab_folderlib_device';
    const storage = memory({ a: 'mine', [key]: JSON.stringify({ resume_x: 'here' }) });
    load(storage, { a: '1', [key]: JSON.stringify({ resume_x: 'there', resume_y: 'there' }) });
    assert.equal(storage.getItem('a'), 'mine');
    assert.deepEqual(JSON.parse(storage.getItem(key)), { resume_x: 'here', resume_y: 'there' });
});

test('the computer’s recents join the browser’s, and a removed one stays removed', () => {
    const first = mergeRecents([{ path: 'b', openedAt: 5 }], [{ path: 'a', openedAt: 10 }, { path: 'b', openedAt: 3 }]);
    assert.deepEqual(first.list, [{ path: 'a', openedAt: 10 }, { path: 'b', openedAt: 5 }]);
    assert.equal(first.seen, 10);
    const later = mergeRecents([{ path: 'b', openedAt: 5 }], [{ path: 'a', openedAt: 10 }, { path: 'c', openedAt: 12 }], first.seen);
    assert.deepEqual(later.list.map((e) => e.path), ['c', 'b']);
});
