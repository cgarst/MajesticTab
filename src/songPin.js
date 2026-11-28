// songPin.js
// The Song menu's Pin action. It pins where the player got the song: a song in the library is pinned in the library
// (the Pinned group); a piece opened from the Classical tab browser is pinned in its pins. Once such a piece has been
// saved to the library (the open file then carries librarySongId) the library pin is shown instead.

import { getCurrentFile } from './main.js';
import { libraryHere } from './libraryHere.js';
import { getSongById, togglePinSongChecked } from './libraryStore.js';
import { pathLibrary } from './folderLibraryPath.js';
import { folderLibrarySong } from './folderLibrarySongs.js';
import { isPiecePinned, togglePiecePinChecked } from './classtab/pins.js';
import { showToast } from './utils/toast.js';

/** @returns {Promise<{kind: 'library'|'classtab', pinned: boolean}|null>} what Pin would do for the open file */
async function pinTarget(file) {
    if (!file) return null;
    if (file.librarySongId) {
        const song = pathLibrary(file.librarySongId) ? folderLibrarySong(file.librarySongId) : await getSongById(file.librarySongId);   // folder library (flag on): a path song is read from it
        return song ? { kind: 'library', pinned: Boolean(song.pinned) } : null;
    }
    if (file.classtabTab && file.artist && file.songTitle) {
        return { kind: 'classtab', pinned: isPiecePinned(file.artist, file.songTitle) };
    }
    return null;
}

export function setupSongPinButton() {
    const btn = document.getElementById('songPinBtn');
    if (!btn) return;
    const refresh = async () => {
        const target = libraryHere() ? await pinTarget(getCurrentFile()) : null;   // pins are library data (libraryHere.js)
        btn.style.display = target ? '' : 'none';
        if (target) btn.textContent = target.pinned ? 'Unpin' : 'Pin';
    };
    document.addEventListener('scoreoptions:open', refresh);
    btn.addEventListener('click', async () => {
        const file = getCurrentFile();
        const target = await pinTarget(file);
        if (!target) return;
        if (target.kind === 'library') {
            const { pinned, ok } = await togglePinSongChecked(file.librarySongId);
            if (ok) showToast(pinned ? 'Pinned in your library' : 'Unpinned from your library', 'info');
        } else {
            const { pinned, ok } = await togglePiecePinChecked(file.artist, file.songTitle);
            if (ok) showToast(pinned ? 'Pinned in Classical tab browser' : 'Unpinned from Classical tab browser', 'info');
        }
        refresh();
    });
}
