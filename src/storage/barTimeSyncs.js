// storage/barTimeSyncs.js
// Resolves SPEC section 9.1 bar-time sync files (points as bare seconds) onto a score's played bars lazily when a song
// is opened or exported, rather than during the library scan.
import { isBarTimes, packReady, placeBarTimes } from '../mpak/pack.js';
import { extractPlayedBarsFromFile } from '../urlImport/attachSync.js';

const GP_FORMATS = new Set(['gp3', 'gp4', 'gp5', 'gp', 'gpx']);
const playedBarsBySha = new Map();

/** Whether any recording in the merged song view still holds an unplaced bar-times sync file. */
export const hasBarTimeSyncs = (view) =>
    (view?.recordings || []).some((r) => (r.syncs || []).some((s) => isBarTimes(s.data)));

/** Places one bar-time sync object onto `played` bars, returning null when it does not fit or uses repeats on a non-GP format. */
export function placeBarTimeSync(data, format, played) {
    if (!isBarTimes(data)) return data;
    if (!GP_FORMATS.has(format) && played?.some((bar) => bar.occurrence > 0)) return null;
    return placeBarTimes(data, played);
}

/** Places a bar-time sync object using the score's previously extracted played bars, or returns null when not yet cached. */
export function resolveCachedBarTimeSync(scoreSha, format, data) {
    if (!isBarTimes(data)) return data;
    const played = scoreSha ? playedBarsBySha.get(scoreSha) : null;
    return played ? placeBarTimeSync(data, format, played) : null;
}

/**
 * Resolves all unplaced bar-time sync entries in `view.recordings` in place.
 * Entries that do not fit the score's played bars are dropped (matching the spec's pack-open behaviour).
 */
export async function resolveBarTimeSyncs(view, readScoreBytes, { readPlayedBars = extractPlayedBarsFromFile } = {}) {
    if (!hasBarTimeSyncs(view)) return;
    await packReady();   // the placing is the pack code's, here and later when the player asks (resolveCachedBarTimeSync)
    const playedBySha = new Map();
    const playedOf = async (scoreSha) => {
        if (!playedBySha.has(scoreSha)) {
            const sc = (view.scores || []).find((x) => x.sha256 === scoreSha);
            const bytes = await readScoreBytes(scoreSha, sc);
            const played = bytes ? await readPlayedBars(bytes) : null;
            if (played?.length) playedBarsBySha.set(scoreSha, played);
            playedBySha.set(scoreSha, played);
        }
        return playedBySha.get(scoreSha);
    };
    for (const rec of view.recordings || []) {
        if (!rec.syncs?.some((s) => isBarTimes(s.data))) continue;
        const kept = [];
        for (const s of rec.syncs) {
            if (!isBarTimes(s.data)) { kept.push(s); continue; }
            const sc = (view.scores || []).find((x) => x.sha256 === s.score);
            const placed = placeBarTimeSync(s.data, sc?.format, await playedOf(s.score));
            if (placed) kept.push({ ...s, points: placed.points.length, data: placed });
        }
        rec.syncs = kept;
    }
}
