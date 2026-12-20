// libraryReadNative.js
// The page's side of the native library read (src-tauri/src/library_read.rs, the library-read crate): listing, reconcile, score hashes and the reading
// of every song folder's packs and JSON files, on a thread of the app's own under the platform's background task, so a first read of a large library
// goes on when the app is left. The merge (songFolderMerge.js) stays here. Anything the native side cannot read exactly as songFolderReconcile.js and
// gatherSongInputs would, it hands back (`needsJs`), and the page reads that with its own code. The browser library never comes here.
//
// It keeps nothing: the state of the last read (the page's cache) goes in and comes back. Nothing of it is a setting, and nothing reaches a pack.

/** The place the native side reads, from the library store's `libraryPlace`; null for a place it does not read (the browser library). */
export function nativePlaceOf(place) {
    if (!place) return null;
    if (place.kind === 'folder' && typeof place.root === 'string' && place.root) return { kind: 'path', root: place.root, stubs: place.chosen === true };
    if (place.kind === 'saf-folder' && place.uri) return { kind: 'saf', uri: JSON.stringify(typeof place.uri === 'string' ? { uri: place.uri, documentTopTreeUri: null } : place.uri) };
    return null;
}

/**
 * The shape of what the native read gathers for a song folder, which the page saves per folder (folderLibrary.js, the cache database's `inputs` table) and uses
 * instead of reading the folder again while its fingerprint is the same. Raise it in the same change that alters what library-read's gather.rs returns,
 * or reads from a pack or JSON file differently: saved inputs of another format are dropped and read again.
 */
export const NATIVE_INPUTS_FORMAT = 4;

let availability = null;
/**
 * Reads the library natively.
 * @param place   from `nativePlaceOf`
 * @param state   the cache's state of the last read, or null
 * @param known   { path: fingerprint } of the song folders whose views the page holds: not read again while their fingerprint is the same
 * @param onEvent called with each message: { type: 'listed', found } | { type: 'reconciled', result } | { type: 'song', path, inputs | needsJs } | { type: 'progress', done, total }
 * @param options.announce  run under the platform's background task, with its notification (default true)
 * @returns {Promise<{ status: 'done', hashes } | { status: 'needsJs', why } | { status: 'cancelled' } | null>} null: no native read here
 */
export async function nativeRead(place, state, known, onEvent, { announce = true } = {}) {
    const remote = globalThis.window?.__MT_REMOTE__;   // web access: the computer reads it
    if (remote) return remote.libraryRead(state || null, known, onEvent);
    const core = globalThis.window?.__TAURI__?.core;
    if (!core?.invoke || !core.Channel) return null;
    if (availability === null) availability = Promise.resolve(core.invoke('library_read_available')).then(Boolean, () => false);
    if (!(await availability)) return null;
    const channel = new core.Channel();
    let seenDone = false;
    let resolveDone = null;
    const channelDone = new Promise((r) => { resolveDone = r; });
    channel.onmessage = (m) => {
        if (m?.type === 'done') { seenDone = true; resolveDone?.(); return; }
        onEvent?.(m);
    };
    const res = await core.invoke('library_read', { place, state: state || null, known, announce, onEvent: channel });
    if (res?.status === 'done' && res.channelDone && !seenDone) await channelDone;
    return res;
}
