// setlistSource.js
// The setlist list, picker and player read setlists through this file: the library's `_library/setlists` record (folderLibrarySetlists.js),
// its songs and its recents. A browser that keeps no library (libraryHere.js) has none of them.
import * as folder from './folderLibrarySetlists.js';
import { getFolderLibrary } from './folderLibraryPath.js';
import { folderLibrarySongs, folderLibrarySong } from './folderLibrarySongs.js';
import { folderRecents } from './folderLibraryRecents.js';

const on = () => { try { const lib = getFolderLibrary(); return lib?.enabled ? lib : null; } catch { return null; } };
const call = (name, none) => async (...a) => { const l = on(); return l ? folder[name](l, ...a) : none; };

export const getAllSetlists = call('getAllSetlists', []);
export const getSetlist = call('getSetlist', null);
export const createSetlist = call('createSetlist', null);
export const renameSetlist = call('renameSetlist', null);
export const deleteSetlist = call('deleteSetlist', null);
export const addToSetlist = call('addToSetlist', null);
export const addManyToSetlist = call('addManyToSetlist', null);
export const removeFromSetlist = call('removeFromSetlist', null);
export const moveSetlistItem = call('moveSetlistItem', null);

/** A song for a setlist row. */
export const songById = async (id) => folderLibrarySong(id);
/** The picker's songs. */
export const allSongs = async () => (await folderLibrarySongs()) ?? [];
/** The picker's recents, merged across devices. */
export const recents = async (limit) => (await folderRecents(limit)) ?? [];
