// folderLibrarySongs.js
// Read-only adapter (plan: song-folder-library-plan.md, "Decided 2026-11-24 (library list)"). With the device-local flag `majestictab_folder_library` ON the library's
// existing views (Artists, Tunings, rows, search, pinned) read their songs from the folder library instead of the old records, in the record shape they already expect.
// The old records are not read, merged or changed (exclusive); where this device keeps no library every function here answers null at once and the old code runs.
// A song's id is its folder path (wiring step 1's path-id rule), a tab's id is its score sha256, so opening goes through the path guards that exist. Nothing here writes.
// Books (kind 'book') are no song rows: their slices are, as songs with a page-range tab, and a book is an album book (folderAlbumBookTabs: one tab option per PDF, opened whole). Unfiled files are not songs; they live in Settings, Data management.
import { getFolderLibrary, pathLibrary, pathScoreTabs } from './folderLibraryPath.js';
import { dropStaleResume } from './folderLibraryResume.js';
import { showToast } from './utils/toast.js';
import { refreshFolderPins, folderPinnedArtists, folderPinsSignature } from './folderLibraryPins.js';
import { syncFolderProviders } from './folderLibraryProviders.js';
import { coverUrlOf } from './folderLibraryMusicBrainz.js';
import { hiddenTuningsOf } from './utils/hiddenTunings.js';

const CUSTOM = 'Custom Music';
let firstReadFailed = false, readInBackground = null;
let stale = true;   // the tree is read at the first use and again after the library opens (markFolderLibraryStale), never at startup

export const LIBRARY_NOT_READ = 'The library could not be read';

/** True when the last attempt to read the folder library failed. */
export function folderLibraryReadError() { return firstReadFailed; }

/** The next read of the folder library's songs reads the tree again (the library opened). */
export function markFolderLibraryStale() { stale = true; }

/** The book a song folder is a slice of, by its place (`.../Books/<book>/<song>`): { book, parent } or null. */
export function sliceOf(path) {
    const segs = String(path).split('/');
    return segs.length >= 4 && segs[segs.length - 3] === 'Books' ? { book: segs[segs.length - 2], parent: segs.slice(0, -1).join('/') } : null;
}

/** One merged view as the record the library views expect. Null for a book (not listed in this slice). */
export function viewToSong(view, tabs = null, files = null) {
    if (!view || view.kind === 'book') return null;
    const segs = view.path.split('/');
    const isCustom = segs[0] === CUSTOM;
    const slice = sliceOf(view.path);
    // A slice of a book is listed in the folder that holds the book (Custom Music/[<folder>/]Books/<book>/<song>), as the old library listed it, beside
    // the book in that folder's Books row; a plain custom song in the folder it sits in
    const folder = !isCustom ? '' : slice ? segs.slice(1, -3).join('/') : segs.length > 2 ? segs.slice(1, -1).join('/') : '';
    const scoreByHash = new Map((view.scores || []).map((s) => [s.sha256, s]));
    const tabOptions = (tabs || []).map((t) => {
        const meta = scoreByHash.get(t.id)?.meta || {};
        const ext = (scoreByHash.get(t.id)?.format || '').toLowerCase();
        return {
            id: t.id, name: t.name, fileType: ext || undefined,
            startPage: t.startPage, endPage: t.endPage,
            ...(meta.provenance ? { provenance: meta.provenance } : {}),   // how it came to be (provenance.js); an export carries it
            tuning: (meta.tuning ?? view.tuning) || null, sha256: t.id, providerId: 'folder',   // '' is "Not set", chosen by the player
        };
    });
    const tunings = [...new Set((tabOptions.length ? tabOptions.map((t) => t.tuning) : [view.tuning]).filter(Boolean))];
    return {
        id: view.path, title: view.title || segs[segs.length - 1],
        artist: isCustom ? CUSTOM : (view.artist || ''), album: isCustom ? folder : (view.album || ''),
        artistMbid: null, albumMbid: null, recordingMbid: view.ids?.musicbrainz?.recording || null, year: view.year ?? null, length: view.length ?? null, trackNumber: view.trackNumber ?? null, mediumNumber: view.disc ?? 1,
        coverUrl: coverUrlOf(view.ids), tunings, hiddenTunings: hiddenTuningsOf(view.path, tabOptions), stringCount: view.stringCount ?? null,
        tabOptions, defaultTabId: tabOptions.find((t) => t.id === view.defaultTab)?.id ?? tabOptions[0]?.id ?? null,
        pinned: view.pinned === true, packId: null, isCustom, folderPath: isCustom ? folder || null : null,
        isAlbumTabContainer: false, addedAt: null, lastOpenedAt: null, fromFolderLibrary: true,
        filesState: files,
    };
}

/** What the library lists, as one string: two reads that give the same one draw the same page. */
export function librarySignature(lib) {
    return lib.listSongs().map((v) => {
        const scores = (v.scores || []).map((s) => `${s.id}:${s.name || ''}:${s.tuning || ''}`).join(',');
        return `${v.path}|${v.title || ''}|${v.artist || ''}|${v.album || ''}|${v.pinned ? 1 : 0}|${v.defaultTab || ''}|${v.tuning || ''}|${scores}|${(v.unmapped?.audio || []).length}`;
    }).join('\n');
}

const listingNow = (lib) => `${librarySignature(lib)}\n${[...(folderPinnedArtists() || [])].sort().join('|')}`;

/**
 * Every listed song as an old-shape record, from the folder library. Null where this device keeps no library (the caller reads the old records).
 * Reads the tree when it has not been read yet or the library opened since; a failed read keeps what was loaded, warns in the console and shows the toast LIBRARY_NOT_READ (one toast id, so a repeat replaces it), and is tried again at the next call.
 */
export async function folderLibrarySongs(lib = getFolderLibrary(), toast = showToast, { wait = true } = {}) {
    if (!lib?.enabled) return null;
    if (stale || !lib.snapshot?.()) {
        // a server library is listed from the device's copy first, and the read below happens behind it
        if (!wait && !lib.snapshot?.() && lib.readSaved) { try { if (await lib.readSaved()) await refreshFolderPins(lib); } catch (err) { console.warn('[library] the saved copy could not be read', err); } }
        const read = async () => {
            try { await lib.refresh(); stale = false; firstReadFailed = false;
                const pinned = folderPinsSignature();
                await refreshFolderPins(lib);
                // a first read has the page drawn before the pins are in
                if (folderPinsSignature() !== pinned) globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:changed'));
                syncFolderProviders(lib).catch(() => {}); try { dropStaleResume(lib.listSongs().map((v) => v.path)); } catch { /* optional */ } } catch (err) { firstReadFailed = true; console.warn('Folder library could not be read:', err); toast(LIBRARY_NOT_READ, 'error', 6000, 'folder-library-read'); }
            try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:read')); } catch { /* no events here (tests) */ }
        };
        const start = () => readInBackground || (readInBackground = read().finally(() => { readInBackground = null; }));
        // The library page does not wait to read again a tree it already holds (that takes seconds on a large library): it draws what it has,
        // and `folderLibrary:changed` draws it again when the read found something different.
        if (!wait && !firstReadFailed && lib.snapshot?.()) {
            if (!readInBackground) {
                const before = listingNow(lib);
                start().then(() => { if (listingNow(lib) !== before) globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:changed')); }).catch((err) => console.warn('[library] redraw failed', err));
            }
        } else {
            // The library page does not wait when indexing is required: it lists the songs read so far and draws again as more come (`folderLibrary:reading`).
            // When the library is already indexed on disk, wait for the cached read so the splash stays up a moment longer instead of flashing the index animation.
            // A read that failed is waited for the next time, as before, so the page does not start it again in a loop.
            const indexed = !wait && !firstReadFailed && !lib.snapshot?.() && lib.hasSavedIndex ? await lib.hasSavedIndex() : false;
            if (!wait && !firstReadFailed && !lib.snapshot?.() && !indexed) start();
            else await start();
        }
    }
    return lib.listSongs().map((v) => viewToSong(v, pathScoreTabs(v.path, lib), lib.filesStateNow?.(v.path) ?? null)).filter(Boolean);
}

/** One song by id (a path), as a record. Null where this device keeps no library or the id is not a listed path (the caller reads the old record). */
export function folderLibrarySong(id, lib = getFolderLibrary()) {
    const tabs = pathScoreTabs(id, lib);
    return tabs ? viewToSong(lib.getSong(id), tabs, lib.filesStateNow?.(id) ?? null) : null;
}

export const PIN_NOT_SAVED = 'The pin was not saved';

/**
 * The song pin toggle for a path song (library writes 3): writes `pinned` in the song's song.json through the folder library (ifVersion, merged on a conflict) and answers
 * { pinned, ok }. Null where this device keeps no library or for a non-path id (the caller's old toggle runs). A write that fails shows PIN_NOT_SAVED and answers the unchanged state with
 * ok false, so the caller shows its own "pinned" toast only on ok.
 */
export async function toggleFolderSongPinResult(id, lib = getFolderLibrary(), toast = showToast) {
    if (!pathLibrary(id, lib)) return null;
    const was = lib.getSong(id)?.pinned === true;
    try {
        const out = await lib.setPinned(id, !was);
        if (out?.ok) return { pinned: out.pinned, ok: true };
    } catch (err) { console.warn('Folder library pin was not saved:', err); }
    toast(PIN_NOT_SAVED, 'error');
    return { pinned: was, ok: false };
}

/** The state alone (see toggleFolderSongPinResult); null where this device keeps no library. */
export async function toggleFolderSongPin(id, lib = getFolderLibrary(), toast = showToast) {
    return (await toggleFolderSongPinResult(id, lib, toast))?.pinned ?? null;
}

const sameName = (a, b) => String(a ?? '').normalize('NFC').toLowerCase() === String(b ?? '').normalize('NFC').toLowerCase();

/**
 * The artist and album a book is listed under. A custom book's book.json names neither, so they come from its place, as a custom song's do:
 * `Custom Music/[<folder>/]Books/<name>`, the album being the folder ('Custom Music' at the root). An album book without them takes the folders above `Books`.
 */
function bookPlace(v) {
    const segs = String(v.path || '').split('/');
    if (segs[0] === CUSTOM) return { artist: CUSTOM, album: segs.slice(1, -2).join('/') || CUSTOM };
    const above = segs.slice(0, -2);
    return { artist: v.artist || above[0] || '', album: v.album || above[1] || '' };
}

/**
 * The album books of one album, from the folder library's books: one old-shape tab option per PDF ({ id: the PDF's path inside the book, name, fileType 'pdf', folderBookPath }),
 * in the order of the tree. The book's artist and album are book.json's, else the names above its `Books` folder. Null where this device keeps no library (the caller reads the old record);
 * an empty list when the tree has not been read or the album has no book. Reads nothing: it uses the snapshot of the last read.
 */
export function folderAlbumBookTabs(artistName, albumTitle, lib = getFolderLibrary()) {
    if (!lib?.enabled) return null;
    if (!lib.snapshot?.()) return [];
    const out = [];
    for (const v of lib.listSongs()) {
        if (v.kind !== 'book') continue;
        const at = bookPlace(v);
        if (!sameName(at.artist, artistName) || !sameName(at.album, albumTitle)) continue;
        for (const pdf of v.bookInfo?.pdfs || []) {
            out.push({ id: pdf.rel, name: `${pdf.label}.pdf`, fileType: 'pdf', isPdf: true, providerId: 'folder', folderBookPath: v.path, pages: pdf.pages, pdfSha: pdf.sha256 || null, tuning: v.tuning || null });
        }
    }
    return out;
}

/**
 * Gives the grouped artists the folder library's books so the artist rows count them (the old records carried them in album container songs, which
 * the folder library has none of): each album without tab options gets its album books, and a custom artist's root books are the books of its
 * 'Custom Music' album. Changes the records in place; does nothing where this device keeps no library.
 */
export function addFolderBooksToArtists(artists, lib = getFolderLibrary()) {
    if (!lib?.enabled || !lib.snapshot?.()) return artists;
    // Artists and folders come from songs, so a custom book with no song beside it needs its own entry: a library holding only a book showed the
    // welcome screen, with no way to the book
    for (const v of lib.listSongs()) {
        if (v.kind !== 'book') continue;
        const { artist, album } = bookPlace(v);
        if (artist !== CUSTOM) continue;
        let custom = artists.find((x) => x.isCustom);
        if (!custom) artists.push(custom = { name: 'Custom Music', artistMbid: null, isCustom: true, pinned: false, songs: [], rootBooks: 0, albums: [] });
        if (album !== CUSTOM && !custom.albums.some((x) => sameName(x.title, album))) {
            custom.albums.push({ title: album, albumMbid: null, coverUrl: null, year: null, isCustom: true, folderPath: album, tabOptions: [], defaultTabId: null, songs: [] });
        }
    }
    for (const artist of artists) {
        for (const album of artist.albums || []) {
            if (!(album.tabOptions || []).length) album.tabOptions = folderAlbumBookTabs(artist.name, album.title, lib) || [];
        }
        if (artist.isCustom && !artist.rootBooks) artist.rootBooks = (folderAlbumBookTabs(artist.name, 'Custom Music', lib) || []).length;
    }
    return artists;
}

export const BOOK_NOT_OPENED = 'The book could not be opened';
export const BOOKS_NOT_CHANGED = 'Books cannot be renamed, moved or removed here yet';

/** The sha256 of a folder book's PDF (a tab option from folderAlbumBookTabs): book.json's when it is known, else the file is read and hashed. */
export async function folderBookPdfSha(tab, lib = getFolderLibrary()) {
    if (tab?.pdfSha) return tab.pdfSha;
    if (!tab?.folderBookPath || !lib?.enabled) return null;
    const bytes = await lib.readFile(`${tab.folderBookPath}/${tab.id}`);
    return bytes ? (await import('./mpak/core/index.js')).sha256(bytes) : null;
}
