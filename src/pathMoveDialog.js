// pathMoveDialog.js
// Edit song, Edit album and Delete for a song of the folder library (plan: "Decided 2026-11-24 (library writes 2)": edit, move and delete are renames, moves and
// deletes in the tree). Each is two steps: the form (or the Delete button) and then a note that says exactly what will change, with a confirm button. Only the confirm button sends
// `confirmed: true` to the library (folderLibrary.planMove / applyMove / planDelete / applyDelete, storage/pathMove.js). The words come from pathMoveModel.js (tested in node).
// Never reached where this device keeps no library: libraryEditModal.js and libraryModal.js guard with pathLibrary() before calling in.
import { getFolderLibrary } from './folderLibraryPath.js';
import { folderLibrarySong, sliceOf } from './folderLibrarySongs.js';
import { refreshFolderPins } from './folderLibraryPins.js';
import { followDeviceLocal } from './folderLibraryRename.js';
import { targetPath } from './storage/pathMove.js';
import { moveSummary, combineSummary, deleteSummary, deleteBookSummary, resultText, planProblemText, parseFacts, factsChanged, FACTS_NOT_SAVED, NAMES_NOT_SAVED } from './pathMoveModel.js';
import { esc } from './pathFilesModel.js';
import { showToast } from './utils/toast.js';

const CUSTOM = 'Custom Music';

export function mountDialog({ title, subtitle }) {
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

export const noteHtml = (s) => `
  <div class="theme-modal-body cm-body">
    <p class="mb-2 fw-bold">${esc(s.title)}</p>
    ${s.lines.map((l) => `<p class="small text-muted mb-2">${esc(l)}</p>`).join('')}
  </div>
  <div class="theme-modal-footer cm-footer">
    <button type="button" class="btn btn-sm btn-theme-outline px-3" data-back>${esc(s.back)}</button>
    <button type="button" class="btn btn-sm ${s.danger ? 'btn-theme-danger' : 'btn-theme-primary'} px-4" data-confirm>${esc(s.confirm)}</button>
  </div>`;

/** Plans the move, shows what changes, and applies it when the person confirms. `back` returns to the form. */
async function confirmMove({ lib, from, to, title, ui, back, onDone, before = null, undo = null, books = false }) {
    let plan = await lib.planMove(from, to, { books });
    if (!plan) { showToast(resultText({}, { what: 'move' }).text, 'danger'); ui.close(); return; }
    if (!plan.ok) { back(planProblemText(plan.problems)); return; }
    ui.body.innerHTML = noteHtml(moveSummary(plan));
    ui.body.querySelector('[data-back]').addEventListener('click', () => back(''));
    const go = ui.body.querySelector('[data-confirm]');
    go.focus({ preventScroll: true });
    go.addEventListener('click', async () => {
        go.disabled = true;
        if (before) {   // the track number and year are written first (into the song's own song.json, which then moves with the folder); a failure stops the move. The write changes song.json, so the plan is made again
            if (!(await before())) { ui.close(); return; }
            plan = await lib.planMove(from, to, { books });
            if (!plan?.ok) { showToast(plan ? planProblemText(plan.problems) : resultText({}, { what: 'move' }).text, 'error'); ui.close(); return; }
        }
        let out;
        try { out = await lib.applyMove(plan, { confirmed: true }); } catch (err) { console.warn('[Move]', err); out = { ok: false, reason: 'error' }; }
        if (out?.ok || out?.moved?.length) { try { followDeviceLocal(plan.from, plan.to); await refreshFolderPins(lib); } catch (err) { console.warn('[Move] device entries', err); } }
        // what `before` wrote is put back when nothing moved (a move that left files behind keeps its writes, the files are where the result says)
        if (!out?.ok && !out?.moved?.length && !out?.stuck?.length && undo) { try { await undo(); } catch (err) { console.warn('[Move] undo', err); } }
        const r = resultText(out, { what: 'move', title });
        showToast(r.text, r.kind);
        ui.close();
        if (out?.ok) onDone?.(plan);
    });
}

/** The second step of Edit song when another song has the name: what combining them does, applied on confirm. False when the two cannot be combined. */
async function confirmCombine({ lib, from, into, title, typed, ui, back, onDone }) {
    const plan = await lib.planCombine?.(from, into);
    if (!plan?.ok) return false;
    ui.body.innerHTML = noteHtml(combineSummary(plan, title));
    ui.body.querySelector('[data-back]').addEventListener('click', () => back(''));
    const go = ui.body.querySelector('[data-confirm]');
    go.focus({ preventScroll: true });
    go.addEventListener('click', async () => {
        go.disabled = true;
        let out;
        try { out = await lib.applyCombine(plan, { confirmed: true, typed }); } catch (err) { console.warn('[Combine]', err); out = { ok: false, reason: 'error' }; }
        if (out?.ok) { try { followDeviceLocal(plan.from, plan.to); await refreshFolderPins(lib); } catch (err) { console.warn('[Combine] device entries', err); } }
        const r = resultText(out, { what: 'move', title });
        showToast(out?.ok ? `Combined into "${title}".` : r.text, r.kind);
        ui.close();
        if (out?.ok) onDone?.();
    });
    return true;
}

/** Writes the track number and year of a path song; a failure shows FACTS_NOT_SAVED (same style as the other failed writes) and answers false. */
async function saveFacts(lib, songId, facts) {
    let out = null;
    try { out = await lib.setSongFacts(songId, facts); } catch (err) { console.warn('[Edit song]', err); }
    if (!out?.ok) { showToast(FACTS_NOT_SAVED, 'error'); return false; }
    return true;
}

/**
 * Edit song for a path song: title, artist, album (a Custom Music song: title and folder), CD number (a multi-disc album), track number and year. A changed name moves the song folder after a note that says what
 * changes; the track number and year are written to song.json (ifVersion, base taken when the song opened) and, when the name also changed, before the move. Only the track number
 * and year changed: written at once, no second step.
 */
export async function openPathEditSong(songId, { onSaved = () => {}, lib = getFolderLibrary() } = {}) {
    const song = folderLibrarySong(songId, lib);
    if (!lib?.enabled || !song) return false;
    if (lib.noteOpened) { try { await lib.noteOpened(songId); } catch { /* the write reads the file itself */ } }
    const custom = song.isCustom;
    const facts = [{ key: 'track', label: 'Track number', value: song.trackNumber ?? '' }, { key: 'year', label: 'Year', value: song.year ?? '' }];
    // An album with songs past the first disc also asks which CD this song is on
    const fold = (s) => String(s ?? '').normalize('NFC').toLowerCase();
    const multiDisc = !custom && Boolean(song.album) && (lib.listSongs?.() || []).some((s) => s.disc > 1 && fold(s.artist) === fold(song.artist) && fold(s.album) === fold(song.album));
    if (multiDisc) facts.unshift({ key: 'disc', label: 'CD number', value: song.mediumNumber ?? 1 });
    const slice = sliceOf(songId);   // a slice stays in its book's folder: only its title can change its place
    const fields = [...(slice
        ? [{ key: 'title', label: 'Title', value: song.title, required: true }]
        : custom
        ? [{ key: 'title', label: 'Title', value: song.title, required: true }, { key: 'folder', label: 'Folder', value: song.album || '' }]
        : [{ key: 'title', label: 'Title', value: song.title, required: true }, { key: 'artist', label: 'Artist', value: song.artist, required: true }, { key: 'album', label: 'Album', value: song.album }]), ...facts];
    const ui = mountDialog({ title: 'Edit song', subtitle: 'Where the song is filed in your library' });
    const show = (error = '') => {
        ui.body.innerHTML = formHtml(fields.map((f) => ({ ...f, value: ui.values?.[f.key] ?? f.value })), error);
        ui.body.querySelector('[data-close]').addEventListener('click', ui.close);
        ui.body.querySelector('input')?.focus();
        ui.body.querySelector('[data-form]').addEventListener('submit', async (e) => {
            e.preventDefault();
            const v = {};
            for (const f of fields) v[f.key] = ui.body.querySelector(`#pm_${f.key}`).value.trim();
            ui.values = v;
            if (fields.some((f) => f.required && !v[f.key])) { show(''); return; }
            const parsed = parseFacts({ track: v.track, year: v.year, disc: v.disc });
            if (parsed.error) { show(parsed.error); return; }
            const changed = factsChanged(parsed, song);
            const to = slice ? `${slice.parent}/${targetPath({ artist: CUSTOM, title: v.title }).split('/').pop()}` : targetPath(custom ? { artist: CUSTOM, title: v.title, folder: v.folder } : { artist: v.artist, album: v.album, title: v.title });
            // a name that song.json carries (a song with no file, or a real name the folder cannot hold) is renamed with the folder, else the list keeps showing the old one
            const names = slice || custom ? { title: v.title } : { title: v.title, artist: v.artist, album: v.album };
            // Another song already has this name (its folder, or what the list shows for it): offer to make the two one. Not for a Save that only changes the track or year
            const key = (s) => String(s ?? '').normalize('NFC').toLowerCase();
            const renaming = Object.keys(names).some((k) => names[k] && names[k] !== (song[k] || ''));
            if (!slice && (renaming || !changed)) {
                const twin = (lib.listSongs?.() || []).find((s) => s.kind !== 'book' && s.path !== songId && (key(s.path) === key(to)
                    || (key(s.title) === key(v.title) && key(s.artist) === key(custom ? song.artist : v.artist) && key(s.album) === key(custom ? v.folder : v.album))));
                if (twin && (await confirmCombine({ lib, from: songId, into: twin.path, title: v.title, typed: { ...(changed ? parsed : {}), names }, ui, back: show, onDone: onSaved }))) return;
            }
            if (to === songId) {   // the folder stays: the track number, the year, or a name only song.json can hold ("Why" to "Why?")
                const renamed = Object.keys(names).some((k) => names[k] && names[k] !== (song[k] || ''));
                if (changed || renamed) {
                    if (!(await saveFacts(lib, songId, { ...(changed ? parsed : {}), ...(renamed ? { names } : {}) }))) { ui.close(); return; }
                    showToast(`Saved "${v.title}"`, 'success');
                    onSaved();
                }
                ui.close();
                return;
            }
            const withNames = lib.getSong?.(songId)?.hasSongJson === true || Object.values(names).some((n) => n && targetPath({ artist: CUSTOM, title: n }) !== `${CUSTOM}/${n.normalize('NFC')}`);
            const write = { ...(changed ? parsed : {}), ...(withNames ? { names } : {}) };
            confirmMove({ lib, from: songId, to, title: v.title, ui, back: show, onDone: () => { onSaved(); }, before: changed || withNames ? () => saveFacts(lib, songId, write) : null });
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
    const years = [...new Set(songs.map((s) => s.year).filter(Boolean))];
    const fields = custom
        ? [{ key: 'album', label: 'Folder', value: albumTitle, required: true }]
        : [{ key: 'album', label: 'Album title', value: albumTitle, required: true }, { key: 'artist', label: 'Artist', value: artistName, required: true }, { key: 'year', label: 'Year', value: years.length === 1 ? years[0] : '' }];
    const ui = mountDialog({ title: 'Edit album', subtitle: `${songs.length} ${songs.length === 1 ? 'song' : 'songs'} change with it` });
    const show = (error = '') => {
        ui.body.innerHTML = formHtml(fields.map((f) => ({ ...f, value: ui.values?.[f.key] ?? f.value })), error);
        ui.body.querySelector('[data-close]').addEventListener('click', ui.close);
        ui.body.querySelector('input')?.focus();
        ui.body.querySelector('[data-form]').addEventListener('submit', async (e) => {
            e.preventDefault();
            const v = {};
            for (const f of fields) v[f.key] = ui.body.querySelector(`#pm_${f.key}`).value.trim();
            if (fields.some((f) => f.required && !v[f.key])) { show(''); return; }
            ui.values = v;
            // the album's year goes to every song in it; an empty field leaves each song's year as it is
            const parsedYear = custom || !v.year ? { year: undefined } : parseFacts({ year: v.year });
            if (parsedYear.error) { show(parsedYear.error); return; }
            const year = parsedYear.year === null ? undefined : parsedYear.year;
            const yearChanged = year !== undefined && songs.some((s) => (s.year ?? null) !== year);
            const to = custom ? targetPath({ artist: CUSTOM, title: v.album }) : targetPath({ artist: v.artist, album: v.album, title: 'x' }).split('/').slice(0, 2).join('/');
            if (to === from) {   // only the year can have changed
                if (yearChanged) {
                    const r = await lib.setSongNames(songs.map((s) => ({ path: s.path, year })));
                    if (r && !r.ok) { showToast(FACTS_NOT_SAVED, 'error'); ui.close(); return; }
                    showToast(`Saved "${v.album}"`, 'success');
                    onSaved();
                }
                ui.close();
                return;
            }
            // an album of a real artist: the album and artist names that its songs' song.json files carry follow the folder, written as one batch before the move and put back when the move fails
            const named = custom ? [] : songs.filter((s) => lib.getSong?.(s.path)?.hasSongJson === true);
            const writeAll = async (items) => lib.setSongNames(items);
            // what is written before the move: the names song.json carries, and the album's year when it changed; put back as it was when the move fails
            const targets = custom ? [] : songs.filter((s) => named.includes(s) || yearChanged);
            const forward = targets.map((s) => ({ path: s.path, ...(named.includes(s) ? { names: { artist: v.artist, album: v.album } } : {}), ...(yearChanged ? { year } : {}) }));
            const backward = (paths) => targets.filter((s) => !paths || paths.includes(s.path)).map((s) => ({ path: s.path, ...(named.includes(s) ? { names: { artist: s.artist, album: s.album } } : {}), ...(yearChanged ? { year: s.year ?? null } : {}) }));
            const before = async () => {
                const r = await writeAll(forward);
                if (!r || r.ok) return true;
                if (r.done.length) await writeAll(backward(r.done));
                showToast(NAMES_NOT_SAVED, 'error');
                return false;
            };
            const undo = () => writeAll(backward());
            confirmMove({
                lib, from, to, title: v.album, ui, back: show, onDone: () => { onSaved(); }, books: true,   // the album's books move with it
                before: targets.length ? before : null,
                undo: targets.length ? undo : null,
            });
        });
    };
    show();
    return true;
}

/** Move a folder library book (with the songs made from its pages) into another album's Books folder: the move note, then the confirm button. */
export async function openPathMoveBook(bookPath, toAlbumPath, { title = '', onMoved = () => {}, lib = getFolderLibrary() } = {}) {
    if (!lib?.enabled) return false;
    const name = bookPath.slice(bookPath.lastIndexOf('/') + 1);
    const ui = mountDialog({ title: 'Move book', subtitle: title || name });
    await confirmMove({ lib, from: bookPath, to: `${toAlbumPath}/Books/${name}`, title: title || name, ui, back: (err) => { if (err) showToast(err, 'danger'); ui.close(); }, onDone: onMoved, books: true });
    return true;
}

/** Remove a folder library book: a note that names the songs made from its pages, then the confirm button. */
export async function openPathDeleteBook(bookPath, { title = '', onDeleted = () => {}, lib = getFolderLibrary() } = {}) {
    if (!lib?.enabled) return false;
    const name = title || bookPath.slice(bookPath.lastIndexOf('/') + 1);
    const plan = await lib.planDelete(bookPath, { book: true });
    if (!plan) return false;
    if (!plan.ok) { showToast(planProblemText(plan.problems), 'danger'); return false; }
    const ui = mountDialog({ title: 'Remove book', subtitle: name });
    ui.body.innerHTML = noteHtml(deleteBookSummary(plan, name));
    ui.body.querySelector('[data-back]').addEventListener('click', ui.close);
    const go = ui.body.querySelector('[data-confirm]');
    go.addEventListener('click', async () => {
        go.disabled = true;
        let out;
        try { out = await lib.applyDelete(plan, { confirmed: true }); } catch (err) { console.warn('[Remove book]', err); out = { ok: false, reason: 'error' }; }
        const r = resultText(out, { what: 'delete', title: name });
        showToast(out?.ok ? `Removed "${name}".` : r.text, r.kind);
        ui.close();
        if (out?.ok || out?.deleted?.length) onDeleted();
    });
    return true;
}

/** Delete a path song: a note that says what goes, then the confirm button. */
export async function openPathDelete(songId, { onDeleted = () => {}, lib = getFolderLibrary() } = {}) {
    const song = folderLibrarySong(songId, lib);
    if (!lib?.enabled || !song) return false;
    const plan = await lib.planDelete(songId);
    if (!plan) return false;
    if (!plan.ok) { showToast(planProblemText(plan.problems), 'danger'); return false; }
    const ui = mountDialog({ title: 'Delete song', subtitle: song.title });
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
