import test from 'node:test';
import assert from 'node:assert/strict';
import * as places from '../src/libraryPlaces.js';

function device() {
    const map = new Map(), calls = [];
    globalThis.localStorage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
    globalThis.window = { __TAURI__: { core: { invoke: async (cmd, args) => { calls.push([cmd.split('|')[1], args?.id]); } } } };
    return { map, calls };
}
const ids = () => places.savedPlaces().map((p) => p.id);

test('folders and a server are kept, and switching writes what the app opens', async () => {
    const { map } = device();
    assert.equal(places.activePlaceId(), 'default');
    map.set(places.LIBRARY_FOLDER_KEY, '/a');
    await places.rememberActivePlace();
    map.set(places.LIBRARY_SERVER_KEY, JSON.stringify({ url: 'https://s', key: 'k', label: 'S', readOnly: true }));
    await places.rememberActivePlace();
    assert.deepEqual(ids(), ['folder:/a', 'server:https://s']);

    await places.openSavedPlace('folder:/a');
    assert.equal(places.activePlaceId(), 'folder:/a');
    assert.equal(map.has(places.LIBRARY_SERVER_KEY), false);

    await places.openSavedPlace('server:https://s');
    assert.deepEqual(JSON.parse(map.get(places.LIBRARY_SERVER_KEY)), { url: 'https://s', key: 'k', label: 'S', readOnly: true });

    await places.openSavedPlace('default');
    assert.equal(places.activePlaceId(), 'default');
    assert.deepEqual(ids(), ['folder:/a', 'server:https://s']);
});

test('the open library cannot be removed; another can', async () => {
    const { map } = device();
    map.set(places.LIBRARY_FOLDER_KEY, '/a');
    await places.rememberActivePlace();
    await places.forgetPlace('folder:/a');
    assert.deepEqual(ids(), ['folder:/a']);
    map.delete(places.LIBRARY_FOLDER_KEY);
    await places.forgetPlace('folder:/a');
    assert.deepEqual(ids(), []);
});

test('an iOS folder chosen before the list gets an id and a bookmark of its own', async () => {
    const { map, calls } = device();
    map.set(places.PHONE_FOLDER_KEY, JSON.stringify({ kind: 'ios', name: 'Tabs', path: '/p' }));
    await places.rememberActivePlace();
    const [kept] = places.savedPlaces();
    assert.ok(kept.ref);
    assert.deepEqual(calls, [['save', kept.ref]]);
    assert.equal(places.iosFolderId('/p'), kept.ref);
    await places.openSavedPlace('default', { phone: true });
    await places.openSavedPlace(kept.id, { phone: true });
    assert.deepEqual(calls.slice(-2), [['forget', undefined], ['select', kept.ref]]);
    assert.equal(places.activePlaceId(), kept.id);
});

test('opening a folder on the desktop leaves the server, which stays listed', async () => {
    const { map } = device();
    const { useLibraryFolder } = await import('../src/libraryLocation.js');
    map.set(places.LIBRARY_SERVER_KEY, JSON.stringify({ url: 'https://s', key: '', label: 'S' }));
    useLibraryFolder('/b');
    assert.equal(places.activePlaceId(), 'folder:/b');
    assert.deepEqual(ids(), ['server:https://s', 'folder:/b']);
});
