// bulkStemsTool.js
// Bulk instrument separation, a page in Tools: lists the library songs that have full band audio (a file, or audio inside a .gp tab)
// and no stems, in artist, album and track order, and splits them one after another on this device (audioSync/stemSplit.js). Only builds that can
// split show it. What a split saves and chooses is what the reader's own Split into stems does (audioSync/splitSheet.js).

import { folderLibrarySongs } from '../folderLibrarySongs.js';
import { getFolderLibrary, fileForPath, scoreBytesOnDevice } from '../folderLibraryPath.js';
import { pathPlayerKey, pathAudioId, pathWritesDone, keyStorage } from '../folderLibraryPlayer.js';
import { splitRecording, splitStatus, useCpuOnly, setCpuOnly } from '../audioSync/stemSplit.js';
import { slotFileKey, slotSourceKey } from '../audioSync/slotKeys.js';
import { getEmbeddedSyncPoints } from '../audioSync/realAudioController.js';
import { saveRecord } from '../audioSync/syncStore.js';
import { startBackgroundTask } from '../utils/backgroundTask.js';
import { unsplitRecording, embeddedTabs, hasAudioAsset, createStemRun } from './stemQueue.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const byText = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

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

// Which tabs hold audio, by the tab's hash (its content never changes): a cache on this device, so each file is read once
const CHECKED_KEY = 'majestictab_embedded_audio';
const readChecked = () => { try { return JSON.parse(localStorage.getItem(CHECKED_KEY)) || {}; } catch { return {}; } };

let checking = null;

/** Reads the tabs not looked at yet. One whose file is not on this device is left for later. */
function checkTabs(unchecked) {
    checking ||= (async () => {
        const checked = readChecked();
        const save = () => { try { localStorage.setItem(CHECKED_KEY, JSON.stringify(checked)); } catch { /* read again next time */ } };
        let read = 0;
        for (const { path, tab } of unchecked) {
            try {
                const bytes = await scoreBytesOnDevice(path, tab);
                if (!bytes) continue;
                checked[tab] = hasAudioAsset(bytes, window.fflate.unzipSync) ? 1 : 0;
                if (++read % 20 === 0) save();
            } catch (e) { console.warn('[Bulk stems] could not check a tab:', e); }
        }
        save();
    })().finally(() => { checking = null; });
    return checking;
}

/**
 * Songs with full band audio and no stems, each with what a split reads: a recording (`mix`) or a tab holding audio
 * (`embeddedTab`). `unchecked` lists the tabs still to be read before the answer is complete.
 */
export async function listUnsplitSongs() {
    const songs = (await folderLibrarySongs().catch(() => null)) ?? [];
    const lib = getFolderLibrary();
    const checked = readChecked();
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
    await checkTabs(unchecked);
    publishCount((await listUnsplitSongs()).songs.length);
}

/** The audio inside a song's `.gp` tab as a recording to split, with the file's own sync points. */
async function embeddedRecording(song, songKey) {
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
    // The Guitar Pro file's own points go with the stems themselves
    if (mix.points?.length) saveRecord(songKey, { kind: 'local', audioId: done.lead.id, name: done.lead.name, durationMs: done.lead.durationMs ?? null, fingerprint: done.lead.fingerprint }, mix.points);
    for (const slot of ['original', 'backing']) {
        keyStorage.setItem(slotSourceKey(songKey, slot), 'local');
        keyStorage.setItem(slotFileKey(songKey, slot), done.lead.id);
    }
    await pathWritesDone(songKey);
}

function startRun(songs) {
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

export function renderBulkStemsTool(container) {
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
        const done = item?.state === 'done';
        const running = Boolean(run?.running);
        const status = item?.state === 'splitting' ? `${PHASES[item.phase] || 'Working'} ${item.overall}%`
            : item?.state === 'queued' ? 'Waiting…'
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
        const done = run?.count('done') || 0;
        const failed = run?.count('failed') || 0;
        const card = info.graphics === 'card';
        const quick = card || info.graphics === 'apple';
        const needs = [
            `Runs on this device, ${quick ? 'about a minute' : 'a few minutes'} a song.`,
            info.modelInstalled || done ? '' : `The first split downloads a ${Math.round(info.modelBytes / 1e6)} MB model.`,
            info.graphics === 'phone' || globalThis.window?.AndroidBackgroundTasks ? '' : 'Keep MajesticTab open.',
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
        const summary = !running && settled ? `<div class="be-stats-row" role="status">${esc([done ? `${done.toLocaleString()} added` : '', failed ? `${failed.toLocaleString()} failed` : ''].filter(Boolean).join(' · '))}</div>` : '';
        const action = running ? '<button type="button" class="btn btn-sm btn-theme-outline" data-act="stop">Stop</button>'
            : remaining.length ? `<button type="button" class="btn btn-sm btn-theme-primary" data-act="split-all" ${left.length ? '' : 'disabled'}>${left.length ? `Split ${plural(left.length, 'song', 'songs')}` : 'Split'}</button><button type="button" class="ct-text" data-act="select-all">Select all</button><button type="button" class="ct-text" data-act="select-none">Select none</button>` : '';
        const unsplit = songs.filter((s) => run?.items.get(s.id)?.state !== 'done');
        const stats = unsplit.length ? `${plural(unsplit.length, 'song', 'songs')} with audio and no stems · ${plural(new Set(unsplit.map((s) => s.artist)).size, 'artist', 'artists')}`
            : looking ? '' : 'No song has audio that still needs stems.';
        root.innerHTML = `
          <p class="ct-sub">Make guitar, bass, drums, keys and vocal stems from each song’s full band audio, from an audio file or from inside its Guitar Pro tab. ${esc(needs)}</p>
          ${stats ? `<div class="be-stats-row" role="status">${esc(stats)}</div>` : ''}
          ${looking ? '<p class="ct-sub" role="status">Checking Guitar Pro files for audio…</p>' : ''}
          ${artists.length > 1 ? `
          <label class="be-option be-field">
            <span class="be-option-title">Artist</span>
            <select class="form-select form-select-sm" data-act="artist" aria-label="Artist" ${running ? 'disabled' : ''}>
              <option value="">All artists</option>
              ${artists.map((a) => `<option value="${esc(a)}" ${a === artist ? 'selected' : ''}>${esc(a)} (${songs.filter((s) => s.artist === a).length})</option>`).join('')}
            </select>
          </label>` : ''}
          ${card && songs.length ? `
          <label class="split-stems-option">
            <input type="checkbox" class="form-check-input" data-act="gpu" ${useCpuOnly() ? '' : 'checked'} ${running ? 'disabled' : ''}>
            <span>Use GPU acceleration</span>
          </label>` : ''}
          ${progress}${summary}${run?.error ? `<p class="ct-sub fill-error" role="alert">${esc(run.error)}</p>` : ''}
          ${action ? `<div class="be-actions">${action}</div>` : ''}
          ${scoped.length ? `<div class="missingtabs-list" role="list" aria-label="Songs without stems">${scoped.map(rowHtml).join('')}</div>` : ''}`;
    }

    async function load({ check = true } = {}) {
        const { songs: list, unchecked } = await listUnsplitSongs();
        if (!alive) return;
        looking = check && unchecked.length > 0;
        if (looking) checkTabs(unchecked).then(() => { if (alive) load({ check: false }); });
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
    splitStatus({ fresh: true }).then((out) => { info = out; if (out) load(); else render(); });

    return () => {
        alive = false;
        listeners.delete(onRun);
        window.removeEventListener('libraryDataChanged', onData);
    };
}
