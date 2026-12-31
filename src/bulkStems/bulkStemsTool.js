// bulkStemsTool.js
// Bulk instrument separation, a page in Tools: lists the library songs that have full band audio (a file, or audio inside a .gp tab)
// and no stems, in artist, album and track order, and splits them one after another on this device (audioSync/stemSplit.js). Only builds that can
// split show it. What a split saves and chooses is what the reader's own Split into stems does (audioSync/splitSheet.js).

import { libraryServer } from '../libraryServer.js';
import { folderLibrarySongs } from '../folderLibrarySongs.js';
import { getFolderLibrary, fileForPath } from '../folderLibraryPath.js';
import { readEmbeddedAudioCache, checkEmbeddedTabs } from '../storage/embeddedAudioCache.js';
import { pathPlayerKey, pathAudioId, pathWritesDone, keyStorage } from '../folderLibraryPlayer.js';
import { splitRecording, splitStatus, useCpuOnly, setCpuOnly, lowMemoryWarning } from '../audioSync/stemSplit.js';
import { chooseModel } from '../audioSync/chooseModel.js';
import { slotFileKey, slotSourceKey } from '../audioSync/slotKeys.js';
import { getEmbeddedSyncPoints } from '../audioSync/realAudioController.js';
import { saveRecord } from '../audioSync/syncStore.js';
import { startBackgroundTask } from '../utils/backgroundTask.js';
import { isWebRemote } from '../libraryHere.js';
import { createRemoteRun } from './remoteSplit.js';
import { unsplitRecording, embeddedTabs, createStemRun } from './stemQueue.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const byText = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

const REMOTE_POLL_MS = 1500;
const PHASES = { read: 'Reading', model: 'Downloading the model', prepare: 'Getting ready', split: 'Separating', encode: 'Saving', save: 'Adding' };
let artist = ''; // '' is every artist
const excluded = new Set(); // song ids deselected by the user
let listedCount = null;
const listeners = new Set();
let run = null; // outlives the page: leaving Tools does not stop it

/** Readout for the Tools row. */
export const bulkStemsReadout = () => (listedCount ? plural(listedCount, 'song', 'songs') : '');

function publishCount(n) {
    listedCount = n;
    const el = document.querySelector('[data-read="bulkstems"]');
    if (el && el.textContent !== bulkStemsReadout()) el.textContent = bulkStemsReadout();
}

/**
 * Songs with full band audio and no stems, each with what a split reads: a recording (`mix`) or a tab holding audio
 * (`embeddedTab`). `unchecked` lists the tabs still to be read before the answer is complete.
 */
export async function listUnsplitSongs() {
    const songs = (await folderLibrarySongs().catch(() => null)) ?? [];
    const lib = getFolderLibrary();
    const checked = readEmbeddedAudioCache();
    const out = [];
    const unchecked = [];
    for (const song of songs) {
        const view = lib.getSong(song.id);
        const mix = unsplitRecording(view);
        if (mix) { out.push({ ...song, mix }); continue; }
        const tabs = embeddedTabs(view);
        const embeddedTab = tabs.find((tab) => checked[tab] === 1);
        if (embeddedTab) out.push({ ...song, embeddedTab });
        else unchecked.push(...tabs.filter((tab) => !(tab in checked)).map((tab) => ({ path: song.id, tab })));
    }
    out.sort((a, b) => byText(a.artist, b.artist) || byText(a.album, b.album)
        || ((a.trackNumber || 1e6) - (b.trackNumber || 1e6)) || byText(a.title, b.title));
    return { songs: out, unchecked };
}

export async function refreshBulkStemsCount() {
    const { songs, unchecked } = await listUnsplitSongs();
    publishCount(songs.length);
    if (!unchecked.length) return;
    await checkEmbeddedTabs(unchecked);
    publishCount((await listUnsplitSongs()).songs.length);
}

/** The audio inside a song's `.gp` tab as a recording to split, with the file's own sync points. */
export async function embeddedRecording(song, songKey) {
    const file = await fileForPath(song.id, song.embeddedTab);
    if (!file) throw new Error('The tab file could not be read');
    const score = window.alphaTab.importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await file.arrayBuffer()), new window.alphaTab.Settings());
    const raw = score?.backingTrack?.rawAudioFile;
    if (!raw?.byteLength) throw new Error('This tab file has no audio');
    return {
        embedded: true,
        id: `embedded:${songKey}`,
        name: `${song.title}.gp`,
        data: { arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) },
        points: getEmbeddedSyncPoints(score),
    };
}

/** Splits one song's recording, then makes the stems its Full band and Backing, as a split from the reader does. */
async function splitSong(song, { signal, onProgress }) {
    const songKey = pathPlayerKey({ librarySongId: song.id, tabId: song.embeddedTab || song.defaultTabId, artist: song.artist, title: song.title });
    if (!songKey) throw new Error('This song is not in the library');
    const mix = song.mix
        ? { id: pathAudioId(song.id, song.mix.id), name: baseName(song.mix.sources.find((s) => s.type === 'file' && s.path).path) }
        : await embeddedRecording(song, songKey);
    const done = await splitRecording(songKey, mix, { cpu: useCpuOnly(), signal, onProgress });
    await finishSplit(songKey, mix, done);
}

/** After a split's parts are saved (`done` from stemSplit.js): their mappings and what the song plays. */
export async function finishSplit(songKey, mix, done) {
    // The Guitar Pro file's own points go with the stems themselves
    if (mix.points?.length) saveRecord(songKey, { kind: 'local', audioId: done.lead.id, name: done.lead.name, durationMs: done.lead.durationMs ?? null, fingerprint: done.lead.fingerprint }, mix.points);
    for (const slot of ['original', 'backing']) {
        keyStorage.setItem(slotSourceKey(songKey, slot), 'local');
        keyStorage.setItem(slotFileKey(songKey, slot), done.lead.id);
    }
    await pathWritesDone(songKey);
}

function startRun(songs) {
    if (isWebRemote()) { remoteRun().add(songs); return; }
    if (!run?.running) run = createStemRun({ splitOne: splitSong, onChange: () => { for (const fn of listeners) fn(); } });
    const mine = run;
    if (mine.running) { mine.add(songs); return; }
    let task = null;
    const follow = () => {
        const item = mine.items.get(mine.current);
        if (!item) return;
        const settled = mine.count('done') + mine.count('failed');
        const active = item.state === 'splitting';
        const fraction = active ? (item.overall || 0) / 100 : 0;
        const percent = mine.total ? Math.round(((settled + fraction) / mine.total) * 100) : 0;
        const index = Math.min(mine.total, settled + (active ? 1 : 0));
        task?.update({ detail: `${PHASES[item.phase] || 'Working'} · ${index} of ${mine.total}`, percent, indeterminate: false });
    };
    listeners.add(follow);
    task = startBackgroundTask({ kind: 'split', title: 'Separating instruments', detail: plural(songs.length, 'song', 'songs'), indeterminate: false, onCancel: () => mine.stop() });
    mine.add(songs).then(() => {
        listeners.delete(follow);
        const done = mine.count('done');
        task.end(mine.error ? 'error' : 'done', mine.error || `${plural(done, 'song', 'songs')} split into stems`);
        if (done) window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    });
}

// Over web access the computer splits, its audio being there already: the run here only mirrors the computer's
// A server container splits too, but only what the browser names, and the browser adds the result (serverSplit.js)
const serverJobs = async (songs) => ((await window.__MT_REMOTE__.can()).split === 'server' ? (await import('./serverSplit.js')).serverJobs(songs) : null);
const remoteRun = () => (run ||= createRemoteRun({ remote: window.__MT_REMOTE__, jobs: serverJobs, onChange: () => { for (const fn of listeners) fn(); } }));

/** What this page can split with: this device's separator, or over web access the computer's while it allows changes. */
export async function canSplit() {
    if (!isWebRemote()) return libraryServer()?.readOnly ? null : splitStatus({ fresh: true });
    if (!await window.__MT_REMOTE__.allowsChanges()) return null;
    return (await window.__MT_REMOTE__.splitState())?.info ?? null;
}

/** For browsers on web access (webHost.js): this computer's separator and the run that is going. */
export async function splitHostState() {
    return {
        info: await splitStatus().catch(() => null),
        run: run && {
            running: run.running, current: run.current, total: run.total, error: run.error,
            items: [...run.items].map(([id, item]) => [id, { ...item, position: run.queuePosition(id) }]),
        },
    };
}

export const onSplitRunChange = (fn) => { listeners.add(fn); };

/** A browser's request: `{ songs: [{ id, embeddedTab }] }` to split, or `{ stop: true }`. */
export async function splitHostRequest(ask) {
    if (ask?.stop) { run?.stop(); return; }
    const songs = (await folderLibrarySongs().catch(() => null)) ?? [];
    const lib = getFolderLibrary();
    const wanted = [];
    for (const { id, embeddedTab } of ask?.songs ?? []) {
        const song = songs.find((s) => s.id === id);
        if (!song) continue;
        // Read here again: only what this library says can be split is split
        const view = lib.getSong(id);
        const mix = unsplitRecording(view);
        if (mix) wanted.push({ ...song, mix });
        else if (embeddedTabs(view).includes(embeddedTab)) wanted.push({ ...song, embeddedTab });
    }
    if (wanted.length) startRun(wanted);
}

export function renderBulkStemsTool(container) {
    const remote = isWebRemote();
    if (remote) remoteRun();
    let alive = true;
    let songs = null; // null while reading
    let looking = false; // tabs are being read for audio of their own
    let info; // splitStatus(): undefined while asking, null where this build cannot split
    const root = document.createElement('div');
    root.className = 'be-root';
    container.appendChild(root);

    function rowHtml(song) {
        const item = run?.items.get(song.id);
        const active = item?.state === 'splitting' || item?.state === 'queued';
        const done = item?.state === 'done' || item?.state === 'ready';
        const running = Boolean(run?.running);
        const pos = item?.state === 'queued' ? (run.queuePosition?.(song.id) ?? -1) : -1;
        const status = item?.state === 'splitting' ? `${PHASES[item.phase] || 'Working'} ${item.overall}%`
            : item?.state === 'queued' ? (pos === 1 ? 'Queued · next' : pos > 1 ? `Queued · ${pos} in line` : 'Queued')
            : item?.state === 'ready' ? 'Waiting to be added'
            : done ? 'Added'
            : item?.state === 'failed' ? item.message : '';
        return `
          <div class="missingtabs-row" role="listitem">
            <input type="checkbox" class="form-check-input imp-check" data-act="include" data-song-id="${esc(song.id)}" aria-label="Include ${esc(song.artist)} – ${esc(song.title)}" ${!excluded.has(song.id) ? 'checked' : ''} ${running || active || done ? 'disabled' : ''}>
            <div class="missingtabs-info">
              <span class="missingtabs-title">${esc(song.title)}</span>
              <span class="missingtabs-sub" title="${esc(status)}">${esc(song.artist)}${song.album ? ` · ${esc(song.album)}` : ''}${status && !active ? ` · ${esc(status)}` : ''}</span>
            </div>
            <div class="missingtabs-meta">
              ${active ? `<span class="missingtabs-state" title="${esc(status)}">${esc(status)}</span>`
                : done ? ''
                : `<button type="button" class="btn btn-sm btn-theme-outline" data-act="split-song" data-song-id="${esc(song.id)}" aria-label="Split ${esc(song.artist)} – ${esc(song.title)}">Split</button>`}
            </div>
            ${item?.state === 'splitting' ? `<span class="missingtabs-bar" style="transform: scaleX(${item.overall / 100})"></span>` : ''}
          </div>`;
    }

    function render() {
        if (!alive || !root.isConnected) return;
        if (info === null) { root.innerHTML = '<p class="ct-sub">This device can’t split recordings into stems.</p>'; return; }
        if (!songs || !info) { root.innerHTML = '<p class="ct-sub" role="status">Reading your library…</p>'; return; }
        const artists = [...new Set(songs.map((s) => s.artist))].sort(byText);
        if (artist && !artists.includes(artist)) artist = '';
        const scoped = artist ? songs.filter((s) => s.artist === artist) : songs;
        const remaining = scoped.filter((s) => !run?.items.has(s.id) || run.items.get(s.id).state === 'failed');
        const left = remaining.filter((s) => !excluded.has(s.id));
        const running = Boolean(run?.running);
        const done = (run?.count('done') || 0) + (run?.count('ready') || 0);   // ready: split on a server, not added yet
        const failed = run?.count('failed') || 0;
        const card = info.graphics === 'card';
        const quick = card || info.graphics === 'apple';
        const needs = [
            `Runs on ${info.server ? 'the server' : remote ? 'your computer' : 'this device'}, ${quick ? 'about a minute' : 'a few minutes'} a song.`,
            lowMemoryWarning(info, { remote }),
            info.modelInstalled || done ? '' : `The first split downloads a ${Math.round(info.modelBytes / 1e6)} MB model.`,
            info.graphics === 'phone' || globalThis.window?.AndroidBackgroundTasks ? '' : info.server ? 'A browser adds the stems when they are ready.' : remote ? 'Keep MajesticTab open on the computer.' : 'Keep MajesticTab open.',
        ].filter(Boolean).join(' ');
        const current = running ? songs.find((s) => s.id === run.current) : null;
        const settled = done + failed;
        const progress = running ? `
          <div class="fill-progress" role="status">
            <div class="fill-progress-head">
              <span>${esc(`${plural(settled, 'song', 'songs')} of ${run.total.toLocaleString()} done`)}</span>
              <span>${current ? esc(current.title) : ''}</span>
            </div>
            <div class="job-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${run.total}" aria-valuenow="${settled}"><div class="job-progress-fill" style="transform: scaleX(${run.total ? settled / run.total : 0})"></div></div>
          </div>` : '';
        const summaryText = !running && settled ? [done ? `${done.toLocaleString()} added` : '', failed ? `${failed.toLocaleString()} failed` : ''].filter(Boolean).join(' · ') : '';
        const action = running ? '<button type="button" class="btn btn-sm btn-theme-outline" data-act="stop">Stop</button>'
            : remaining.length ? `<button type="button" class="btn btn-sm btn-theme-primary" data-act="split-all" ${left.length ? '' : 'disabled'}>${left.length ? `Split ${plural(left.length, 'song', 'songs')}` : 'Split'}</button><button type="button" class="ct-text" data-act="select-all">Select all</button><button type="button" class="ct-text" data-act="select-none">Select none</button>` : '';
        const unsplit = songs.filter((s) => run?.items.get(s.id)?.state !== 'done');
        const baseStats = unsplit.length ? `${plural(unsplit.length, 'song', 'songs')} with audio and no stems · ${plural(new Set(unsplit.map((s) => s.artist)).size, 'artist', 'artists')}`
            : looking ? '' : 'No song has audio that still needs stems.';
        const stats = [baseStats, summaryText].filter(Boolean).join(' · ');
        const showArtist = artists.length > 1;
        const showGpu = !remote && card && songs.length;
        // Only where the file dialog is on the machine that splits
        const showChoose = !remote && !info.server && !info.modelInstalled && !running && songs.length;
        root.innerHTML = `
          <p class="ct-sub">Make guitar, bass, drums, keys and vocal stems from each song’s full band audio, from an audio file or from inside its Guitar Pro tab. ${esc(needs)}</p>
          ${stats ? `<div class="be-stats-row" role="status">${esc(stats)}</div>` : ''}
          ${looking ? '<p class="ct-sub" role="status">Checking Guitar Pro files for audio…</p>' : ''}
          ${showArtist || showGpu ? `
          <div class="be-filters">
            ${showArtist ? `
            <select class="form-select form-select-sm" data-act="artist" aria-label="Artist" ${running ? 'disabled' : ''}>
              <option value="">All artists</option>
              ${artists.map((a) => `<option value="${esc(a)}" ${a === artist ? 'selected' : ''}>${esc(a)} (${songs.filter((s) => s.artist === a).length})</option>`).join('')}
            </select>` : ''}
            ${showGpu ? `
            <label class="be-option">
              <input type="checkbox" class="form-check-input" data-act="gpu" ${useCpuOnly() ? '' : 'checked'} ${running ? 'disabled' : ''}>
              <span class="be-option-title">Use GPU acceleration</span>
            </label>` : ''}
          </div>` : ''}
          ${progress}${run?.error ? `<p class="ct-sub fill-error" role="alert">${esc(run.error)}</p>` : ''}
          ${action || showChoose ? `<div class="be-actions">${action}${showChoose ? '<button type="button" class="ct-text" data-act="choose-model">Choose model file</button>' : ''}</div>` : ''}
          ${scoped.length ? `<div class="missingtabs-list" role="list" aria-label="Songs without stems">${scoped.map(rowHtml).join('')}</div>` : ''}`;
    }

    async function load({ check = true } = {}) {
        const { songs: list, unchecked } = await listUnsplitSongs();
        if (!alive) return;
        looking = check && unchecked.length > 0;
        if (looking) checkEmbeddedTabs(unchecked).then(() => { if (alive) load({ check: false }); });
        // A song split in this session stays listed as Added, though the library no longer counts it
        const kept = (songs || []).filter((s) => run?.items.get(s.id)?.state === 'done' && !list.some((x) => x.id === s.id));
        publishCount(list.length);
        songs = [...list, ...kept];
        render();
    }

    root.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-act]');
        if (!button || !songs) return;
        const { act, songId } = button.dataset;
        const scoped = artist ? songs.filter((s) => s.artist === artist) : songs;
        if (act === 'stop') run?.stop();
        else if (act === 'choose-model') chooseModel({ onDone: async () => { info = await splitStatus(); render(); } });
        else if (act === 'split-all') startRun(scoped.filter((s) => !excluded.has(s.id) && run?.items.get(s.id)?.state !== 'done'));
        else if (act === 'split-song') startRun(songs.filter((s) => s.id === songId));
        else if (act === 'select-all' || act === 'select-none') {
            const on = act === 'select-all';
            for (const s of scoped) {
                if (run?.items.get(s.id)?.state === 'done') continue;
                if (on) excluded.delete(s.id);
                else excluded.add(s.id);
            }
            render();
        }
    });
    root.addEventListener('change', (e) => {
        if (e.target.dataset.act === 'artist') { artist = e.target.value; render(); }
        if (e.target.dataset.act === 'gpu') setCpuOnly(!e.target.checked);
        if (e.target.dataset.act === 'include') {
            const id = e.target.dataset.songId;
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

    render();
    canSplit().catch(() => null).then((out) => { info = out; if (out) load(); else render(); });
    // Over web access: follow the computer's run, and read the library again when it has added stems
    let poll = 0;
    let added = null;
    const follow = async () => {
        const before = added;
        try { await run.sync(); } catch { /* the computer did not answer: the next one asks again */ }
        added = run.count('done');
        if (before !== null && added > before) {
            const { rescanLibrary } = await import('../phoneLibraryFolder.js');
            await rescanLibrary().catch(() => {});
            if (alive) await load();
        }
        if (alive) poll = setTimeout(follow, REMOTE_POLL_MS);
    };
    if (remote) follow();

    return () => {
        alive = false;
        clearTimeout(poll);
        listeners.delete(onRun);
        window.removeEventListener('libraryDataChanged', onData);
    };
}
