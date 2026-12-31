// libraryPlaces.js
// The libraries this device has opened (folders and servers), so the person can switch between them. One is active at a
// time, and which one is said by the settings libraryLocation.js, phoneLibraryFolder.js and libraryServer.js read; this
// keeps the others and writes those settings to switch. The default folder is always there and is not listed here.
// A device setting: never backed up or synced, and it holds the servers' keys.

export const LIBRARY_PLACES_KEY = 'majestictab_library_places';
export const LIBRARY_FOLDER_KEY = 'majestictab_library_folder';   // the folder chosen on the desktop (empty: the default)
export const PHONE_FOLDER_KEY = 'majestictab_phone_library_folder';   // JSON { kind: 'ios' | 'icloud' | 'saf', name, uri?, id?, path? }
export const LIBRARY_SERVER_KEY = 'majestictab_library_server';   // JSON { url, key, label, readOnly }
export const DEFAULT_PLACE_ID = 'default';

const ls = () => { try { return globalThis.localStorage || null; } catch { return null; } };
const read = (key) => { try { return JSON.parse(ls()?.getItem(key) || 'null'); } catch { return null; } };
const write = (key, value) => { try { if (value == null) ls()?.removeItem(key); else ls()?.setItem(key, typeof value === 'string' ? value : JSON.stringify(value)); } catch { /* storage unavailable */ } };
const ios = (cmd, id) => globalThis.window.__TAURI__.core.invoke(`plugin:ios-folder|${cmd}`, id === undefined ? undefined : { id });
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export function savedPlaces() {
    const list = read(LIBRARY_PLACES_KEY);
    return Array.isArray(list) ? list.filter((p) => p?.id && p.kind) : [];
}

function upsert(place) {
    const list = savedPlaces();
    const at = list.findIndex((p) => p.id === place.id);
    if (at < 0) list.push(place); else list[at] = place;
    write(LIBRARY_PLACES_KEY, list);
}

const remove = (id) => write(LIBRARY_PLACES_KEY, savedPlaces().filter((p) => p.id !== id));

/** The active library as the list holds it, or null for the default folder. */
export function activePlace() {
    const server = read(LIBRARY_SERVER_KEY);
    if (server?.url && typeof server.key === 'string') return { ...server, id: `server:${server.url}`, kind: 'server' };
    const phone = read(PHONE_FOLDER_KEY);
    if (phone?.kind === 'saf' && phone.uri) return { id: `saf:${phone.uri.uri || phone.uri}`, kind: 'saf', name: phone.name, uri: phone.uri };
    if (phone?.kind === 'icloud') return { id: 'icloud', kind: 'icloud', name: 'iCloud Drive' };
    if (phone?.kind === 'ios') return { id: `ios:${phone.id || ''}`, kind: 'ios', name: phone.name, ref: phone.id, path: phone.path };
    const path = ls()?.getItem(LIBRARY_FOLDER_KEY);
    return path ? { id: `folder:${path}`, kind: 'folder', path } : null;
}

export const activePlaceId = () => activePlace()?.id || DEFAULT_PLACE_ID;

/** Keeps the active library in the list; called before and after anything changes which one that is. */
export async function rememberActivePlace() {
    let place = activePlace();
    if (!place) return;
    if (place.kind === 'ios' && !place.ref) {   // a folder chosen before there was a list
        write(PHONE_FOLDER_KEY, { ...read(PHONE_FOLDER_KEY), id: newId() });
        place = activePlace();
    }
    upsert(place);
    // the folder plugin keeps a bookmark for each, copied from the active one
    if (place.kind === 'ios') await ios('save', place.ref).catch((err) => console.warn('[library] could not keep the folder', err));
}

/** The list's id for an iOS folder picked at `path`: the one it has, or a new one. */
export const iosFolderId = (path) => savedPlaces().find((p) => p.kind === 'ios' && p.path === path)?.ref || newId();

/** Makes `id` (a listed library, or the default folder) the active one from the next start. The caller restarts the app. */
export async function openSavedPlace(id, { phone = false } = {}) {
    const place = savedPlaces().find((p) => p.id === id);
    if (!place && id !== DEFAULT_PLACE_ID) throw new Error('That library is not in the list any more');
    await rememberActivePlace();
    if (place?.kind === 'server') {
        const { id: _, kind, ...server } = place;
        write(LIBRARY_SERVER_KEY, server);
        return;
    }
    if (place?.kind === 'ios') await ios('select', place.ref);
    else if (!place && phone) await ios('forget').catch(() => {});   // Android has no such plugin
    write(LIBRARY_SERVER_KEY, null);
    write(LIBRARY_FOLDER_KEY, place?.kind === 'folder' ? place.path : null);
    write(PHONE_FOLDER_KEY, place?.kind === 'ios' ? { kind: 'ios', name: place.name, id: place.ref, path: place.path }
        : place?.kind === 'icloud' ? { kind: 'icloud', name: place.name }
        : place?.kind === 'saf' ? { kind: 'saf', name: place.name, uri: place.uri }
        : null);
}

/** Takes a library off the list and gives back the access held for it. Its files stay. The active one cannot go. */
export async function forgetPlace(id) {
    if (id === activePlaceId()) return;
    const place = savedPlaces().find((p) => p.id === id);
    remove(id);
    if (place?.kind === 'ios') await ios('drop', place.ref).catch(() => {});
    if (place?.kind === 'saf') {
        const { loadAndroidFs } = await import('./phoneLibraryFolder.js');
        await (await loadAndroidFs()).releasePersistedPickerUriPermission(place.uri).catch(() => {});
    }
}

/** The library moved from one desktop folder to another: the old one is no longer a library. */
export function movedPlace(fromPath) {
    if (fromPath) remove(`folder:${fromPath}`);
}
