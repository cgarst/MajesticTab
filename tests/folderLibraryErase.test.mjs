// Delete all data: what it says about the library, and what it clears on the page
import test from 'node:test';
import assert from 'node:assert/strict';
import { deletionPlan } from '../src/libraryPlaceUi.js';
import { eraseDeviceData } from '../src/utils/eraseDeviceData.js';

test('a library outside the app stays and is named', () => {
    const desktop = deletionPlan({ kind: 'folder', root: '/Users/me/Music/MajesticTab Library' });
    assert.equal(desktop.deletesLibrary, false);
    assert.match(desktop.note, /not deleted.*\/Users\/me\/Music\/MajesticTab Library/);
    assert.equal(deletionPlan({ kind: 'saf-folder', root: 'Tabs', name: 'Tabs', chosen: true }, { platform: 'android' }).deletesLibrary, false);
    assert.equal(deletionPlan({ kind: 'folder', root: '/x/Documents', name: 'Band', chosen: true }, { platform: 'ios' }).deletesLibrary, false);
    assert.equal(deletionPlan({ kind: 'folder', root: '/srv/tabs' }, { remote: true }).deletesLibrary, false);
});

test('a library in the app\'s own storage goes with it', () => {
    assert.equal(deletionPlan({ kind: 'app-storage', root: null }).deletesLibrary, true);
    assert.equal(deletionPlan({ kind: 'folder', root: '/data/user/0/app/library' }, { platform: 'android' }).deletesLibrary, true);
    assert.equal(deletionPlan({ kind: 'folder', root: '/data/user/0/app/library' }, { platform: 'android', userAgent: 'Android' }).note, "Your library is in MajesticTab's own storage, so it is deleted too.");
    assert.match(deletionPlan({ kind: 'folder', root: '/data/user/0/app/library' }, { platform: 'android', lost: 'Tabs' }).note, /Tabs, cannot be reached/);
});

test('iOS: a folder chosen inside the app\'s own Documents goes too, another app\'s does not', () => {
    const own = '/var/mobile/Containers/Data/Application/AAA/Documents';
    const chosen = (root) => deletionPlan({ kind: 'folder', root, name: 'Band', chosen: true }, { platform: 'ios', ownDocuments: own });
    assert.equal(chosen(`/private${own}/Band`).deletesLibrary, true);
    assert.equal(chosen(own).deletesLibrary, true);
    assert.equal(chosen('/private/var/mobile/Containers/Data/Application/BBB/Documents/Band').deletesLibrary, false);
    assert.equal(chosen('/private/var/mobile/Library/Mobile Documents/iCloud~app/Documents').deletesLibrary, false);
});

test('databases, caches and settings are cleared, and where the library is is kept', async () => {
    const data = new Map([['majestictab_library_folder', '/music/tabs'], ['theme', 'x']]);
    const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), clear: () => data.clear() };
    const dropped = [], commands = [];
    const factory = { databases: async () => [{ name: 'a' }], deleteDatabase: (name) => { const req = {}; queueMicrotask(() => { dropped.push(name); req.onsuccess(); }); return req; } };
    const caches = { keys: async () => ['art'], delete: async (name) => dropped.push(name) };
    await eraseDeviceData({ invoke: async (c) => commands.push(c), factory, caches, storage, remote: false });
    assert.deepEqual(dropped, ['a', 'art']);
    assert.deepEqual(commands, ['web_host_stop', 'erase_private_files']);
    assert.deepEqual([...data.keys()], ['majestictab_library_folder']);
});
