// customMusicModal.js
// "Add custom music" dialog: a song, exercise or PDF book that is not in the music catalog, saved to Custom Music.
// Options: title, folder (nested with "/"), tuning, string count and a book switch. A song gets its tab afterward from the tab picker; a book asks for its PDF on save.

import { openFromProvider } from './fileProviders.js';
import { showToast, showBusyToast, dismissToast } from './utils/toast.js';
import { detectFileMetadata } from './utils/tuningUtils.js';
import { isSupportedTabFile } from './utils/fileHandlingUtils.js';
import { isMpakFile } from './mpak.js';

const TUNINGS = [
    ['E Standard', 'E standard'],
    ['Drop D', 'Drop D'],
    ['Eb Standard', 'E flat standard'],
    ['D Standard', 'D standard'],
    ['Drop C', 'Drop C'],
    ['7-String Standard', '7-string standard'],
    ['7-String Drop A', '7-string drop A'],
    ['8-String Standard', '8-string standard'],
    ['Bass Standard', 'Bass standard'],
    ['5-String Bass Standard', '5-string bass standard'],
    ['6-String Bass Standard', '6-string bass standard'],
    ['Open D', 'Open D'],
    ['DADGAD', 'DADGAD']
];
const STRING_COUNTS = [['6', '6 strings'], ['7', '7 strings'], ['8', '8 strings'], ['4', '4 strings'], ['5', '5 strings']];
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * @param {object} o
 * @param {string} [o.initialTitle]
 * @param {string} [o.folderPath]  folder to start in ("A/B")
 * @param {string[]} [o.folders]   existing custom folders, offered as suggestions
 * @param {function({song: object|null, hasTab: boolean}): void} [o.onSaved]
 */
export function openCustomMusicModal({ initialTitle = '', folderPath = '', folders = [], onSaved = () => {} } = {}) {
    document.getElementById('customMusicModal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'customMusicModal';
    modal.className = 'theme-modal-backdrop';
    document.body.appendChild(modal);

    modal.innerHTML = `
    <div class="theme-modal-card cm-card" role="dialog" aria-modal="true" aria-labelledby="cmTitle">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold" id="cmTitle">Add custom music</h5>
          <div class="small text-muted">An original, an exercise or a book that is not in the MusicBrainz Catalog</div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="cmClose" aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
      </div>
      <form id="cmForm" novalidate>
        <div class="theme-modal-body cm-body">
          <div class="cm-field">
            <label class="form-label" id="cmFileLabel" for="cmPickFile">Tab file</label>
            <div class="cm-file-row">
              <button type="button" class="btn btn-sm btn-theme-outline flex-shrink-0" id="cmPickFile">Choose file</button>
              <button type="button" class="btn btn-sm btn-theme-outline flex-shrink-0" id="cmScan">Scan pages</button>
              <span class="cm-file-name text-truncate" id="cmFileName">No file chosen</span>
            </div>
            <div class="cm-hint" id="cmFileHint">Guitar Pro, PDF, text tab or .mpak</div>
          </div>
          <div class="cm-field">
            <label class="form-label" for="cmName">Title</label>
            <input type="text" class="form-control" id="cmName" value="${esc(initialTitle)}" placeholder="Major triad inversions" autocomplete="off" required>
          </div>
          <div class="cm-field">
            <label class="form-label" for="cmFolder">Folder</label>
            <input type="text" class="form-control" id="cmFolder" list="cmFolderList" value="${esc(folderPath)}" placeholder="Exercises/Technique" autocomplete="off" spellcheck="false">
            <datalist id="cmFolderList">${folders.map((f) => `<option value="${esc(f)}"></option>`).join('')}</datalist>
            <div class="cm-hint">Optional. Use a slash for subfolders. Blank puts it at the top of Custom Music.</div>
          </div>
          <div class="cm-row">
            <div class="cm-field">
              <label class="form-label" for="cmTuning">Tuning</label>
              <select class="form-select" id="cmTuning">
                <option value="">Unspecified</option>
                ${TUNINGS.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}
              </select>
            </div>
            <div class="cm-field">
              <label class="form-label" for="cmStrings">Strings</label>
              <select class="form-select" id="cmStrings">
                <option value="">Unspecified</option>
                ${STRING_COUNTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="cm-field">
            <div class="form-check form-switch cm-switch">
              <input class="form-check-input theme-switch" type="checkbox" role="switch" id="cmBook">
              <label class="form-check-label" for="cmBook">This is a book (PDF)
                <span class="cm-hint d-block">Saved to the folder as a book. Set page ranges afterward to make songs from it.</span>
              </label>
            </div>
          </div>
          <p class="small text-danger mb-0" id="cmError" role="alert" hidden></p>
        </div>
        <div class="theme-modal-footer cm-footer">
          <button type="button" class="btn btn-sm btn-theme-outline px-3" id="cmCancel">Cancel</button>
          <button type="submit" class="btn btn-sm btn-theme-primary px-4" id="cmSave">Add song</button>
        </div>
      </form>
    </div>`;

    const $ = (sel) => modal.querySelector(sel);
    const opener = document.activeElement;
    const bookEl = $('#cmBook'), saveEl = $('#cmSave'), errorEl = $('#cmError');
    const nameEl = $('#cmName'), folderEl = $('#cmFolder'), tuningEl = $('#cmTuning'), stringsEl = $('#cmStrings');
    const fileBtn = $('#cmPickFile'), fileNameEl = $('#cmFileName'), fileLabelEl = $('#cmFileLabel'), fileHintEl = $('#cmFileHint');
    let selectedFile = null;

    const showError = (msg = '') => {
        if (!errorEl) return;
        errorEl.textContent = msg;
        errorEl.hidden = !msg;
    };

    const close = () => {
        document.removeEventListener('keydown', onKey);
        modal.classList.add('is-closing');
        setTimeout(() => modal.remove(), 160);
        if (opener?.isConnected) opener.focus?.({ preventScroll: true });
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    $('#cmClose').addEventListener('click', close);
    $('#cmCancel').addEventListener('click', close);
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });

    bookEl.addEventListener('change', () => {
        saveEl.textContent = bookEl.checked ? 'Add book' : 'Add song';
        fileLabelEl.textContent = bookEl.checked ? 'Book PDF' : 'Tab file';
        fileHintEl.textContent = bookEl.checked ? 'PDF file' : 'Guitar Pro, PDF, text tab or .mpak';
        showError('');
    });

    const pickFrom = (providerId) => {
        openFromProvider(providerId, {
            title: nameEl.value.trim(),
            onFileSelected: async (file) => {
                const picked = file?.file || file;
                if (!picked) return;
                if (bookEl.checked) {
                    if (!/\.pdf$/i.test(picked.name || '')) {
                        showError('Choose a PDF file for a book.');
                        return;
                    }
                } else if (!(await isSupportedTabFile(picked))) {
                    showError('Choose a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak).');
                    return;
                }
                selectedFile = picked;
                fileNameEl.textContent = picked.name;
                fileNameEl.classList.add('has-file');
                showError('');
                if (!nameEl.value.trim()) {
                    nameEl.value = picked.name.replace(/\.[^/.]+$/, '').trim();
                }
            }
        });
    };
    fileBtn.addEventListener('click', () => pickFrom('local'));
    $('#cmScan').addEventListener('click', () => pickFrom('scan'));

    $('#cmForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        showError('');
        if (!selectedFile) {
            showError(bookEl.checked ? 'Choose a PDF file to add a book.' : 'Choose a tab file to add.');
            fileBtn.focus();
            return;
        }
        const title = nameEl.value.trim();
        if (!title) { showError('Enter a title.'); nameEl.focus(); return; }
        const folder = folderEl.value.trim().replace(/^\/+|\/+$/g, '');
        const tuning = tuningEl.value || null;
        const stringCount = stringsEl.value ? parseInt(stringsEl.value, 10) : null;
        const where = `Custom Music${folder ? ' / ' + folder : ''}`;

        const { folderLibraryOn } = await import('./folderLibraryAdd.js');
        const folderLib = folderLibraryOn();
        if (!folderLib) { showToast('Could not add that to your library', 'error'); return; }

        saveEl.disabled = true;
        await showBusyToast(`Adding "${title}"...`, 'add-tab');   // a big file takes a while to read, check and write
        try {
            if (bookEl.checked) {
                if (!/\.pdf$/i.test(selectedFile.name || '')) {
                    showError('Choose a PDF file for a book.');
                    dismissToast('add-tab');
                    saveEl.disabled = false;
                    return;
                }
                const { addBookFile, bookAddText } = await import('./folderLibraryAdd.js');
                const out = await addBookFile(selectedFile, { artistName: 'Custom Music', albumTitle: folder || 'Custom Music', name: title, tuning, stringCount });
                if (!out?.ok) { dismissToast('add-tab'); showError(bookAddText(out)); saveEl.disabled = false; return; }
                showToast(`Added "${title}" to ${where}`, 'success', 3500, 'add-tab');
                close();
                onSaved({ song: null, hasTab: true });
                return;
            }
            if (isMpakFile(selectedFile)) {
                const { addMpakFileAsSong } = await import('./folderLibraryAdd.js');
                const out = await addMpakFileAsSong(selectedFile, { isCustom: true, folderPath: folder || null });
                if (!out?.ok) throw new Error(out?.reason || 'not added');
                const { folderLibrarySong } = await import('./folderLibrarySongs.js');
                showToast(`Added "${title}" to ${where}`, 'success', 3500, 'add-tab');
                close();
                onSaved({ song: folderLibrarySong(out.path) || { id: out.path, title }, hasTab: true });
                return;
            }
            const meta = await detectFileMetadata(selectedFile, selectedFile.name).catch(() => null);
            const scoreTuning = tuning || meta?.tuning || meta?.primaryTuning || null;
            const scoreStrings = stringCount ?? meta?.stringCount ?? null;
            const out = await folderLib.addMusic({
                song: { title, isCustom: true, folderPath: folder || null, tuning: scoreTuning, stringCount: scoreStrings },
                scores: [{ name: selectedFile.name, data: new Uint8Array(await selectedFile.arrayBuffer()), tuning: scoreTuning, stringCount: scoreStrings, hasEmbeddedAudio: Boolean(meta?.hasEmbeddedAudio), ...(selectedFile.provenance ? { provenance: selectedFile.provenance } : {}) }]
            });
            if (!out?.ok) throw new Error(out?.reason || 'not added');
            const { folderLibrarySong } = await import('./folderLibrarySongs.js');
            showToast(`Added "${title}" to ${where}`, 'success', 3500, 'add-tab');
            close();
            onSaved({ song: folderLibrarySong(out.path) || { id: out.path, title }, hasTab: true });
        } catch (err) {
            console.warn('Could not add custom music:', err);
            dismissToast('add-tab');
            showError('Could not add that to your library.');
            saveEl.disabled = false;
        }
    });

    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => { fileBtn.focus(); }, 50);
}
