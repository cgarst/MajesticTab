// setlistSource.js
// The setlist list, picker and player read setlists through this file. With the folder library flag OFF every call is the old setlistStore.js call, unchanged (the same
// function, the same arguments). With the flag ON it is the folder library's `_library/setlists` record (folderLibrarySetlists.js) and the old store is not touched.
// The song and recents reads the picker needs follow the same rule: a path id and the recents come from the folder library, any other id from the old records.
import * as legacy from './setlistStore.js';
import * as folder from './folderLibrarySetlists.js';
import { getSongById, getAllSongs, getRecents as getLegacyRecents } from './libraryStore.js';
import { getFolderLibrary, pathLibrary } from './folderLibraryPath.js';
import { folderLibrarySongs, folderLibrarySong } from './folderLibrarySongs.js';
import { folderRecents } from './folderLibraryRecents.js';

const on = () => { try { const lib = getFolderLibrary(); return lib?.enabled ? lib : null; } catch { return null; } };

export const getAllSetlists = (...a) => { const l = on(); return l ? folder.getAllSetlists(l, ...a) : legacy.getAllSetlists(...a); };
export const getSetlist = (...a) => { const l = on(); return l ? folder.getSetlist(l, ...a) : legacy.getSetlist(...a); };
export const createSetlist = (...a) => { const l = on(); return l ? folder.createSetlist(l, ...a) : legacy.createSetlist(...a); };
export const renameSetlist = (...a) => { const l = on(); return l ? folder.renameSetlist(l, ...a) : legacy.renameSetlist(...a); };
export const deleteSetlist = (...a) => { const l = on(); return l ? folder.deleteSetlist(l, ...a) : legacy.deleteSetlist(...a); };
export const addToSetlist = (...a) => { const l = on(); return l ? folder.addToSetlist(l, ...a) : legacy.addToSetlist(...a); };
export const addManyToSetlist = (...a) => { const l = on(); return l ? folder.addManyToSetlist(l, ...a) : legacy.addManyToSetlist(...a); };
export const removeFromSetlist = (...a) => { const l = on(); return l ? folder.removeFromSetlist(l, ...a) : legacy.removeFromSetlist(...a); };
export const moveSetlistItem = (...a) => { const l = on(); return l ? folder.moveSetlistItem(l, ...a) : legacy.moveSetlistItem(...a); };

/** A song for a setlist row: a path id from the folder library (flag on), any other id from the old records. */
export const songById = (id) => (pathLibrary(id) ? Promise.resolve(folderLibrarySong(id)) : getSongById(id));
/** The picker's songs: the folder library's only with the flag on (the old records are not listed), else the old records. */
export const allSongs = async () => (await folderLibrarySongs()) ?? getAllSongs();
/** The picker's recents: merged across devices with the flag on, else the old store. */
export const recents = async (limit) => (await folderRecents(limit)) ?? getLegacyRecents(limit);
