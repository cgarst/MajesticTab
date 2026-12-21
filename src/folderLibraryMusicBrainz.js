// folderLibraryMusicBrainz.js
// MusicBrainz for songs of the folder library (plan "Decided 2026-11-24 (library source)": years in song.json, covers in a device-local cache).
//   * The year and the ids (`song.ids.musicbrainz`: recording, artist, releaseGroup) are FILLED into the song's song.json; a value that is already there is never replaced.
//   * The cover is not stored anywhere in the library: it is the Cover Art Archive URL of the release group, shown through the art cache the library already has (the Cache API,
//     this device only, never synced, never in a pack or a backup). `coverUrlOf` derives it.
//   * A song whose album folder is a placeholder ("Unknown Album" and the like) and that MusicBrainz places on a real album is moved to that album by the confirmed move writer
//     (`enrichMove`), only when its plan is clean; otherwise nothing moves and the problem is returned.
// A lookup answer is used only when its title and artist are the song's (a text match that names another song is dropped). The lookup is injected for tests. Nothing here
// runs where this device keeps no library: every function answers null at once.
import { sameAlbum } from './bulkImport/pairing.js';
import { getFolderLibrary } from './folderLibraryPath.js';
import { cleanLayoutName } from './storage/layoutNames.js';
import { getCoverArtUrl, lookupMusicBrainzByIds } from './musicbrainz.js';

const CUSTOM = 'Custom Music';
const norm = (s) => String(s ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** True for an album name that stands for "no album": empty, Unknown Album, Single(s), Singles / Other. */
export function isPlaceholderAlbum(album) {
    const a = norm(album);
    return !a || a === 'unknownalbum' || a === 'singlesother' || a === 'single' || a === 'singles';
}

/** The cover URL of a song from its ids (the release group, else the release); null without either. Device-local caching is the art cache's. */
export function coverUrlOf(ids, size = 250) {
    const mb = ids?.musicbrainz;
    return mb ? getCoverArtUrl(mb.releaseGroup || null, mb.release || null, size) : null;
}

/** Whether a song still has something MusicBrainz could fill: a year, the ids, or a real album. Books, Custom Music and unnamed songs have none. */
export function needsMusicBrainz(view) {
    if (!view || view.kind === 'book' || !view.title || !view.artist) return false;
    if (view.path.split('/')[0] === CUSTOM) return false;
    const mb = view.ids?.musicbrainz || {};
    return view.year == null || view.trackNumber == null || view.length == null || !mb.recording || !mb.releaseGroup || (isPlaceholderAlbum(view.album) && view.path.split('/').length === 3);
}

/**
 * Enriches one song. Resolves { path, status, ... }:
 *   'unavailable'  no library here, an unknown song, a book
 *   'skipped'      nothing to fill, or the lookup found nothing or another song
 *   'filled'       { year, ids }  what was written (a value already there is kept)
 *   'moved'        also { to }    the folder was moved to its real album (`move: true` and a clean plan)
 *   'not-moved'    { problems }   the plan had a problem; the fill stays
 *   'error'        { error }
 * @param opts { lib, lookup (default lookupMusicBrainzByIds), move: whether a placeholder album may be moved (default false) }
 */
export async function enrichFolderSong(path, { lib = getFolderLibrary(), lookup = lookupMusicBrainzByIds, move = false } = {}) {
    if (!lib?.enabled) return null;
    const view = lib.getSong?.(path);
    if (!view || view.kind === 'book') return { path, status: 'unavailable' };
    if (!needsMusicBrainz(view)) return { path, status: 'skipped' };
    const mb = view.ids?.musicbrainz || {};
    let found;
    try {
        found = await lookup({
            title: view.title, artist: view.artist, album: isPlaceholderAlbum(view.album) ? '' : view.album,
            recordingMbid: mb.recording || '', albumMbid: mb.releaseGroup || '', artistMbid: mb.artist || '', trackNumber: view.trackNumber ?? null,
        }, { allowTextFallback: !mb.recording && !mb.releaseGroup });
    } catch (err) { return { path, status: 'error', error: err?.message || String(err) }; }
    if (!found || norm(found.title) !== norm(view.title) || norm(found.artist) !== norm(view.artist)) return { path, status: 'skipped' };

    let out = { path, status: 'skipped' };
    const year = Number.isInteger(found.year) ? found.year : null;
    const ids = { recording: found.recordingMbid || '', artist: found.artistMbid || '', releaseGroup: found.albumMbid || '' };
    // A track and disc number belong to one album. A recording is on many, so when the answer is for another one, the song's own tracklist is asked.
    const onAlbum = (r) => isPlaceholderAlbum(view.album) || (mb.releaseGroup && r.albumMbid ? r.albumMbid === mb.releaseGroup : !r.album || sameAlbum(r.album, view.album));
    let placed = onAlbum(found) ? found : null;
    if (!placed && mb.releaseGroup && view.trackNumber == null) {
        try {
            const r = await lookup({ title: view.title, artist: view.artist, album: view.album, albumMbid: mb.releaseGroup });
            if (r && onAlbum(r) && norm(r.title) === norm(view.title)) placed = r;
        } catch { /* the numbers stay empty */ }
    }
    const facts = { trackNumber: Number.isInteger(placed?.trackNumber) ? placed.trackNumber : null, length: Number.isInteger(found.length) ? found.length : null, disc: Number.isInteger(placed?.mediumNumber) ? placed.mediumNumber : null };
    if (year != null || Object.values(ids).some(Boolean) || Object.values(facts).some((v) => v != null)) {
        let res;
        try { res = await lib.setSongMusicBrainz(path, { year, ids, ...facts }); } catch (err) { return { path, status: 'error', error: err?.message || String(err) }; }
        if (!res?.ok) return { path, status: 'error', error: res?.reason || 'not-written' };
        const w = res.wrote;
        if (w.year || w.ids.length || w.trackNumber || w.length || w.disc) out = { path, status: 'filled', year: w.year, ids: w.ids, trackNumber: w.trackNumber, length: w.length, disc: w.disc };
    }
    const segs = path.split('/');
    if (move && segs.length === 3 && isPlaceholderAlbum(view.album) && found.album && !isPlaceholderAlbum(found.album)) {
        const to = `${segs[0]}/${cleanLayoutName(found.album, { kind: 'folder', fallback: 'Unknown Album' })}/${segs[2]}`;
        let moved;
        try { moved = await moveAndFollow(lib, path, to); } catch (err) { return { ...out, status: 'error', error: err?.message || String(err) }; }
        if (moved?.ok) return { ...out, path, status: 'moved', to: moved.to || to };
        if (moved) return { ...out, status: 'not-moved', problems: moved.problems || [moved.reason].filter(Boolean) };
    }
    return out;
}

/** lib.enrichMove, after which what this device remembers for the song moves to its new path. */
async function moveAndFollow(lib, path, to) {
    const moved = await lib.enrichMove(path, to);
    if (moved?.ok) {
        try {
            const { followDeviceLocal } = await import('./folderLibraryRename.js');
            followDeviceLocal(moved.from, moved.to, moved.songs);
        } catch (err) { console.warn('[MusicBrainz] device entries', err); }
    }
    return moved;
}

/**
 * The library's Reload metadata for the folder library (the old reload reads the old records, which stay untouched): goes over the songs that need something, one
 * lookup at a time (MusicBrainz's rate limit is enforced by the client), and answers the stats shape the Reload dialog shows. `fillOnly` is the "fill in blanks" button: it never
 * moves a folder. Stops between songs when `signal` aborts.
 */
export async function reloadFolderLibraryMetadata({ lib = getFolderLibrary(), onProgress = () => {}, signal = null, fillOnly = false, lookup } = {}) {
    if (!lib?.enabled) return null;
    const stats = { totalSongs: 0, updatedSongs: 0, updatedAlbums: 0, addedDurations: 0, addedCovers: 0, addedYears: 0, addedTrackNumbers: 0, movedSongs: 0, moved: [], errors: [] };
    const songs = lib.listSongs().filter(needsMusicBrainz);
    stats.totalSongs = songs.length;
    const total = songs.length;
    let n = 0;
    for (const v of songs) {
        if (signal?.aborted) break;
        n++;
        onProgress({ step: n, total, name: `${v.artist} - ${v.title}`, phase: 'musicbrainz' });
        const r = await enrichFolderSong(v.path, { lib, lookup, move: !fillOnly });
        if (!r) break;
        if (r.status === 'error') { stats.errors.push(`${v.title}: ${r.error}`); continue; }
        if (r.status === 'not-moved') stats.errors.push(`${v.title}: not moved to its album (${(r.problems || []).map((p) => p.code || p).join(', ')})`);
        if (r.status === 'filled' || r.status === 'moved' || r.status === 'not-moved') {
            if (r.year || r.ids?.length || r.trackNumber || r.length || r.disc || r.status === 'moved') stats.updatedSongs++;
            if (r.year) stats.addedYears++;
            if (r.trackNumber) stats.addedTrackNumbers++;
            if (r.length) stats.addedDurations++;
            if (r.ids?.includes('releaseGroup')) stats.addedCovers++;
            if (r.status === 'moved') { stats.movedSongs++; stats.moved.push({ title: v.title, artist: v.artist, from: v.path, to: r.to }); }
        }
    }
    return stats;
}

/**
 * "Update metadata" on an album page: the library's songs of that album take the album's year, ids, track numbers, lengths and discs (replacing what is there,
 * since the person asked), and a song of the artist still under a placeholder album moves into this one. Folder names are not respelled (Edit album does that).
 * A song belongs to the album by its release group or recording id, by artist and album name, or, under a placeholder album, by artist and track title.
 * @param albumData { title, artist, artistMbid, releaseGroupId, releaseId, year, tracks: [{ title, trackNumber, mediumNumber, length, recordingMbid }] }
 * @returns { matched, updated, moved, problems: [string] }, or null where this device keeps no library
 */
export async function updateFolderAlbumMetadata(albumData = {}, { lib = getFolderLibrary() } = {}) {
    if (!lib?.enabled) return null;
    if (!lib.snapshot?.()) await lib.refresh();
    const tracks = albumData.tracks || [];
    const releaseGroup = albumData.releaseGroupId || '';
    const byRecording = new Map(tracks.filter((t) => t.recordingMbid).map((t) => [t.recordingMbid, t]));
    const trackOf = (v) => byRecording.get(v.ids?.musicbrainz?.recording)
        || tracks.find((t) => norm(t.title) === norm(v.title) && t.trackNumber === v.trackNumber && (t.mediumNumber || 1) === (v.disc || 1))
        || tracks.find((t) => norm(t.title) === norm(v.title))
        || tracks.find((t) => t.trackNumber === v.trackNumber && (t.mediumNumber || 1) === (v.disc || 1)) || null;
    const matches = lib.listSongs().filter((v) => {
        if (v.kind === 'book' || v.path.split('/')[0] === CUSTOM) return false;
        const mb = v.ids?.musicbrainz || {};
        if (releaseGroup && mb.releaseGroup === releaseGroup) return true;
        if (byRecording.has(mb.recording)) return true;
        if (norm(v.artist) !== norm(albumData.artist)) return false;
        if (norm(v.album) === norm(albumData.title)) return true;
        return isPlaceholderAlbum(v.album) && tracks.some((t) => norm(t.title) === norm(v.title));
    });
    const stats = { matched: matches.length, updated: 0, moved: 0, problems: [] };
    const posInt = (n) => (Number.isInteger(n) && n > 0 ? n : null);
    for (const v of matches) {
        const track = trackOf(v);
        try {
            const res = await lib.setSongMusicBrainz(v.path, {
                replace: true, year: posInt(Number(albumData.year)),
                ids: { recording: track?.recordingMbid || '', artist: albumData.artistMbid || '', releaseGroup },
                trackNumber: posInt(track?.trackNumber), length: posInt(track?.length), disc: track ? posInt(track.mediumNumber) || 1 : null,
            });
            if (!res?.ok) { stats.problems.push(`${v.title}: ${res?.reason || 'not saved'}`); continue; }
            const w = res.wrote;
            let changed = w.year || w.ids.length > 0 || w.trackNumber || w.length || w.disc;
            const segs = v.path.split('/');
            if (segs.length === 3 && isPlaceholderAlbum(v.album) && albumData.title && !isPlaceholderAlbum(albumData.title)) {
                const moved = await moveAndFollow(lib, v.path, `${segs[0]}/${cleanLayoutName(albumData.title, { kind: 'folder', fallback: 'Unknown Album' })}/${segs[2]}`);
                if (moved?.ok) { stats.moved++; changed = true; } else if (moved) stats.problems.push(`${v.title}: not moved to the album`);
            }
            if (changed) stats.updated++;
        } catch (err) { stats.problems.push(`${v.title}: ${err?.message || err}`); }
    }
    return stats;
}
