// repeatedTitles.js
// An album can list one title twice ("Intro" on each of two discs). Those are two songs: the second gets a folder of its own
// ("Intro (2)", with the title in its song.json). Matching by artist and title would read both as the first, so here the
// library songs of a repeated title are shared out among the tracks, one each. Titles listed once are not handled here.
import { cleanTrackTitleForMatching } from './musicbrainz.js';
import { matchKey } from './matchText.js';

/** Marks `repeatedTitle` on each track whose title another track of the list has too. Returns the list. */
export function markRepeatedTitles(tracks = []) {
    const count = new Map();
    for (const t of tracks) {
        const key = cleanTrackTitleForMatching(t.title);
        count.set(key, (count.get(key) || 0) + 1);
    }
    for (const t of tracks) t.repeatedTitle = count.get(cleanTrackTitleForMatching(t.title)) > 1;
    return tracks;
}

/**
 * Which library song each repeated track is: Map(track -> song), with no entry for a track the library lacks and no song
 * given twice. By recording id first, then disc and track number; a song of the album that neither places (added by hand,
 * or from another edition) takes the first track still free, so it is not added a second time.
 * @param tracks the album's tracklist, marked by markRepeatedTitles
 * @param songs  every library song ({ title, artist, album, recordingMbid, trackNumber, mediumNumber })
 */
export function assignRepeatedTracks(tracks, songs, { artist = '', album = '' } = {}) {
    const out = new Map();
    const taken = new Set();
    const repeated = tracks.filter((t) => t.repeatedTitle);
    const titled = (t) => songs.filter((s) => matchKey(s.artist) === matchKey(artist)
        && cleanTrackTitleForMatching(s.title) === cleanTrackTitleForMatching(t.title));
    const onAlbum = (s) => matchKey(s.album) === matchKey(album);
    const pass = (fits) => {
        for (const t of repeated) {
            if (out.has(t)) continue;
            const song = titled(t).find((s) => !taken.has(s) && fits(s, t));
            if (song) { out.set(t, song); taken.add(song); }
        }
    };
    const samePlace = (s, t) => s.trackNumber === t.trackNumber && (s.mediumNumber || 1) === (t.mediumNumber || 1);
    const sameRecording = (s, t) => Boolean(t.recordingMbid) && s.recordingMbid === t.recordingMbid;
    pass((s, t) => sameRecording(s, t) && samePlace(s, t));
    pass(sameRecording);
    pass((s, t) => onAlbum(s) && samePlace(s, t));
    pass((s) => onAlbum(s));
    return out;
}
