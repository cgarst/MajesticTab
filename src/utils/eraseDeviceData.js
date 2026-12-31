// eraseDeviceData.js
// Delete all data: empties the app's private space on this device. The native side removes its files (build/tauri/src-tauri/src/erase.rs); here go
// the page's databases, caches and settings. A library outside the private space is not touched.
import { LIBRARY_FOLDER_KEY } from '../libraryLocation.js';
import { PHONE_FOLDER_KEY } from '../phoneLibraryFolder.js';
import { LIBRARY_PLACES_KEY, savedPlaces } from '../libraryPlaces.js';
import { isWebRemote } from '../libraryHere.js';

// Where the library is, when the person chose it: kept, so a library that stays opens again
const KEPT_KEYS = [LIBRARY_FOLDER_KEY, PHONE_FOLDER_KEY];

// A database still open elsewhere is deleted when the page reloads, so "blocked" is not waited for
const dropDatabase = (factory, name) => new Promise((resolve, reject) => {
    const req = factory.deleteDatabase(name);
    req.onsuccess = req.onblocked = () => resolve();
    req.onerror = () => reject(req.error);
});

export async function eraseDeviceData({ invoke = globalThis.window?.__TAURI__?.core?.invoke, factory = globalThis.indexedDB, caches = globalThis.caches, storage = globalThis.localStorage, remote = isWebRemote() } = {}) {
    // Web access: the files there are the host computer's, not this browser's
    if (invoke && !remote) {
        await Promise.resolve(invoke('web_host_stop')).catch(() => { /* not on a phone */ });
        await invoke('erase_private_files');
    }
    for (const { name } of (await factory?.databases?.()) || []) await dropDatabase(factory, name);
    for (const name of (await caches?.keys?.()) || []) await caches.delete(name);
    const kept = KEPT_KEYS.map((k) => [k, storage.getItem(k)]).filter(([, v]) => v !== null);
    // the folders to switch between are kept with it; servers and their keys go
    const folders = savedPlaces().filter((p) => p.kind !== 'server');
    if (folders.length) kept.push([LIBRARY_PLACES_KEY, JSON.stringify(folders)]);
    storage.clear();
    for (const [k, v] of kept) storage.setItem(k, v);
}
