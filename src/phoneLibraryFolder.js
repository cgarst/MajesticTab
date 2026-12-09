// phoneLibraryFolder.js
// A folder on the phone chosen as the folder library (iOS, iPadOS and Android), so a sync tool (iCloud Drive, Dropbox, Syncthing, FolderSync and the
// like) can keep it in step. The desktop chooses a path instead (libraryLocation.js).
//   - iOS: the Files app's folder picker, through plugins/ios-folder. The plugin keeps the folder grant (a bookmark) and starts access at launch; while
//     access is on the folder has an ordinary path, so the library reads and writes it like any folder. JS keeps only the name, for display.
//   - Android: the system folder picker, through tauri-plugin-android-fs. The folder has no path, only a content URI, which is kept here with the
//     permission persisted (persistPickerUriPermission), and read and written by src/storage/safFolderStore.js.
//   - iOS, iCloud Drive: the app's own iCloud folder (the ubiquity container shown as "MajesticTab" in iCloud Drive; src/icloudDrive.js). It needs no
//     picker and no grant, so only `{ kind: 'icloud' }` is kept; the path is asked for at each launch. Files not on the device are fetched with
//     icloud_download (libraryLocation.js).
// The choice is a device setting: never backed up or synced. A folder that cannot be reached any more (the person left it, removed the app's access,
// signed out of the provider) is reported as `lost`; the library opens in the default folder meanwhile, and the choice is kept so it comes back
// when access does.
import { createSafFolderStore } from './storage/safFolderStore.js';

export const PHONE_FOLDER_KEY = 'majestictab_phone_library_folder';   // JSON { kind: 'ios' | 'icloud' | 'saf', name, uri? }; absent: the default folder

const ls = () => { try { return globalThis.localStorage || null; } catch { return null; } };
const readRecord = () => { try { return JSON.parse(ls()?.getItem(PHONE_FOLDER_KEY) || 'null'); } catch { return null; } };
const writeRecord = (r) => { try { if (r) ls()?.setItem(PHONE_FOLDER_KEY, JSON.stringify(r)); else ls()?.removeItem(PHONE_FOLDER_KEY); } catch { /* storage unavailable */ } };

const tauriCore = () => globalThis.window?.__TAURI__?.core || null;

/** 'ios' or 'android' in the app on a phone or tablet, else null (the desktop app and browsers choose differently or not at all). */
export function phonePlatform() {
    if (!tauriCore()?.invoke) return null;
    const ua = globalThis.navigator?.userAgent || '';
    if (/android/i.test(ua)) return 'android';
    if (/iphone|ipad|ipod/i.test(ua) || (globalThis.navigator?.maxTouchPoints > 1 && /macintosh/i.test(ua))) return 'ios';
    return null;
}

const ios = (cmd, args) => tauriCore().invoke(`plugin:ios-folder|${cmd}`, args);

let afsOverride = null;
let afsLoaded = null;
/** The plugin's JS API, built into the Android app by build/tauri/prepare-tauri-frontend.mjs (a test passes its own). */
export function loadAndroidFs() {
    if (afsOverride) return Promise.resolve(afsOverride);
    afsLoaded = afsLoaded || import('./vendor/android-fs/android-fs.js');
    return afsLoaded;
}
export function setAndroidFsForTests(afs) { afsOverride = afs; }

let state = null;
/** Forgets what was found at launch (a test, or after the choice changes). */
export function resetPhoneFolderState() { state = null; }

/**
 * What the library folder choice is on this device, found once per run:
 *   { kind: 'none' }                                  the default folder
 *   { kind: 'path', path, name, via? }                iOS: a chosen folder, access is on; `path` is where it is
 *   { kind: 'icloud', path, name }                    iOS: the app's iCloud Drive folder; `path` is where it is
 *   { kind: 'saf', uri, name }                        Android: a chosen folder; `uri` is what safFolderStore.js takes
 *   { kind: 'lost', name, reason }                    a folder was chosen and cannot be reached: the default opens instead
 */
export function phoneFolderState() {
    // A failed check is a lost folder only for someone who chose one; otherwise there is nothing to lose
    if (!state) state = findState().catch((err) => (readRecord() ? { kind: 'lost', name: readRecord().name || '', reason: String(err?.message || err) } : { kind: 'none' }));
    return state;
}

async function findState() {
    const platform = phonePlatform();
    if (platform === 'ios' && readRecord()?.kind === 'icloud') {
        const { getIcloudDriveRoot } = await import('./icloudDrive.js');
        const path = await getIcloudDriveRoot();
        // iCloud Drive turned off or signed out: the default opens meanwhile, and the choice is kept so it comes back with iCloud
        if (!path) return { kind: 'lost', name: 'iCloud Drive', reason: 'iCloud Drive is not available. Turn it on in Settings > Apple Account > iCloud, and make sure MajesticTab is allowed to use it.' };
        return { kind: 'icloud', path, name: 'iCloud Drive' };
    }
    if (platform === 'ios') {
        const r = await ios('restore');
        if (r?.state === 'ok') { writeRecord({ kind: 'ios', name: r.name }); return { kind: 'path', path: r.path, name: r.name, via: r.via }; }
        if (r?.state === 'lost') return { kind: 'lost', name: r.name || readRecord()?.name || '', reason: r.reason || 'The folder could not be found.' };
        writeRecord(null);
        return { kind: 'none' };
    }
    if (platform === 'android') {
        const saved = readRecord();
        if (saved?.kind !== 'saf' || !saved.uri) return { kind: 'none' };
        const afs = await loadAndroidFs();
        const granted = await afs.checkPersistedPickerUriPermission(saved.uri, 'ReadAndWrite').catch(() => false);
        if (!granted) return { kind: 'lost', name: saved.name || '', reason: 'MajesticTab no longer has access to the folder.' };
        return { kind: 'saf', uri: saved.uri, name: saved.name || '' };
    }
    return { kind: 'none' };
}

/** The store over an Android folder the person chose (the app's folder library store; libraryLocation.js adds the place and the cache name). */
export async function safStoreFor(choice) {
    const afs = await loadAndroidFs();
    return createSafFolderStore(choice.uri, { afs, label: 'your library folder', rootLabel: choice.name || 'the chosen folder' });
}

/** The coordinated file operations of a folder chosen on iOS (see plugins/ios-folder), for createNativeFolderStore's `coordinate` option. */
export function iosCoordination() {
    return {
        fetch: (path) => ios('fetch', { path }),
        replace: (partial, target) => ios('replace', { path: target, from: partial }),
        move: (from, to) => ios('move', { from, to }),
        remove: (path) => ios('remove', { path }),
    };
}

/** Makes what is in the folder available on the device before a scan (iOS: a coordinated read of the folder asks the provider for its listing). Never throws. */
export async function refreshFolderListing(choice) {
    try { if (choice?.kind === 'path') await iosCoordination().fetch(choice.path); } catch { /* a scan of what is there is still worth doing */ }
}

/**
 * Opens the system folder picker. Resolves { cancelled: true } or { cancelled: false, pick, found } where `pick` goes to adoptPhoneFolder or
 * abandonPhoneFolder and `found` is what is in the folder: { empty, library, names }.
 */
export async function pickPhoneFolder() {
    const platform = phonePlatform();
    if (platform === 'ios') {
        const r = await ios('pick');
        if (r?.state !== 'ok') return { cancelled: true };
        const names = (await globalThis.window.__TAURI__.core.invoke('library_folder_root', { chosen: r.path }).then(() => globalThis.window.__TAURI__.fs.readDir(r.path))).map((e) => e.name).filter((n) => n && !n.startsWith('.'));
        return { cancelled: false, pick: { kind: 'ios', name: r.name, path: r.path }, found: { names, empty: names.length === 0, library: names.includes('_library') } };
    }
    if (platform === 'android') {
        const afs = await loadAndroidFs();
        const uri = await afs.showOpenDirPicker({});
        if (!uri) return { cancelled: true };
        const previous = readRecord();
        // The permission is kept now, since the folder is read to say what is in it; a choice that is not confirmed gives it back
        await afs.persistPickerUriPermission(uri);
        const md = await afs.getMetadata(uri).catch(() => null);
        const rows = await afs.readDir(uri);
        const names = rows.map((r) => r.name).filter((n) => n && !n.startsWith('.'));
        return {
            cancelled: false,
            pick: { kind: 'saf', uri, name: md?.name || 'Chosen folder', previousUri: previous?.kind === 'saf' ? previous.uri : null },
            found: { names, empty: names.length === 0, library: names.includes('_library') },
        };
    }
    throw new Error('This device cannot choose a library folder.');
}

/**
 * iOS: what is in the app's iCloud Drive folder, before it becomes the library folder: { pick: { kind: 'icloud', name }, found } (the shape
 * pickPhoneFolder answers, for adoptPhoneFolder). Throws when iCloud Drive is not available.
 */
export async function inspectIcloudFolder() {
    if (phonePlatform() !== 'ios') throw new Error('iCloud Drive is not available on this device.');
    const { getIcloudDriveRoot, ICLOUD_UNAVAILABLE_MESSAGE } = await import('./icloudDrive.js');
    const root = await getIcloudDriveRoot();
    if (!root) throw new Error(ICLOUD_UNAVAILABLE_MESSAGE);
    const names = (await globalThis.window.__TAURI__.fs.readDir(root)).map((e) => e.name).filter((n) => n && !n.startsWith('.'));
    return { pick: { kind: 'icloud', name: 'iCloud Drive', path: root }, found: { names, empty: names.length === 0, library: names.includes('_library') } };
}

const sameUri = (a, b) => Boolean(a && b && (a.uri || a) === (b.uri || b));

/** Makes a picked folder the library folder from the next start. The app reloads afterwards (the caller). */
export async function adoptPhoneFolder(pick) {
    if (pick.kind === 'icloud') {
        await ios('forget').catch(() => {});   // a folder chosen in Files before is let go
        writeRecord({ kind: 'icloud', name: pick.name });
    } else if (pick.kind === 'ios') {
        await ios('keep');
        writeRecord({ kind: 'ios', name: pick.name });
    } else {
        const afs = await loadAndroidFs();
        // The folder it replaces is let go, so the permissions the system allows to an app are not used up by old choices
        if (pick.previousUri && !sameUri(pick.previousUri, pick.uri)) await afs.releasePersistedPickerUriPermission(pick.previousUri).catch(() => {});
        writeRecord({ kind: 'saf', uri: pick.uri, name: pick.name });
    }
    resetPhoneFolderState();
}

/** The person did not confirm: the grant the pick took is given back, and the folder they had stays. */
export async function abandonPhoneFolder(pick) {
    if (pick.kind === 'icloud') return;   // nothing was taken
    if (pick.kind === 'ios') { await ios('restore').catch(() => {}); return; }
    const afs = await loadAndroidFs();
    const current = readRecord();
    if (!(current?.kind === 'saf' && sameUri(current.uri, pick.uri))) await afs.releasePersistedPickerUriPermission(pick.uri).catch(() => {});
}

/** Back to the default folder. Nothing is copied or removed: the chosen folder keeps its files. */
export async function useDefaultPhoneFolder() {
    const platform = phonePlatform();
    const saved = readRecord();
    if (platform === 'ios') await ios('forget').catch(() => {});
    if (platform === 'android' && saved?.kind === 'saf') (await loadAndroidFs()).releasePersistedPickerUriPermission(saved.uri).catch(() => {});
    writeRecord(null);
    resetPhoneFolderState();
}

function canRedrawLibraryInBackground(modal, doc = globalThis.document) {
    if (!modal.isLibraryOpen()) return false;
    if (modal.getActiveLibraryView?.() !== 'library') return false;
    if (doc?.querySelector?.('.modal.show, .theme-modal-backdrop')) return false;
    const active = doc?.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable)) return false;
    return true;
}

function librarySignature(lib) {
    return lib.listSongs().map((v) => {
        const scores = (v.scores || []).map((s) => `${s.id}:${s.name || ''}:${s.tuning || ''}`).join(',');
        return `${v.path}|${v.title || ''}|${v.artist || ''}|${v.album || ''}|${v.pinned ? 1 : 0}|${v.defaultTab || ''}|${v.tuning || ''}|${scores}|${(v.unmapped?.audio || []).length}`;
    }).join('\n');
}

/**
 * Reads the library folder again and redraws the library when what is in it changed (a song, a score, a recording, or metadata added or
 * edited by a sync tool). Nothing is redrawn when the listing is the same, or while a dialog/input/other view is active, and scroll is kept.
 */
export async function rescanLibrary() {
    const { getFolderLibrary } = await import('./folderLibraryPath.js');
    const lib = getFolderLibrary();
    if (!lib?.enabled || !lib.snapshot?.()) return false;
    const before = librarySignature(lib);
    await lib.refresh();
    if (librarySignature(lib) === before) return false;
    const { markFolderLibraryStale } = await import('./folderLibrarySongs.js');
    markFolderLibraryStale();
    const modal = await import('./libraryModal.js');
    if (canRedrawLibraryInBackground(modal)) await modal.renderLibraryModal({ keepScroll: true });
    return true;
}

const RESUME_MIN_MS = 4000;
const PERIODIC_RESCAN_MS = 45000;
let resumeBound = false;
let lastRescan = 0;
let rescanInFlight = null;
let periodicTimer = null;
/**
 * Re-reads the library when the app returns to the foreground or regains focus (throttled to every few seconds), and periodically while the
 * Library screen is open and visible so external sync tools are picked up without restarting. Binds once.
 */
export function bindRescanOnResume(
    rescan,
    choice,
    {
        doc = globalThis.document,
        win = globalThis.window,
        now = () => Date.now(),
        isLibraryOpen = null,
        setIntervalFn = globalThis.setInterval,
        clearIntervalFn = globalThis.clearInterval,
        intervalMs = PERIODIC_RESCAN_MS,
    } = {},
) {
    if (resumeBound || !doc?.addEventListener) return false;
    resumeBound = true;
    const run = async () => {
        if (doc.visibilityState !== 'visible' || rescanInFlight || now() - lastRescan < RESUME_MIN_MS) return;
        lastRescan = now();
        rescanInFlight = (async () => {
            await refreshFolderListing(choice);
            try { await rescan(); } catch { /* the next resume or tick tries again */ }
        })().finally(() => { rescanInFlight = null; });
        await rescanInFlight;
    };
    const onResume = () => run();
    doc.addEventListener('visibilitychange', onResume);
    win?.addEventListener?.('focus', onResume);
    if (typeof setIntervalFn === 'function' && intervalMs > 0) {
        const timerId = setIntervalFn(async () => {
            if (doc.visibilityState !== 'visible') return;
            const open = isLibraryOpen ? isLibraryOpen() : (await import('./libraryModal.js')).isLibraryOpen();
            if (open) await run();
        }, intervalMs);
        timerId?.unref?.();
        periodicTimer = () => clearIntervalFn?.(timerId);
    }
    return true;
}
export function resetResumeForTests() {
    resumeBound = false; lastRescan = 0; rescanInFlight = null;
    try { periodicTimer?.(); } catch { /* ignore */ }
    periodicTimer = null;
}
