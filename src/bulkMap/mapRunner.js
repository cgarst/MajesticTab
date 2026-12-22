// mapRunner.js
// The one automatic mapping queue of the app. Bulk tab search and Bulk audio search add to it (missingTabsTool.js): a
// song is mapped after a search gives it a tab or audio, and Bulk audio search lists the tabs still not mapped.
// What can be mapped and the one-at-a-time run are in mapQueue.js. The run outlives the pages.

import { folderLibrarySongs } from '../folderLibrarySongs.js';
import { getFolderLibrary, fileForPath } from '../folderLibraryPath.js';
import { pathPlayerKey, pathWritesDone, mediaOfRecording } from '../folderLibraryPlayer.js';
import { autoMap } from '../audioSync/autoMap.js';
import { loadRecord } from '../audioSync/syncStore.js';
import { uncheckedMap } from '../audioSync/mapDoubts.js';
import { startBackgroundTask } from '../utils/backgroundTask.js';
import { unmappedTabsForSong, createMapRun, isGpScore } from './mapQueue.js';
import { readEmbeddedSyncCache, checkEmbeddedSyncTabs } from '../storage/embeddedAudioCache.js';

const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const byText = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
const baseName = (p) => String(p || '').slice(String(p || '').lastIndexOf('/') + 1);
const tabLabel = (tab) => tab.label || tab.folder || baseName(tab.sources?.[0]?.path).replace(/\.[^.]+$/, '') || 'Score';

const listeners = new Set();
const known = new Map();   // entry id -> entry, for everything queued in this session
const toCheck = new Map(); // entry id -> { songKey, media } of a borderline result, until it is kept or discarded
const batch = new Set();   // entry ids of the run going now (or the last one), for its progress
const changed = () => { for (const fn of listeners) { try { fn(); } catch { /* a closed page */ } } };
const run = createMapRun({ mapOne: mapEntry, onChange: changed });

export const canMap = () => typeof Worker !== 'undefined'
    && typeof OfflineAudioContext !== 'undefined'
    && Boolean(globalThis.window?.alphaTab?.importer?.ScoreLoader && window.alphaTab?.midi?.MidiFileGenerator);

export function onMapChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/** Tabs with full band audio and no mapping, of every song or of `songIds`. `unchecked` lists the tabs still to be read. */
async function scan(songIds = null) {
    const songs = (await folderLibrarySongs().catch(() => null)) ?? [];
    const lib = getFolderLibrary();
    const checked = readEmbeddedSyncCache();
    const entries = [];
    const unchecked = [];
    for (const song of songs) {
        if (songIds && !songIds.has(song.id)) continue;
        const view = lib.getSong(song.id);
        const { rec, tabs } = unmappedTabsForSong(view, checked);
        if (!rec || !tabs.length) continue;
        const gpCount = (view.scores || []).filter(isGpScore).length;
        for (const tab of tabs) {
            // Only a `.gp` file can hold its own audio
            if (tab.format === 'gp' && !(tab.sha256 in checked)) unchecked.push({ path: song.id, tab: tab.sha256 });
            entries.push({ id: `${song.id}|${tab.sha256}`, song, tab, tabName: tabLabel(tab), multiTab: gpCount > 1, rec });
        }
    }
    entries.sort((a, b) => byText(a.song.artist, b.song.artist)
        || byText(a.song.album, b.song.album)
        || ((a.song.trackNumber || 1e6) - (b.song.trackNumber || 1e6))
        || byText(a.song.title, b.song.title)
        || byText(a.tabName, b.tabName));
    return { entries, unchecked };
}

/** Every tab not mapped. A tab that failed and has since been mapped by hand is forgotten. */
export async function scanUnmappedTabs() {
    if (!canMap()) return { entries: [], unchecked: [] };
    const out = await scan();
    const ids = new Set(out.entries.map((e) => e.id));
    for (const [id, item] of run.items) if (item.state === 'failed' && !ids.has(id)) run.items.delete(id);
    for (const [id, held] of toCheck) if (!uncheckedMap(held.songKey, held.media, loadRecord(held.songKey, held.media)?.points)) toCheck.delete(id);
    return out;
}

async function mapEntry(entry, { signal, onProgress }) {
    const view = getFolderLibrary().getSong(entry.song.id);
    const media = mediaOfRecording(entry.song.id, entry.rec, view).find((m) => m.kind === 'local');
    if (!media) throw new Error('Full band audio is not on this device.');
    const file = await fileForPath(entry.song.id, entry.tab.sha256);
    if (!file) throw new Error('The tab file could not be read.');
    const scoreBytes = new Uint8Array(await file.arrayBuffer());
    const songKey = pathPlayerKey({ librarySongId: entry.song.id, tabId: entry.tab.sha256, artist: entry.song.artist, title: entry.song.title });
    if (!songKey) throw new Error('This song is not in the library.');
    const result = await autoMap(songKey, media, { scoreBytes, signal, onProgress });
    await pathWritesDone(songKey);
    if (result.unchecked) toCheck.set(entry.id, { songKey, media });
    else toCheck.delete(entry.id);
    return result;
}

/** Queues tabs. The run shows as a background task while it goes. */
export function mapTabs(entries) {
    if (!entries.length) return;
    const starting = !run.running;
    if (starting) batch.clear();
    for (const entry of entries) {
        known.set(entry.id, entry);
        batch.add(entry.id);
    }
    if (!starting) { run.add(entries); return; }
    let task = null;
    const inBatch = (state) => [...batch].filter((id) => run.items.get(id)?.state === state).length;
    const follow = () => {
        const item = run.items.get(run.current);
        if (!item || !task) return;
        const settled = inBatch('done') + inBatch('failed');
        const fraction = item.state === 'mapping' ? (item.progress || 0) / 100 : 0;
        const percent = batch.size ? Math.round(((settled + fraction) / batch.size) * 100) : 0;
        task.update({ detail: `Mapping · ${Math.min(batch.size, settled + 1)} of ${batch.size}`, percent, indeterminate: false });
    };
    const unfollow = onMapChange(follow);
    task = startBackgroundTask({ kind: 'sync', title: 'Mapping tabs', detail: plural(entries.length, 'tab', 'tabs'), indeterminate: false, onCancel: () => stopMapping() });
    run.add(entries).then(() => {
        unfollow();
        const done = inBatch('done');
        task.end('done', `${plural(done, 'tab', 'tabs')} mapped`);
        if (done) window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    });
}

/** Maps what these songs have that is not mapped. Called after a search adds a tab or audio. */
export async function mapSongs(songIds) {
    if (!canMap()) return;
    const only = new Set(songIds);
    let { entries, unchecked } = await scan(only);
    if (unchecked.length && await checkEmbeddedSyncTabs(unchecked)) ({ entries } = await scan(only));
    // The file is new: what an earlier run said about these tabs no longer holds
    for (const e of entries) if (['done', 'failed'].includes(run.items.get(e.id)?.state)) run.items.delete(e.id);
    mapTabs(entries);
}

export const stopMapping = () => run.stop();
export const isMapping = () => run.running;

/** `{ state: 'queued'|'mapping'|'check'|'mapped'|'failed', progress, position, message }` of a tab, or null. */
export function tabMapState(id) {
    const item = run.items.get(id);
    if (toCheck.has(id) && !['queued', 'mapping'].includes(item?.state)) return { state: 'check' };
    if (!item) return null;
    if (item.state === 'done') return { state: 'mapped' };
    return { state: item.state, progress: item.progress, position: run.queuePosition(id), message: item.message };
}

/** The same for a song: the tab being mapped, else the one waiting, else the one that needs attention. */
export function songMapState(songId) {
    const states = [...known.keys()].filter((id) => id.startsWith(`${songId}|`)).map(tabMapState).filter(Boolean);
    return ['mapping', 'queued', 'failed', 'check', 'mapped'].map((s) => states.find((x) => x.state === s)).find(Boolean) || null;
}

/** The tabs queued in this session that still need attention or are still going. */
export const openTabs = () => [...known.values()].filter((e) => ['queued', 'mapping', 'check', 'failed'].includes(tabMapState(e.id)?.state));

/** Counts for the summary line (the session) and the progress bar (the run going now). */
export function mapCounts() {
    const out = { mapped: 0, check: 0, failed: 0, running: run.running, total: batch.size, settled: 0, current: known.get(run.current) || null };
    for (const id of known.keys()) {
        const s = tabMapState(id)?.state;
        if (s && s in out) out[s]++;
        if (batch.has(id) && ['mapped', 'check', 'failed'].includes(s)) out.settled++;
    }
    return out;
}
