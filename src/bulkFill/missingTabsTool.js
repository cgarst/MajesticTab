// missingTabsTool.js
// Bulk tab search and Bulk audio search, two pages in Tools. Each lists every library song that has no tab (or has a tab and no audio, in Audio mode), in artist, album
// and track order, and fills them in two lanes (the search providers in Settings decide which a song can use):
//   1. Automated: providers that fetch a file themselves (a service that describes itself) are asked for every song, one
//      after another, with no dialog (fillRun.js). Matches that are not plainly the song wait for a pick afterwards.
//   2. Walkthrough: for what is left, one song at a time, a search opens in the system browser and the page waits for the
//      file: a file opened with the app, dropped, chosen or linked is added to that song (guideTarget.js).
// Native apps only. Unit tested in tests/fillRun.test.mjs.

import { folderLibrarySongs } from '../folderLibrarySongs.js';
import { getFolderLibrary } from '../folderLibraryPath.js';
import { getSources, openWebSearch, formatSearchQuery, extractSourceWebsite, isApiSource, supportsKind, newestAudioPick, defaultSourceFor } from '../webSearch.js';
import { attachTabToSong, attachAudioToSong, openTabFromUrl } from '../fileProviders.js';
import { findAudioServices, requestAudio } from '../audioSync/serviceAudio.js';
import { extractVideoId } from '../soundPlayer.js';
import { providerOf } from '../urlImport/providerApi.js';
import { showToast } from '../utils/toast.js';
import { createFillRun } from './fillRun.js';

// How many songs are asked for at once: the services download and convert audio, so one at a time
const FETCH_AT_ONCE = 1;
import { fetchTabForSong, fetchAudioForSong } from './fetchForSong.js';
import { tabSeconds } from './tabLength.js';
import { setGuideTarget } from './guideTarget.js';
import { clearPendingSearch } from '../searchHandback.js';
import { linkedVideoId, watchAddress, copyLinkedVideoMap } from './linkedVideo.js';
import { loadFillState, saveFillState, snapshotOf, reconcileRestoredItems, clearStaleAdded } from './fillStore.js';
import { readEmbeddedAudioCache, checkEmbeddedTabs, checkEmbeddedSyncTabs } from '../storage/embeddedAudioCache.js';
import { canMap, scanUnmappedTabs, mapTabs, mapSongs, stopMapping, isMapping, onMapChange, tabMapState, songMapState, openTabs, mapCounts } from '../bulkMap/mapRunner.js';
import { openFileInput } from '../utils/iosPick.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const hasTab = (s) => Array.isArray(s.tabOptions) && s.tabOptions.length > 0;
const hasAudio = (s, lib, checked = readEmbeddedAudioCache()) => {
    const v = lib?.getSong(s.id);
    return Boolean(
        v?.recordings?.some((r) => r.stems || r.sources?.some((src) => src.type === 'file' || src.type === 'embedded'))
        || v?.scores?.some((sc) => sc.meta?.hasEmbeddedAudio || (sc.format === 'gp' && sc.sha256 && checked[sc.sha256] === 1))
    );
};
function uncheckedGpTabs(songs, lib = getFolderLibrary(), checked = readEmbeddedAudioCache()) {
    const out = [];
    for (const s of songs) {
        const v = lib?.getSong(s.id);
        for (const sc of v?.scores || []) {
            if (sc.format === 'gp' && sc.sha256 && !sc.meta?.hasEmbeddedAudio && !(sc.sha256 in checked)) {
                out.push({ path: s.id, tab: sc.sha256 });
            }
        }
    }
    return out;
}
const songVideo = (song) => linkedVideoId(getFolderLibrary()?.getSong(song.id));
const fetchAudio = (song, source, options) => fetchAudioForSong(song, source, { ...options, videoId: songVideo(song), lengths: () => tabSeconds(song) });
/** Adds the audio to the song; audio that came from the song's own video takes the video's sync points. */
async function attachAudio(file, song, options) {
    const added = await attachAudioToSong(file, song, options);
    if (added) await copyLinkedVideoMap(getFolderLibrary(), song.id, file.sourceUrl).catch((e) => console.warn('Could not copy the video’s sync points:', e));
    if (added) autoMapSong(song.id);
    return added;
}
async function attachTab(file, song, options) {
    const added = await attachTabToSong(file, song, options);
    if (added) autoMapSong(song.id);
    return added;
}
/** Queues a song for mapping, unless the search that fetched its file is being stopped. */
function autoMapSong(songId) {
    if (Object.values(modeStates).some((st) => st.fill?.run.run.stopping)) return;
    mapSongs([songId]).catch((e) => console.warn('Could not start mapping:', e));
}
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const byText = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });

const MODES = {
    tabs: {
        label: 'Tabs',
        noun: 'tab',
        nounPlural: 'tabs',
        allHave: 'Every song in your library has a tab.',
        missingOf: 'without a tab',
        emptyScope: 'No songs without tabs here.',
        listAria: 'Songs without tabs',
        guideWait: 'Waiting for the tab. Download it in your browser, then open the file with MajesticTab, drop it here, or choose it.',
        guideEndNone: 'No tabs were added.',
        guideLinkPlaceholder: 'Address of the tab file',
        fileAccept: '.gp,.gp3,.gp4,.gp5,.gpx,.pdf,.txt,.mpak',
        exportFile: 'missing-tabs.json',
        describeApi: (names) => `Search asks ${names} for a tab of each song, one after another, and adds what it finds. Songs it cannot find are left for a search in your web browser.`,
        describeApiOption: (names) => `Search opens your web browser, one song at a time. To fetch a song's tab without the browser, use the arrow beside its Search button and choose ${names}.`,
        describePage: 'Searches in your browser, one song at a time.'
    },
    audio: {
        label: 'Audio',
        noun: 'audio file',
        nounPlural: 'audio files',
        allHave: 'Every song with a tab has audio.',
        missingOf: 'without audio',
        emptyScope: 'No songs without audio here.',
        listAria: 'Songs without audio',
        guideWait: 'Waiting for the audio. Download it in your browser, then open the file with MajesticTab, drop it here, or choose it.',
        guideEndNone: 'No audio files were added.',
        guideLinkPlaceholder: 'Address of the audio file',
        fileAccept: 'audio/*,.mp3,.m4a,.mp4,.aac,.ogg,.opus,.flac,.wav,.webm',
        exportFile: 'missing-audio.json',
        describeApi: (names) => `Search asks ${names} for audio of each song, one after another, and adds what it finds. Audio it adds is then mapped to the tab. Songs it cannot find are left for a search in your web browser.`,
        describeApiOption: (names) => `Search opens your web browser, one song at a time. To fetch a song's audio without the browser, use the arrow beside its Search button and choose ${names}.`,
        describePage: 'Searches in your browser, one song at a time. Audio added here is then mapped to the tab.'
    }
};

const newGuide = () => ({ songs: null, index: 0, waiting: false, sourceId: '', linking: false, skipped: new Set(), added: 0 });
const newModeState = () => ({ fill: null, notFound: new Set(), excluded: new Set(), restoreTried: false, count: null, saveTimer: null, guide: newGuide() });

let activeMode = 'tabs'; // 'tabs' | 'audio'
const modeStates = { tabs: newModeState(), audio: newModeState() };

/** Writes the run to the cache file soon after it changes (one write for a burst of changes). */
function scheduleSave(mode) {
    const st = modeStates[mode];
    if (st.saveTimer) return;
    st.saveTimer = setTimeout(() => {
        st.saveTimer = null;
        saveFillState(snapshotOf({ songIds: st.fill?.songIds || [], items: st.fill?.run.items || new Map(), notFound: st.notFound }), globalThis.caches, mode);
    }, 600);
}

// Each page's own filters: artist '' is every artist; only { label, ids } is an artist's or album's Bulk search
const newView = () => ({ artist: '', only: null, includeCustom: false });
const views = { tabs: newView(), audio: newView() };
const mapExcluded = new Set(); // tabs deselected in the Not mapped list
let unmappedCount = 0;
const listeners = new Set();
const notify = (mode = activeMode) => {
    scheduleSave(mode);
    for (const fn of listeners) { try { fn(mode); } catch { /* a closed page */ } }
};

export function serializeMissingSongs(songs) {
    return (songs || []).map((s) => ({
        songId: s.id,
        title: s.title || '',
        artist: s.artist || '',
        album: s.album || '',
        year: s.year || '',
        trackNumber: s.trackNumber || null,
        recordingMbid: s.recordingMbid || '',
        artistMbid: s.artistMbid || '',
        albumMbid: s.albumMbid || ''
    }));
}

/** Search providers split by what they do: those that fetch a file (API) and those that open a web page. */
export async function splitSources(sources = getSources()) {
    const api = [];
    const page = [];
    for (const source of sources) if (supportsKind(source, 'tab')) (isApiSource(source) ? api : page).push(source);
    return { api, page };
}

/** Search providers split for Audio mode: services with an audio endpoint vs web page providers. */
export async function splitAudioSources(sources = getSources()) {
    const api = await findAudioServices(sources);
    // Websites that take audio searches, the default one first
    const first = defaultSourceFor('audio')?.id;
    const page = sources.filter((s) => !isApiSource(s) && supportsKind(s, 'audio')).sort((a, b) => (b.id === first) - (a.id === first));
    return { api, page };
}

/**
 * The provider Search asks by itself, as a list for the run: the first that fetches, which is the default when the
 * default fetches. No other is asked after it; the menu beside Search reaches them.
 */
const searchSources = (lanes) => lanes.api.slice(0, 1);

/** Settings, at the list of search providers. Loaded on use: both modules reach back to this one. */
async function openProviderSettings() {
    const { openSettingsSectionOnNextMount } = await import('../utils/settingsPage.js');
    const { goLibraryTab } = await import('../libraryModal.js');
    openSettingsSectionOnNextMount('websearch');
    await goLibraryTab('settings');
}

/** Readouts for the Tools rows: how many songs have no tab or audio (known once the page, or the list, has been read). */
export function missingTabsReadout() {
    const n = modeStates.tabs.count;
    return n ? plural(n, 'song', 'songs') : '';
}

export function missingAudioReadout() {
    const n = modeStates.audio.count;
    return [n ? plural(n, 'song', 'songs') : '', unmappedCount ? `${unmappedCount.toLocaleString()} not mapped` : ''].filter(Boolean).join(' · ');
}

function publishReadouts() {
    for (const [key, text] of [['missingtabs', missingTabsReadout()], ['missingaudio', missingAudioReadout()]]) {
        const el = globalThis.document?.querySelector(`[data-read="${key}"]`);
        if (el && el.textContent !== text) el.textContent = text;
    }
}

const librarySongs = async () => (await folderLibrarySongs()) ?? [];

/** The next time the page is drawn it lists only these songs: the Bulk search of an artist or an album. `label` names them. */
export function showMissingTabsOf(label, songIds, { mode = 'tabs' } = {}) {
    const view = views[mode === 'audio' ? 'audio' : 'tabs'];
    view.artist = '';
    view.only = { label, ids: new Set(songIds) };
    for (const st of Object.values(modeStates)) {
        st.guide.songs = null;
        st.guide.waiting = false;
    }
}

function sortSongs(list) {
    return list.sort((a, b) => byText(a.artist, b.artist) || byText(a.album, b.album)
        || ((a.trackNumber || 1e6) - (b.trackNumber || 1e6)) || byText(a.title, b.title));
}

/** Songs with no tab and a title and artist to search for, in the order the walk takes them. */
export async function listMissingTabSongs({ songs, includeCustom = true } = {}) {
    const list = songs ?? await librarySongs().catch(() => []);
    return sortSongs(list.filter((s) => s && (includeCustom || !s.isCustom) && !hasTab(s) && s.title && s.artist));
}

/** Songs with a tab, no local audio file/stems, and a title and artist to search for, in the order the walk takes them. */
export async function listMissingAudioSongs({ songs, lib, checked, includeCustom = true } = {}) {
    const list = songs ?? await librarySongs().catch(() => []);
    const folderLib = lib !== undefined ? lib : getFolderLibrary();
    const cache = checked ?? readEmbeddedAudioCache();
    return sortSongs(list.filter((s) => s && (includeCustom || !s.isCustom) && hasTab(s) && !hasAudio(s, folderLib, cache) && s.title && s.artist));
}

const listMissingSongs = (mode, opts) => (mode === 'audio' ? listMissingAudioSongs(opts) : listMissingTabSongs(opts));

/** Read the counts for the Tools rows without opening a page. */
export async function refreshMissingTabsCount() {
    publishCount((await listMissingTabSongs({ includeCustom: views.tabs.includeCustom })).length, 'tabs');
    const list = await listMissingAudioSongs({ includeCustom: views.audio.includeCustom });
    publishCount(list.length, 'audio');
    const unchecked = uncheckedGpTabs(list);
    if (unchecked.length && await checkEmbeddedTabs(unchecked)) {
        publishCount((await listMissingAudioSongs({ includeCustom: views.audio.includeCustom })).length, 'audio');
    }
    await readUnmapped();
}

/** The tabs with audio and no mapping, counted for the Bulk audio search row. */
async function readUnmapped() {
    let { entries, unchecked } = await scanUnmappedTabs();
    if (unchecked.length && await checkEmbeddedSyncTabs(unchecked)) ({ entries } = await scanUnmappedTabs());
    unmappedCount = entries.length;
    publishReadouts();
    return entries;
}

function publishCount(n, mode = activeMode) {
    modeStates[mode].count = n;
    publishReadouts();
}

const stateOf = (songId, mode = activeMode) => modeStates[mode].fill?.run.items.get(songId)?.state || '';
const isWaiting = (fill, songId) => Boolean(fill?.run.run.running && fill.batchIds?.has(songId));

function rowStatusText(songId, mode = activeMode, sourceNames = null) {
    const fill = modeStates[mode].fill;
    const item = fill?.run.items.get(songId);
    if (!item) return '';
    if (item.state === 'added') return 'Complete';
    if (item.state === 'searching') {
        if (item.fraction !== null && item.fraction !== undefined) return `${item.label || 'Fetching'} ${Math.round(item.fraction * 100)}%`;
        const isSourceName = item.label && sourceNames?.has(item.label);
        return isSourceName || !item.label ? 'Searching…' : item.label;
    }
    if (item.state === 'pick') return 'Needs a pick';
    if (item.state === 'missing') return 'Not found';
    if (item.state === 'failed') {
        // A service's own error can be a long technical line: the row says Failed and keeps the line as a tooltip
        const m = String(item.message || '');
        return m && m.length <= 48 && !/[[\]@]|0x/.test(m) ? m : 'Failed';
    }
    if (item.state === 'queued' && isWaiting(fill, songId)) {
        const pos = fill.run.queuePosition?.(songId) ?? -1;
        if (pos === 1) return 'Queued · next';
        if (pos > 1) return `Queued · ${pos} in line`;
        return 'Queued';
    }
    return '';
}

function summaryText(counts) {
    const parts = [];
    if (counts.added) parts.push(`${counts.added.toLocaleString()} added`);
    if (counts.pick) parts.push(`${counts.pick.toLocaleString()} ${counts.pick === 1 ? 'needs' : 'need'} a pick`);
    if (counts.missing) parts.push(`${counts.missing.toLocaleString()} not found`);
    if (counts.failed) parts.push(`${counts.failed.toLocaleString()} failed`);
    return parts.join(' · ');
}

export function renderMissingTabsTool(container, mode = 'tabs') {
    let alive = true;
    activeMode = mode === 'audio' ? 'audio' : 'tabs';
    const view = views[activeMode];
    let unmapped = []; // the tabs of the Not mapped list (Bulk audio search), as last read
    const cache = { tabs: { songs: null, lanes: null }, audio: { songs: null, lanes: null } };
    // Songs finished while this page is open stay listed as Complete; leaving the page forgets them
    const completed = { tabs: new Map(), audio: new Map() };
    const remember = (mode) => {
        for (const s of cache[mode].songs || []) if (stateOf(s.id, mode) === 'added') completed[mode].set(s.id, s);
    };
    const withCompleted = (mode, list) => {
        remember(mode);
        const ids = new Set(list.map((s) => s.id));
        return sortSongs([...list, ...[...completed[mode].values()].filter((s) => !ids.has(s.id))]);
    };
    const stillMissing = (mode, list) => list.filter((s) => !completed[mode].has(s.id));
    const root = document.createElement('div');
    root.className = 'be-root';
    container.appendChild(root);

    let menuOpen = ''; // '' (closed), 'all' (the Search button), or the id of the song whose Search menu is open

    const cur = () => modeStates[activeMode];
    const curData = () => cache[activeMode];
    const modeInfo = () => MODES[activeMode];
    const visibleList = (list) => (view.only || view.includeCustom ? list : list.filter((s) => !s.isCustom));
    const inScope = (mode = activeMode) => {
        const list = visibleList(cache[mode].songs || []);
        return view.only ? list.filter((s) => view.only.ids.has(s.id)) : view.artist ? list.filter((s) => s.artist === view.artist) : list;
    };
    const includedScope = (mode = activeMode) => stillMissing(mode, inScope(mode)).filter((s) => !modeStates[mode].excluded.has(s.id));
    // Not mapped: what the library holds and what this session's searches could not map, less the songs listed above it
    const unmappedRows = () => {
        if (activeMode !== 'audio' || !canMap()) return [];
        const byId = new Map([...unmapped, ...openTabs()].map((e) => [e.id, e]));
        const above = new Set(searchRows(inScope()).map((s) => s.id));
        return [...byId.values()].filter((e) => tabMapState(e.id)?.state !== 'mapped' && !above.has(e.song.id)
            && (view.only ? view.only.ids.has(e.song.id) : (view.includeCustom || !e.song.isCustom)));
    };
    const inArtist = (entries) => (view.only || !view.artist ? entries : entries.filter((e) => e.song.artist === view.artist));
    // A song whose audio arrived but would not map, or needs a check, moves to Not mapped
    const searchRows = (list) => (activeMode !== 'audio' ? list
        : list.filter((s) => !(completed.audio.has(s.id) && ['failed', 'check'].includes(songMapState(s.id)?.state))));

    const guideSong = (mode = activeMode) => {
        const g = modeStates[mode].guide;
        return g.songs ? g.songs[g.index] || null : null;
    };

    // The songs the walkthrough takes: everything not added yet (including what the providers could not fetch) and not skipped
    const leftovers = (mode = activeMode) => {
        const g = modeStates[mode].guide;
        return includedScope(mode).filter((s) => stateOf(s.id, mode) !== 'added' && !g.skipped.has(s.id));
    };

    /** Providers available for the active mode, in the user's Settings order. */
    function modeSources(mode = activeMode) {
        if (mode === 'tabs') return getSources().filter((s) => supportsKind(s, 'tab'));
        const lanes = cache[mode].lanes;
        if (!lanes) return getSources();
        const allowed = new Set([...lanes.api, ...lanes.page].map((s) => s.id));
        return getSources().filter((s) => allowed.has(s.id) && (isApiSource(s) || supportsKind(s, 'audio')));
    }

    /**
     * A button with a menu of every search provider beside it. The button uses the default; picking a provider in the menu
     * uses that one this time. `defaultId` is the provider the button uses (the first it asks), marked in the menu.
     */
    /** Whether Search fetches by itself: the default provider does. A default that opens a web page searches in the browser. */
    const searchFetches = (lanes) => {
        if (!lanes?.api.length) return false;
        const picked = activeMode === 'audio' ? newestAudioPick() : null;   // the default audio provider decides
        return isApiSource(picked || modeSources()[0]);
    };

    function splitButton({ menu, label, act, ariaLabel, style = 'outline', defaultId = '', songId = '', disabled = false }) {
        const open = menuOpen === menu && !disabled;
        const klass = `btn btn-sm ${style === 'primary' ? 'btn-theme-primary' : 'btn-theme-outline'}`;
        const data = songId ? ` data-song-id="${esc(songId)}"` : '';
        const items = modeSources().map((src) => `
            <button type="button" role="menuitem" class="fill-menu-item" data-act="menu-pick" data-menu="${esc(menu)}" data-source-id="${esc(src.id)}"${data}>
              <span>${esc(src.name)}</span>${src.id === defaultId ? '<span class="fill-menu-note">default</span>' : ''}
            </button>`).join('');
        return `
          <span class="fill-split">
            <button type="button" class="${klass} fill-split-main" data-act="${act}"${data} ${ariaLabel ? `aria-label="${esc(ariaLabel)}"` : ''} ${disabled ? 'disabled' : ''}>${label}</button>
            <button type="button" class="${klass} fill-split-caret" data-act="menu" data-menu="${esc(menu)}" aria-haspopup="menu" aria-expanded="${open}" aria-label="Search with another provider" ${disabled ? 'disabled' : ''}><i class="bi-chevron-down" aria-hidden="true"></i></button>
            ${open ? `<div class="fill-menu" role="menu" aria-label="Search with">${items}</div>` : ''}
          </span>`;
    }

    function renderGuide() {
        const info = modeInfo();
        const guide = cur().guide;
        const lanes = curData().lanes;
        const song = guideSong();
        if (!song) {
            const done = guide.added;
            return `
              <div class="fill-guide">
                <div class="missingtabs-title fill-guide-title">That is the end of the list</div>
                <p class="ct-sub">${done ? `${plural(done, info.noun, info.nounPlural)} added in the browser.` : info.guideEndNone}</p>
                <div class="be-actions"><button type="button" class="btn btn-sm btn-theme-primary" data-act="guide-exit">Back to the list</button></div>
              </div>`;
        }
        const pages = lanes?.page || [];
        const apis = lanes?.api || [];
        const choices = [...pages, ...apis];
        const source = choices.find((p) => p.id === guide.sourceId) || pages[0];
        const viaApi = apis.some((p) => p.id === source?.id);
        const apiStatus = viaApi ? rowStatusText(song.id) : '';
        const picker = choices.length > 1 ? `
          <label class="be-option be-field">
            <span class="be-option-title">Search with</span>
            <select class="form-select form-select-sm" data-act="guide-source" aria-label="Search with">
              ${choices.map((p) => `<option value="${esc(p.id)}" ${p.id === source?.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
          </label>` : '';
        const waiting = viaApi ? `
            ${apiStatus ? `<p class="ct-sub" role="status">${esc(apiStatus)}</p>` : ''}
            <div class="be-actions"><button type="button" class="btn btn-sm btn-theme-primary" data-act="guide-api" ${apiStatus === 'Searching…' || apiStatus.startsWith('Queued') ? 'disabled' : ''}>Search</button></div>` : guide.waiting ? `
            <p class="ct-sub fill-guide-wait" role="status">${info.guideWait}</p>
            <div class="be-actions">
              <button type="button" class="btn btn-sm btn-theme-outline" data-act="guide-choose">Choose file</button>
              <button type="button" class="btn btn-sm btn-theme-outline" data-act="guide-link">Paste link</button>
              <button type="button" class="btn btn-sm btn-theme-outline" data-act="guide-reopen">Open in browser again</button>
            </div>
            ${guide.linking ? `
            <form class="fill-guide-link" data-act="guide-link-form">
              <input type="text" class="form-control form-control-sm" name="address" placeholder="${info.guideLinkPlaceholder}" aria-label="${info.guideLinkPlaceholder}" autocomplete="off">
              <button type="submit" class="btn btn-sm btn-theme-outline">Add</button>
            </form>` : ''}` : `
            <div class="be-actions"><button type="button" class="btn btn-sm btn-theme-primary" data-act="guide-open">Open in browser</button></div>`;
        return `
          <div class="fill-guide">
            <div class="missingtabs-sub">Song ${(guide.index + 1).toLocaleString()} of ${guide.songs.length.toLocaleString()}${guide.added ? ` · ${guide.added.toLocaleString()} added` : ''}</div>
            <div class="missingtabs-title fill-guide-title">${esc(song.title)}</div>
            <div class="missingtabs-sub">${esc(song.artist)}${song.album ? ` · ${esc(song.album)}` : ''}</div>
            ${picker}
            ${waiting}
            <div class="be-actions fill-guide-nav">
              <button type="button" class="btn btn-sm btn-theme-outline" data-act="guide-back" ${guide.index === 0 ? 'disabled' : ''}>Previous</button>
              <button type="button" class="btn btn-sm btn-theme-outline" data-act="guide-skip">Skip</button>
              <button type="button" class="btn btn-sm btn-theme-outline" data-act="guide-exit">Back to the list</button>
            </div>
          </div>`;
    }

    function mapStatusText(map) {
        if (map?.state === 'mapping') return `Mapping ${map.progress}%`;
        if (map?.state === 'queued') return 'Waiting to map';
        return '';
    }

    function mapRow(entry, searching) {
        const map = tabMapState(entry.id);
        const state = map?.state || '';
        const active = state === 'mapping' || state === 'queued';
        const note = state === 'check' ? 'Mapped, check it' : state === 'failed' ? map.message : '';
        const sub = [entry.song.artist, entry.song.album || '', entry.multiTab ? entry.tabName : '', note].filter(Boolean).join(' · ');
        const name = `${entry.song.artist} – ${entry.song.title}`;
        return `
          <div class="missingtabs-row" role="listitem">
            <input type="checkbox" class="form-check-input imp-check" data-act="include-map" data-entry-id="${esc(entry.id)}" aria-label="Include ${esc(name)}" ${!mapExcluded.has(entry.id) ? 'checked' : ''} ${searching || active || state === 'check' ? 'disabled' : ''}>
            <div class="missingtabs-info">
              <span class="missingtabs-title">${esc(entry.song.title)}</span>
              <span class="missingtabs-sub" title="${esc(note)}">${esc(sub)}</span>
            </div>
            <div class="missingtabs-meta">
              ${active ? `<span class="missingtabs-state">${esc(mapStatusText(map))}</span>`
                : note ? `<button type="button" class="btn btn-sm btn-theme-outline" data-act="review" data-entry-id="${esc(entry.id)}" aria-label="Review ${esc(name)}">Review</button>`
                : `<button type="button" class="btn btn-sm btn-theme-outline" data-act="map-one" data-entry-id="${esc(entry.id)}" aria-label="Map ${esc(name)}">Map</button>`}
            </div>
            ${state === 'mapping' ? `<span class="missingtabs-bar" style="transform: scaleX(${map.progress / 100})"></span>` : ''}
          </div>`;
    }

    /** Opens a tab that would not map, or needs a check. Back returns here. */
    async function openForReview(entry) {
        if (!entry) return;
        const { openLibraryTab } = await import('../libraryModal.js');
        await openLibraryTab(entry.song.id, entry.tab.sha256);
    }

    /** The tabs "Map N tabs" takes. */
    const toMap = () => inArtist(unmappedRows()).filter((e) => !mapExcluded.has(e.id) && [undefined, 'failed'].includes(tabMapState(e.id)?.state));

    function renderList(scoped, mapRows) {
        const info = modeInfo();
        const { fill, notFound, excluded } = cur();
        const { songs, lanes } = curData();
        const counts = fill?.run.counts();
        const running = Boolean(fill?.run.run.running);
        const known = notFound;
        const included = includedScope();
        const apiQueued = lanes?.api.length ? included.filter((s) => (stateOf(s.id) === '' && !known.has(s.id)) || ['queued', 'failed'].includes(stateOf(s.id))).length : 0;
        const picks = included.filter((s) => stateOf(s.id) === 'pick').length;
        const retryable = included.filter((s) => stateOf(s.id) === 'missing' || (stateOf(s.id) === '' && known.has(s.id))).length;
        const left = leftovers().length;
        const canBrowse = Boolean(lanes?.page.length) && left > 0;
        // With a default that fetches, Search asks it; else it walks the songs in the browser
        const fetches = searchFetches(lanes);
        const searchCount = !lanes ? 0 : (fetches ? apiQueued : (lanes.page.length ? left : 0));
        const defaultId = (fetches ? lanes.api[0] : lanes?.page[0])?.id || '';
        const anyRemaining = scoped.some((s) => stateOf(s.id) !== 'added') || mapRows.length > 0;
        const mapping = activeMode === 'audio' && isMapping();
        const maps = mapCounts();
        const mappable = running || mapping ? 0 : toMap().length;
        const mapLabel = `Map ${plural(mappable, 'tab', 'tabs')}`;
        let primary = '';
        if (running) primary = '';
        else if (searchCount > 0) primary = splitButton({ menu: 'all', act: 'search-all', style: 'primary', defaultId, label: `Search ${plural(searchCount, 'song', 'songs')}` });
        else if (picks > 0) primary = `<button type="button" class="btn btn-sm btn-theme-primary" data-act="pick-all">Choose ${picks === 1 ? 'a match' : `matches for ${picks.toLocaleString()} songs`}</button>`;
        else if (canBrowse) primary = `<button type="button" class="btn btn-sm btn-theme-primary" data-act="guide-start">${fill && counts.added + counts.missing + counts.failed > 0 ? `Continue in your browser (${left.toLocaleString()} left)` : 'Search in your browser'}</button>`;
        else if (mappable) primary = `<button type="button" class="btn btn-sm btn-theme-primary" data-act="map-all">${mapLabel}</button>`;
        else if (scoped.some((s) => stateOf(s.id) !== 'added') && !fill) primary = '<button type="button" class="btn btn-sm btn-theme-primary" disabled>Search</button>';
        const stopping = Boolean(fill?.run.run.stopping);
        const stop = running || mapping
            ? `<button type="button" class="btn btn-sm btn-theme-outline" data-act="stop" ${stopping ? 'disabled' : ''}>${stopping ? 'Stopping…' : 'Stop'}</button>`
            : '';
        const secondary = running
            ? stop
            : stop + [
                mappable && !primary.includes('data-act="map-all"') ? `<button type="button" class="ct-text" data-act="map-all">${mapLabel}</button>` : '',
                (picks > 0 && apiQueued > 0) ? '<button type="button" class="ct-text" data-act="pick-all">Choose matches</button>' : '',
                (primary && !running && picks > 0 && apiQueued === 0 && canBrowse) ? '<button type="button" class="ct-text" data-act="guide-start">Search in your browser</button>' : '',
                retryable > 0 && lanes?.api.length ? '<button type="button" class="ct-text" data-act="retry-missing">Search not found again</button>' : '',
                anyRemaining ? '<button type="button" class="ct-text" data-act="select-all">Select all</button><button type="button" class="ct-text" data-act="select-none">Select none</button>' : '',
                '<button type="button" class="ct-text" data-act="copy-manifest">Copy list</button>',
                '<button type="button" class="ct-text" data-act="export-manifest">Export list</button>'
            ].join('');
        const batchIds = fill?.batchIds?.size ? fill.batchIds : null;
        const done = batchIds
            ? [...batchIds].filter((id) => ['added', 'pick', 'missing', 'failed'].includes(stateOf(id))).length
            : (counts ? counts.added + counts.pick + counts.missing + counts.failed : 0);
        const total = batchIds ? batchIds.size : (fill ? fill.songIds.length : 0);
        const current = running && fill.run.run.current ? scoped.find((s) => s.id === fill.run.run.current) || songs.find((s) => s.id === fill.run.run.current) : null;
        const item = current ? fill.run.items.get(current.id) : null;
        const sourceNames = new Set(modeSources().map((s) => s.name).filter(Boolean));
        const downloaded = batchIds ? [...batchIds].filter((id) => stateOf(id) === 'added').length : (counts?.added || 0);
        const bar = (value, max, label, detail) => `
          <div class="fill-progress" role="status">
            <div class="fill-progress-head"><span>${esc(label)}</span><span>${esc(detail)}</span></div>
            <div class="job-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${value}"><div class="job-progress-fill" style="transform: scaleX(${max ? value / max : 0})"></div></div>
          </div>`;
        const currentText = current ? `${current.title}${item?.fraction != null ? ` · ${Math.round(item.fraction * 100)}%` : ''}` : '';
        const progress = running
            ? bar(done, total, mapping ? `${downloaded.toLocaleString()} of ${total.toLocaleString()} downloaded · ${maps.mapped.toLocaleString()} mapped` : `${plural(done, 'song', 'songs')} of ${total.toLocaleString()} done`, currentText)
            : mapping ? bar(maps.settled, maps.total, `${maps.settled.toLocaleString()} of ${plural(maps.total, 'tab', 'tabs')} mapped`, maps.current?.song.title || '') : '';
        const error = fill?.run.run.error ? `<p class="ct-sub fill-error" role="alert">${esc(fill.run.run.error)}</p>` : '';
        const listed = searchRows(scoped);
        const heading = (text, shown) => (shown ? `<div class="be-option-title missingtabs-heading">${text}</div>` : '');
        return `
          ${progress}${error}
          <div class="be-actions">${primary}${secondary}</div>
          ${heading('Without audio', listed.length && mapRows.length)}
          ${listed.length ? `<div class="missingtabs-list" role="list" aria-label="${info.listAria}">
            ${listed.map((song) => {
              const state = stateOf(song.id);
              const complete = state === 'added' || completed[activeMode].has(song.id);
              const status = complete ? '' : rowStatusText(song.id, activeMode, sourceNames);
              const map = complete ? songMapState(song.id) : null;
              const mapNote = map?.state === 'check' ? 'Mapped, check it' : map?.state === 'failed' ? 'Added, not mapped' : '';
              // A song being asked for, or waiting its turn, shows its status where the Search button is, so the row keeps its height
              const active = state === 'searching' || (state === 'queued' && isWaiting(fill, song.id));
              const fraction = state === 'searching' ? fill.run.items.get(song.id)?.fraction : null;
              return `
              <div class="missingtabs-row" role="listitem">
                <input type="checkbox" class="form-check-input imp-check" data-act="include" data-song-id="${esc(song.id)}" aria-label="Include ${esc(song.artist)} – ${esc(song.title)}" ${!excluded.has(song.id) ? 'checked' : ''} ${running || active || complete ? 'disabled' : ''}>
                <div class="missingtabs-info">
                  <span class="missingtabs-title">${esc(song.title)}</span>
                  <span class="missingtabs-sub"${stateOf(song.id) === 'failed' && fill?.run.items.get(song.id)?.message ? ` title="${esc(fill.run.items.get(song.id).message)}"` : ''}>${esc(song.artist)}${song.album ? ` · ${esc(song.album)}` : ''}${status && !active && !(running && state === 'pick') ? ` · ${esc(status)}` : ''}${mapNote ? ` · ${mapNote}` : ''}</span>
                </div>
                <div class="missingtabs-meta">
                  ${complete
                    ? `<span class="missingtabs-state">${esc(mapStatusText(map) || 'Complete')}</span>`
                    : active
                    ? `<span class="missingtabs-state" title="${esc(status)}">${esc(status)}</span>`
                    : state === 'pick'
                    ? running ? '<span class="missingtabs-state">Needs a pick</span>' : `<button type="button" class="ct-text" data-act="pick-song" data-song-id="${esc(song.id)}" aria-label="Choose a match for ${esc(song.artist)} – ${esc(song.title)}">Choose</button>`
                    : splitButton({ menu: song.id, songId: song.id, act: 'search-song', label: 'Search', ariaLabel: `Search for ${song.artist} – ${song.title}`, defaultId })}
                </div>
                ${map?.state === 'mapping' ? `<span class="missingtabs-bar" style="transform: scaleX(${map.progress / 100})"></span>` : ''}
                ${fraction != null ? `<span class="missingtabs-bar" style="transform: scaleX(${Math.max(0, Math.min(1, fraction))})"></span>` : ''}
              </div>`;
            }).join('')}
          </div>` : ''}
          ${heading('Not mapped', mapRows.length)}
          ${mapRows.length ? `<div class="missingtabs-list" role="list" aria-label="Tabs not mapped">${mapRows.map((e) => mapRow(e, running)).join('')}</div>` : ''}`;
    }

    function render() {
        if (!alive || !root.isConnected) return;
        const { songs: allSongs, lanes } = curData();
        const { fill, guide } = cur();
        if (!allSongs) {
            setGuideTarget(null);
            root.innerHTML = '<p class="ct-sub" role="status">Reading your library…</p>';
            return;
        }
        const info = modeInfo();
        // The walkthrough claims files only while it is waiting for one
        setGuideTarget(guide.songs && guide.waiting && guideSong() ? { kind: activeMode === 'audio' ? 'audio' : 'tab', accept: acceptFile, acceptUrl: addFromLink } : null);
        const hasCustom = allSongs.some((s) => s.isCustom);
        const songs = visibleList(allSongs);
        const allUnmapped = unmappedRows();
        // One entry per song, whichever list it is in
        const listed = new Map([...songs, ...allUnmapped.map((e) => e.song)].map((s) => [s.id, s]));
        const artists = [...new Set([...listed.values()].map((s) => s.artist))].sort(byText);
        if (view.artist && !artists.includes(view.artist)) view.artist = '';
        const scoped = inScope();
        const mapRows = inArtist(allUnmapped);
        const counts = new Map();
        listed.forEach((s) => counts.set(s.artist, (counts.get(s.artist) || 0) + 1));
        const stats = songs.length === 0
            ? info.allHave
            : `${plural(songs.length, 'song', 'songs')} ${info.missingOf} · ${plural(new Set(songs.map((s) => s.artist)).size, 'artist', 'artists')}`;
        const names = (list) => esc(list.map((s) => s.name).join(', '));
        const descText = lanes && lanes.api.length
            ? (searchFetches(lanes) ? info.describeApi(names(searchSources(lanes))) : `${info.describePage} ${info.describeApiOption(names(lanes.api))}`)
            : info.describePage;
        const inGuide = Boolean(guide.songs);
        const runSummary = !fill?.run.run.running && fill?.run.counts ? summaryText(fill.run.counts()) : '';
        const maps = mapCounts();
        const mapSummary = activeMode !== 'audio' || maps.running ? '' : [
            maps.mapped ? `${maps.mapped.toLocaleString()} mapped` : '',
            maps.check ? `${maps.check.toLocaleString()} to check` : '',
        ].filter(Boolean).join(' · ');
        const notMapped = allUnmapped.length ? `${allUnmapped.length.toLocaleString()} not mapped` : '';
        const statsText = [stats, runSummary, mapSummary, notMapped].filter(Boolean).join(' · ');
        const showCustom = !inGuide && !view.only && (hasCustom || view.includeCustom);
        const showArtist = !inGuide && !view.only && listed.size && artists.length > 1;
        const scopeSize = new Set([...scoped, ...mapRows.map((e) => e.song)].map((s) => s.id)).size;
        root.innerHTML = `
          <p class="ct-sub">${descText} <a href="#" data-act="providers">Set up search providers</a></p>
          <div class="be-stats-row" role="status">${esc(statsText)}</div>
          ${!inGuide && view.only ? `
          <div class="be-actions">
            <span class="be-option-title">${esc(view.only.label)} · ${plural(scopeSize, 'song', 'songs')}</span>
            <button type="button" class="ct-text" data-act="show-all" ${fill?.run.run.running ? 'disabled' : ''}>Show all songs</button>
          </div>` : ''}
          ${showCustom || showArtist ? `
          <div class="be-filters">
            ${showArtist ? `
            <select class="form-select form-select-sm" data-act="artist" aria-label="Artist" ${fill?.run.run.running ? 'disabled' : ''}>
              <option value="">All artists</option>
              ${artists.map((a) => `<option value="${esc(a)}" ${a === view.artist ? 'selected' : ''}>${esc(a)} (${counts.get(a)})</option>`).join('')}
            </select>` : ''}
            ${showCustom ? `
            <label class="be-option">
              <input type="checkbox" class="form-check-input" data-act="include-custom" ${view.includeCustom ? 'checked' : ''} ${fill?.run.run.running ? 'disabled' : ''}>
              <span class="be-option-title">Include custom music</span>
            </label>` : ''}
          </div>` : ''}
          ${inGuide ? renderGuide() : (scoped.length > 0 || mapRows.length > 0 ? renderList(scoped, mapRows) : (songs.length > 0 ? `<p class="ct-sub">${info.emptyScope}</p>` : ''))}`;
    }

    async function load(mode = activeMode) {
        const list = await listMissingSongs(mode);
        if (!alive) return;
        cache[mode].songs = withCompleted(mode, list);
        publishCount(stillMissing(mode, visibleList(list)).length, mode);
        const st = modeStates[mode];
        if (st.fill && !st.fill.run.run.running && clearStaleAdded(st.fill.run.items, new Set(list.map((s) => s.id)))) {
            notify(mode);
        }
        if (mode === activeMode) render();
        if (!cache[mode].lanes) {
            cache[mode].lanes = mode === 'audio' ? await splitAudioSources() : await splitSources();
            if (alive && mode === activeMode) render();
        }
        if (mode === 'audio') {
            readUnmapped().then((entries) => { unmapped = entries; if (alive) render(); }).catch((e) => console.warn('Could not list unmapped tabs:', e));
            const unchecked = uncheckedGpTabs(list);
            if (unchecked.length && await checkEmbeddedTabs(unchecked) && alive) {
                const updated = await listMissingAudioSongs();
                if (!alive) return;
                cache[mode].songs = withCompleted(mode, updated);
                publishCount(stillMissing(mode, visibleList(updated)).length, mode);
                if (st.fill && !st.fill.run.run.running && clearStaleAdded(st.fill.run.items, new Set(updated.map((s) => s.id)))) {
                    notify(mode);
                }
                if (mode === activeMode) render();
            }
        }
        if (!st.restoreTried) {
            st.restoreTried = true;
            await restoreRun(mode);
            if (alive && mode === activeMode) render();
        }
    }

    /** Picks up what an earlier session settled (a restart, or the OS closing the app), unless a run is already in memory. */
    async function restoreRun(mode = activeMode) {
        const st = modeStates[mode];
        const saved = await loadFillState(globalThis.caches, mode);
        if (!saved) return;
        st.notFound = new Set([...saved.notFound || [], ...st.notFound]);
        const { songs, lanes } = cache[mode];
        if (st.fill || !lanes?.api.length || !songs) return;
        const byId = new Map(songs.map((s) => [s.id, s]));
        // A song that has a tab/audio now is added (or was deleted); a stub keeps the count honest. Anything else still missing stays itself.
        const runSongs = saved.songIds
            .map((id) => byId.get(id) || (saved.items[id]?.state === 'added' ? { id, title: '', artist: '' } : null))
            .filter(Boolean);
        if (!runSongs.length) return;
        const restored = reconcileRestoredItems(saved.items, new Set(byId.keys()));
        const fetchOne = mode === 'audio' ? fetchAudio : fetchTabForSong;
        const attach = mode === 'audio'
            ? (file, song) => attachAudio(file, song, { quiet: true })
            : (file, song) => attachTab(file, song, { quiet: true });
        const run = createFillRun({
            songs: runSongs,
            sources: searchSources(lanes),
            known: lanes.api,
            remembered: st.notFound,
            restored,
            fetchOne,
            concurrency: FETCH_AT_ONCE,
            attach,
            onChange: () => notify(mode)
        });
        st.fill = { run, songIds: runSongs.map((s) => s.id), batchIds: new Set(), pendingNative: [] };
    }

    // --- The automated lane ---

    function makeRun({ songs: runSongs, remembered, restored = {}, mode }) {
        const fetchOne = mode === 'audio' ? fetchAudio : fetchTabForSong;
        const attach = mode === 'audio'
            ? (file, song) => attachAudio(file, song, { quiet: true })
            : (file, song) => attachTab(file, song, { quiet: true });
        return createFillRun({
            songs: runSongs,
            sources: searchSources(cache[mode].lanes),
            known: cache[mode].lanes.api,
            remembered,
            restored,
            fetchOne,
            attach,
            concurrency: FETCH_AT_ONCE,
            onChange: () => notify(mode)
        });
    }

    async function attachNativeResult(res, song, mode, attachedIds) {
        if (!res?.stagedPath || attachedIds.has(res.songId)) return;
        attachedIds.add(res.songId);
        const st = modeStates[mode];
        const item = st.fill?.run.items.get(res.songId);
        try {
            const bytes = await window.__TAURI__.fs.readFile(res.stagedPath);
            let file = new File([bytes], res.filename || 'download', { type: res.mime || '' });
            if (mode === 'audio') {
                const { asAudio } = await import('../audioSync/serviceAudio.js');
                file = asAudio(file);
            }
            if (res.sourceUrl) {
                file.sourceUrl = res.sourceUrl;
                file.sourceWebsite = extractSourceWebsite(res.sourceUrl);
            }
            const attach = mode === 'audio'
                ? (f, s) => attachAudio(f, s, { quiet: true })
                : (f, s) => attachTab(f, s, { quiet: true });
            const added = await attach(file, song).catch(() => false);
            if (item) {
                if (added) Object.assign(item, { state: 'added', label: file.name, fraction: null, message: '', choose: null });
                else Object.assign(item, { state: 'failed', fraction: null, message: 'Could not add the file to the library.' });
                notify(mode);
            }
        } catch {
            if (item) {
                Object.assign(item, { state: 'failed', fraction: null, message: 'Could not read the downloaded file.' });
                notify(mode);
            }
        }
    }

    async function searchAll({ retry = false, only = null } = {}) {
        const mode = activeMode;
        const st = modeStates[mode];
        const { lanes } = cache[mode];
        if (!lanes?.api.length || st.fill?.run.run.running) return;
        // `only` is one provider chosen from the menu: every song not added is asked of it, whatever an earlier run found
        const base = includedScope(mode);
        const scope = only ? base.filter((s) => stateOf(s.id, mode) !== 'added') : base;
        const remembered = retry || only ? new Set() : new Set(st.notFound);
        const sources = only ? [only] : searchSources(lanes);
        // A run over this scope; items already added or parked from an earlier run in this session are kept
        const run = makeRun({ songs: scope, remembered, mode });
        if (only) for (const s of scope) run.only.set(s.id, sources);
        if (st.fill) for (const [id, item] of st.fill.run.items) if (run.items.has(id) && (only ? item.state === 'added' : ['added', 'pick'].includes(item.state))) Object.assign(run.items.get(id), item);
        st.fill = { run, songIds: scope.map((s) => s.id), batchIds: new Set(), pendingNative: [] };
        menuOpen = '';

        const tauri = globalThis.window?.__TAURI__;
        // Scripting has no native run of its own: the page runs it, as in a browser
        if (tauri?.core?.invoke && tauri?.core?.Channel && tauri?.fs?.readFile && !tauri.scripting) {
            const byId = new Map(scope.map((s) => [s.id, s]));
            const pending = scope.filter((s) => {
                const state = run.items.get(s.id)?.state;
                return state === 'queued';
            });
            if (!pending.length) {
                afterRun(run, Boolean(only), mode);
                return;
            }
            const nativeSongs = pending.map((s) => {
                const q = formatSearchQuery(s.artist, s.title);
                const video = mode === 'audio' ? songVideo(s) : null;
                return {
                    id: s.id,
                    title: s.title || '',
                    artist: s.artist || '',
                    // Each provider is asked for the song's own video first, then searched by artist and title
                    targets: sources.flatMap((src) => [...(video ? [watchAddress(video)] : []), q]
                        .map((input) => ({ sourceId: src.id, sourceName: src.name || '', provider: providerOf(src), input }))),
                };
            });
            st.fill.batchIds = new Set(pending.map((s) => s.id));
            run.run.running = true;
            run.run.native = true;
            run.run.stopped = false;
            run.run.stopping = false;
            run.run.error = '';
            const origStop = run.stop;
            run.stop = () => {
                run.run.stopping = true;
                tauri.core.invoke('bulk_fill_cancel').catch(() => {});
                origStop();
            };
            notify(mode);

            const attachedIds = new Set();
            const attachQueue = [];
            const channel = new tauri.core.Channel();
            channel.onmessage = (m) => {
                if (m?.type === 'song') {
                    const item = run.items.get(m.songId);
                    if (item) {
                        if (m.state === 'searching') run.run.current = m.songId;
                        Object.assign(item, { state: m.state, label: m.label || '', source: m.sourceId || null, fraction: m.fraction ?? null });
                        notify(mode);
                    }
                } else if (m?.type === 'settled' && m.result) {
                    const r = m.result;
                    const item = run.items.get(r.songId);
                    if (r.state === 'downloaded') {
                        const song = byId.get(r.songId);
                        if (song) attachQueue.push(attachNativeResult(r, song, mode, attachedIds));
                    } else if (r.state === 'pick' && item) {
                        Object.assign(item, {
                            state: 'pick', label: '', fraction: null, message: '',
                            choose: r.choose ? { ...r.choose, addressFor: (v) => r.choose.addresses?.[v] || '' } : null,
                        });
                        notify(mode);
                    } else if (item) {
                        Object.assign(item, { state: r.state, label: r.label || '', fraction: null, message: r.message || '' });
                        notify(mode);
                    }
                }
            };
            try {
                // The run is in Rust, which cannot read a score: it is told how long each song's tabs play
                if (mode === 'audio') {
                    for (const song of nativeSongs) {
                        if (run.run.stopping) break;
                        song.lengths = await tabSeconds(song);
                    }
                }
                const res = run.run.stopping
                    ? { status: 'cancelled' }
                    : await tauri.core.invoke('bulk_fill_run', { mode, songs: nativeSongs, onEvent: channel });
                if (res?.status === 'error' && res.error) run.run.error = res.error;
                if (res?.status === 'cancelled') run.run.stopped = true;
                for (const r of res?.results || []) {
                    const item = run.items.get(r.songId);
                    if (r.state === 'downloaded') {
                        const song = byId.get(r.songId);
                        if (song) attachQueue.push(attachNativeResult(r, song, mode, attachedIds));
                    } else if (r.state === 'pick' && item) {
                        Object.assign(item, {
                            state: 'pick', label: '', fraction: null, message: '',
                            choose: r.choose ? { ...r.choose, addressFor: (v) => r.choose.addresses?.[v] || '' } : null,
                        });
                    } else if (item) {
                        Object.assign(item, { state: r.state, label: r.label || '', fraction: null, message: r.message || '' });
                    }
                }
                await Promise.all(attachQueue);
                if (res?.stagingDir) tauri.core.invoke('bulk_fill_cleanup', { path: res.stagingDir }).catch(() => {});
            } catch (err) {
                run.run.error = err?.message || String(err) || 'The run stopped.';
            } finally {
                const queuedAfter = st.fill.pendingNative.splice(0);
                for (const item of run.items.values()) {
                    if (item.state === 'searching') Object.assign(item, { state: 'queued', fraction: null, label: '' });
                }
                run.run.native = false;
                run.run.running = false;
                run.run.stopping = false;
                run.run.current = null;
                run.stop = origStop;
                afterRun(run, Boolean(only), mode);
                if (!run.run.stopped && !run.run.error && queuedAfter.length) {
                    const nextBatch = queuedAfter.filter(({ song }) => stateOf(song.id, mode) !== 'added');
                    if (nextBatch.length) await Promise.all(nextBatch.map(({ song, source }) => searchSong(song, source)));
                }
            }
            return;
        }

        st.fill.batchIds = new Set(scope.filter((s) => run.items.get(s.id)?.state === 'queued').map((s) => s.id));
        await run.start();
        afterRun(run, Boolean(only), mode);
    }

    /** Remembers what no provider had, so the next run skips it until it is asked again, and tells the library about new files. */
    function afterRun(run, onlyOne, mode = activeMode) {
        const st = modeStates[mode];
        if (!run.run.running) st.fill?.batchIds?.clear();
        for (const [id, item] of run.items) {
            // Only a song asked of every provider says no provider has it
            if (item.state === 'missing' && !onlyOne && !run.only.has(id)) st.notFound.add(id);
            else if (item.state === 'added') st.notFound.delete(id);
        }
        if (run.counts().added) window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        notify(mode);
    }

    /** A row's Search with a provider that fetches: the song joins the queue and its row shows the progress. */
    async function searchSong(song, source = null) {
        const mode = activeMode;
        const st = modeStates[mode];
        const { lanes } = cache[mode];
        if (!lanes?.api.length) return;
        if (!st.fill) {
            const run = makeRun({ songs: [], remembered: st.notFound, mode });
            st.fill = { run, songIds: [], batchIds: new Set(), pendingNative: [] };
        }
        if (!st.fill.songIds.includes(song.id)) st.fill.songIds.push(song.id);
        menuOpen = '';
        const run = st.fill.run;
        if (run.run.native) {
            if (!run.items.has(song.id)) {
                run.items.set(song.id, { state: 'queued', label: '', fraction: null, message: '', choose: null, source: null });
            } else {
                const item = run.items.get(song.id);
                if (item.state === 'searching' || item.state === 'queued') return;
                Object.assign(item, { state: 'queued', label: '', fraction: null, message: '', choose: null });
            }
            st.fill.batchIds?.add(song.id);
            st.fill.pendingNative ??= [];
            if (!st.fill.pendingNative.some((x) => x.song.id === song.id)) {
                st.fill.pendingNative.push({ song, source });
            }
            notify(mode);
            return;
        }
        const wasRunning = run.run.running;
        if (!wasRunning) st.fill.batchIds = new Set([song.id]);
        else st.fill.batchIds?.add(song.id);
        await run.enqueue(song, source ? [source] : null);
        if (!wasRunning) afterRun(run, false, mode);
    }

    async function retryNotFound() {
        const st = cur();
        if (st.fill) for (const [id, item] of st.fill.run.items) if (item.state === 'missing' && !st.excluded.has(id)) st.fill.run.requeue(id);
        for (const s of includedScope()) st.notFound.delete(s.id);
        await searchAll({ retry: true });
    }

    async function pickMatches(only) {
        const mode = activeMode;
        const st = modeStates[mode];
        const songs = cache[mode].songs || [];
        const { lanes } = cache[mode];
        if (!st.fill) return;
        const { chooseMatch, SKIP_MATCH, MATCH_HANDLED } = await import('../urlImport/chooseMatch.js');
        const parked = [...st.fill.run.items].filter(([id, item]) => item.state === 'pick' && (only ? id === only : !st.excluded.has(id)));
        let pendingRun = null;
        for (const [id, item] of parked) {
            const song = songs.find((s) => s.id === id);
            const songObj = song || { id, title: '', artist: '' };
            const source = lanes?.api.find((s) => s.id === item.choose?.sourceId) || lanes?.api[0] || null;
            const onSearch = source ? async (nextQuery) => {
                const fetchOne = mode === 'audio' ? fetchAudio : fetchTabForSong;
                const attach = mode === 'audio'
                    ? (file, s) => attachAudio(file, s, { quiet: true })
                    : (file, s) => attachTab(file, s, { quiet: true });
                const found = await fetchOne(songObj, source, { query: nextQuery });
                if (found.kind === 'choose') {
                    const addresses = {};
                    for (const opt of found.choose.options || []) { try { addresses[opt.value] = found.choose.addressFor(opt.value); } catch { /* option cannot be asked again */ } }
                    item.choose = { ...found.choose, sourceId: source.id, addresses, addressFor: (v) => addresses[v] || '' };
                    notify(mode);
                    return { options: found.choose.options || [], title: found.choose.title || source.name, query: nextQuery };
                }
                if (found.kind === 'file') {
                    const added = await attach(found.file, songObj).catch(() => false);
                    if (!added) throw new Error('Could not add the file to the library.');
                    Object.assign(item, { state: 'added', label: found.file.name, fraction: null, message: '', choose: null });
                    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                    notify(mode);
                    return { added: true };
                }
                return { options: [], query: nextQuery };
            } : null;
            const value = await chooseMatch({
                ...item.choose,
                query: song ? `${song.artist} ${song.title}` : item.choose.query,
                canSkip: parked.length > 1,
                onSearch,
                tabLengths: mode === 'audio' ? await tabSeconds(songObj) : [],
                // An audio match is a video: it can be watched first. A tab match has no page to open.
                pageLink: mode === 'audio' ? (id) => (extractVideoId(id) === id ? watchAddress(id) : '') : null,
            });
            if (value === SKIP_MATCH || value === MATCH_HANDLED) continue;
            if (value === null) break;
            const wasRunning = st.fill.run.run.running;
            st.fill.batchIds?.add(id);
            const done = st.fill.run.resolvePick(id, value);
            if (!wasRunning) pendingRun = done.then(() => afterRun(st.fill.run, false, mode));
        }
        if (pendingRun) await pendingRun;
    }

    // --- The walkthrough ---

    function startGuide(sourceId = '') {
        const guide = cur().guide;
        const lanes = curData().lanes;
        const list = leftovers();
        if (!list.length || !lanes?.page.length) return;
        guide.songs = list;
        guide.index = 0;
        guide.waiting = false;
        guide.linking = false;
        guide.added = 0;
        guide.skipped = new Set();
        guide.sourceId = lanes.page.some((p) => p.id === sourceId) ? sourceId : lanes.page[0].id;
        render();
    }

    function leaveGuide() {
        const guide = cur().guide;
        if (guide.waiting) clearPendingSearch();
        guide.songs = null;
        guide.waiting = false;
        guide.linking = false;
        setGuideTarget(null);
        render();
        load(activeMode);
    }

    function advance(step = 1) {
        const guide = cur().guide;
        if (guide.waiting) clearPendingSearch();   // done with this song: no card left waiting for it
        guide.index = Math.min(Math.max(guide.index + step, 0), guide.songs.length);
        guide.waiting = false;
        guide.linking = false;
        render();
    }

    /** The walkthrough's song asked of a provider that fetches. An added file moves on to the next song. */
    async function guideApiSearch() {
        const mode = activeMode;
        const guide = cur().guide;
        const song = guideSong(mode);
        const source = curData().lanes?.api.find((x) => x.id === guide.sourceId);
        if (!song || !source) return;
        render();
        await searchSong(song, source);
        if (guideSong(mode) !== song) return;
        if (stateOf(song.id, mode) === 'pick') await pickMatches(song.id);
        if (guideSong(mode) !== song) return;
        if (stateOf(song.id, mode) === 'added') { guide.added++; advance(); } else render();
    }

    async function guideOpenSearch() {
        const mode = activeMode;
        const guide = cur().guide;
        const song = guideSong(mode);
        if (!song) return;
        guide.waiting = true;
        render();
        await openWebSearch({
            kind: mode === 'audio' ? 'audio' : 'tab',
            artist: song.artist,
            songName: song.title,
            query: `${song.artist} ${song.title}`.trim(),
            songId: song.id,
            targetSong: song,
            targetSourceId: guide.sourceId
        });
    }

    /** A file for the song the walkthrough is waiting for. Resolves true when it was added (the caller must not open it). */
    async function acceptFile(file) {
        const mode = activeMode;
        const st = modeStates[mode];
        const song = guideSong(mode);
        if (!song || !st.guide.waiting) return false;
        const attach = mode === 'audio' ? attachAudio : attachTab;
        let declined = false;
        const added = await attach(file, song, { onDeclined: () => { declined = true; } });
        if (!added) return declined;   // turned down: nor is it opened, and the walkthrough goes on waiting
        st.guide.added++;
        completed[mode].set(song.id, song);
        if (st.fill?.run.items.has(song.id)) Object.assign(st.fill.run.items.get(song.id), { state: 'added', label: file.name, message: '', choose: null });
        advance();
        return true;
    }

    async function chooseFile() {
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.accept = modeInfo().fileAccept;
        picker.addEventListener('change', () => { const f = picker.files?.[0]; if (f) acceptFile(f); }, { once: true });
        openFileInput(picker);
    }

    async function addFromLink(address) {
        const mode = activeMode;
        const st = modeStates[mode];
        const song = guideSong(mode);
        const text = String(address || '').trim();
        if (!song || !text) return;
        if (mode === 'audio') {
            try {
                const out = await requestAudio(text);
                if (out.file) out.file.sourceUrl ||= text;
                if (out.file && await attachAudio(out.file, song)) {
                    st.guide.added++;
                    completed[mode].set(song.id, song);
                    if (st.fill?.run.items.has(song.id)) Object.assign(st.fill.run.items.get(song.id), { state: 'added', label: out.file.name, message: '', choose: null });
                    advance();
                } else if (out.matches) {
                    showToast('Choose a direct link to an audio file.', 'warning');
                }
            } catch (err) {
                showToast(err?.message || 'Could not fetch that audio link.', 'error');
            }
            return;
        }
        await openTabFromUrl(text, { songId: song.id, targetSong: song, fetchOnly: true });
        // The address was added when the song now has a tab; the library tells us through the change event
        const fresh = (await librarySongs().catch(() => [])).find((s) => s.id === song.id);
        if (fresh && hasTab(fresh)) {
            autoMapSong(song.id);
            st.guide.added++;
            completed[mode].set(song.id, song);
            advance();
        }
    }

    root.addEventListener('click', async (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act) return;
        const { songs, lanes } = curData();
        const st = cur();
        if (act === 'show-all') { view.only = null; render(); return; }
        if (act === 'providers') { e.preventDefault(); openProviderSettings(); return; }
        if (act === 'menu') {
            const menu = e.target.closest('[data-act]').dataset.menu;
            menuOpen = menuOpen === menu ? '' : menu;
            render();
            root.querySelector('.fill-menu-item')?.focus();
            return;
        }
        if (act === 'menu-pick') {
            const { menu, sourceId, songId } = e.target.closest('[data-act]').dataset;
            menuOpen = '';
            const apiSource = lanes?.api.find((x) => x.id === sourceId);
            const pageSource = lanes?.page.find((x) => x.id === sourceId) || getSources().find((x) => x.id === sourceId);
            const source = apiSource || pageSource;
            if (!source || !songs) { render(); return; }
            if (menu === 'all') {
                if (apiSource) searchAll({ only: apiSource });
                else startGuide(source.id);
            } else {
                const song = songs.find((x) => x.id === songId);
                if (song && apiSource) searchSong(song, apiSource);
                else if (song) openWebSearch({ kind: activeMode === 'audio' ? 'audio' : 'tab', artist: song.artist, songName: song.title, query: `${song.artist} ${song.title}`.trim(), songId: song.id, targetSong: song, targetSourceId: source.id });
                render();
            }
            return;
        }
        if (menuOpen) { menuOpen = ''; render(); }
        if (act === 'search-all' && songs) { if (searchFetches(lanes)) searchAll(); else startGuide(); }
        else if (act === 'retry-missing' && songs) retryNotFound();
        else if (act === 'stop') { st.fill?.run.stop(); if (activeMode === 'audio') stopMapping(); }
        else if (act === 'map-all') mapTabs(toMap());
        else if (act === 'map-one' || act === 'review') {
            const id = e.target.closest('[data-act]').dataset.entryId;
            const entry = unmappedRows().find((x) => x.id === id);
            if (act === 'review') openForReview(entry);
            else if (entry) mapTabs([entry]);
        }
        else if (act === 'pick-all' && songs) pickMatches();
        else if (act === 'pick-song') pickMatches(e.target.closest('[data-act]').dataset.songId);
        else if (act === 'guide-start' && songs) startGuide();
        else if (act === 'guide-open' || act === 'guide-reopen') guideOpenSearch();
        else if (act === 'guide-api') guideApiSearch();
        else if (act === 'guide-choose') chooseFile();
        else if (act === 'guide-link') { st.guide.linking = !st.guide.linking; render(); root.querySelector('[name="address"]')?.focus(); }
        else if (act === 'guide-skip') { const song = guideSong(); if (song) st.guide.skipped.add(song.id); advance(); }
        else if (act === 'guide-back') advance(-1);
        else if (act === 'guide-exit') leaveGuide();
        else if (act === 'select-all' || act === 'select-none') {
            const on = act === 'select-all';
            for (const s of inScope()) {
                if (stateOf(s.id) === 'added') continue;
                if (on) st.excluded.delete(s.id);
                else st.excluded.add(s.id);
            }
            for (const x of inArtist(unmappedRows())) {
                if (on) mapExcluded.delete(x.id);
                else mapExcluded.add(x.id);
            }
            render();
        } else if (act === 'copy-manifest' && songs) {
            const scoped = includedScope();
            const json = JSON.stringify(serializeMissingSongs(scoped), null, 2);
            try {
                await navigator.clipboard.writeText(json);
                showToast(`Copied ${plural(scoped.length, 'song', 'songs')} to clipboard`, 'success');
            } catch {
                showToast('Could not copy to clipboard', 'error');
            }
        } else if (act === 'export-manifest' && songs) {
            const json = JSON.stringify(serializeMissingSongs(includedScope()), null, 2);
            const blob = new Blob([json], { type: 'application/json' });
            const { saveOrDownloadBlob } = await import('../bulkExport/bulkExportCore.js');
            await saveOrDownloadBlob(blob, modeInfo().exportFile);
        } else if (act === 'search-song' && songs) {
            const song = songs.find((s) => s.id === e.target.closest('[data-act]').dataset.songId);
            if (song && searchFetches(lanes)) searchSong(song);
            else if (song) {
                openWebSearch({
                    kind: activeMode === 'audio' ? 'audio' : 'tab',
                    artist: song.artist,
                    songName: song.title,
                    query: `${song.artist} ${song.title}`.trim(),
                    songId: song.id,
                    targetSong: song,
                    targetSourceId: lanes?.page[0]?.id || ''
                });
            }
        }
    });
    root.addEventListener('submit', (e) => {
        if (e.target.dataset.act !== 'guide-link-form') return;
        e.preventDefault();
        addFromLink(new FormData(e.target).get('address'));
    });
    root.addEventListener('change', (e) => {
        if (e.target.dataset.act === 'artist') { view.artist = e.target.value; render(); }
        if (e.target.dataset.act === 'include-custom') {
            view.includeCustom = e.target.checked;
            const list = cache[activeMode].songs;
            if (list) publishCount(stillMissing(activeMode, visibleList(list)).length, activeMode);
            render();
        }
        if (e.target.dataset.act === 'guide-source') { cur().guide.sourceId = e.target.value; render(); }
        if (e.target.dataset.act === 'include-map') {
            const id = e.target.dataset.entryId;
            if (e.target.checked) mapExcluded.delete(id);
            else mapExcluded.add(id);
            render();
        }
        if (e.target.dataset.act === 'include') {
            const id = e.target.dataset.songId;
            if (e.target.checked) cur().excluded.delete(id);
            else cur().excluded.add(id);
            render();
        }
    });
    // A file saved in the browser (or added anywhere else) changes the list; while a run or the walkthrough is going the
    // list is held, so rows do not jump away under it
    const onData = () => {
        if (!cur().fill?.run.run.running && !cur().guide.songs) load(activeMode);
    };
    window.addEventListener('libraryDataChanged', onData);
    // Changes come in bursts (a progress tick, a song settling): one redraw per frame
    let frame = 0;
    const onRun = (mode) => { remember(mode); if (mode === activeMode && !frame) frame = requestAnimationFrame(() => { frame = 0; render(); }); };
    listeners.add(onRun);
    const stopFollowing = onMapChange(() => onRun(activeMode));
    // An open provider menu closes on a click elsewhere or Escape
    const onDocClick = (e) => { if (menuOpen && !e.target.closest?.('.fill-split')) { menuOpen = ''; render(); } };
    const onKey = (e) => { if (e.key === 'Escape' && menuOpen) { const caret = root.querySelector('.fill-split-caret[aria-expanded="true"]'); menuOpen = ''; render(); caret?.focus(); } };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);

    render();
    load(activeMode);

    return () => {
        alive = false;
        listeners.delete(onRun);
        stopFollowing();
        setGuideTarget(null);
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('libraryDataChanged', onData);
    };
}
