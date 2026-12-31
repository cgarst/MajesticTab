// libraryServer.js
// The library on a server the person hosts (storage/httpLibraryStore.js; the server is build/cloud-library/). Its address
// and key are kept on this device only: they are not settings that sync, and are not in a backup. A server may let a
// device read and not change: the app then offers no changes (webReadOnly.js).
import { StorageError } from './storage/contract.js';
import { createHttpLibraryStore } from './storage/httpLibraryStore.js';
import { prepareMirror, savedMirror, savedCopy } from './storage/cloudMirror.js';
import { withMediaCache } from './storage/mediaCache.js';
import { withKnownFiles } from './storage/knownFiles.js';
import { showBusyToast, updateBusyToast, dismissToast } from './utils/toast.js';
import { setLoadingNote } from './utils/loadingCard.js';
import { phonePlatform } from './phoneLibraryFolder.js';
import { LIBRARY_SERVER_KEY, rememberActivePlace } from './libraryPlaces.js';

export { LIBRARY_SERVER_KEY };

/** { url, key, label, readOnly } of the server this device uses, or null. `key` is '' where reading needs none. */
export function libraryServer() {
    try {
        const saved = JSON.parse(globalThis.localStorage?.getItem(LIBRARY_SERVER_KEY) || 'null');
        return saved?.url && typeof saved.key === 'string' ? saved : null;
    } catch { return null; }
}

export const forgetLibraryServer = () => globalThis.localStorage.removeItem(LIBRARY_SERVER_KEY);

function keep(server) {
    globalThis.localStorage.setItem(LIBRARY_SERVER_KEY, JSON.stringify(server));
    rememberActivePlace();
}

/** Asks the server again whether it takes changes, and keeps the answer. */
export async function serverAllowsChanges({ tauri } = {}) {
    const saved = libraryServer();
    if (!saved) return true;
    const allows = await createHttpLibraryStore({ url: saved.url, key: saved.key, tauri, page: null }).canWrite();
    const now = libraryServer();   // it may have been changed or left meanwhile
    if (now?.url === saved.url && now.key === saved.key) keep({ ...now, readOnly: !allows });
    return allows;
}

/** Checks that the server answers at `url` and takes `key`, then keeps them. Throws with the reason, keeping nothing. */
export async function connectLibraryServer({ url, key }, { tauri } = {}) {
    const address = String(url || '').trim(), secret = String(key || '').trim();
    let protocol = '';
    try { protocol = new URL(address).protocol; } catch { /* said below */ }
    if (protocol !== 'https:') throw new Error('The server address must be a full address that starts with https');
    const store = createHttpLibraryStore({ url: address, key: secret, tauri });
    try { await store.open(); } catch (err) {
        if (!secret && err?.code === 'unauthorized') throw new Error('This server needs its key');
        throw err;
    }
    await rememberActivePlace();   // the library being left
    keep({ url: address, key: secret, label: store.label, readOnly: !await store.canWrite() });
    return store.label;
}

// one local copy and one cache per server address
const tag = (text) => { let h = 2166136261; for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(36); };

const SLOW_MS = 800;     // a download shorter than this shows nothing
const SETTLE_MS = 1000;  // a song is read file by file: one that follows this soon is the same download
const TOAST = 'library-download';

/** The notice's words, kept short so the loading card's one status line never cuts them off. */
export function downloadText(loaded, total, done, files) {
    const which = files > 1 ? ` file ${Math.min(done + 1, files)} of ${files},` : '';
    return `Downloading${which} ${Math.floor((loaded / total) * 100)}%`;
}

/**
 * Says that files are being downloaded: on the loading card while a song opens, else in one notice.
 * The count and percentage are of the downloads under way: what a song reads later is not known yet.
 */
export function downloadNotice() {
    let waiting = null, settling = null, shown = false, text = '';
    const done = () => {
        clearTimeout(waiting);
        if (shown) dismissToast(TOAST);
        waiting = null; shown = false;
    };
    return (loaded, total, finished, files) => {
        clearTimeout(settling);
        if (!total) { settling = setTimeout(done, SETTLE_MS); return; }
        text = downloadText(loaded, total, finished, files);
        if (setLoadingNote(text)) done();
        else if (shown) updateBusyToast(text, TOAST);
        else waiting ||= setTimeout(() => { shown = true; showBusyToast(text, TOAST); }, SLOW_MS);
    };
}

const IDLE_MS = 5 * 60000;   // away this long, the server has likely gone to sleep
let stopWaking = () => {};

/** Pings the server when the person comes back to the app after a while, so the next song does not wait for it to start. */
function wakeOnReturn(store) {
    const page = globalThis.document;
    if (!page?.addEventListener) return;
    let left = 0;
    const onChange = () => {
        if (page.visibilityState === 'hidden') left = Date.now();
        else if (left && Date.now() - left >= IDLE_MS) { left = 0; store.ping().catch(() => {}); }
    };
    stopWaking();
    page.addEventListener('visibilitychange', onChange);
    stopWaking = () => page.removeEventListener('visibilitychange', onChange);
}

// On phones and tablets a song's files are downloaded by the app (server_fetch_commands.rs), as iOS may suspend the page once the app is left: all
// of them are asked for at once, and the page takes each one over when it can
function fetchSongNatively(store, saved, invoke) {
    return (path, title, onProgress) => store.fetchAhead(`${path}/`, async ({ dir, files }) => {
        await invoke('server_fetch', { url: saved.url, key: saved.key, dir, title: title || '', files });
        return (name, onBytes) => {
            const channel = new globalThis.window.__TAURI__.core.Channel();
            channel.onmessage = onBytes;
            return invoke('server_fetch_wait', { name, onBytes: channel });
        };
    }, onProgress);
}

/** The store the folder library opens for the server `saved`. */
export function libraryServerStore(saved, { tauri } = {}) {
    const store = createHttpLibraryStore({ url: saved.url, key: saved.key, tauri });
    const local = async () => {
        const tauri = globalThis.window.__TAURI__;
        const cache = String(await tauri.path.appCacheDir()).replace(/[\\/]+$/, '');
        return { fs: tauri.fs, root: `${cache}/cloud-library/${tag(saved.url)}` };
    };
    // refused here, so that the app's own upkeep sends a read-only server nothing
    for (const name of ['write', 'delete', 'move', 'copy']) {
        const send = store[name];
        store[name] = async (...args) => {
            if (libraryServer()?.readOnly) throw Object.assign(new StorageError('This library is read-only'), { code: 'read_only' });
            return send(...args);
        };
    }
    withKnownFiles(store);
    wakeOnReturn(store);
    const open = store.open;
    withMediaCache(store, {
        place: async () => { const { fs, root } = await local(); return { fs, root: `${root}/media` }; },
        onProgress: downloadNotice(),
    });
    const invoke = globalThis.window?.__TAURI__?.core?.invoke;
    return Object.assign(store, {
        libraryPlace: {
            kind: 'server', root: saved.label || 'your server', name: saved.label || 'your server',
            ...(invoke && phonePlatform() ? { fetchSong: fetchSongNatively(store, saved, invoke) } : {}),
        },
        cacheName: `majestictab_library_cache:server:${tag(saved.url)}`,
        // with a copy on the device the library opens without waiting for the server
        async open() {
            if (!(await this.savedPlace())) return open.call(this);
            open.call(this).catch((err) => console.warn('[library] the server did not answer', err));
            return true;
        },
        async savedPlace() {
            try {
                const place = await savedMirror(await local());
                if (place) store.seed(place.listing);
                return place;
            } catch { return null; }
        },
        async deviceCopy() {
            try { return await savedCopy(await local()); } catch { return null; }
        },
        async prepareRead({ onProgress } = {}) {
            return prepareMirror({ store, ...await local(), onProgress });
        },
    });
}
