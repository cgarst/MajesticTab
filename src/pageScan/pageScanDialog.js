// pageScanDialog.js
// "Scan pages": photographs or pictures of a printed tab become one PDF. Three steps in one dialog: choose pictures,
// check each page's corners (Scanic's corner editor, with our own buttons), then order the pages and save.

import { loadScanic, canvasFromImage, storeCanvas, rotateCanvas, findCorners, flattenPage, buildPdf, wholeImageCorners } from './scanner.js';
import { scanFileName, isSpread } from './cleanup.js';
import { showToast } from '../utils/toast.js';
import { isIOSDevice } from '../utils/iosAudioUnlock.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let open = null;

export function isPageScanOpen() { return Boolean(open); }

export function closePageScan() {
    const s = open;
    if (!s) return;
    open = null;
    s.alive = false;
    s.editor?.destroy();
    s.urls.forEach((url) => URL.revokeObjectURL(url));
    document.removeEventListener('keydown', s.onKey, true);
    s.root.classList.add('is-closing');
    setTimeout(() => s.root.remove(), 160);
    if (s.anchor?.isConnected) s.anchor.focus({ preventScroll: true });
}

/**
 * @param {Object} o
 * @param {string} [o.title]  suggested name of the tab
 * @param {function(File): Promise<void>} o.onSave  the PDF
 */
export function openPageScan({ title = '', onSave }) {
    closePageScan();
    const root = document.createElement('div');
    root.className = 'theme-modal-backdrop pagescan';
    root.style.display = 'flex';
    root.classList.add('show');
    root.innerHTML = `
      <div class="theme-modal-card pagescan-card" role="dialog" aria-modal="true" aria-labelledby="pagescanTitle">
        <div class="theme-modal-header">
          <div class="theme-modal-titles"><h5 class="modal-title mb-0 fs-6 fw-bold" id="pagescanTitle">Scan pages</h5></div>
          <div class="theme-modal-actions">
            <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" data-act="close" aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
          </div>
        </div>
        <div class="theme-modal-body pagescan-body"></div>
      </div>`;
    document.body.appendChild(root);
    const body = root.querySelector('.pagescan-body');
    // Only phones and tablets open a camera from a file input
    const hasCamera = isIOSDevice() || /Android/i.test(navigator.userAgent);

    const state = { root, alive: true, anchor: document.activeElement, editor: null, urls: new Set(), title };
    const pages = [];    // { shot: { source: Blob, corners, split }, original, cleaned, width, height }; a spread's two share a shot
    const queue = [];    // picked pictures still to be checked
    let current = null;  // on the corner step: { canvas, corners, split, shot } (shot null for a new picture; split undefined until set by hand)
    let keepColours = false;
    let busy = '';
    let error = '';
    let discarding = false;
    open = state;

    const urlOf = (blob) => { const url = URL.createObjectURL(blob); state.urls.add(url); return url; };
    const clearEditor = () => { state.editor?.destroy(); state.editor = null; };

    const splits = (page) => page.split ?? isSpread(page.corners);
    const showSplit = () => { const box = body.querySelector('#pagescanSplit'); if (box && current) box.checked = splits(current); };

    function render(focusSel) {
        if (!state.alive) return;
        clearEditor();
        state.urls.forEach((url) => URL.revokeObjectURL(url));
        state.urls.clear();
        const note = `${error ? `<p class="pagescan-note text-danger" role="alert">${esc(error)}</p>` : ''}`;
        if (discarding) {
            body.innerHTML = `
              <p class="pagescan-note">Discard ${pages.length === 1 ? 'this page' : 'these pages'}?</p>
              <div class="pagescan-actions">
                <button type="button" class="btn btn-sm btn-theme-outline" data-act="keep">Keep scanning</button>
                <button type="button" class="btn btn-sm btn-theme-danger" data-act="discard">Discard</button>
              </div>`;
        } else if (busy) {
            body.innerHTML = `<p class="pagescan-note" role="status">${esc(busy)}</p>`;
        } else if (current) {
            body.innerHTML = `
              <p class="pagescan-note">${current.found === false ? 'No page edge found. Drag the corners to the page, or use the whole picture.' : 'Drag the corners to the edges of the page.'}</p>
              <div class="pagescan-editor"></div>
              <div class="form-check form-switch">
                <input class="form-check-input theme-switch" type="checkbox" role="switch" id="pagescanSplit" data-act="split" ${splits(current) ? 'checked' : ''}>
                <label class="form-check-label" for="pagescanSplit">Two pages (open book)</label>
              </div>
              ${note}
              <div class="pagescan-actions">
                <button type="button" class="btn btn-sm btn-theme-outline" data-act="rotate">Rotate</button>
                <button type="button" class="btn btn-sm btn-theme-outline" data-act="whole">Use whole picture</button>
                <span class="pagescan-space"></span>
                <button type="button" class="btn btn-sm btn-theme-outline" data-act="drop-page">${current.shot ? 'Cancel' : 'Skip picture'}</button>
                <button type="button" class="btn btn-sm btn-theme-primary" data-act="use">Use page</button>
              </div>`;
            mountEditor();
        } else if (pages.length) {
            const rows = pages.map((page, i) => `
              <li class="pagescan-row">
                <img class="pagescan-thumb" src="${urlOf(keepColours ? page.original : page.cleaned)}" alt="">
                <div class="pagescan-info">
                <span class="pagescan-name">Page ${i + 1}</span>
                <div class="pagescan-tools">
                <button type="button" class="btn btn-sm btn-theme-icon" data-act="up" data-page="${i}" aria-label="Move page ${i + 1} up" ${i === 0 ? 'disabled' : ''}><i class="bi-arrow-up" aria-hidden="true"></i></button>
                <button type="button" class="btn btn-sm btn-theme-icon" data-act="down" data-page="${i}" aria-label="Move page ${i + 1} down" ${i === pages.length - 1 ? 'disabled' : ''}><i class="bi-arrow-down" aria-hidden="true"></i></button>
                <button type="button" class="btn btn-sm lib-ghost-action" data-act="edit" data-page="${i}">Corners</button>
                <button type="button" class="btn btn-sm lib-ghost-action" data-act="remove" data-page="${i}">Remove</button>
                </div>
                </div>
              </li>`).join('');
            body.innerHTML = `
              <ul class="pagescan-list">${rows}</ul>
              <div class="pagescan-actions">
                ${hasCamera ? '<button type="button" class="btn btn-sm btn-theme-outline" data-act="camera">Take another photo</button>' : ''}
                <button type="button" class="btn btn-sm btn-theme-outline" data-act="pick">Add pictures</button>
              </div>
              <div class="form-check form-switch">
                <input class="form-check-input theme-switch" type="checkbox" role="switch" id="pagescanColours" data-act="colours" ${keepColours ? 'checked' : ''}>
                <label class="form-check-label" for="pagescanColours">Keep original colours</label>
              </div>
              <div>
                <label class="form-label" for="pagescanName">Title</label>
                <input type="text" class="form-control" id="pagescanName" value="${esc(state.title)}" placeholder="Scanned tab" autocomplete="off">
              </div>
              ${note}
              <div class="pagescan-actions">
                <span class="pagescan-space"></span>
                <button type="button" class="btn btn-sm btn-theme-primary" data-act="save">Save as PDF</button>
              </div>`;
        } else {
            body.innerHTML = `
              <p class="pagescan-note">Photograph each page flat and in even light, or choose pictures you already have.</p>
              ${note}
              <div class="pagescan-actions">
                ${hasCamera ? '<button type="button" class="btn btn-sm btn-theme-primary" data-act="camera">Take photo</button>' : ''}
                <button type="button" class="btn btn-sm ${hasCamera ? 'btn-theme-outline' : 'btn-theme-primary'}" data-act="pick">Choose pictures</button>
              </div>`;
        }
        const target = (focusSel && body.querySelector(focusSel)) || body.querySelector('.btn-theme-primary') || body.querySelector('button:not([disabled])');
        target?.focus({ preventScroll: true });
    }

    async function mountEditor() {
        const page = current;
        const container = body.querySelector('.pagescan-editor');
        const { createCornerEditor } = await loadScanic();
        if (!state.alive || current !== page || !container.isConnected) return;
        clearEditor();
        state.editor = createCornerEditor({
            container,
            image: page.canvas,
            corners: page.corners,
            toolbar: { enabled: false },
            onChange: (corners) => { page.corners = corners; showSplit(); },
            onConfirm: () => use()
        });
    }

    /** Runs a step with its status line; a failure is shown on the step it came from. */
    async function during(label, step) {
        busy = label; error = ''; render();
        try {
            await step();
        } catch (err) {
            console.warn('Scan pages:', err);
            error = err?.message || 'Something went wrong.';
        }
        busy = '';
    }

    /** The next picked picture goes to the corner step. */
    async function next() {
        let failed = '';
        while (queue.length && !current && state.alive) {
            const file = queue.shift();
            await during('Finding the page…', async () => {
                const canvas = await canvasFromImage(file);
                current = { canvas, ...(await findCorners(canvas)), shot: null };
            });
            if (error) failed = error;
        }
        if (failed && !current) error = failed;
        render();
    }

    async function use() {
        const page = current;
        if (!page || busy) return;
        const corners = state.editor?.getCorners() || page.corners;
        page.corners = corners;
        await during('Flattening the page…', async () => {
            const split = splits(page);
            const flat = await flattenPage(page.canvas, corners, split);
            const shot = { source: await storeCanvas(page.canvas), corners, split };
            // A picture checked again replaces whatever it made before, where that was
            const at = page.shot ? pages.findIndex((p) => p.shot === page.shot) : -1;
            const kept = page.shot ? pages.filter((p) => p.shot !== page.shot) : pages;
            kept.splice(at < 0 ? kept.length : at, 0, ...flat.map((made) => ({ shot, ...made })));
            pages.splice(0, pages.length, ...kept);
            current = null;
        });
        if (error) { render(); return; }
        await next();
    }

    function addFiles(files) {
        const pictures = [...files].filter(Boolean);
        if (!pictures.length || !state.alive) return;
        queue.push(...pictures);
        next();
    }

    async function choose(camera) {
        const tauri = window.__TAURI__;
        // Desktop app: the system file dialog, as in the local file provider (fileProviders.js)
        if (!hasCamera && tauri?.dialog?.open && tauri?.fs?.readFile) {
            const picked = await tauri.dialog.open({ multiple: true, title: 'Choose pictures', filters: [{ name: 'Pictures', extensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif', 'bmp'] }] });
            const paths = [picked].flat().filter(Boolean);
            const files = [];
            for (const path of paths) files.push(new File([await tauri.fs.readFile(path)], path.split(/[\\/]/).pop() || 'picture'));
            addFiles(files);
            return;
        }
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        if (camera) input.capture = 'environment'; else input.multiple = true;
        input.hidden = true;
        root.appendChild(input);
        input.addEventListener('change', () => { const files = [...input.files]; input.remove(); addFiles(files); });
        input.click();
    }

    async function save() {
        const name = scanFileName(state.title);
        let file = null;
        await during('Making the PDF…', async () => {
            const bytes = await buildPdf(pages.map((p) => ({ blob: keepColours ? p.original : p.cleaned, width: p.width, height: p.height })), name.replace(/\.pdf$/i, ''));
            file = new File([bytes], name, { type: 'application/pdf' });
        });
        if (!file) { render(); return; }
        closePageScan();
        try { await onSave(file); } catch (err) {
            console.warn('Scan pages: could not add the PDF:', err);
            showToast('Error attaching tab file', 'error');
        }
    }

    /** Close, Escape and a click outside: pages already made are only dropped after a second answer. */
    function leave() {
        if (pages.length && !discarding) { discarding = true; render('[data-act="keep"]'); return; }
        closePageScan();
    }

    root.addEventListener('click', async (e) => {
        if (e.target === root) { if (!pages.length && !current) closePageScan(); return; }
        const button = e.target.closest('button[data-act]');
        if (!button) return;
        const act = button.dataset.act;
        const index = Number(button.dataset.page);
        if (act === 'close') leave();
        else if (act === 'keep') { discarding = false; render(); }
        else if (act === 'discard') closePageScan();
        else if (act === 'camera' || act === 'pick') choose(act === 'camera');
        else if (act === 'use') use();
        else if (act === 'whole') { current.corners = wholeImageCorners(current.canvas); state.editor?.setCorners(current.corners); showSplit(); }
        else if (act === 'rotate') {
            const page = current;
            const canvas = rotateCanvas(page.canvas);
            await during('Finding the page…', async () => { current = { canvas, ...(await findCorners(canvas)), shot: page.shot }; });
            render('[data-act="rotate"]');
        } else if (act === 'drop-page') { current = null; error = ''; next(); }
        else if (act === 'remove') { pages.splice(index, 1); render(); }
        else if (act === 'up' || act === 'down') {
            const to = act === 'up' ? index - 1 : index + 1;
            [pages[index], pages[to]] = [pages[to], pages[index]];
            render(`[data-act="${act}"][data-page="${to}"]:not([disabled])`);
        } else if (act === 'edit') {
            const { shot } = pages[index];
            await during('Opening the page…', async () => { current = { canvas: await canvasFromImage(shot.source), corners: shot.corners, split: shot.split, shot }; });
            render();
        } else if (act === 'save') save();
    });
    root.addEventListener('change', (e) => {
        if (e.target.dataset.act === 'split') current.split = e.target.checked;
        else if (e.target.dataset.act === 'colours') { keepColours = e.target.checked; render('#pagescanColours'); }
    });
    root.addEventListener('input', (e) => { if (e.target.id === 'pagescanName') state.title = e.target.value; });

    state.onKey = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation();
            if (discarding) { discarding = false; render(); } else if (!busy) leave();
            return;
        }
        if (e.key !== 'Tab') return;
        const items = [...root.querySelectorAll('button:not([disabled]), input:not([disabled]):not([hidden])')];
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (!root.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', state.onKey, true);
    render();
    // Loaded ahead, so the first picture does not wait for it
    loadScanic().catch(() => { error = 'Could not load the scanner. Check your connection and try again.'; render(); });
}
