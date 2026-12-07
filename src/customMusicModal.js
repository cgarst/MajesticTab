// customMusicModal.js
// "Add custom music" dialog: a song, exercise or PDF book that is not in the music catalog, saved to Custom Music.
// Options: title, folder (nested with "/") and a book switch. A song gets its tab afterward from the tab picker; a book asks for its PDF on save.

import { openFromProvider } from './fileProviders.js';
import { showToast } from './utils/toast.js';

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
          <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="cmTitle">Add custom music</h5>
          <div class="small text-muted">An original, an exercise or a book that is not in the catalog</div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="cmClose" aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
      </div>
      <form id="cmForm" novalidate>
        <div class="theme-modal-body cm-body">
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
          <div class="cm-field">
            <div class="form-check form-switch cm-switch">
              <input class="form-check-input theme-switch" type="checkbox" role="switch" id="cmBook">
              <label class="form-check-label" for="cmBook">This is a book (PDF)
                <span class="cm-hint d-block">Saved to the folder as a book. Set page ranges afterward to make songs from it.</span>
              </label>
            </div>
          </div>
        </div>
        <div class="theme-modal-footer cm-footer">
          <button type="button" class="btn btn-sm btn-theme-outline px-3" id="cmCancel">Cancel</button>
          <button type="submit" class="btn btn-sm btn-theme-primary px-4" id="cmSave">Add song</button>
        </div>
      </form>
    </div>`;

    const $ = (sel) => modal.querySelector(sel);
    const bookEl = $('#cmBook'), saveEl = $('#cmSave');
    const nameEl = $('#cmName'), folderEl = $('#cmFolder');

    const close = () => {
        document.removeEventListener('keydown', onKey);
        modal.classList.add('is-closing');
        setTimeout(() => modal.remove(), 160);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    $('#cmClose').addEventListener('click', close);
    $('#cmCancel').addEventListener('click', close);
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });

    bookEl.addEventListener('change', () => { saveEl.textContent = bookEl.checked ? 'Choose PDF' : 'Add song'; });

    $('#cmForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const title = nameEl.value.trim();
        if (!title) { nameEl.focus(); return; }
        const folder = folderEl.value.trim().replace(/^\/+|\/+$/g, '');
        const where = `Custom Music${folder ? ' / ' + folder : ''}`;

        const { folderLibraryOn } = await import('./folderLibraryAdd.js');
        const folderLib = folderLibraryOn();
        if (!folderLib) { showToast('Could not add that to your library', 'error'); return; }
        if (bookEl.checked) {   // the PDF becomes a book folder under Custom Music, named as typed
            openFromProvider('local', {
                onFileSelected: async (file) => {
                    const picked = file?.file || file;
                    if (!/\.pdf$/i.test(picked?.name || '')) { showToast('Choose a PDF to add a book.', 'warning'); return; }
                    try {
                        const { addBookFile, bookAddText } = await import('./folderLibraryAdd.js');
                        const out = await addBookFile(picked, { artistName: 'Custom Music', albumTitle: folder || 'Custom Music', name: title });
                        if (!out?.ok) { showToast(bookAddText(out), 'error'); return; }
                        showToast(`Added "${title}" to ${where}`, 'success');
                        close();
                        onSaved({ song: null, hasTab: true });
                    } catch (err) {
                        console.warn('Could not add book:', err);
                        showToast('Could not add that to your library', 'error');
                    }
                }
            });
            return;
        }
        // A song folder under Custom Music with song.json; its tab is added next (the picker)
        try {
            const out = await folderLib.addMusic({ song: { title, isCustom: true, folderPath: folder || null } });
            if (!out?.ok) throw new Error(out?.reason || 'not added');
            const { folderLibrarySong } = await import('./folderLibrarySongs.js');
            showToast(`Added "${title}" to ${where}`, 'success');
            close();
            onSaved({ song: folderLibrarySong(out.path) || { id: out.path, title }, hasTab: false });
        } catch (err) {
            console.warn('Could not add custom music:', err);
            showToast('Could not add that to your library', 'error');
        }
    });

    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => { nameEl.focus(); nameEl.select(); }, 50);
}
