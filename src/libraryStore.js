// libraryStore.js
// The library as the app's screens ask for it: the Artist > Album > Song and tuning groupings, pins, recents and the metadata reload. The songs
// themselves are the folder library's (folderLibrary.js). A browser that keeps no library (libraryHere.js) has none of these.

import { matchKey } from './matchText.js';
import { getDB, STORE_SONGS, STORE_RECENTS, STORE_SETLISTS } from './fileStore.js';
import { getTuningInfo, getTuningCategory, isTuningMatchingInstrument, getInstrumentMode, visibleTuningsForSong } from './utils/tuningUtils.js';
import { isDvdOrBlurayMedium, isVinylOrTapeMedium, filterInstrumentalBonusDiscs } from './musicbrainz.js';
import { pathLibrary } from './folderLibraryPath.js';
import { reloadFolderLibraryMetadata } from './folderLibraryMusicBrainz.js';
import { saveFolderResume } from './folderLibraryResume.js';
import { libraryHere } from './libraryHere.js';
import { folderLibrarySongs, toggleFolderSongPinResult, folderAlbumBookTabs, addFolderBooksToArtists } from './folderLibrarySongs.js';
import { recordPathOpen } from './folderLibraryRecents.js';
import { folderPinnedArtists, toggleFolderArtistPin } from './folderLibraryPins.js';

const getPinnedArtists = () => folderPinnedArtists() || new Set();   // `_library/pins`

export const isArtistPinned = (artistName) => Boolean(artistName) && getPinnedArtists().has(artistName);

/** The artist pin toggle for the UI: { pinned, ok }. `ok` is false when the write failed (the pin shows its unchanged state and the caller toasts only on ok). */
export async function toggleArtistPinnedChecked(artistName) {
    return (await toggleFolderArtistPin(artistName)) || { pinned: false, ok: false };
}

/** The song pin toggle for the UI (`pinned` in the song's song.json): { pinned, ok }; `ok` is false when the write failed. */
export async function togglePinSongChecked(songId) {
    return (await toggleFolderSongPinResult(songId)) || { pinned: false, ok: false };
}

/**
 * Return library organized as Artist > Album > Song hierarchy
 */
export async function getLibraryHierarchy({ wait = true } = {}) {
    const songs = (await folderLibrarySongs(undefined, undefined, { wait })) ?? [];

    const artistMap = new Map();

    // Songs sharing a MusicBrainz artist ID are one band even if the stored name
    // differs (e.g. "Ghost" vs "Ghost B.C."); use the most common spelling.
    const mbidNameCounts = new Map();
    for (const song of songs) {
        const name = (song.artist || '').trim();
        if (song.isCustom || !song.artistMbid || !name) continue;
        const counts = mbidNameCounts.get(song.artistMbid) || new Map();
        counts.set(name, (counts.get(name) || 0) + 1);
        mbidNameCounts.set(song.artistMbid, counts);
    }
    const canonicalByMbid = new Map();
    for (const [mbid, counts] of mbidNameCounts) {
        canonicalByMbid.set(mbid, [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    }

    for (const song of songs) {
        let isCustom = Boolean(song.isCustom);
        let artistName = (song.artist || '').trim();

        if (isCustom) {
            if (!artistName || artistName === 'Student Documents') {
                artistName = 'Custom Music';
            }
        } else if (!artistName) {
            artistName = 'Unknown Artist';
        } else if (song.artistMbid && canonicalByMbid.has(song.artistMbid)) {
            artistName = canonicalByMbid.get(song.artistMbid);
        }

        if (!artistMap.has(artistName)) {
            artistMap.set(artistName, {
                name: artistName,
                artistMbid: song.artistMbid || null,
                isCustom: isCustom,
                songs: [],
                rootBooks: 0,
                albums: new Map()
            });
        }
        const artist = artistMap.get(artistName);
        if (isCustom) artist.isCustom = true;

        let rawAlbum = (song.album || '').trim();
        let folderPath = (song.folderPath || rawAlbum).trim();

        if (isCustom) {
            if (folderPath === 'Student Documents/General' || folderPath === 'General' || folderPath === 'Student Documents' || folderPath === 'Unknown Album' || folderPath === 'Singles / Other') {
                folderPath = '';
                rawAlbum = '';
            } else if (folderPath.startsWith('Student Documents/')) {
                folderPath = folderPath.replace(/^Student Documents\//, '');
                rawAlbum = folderPath;
            }
            if (rawAlbum === 'Unknown Album' || rawAlbum === 'General' || rawAlbum === 'Singles / Other') {
                rawAlbum = '';
            }
        }

        const isRootLayer = isCustom && (!folderPath || folderPath === '' || folderPath === 'Custom Music');

        if (isRootLayer) {
            if (!song.isAlbumTabContainer) {
                artist.songs.push(song);
            } else {
                artist.rootBooks = Array.isArray(song.tabOptions) ? song.tabOptions.length : 0;
            }
        } else {
            const albumName = folderPath || rawAlbum || 'Singles / Other';
            const isAwakeMbid = (song.albumMbid === '676ab2e6-17e6-32e8-9060-191a931ea7b2') || (song.coverUrl && song.coverUrl.includes('676ab2e6-17e6-32e8-9060-191a931ea7b2'));
            const isActuallyAwake = albumName.toLowerCase().trim() === 'awake';
            const validSongCover = (isAwakeMbid && !isActuallyAwake) ? null : song.coverUrl;
            const validSongAlbumMbid = (isAwakeMbid && !isActuallyAwake) ? null : song.albumMbid;

            // Group by MusicBrainz id first so title variants (e.g. curly vs straight apostrophe)
            // of the same release group don't split into two albums.
            const nameKey = `name:${albumName.toLowerCase().replace(/[’‘`]/g, "'").trim()}`;
            const mbidKey = (!isCustom && validSongAlbumMbid) ? `mbid:${validSongAlbumMbid}` : null;
            const albumKey = (mbidKey && artist.albums.has(mbidKey)) ? mbidKey : (artist.albums.has(nameKey) ? nameKey : (mbidKey || nameKey));

            if (!artist.albums.has(albumKey)) {
                artist.albums.set(albumKey, {
                    title: albumName,
                    albumMbid: validSongAlbumMbid || null,
                    coverUrl: validSongCover || null,
                    year: song.year || null,
                    isCustom: isCustom,
                    folderPath: isCustom ? albumName : null,
                    tabOptions: [],
                    defaultTabId: null,
                    songs: []
                });
            }
            const album = artist.albums.get(albumKey);
            // Register both keys so later songs with only a name or only an mbid still land here.
            artist.albums.set(nameKey, album);
            if (mbidKey) artist.albums.set(mbidKey, album);
            if (!album.coverUrl && validSongCover) {
                album.coverUrl = validSongCover;
            }
            if (!album.albumMbid && validSongAlbumMbid) {
                album.albumMbid = validSongAlbumMbid;
            }
            if (song.year) {
                if (!album.year || song.year < album.year) {
                    album.year = song.year;
                }
            }
            const cleanAlb = albumName.toLowerCase().replace(/['’]/g, "'").trim();
            if (cleanAlb === "kill 'em all" || validSongAlbumMbid === 'f44f4f73-a714-31a1-a4b8-bfcaaf311f50') {
                album.year = 1983;
            } else if (cleanAlb === "ride the lightning" || validSongAlbumMbid === '0da580f2-6768-498f-af9d-2becaddf15e0') {
                album.year = 1984;
            }

            if (song.isAlbumTabContainer) {
                album.tabOptions = Array.isArray(song.tabOptions) ? song.tabOptions : [];
                album.defaultTabId = song.defaultTabId || (album.tabOptions[0]?.id || null);
            } else {
                album.songs.push(song);
            }
        }
    }

    // Convert map to sorted arrays
    const artists = Array.from(artistMap.values()).map(artist => {
        // Sort direct songs: pinned first, then title
        artist.songs.sort((a, b) => {
            if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
            return (a.title || '').localeCompare(b.title || '');
        });

        const albums = Array.from(new Set(artist.albums.values())).map(album => {
            // Sort songs strictly in album track order: medium number, then track number or title
            album.songs.sort((a, b) => {
                const medA = a.mediumNumber || 1;
                const medB = b.mediumNumber || 1;
                if (medA !== medB) return medA - medB;
                if (a.trackNumber && b.trackNumber) return a.trackNumber - b.trackNumber;
                return (a.title || '').localeCompare(b.title || '');
            });
            return album;
        });

        // Sort albums by release date (oldest first), then by title
        albums.sort((a, b) => {
            const yA = parseInt(a.year, 10) || 9999;
            const yB = parseInt(b.year, 10) || 9999;
            if (yA !== yB) return yA - yB;
            return (a.title || '').localeCompare(b.title || '');
        });

        const pinnedSet = getPinnedArtists();
        return {
            name: artist.name,
            artistMbid: artist.artistMbid,
            isCustom: artist.isCustom,
            pinned: pinnedSet.has(artist.name),
            songs: artist.songs,
            rootBooks: artist.rootBooks,
            albums
        };
    });

    addFolderBooksToArtists(artists);   // the books are book folders, counted on the artist rows

    // Sort artists: pinned artists first, then alphabetically
    artists.sort((a, b) => {
        if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
        return a.name.localeCompare(b.name);
    });

    const pinnedSongs = songs.filter(s => s.pinned && !s.isAlbumTabContainer);
    pinnedSongs.forEach(s => {
        if (!s.coverUrl && s.album) {
            const art = artists.find(a => a.name === s.artist || (s.artistMbid && a.artistMbid === s.artistMbid));
            const alb = art?.albums?.find(al => al.title === s.album);
            if (alb?.coverUrl) s.coverUrl = alb.coverUrl;
        }
    });
    pinnedSongs.sort((a, b) => {
        const artDiff = (a.artist || '').localeCompare(b.artist || '');
        if (artDiff !== 0) return artDiff;
        return (a.title || '').localeCompare(b.title || '');
    });

    return {
        pinnedSongs,
        artists
    };
}

/**
 * Return library organized by Tuning groups -> Song lists
 */
export async function getLibraryTuningsHierarchy(instrumentMode = getInstrumentMode(), { wait = true } = {}) {
    const songs = (await folderLibrarySongs(undefined, undefined, { wait })) ?? [];
    const tuningMap = new Map();

    for (const song of songs) {
        if (song.isAlbumTabContainer) continue;

        const tunings = Array.isArray(song.tunings) && song.tunings.length > 0
            ? song.tunings
            : (song.tabOptions?.flatMap(t => Array.isArray(t.tunings) && t.tunings.length > 0 ? t.tunings : (t.tuning ? [t.tuning] : [])).filter(Boolean) || (song.tuning ? [song.tuning] : []));

        // Filter out 'Untuned / Other' or empty / null values and tunings not matching active instrument mode
        // A tuning this song hides takes no part in the groups
        const validTunings = visibleTuningsForSong(song, tunings).filter(t => t && typeof t === 'string' && t.trim() && t !== 'Untuned / Other' && t.toLowerCase() !== 'untuned' && isTuningMatchingInstrument(t, instrumentMode));

        for (const rawTuning of validTunings) {
            const info = getTuningInfo(rawTuning);
            if (!info || !info.key) continue;

            const tuningKey = info.key;

            if (!tuningMap.has(tuningKey)) {
                tuningMap.set(tuningKey, {
                    key: tuningKey,
                    tuning: tuningKey,
                    notes: info.notes,
                    name: info.displayName,
                    defaultName: info.defaultName,
                    stringCount: info.stringCount || song.stringCount || (instrumentMode === 'bass' ? 4 : 6),
                    songs: []
                });
            }
            const group = tuningMap.get(tuningKey);
            if (!group.songs.some(s => s.id === song.id)) {
                group.songs.push(song);
            }
        }
    }

    const tuningsList = Array.from(tuningMap.values()).map(tGroup => {
        const info = getTuningInfo(tGroup.key);
        if (info) {
            tGroup.name = info.displayName;
            tGroup.notes = info.notes;
            tGroup.defaultName = info.defaultName;
            if (info.stringCount) {
                tGroup.stringCount = info.stringCount;
            }
        }
        tGroup.category = getTuningCategory(tGroup, instrumentMode);

        tGroup.songs.sort((a, b) => {
            if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
            const artDiff = (a.artist || '').localeCompare(b.artist || '');
            if (artDiff !== 0) return artDiff;
            return (a.title || '').localeCompare(b.title || '');
        });
        return tGroup;
    });

    // Sort tunings by section order, then by song count descending, then alphabetically
    tuningsList.sort((a, b) => {
        const orderA = a.category?.order ?? 99;
        const orderB = b.category?.order ?? 99;
        if (orderA !== orderB) return orderA - orderB;
        return b.songs.length - a.songs.length || (a.name || a.key).localeCompare(b.name || b.key);
    });

    return {
        tunings: tuningsList
    };
}

/** Adds an album with its tracklist (video media left out): each track is a song folder with song.json. */
export async function addAlbumToLibrary(albumData, tracks = []) {
    const hasCdTracks = tracks.some(t => !isDvdOrBlurayMedium(t) && !isVinylOrTapeMedium(t));
    let cleanTracks = tracks.filter(t => !isDvdOrBlurayMedium(t) && !(hasCdTracks && isVinylOrTapeMedium(t)));
    cleanTracks = filterInstrumentalBonusDiscs(cleanTracks);
    const added = await (await import('./folderLibraryAdd.js')).addAlbumToFolder(albumData, cleanTracks).catch((err) => { console.warn('[Library] Album not added:', err); return []; });
    return added || [];
}

/** The books of an album: its book folders. */
export const getAlbumTabOptions = async (artistName, albumTitle) => folderAlbumBookTabs(artistName, albumTitle) || [];

/** A song opened from the library is recorded in this device's `_library/recents` file; a file opened directly is not. */
export async function addRecentOpened(fileInfo) {
    if (libraryHere() && pathLibrary(fileInfo?.librarySongId)) await recordPathOpen(fileInfo);
}

/** Where the open library song was left: a bar or page, kept on this device. */
export async function updateRecentPosition(lastBar, totalBars, { positionUnit = null, scrollRatio = null } = {}) {
    saveFolderResume({ lastBar, totalBars, positionUnit, scrollRatio });
}

/**
 * Helper for title cleaning and matching
 */
export function cleanTitle(t) {
    const whole = String(t || '');
    const plain = whole.replace(/\(.*\)/g, '').replace(/\[.*\]/g, '');
    // a name that is all brackets ("(untitled)") is compared by what is inside them
    return matchKey(plain.trim() ? plain : whole).replace(/[\s_]+/g, '');
}

/** The songs a metadata reload would fill in a track number for: on a real album, with no track number. Custom songs and singles have none to fill. */
export function songsMissingTrackNumber(songs) {
    return (songs || []).filter((s) => !s.isCustom && !s.isAlbumTabContainer && !s.trackNumber && s.album
        && !['singles / other', 'unknown album', 'single', 'singles'].includes(String(s.album).trim().toLowerCase()));
}

export const reloadAllLibraryMetadata = ({ onProgress = () => {}, signal = null, fillOnly = false } = {}) => reloadFolderLibraryMetadata({ onProgress, signal, fillOnly });

/** Delete all data: what a library from before v1.2.11 still keeps in the database. */
export async function clearAllLibraryData() {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_SONGS, STORE_RECENTS, STORE_SETLISTS], 'readwrite');
        for (const name of [STORE_SONGS, STORE_RECENTS, STORE_SETLISTS]) tx.objectStore(name).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
    });
}
