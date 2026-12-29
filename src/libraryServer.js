// libraryServer.js
// The library on a server the person hosts (storage/httpLibraryStore.js; the server is build/cloud-library/). Its address
// and key are kept on this device only: they are not settings that sync, and are not in a backup.
import { createHttpLibraryStore } from './storage/httpLibraryStore.js';
import { prepareMirror, savedMirror, savedCopy } from './storage/cloudMirror.js';
import { withMediaCache } from './storage/mediaCache.js';
import { showBusyToast, dismissToast } from './utils/toast.js';

export const LIBRARY_SERVER_KEY = 'majestictab_library_server';

// The app's own request function has no cross-origin limits; the page's is used where there is none
const send = (...args) => (globalThis.window?.__TAURI__?.http?.fetch || globalThis.fetch)(...args);

/** { url, key, label } of the server this device uses, or null. */
export function libraryServer() {
    try {
        const saved = JSON.parse(globalThis.localStorage?.getItem(LIBRARY_SERVER_KEY) || 'null');
        return saved?.url && saved?.key ? saved : null;
    } catch { return null; }
}

export const forgetLibraryServer = () => globalThis.localStorage.removeItem(LIBRARY_SERVER_KEY);

/** Checks that the server answers at `url` and takes `key`, then keeps them. Throws with the reason, keeping nothing. */
export async function connectLibraryServer({ url, key }, { fetch = send } = {}) {
    const address = String(url || '').trim(), secret = String(key || '').trim();
    let protocol = '';
    try { protocol = new URL(address).protocol; } catch { /* said below */ }
    if (protocol !== 'https:') throw new Error('The server address must be a full address that starts with https');
    if (!secret) throw new Error('The key is needed');
    const store = createHttpLibraryStore({ url: address, key: secret, fetch });
    await store.open();
    globalThis.localStorage.setItem(LIBRARY_SERVER_KEY, JSON.stringify({ url: address, key: secret, label: store.label }));
    return store.label;
}

// one local copy and one cache per server address
const tag = (text) => { let h = 2166136261; for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(36); };

const SLOW_MS = 800;   // a download shorter than this shows nothing
const TOAST = 'library-download';

/** Says how far the downloads under way are. */
function downloadNotice(label) {
    let timer = null, shown = false, percent = -1, text = '';
    return (loaded, total) => {
        if (!total) {
            clearTimeout(timer);
            if (shown) dismissToast(TOAST);
            timer = null; shown = false; percent = -1;
            return;
        }
        const now = Math.min(99, Math.floor(loaded * 100 / total));
        if (now === percent) return;
        percent = now;
        text = `Downloading from ${label}: ${now}%`;
        if (shown) showBusyToast(text, TOAST);
        else timer ||= setTimeout(() => { shown = true; showBusyToast(text, TOAST); }, SLOW_MS);
    };
}

/** The store the folder library opens for the server `saved`. */
export function libraryServerStore(saved, { fetch = send } = {}) {
    const store = createHttpLibraryStore({ url: saved.url, key: saved.key, fetch });
    const local = async () => {
        const tauri = globalThis.window.__TAURI__;
        const cache = String(await tauri.path.appCacheDir()).replace(/[\\/]+$/, '');
        return { fs: tauri.fs, root: `${cache}/cloud-library/${tag(saved.url)}` };
    };
    const open = store.open;
    withMediaCache(store, {
        place: async () => { const { fs, root } = await local(); return { fs, root: `${root}/media` }; },
        onProgress: downloadNotice(saved.label || 'your server'),
    });
    return Object.assign(store, {
        libraryPlace: { kind: 'server', root: saved.label || 'your server', name: saved.label || 'your server' },
        cacheName: `majestictab_library_cache:server:${tag(saved.url)}`,
        // with a copy on the device the library opens without waiting for the server
        async open() {
            if (!(await this.savedPlace())) return open.call(this);
            open.call(this).catch((err) => console.warn('[library] the server did not answer', err));
            return true;
        },
        async savedPlace() {
            try { return await savedMirror(await local()); } catch { return null; }
        },
        async deviceCopy() {
            try { return await savedCopy(await local()); } catch { return null; }
        },
        async prepareRead({ onProgress } = {}) {
            return prepareMirror({ store, ...await local(), onProgress });
        },
    });
}
