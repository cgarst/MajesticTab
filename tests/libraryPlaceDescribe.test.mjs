// Run with: node --test tests/libraryPlaceDescribe.test.mjs
// Settings says where the library is in the words the device's file manager uses (libraryPlaceUi.describeLibraryPlace).
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeLibraryPlace } from '../src/libraryPlaceUi.js';

const at = (root, more = {}) => ({ kind: 'folder', root, ...more });
const mac = { userAgent: 'Macintosh', touchPoints: 0 };
const phone = { userAgent: 'iPhone', touchPoints: 5 };
const droid = { userAgent: 'Android', touchPoints: 5 };

test('desktop: the path; iCloud Drive as Finder shows it', () => {
    assert.equal(describeLibraryPlace(at('/Users/a/Music/MajesticTab Library'), mac), '/Users/a/Music/MajesticTab Library');
    assert.equal(describeLibraryPlace(at('/Users/a/Library/Mobile Documents/iCloud~net~zathu~majestictab/Documents'), mac), 'iCloud Drive > MajesticTab');
});

test('iOS: the own folder as Files shows it; a chosen folder by name', () => {
    const own = '/var/mobile/Containers/Data/Application/AB-12/Documents/MajesticTab Library';
    assert.equal(describeLibraryPlace(at(own), phone), 'On My iPhone > MajesticTab > MajesticTab Library');
    assert.equal(describeLibraryPlace(at('/private/var/x/File Provider Storage/Tabs', { name: 'Tabs' }), phone), 'Tabs');
});

test('Android: own storage, a chosen folder by path, else by name', () => {
    assert.equal(describeLibraryPlace(at('/data/user/0/net.zathu.majestictab/library'), droid), "MajesticTab's own storage on this device");
    const saf = (uri) => ({ kind: 'saf-folder', root: 'Tabs', name: 'Tabs', uri: { uri } });
    assert.equal(describeLibraryPlace(saf('content://com.android.externalstorage.documents/tree/primary%3ASync%2FTabs'), droid), 'Internal storage > Sync > Tabs');
    assert.equal(describeLibraryPlace(saf('content://other.provider/tree/abc'), droid), 'Tabs');
});

test('unknown place: nothing', () => {
    assert.equal(describeLibraryPlace(null, mac), '');
    assert.equal(describeLibraryPlace({ kind: 'app-storage', root: null }, mac), '');
});
