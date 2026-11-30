// storage/oldLayoutRemoval.js
// The cloud hand-over, step 5 (decided 2026-11-28): "Remove the old library from <location>". Any device that converted or downloaded the
// library may do it. Older versions of the app are stopped first: store.json is raised to format 2, which they refuse ("made by a newer
// MajesticTab"; their pack sync throws StoreTooNewError before planning anything), and checked by reading it back. Only then is the old layout
// removed: packs/, blobs/, manifests/, library.json, tombstones.json, the old profile.json and soundfonts/. Kept: store.json (the stop),
// classtab/ and the folder library's tree. Without the raised store.json an older device would rebuild the packs and delete every song record
// and setlist on itself (reproduced with v1.2.10's code), so the format goes first and is never undone. An interrupted run is finished by
// running it again; the old layout never comes back meanwhile, since older versions stay stopped.
import { readJsonIfExists, writeJson } from './contract.js';
import { readConversionMarker } from './conversionMarker.js';
import { fontIdOfPath, SOUNDFONT_DIR } from './librarySettings.js';

export const OLD_LAYOUT_DIRS = Object.freeze(['packs/', 'blobs/', 'manifests/', 'soundfonts/']);
export const OLD_LAYOUT_FILES = Object.freeze(['library.json', 'tombstones.json', 'profile.json']);
/** The store.json format older versions refuse (their STORE_FORMAT is 1). */
export const STOPPED_FORMAT = 2;
const isOld = (path) => OLD_LAYOUT_FILES.includes(path) || OLD_LAYOUT_DIRS.some((d) => path.startsWith(d));

/**
 * Whether "Remove the old library" is offered for `remote`. Reads only.
 * Preconditions: the cloud has the conversion marker; this device converted or downloaded (its manifest is done); it has synced with this
 * location (a baseline); every song the marker counts is there in the folder layout; every old SoundFont is in _library/soundfonts/ at its
 * size; and something of the old layout is left to remove.
 * @returns { ok, reason?, old: { files, bytes } }
 */
export async function oldLayoutRemovable({ remote, manifest, baseline }) {
    const all = await remote.list('');
    const old = all.filter((e) => isOld(e.path));
    const info = { files: old.length, bytes: old.reduce((n, e) => n + (e.size || 0), 0) };
    if (!old.length) return { ok: false, reason: 'nothing-left', old: info };
    if (!manifest || manifest.state !== 'done') return { ok: false, reason: 'not-converted-here', old: info };
    if (!baseline || !Object.keys(baseline.files || {}).length) return { ok: false, reason: 'not-synced-here', old: info };
    const marker = await readConversionMarker(remote);
    if (!marker) return { ok: false, reason: 'no-marker', old: info };
    // the marker counts the library's songs and books (folderLibrary.listSongs), so a book folder's book.json counts here too
    const songs = all.filter((e) => /(^|\/)(song|book)\.json$/.test(e.path) && !isOld(e.path)).length;
    if (Number.isFinite(marker.songs) && songs < marker.songs) return { ok: false, reason: 'songs-missing', old: info };
    const newFonts = new Map(all.filter((e) => e.path.startsWith(SOUNDFONT_DIR) && !/\.json$/i.test(e.path)).map((e) => [fontIdOfPath(e.path), e.size]));
    for (const e of all.filter((x) => x.path.startsWith('soundfonts/'))) {
        const id = e.path.slice('soundfonts/'.length).replace(/\.sf[23]$/i, '');
        if (newFonts.get(id) !== e.size) return { ok: false, reason: 'soundfont-not-moved', id, old: info };
    }
    return { ok: true, old: info };
}

/**
 * Removes the old layout from `remote` (see the header). `shouldStop` is checked between files; a stopped run leaves older versions stopped and
 * the rest of the old layout in place, and running it again finishes it.
 * @returns { ok, stopped?, removed, left, formatRaised }
 */
export async function removeOldLayout({ remote, appVersion = '', now = Date.now(), shouldStop = () => false, onProgress = () => {} }) {
    // 1. stop older versions: store.json at format 2, read back
    const cur = await readJsonIfExists(remote, 'store.json');
    let formatRaised = false;
    if (!cur || !(Number(cur.format) >= STOPPED_FORMAT)) {
        const st = await remote.stat('store.json');
        await writeJson(remote, 'store.json', { ...(cur || {}), format: STOPPED_FORMAT, minApp: appVersion || cur?.minApp || null, oldLayoutRemovedAt: new Date(now).toISOString() }, { ifVersion: st ? st.version : null });
        formatRaised = true;
    }
    const back = await readJsonIfExists(remote, 'store.json');
    if (!back || Number(back.format) < STOPPED_FORMAT) throw new Error('store.json did not read back with the new format, so nothing was removed');
    // 2. the old layout, file by file
    const old = (await remote.list('')).filter((e) => isOld(e.path));
    let removed = 0;
    for (const e of old) {
        if (shouldStop()) return { ok: false, stopped: true, removed, left: old.length - removed, formatRaised };
        await remote.delete(e.path);
        removed++;
        onProgress({ current: removed, total: old.length, name: e.path });
    }
    const left = (await remote.list('')).filter((e) => isOld(e.path)).length;
    return { ok: left === 0, removed, left, formatRaised };
}
