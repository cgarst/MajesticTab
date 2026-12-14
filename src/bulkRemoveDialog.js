// bulkRemoveDialog.js
// The library menus' "Delete all tabs" (song, disc, album, artist), "Delete all songs" (disc), "Delete album" and "Delete artist" in the folder library: what is covered, a note that says what
// goes, and the confirm button. The work is storage/bulkRemove.js through folderLibrary.planBulkRemove / applyBulkRemove.
import { getFolderLibrary } from './folderLibraryPath.js';
import { getLibraryHierarchy, isArtistPinned, toggleArtistPinnedChecked } from './libraryStore.js';
import { mountDialog, noteHtml, checkingHtml } from './pathMoveDialog.js';
import { busyButton } from './utils/busyButton.js';
import { showToast } from './utils/toast.js';
import { plural, formatSize } from './pathFilesModel.js';

const fold = (v) => String(v ?? '').normalize('NFC').toLowerCase().trim();

/** All songs and books inside a Custom Music folder (including nested subfolders). */
async function customFolderScope(folderPath) {
    const lib = getFolderLibrary();
    const prefix = `Custom Music/${folderPath}`;
    const under = (p) => p === prefix || p.startsWith(`${prefix}/`);
    const list = lib?.listSongs?.() || [];
    return {
        songs: list.filter((v) => v.kind !== 'book' && under(v.path)).map((v) => v.path),
        books: list.filter((v) => v.kind === 'book' && under(v.path)).map((v) => v.path),
    };
}

/** The song and book folders of an artist, or of one of its albums, from the whole library (songs a view setting hides included). */
async function artistScope(artistName, albumTitle = null) {
    const lib = getFolderLibrary();
    const artist = (await getLibraryHierarchy()).artists.find((a) => a.name === artistName);
    if (!artist) return { songs: [], books: [] };
    const albums = albumTitle === null ? artist.albums : artist.albums.filter((a) => a.title === albumTitle);
    const songs = [...(albumTitle === null ? artist.songs : []), ...albums.flatMap((a) => a.songs)];
    const artistNames = new Set([artistName, ...[...artist.songs, ...artist.albums.flatMap((a) => a.songs)].map((s) => s.artist)].map(fold));
    const albumNames = new Set(albums.flatMap((a) => [a.title, ...a.songs.map((s) => s.album)]).concat(albumTitle ?? []).map(fold));
    const books = lib.listSongs()
        .filter((v) => v.kind === 'book' && artistNames.has(fold(v.artist)) && (albumTitle === null || albumNames.has(fold(v.album))))
        .map((v) => v.path);
    return { songs: songs.map((s) => s.id), books };
}

function noteFor(plan, name) {
    if (plan.mode === 'tabs') {
        const parts = [plan.tabs ? plural(plan.tabs, 'tab', 'tabs') : '', plan.recordings ? plural(plan.recordings, 'recording', 'recordings') : '', plan.bookCount ? plural(plan.bookCount, 'book', 'books') : ''].filter(Boolean);
        const what = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] || 'the unused files';
        return {
            title: `Delete all tabs of "${name}"?`,
            lines: [`This deletes ${what}, with their audio, videos, stems and mappings. The songs stay in your library.`, 'It cannot be undone.'],
            confirm: 'Delete tabs',
        };
    }
    const what = [plan.songs.length ? plural(plan.songs.length, 'song', 'songs') : '', plan.bookCount ? plural(plan.bookCount, 'book', 'books') : ''].filter(Boolean).join(' and ');
    return {
        title: `Delete "${name}"?`,
        lines: [`This deletes ${what}, ${plural(plan.files, 'file', 'files')}${plan.bytes ? ` and ${formatSize(plan.bytes)}` : ''}, from your library. It cannot be undone.`],
        confirm: 'Delete',
    };
}

async function ask({ mode, heading, name, songs, books = [], onDone }) {
    const lib = getFolderLibrary();
    const ui = mountDialog({ title: heading, subtitle: name });
    ui.body.innerHTML = checkingHtml();
    const plan = await lib?.planBulkRemove({ mode, songs, books });
    if (!ui.modal.isConnected || ui.modal.classList.contains('is-closing')) return;
    if (!plan?.ok) { ui.close(); showToast(mode === 'tabs' ? 'There are no tabs to delete.' : 'There is nothing to delete.', 'info'); return; }
    ui.body.innerHTML = noteHtml({ ...noteFor(plan, name), back: 'Cancel', danger: true });
    ui.body.querySelector('[data-back]').addEventListener('click', ui.close);
    ui.body.querySelector('[data-back]').focus({ preventScroll: true });
    const go = ui.body.querySelector('[data-confirm]');
    go.addEventListener('click', async () => {
        busyButton(go, 'Deleting\u2026');
        let out;
        try { out = await lib.applyBulkRemove(plan, { confirmed: true }); } catch (err) { console.warn('[Bulk delete]', err); out = { ok: false, done: [], failed: [] }; }
        if (out?.ok) showToast(mode === 'tabs' ? `Deleted the tabs of "${name}".` : `Deleted "${name}".`, 'success');
        else {
            console.warn('[Bulk delete] not deleted', out?.failed);
            showToast(out?.done?.length ? `Some of "${name}" could not be deleted. Try again.` : 'Nothing was deleted.', 'danger');
        }
        try { if (out?.done?.length) await onDone?.(out); } finally { ui.close(); }
    });
}

export const askDeleteSongTabs = (song, { onDone } = {}) => ask({ mode: 'tabs', heading: 'Delete all tabs', name: song.title, songs: [song.id], onDone });

export const askDeleteSongs = (songIds, { name, onDone } = {}) => ask({ mode: 'all', heading: 'Delete songs', name: name || `${songIds.length} ${songIds.length === 1 ? 'song' : 'songs'}`, songs: songIds, onDone });

export async function askDeleteAlbumTabs(artistName, albumTitle, { onDone } = {}) {
    return ask({ mode: 'tabs', heading: 'Delete all tabs', name: albumTitle, ...(await artistScope(artistName, albumTitle)), onDone });
}

/** The song folders of one disc of an album. Books belong to the whole album, so a disc takes none. */
async function discScope(artistName, albumTitle, disc) {
    const album = (await getLibraryHierarchy()).artists.find((a) => a.name === artistName)?.albums.find((a) => a.title === albumTitle);
    return { songs: (album?.songs || []).filter((s) => (s.mediumNumber || 1) === disc).map((s) => s.id) };
}

export async function askDeleteDiscTabs(artistName, albumTitle, disc, name, { onDone } = {}) {
    return ask({ mode: 'tabs', heading: 'Delete all tabs', name, ...(await discScope(artistName, albumTitle, disc)), onDone });
}

export async function askDeleteDisc(artistName, albumTitle, disc, name, { onDone } = {}) {
    return ask({ mode: 'all', heading: 'Delete all songs', name, ...(await discScope(artistName, albumTitle, disc)), onDone });
}

export async function askDeleteArtistTabs(artistName, { onDone } = {}) {
    return ask({ mode: 'tabs', heading: 'Delete all tabs', name: artistName, ...(await artistScope(artistName)), onDone });
}

export async function askDeleteAlbum(artistName, albumTitle, { onDone } = {}) {
    return ask({ mode: 'all', heading: 'Delete album', name: albumTitle, ...(await artistScope(artistName, albumTitle)), onDone });
}

export async function askDeleteCustomFolderTabs(folderPath, { onDone } = {}) {
    return ask({ mode: 'tabs', heading: 'Delete all tabs', name: folderPath, ...(await customFolderScope(folderPath)), onDone });
}

export async function askDeleteCustomFolder(folderPath, { onDone } = {}) {
    return ask({ mode: 'all', heading: 'Delete folder', name: folderPath, ...(await customFolderScope(folderPath)), onDone });
}

export async function askDeleteArtist(artistName, { onDone } = {}) {
    return ask({
        mode: 'all', heading: 'Delete artist', name: artistName, ...(await artistScope(artistName)),
        onDone: async (out) => {
            if (out.ok && isArtistPinned(artistName)) await toggleArtistPinnedChecked(artistName);
            await onDone?.(out);
        },
    });
}
