// bulkMapTool.js
// Bulk audio mapping, a page in Tools: lists Guitar Pro tabs in the library that have full band audio and no mapping
// yet (neither their own nor borrowed from the default tab), and maps them one after another with autoMap.

import { folderLibrarySongs } from '../folderLibrarySongs.js';
import { getFolderLibrary, fileForPath } from '../folderLibraryPath.js';
import { pathPlayerKey, pathWritesDone, mediaOfRecording } from '../folderLibraryPlayer.js';
import { autoMap } from '../audioSync/autoMap.js';
import { loadRecord } from '../audioSync/syncStore.js';
import { uncheckedMap } from '../audioSync/mapDoubts.js';
import { startBackgroundTask } from '../utils/backgroundTask.js';
import { unmappedTabsForSong, createMapRun, isGpScore } from './mapQueue.js';
import { readEmbeddedSyncCache, checkEmbeddedSyncTabs } from '../storage/embeddedAudioCache.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const byText = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
const baseName = (p) => String(p || '').slice(String(p || '').lastIndexOf('/') + 1);

let artist = ''; // '' is every artist
const excluded = new Set(); // entry ids deselected by the user
const toCheck = new Map(); // entry id -> { entry, songKey, media } of a borderline result, listed until kept or discarded
let listedCount = null;
const listeners = new Set();
let run = null; // outlives the page: leaving Tools does not stop it

/** Readout for the Tools row. */
export const bulkMapReadout = () => (listedCount ? plural(listedCount, 'tab', 'tabs') : '');

function publishCount(n) {
    listedCount = n;
    const el = document.querySelector('[data-read="bulkmap"]');
    if (el && el.textContent !== bulkMapReadout()) el.textContent = bulkMapReadout();
}

const canRun = () => typeof Worker !== 'undefined'
    && typeof OfflineAudioContext !== 'undefined'
    && Boolean(window.alphaTab?.importer?.ScoreLoader && window.alphaTab?.midi?.MidiFileGenerator);

const tabLabel = (tab) => tab.label || tab.folder || baseName(tab.sources?.[0]?.path).replace(/\.[^.]+$/, '') || 'Score';

async function scanUnmappedTabs() {
    const songs = (await folderLibrarySongs().catch(() => null)) ?? [];
    const lib = getFolderLibrary();
    const checked = readEmbeddedSyncCache();
    const out = [];
    const unchecked = [];
    for (const song of songs) {
        const view = lib.getSong(song.id);
        const { rec, tabs } = unmappedTabsForSong(view, checked);
        if (!rec || !tabs.length) continue;
        const gpCount = (view.scores || []).filter(isGpScore).length;
        for (const tab of tabs) {
            // Only a `.gp` file can hold its own audio
            if (tab.format === 'gp' && !(tab.sha256 in checked)) unchecked.push({ path: song.id, tab: tab.sha256 });
            out.push({
                id: `${song.id}|${tab.sha256}`,
                song,
                tab,
                tabName: tabLabel(tab),
                multiTab: gpCount > 1,
                rec,
            });
        }
    }
    out.sort((a, b) => byText(a.song.artist, b.song.artist)
        || byText(a.song.album, b.song.album)
        || ((a.song.trackNumber || 1e6) - (b.song.trackNumber || 1e6))
        || byText(a.song.title, b.song.title)
        || byText(a.tabName, b.tabName));
    return { entries: out, unchecked };
}

/**
 * Guitar Pro tabs in the library that have full band audio and no mapping yet, in artist, album, track and tab order.
 */
export async function listUnmappedTabs() {
    return (await scanUnmappedTabs()).entries;
}

export async function refreshBulkMapCount() {
    const { entries, unchecked } = await scanUnmappedTabs();
    publishCount(entries.length);
    if (!unchecked.length) return;
    if (await checkEmbeddedSyncTabs(unchecked)) publishCount((await scanUnmappedTabs()).entries.length);
}

async function mapEntry(entry, { signal, onProgress }) {
    const view = getFolderLibrary().getSong(entry.song.id);
    const media = mediaOfRecording(entry.song.id, entry.rec, view).find((m) => m.kind === 'local');
    if (!media) throw new Error('Full band audio is not on this device.');
    const file = await fileForPath(entry.song.id, entry.tab.sha256);
    if (!file) throw new Error('The tab file could not be read.');
    const scoreBytes = new Uint8Array(await file.arrayBuffer());
    const songKey = pathPlayerKey({
        librarySongId: entry.song.id,
        tabId: entry.tab.sha256,
        artist: entry.song.artist,
        title: entry.song.title,
    });
    if (!songKey) throw new Error('This song is not in the library.');
    const result = await autoMap(songKey, media, { scoreBytes, signal, onProgress });
    await pathWritesDone(songKey);
    if (result.unchecked) toCheck.set(entry.id, { entry, songKey, media });
    else toCheck.delete(entry.id);
    return result;
}

const needsCheck = ({ songKey, media }) => Boolean(uncheckedMap(songKey, media, loadRecord(songKey, media)?.points));

/** Opens a tab that would not map, to see what is wrong with it. Back returns here and the run keeps its results. */
async function openForReview(entry) {
    if (!entry) return;
    const { openLibraryTab } = await import('../libraryModal.js');
    await openLibraryTab(entry.song.id, entry.tab.sha256);
}

function startRun(entries) {
    if (!run?.running) run = createMapRun({ mapOne: mapEntry, onChange: () => { for (const fn of listeners) fn(); } });
    const mine = run;
    if (mine.running) { mine.add(entries); return; }
    let task = null;
    const follow = () => {
        const item = mine.items.get(mine.current);
        if (!item) return;
        const settled = mine.count('done') + mine.count('failed');
        const active = item.state === 'mapping';
        const fraction = active ? (item.progress || 0) / 100 : 0;
        const percent = mine.total ? Math.round(((settled + fraction) / mine.total) * 100) : 0;
        const index = Math.min(mine.total, settled + (active ? 1 : 0));
        task?.update({ detail: `Mapping · ${index} of ${mine.total}`, percent, indeterminate: false });
    };
    listeners.add(follow);
    task = startBackgroundTask({ kind: 'sync', title: 'Mapping tabs', detail: plural(entries.length, 'tab', 'tabs'), indeterminate: false, onCancel: () => mine.stop() });
    mine.add(entries).then(() => {
        listeners.delete(follow);
        const done = mine.count('done');
        task.end('done', `${plural(done, 'tab', 'tabs')} mapped`);
        if (done) window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    });
}

export function renderBulkMapTool(container) {
    let alive = true;
    let entries = null; // null while reading
    const root = document.createElement('div');
    root.className = 'be-root';
    container.appendChild(root);

    function rowHtml(entry) {
        const item = run?.items.get(entry.id);
        const active = item?.state === 'mapping' || item?.state === 'queued';
        const check = toCheck.has(entry.id);
        const done = item?.state === 'done' || check;
        const running = Boolean(run?.running);
        const pos = item?.state === 'queued' ? (run.queuePosition?.(entry.id) ?? -1) : -1;
        const status = item?.state === 'mapping' ? `Mapping ${item.progress}%`
            : item?.state === 'queued' ? (pos === 1 ? 'Queued · next' : pos > 1 ? `Queued · ${pos} in line` : 'Queued')
            : check ? 'Mapped, check it'
            : done ? 'Mapped'
            : item?.state === 'failed' ? item.message : '';
        const sub = [
            entry.song.artist,
            entry.song.album || '',
            entry.multiTab ? entry.tabName : '',
            status && !active ? status : '',
        ].filter(Boolean).join(' · ');
        return `
          <div class="missingtabs-row" role="listitem">
            <input type="checkbox" class="form-check-input imp-check" data-act="include" data-entry-id="${esc(entry.id)}" aria-label="Include ${esc(entry.song.artist)} – ${esc(entry.song.title)}" ${!excluded.has(entry.id) ? 'checked' : ''} ${running || active || done ? 'disabled' : ''}>
            <div class="missingtabs-info">
              <span class="missingtabs-title">${esc(entry.song.title)}</span>
              <span class="missingtabs-sub" title="${esc(status)}">${esc(sub)}</span>
            </div>
            <div class="missingtabs-meta">
              ${active ? `<span class="missingtabs-state" title="${esc(status)}">${esc(status)}</span>`
                : done && !check ? ''
                : check || item?.state === 'failed' ? `<button type="button" class="btn btn-sm btn-theme-outline" data-act="review" data-entry-id="${esc(entry.id)}" aria-label="Review ${esc(entry.song.artist)} – ${esc(entry.song.title)}">Review</button>`
                : `<button type="button" class="btn btn-sm btn-theme-outline" data-act="map-one" data-entry-id="${esc(entry.id)}" aria-label="Map ${esc(entry.song.artist)} – ${esc(entry.song.title)}">Map</button>`}
            </div>
            ${item?.state === 'mapping' ? `<span class="missingtabs-bar" style="transform: scaleX(${item.progress / 100})"></span>` : ''}
          </div>`;
    }

    function render() {
        if (!alive || !root.isConnected) return;
        if (!canRun()) { root.innerHTML = '<p class="ct-sub">This device can’t map tabs automatically.</p>'; return; }
        if (!entries) { root.innerHTML = '<p class="ct-sub" role="status">Reading your library…</p>'; return; }
        const artists = [...new Set(entries.map((e) => e.song.artist))].sort(byText);
        if (artist && !artists.includes(artist)) artist = '';
        const scoped = artist ? entries.filter((e) => e.song.artist === artist) : entries;
        const remaining = scoped.filter((e) => !toCheck.has(e.id) && (!run?.items.has(e.id) || run.items.get(e.id).state === 'failed'));
        const left = remaining.filter((e) => !excluded.has(e.id));
        const running = Boolean(run?.running);
        const done = run?.count('done') || 0;
        const failed = run?.count('failed') || 0;
        const current = running ? entries.find((e) => e.id === run.current) : null;
        const settled = done + failed;
        const progress = running ? `
          <div class="fill-progress" role="status">
            <div class="fill-progress-head">
              <span>${esc(`${plural(settled, 'tab', 'tabs')} of ${run.total.toLocaleString()} done`)}</span>
              <span>${current ? esc(current.song.title) : ''}</span>
            </div>
            <div class="job-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${run.total}" aria-valuenow="${settled}"><div class="job-progress-fill" style="transform: scaleX(${run.total ? settled / run.total : 0})"></div></div>
          </div>` : '';
        const summaryText = !running && settled ? [done ? `${done.toLocaleString()} mapped` : '', failed ? `${failed.toLocaleString()} failed` : ''].filter(Boolean).join(' · ') : '';
        const action = running ? '<button type="button" class="btn btn-sm btn-theme-outline" data-act="stop">Stop</button>'
            : remaining.length ? `<button type="button" class="btn btn-sm btn-theme-primary" data-act="map-all" ${left.length ? '' : 'disabled'}>${left.length ? `Map ${plural(left.length, 'tab', 'tabs')}` : 'Map'}</button><button type="button" class="ct-text" data-act="select-all">Select all</button><button type="button" class="ct-text" data-act="select-none">Select none</button>` : '';
        const unmapped = entries.filter((e) => !toCheck.has(e.id) && run?.items.get(e.id)?.state !== 'done');
        const baseStats = unmapped.length
            ? `${plural(unmapped.length, 'tab', 'tabs')} without a mapping · ${plural(new Set(unmapped.map((e) => e.song.id)).size, 'song', 'songs')}`
            : 'No Guitar Pro tabs with full band audio are missing a mapping.';
        const stats = [baseStats, summaryText].filter(Boolean).join(' · ');
        const keepOpen = globalThis.window?.AndroidBackgroundTasks ? '' : ' Keep MajesticTab open.';
        root.innerHTML = `
          <p class="ct-sub">Automatically map Guitar Pro tabs that have full band audio and no mapping yet. Runs on this device.${keepOpen}</p>
          <div class="be-stats-row" role="status">${esc(stats)}</div>
          ${artists.length > 1 ? `
          <div class="be-filters">
            <select class="form-select form-select-sm" data-act="artist" aria-label="Artist" ${running ? 'disabled' : ''}>
              <option value="">All artists</option>
              ${artists.map((a) => `<option value="${esc(a)}" ${a === artist ? 'selected' : ''}>${esc(a)} (${entries.filter((e) => e.song.artist === a).length})</option>`).join('')}
            </select>
          </div>` : ''}
          ${progress}
          ${action ? `<div class="be-actions">${action}</div>` : ''}
          ${scoped.length ? `<div class="missingtabs-list" role="list" aria-label="Tabs without a mapping">${scoped.map(rowHtml).join('')}</div>` : ''}`;
    }

    async function load() {
        const { entries: list, unchecked } = await scanUnmappedTabs();
        if (!alive) return;
        // A tab mapped in this session stays listed as Mapped, though the library no longer counts it
        const kept = (entries || []).filter((e) => !toCheck.has(e.id) && run?.items.get(e.id)?.state === 'done' && !list.some((x) => x.id === e.id));
        // One to check stays listed across visits to the reader, until it is kept or discarded there
        for (const [id, held] of toCheck) {
            if (!needsCheck(held)) toCheck.delete(id);
            else if (!list.some((x) => x.id === id)) kept.push(held.entry);
        }
        publishCount(list.length);
        entries = [...list, ...kept];
        render();
        if (unchecked.length) checkEmbeddedSyncTabs(unchecked).then((found) => { if (found && alive) load(); });
    }

    root.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-act]');
        if (!button || !entries) return;
        const { act, entryId } = button.dataset;
        const scoped = artist ? entries.filter((x) => x.song.artist === artist) : entries;
        if (act === 'stop') run?.stop();
        else if (act === 'map-all') startRun(scoped.filter((x) => !excluded.has(x.id) && !toCheck.has(x.id) && run?.items.get(x.id)?.state !== 'done'));
        else if (act === 'map-one') startRun(entries.filter((x) => x.id === entryId));
        else if (act === 'review') openForReview(entries.find((x) => x.id === entryId));
        else if (act === 'select-all' || act === 'select-none') {
            const on = act === 'select-all';
            for (const x of scoped) {
                if (run?.items.get(x.id)?.state === 'done') continue;
                if (on) excluded.delete(x.id);
                else excluded.add(x.id);
            }
            render();
        }
    });
    root.addEventListener('change', (e) => {
        if (e.target.dataset.act === 'artist') { artist = e.target.value; render(); }
        if (e.target.dataset.act === 'include') {
            const id = e.target.dataset.entryId;
            if (e.target.checked) excluded.delete(id);
            else excluded.add(id);
            render();
        }
    });
    // While a run is going the list is held, so rows do not jump away under it
    const onData = () => { if (!run?.running) load(); };
    window.addEventListener('libraryDataChanged', onData);
    // Progress ticks come in bursts: one redraw per frame
    let frame = 0;
    const onRun = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); }); };
    listeners.add(onRun);
    load();

    return () => {
        alive = false;
        window.removeEventListener('libraryDataChanged', onData);
        listeners.delete(onRun);
        if (frame) cancelAnimationFrame(frame);
    };
}
