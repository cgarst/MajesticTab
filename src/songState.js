// songState.js
// The song that is open: its title and artist, which library song and tab it is, and the key everything the reader keeps
// for it hangs off (its audio files, which part plays which, its sync points). No player, no DOM.
import { ownSongKey, looseFileKey, FILE_KEY_MARK, OPEN_KEY_MARK } from './songKey.js';
import { packSongKey } from './mpakSession.js';
import { pathLibrary } from './folderLibraryPath.js';
import { pathPlayerKey } from './folderLibraryPlayer.js';

export let playerState = {
    isOpen: false,
    trackMode: 'original', // Default to 'original' (left button)
    artist: '',
    title: '',
    filename: '',
    currentVideoId: null,
    currentTime: 0,
    duration: 0, // seconds, as the embed reports it
    isPlaying: false,
    hasStarted: false,
    playbackRate: 1
};

/**
 * Clean up a raw string (e.g. filename) to extract probable artist and song title
 */
export function parseSongInfo(filename = '', scoreTitle = '', scoreArtist = '') {
    let title = (scoreTitle || '').trim();
    let artist = (scoreArtist || '').trim();

    if (!title && filename) {
        // Strip extension (.gp, .gp5, .pdf, .txt, etc.)
        let cleanName = filename.replace(/\.(gp\d?|gpx|pdf|txt|cap)$/i, '').trim();
        // Replace underscores with spaces
        cleanName = cleanName.replace(/_/g, ' ');

        // Check for "Artist - Title" format
        if (cleanName.includes(' - ')) {
            const parts = cleanName.split(' - ');
            artist = parts[0].trim();
            title = parts.slice(1).join(' - ').trim();
        } else {
            title = cleanName;
        }
    }

    return { artist, title };
}

export function getSongKey() {
    const pathKey = pathPlayerKey(playerState);   // folder library (a path song): the key that names the folder and the tab; null otherwise
    if (pathKey) return pathKey;
    // A library song that shares its artist and title with another has a key of its own
    const own = !playerState.packId && playerState.librarySongId ? ownSongKey(playerState.librarySongId) : null;
    if (own) return own;
    const base = [playerState.artist, playerState.title].filter(Boolean).join(' - ') || playerState.filename;
    // A pack opened from a file keeps its own audio and sync data, apart from a library song of the same name
    if (playerState.packId) return packSongKey(playerState.packId, base);
    // So does any other file opened directly: it reads nothing saved for another song of that artist and title
    if (!playerState.librarySongId && playerState.filename) return looseFileKey(playerState.filename, playerState.fileSize, base, playerState.libraryBook ? FILE_KEY_MARK : OPEN_KEY_MARK);
    return base;
}

/**
 * The text "Search on YouTube" opens the browser with, for the current song and mode
 */
export function getDefaultQuery(mode = playerState.trackMode) {
    const { artist, title } = playerState;
    const base = [artist, title].filter(Boolean).join(' ');

    if (!base) {
        return mode === 'backing' ? 'guitar backing track' : mode === 'solo' ? 'isolated guitar' : 'official audio';
    }

    if (mode === 'backing') {
        return `${base} guitar backing track`;
    } else if (mode === 'solo') {
        return `${base} isolated guitar`;
    } else {
        return `${base}`;
    }
}

// Tabs of one library song can carry different score titles, so their sync points sit under different song keys.
// The keys seen for a library song are remembered, so a tab can offer the synced videos of its sibling tabs.
const songKeysStore = (id) => `yt_song_keys_${id}`;
export function rememberSongKey(librarySongId, key, meta = {}) {
    if (!librarySongId || !key) return;
    if (pathLibrary(librarySongId)) return;   // folder library: a path song's tabs are in the merged view, nothing is remembered per key
    try {
        const raw = JSON.parse(localStorage.getItem(songKeysStore(librarySongId)) || '[]');
        const list = raw.map(item => (typeof item === 'string' ? { key: item } : item));
        const entry = {
            key,
            filename: meta.filename || playerState.filename || '',
            tabName: meta.tabName || playerState.tabName || '',
            sourceWebsite: meta.sourceWebsite || playerState.sourceWebsite || null,
            sourceUrl: meta.sourceUrl || playerState.sourceUrl || null
        };
        const existingIdx = list.findIndex(e => e.key && e.key.toLowerCase() === key.toLowerCase());
        if (existingIdx >= 0) {
            list[existingIdx] = { ...list[existingIdx], ...entry };
        } else {
            list.push(entry);
        }
        localStorage.setItem(songKeysStore(librarySongId), JSON.stringify(list.slice(-20)));
    } catch { /* optional */ }
}

export function siblingSongKeys() {
    const own = getSongKey() || '';
    if (!playerState.librarySongId) return [];
    if (pathPlayerKey(playerState)) return [];   // folder library: other tabs read through syncFor in the merged view, no remembered keys
    try {
        const raw = JSON.parse(localStorage.getItem(songKeysStore(playerState.librarySongId)) || '[]');
        return raw
            .map(item => (typeof item === 'string' ? { key: item } : item))
            .filter(e => e.key && e.key.toLowerCase() !== own.toLowerCase());
    } catch { return []; }
}
