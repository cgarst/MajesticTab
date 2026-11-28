// conversionLateEdits.js
// The cloud hand-over, step 2, on the app side: reads this device's old library (read only, nothing in it is changed) to find what differs from
// the old cloud copy the converting device converted, and carries it into the downloaded library (storage/lateEdits.js has the rules and the writes).
//   pinOldCloudHere    on the converting device: the pin of the old cloud layout it converted, for the marker
// An older marker with no pin falls back to the time cutoff (its source time).
//   collectLateEdits   the plan: songs and setlists to carry (with why), songs removed here since the last sync (listed only), and what is never carried
//   carryLateEdits     converts just those songs and setlists with the conversion's own planner over the live library and writes them create-only,
//                      merged, or as conflict copies
// Removed songs are found through the old sync's baseline for this sync location (a song it last synced that is no longer here), named from the
// old layout's library.json in the cloud when it can be read.
import { planLateEdits, planLateEditsByCloud, pinOldCloud, limitPlan, applyLateEdits } from './storage/lateEdits.js';

const asArray = (v) => (Array.isArray(v) ? v : []);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/** The app's own read-only views of the old library. */
async function defaultDeps() {
    const live = await import('./conversionLiveSource.js');
    const base = await live.defaultLiveDeps();
    const files = await import('./fileStore.js');
    const audio = await import('./audioSync/audioFileStore.js');
    const sync = await import('./audioSync/syncStore.js');
    const { localBaselines, createLocalAdapter } = await import('./packSyncLocal.js');
    const { isPackId } = await import('./mpak.js');
    return {
        live: base,
        getAllSongs: base.getAllSongs,
        getAllSetlists: base.getAllSetlists,
        storedFiles: files.getAllStoredFiles,
        listAudio: audio.listAudioFiles,
        keysOf: (song) => base.songKeys(song),
        syncTimes: (keys) => keys.flatMap((k) => { try { return sync.listOwnRecords(k).map((r) => r.updatedAt); } catch { return []; } }),
        oldBaseline: (location) => localBaselines.get(location),
        packIdOf: (song) => (isPackId(song.id) ? song.id : isPackId(song.packId) ? song.packId : null),
        // every song's old-sync fingerprint now, read only (no pack id is given to a song that has none): Map 'p:<id>' -> { id, fp }
        packItems: () => createLocalAdapter().items({ readOnly: true }),
    };
}

/** Names of songs removed on this device since its last old sync: in that sync's baseline, no longer here. Named from the cloud's old library.json. */
async function removedHere({ songs, deps, location, remote }) {
    const items = deps.oldBaseline(location)?.items || {};
    const here = new Set(songs.map((s) => deps.packIdOf(s)).filter(Boolean));
    const gone = Object.keys(items).filter((k) => k.startsWith('p:')).map((k) => k.slice(2)).filter((id) => !here.has(id));
    if (!gone.length) return [];
    let named = new Map();
    try {
        const doc = JSON.parse(new TextDecoder().decode(await remote.read('library.json')));
        named = new Map(asArray(doc.songs).map((s) => [String(s.packId || s.id), [s.artist, s.title].filter(Boolean).join(' - ')]));
    } catch { /* not readable: unnamed */ }
    return gone.map((id) => named.get(id) || 'A song with no name in the cloud');
}

/** On the converting device, for its marker: the old cloud layout as it converted it, for `location`. Reads only. */
export async function pinOldCloudHere(location, { deps = null } = {}) {
    const d = deps || await defaultDeps();
    const items = [...(await d.packItems()).values()].filter((i) => i.kind === 'pack').map((i) => ({ packId: i.id, fp: i.fp }));
    return pinOldCloud({ baseline: d.oldBaseline(location), items, setlists: await d.getAllSetlists() });
}

/** What to carry over, or { known: false } with the reason. Reads only. */
export async function collectLateEdits({ marker, location, remote, deps = null }) {
    const d = deps || await defaultDeps();
    const songs = await d.getAllSongs();
    if (marker?.oldCloud) {
        // compared with the old cloud copy the other device converted (no clocks)
        const items = await d.packItems();
        const rows = songs.map((song) => { const packId = d.packIdOf(song); const it = packId ? items.get(`p:${packId}`) : null; return { song, packId: it ? packId : null, fp: it ? it.fp : null }; });
        let deleted = [];
        try { deleted = remote ? await removedHere({ songs, deps: d, location, remote }) : []; } catch { deleted = []; }
        return planLateEditsByCloud({ pin: marker.oldCloud, songs: rows, baseline: d.oldBaseline(location), setlists: await d.getAllSetlists(), deleted });
    }
    const fileTime = new Map(asArray(await d.storedFiles()).map((f) => [f.id, num(f.savedAt) ?? num(f.lastModified)]));
    const audio = asArray(await d.listAudio());
    const facts = songs.map((song) => {
        const keys = new Set(asArray(d.keysOf(song)).map((k) => String(k).toLowerCase()));
        return {
            song,
            fileTimes: asArray(song.tabOptions).map((t) => fileTime.get(t?.fileStoreId)).filter((t) => t != null),
            audioTimes: audio.filter((a) => asArray(a.songKeys).some((k) => keys.has(String(k).toLowerCase()))).map((a) => a.savedAt),
            syncTimes: d.syncTimes([...keys]),
        };
    });
    let deleted = [];
    try { deleted = remote ? await removedHere({ songs, deps: d, location, remote }) : []; } catch { deleted = []; }
    return planLateEdits({ sourceAt: marker?.sourceAt ?? null, facts, setlists: await d.getAllSetlists(), deleted });
}

/**
 * Carries a collected plan into `store` (the downloaded library). The report keeps what was carried, why, and what was not.
 * `rule` is how the converting device stored songs (from the marker), so a carried song comes out the same way.
 */
export async function carryLateEdits({ store, late, rule = null, deviceId = null, deps = null, onProgress = () => {}, shouldStop = () => false }) {
    const report = { known: late.known, method: late.method || null, carried: late.carry, same: [], setlists: late.setlists, deleted: late.deleted, notCarried: late.notCarried, written: null };
    if (!late.known || (!late.carry.length && !late.setlists.length)) return report;
    const d = deps || await defaultDeps();
    const live = await import('./conversionLiveSource.js');
    const ids = new Set(late.carry.map((c) => c.songId));
    // the conversion's own reader over the live library, describing only the carried songs (the others are named so setlists can point at them)
    const scoped = { ...d.live, describeSong: (song, o) => (ids.has(song.id) ? d.live.describeSong(song, o) : null), getRecents: async () => [], listSoundFonts: async () => [], listClasstab: async () => [] };
    const opened = await live.openLiveLibrary(scoped, {});
    const core = await import('./storage/libraryConversion.js');
    const { plan } = await core.planConversion(opened, { deviceId, ...(rule || { packRule: 'signals', ambiguous: 'loose' }) });
    const limited = limitPlan(plan, { songIds: [...ids], setlistIds: late.setlists.map((s) => s.id) });
    const w = await applyLateEdits(store, limited, opened.source, { onProgress, shouldStop });
    report.written = { added: w.added.length, merged: w.merged.length, unchanged: w.unchanged, copies: w.copies, failed: w.failed, stopped: Boolean(w.stopped) };
    // a carried song or setlist whose files all came out the same as the downloaded ones was already there: listed as such, not as added
    const touched = new Set([...w.added, ...w.merged, ...w.copies.map((c) => c.path), ...w.failed.map((f) => f.path)]);
    const songOfPath = new Map();
    for (const x of [...limited.files.map((f) => [f.to, f.songId]), ...[...limited.songJson, ...limited.bookJson, ...limited.textFiles].map((j) => [j.path, j.songId])]) songOfPath.set(x[0], x[1]);
    const changedSongs = new Set([...touched].map((p) => songOfPath.get(p)).filter((id) => id != null));
    if (!w.stopped) {
        report.same = report.carried.filter((c) => !changedSongs.has(c.songId)).map((c) => c.name);
        report.carried = report.carried.filter((c) => changedSongs.has(c.songId));
        const { recordPath } = await import('./storage/libraryRecords.js');
        const listPath = new Map(limited.carriedSetlists.map((r) => [recordPath('setlist', r.stem), String(r.doc?.id)]));
        const changedLists = new Set([...touched].map((p) => listPath.get(p)).filter(Boolean));
        report.same.push(...report.setlists.filter((l) => !changedLists.has(l.id)).map((l) => l.name));
        report.setlists = report.setlists.filter((l) => changedLists.has(l.id));
    }
    return report;
}
