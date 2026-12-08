// matcher.js
// Pair a parsed file (artist, album, song) with something real: first a song already in the library, then MusicBrainz.
// Every result keeps its candidates so the page can offer them when the first choice is not the right one.

import { searchMusicBrainz, getAlbumTracks } from '../musicbrainz.js';
import { normName, sameArtist, sameTitle, sameAlbum, hasVersionTag, closeTitle, titleSimilarity, stripArtistPrefix } from './pairing.js';

const cache = new Map(); // search text -> candidates (a folder of one album asks MusicBrainz about each song once)

/** What the page needs from a MusicBrainz recording, or from a library song. */
const fromRecording = (r) => ({
    source: 'musicbrainz',
    title: r.title, artist: r.artist, artistMbid: r.artistMbid || '', album: r.album || '', albumMbid: r.albumMbid || '',
    recordingMbid: r.recordingMbid || r.id || '', year: r.year || null, length: r.length || null, coverUrl: r.coverUrl || null,
    trackNumber: r.trackNumber || null, mediumNumber: r.mediumNumber || null
});
const fromLibrary = (s) => ({
    source: 'library', songId: s.id,
    title: s.title, artist: s.artist, artistMbid: s.artistMbid || '', album: s.album || '', albumMbid: s.albumMbid || '',
    recordingMbid: s.recordingMbid || '', year: s.year || null, length: s.length || null, coverUrl: s.coverUrl || null
});

/** Search MusicBrainz for songs. Also used by the page's own search box. */
export async function searchSongs(text, { signal, limit = 100 } = {}) {
    const key = normName(text) + '|' + limit;
    if (!normName(text)) return [];
    if (cache.has(key)) return cache.get(key);
    const found = (await searchMusicBrainz(text, 'song', { signal, limit })).slice(0, 25).map(fromRecording);
    cache.set(key, found);
    return found;
}

/** Songs already in the library that read as this one. Same album first. */
export function findInLibrary(parsed, songs) {
    const hits = songs.filter((s) => !s.isAlbumTabContainer && closeTitle(s.title, parsed.title) && (!parsed.artist || sameArtist(s.artist, parsed.artist)));
    hits.sort((a, b) => Number(sameTitle(b.album, parsed.album)) - Number(sameTitle(a.album, parsed.album)));
    return hits.map(fromLibrary);
}

const LENGTH_SLACK_MS = 3000;
const rank = (c, parsed) => (closeTitle(c.title, parsed.title) ? 4 : 0)
    + (parsed.artist && sameArtist(c.artist, parsed.artist) ? 2 : 0)
    + (parsed.album && sameAlbum(c.album, parsed.album) ? 1 : 0)
    // Among the same song, the plain recording beats its "(original stereo mix)" or "(alternate album mix)" twin, and one as long as the file's wins
    - (hasVersionTag(c.title) && !hasVersionTag(parsed.title) ? 0.5 : 0)
    + (parsed.length && c.length && Math.abs(c.length - parsed.length) <= LENGTH_SLACK_MS ? 0.25 : 0);

/** The ways a parsed path can be read: each artist and album it may name, with the title that goes with it. */
function readingsOf(parsed) {
    if (!parsed?.title) return [];
    const base = parsed.rawTitle ?? parsed.title;
    const readings = [{ artist: parsed.artist, album: parsed.album || '' }, ...(parsed.alts || [])];
    // The song's name alone is the last resort: it can only ever be a guess
    if (parsed.artist) readings.push({ artist: '', album: '' });
    const attempts = [];
    readings.forEach((h, i) => {
        const titles = [i === 0 ? parsed.title : stripArtistPrefix(base, h.artist)];
        if (parsed.altTitle) titles.push(stripArtistPrefix(parsed.altTitle, h.artist));
        [...new Set(titles.filter(Boolean))].forEach((title) => attempts.push({ ...parsed, ...h, title }));
    });
    return attempts;
}

/** The library songs for the first reading that names an artist and is in the library, as a lookup() answer; otherwise null. */
export function findReadingInLibrary(parsed, songs) {
    for (const a of readingsOf(parsed)) {
        if (!a.artist) continue;
        const known = findInLibrary(a, songs);
        if (known.length) return { status: 'library', pick: known[0], candidates: known };
    }
    return null;
}

/**
 * @returns {Promise<{status: 'library'|'match'|'maybe'|'none', pick: object|null, candidates: object[]}>}
 *   library: the song is already in the library (the tab is added to it)
 *   match: MusicBrainz gave this song and artist by name
 *   maybe: something came back, but the name or artist differs, or only the title is the library song's: the person should look
 *   none: nothing to offer
 */
const MAX_SEARCHES = 6; // MusicBrainz answers one request a second: a hard file gets a few tries, not a dozen

/**
 * A path can read more than one way (Rock/Boston/song: artist Rock, or artist Boston), and a leading number can be a track
 * number or part of the song ("1 Pull Me Under", "7 Rings"). The library is asked about every reading first (free), then
 * MusicBrainz about each in turn until one gives a sure answer. Without one, the first reading's answer is kept.
 */
export async function lookup(parsed, { songs = [], signal, knownArtists = null } = {}) {
    const found = await lookupReadings(parsed, { songs, signal });
    if (found.pick?.source === 'library') return found;
    // A file with no artist ("Chords/stairway to heaven chords.pdf") is a search by title alone, and a famous title has
    // hundreds of covers that MusicBrainz ranks above the original. If one of the answers is by an artist this library or
    // this folder already has, search that artist's song: that is far more likely to be the one meant.
    if (found.status !== 'match' && !parsed?.artist && knownArtists?.size && found.candidates.length) {
        const tried = new Set();
        for (const c of found.candidates) {
            const key = normKey(c.artist);
            if (!knownArtists.has(key) || tried.has(key) || tried.size >= 2) continue;
            tried.add(key);
            const r = await lookupTitle({ ...parsed, artist: knownArtists.get(key), album: '' }, { signal });
            // The file never named the artist, so this stays a suggestion for the person to confirm
            if (r.status === 'match') return { ...r, status: 'maybe' };
        }
    }
    return found;
}

/** An artist name in the form the known-artists set is keyed by. */
export const normKey = (name) => normName(name).replace(/^the /, '');

async function lookupReadings(parsed, { songs = [], signal } = {}) {
    if (!parsed?.title) return { status: 'none', pick: null, candidates: [] };
    const known = findReadingInLibrary(parsed, songs);
    if (known) return known;
    const attempts = readingsOf(parsed);
    // A file that names no artist is the library's song when only one has that title. It stays a guess to check.
    const byTitle = parsed.artist ? [] : [...new Map(attempts.flatMap((a) => findInLibrary({ ...a, artist: '' }, songs)).map((c) => [c.songId, c])).values()];
    const lone = byTitle.length === 1 ? { status: 'maybe', pick: byTitle[0], candidates: byTitle } : null;
    // With no artist in any reading, MusicBrainz could only guess too, so it is not asked
    if (lone && !attempts.some((a) => a.artist)) return lone;
    let best = null;
    for (const a of attempts.slice(0, MAX_SEARCHES)) {
        const r = await lookupTitle(a, { signal });
        if (r.status === 'match') return r;
        if (!best && r.status !== 'none') best = r;
    }
    return lone || best || { status: 'none', pick: null, candidates: [] };
}

async function lookupTitle(parsed, { signal }) {
    if (!parsed?.title) return { status: 'none', pick: null, candidates: [] };
    const found = await searchSongs([parsed.artist, parsed.title].filter(Boolean).join(' '), { signal, limit: parsed.artist ? 25 : 100 });
    if (!found.length) return { status: 'none', pick: null, candidates: [] };
    const ranked = found.map((c, i) => ({ c, i, r: rank(c, parsed) })).sort((a, b) => b.r - a.r || a.i - b.i);
    const best = ranked[0];
    // A pack names its album itself, so a song on some other release is a guess however well the title reads
    const exact = parsed.artist ? Math.floor(best.r + 0.5) >= 6 && (parsed.via !== 'pack' || !parsed.album || sameAlbum(best.c.album, parsed.album)) : false;
    return { status: exact ? 'match' : 'maybe', pick: best.c, candidates: ranked.map((x) => x.c) };
}

// --- Albums (a whole album's tab book) ---------------------------------------------------------------------------------

const fromReleaseGroup = (r) => ({
    kind: 'album', source: 'musicbrainz',
    title: r.title, artist: r.artist, artistMbid: r.artistMbid || '', album: r.title, albumMbid: r.id || '',
    recordingMbid: '', year: r.year || null, length: null, coverUrl: r.coverUrl || null
});

/** Search MusicBrainz for albums. Also used by the page's own search box when a file is an album tab. */
export async function searchAlbums(text, { signal } = {}) {
    const key = 'album:' + normName(text);
    if (!normName(text)) return [];
    if (cache.has(key)) return cache.get(key);
    const found = (await searchMusicBrainz(text, 'album', { signal })).slice(0, 12).map(fromReleaseGroup);
    cache.set(key, found);
    return found;
}

/** Albums the library already has (from its songs), under the names the library uses, so the tab book lands on that album. */
export function findAlbumInLibrary(artist, album, songs) {
    const seen = new Set();
    const out = [];
    for (const s of songs) {
        if (!s.album) continue;
        if (!closeTitle(s.album, album) || (artist && !sameArtist(s.artist, artist))) continue;
        const key = normName(s.artist) + '|' + normName(s.album);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            kind: 'album', source: 'library', title: s.album, artist: s.artist, artistMbid: s.artistMbid || '', album: s.album,
            albumMbid: s.albumMbid || '', recordingMbid: '', year: s.year || null, length: null, coverUrl: s.coverUrl || null
        });
    }
    return out;
}

/** The album a tab book is for: the library first, then MusicBrainz, trying each reading of the path's artist. Same answer shape as lookup(). */
export async function lookupAlbum(parsed, { songs = [], signal } = {}) {
    const name = parsed?.album || parsed?.title;
    if (!name) return { status: 'none', pick: null, candidates: [] };
    const readings = [{ artist: parsed.artist }, ...(parsed.alts || []).map((a) => ({ artist: a.artist }))];
    if (parsed.artist) readings.push({ artist: '' });
    const albumFor = (h) => (h.artist ? stripArtistPrefix(name, h.artist) : name);
    for (const h of readings) {
        if (!h.artist) continue;
        const known = findAlbumInLibrary(h.artist, albumFor(h), songs);
        if (known.length) return { status: 'library', pick: known[0], candidates: known };
    }
    let best = null;
    for (const h of readings.slice(0, 4)) {
        const album = albumFor(h);
        const found = await searchAlbums([h.artist, album].filter(Boolean).join(' '), { signal });
        if (!found.length) continue;
        const ranked = found
            .map((c, i) => ({ c, i, r: (closeTitle(c.title, album) || sameAlbum(c.title, album) ? 4 : 0) + (h.artist && sameArtist(c.artist, h.artist) ? 2 : 0) }))
            .sort((a, b) => b.r - a.r || a.i - b.i);
        const result = { status: h.artist && ranked[0].r >= 6 ? 'match' : 'maybe', pick: ranked[0].c, candidates: ranked.map((x) => x.c) };
        if (result.status === 'match') return result;
        if (!best) best = result;
    }
    return best || { status: 'none', pick: null, candidates: [] };
}

// --- A folder at a time -------------------------------------------------------------------------------------------------
// Files in one Artist/Album folder are the same album. Looking each song up costs a request apiece (MusicBrainz answers about one
// a second); asking once for the album and its tracklist costs three, and then every file in the folder is matched against the
// tracklist here, with no more requests. It also puts each song on the album the folder names, not on whichever release
// MusicBrainz ranks first for the title.

/**
 * The album a folder is, with its tracklist, or null when MusicBrainz is not sure of the album (the files are then looked up
 * one by one) or the library already has the album (the library answers each file for free).
 */
export async function resolveAlbumTracklist(artist, album, { songs = [], signal } = {}) {
    if (!artist || !album) return null;
    if (findAlbumInLibrary(artist, album, songs).length) return null;
    const found = await lookupAlbum({ artist, album, title: album, alts: [] }, { songs: [], signal });
    if (found.status !== 'match' || found.pick?.source !== 'musicbrainz' || !found.pick.albumMbid) return null;
    const data = await getAlbumTracks(found.pick.albumMbid);
    return data && data.tracks && data.tracks.length ? { album: found.pick, data } : null;
}

/** A title with its spacing and punctuation gone, for file names that run the words together ("takethetime"). */
const squashed = (t) => normName(t).replace(/ /g, '');

/** The track of a resolved album this file is, as a song pick; null when no track reads as its title. */
export function matchTrack(parsed, resolved) {
    const titles = [...new Set([parsed.title, parsed.altTitle, parsed.rawTitle].filter(Boolean))];
    const scored = resolved.data.tracks.map((t) => ({
        t,
        s: Math.max(...titles.map((x) => (sameTitle(x, t.title) ? 1 : (closeTitle(x, t.title) || squashed(x) === squashed(t.title)) ? 0.95 : titleSimilarity(x, t.title))))
    })).sort((a, b) => b.s - a.s);
    const best = scored[0];
    // A close read of one track and not of the next: a title that fits two tracks equally is not this file's
    if (!best || best.s < 0.8 || (scored[1] && best.s - scored[1].s < 0.1 && best.s < 0.95)) return null;
    const d = resolved.data;
    const t = best.t;
    return {
        kind: 'song', source: 'musicbrainz',
        title: t.title, artist: d.artist, artistMbid: d.artistMbid || '', album: d.title, albumMbid: d.releaseGroupId || resolved.album.albumMbid,
        recordingMbid: t.recordingMbid || '', year: d.year || null, length: t.length || null, coverUrl: d.coverUrl || resolved.album.coverUrl || null,
        trackNumber: t.trackNumber || null, mediumNumber: t.mediumNumber || 1, mediumTitle: t.mediumTitle || null, mediumFormat: t.mediumFormat || null
    };
}

/**
 * Audio mode: the song in the library, among those that have a tab, that a file reads as. The readings of the path are tried in
 * turn (see lookup); a song found under the artist the file names is a sure answer, one found by title alone is a guess for the
 * person to look at. No network.
 * @returns {{status: 'library'|'maybe'|'none', pick: object|null, candidates: object[]}}
 */
export function lookupLibraryAudio(parsed, songs, fileText = '', dirs = []) {
    const pool = songs.filter((s) => !s.isAlbumTabContainer && (s.tabOptions || []).length > 0);
    if (!parsed?.title || !pool.length) return { status: 'none', pick: null, candidates: [] };
    const titles = [parsed.title, parsed.altTitle].filter(Boolean);
    const readings = [];
    for (const title of titles) {
        readings.push({ artist: parsed.artist, album: parsed.album, title });
        for (const a of parsed.alts || []) readings.push({ artist: a.artist, album: a.album, title: stripArtistPrefix(parsed.rawTitle || title, a.artist) });
    }
    const seen = new Set();
    const candidates = [];
    for (const reading of readings) {
        for (const hit of findInLibrary(reading, pool)) {
            if (!seen.has(hit.songId)) { seen.add(hit.songId); candidates.push({ hit, sure: Boolean(reading.artist) }); }
        }
        if (candidates.some((c) => c.sure)) break;
    }
    // The name reads as Title - Artist or has more words around the song than the parser took out: a library song whose artist and
    // title both stand in the name as whole words is a sure match, whichever order and separators the person used.
    if (!candidates.some((c) => c.sure)) {
        for (const hit of findByWholeName(fileText, pool, dirs)) {
            if (!seen.has(hit.songId)) { seen.add(hit.songId); candidates.unshift({ hit, sure: true }); }
        }
    }
    const sure = candidates.filter((c) => c.sure);
    if (sure.length) {
        // The same song on two albums: the one on the file's album, else the first, but then it is a guess
        const onAlbum = parsed.album ? sure.filter((c) => sameTitle(c.hit.album, parsed.album)) : [];
        const chosen = onAlbum[0] || sure[0];
        return { status: sure.length === 1 || onAlbum.length === 1 ? 'library' : 'maybe', pick: chosen.hit, candidates: candidates.map((c) => c.hit) };
    }
    if (candidates.length) return { status: 'maybe', pick: candidates[0].hit, candidates: candidates.map((c) => c.hit) };
    // Nothing by title and artist: songs of that title by anyone are offered, never chosen
    const loose = pool.filter((s) => closeTitle(s.title, parsed.title)).slice(0, 8).map(fromLibrary);
    return { status: 'none', pick: null, candidates: loose };
}

/**
 * Library songs whose artist and title both appear in the text as whole words (normalized, "the" left off the artist), in
 * either order. The longest artist-and-title first, then a song whose album is one of the folders the file sits in.
 */
export function findByWholeName(text, pool, dirs = []) {
    const hay = ` ${normName(text)} `;
    if (hay.trim().length < 3) return [];
    const has = (needle) => needle.length >= 2 && hay.includes(` ${needle} `);
    const folders = dirs.map((d) => normName(d));
    return pool
        .filter((s) => !s.isAlbumTabContainer)
        .map((s) => ({ s, artist: normKey(s.artist), title: normName(s.title) }))
        .filter((x) => x.artist && x.title && has(x.artist) && has(x.title))
        .sort((a, b) => (b.artist.length + b.title.length) - (a.artist.length + a.title.length)
            || Number(folders.includes(normName(b.s.album))) - Number(folders.includes(normName(a.s.album))))
        .map((x) => fromLibrary(x.s));
}

/** Songs with a tab whose title or artist contains the text, for the page's own search box. */
export function searchLibrarySongs(text, songs, limit = 25) {
    const q = normName(text);
    if (!q) return [];
    const words = q.split(' ');
    return songs
        .filter((s) => !s.isAlbumTabContainer && (s.tabOptions || []).length > 0)
        .filter((s) => { const hay = `${normName(s.artist)} ${normName(s.title)}`; return words.every((w) => hay.includes(w)); })
        .slice(0, limit)
        .map(fromLibrary);
}
