// pathMoveDialog.js
// Edit song, Edit album and Delete for a song of the folder library (flag on; plan: "Decided 2026-11-24 (library writes 2)": edit, move and delete are renames, moves and
// deletes in the tree). Each is two steps: the form (or the Delete button) and then a note that says exactly what will change, with a confirm button. Only the confirm button sends
// `confirmed: true` to the library (folderLibrary.planMove / applyMove / planDelete / applyDelete, storage/pathMove.js). The words come from pathMoveModel.js (tested in node).
// Never reached with the flag off: libraryEditModal.js and libraryModal.js guard with pathLibrary() before calling in.
import { getFolderLibrary } from './folderLibraryPath.js';
import { folderLibrarySong } from './folderLibrarySongs.js';
import { refreshFolderPins } from './folderLibraryPins.js';
import { followDeviceLocal } from './folderLibraryRename.js';
import { targetPath } from './storage/pathMove.js';
import { moveSummary, deleteSummary, resultText, planProblemText } from './pathMoveModel.js';
import { esc } from './pathFilesModel.js';
import { showToast } from './utils/toast.js';

const CUSTOM = 'Custom Music';

function mount({ title, subtitle }) {
    document.getElementById('pathMoveModal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'pathMoveModal';
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card cm-card" role="dialog" aria-modal="true" aria-labelledby="pmTitle">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="pmTitle">${esc(title)}</h5>
          ${subtitle ? `<div class="small text-muted">${esc(subtitle)}</div>` : ''}
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" data-close aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
      </div>
      <div class="pm-body" aria-live="polite"></div>
    </div>`;
    document.body.appendChild(modal);
    modal.style.display = 'flex';
    const opener = document.activeElement;
    const close = () => {
        document.removeEventListener('keydown', onKey, true);
        modal.classList.add('is-closing');
        setTimeout(() => modal.remove(), 160);
        if (opener?.isConnected) opener.focus?.({ preventScroll: true });
    };
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
    document.addEventListener('keydown', onKey, true);
    modal.querySelector('[data-close]').addEventListener('click', close);
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
    return { modal, body: modal.querySelector('.pm-body'), close };
}

const formHtml = (fields, error = '') => `
  <form data-form novalidate>
    <div class="theme-modal-body cm-body">
      ${fields.map((f) => `<div class="cm-field"><label class="form-label" for="pm_${f.key}">${esc(f.label)}</label>
        <input type="text" class="form-control" id="pm_${f.key}" value="${esc(f.value)}" autocomplete="off" ${f.required ? 'required' : ''}></div>`).join('')}
      ${error ? `<p class="small text-danger mb-0" role="alert">${esc(error)}</p>` : ''}
    </div>
    <div class="theme-modal-footer cm-footer">
      <button type="button" class="btn btn-sm btn-theme-outline px-3" data-close>Cancel</button>
      <button type="submit" class="btn btn-sm btn-theme-primary px-4">Save</button>
    </div>
  </form>`;

const noteHtml = (s) => `
  <div class="theme-modal-body cm-body">
    <p class="mb-2 fw-bold">${esc(s.title)}</p>
    ${s.lines.map((l) => `<p class="small text-muted mb-2">${esc(l)}</p>`).join('')}
  </div>
  <div class="theme-modal-footer cm-footer">
    <button type="button" class="btn btn-sm btn-theme-outline px-3" data-back>${esc(s.back)}</button>
    <button type="button" class="btn btn-sm btn-theme-primary px-4" data-confirm>${esc(s.confirm)}</button>
  </div>`;

/** Plans the move, shows what changes, and applies it when the person confirms. `back` returns to the form. */
async function confirmMove({ lib, from, to, title, ui, back, onDone }) {
    const plan = await lib.planMove(from, to);
    if (!plan) { showToast(resultText({}, { what: 'move' }).text, 'danger'); ui.close(); return; }
    if (!plan.ok) { back(planProblemText(plan.problems)); return; }
    ui.body.innerHTML = noteHtml(moveSummary(plan));
    ui.body.querySelector('[data-back]').addEventListener('click', () => back(''));
    const go = ui.body.querySelector('[data-confirm]');
    go.focus({ preventScroll: true });
    go.addEventListener('click', async () => {
        go.disabled = true;
        let out;
        try { out = await lib.applyMove(plan, { confirmed: true }); } catch (err) { console.warn('[Move]', err); out = { ok: false, reason: 'error' }; }
        if (out?.ok || out?.moved?.length) { try { followDeviceLocal(plan.from, plan.to); await refreshFolderPins(lib); } catch (err) { console.warn('[Move] device entries', err); } }
        const r = resultText(out, { what: 'move', title });
        showToast(r.text, r.kind);
        ui.close();
        if (out?.ok) onDone?.(plan);
    });
}

/** Edit song for a path song: title, artist and album (a Custom Music song: title and folder). Saving moves the song folder. */
export async function openPathEditSong(songId, { onSaved = () => {}, lib = getFolderLibrary() } = {}) {
    const song = folderLibrarySong(songId, lib);
    if (!lib?.enabled || !song) return false;
    const custom = song.isCustom;
    const fields = custom
        ? [{ key: 'title', label: 'Title', value: song.title, required: true }, { key: 'folder', label: 'Folder', value: song.album || '' }]
        : [{ key: 'title', label: 'Title', value: song.title, required: true }, { key: 'artist', label: 'Artist', value: song.artist, required: true }, { key: 'album', label: 'Album', value: song.album }];
    const ui = mount({ title: 'Edit song', subtitle: 'Where the song is filed in your library' });
    const show = (error = '') => {
        ui.body.innerHTML = formHtml(fields.map((f) => ({ ...f, value: ui.values?.[f.key] ?? f.value })), error);
        ui.body.querySelector('[data-close]').addEventListener('click', ui.close);
        ui.body.querySelector('input')?.focus();
        ui.body.querySelector('[data-form]').addEventListener('submit', (e) => {
            e.preventDefault();
            const v = {};
            for (const f of fields) v[f.key] = ui.body.querySelector(`#pm_${f.key}`).value.trim();
            if (fields.some((f) => f.required && !v[f.key])) { show(''); return; }
            ui.values = v;
            const to = targetPath(custom ? { artist: CUSTOM, title: v.title, folder: v.folder } : { artist: v.artist, album: v.album, title: v.title });
            confirmMove({ lib, from: songId, to, title: v.title, ui, back: show, onDone: () => { onSaved(); } });
        });
    };
    show();
    return true;
}

/** Edit album for a path album: the album title and the artist, applied by moving the album folder (every song in it moves with it). */
export async function openPathEditAlbum({ artistName, albumTitle }, { onSaved = () => {}, lib = getFolderLibrary() } = {}) {
    if (!lib?.enabled) return false;
    const custom = artistName === CUSTOM;
    const from = `${artistName}/${albumTitle}`;
    const songs = lib.listSongs().filter((v) => v.kind !== 'book' && (v.path === from || v.path.startsWith(`${from}/`)));
    if (!songs.length) { showToast('Nothing to edit in this album.', 'info'); return false; }
    const fields = custom
        ? [{ key: 'album', label: 'Folder', value: albumTitle, required: true }]
        : [{ key: 'album', label: 'Album title', value: albumTitle, required: true }, { key: 'artist', label: 'Artist', value: artistName, required: true }];
    const ui = mount({ title: 'Edit album', subtitle: `${songs.length} ${songs.length === 1 ? 'song' : 'songs'} change with it` });
    const show = (error = '') => {
        ui.body.innerHTML = formHtml(fields.map((f) => ({ ...f, value: ui.values?.[f.key] ?? f.value })), error);
        ui.body.querySelector('[data-close]').addEventListener('click', ui.close);
        ui.body.querySelector('input')?.focus();
        ui.body.querySelector('[data-form]').addEventListener('submit', (e) => {
            e.preventDefault();
            const v = {};
            for (const f of fields) v[f.key] = ui.body.querySelector(`#pm_${f.key}`).value.trim();
            if (fields.some((f) => f.required && !v[f.key])) { show(''); return; }
            ui.values = v;
            const to = custom ? targetPath({ artist: CUSTOM, title: v.album }) : targetPath({ artist: v.artist, album: v.album, title: 'x' }).split('/').slice(0, 2).join('/');
            confirmMove({ lib, from, to, title: v.album, ui, back: show, onDone: () => { onSaved(); } });
        });
    };
    show();
    return true;
}

/** Delete a path song: a note that says what goes, then the confirm button. */
export async function openPathDelete(songId, { onDeleted = () => {}, lib = getFolderLibrary() } = {}) {
    const song = folderLibrarySong(songId, lib);
    if (!lib?.enabled || !song) return false;
    const plan = await lib.planDelete(songId);
    if (!plan) return false;
    if (!plan.ok) { showToast(planProblemText(plan.problems), 'danger'); return false; }
    const ui = mount({ title: 'Delete song', subtitle: song.title });
    ui.body.innerHTML = noteHtml(deleteSummary(plan, song.title));
    ui.body.querySelector('[data-back]').addEventListener('click', ui.close);
    const go = ui.body.querySelector('[data-confirm]');
    go.addEventListener('click', async () => {
        go.disabled = true;
        let out;
        try { out = await lib.applyDelete(plan, { confirmed: true }); } catch (err) { console.warn('[Delete]', err); out = { ok: false, reason: 'error' }; }
        const r = resultText(out, { what: 'delete', title: song.title });
        showToast(r.text, r.kind);
        ui.close();
        if (out?.ok || out?.deleted?.length) onDeleted();
    });
    return true;
}
