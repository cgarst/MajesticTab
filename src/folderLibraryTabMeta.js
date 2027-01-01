// folderLibraryTabMeta.js
// Upkeep: "Reload tab metadata". What song.json keeps about a Guitar Pro tab (tuning, string count, embedded audio) is written when a tab is added loose. A tab that
// came in a .mpak has those only inside the file, so the library lists its song with no tuning until it is opened once (main.js rememberScoreTuning does that
// for the tab being opened). This goes over every song and fills what is missing from the score itself. A value already in song.json, or one the person chose,
// is never replaced. A score whose bytes are not on this device (a cloud placeholder) is skipped: nothing is downloaded for this. Nothing here runs where
// this device keeps no library: it answers null at once.
import { getFolderLibrary, scoreBytesOnDevice } from './folderLibraryPath.js';
import { detectFileMetadata } from './utils/tuningUtils.js';
import { hasAudioAsset } from './bulkStems/stemQueue.js';
import { readEmbeddedAudioCache, EMBEDDED_AUDIO_CACHE_KEY } from './storage/embeddedAudioCache.js';

const GP_FORMAT = /^gp[345x]?$/i;

/** What each Guitar Pro score of the library lacks in song.json: [{ path, title, artist, tabId, needs: ['tuning', 'stringCount', 'embeddedAudio'] }]. */
export function scoresMissingDetails(lib = getFolderLibrary(), audioChecked = readEmbeddedAudioCache()) {
    const out = [];
    for (const v of lib?.listSongs?.() || []) {
        if (v.kind === 'book') continue;
        for (const s of v.scores || []) {
            if (!s.sha256 || !GP_FORMAT.test(s.format || '')) continue;
            const m = s.meta || {};
            const needs = [];
            if (m.tuning == null) needs.push('tuning');
            if (!Number.isInteger(m.stringCount) || m.stringCount < 1) needs.push('stringCount');
            if (m.hasEmbeddedAudio !== true && !(s.sha256 in audioChecked)) needs.push('embeddedAudio');
            if (needs.length) out.push({ path: v.path, title: v.title, artist: v.artist, tabId: s.sha256, needs });
        }
    }
    return out;
}

/**
 * Reads each such score once and saves what it gives. `onProgress({ step, total, name })` before each score; stops between scores when `signal` aborts.
 * @returns { total, tabs (scores changed), tunings, stringCounts, embeddedAudio, skipped (bytes not on this device), errors: [string] }, or null where this device keeps no library
 */
export async function reloadTabMetadata({ lib = getFolderLibrary(), onProgress = () => {}, signal = null } = {}) {
    if (!lib?.enabled) return null;
    const todo = scoresMissingDetails(lib);
    const stats = { total: todo.length, tabs: 0, tunings: 0, stringCounts: 0, embeddedAudio: 0, skipped: 0, errors: [] };
    const unzip = globalThis.fflate?.unzipSync;
    const audioCache = readEmbeddedAudioCache();
    let n = 0;
    for (const t of todo) {
        if (signal?.aborted) break;
        n++;
        onProgress({ step: n, total: todo.length, name: `${t.artist} - ${t.title}` });
        try {
            const bytes = await scoreBytesOnDevice(t.path, t.tabId, lib);
            if (!bytes) { stats.skipped++; continue; }
            const details = {};
            if (t.needs.includes('tuning') || t.needs.includes('stringCount')) {
                const meta = await detectFileMetadata(bytes, 'score.gp');
                if (t.needs.includes('tuning') && meta?.primaryTuning) details.tuning = meta.primaryTuning;
                if (t.needs.includes('stringCount') && meta?.primaryTuning && meta.stringCount) details.stringCount = meta.stringCount;
            }
            if (t.needs.includes('embeddedAudio') && unzip) {
                const has = hasAudioAsset(bytes, unzip);
                audioCache[t.tabId] = has ? 1 : 0;   // the device cache the bulk tools read, so a tab without audio is not read again
                if (has) details.hasEmbeddedAudio = true;
            }
            if (!Object.keys(details).length) continue;
            const out = await lib.setTabDetails(t.path, { tabId: t.tabId, details }, { reread: false });
            if (!out?.ok) { stats.errors.push(`${t.title}: ${out?.reason || 'not saved'}`); continue; }
            stats.tabs++;
            if (details.tuning) stats.tunings++;
            if (details.stringCount) stats.stringCounts++;
            if (details.hasEmbeddedAudio) stats.embeddedAudio++;
        } catch (err) { stats.errors.push(`${t.title}: ${err?.message || err}`); }
    }
    if (stats.tabs) await lib.refresh({ fresh: true });   // once, for all of them (also after a stop)
    try { globalThis.localStorage?.setItem(EMBEDDED_AUDIO_CACHE_KEY, JSON.stringify(audioCache)); } catch { /* checked again next time */ }
    return stats;
}

/**
 * The details of the Guitar Pro scores in a .mpak's bytes, read in memory (nothing is written): [{ sha256, details: { tuning?, stringCount?, hasEmbeddedAudio? } }].
 * Used when a pack is added, so a pack song is listed with its tuning at once. A pack that cannot be read, or a score with nothing to give, is left out.
 */
export async function packScoreDetails(data) {
    const out = [];
    try {
        const { unpackMpak } = await import('./mpak.js');
        const u = await unpackMpak(new File([data], 'pack.mpak'));
        const unzip = globalThis.fflate?.unzipSync;
        for (const { score, file: read, open } of [{ score: u.score, file: u.tabFile }, ...(u.otherScores || [])]) {
            if (!score?.sha256 || !GP_FORMAT.test(score.format || '')) continue;
            const file = read || await open();
            const details = {};
            const meta = await detectFileMetadata(file, file.name).catch(() => null);
            if (meta?.primaryTuning) {
                details.tuning = meta.primaryTuning;
                if (meta.stringCount) details.stringCount = meta.stringCount;
            }
            if (unzip && hasAudioAsset(new Uint8Array(await file.arrayBuffer()), unzip)) details.hasEmbeddedAudio = true;
            if (Object.keys(details).length) out.push({ sha256: score.sha256, details });
        }
    } catch (err) { console.warn('Could not read the scores of the pack for their details:', err); }
    return out;
}
