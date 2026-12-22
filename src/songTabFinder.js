// songTabFinder.js
// "Add tab" on a library song: the Bulk search walkthrough's panel for one song, as a dialog, without the bulk parts
// unless a walk is given (o.walk: "Song n of N", Previous and Skip, for an album's songs without a tab). It does everything the older list of sources did (choose a file, enter as text,
// paste a link, search the web, drop a file) and what the walkthrough adds: pick which search provider to use, fetch
// from one that serves files, or open the search in the browser and wait for the file.
// While it is open, a tab file handed to the app by any route (open with, a drop) is added to the song (bulkFill/guideTarget.js).

import { getSources, openWebSearch, defaultSourceFor, isApiSource, supportsKind, isNative } from './webSearch.js';
import { attachTabToSong, openTabFromUrl, openFromProvider, getFileProviders } from './fileProviders.js';
import { fetchTabForSong } from './bulkFill/fetchForSong.js';
import { setGuideTarget } from './bulkFill/guideTarget.js';
import { getFolderLibrary } from './folderLibraryPath.js';
import { fileDropSupported } from './utils/fileHandlingUtils.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let open = null;

export function isSongTabFinderOpen() { return Boolean(open); }

export function closeSongTabFinder({ restoreFocus = true } = {}) {
    const f = open;
    if (!f) return;
    open = null;
    f.alive = false;
    setGuideTarget(null);
    document.removeEventListener('keydown', f.onKey, true);
    window.removeEventListener('libraryDataChanged', f.onData);
    f.root.classList.add('is-closing');
    const done = () => f.root.remove();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 160);
    if (restoreFocus && f.anchor?.isConnected) f.anchor.focus({ preventScroll: true });
}

/** A service's own error can be a long technical line: a short plain one is shown, anything else becomes "Failed". */
const shortError = (error) => {
    const m = String(error?.message || '');
    return m && m.length <= 80 && !/[[\]@]|0x/.test(m) ? m : 'Failed';
};

/**
 * @param {Object} o
 * @param {{id?: string, title: string, artist: string, album?: string}} o.song
 * @param {Element} [o.anchor]   control that opened it (gets focus back)
 * @param {function(): void} [o.addText]   "Enter as text" (optional)
 * @param {function(): Promise<Object|null>} [o.ensureSong]   for a song that is not in the library yet (a catalog result): makes it and
 *        returns it, or null. It runs at the first step that needs the song to exist, so closing the dialog first makes nothing.
 * @param {function(): void} [o.addWithoutTab]   with ensureSong: a row that keeps the song in the library with no tab for now
 * @param {{index: number, total: number, added?: number, addAlbum?: function(): void, onPrevious: function(): void, onSkip: function(): void, onAdded: function(): void}} [o.walk]
 *        this song is one of several in a row: shows its place, and Previous and Skip. A new tab calls onAdded; closing the dialog ends the walk.
 */
export function openSongTabFinder(o) {
    closeSongTabFinder({ restoreFocus: false });
    const providerIds = new Set(getFileProviders().map((p) => p.id));
    const canSearch = providerIds.has('web-search');
    const canLink = providerIds.has('url');
    const canScan = providerIds.has('scan');
    const sources = canSearch ? getSources().filter((s) => supportsKind(s, 'tab')) : [];
    let song = o.song;
    const scoreCount = () => (song.id ? getFolderLibrary()?.getSong?.(song.id)?.scores?.length || 0 : 0);
    let startCount = scoreCount();
    const hasTabs = Boolean(song.tabOptions?.length) || startCount > 0;
    // The song in the library: made once, on the first step that needs it (a catalog result has none until then)
    let making = null;
    const resolveSong = async () => {
        if (song.id || !o.ensureSong) return song;
        making ||= o.ensureSong();
        const made = await making;
        if (made?.id) { song = { ...song, ...made }; startCount = scoreCount(); }
        return made?.id ? song : null;
    };

    const state = {
        sourceId: (defaultSourceFor('tab') || sources[0] || {}).id || '',
        waiting: false,   // a search is open in the browser and the dialog waits for the file
        linking: false,
        busy: false,
        status: ''
    };

    const root = document.createElement('div');
    root.className = 'theme-modal-backdrop songfinder';
    root.style.display = 'flex';
    root.classList.add('show');
    document.body.appendChild(root);
    const f = { root, anchor: o.anchor, alive: true };

    const source = () => sources.find((s) => s.id === state.sourceId) || sources[0] || null;
    const waitText = isNative()
        ? 'Waiting for the tab. Download it in your browser, then open the file with MajesticTab, drop it here, or choose it.'
        : 'Waiting for the tab. Download it in your browser, then drop it here or choose it.';

    // The card is made once: only the body is redrawn, so the dialog's open animation does not replay on every change
    root.innerHTML = `
      <div class="theme-modal-card songfinder-card" role="dialog" aria-modal="true" aria-labelledby="songfinderTitle" style="max-width: 440px; width: 90%;">
        <div class="theme-modal-header">
          <div class="theme-modal-title-group">
            <div class="theme-modal-titles">
              <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="songfinderTitle">${hasTabs ? 'Add another tab' : 'Add a tab'}</h5>
              ${o.walk ? `<div class="small text-muted songfinder-place">Song ${(o.walk.index + 1).toLocaleString()} of ${o.walk.total.toLocaleString()}${o.walk.added ? ` · ${o.walk.added.toLocaleString()} added` : ''}</div>` : ''}
              <div class="small text-muted songfinder-song">${esc(song.title)}${song.artist ? ` · ${esc(song.artist)}` : ''}${song.album ? ` · ${esc(song.album)}` : ''}</div>
            </div>
          </div>
          <div class="theme-modal-actions">
            <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" data-act="close" aria-label="Close"><i class="bi-x-lg"></i></button>
          </div>
        </div>
        <div class="theme-modal-body songfinder-body"></div>
      </div>`;
    const body = root.querySelector('.songfinder-body');
    const FILE_KINDS = 'Guitar Pro, PDF, text or Music Pack';
    const FILE_EXTENSIONS = '.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak';

    const searchLabel = () => (isApiSource(source()) ? 'Search' : state.waiting ? 'Open in browser again' : 'Open in browser');

    function render(focusSel) {
        if (!f.alive) return;
        const src = source();
        // Find it: the provider and the one filled action. Have it: rows, each saying what it takes.
        const provider = sources.length > 1
            ? `<select class="form-select form-select-sm" id="songfinderSource" data-act="source" ${state.busy ? 'disabled' : ''}>
                 ${sources.map((p) => `<option value="${esc(p.id)}" ${p.id === src?.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
               </select>`
            : `<span class="songfinder-provider">${esc(src?.name || '')}</span>`;
        const search = src ? `
          <div class="songfinder-find">
            <label class="songfinder-label" ${sources.length > 1 ? 'for="songfinderSource"' : ''}>Search with</label>
            <div class="songfinder-search">
              ${provider}
              <button type="button" class="btn btn-sm btn-theme-primary" data-act="search" ${state.busy ? 'disabled' : ''}>${searchLabel()}</button>
            </div>
          </div>` : '';
        const status = state.busy || state.status || state.waiting
            ? `<p class="ct-sub songfinder-status" role="status">${esc(state.busy ? state.status || 'Searching…' : state.status || waitText)}</p>` : '';
        const row = (act, name, sub, extra = '') => `<li><button type="button" class="tabpick-row songfinder-row" data-act="${act}" ${extra}><span class="tabpick-name">${name}</span><span class="songfinder-sub">${sub}</span></button></li>`;
        body.innerHTML = `
          ${search}${status}
          <ul class="tabpick-list songfinder-list">
            ${row('file', 'Choose a file', `${FILE_KINDS}.${fileDropSupported() ? ' You can also drop one here.' : ''}`, `title="${esc(FILE_EXTENSIONS)}"`)}
            ${canScan ? row('scan', 'Scan pages', 'Photograph a printed tab, or use pictures of one.') : ''}
            ${canLink ? row('link', 'Paste a link', 'A web address of one of those files.', `aria-expanded="${state.linking}" aria-controls="songfinderLink"`) : ''}
            ${state.linking ? `
            <li><form class="fill-guide-link songfinder-link" id="songfinderLink" data-act="link-form">
              <input type="text" class="form-control form-control-sm" name="address" placeholder="Web address" aria-label="Web address of a tab file or page" autocomplete="off" ${state.busy ? 'disabled' : ''}>
              <button type="submit" class="btn btn-sm btn-theme-outline" ${state.busy ? 'disabled' : ''}>Add</button>
            </form></li>` : ''}
            ${o.addText ? row('text', 'Enter as text', 'Type or paste the tab.') : ''}
            ${o.walk?.addAlbum ? row('walk-album', 'Add album without tabs', 'Keep the album\'s songs in your library and add tabs later.') : ''}
            ${o.ensureSong && o.addWithoutTab ? row('notab', 'Add without a tab', 'Keep the song in your library and add a tab later.') : ''}
          </ul>
          ${o.walk ? `<div class="be-actions songfinder-nav">
            <button type="button" class="btn btn-sm btn-theme-outline" data-act="walk-back" ${o.walk.index === 0 || state.busy ? 'disabled' : ''}>Previous</button>
            <button type="button" class="btn btn-sm btn-theme-outline" data-act="walk-skip" ${state.busy ? 'disabled' : ''}>${o.walk.index === o.walk.total - 1 ? 'Skip and finish' : 'Skip'}</button>
          </div>` : ''}`;
        const target = (focusSel && root.querySelector(focusSel)) || root.querySelector('[data-act="search"]:not([disabled])') || root.querySelector('[data-act="file"]');
        target?.focus({ preventScroll: true });
    }

    /** The song has a new tab: the dialog is done. */
    function finish() {
        closeSongTabFinder({ restoreFocus: false });
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        o.walk?.onAdded();
    }

    async function addFile(file) {
        if (!f.alive) return false;
        state.busy = true; state.status = `Adding ${file.name}…`; render();
        const target = await resolveSong();
        const added = target ? await attachTabToSong(file, target, { quiet: false }) : false;
        if (!f.alive) return added;
        if (added) { finish(); return true; }
        state.busy = false; state.status = ''; render();
        return false;
    }

    async function addFromLink(address) {
        const text = String(address || '').trim();
        if (!text) return;
        state.busy = true; state.status = 'Fetching…'; render();
        const target = await resolveSong();
        if (!target) { state.busy = false; state.status = ''; render(); return; }
        await openTabFromUrl(text, { songId: target.id, targetSong: target });
        if (!f.alive) return;
        if (scoreCount() > startCount) { finish(); return; }
        // An address that is a page opens in the browser: the file comes back by a drop, the file dialog or a link
        state.busy = false; state.status = ''; state.waiting = true; render();
    }

    /** A provider that serves files: asked for the song, with no browser. A pick between several matches is asked of the person. */
    async function searchApi(src) {
        state.busy = true; state.status = 'Searching…'; state.waiting = false; render();
        const attach = async (file) => {
            const target = await resolveSong();
            if (!target || !(await attachTabToSong(file, target, { quiet: true }))) throw new Error('Could not add the file to the library.');
            finish();
        };
        try {
            const found = await fetchTabForSong(song, src, {
                onProgress: ({ fraction, label }) => {
                    state.status = fraction != null ? `${label || 'Fetching'} ${Math.round(fraction * 100)}%` : (label || 'Searching…');
                    if (f.alive) root.querySelector('.songfinder-status')?.replaceChildren(state.status);
                }
            });
            if (!f.alive) return;
            if (found.kind === 'file') { await attach(found.file); return; }
            if (found.kind === 'choose') {
                const { chooseMatch, SKIP_MATCH, MATCH_HANDLED } = await import('./urlImport/chooseMatch.js');
                const onSearch = async (query) => {
                    const next = await fetchTabForSong(song, src, { query });
                    if (next.kind === 'choose') {
                        return { options: next.choose.options || [], title: next.choose.title || src.name, query };
                    }
                    if (next.kind === 'file') { await attach(next.file); return { added: true }; }
                    return { options: [], query };
                };
                const value = await chooseMatch({ ...found.choose, query: `${song.artist} ${song.title}`.trim(), onSearch });
                if (!f.alive || value === MATCH_HANDLED) return;
                if (value === null || value === SKIP_MATCH) { state.busy = false; state.status = ''; render(); return; }
                const picked = await fetchTabForSong(song, src, { address: found.choose.addressFor(value) });
                if (picked.kind === 'file') { await attach(picked.file); return; }
                state.busy = false; state.status = 'Not found'; render();
                return;
            }
            state.busy = false; state.status = 'Not found'; render();
        } catch (error) {
            if (!f.alive || error?.message === 'Cancelled.') return;
            state.busy = false; state.status = shortError(error); render();
        }
    }

    async function chooseFile() {
        const target = await resolveSong();
        if (target) openFromProvider('local', { songId: target.id });
    }

    async function scanPages() {
        const target = await resolveSong();
        if (target) openFromProvider('scan', { songId: target.id, targetSong: target });
    }

    async function search() {
        const src = source();
        if (!src) return;
        if (isApiSource(src)) { await searchApi(src); return; }
        state.waiting = true; state.status = ''; render();
        // The browser hands the file back to a song, so the song has to exist before the search opens
        const target = await resolveSong();
        if (!target) { state.waiting = false; render(); return; }
        await openWebSearch({
            kind: 'tab',
            artist: target.artist,
            songName: target.title,
            query: `${target.artist} ${target.title}`.trim(),
            songId: target.id,
            targetSong: target,
            targetSourceId: src.id
        });
    }

    root.addEventListener('click', (e) => {
        if (e.target === root) { closeSongTabFinder(); return; }
        const btn = e.target.closest('[data-act]');
        if (!btn || btn.tagName === 'FORM' || !root.contains(btn)) return;
        const act = btn.dataset.act;
        if (act === 'close') closeSongTabFinder();
        else if (act === 'search') search();
        else if (act === 'file') chooseFile();   // the dialog stays until the song has a new tab (onData)
        else if (act === 'scan') scanPages();
        else if (act === 'walk-album') { closeSongTabFinder({ restoreFocus: false }); o.walk.addAlbum(); }
        else if (act === 'walk-skip' || act === 'walk-back') {
            closeSongTabFinder({ restoreFocus: false });
            if (act === 'walk-skip') o.walk.onSkip(); else o.walk.onPrevious();
        }
        else if (act === 'notab') { closeSongTabFinder({ restoreFocus: false }); o.addWithoutTab(); }
        else if (act === 'text') { closeSongTabFinder({ restoreFocus: false }); o.addText(); }
        else if (act === 'link') { state.linking = !state.linking; render(state.linking ? '[name="address"]' : '[data-act="link"]'); }
    });
    root.addEventListener('submit', (e) => {
        if (e.target.dataset.act !== 'link-form') return;
        e.preventDefault();
        addFromLink(new FormData(e.target).get('address'));
    });
    root.addEventListener('change', (e) => {
        if (e.target.dataset.act !== 'source') return;
        state.sourceId = e.target.value; state.status = ''; state.waiting = false;
        // Updated in place: replacing and refocusing the select opens its list again (iOS)
        root.querySelector('[data-act="search"]').textContent = searchLabel();
        root.querySelector('.songfinder-status')?.remove();
    });

    f.onKey = (e) => {
        if (document.querySelector('.pagescan')) return;   // Scan pages sits above this dialog and handles its own keys
        if (e.key === 'Escape') {
            // The match picker (chooseMatch) sits above this dialog and handles its own Escape
            if (state.busy) return;
            e.preventDefault(); e.stopPropagation(); closeSongTabFinder();
            return;
        }
        if (e.key !== 'Tab') return;
        const items = [...root.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled])')];
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (!root.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', f.onKey, true);
    // A file chosen in the file dialog is added by the provider; the dialog closes once the song has a new tab, and stays if none was chosen
    f.onData = () => { if (f.alive && scoreCount() > startCount) finish(); };
    window.addEventListener('libraryDataChanged', f.onData);

    // A file handed to the app while the dialog is open belongs to this song
    setGuideTarget({
        kind: 'tab',
        accept: (file) => addFile(file),
        acceptUrl: (address) => addFromLink(address)
    });
    open = f;
    render();
    return f;
}
