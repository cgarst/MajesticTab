// fetchForSong.js
// Asks one search provider that fetches files (an API provider, urlImport/providerApi.js) for one song's tab,
// with no dialog. The answer is one of:
//   { kind: 'file', file, sourceUrl }   the tab, downloaded
//   { kind: 'choose', choose }          several matches and none is the song: a person has to pick (choose.addressFor(value) asks again)
//   { kind: 'missing' }                 the provider has no tab for it
// Anything else throws. An error with `fatal` set means the whole run should stop (no connection, token refused), not
// only this song. Unit tested in tests/fillRun.test.mjs.

import { formatSearchQuery, extractSourceWebsite } from '../webSearch.js';
import { askProvider } from '../urlImport/providerApi.js';
import { sameArtist, sameTitle } from '../bulkImport/pairing.js';
import { asAudio } from '../audioSync/serviceAudio.js';
import { watchAddress } from './linkedVideo.js';

/** How far a match's length may be from the tab's playing time and still be that recording. */
const LENGTH_TOLERANCE_S = 15;

const plainMatches = (options, song) => (options || []).filter((o) => sameTitle(o.label, song.title) && sameArtist(o.detail, song.artist));

/** The one option that is plainly this song (same title, same artist), or null when none or several are. */
export function confidentChoice(options, song) {
    const hits = plainMatches(options, song);
    return hits.length === 1 ? hits[0] : null;
}

/**
 * Among several options that are plainly this song, the one that is as long as a tab plays. Several that long, and as long
 * as each other, are taken to be one recording: the most viewed wins. Null when none fits, when those that fit differ in
 * length, or when no view counts tell them apart.
 * @param {number[]} lengths the playing time of the song's tabs, in seconds (tabLength.js)
 */
export function lengthChoice(options, song, lengths) {
    const close = plainMatches(options, song)
        .filter((o) => o.seconds > 0 && (lengths || []).some((s) => Math.abs(o.seconds - s) <= LENGTH_TOLERANCE_S));
    if (close.length < 2) return close[0] || null;
    const seconds = close.map((o) => o.seconds);
    if (Math.max(...seconds) - Math.min(...seconds) > LENGTH_TOLERANCE_S) return null;
    const most = close.reduce((best, o) => ((o.views || 0) > (best.views || 0) ? o : best));
    return most.views > 0 ? most : null;
}

async function fetchForSong(song, source, options = {}, audio = false) {
    const { signal, onProgress } = options;
    const ask = options.ask || askProvider;
    const input = options.address || options.query || formatSearchQuery(song.artist, song.title);
    const found = await ask(source, input, { audio, signal, onProgress });
    if (found?.choose) {
        let pick = confidentChoice(found.choose.options, song);
        // The tabs are read only when the names alone leave several
        if (!pick && !options.address && options.lengths && plainMatches(found.choose.options, song).length > 1) {
            pick = lengthChoice(found.choose.options, song, await options.lengths());
        }
        if (pick && !options.address) return fetchForSong(song, source, { ...options, ask, address: found.choose.addressFor(pick.value) }, audio);
        return { kind: 'choose', choose: found.choose };
    }
    if (!found) return { kind: 'missing' };
    const file = audio ? asAudio(found.file) : found.file;
    file.sourceUrl = found.sourceUrl;
    file.sourceWebsite = extractSourceWebsite(found.sourceUrl);
    return { kind: 'file', file, sourceUrl: found.sourceUrl };
}

/**
 * @param {{id: string, title: string, artist: string}} song
 * @param {object} source a search provider that fetches
 * @param {object} [options]
 * @param {string} [options.address] ask this address instead of searching (after a pick)
 * @param {AbortSignal} [options.signal]
 * @param {(update: {state: string, fraction: number|null, label: string}) => void} [options.onProgress]
 * @param {Function} [options.ask] askProvider; replaceable for tests
 */
export function fetchTabForSong(song, source, options = {}) {
    return fetchForSong(song, source, options, false);
}

/**
 * Asks an audio-capable search provider for one song's audio file. With `options.videoId` (the song's own video) that
 * video is asked for first; the search by artist and title follows when the provider cannot get it. `options.lengths`
 * (async, the tabs' playing times) settles a search with several matches of the same name.
 */
export async function fetchAudioForSong(song, source, options = {}) {
    if (options.videoId && !options.address && !options.query) {
        try {
            const found = await fetchForSong(song, source, { ...options, address: watchAddress(options.videoId) }, true);
            if (found.kind !== 'missing') return found;
        } catch (error) {
            if (error?.fatal || error?.message === 'Cancelled.' || options.signal?.aborted) throw error;
        }
    }
    return fetchForSong(song, source, options, true);
}
