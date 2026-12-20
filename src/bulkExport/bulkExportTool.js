// bulkExportTool.js
// Export files page in Tools: every song, or one artist's, as its own .mpak (bulkExportTree.js). On a computer the packs go into a chosen folder; on a phone
// or tablet they are handed to the share sheet together.

import { saveFilesTogether } from './bulkExportCore.js';
import { isIOSDevice } from '../utils/iosAudioUnlock.js';
import { getFolderLibrary } from '../folderLibraryPath.js';
import { showToast } from '../utils/toast.js';
import { exportSongs, exportArtists, runPackExport, packExportStatus, packExportDetails } from './bulkExportTree.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Global state remembered between draws
const state = {
    artist: '', // '' is every artist
    running: false,
    abortController: null,
    statusText: '',
    progressPct: 0,
    details: [],
    readyFiles: null, // packs waiting for the share sheet (phones and tablets)
};

const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') || isIOSDevice();
const baseName = (path) => String(path).split(/[\\/]/).pop();
const packCount = (n) => `${n} song ${n === 1 ? 'pack' : 'packs'}`;

const listeners = new Set();
const notify = () => listeners.forEach((cb) => { try { cb(); } catch (e) { console.error('[BulkExport]', e); } });

/** Readout for the Tools destination row */
export function bulkExportReadout() {
    return state.running ? (state.statusText || 'Exporting…') : '';
}

export function renderBulkExportTool(container) {
    let alive = true;
    const root = document.createElement('div');
    root.className = 'be-root';
    container.appendChild(root);

    const onStateChange = () => { if (alive) render(); };
    listeners.add(onStateChange);

    const treeLibrary = () => { const lib = getFolderLibrary(); return lib?.enabled ? lib : null; };

    function pageHtml() {
        const lib = treeLibrary();
        const artists = exportArtists(lib);
        if (state.artist && !artists.some((a) => a.name === state.artist)) state.artist = '';
        const songs = exportSongs(lib, state.artist).length;
        const ready = !state.running && state.readyFiles?.length;
        return `
        <div class="be-section">
          <p class="ct-sub">Each song as its own .mpak with its audio and mappings.</p>
          <div class="be-card">
            ${artists.length > 1 ? `<select class="form-select form-select-sm" data-act="artist" aria-label="Artist" ${state.running ? 'disabled' : ''}>
              <option value="">All artists</option>
              ${artists.map((a) => `<option value="${esc(a.name)}" ${a.name === state.artist ? 'selected' : ''}>${esc(a.name)} (${a.songs})</option>`).join('')}
            </select>` : ''}
            <div class="be-stats-row"><span class="be-stats-label">${songs} ${songs === 1 ? 'song' : 'songs'}</span></div>
          </div>
          <div class="be-actions">
            <button type="button" class="btn btn-sm btn-theme-primary" data-act="export" ${state.running || songs === 0 ? 'disabled' : ''}>Export song packs</button>
            ${ready ? `<button type="button" class="btn btn-sm btn-theme-outline" data-act="share-ready">Save or share ${packCount(state.readyFiles.length)}</button>` : ''}
            ${state.running ? '<button type="button" class="ct-text" data-act="cancel">Cancel</button>' : ''}
            ${state.statusText ? `<span class="be-status" role="status">${esc(state.statusText)}</span>` : ''}
          </div>
          ${state.details.length && !state.running ? `<ul class="be-info-sub">${state.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
        </div>`;
    }

    /** The packs the native side left in the app's cache, read into Files for the share sheet. */
    async function asFiles(files) {
        const out = [];
        for (const f of files) {
            const name = typeof f === 'string' ? baseName(f) : f.name;
            const data = typeof f === 'string' ? await window.__TAURI__.fs.readFile(f) : f.blob;
            out.push(new File([data], name, { type: 'application/vnd.mpak+zip' }));
        }
        return out;
    }

    async function handleExport() {
        const lib = treeLibrary();
        if (state.running || !lib) return;
        const tauri = window.__TAURI__;
        state.running = true; // before the folder dialog, so a second press does nothing
        let dir = null;
        try {
            if (tauri?.dialog?.open && !isMobile()) {
                dir = await tauri.dialog.open({ directory: true, multiple: false, recursive: true, title: 'Choose a folder for the song packs' });
                if (!dir) return;
            }
            state.readyFiles = null;
            state.abortController = new AbortController();
            state.statusText = 'Reading the library…';
            state.progressPct = 5;
            state.details = [];
            notify();
            await lib.refresh();
            const result = await runPackExport({
                lib, artist: state.artist, dir, signal: state.abortController.signal,
                onProgress: ({ current, total, name }) => { state.progressPct = Math.round((current / Math.max(1, total)) * 85); state.statusText = `${current} of ${total}${name ? ` · ${name}` : ''}`; notify(); },
            });
            state.statusText = packExportStatus(result, { inFolder: Boolean(dir) });
            state.details = packExportDetails(result);
            if (!result.files?.length) return;
            if (dir) {
                // The native side wrote its packs into the folder; packs made by the page are written here
                for (const f of result.files) {
                    if (typeof f !== 'string') await tauri.fs.writeFile(await tauri.path.join(dir, f.name), new Uint8Array(await f.blob.arrayBuffer()));
                }
                showToast(`Saved ${packCount(result.files.length)} to ${dir}`, 'success');
            } else {
                state.statusText = 'Preparing to share…';
                notify();
                state.readyFiles = await asFiles(result.files);
                state.statusText = packExportStatus(result);
                await saveFilesTogether(state.readyFiles);
            }
        } catch (err) {
            console.error('[BulkExport] Error exporting song packs:', err);
            state.statusText = 'Export failed';
        } finally {
            state.running = false;
            state.abortController = null;
            notify();
        }
    }

    function render() {
        if (!alive || !root.isConnected) return;
        const progressBarHtml = state.running
            ? `<div class="be-progress-track" role="progressbar" aria-valuenow="${state.progressPct}" aria-valuemin="0" aria-valuemax="100">
                 <div class="be-progress-fill" style="width: ${state.progressPct}%"></div>
               </div>`
            : '';
        root.innerHTML = `${progressBarHtml}${pageHtml()}`;
    }

    root.addEventListener('change', (e) => {
        if (e.target.dataset.act !== 'artist') return;
        state.artist = e.target.value;
        state.statusText = '';
        state.details = [];
        state.readyFiles = null;
        render();
    });

    root.addEventListener('click', (e) => {
        const act = e.target.closest('button[data-act]')?.dataset.act;
        if (act === 'export') handleExport();
        else if (act === 'share-ready' && state.readyFiles) saveFilesTogether(state.readyFiles).catch(() => {});
        else if (act === 'cancel') state.abortController?.abort();
    });

    render();

    return () => {
        alive = false;
        listeners.delete(onStateChange);
        if (state.abortController) {
            state.abortController.abort();
            state.running = false;
        }
    };
}
