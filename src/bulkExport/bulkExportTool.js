// bulkExportTool.js
// Bulk export page in Tools: the library as one .mpak per song, or its folders as they are, bundled into a ZIP (bulkExportTree.js).

import { saveOrDownloadBlob } from './bulkExportCore.js';
import { getFolderLibrary } from '../folderLibraryPath.js';
import { showToast } from '../utils/toast.js';
import { TREE_MODES, TREE_MODE_TEXT, TREE_ACTION_LABEL, runTreeExport, treeExportStatus, treeExportDetails } from './bulkExportTree.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Global state remembered between draws
const state = {
    activeMode: 'packs', // 'packs' | 'files'
    running: false,
    abortController: null,
    statusText: '',
    progressPct: 0,
    treeDetails: [],
    readyExport: null
};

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

    function renderModesHtml() {
        return `
        <div class="be-modes" role="tablist" aria-label="Bulk export modes">
          ${TREE_MODES.map((m) => `<button type="button" class="be-mode-btn" data-mode="${m.id}" role="tab" aria-selected="${state.activeMode === m.id}" ${state.running ? 'disabled' : ''}>${m.label}</button>`).join('')}
        </div>`;
    }

    function renderTreeHtml() {
        const mode = state.activeMode;
        const lib = treeLibrary();
        const songs = lib ? lib.listSongs().filter((s) => s.kind !== 'book').length : 0;
        const details = state.treeDetails || [];
        return `
        <div class="be-section">
          <p class="ct-sub">${esc(TREE_MODE_TEXT[mode])}</p>
          <div class="be-card"><div class="be-stats-row"><span class="be-stats-label">${songs} ${songs === 1 ? 'song' : 'songs'}</span></div></div>
          <div class="be-actions">
            <button type="button" class="btn btn-sm btn-theme-primary" data-act="export-tree" ${state.running || songs === 0 ? 'disabled' : ''}>${TREE_ACTION_LABEL[mode]}</button>
            ${state.readyExport?.mode === mode && !state.running ? `<button type="button" class="btn btn-sm btn-theme-outline" data-act="share-ready">Save or share (${esc(state.readyExport.filename)})</button>` : ''}
            ${state.running ? '<button type="button" class="ct-text" data-act="cancel">Cancel</button>' : ''}
            ${state.statusText ? `<span class="be-status" role="status">${esc(state.statusText)}</span>` : ''}
          </div>
          ${details.length && !state.running ? `<ul class="be-info-sub">${details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
        </div>`;
    }

    async function deliverNativeZip(zipPath, filename) {
        const tauri = window.__TAURI__;
        const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
        if (!isMobile && tauri?.dialog?.save && tauri?.core?.invoke) {
            const dst = await tauri.dialog.save({ defaultPath: filename });
            if (dst) {
                await tauri.core.invoke('bulk_export_save_to', { srcPath: zipPath, dstPath: dst });
                showToast(`Saved to ${dst}`, 'success');
            }
            return null;
        }
        const bytes = await tauri.fs.readFile(zipPath);
        const file = new File([bytes], filename, { type: 'application/zip' });
        await saveOrDownloadBlob(file, filename);
        return file;
    }

    async function handleExportTree() {
        const lib = treeLibrary();
        if (state.running || !lib) return;
        const mode = state.activeMode;
        if (state.readyExport?.zipPath) {
            window.__TAURI__?.core?.invoke?.('bulk_export_cleanup', { path: state.readyExport.zipPath }).catch(() => {});
        }
        state.readyExport = null;
        state.running = true;
        state.abortController = new AbortController();
        state.statusText = 'Reading the library…';
        state.progressPct = 5;
        state.treeDetails = [];
        notify();
        try {
            await lib.refresh();
            const result = await runTreeExport({
                lib, mode, signal: state.abortController.signal,
                onProgress: ({ current, total, name }) => { state.progressPct = Math.round((current / Math.max(1, total)) * 85); state.statusText = `${current} of ${total}${name ? ` · ${name}` : ''}`; notify(); },
            });
            if (result.zipPath) {
                state.statusText = 'Saving ZIP…';
                state.progressPct = 95;
                notify();
                const file = await deliverNativeZip(result.zipPath, result.filename);
                state.readyExport = { file, zipPath: result.zipPath, filename: result.filename, mode };
                state.progressPct = 100;
            } else if (result.blob) {
                state.statusText = 'Saving ZIP…';
                state.progressPct = 95;
                notify();
                const file = new File([result.blob], result.filename, { type: 'application/zip' });
                state.readyExport = { file, filename: result.filename, mode };
                await saveOrDownloadBlob(file, result.filename);
                state.progressPct = 100;
            }
            state.statusText = treeExportStatus(result, mode);
            state.treeDetails = treeExportDetails(result);
        } catch (err) {
            console.error('[BulkExport] Error exporting the library folders:', err);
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
        root.innerHTML = `${renderModesHtml()}${progressBarHtml}${renderTreeHtml()}`;
    }

    root.addEventListener('click', (e) => {
        const modeBtn = e.target.closest('button[data-mode]');
        if (modeBtn && !state.running) {
            state.activeMode = modeBtn.dataset.mode;
            state.statusText = '';
            render();
            return;
        }

        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'export-tree') handleExportTree();
        else if (act === 'share-ready') {
            if (state.readyExport?.file) {
                saveOrDownloadBlob(state.readyExport.file, state.readyExport.filename, { forcePrompt: false });
            } else if (state.readyExport?.zipPath) {
                deliverNativeZip(state.readyExport.zipPath, state.readyExport.filename).then((file) => {
                    if (file && state.readyExport) state.readyExport.file = file;
                }).catch(() => {});
            }
        } else if (act === 'cancel') {
            if (state.abortController) state.abortController.abort();
        }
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
