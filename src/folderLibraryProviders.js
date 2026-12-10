// folderLibraryProviders.js
// The search providers in the folder library: `_library/settings/search-providers.json` (storage/librarySettings.js) kept in step both ways with
// this device's list (majestictab_tab_sources and its deleted markers). The folder is carried between devices by whatever syncs it (a cloud drive's
// own client, a file sync tool), so the merge runs here: when the library's tree is read (folderLibrarySongs) and when the list is edited in
// Settings (webSearch.saveSources announces it). Newer edit wins and a deletion marker beats older edits (recordSync.mergeSourceLists).
// A file this app cannot read, or one from a newer version, is left as it is and only this device's list is used.
import { PROVIDERS_PATH, parseProviders, serializeProviders, mergeProviders, newProviders } from './storage/librarySettings.js';
import { TAB_SOURCES_KEY, TAB_SOURCES_DELETED_KEY, SOURCES_SAVED_EVENT, readSourceList, readTombstones, defaultFirst } from './recordSync.js';
import { getFolderLibrary } from './folderLibraryPath.js';

const dec = new TextDecoder(), enc = new TextEncoder();

/** This device's list (browser); tests pass their own. */
export function deviceProviders(ls = globalThis.localStorage) {
    return {
        get: () => ({ sources: readSourceList(ls.getItem(TAB_SOURCES_KEY)), deleted: readTombstones(ls.getItem(TAB_SOURCES_DELETED_KEY)) }),
        set: ({ sources, deleted }) => {
            applying = true;
            try {
                ls.setItem(TAB_SOURCES_KEY, JSON.stringify(sources));
                ls.setItem(TAB_SOURCES_DELETED_KEY, JSON.stringify(deleted));
            } finally { applying = false; }
            try { globalThis.dispatchEvent?.(new CustomEvent('majestictab:tab-sources-changed')); } catch { /* no events here */ }
        },
    };
}
let applying = false;   // the merge's own write to this device's list is not an edit to push back

async function readText(store, path) {
    const st = await store.stat(path);
    if (!st) return { text: null, version: null };
    try { return { text: dec.decode(await store.read(path)), version: st.version }; } catch (err) { if (err?.name === 'NotFoundError') return { text: null, version: null }; throw err; }
}

/**
 * One merge of the providers file in `store` with `device` ({ get, set }). The file is created from this device's list when it is missing.
 * Resolves { wroteFile, changedDevice } or { skipped: problems } for a file that is left alone.
 */
export async function mergeProvidersWithFolder(store, device, { attempts = 2 } = {}) {
    for (let i = 0; ; i++) {
        const { text, version } = await readText(store, PROVIDERS_PATH);
        const parsed = text === null ? null : parseProviders(text);
        if (parsed?.readOnly) return { skipped: parsed.problems };
        const now = device.get();
        const merged = mergeProviders(parsed?.doc || newProviders(), now);
        const out = serializeProviders(merged);
        let changedDevice = false;
        if (serializeProviders(newProviders(now.sources, now.deleted)) !== out) {
            // The file lists providers by id; keep this device's order, with new ones at the end and the default first.
            const at = new Map(now.sources.map((s, n) => [s.id, n]));
            const sources = [...merged.sources].sort((a, b) => (at.get(a.id) ?? at.size) - (at.get(b.id) ?? at.size));
            device.set({ sources: defaultFirst(sources), deleted: merged.deleted });
            changedDevice = true;
        }
        if (text === out) return { wroteFile: false, changedDevice };
        try {
            await store.write(PROVIDERS_PATH, enc.encode(out), { ifVersion: version });
            return { wroteFile: true, changedDevice };
        } catch (err) {
            if (err?.name !== 'ConflictError' || i + 1 >= attempts) throw err;   // changed on disk meanwhile: read it again and merge once more
        }
    }
}

let running = null, again = false, listening = false;
/** Merges the library's providers file with this device's list. Does nothing where this device keeps no library. Calls in progress are joined. */
export async function syncFolderProviders(lib = getFolderLibrary()) {
    if (!lib?.enabled) return null;
    listenForEdits();
    if (running) { again = true; return running; }
    running = (async () => {
        let out = null;
        do {
            again = false;
            try {
                const ctx = await lib.storeContext();
                if (ctx?.store) out = await mergeProvidersWithFolder(ctx.store, deviceProviders());
            } catch (err) { console.warn('[search providers] the library folder’s list could not be merged', err); }
        } while (again);
        return out;
    })().finally(() => { running = null; });
    return running;
}

/** An edit in Settings goes into the library folder (once, after a burst of saves). */
function listenForEdits() {
    if (listening || typeof globalThis.addEventListener !== 'function') return;
    listening = true;
    let timer = null;
    globalThis.addEventListener(SOURCES_SAVED_EVENT, () => {
        if (applying) return;
        clearTimeout(timer);
        timer = setTimeout(() => { syncFolderProviders().catch(() => {}); }, 400);
    });
}
