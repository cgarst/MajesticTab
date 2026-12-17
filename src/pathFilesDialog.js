// pathFilesDialog.js
// The two screens of the folder library's housekeeping (plan: song-folder-library-plan.md, stage 5): "Manage files" for a song opened by path, and the
// library's "Needs attention" list. Both read through the flag-gated library (`folderLibrary.manage` / `upkeep`) and write only through `folderLibrary.housekeep`,
// which goes to the library's own IndexedDB store. The words and rows come from pathFilesModel.js (tested in node); this file is the DOM and the click handling.
// Nothing is deleted or moved without a second step: the action opens a note and a Cancel and a confirm button, and only the confirm button sends `confirmed: true`.
// Never reached where this device keeps no library: songFilesDialog.js and the Settings row guard before calling in.
import { getFolderLibrary } from './folderLibraryPath.js';
import { showToast } from './utils/toast.js';
import { songSections, attentionSections, attentionText, sectionsHtml, rowHtml, failText, removeRecordingText, ROLE_LABEL, setInstrument, plural, esc } from './pathFilesModel.js';
import { getInstrumentMode } from './utils/tuningUtils.js';

function mount({ id, labelId, title, subtitle }) {
    document.getElementById(id)?.remove();
    const modal = document.createElement('div');
    modal.id = id;
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card sf-card" role="dialog" aria-modal="true" aria-labelledby="${labelId}">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="${labelId}">${esc(title)}</h5>
          ${subtitle ? `<div class="small text-muted sf-subtitle" title="${esc(subtitle)}">${esc(subtitle)}</div>` : ''}
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" data-close aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
      </div>
      <div class="theme-modal-body sf-body" aria-live="polite"></div>
    </div>`;
    document.body.appendChild(modal);
    modal.style.display = 'flex';
    const opener = document.activeElement;
    const body = modal.querySelector('.sf-body');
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
    return { modal, body };
}

const dataOf = (btn) => { try { return JSON.parse(btn.dataset.d || '{}'); } catch { return {}; } };

/**
 * Renders the dialog body while preserving scrollTop, and updates single-row pending states
 * in place so clicking Delete/Assign/Cancel does not reload the list or jump to the top.
 */
function createDialogRenderer({ body, state, getSections, render, focusSelector }) {
    const findRowData = (rid) => getSections().flatMap((s) => s.rows).find((r) => r.id === rid);
    const findRowEl = (rid) => [...body.querySelectorAll('.sf-row')].find((li) => li.dataset.rid === rid);

    const paint = () => {
        const scroll = body.scrollTop;
        body.innerHTML = render();
        body.scrollTop = scroll;
        body.querySelector(focusSelector)?.focus?.({ preventScroll: true });
    };

    const replaceRow = (rid) => {
        const r = findRowData(rid);
        const el = findRowEl(rid);
        if (!r || !el) return null;
        const tpl = document.createElement('template');
        tpl.innerHTML = rowHtml(r, state);
        const fresh = tpl.content.firstElementChild;
        if (!fresh) return null;
        el.replaceWith(fresh);
        return fresh;
    };

    const setPending = (next) => {
        const prevRid = state.pending?.rid;
        const nextRid = next?.rid;
        const prevIsRow = Boolean(prevRid && !prevRid.startsWith('#'));
        const nextIsRow = Boolean(nextRid && !nextRid.startsWith('#'));
        state.pending = next;
        if ((next && !nextIsRow) || (prevRid && !prevIsRow)) { paint(); return; }
        let updated = null;
        if (prevIsRow && prevRid !== nextRid) replaceRow(prevRid);
        if (nextIsRow) updated = replaceRow(nextRid);
        if ((prevIsRow && !prevRid) || (nextIsRow && !updated)) { paint(); return; }
        updated?.querySelector(focusSelector)?.focus?.({ preventScroll: true });
    };

    return { paint, setPending };
}

/** Manage files for a song opened by path. Does nothing where this device keeps no library or for an unknown song. */
export async function openPathFilesDialog(path, { onChanged = null, lib = getFolderLibrary() } = {}) {
    setInstrument(getInstrumentMode());
    if (!lib?.enabled || !lib.manage(path)) return false;
    const view = lib.getSong(path);
    const { body } = mount({ id: 'songFilesModal', labelId: 'sfTitle', title: 'Files', subtitle: `${view?.title || path}${view?.artist ? ` · ${view.artist}` : ''}` });
    const state = { pending: null, chosen: null, selected: new Set() };
    let sections = [], data = null, upkeep = null, busy = false;

    async function load() {
        const prev = lib.getSong(path);
        const prevKey = prev ? `${prev.scores?.length ?? 0}:${prev.recordings?.length ?? 0}` : '';
        await lib.refresh();
        const next = lib.getSong(path);
        const nextKey = next ? `${next.scores?.length ?? 0}:${next.recordings?.length ?? 0}` : '';
        if (prevKey !== nextKey) onChanged?.();
        data = lib.manage(path);
        upkeep = await lib.upkeep();
        sections = data ? songSections(data, (upkeep?.rows || []).filter((r) => r.folder === path)) : [];
        for (const r of [...state.selected]) if (!data?.unmapped.audio.some((a) => a.rel === r)) state.selected.delete(r);
        paint();
    }
    const { paint, setPending } = createDialogRenderer({
        body,
        state,
        getSections: () => sections,
        render: () => sectionsHtml(sections, state) || '<p class="sf-empty">Nothing to manage here.</p>',
        focusSelector: '[data-act="assign-go"], .sf-confirm [data-act]',
    });
    const rowOf = (btn) => { const li = btn.closest('.sf-row'); return li ? sections.flatMap((s) => s.rows).find((r) => r.id === li.dataset.rid) : null; };
    const run = async (fn, okText, after) => {
        busy = true;
        try {
            const out = await fn();
            if (out?.ok) { showToast(okText(out), 'success'); onChanged?.(); } else showToast(failText(out), 'danger');
            state.pending = null; state.chosen = null; after?.(out);
        } catch (err) { console.warn('[Manage files]', err); showToast('Could not do that. Nothing was changed.', 'danger'); state.pending = null; }
        busy = false;
        await load();
    };

    body.addEventListener('change', (e) => {
        if (e.target.name === 'pfRole') { state.chosen = e.target.value; const go = body.querySelector('[data-act="assign-go"]'); if (go) go.disabled = false; return; }
        if (e.target.dataset?.act === 'tick') {
            const r = rowOf(e.target);
            if (r) { if (e.target.checked) state.selected.add(r.rel); else state.selected.delete(r.rel); paint(); }
        }
    });

    body.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn || busy) return;
        const act = btn.dataset.act, d = dataOf(btn), row = rowOf(btn);
        if (act === 'cancel') { state.chosen = null; setPending(null); return; }
        if (act === 'assign' && row) { state.chosen = null; setPending({ rid: row.id, act: 'assign', rel: row.rel }); return; }
        if (act === 'assign-go' && state.pending?.rel && state.chosen) {
            const { rel } = state.pending, role = state.chosen;
            return run(() => lib.housekeep('assign', path, { rel, role }), () => `Assigned as ${ROLE_LABEL[role].toLowerCase()}`);
        }
        if (act === 'ignore' && row) return run(() => lib.housekeep('ignore', path, { rel: row.rel }), () => 'Ignored. The file stays where it is.');
        if (act === 'stemset') { setPending({ rid: '#stemset', act: 'stemset', text: `Moves ${plural(state.selected.size, 'file', 'files')} into a new folder called Stems in this song and lists them there. Each copy is checked before the original is removed.` }); return; }
        if (act === 'stemset-go') {
            const rels = [...state.selected];
            return run(() => lib.housekeep('stemSet', path, { rels, confirmed: true }), (o) => `Made a stem set in ${o.dir}`, () => state.selected.clear());
        }
        if (act === 'delete' && row) { setPending({ rid: row.id, act: 'delete', label: `Delete ${row.name}`, text: 'Deletes this file from the folder library. This cannot be undone.', confirm: 'Delete', go: 'delete-go', danger: true, paths: d.paths }); return; }
        if (act === 'remove-tab' && row) {
            const text = d.kind === 'book' ? 'Removes this page range from the song. The book PDF stays.' : 'Deletes this tab from the folder library. This cannot be undone.';
            setPending({ rid: row.id, act: 'remove-tab', label: `Delete ${row.name}`, text, confirm: 'Delete', go: 'remove-tab-go', danger: true, scoreIds: [d.scoreId] });
            return;
        }
        if (act === 'remove-tab-go' && state.pending?.scoreIds) {
            const scoreIds = state.pending.scoreIds;
            return run(() => lib.housekeep('removeScores', path, { scoreIds, confirmed: true }), (o) => (o.kept?.length ? 'Deleted. A file that changed meanwhile was kept.' : 'Deleted'));
        }
        if (act === 'remove-pack' && row) {
            setPending({ rid: row.id, act: 'remove-pack', label: `Delete ${row.name}`, text: 'Deletes this pack file from the song folder, along with its tabs, recordings and mappings. This cannot be undone.', confirm: 'Delete', go: 'remove-pack-go', danger: true, rels: [d.rel] });
            return;
        }
        if (act === 'remove-pack-go' && state.pending?.rels) {
            const rels = state.pending.rels;
            return run(() => lib.housekeep('removePacks', path, { rels, confirmed: true }), (o) => (o.kept?.length ? 'Deleted. A file that changed meanwhile was kept.' : 'Deleted'));
        }
        if (act === 'remove-audio' && row) { setPending({ rid: row.id, act: 'remove-audio', label: `Delete ${row.name}`, text: 'Deletes this audio file from the folder library. This cannot be undone.', confirm: 'Delete', go: 'remove-audio-go', danger: true, rels: [row.rel] }); return; }
        if (act === 'remove-audio-go' && state.pending?.rels) {
            const rels = state.pending.rels;
            return run(() => lib.housekeep('removeUnmapped', path, { rels, confirmed: true }), (o) => (o.kept?.length ? 'Deleted. A file that changed meanwhile was kept.' : 'Deleted'));
        }
        if (act === 'section-delete') {
            const sec = sections.find((s) => s.key === btn.dataset.section);
            if (!sec) return;
            if (sec.key === 'tabs') {
                const scoreIds = sec.rows.map((r) => r.acts.find((a) => a.act === 'remove-tab')?.data?.scoreId).filter(Boolean);
                if (!scoreIds.length) return;
                state.pending = { rid: '#section:tabs', act: 'remove-tab', label: 'Delete all tabs', text: `Deletes all ${plural(scoreIds.length, 'tab', 'tabs')} from this song. The song keeps its audio.`, confirm: 'Delete', go: 'remove-tab-go', danger: true, scoreIds };
                paint();
            } else if (sec.key === 'audio') {
                const rels = sec.rows.map((r) => r.rel);
                if (!rels.length) return;
                state.pending = { rid: '#section:audio', act: 'remove-audio', label: 'Delete all unassigned audio', text: `Deletes all ${plural(rels.length, 'unassigned audio file', 'unassigned audio files')} from the folder library. This cannot be undone.`, confirm: 'Delete', go: 'remove-audio-go', danger: true, rels };
                paint();
            } else if (sec.key === 'other') {
                const paths = sec.rows.flatMap((r) => r.acts.find((a) => a.act === 'delete')?.data?.paths || []);
                if (!paths.length) return;
                state.pending = { rid: '#section:other', act: 'delete', label: 'Delete all other files', text: `Deletes all ${plural(paths.length, 'file', 'files')} in Other files from the folder library. This cannot be undone.`, confirm: 'Delete', go: 'delete-go', danger: true, paths };
                paint();
            } else if (sec.key === 'recordings') {
                const recordingIds = sec.rows.flatMap((r) => {
                    const da = r.acts.find((a) => a.act === 'remove-rec')?.data;
                    return da?.recordings || (da?.recording ? [da.recording] : []);
                });
                if (!recordingIds.length) return;
                state.pending = { rid: '#section:recordings', act: 'remove-rec', label: 'Delete all added recordings', text: `Removes all ${plural(sec.rows.length, 'added recording', 'added recordings')} with their files and mappings from the song. This cannot be undone.`, confirm: 'Delete', go: 'remove-rec-go', danger: true, recordings: recordingIds };
                paint();
            } else if (sec.key === 'packs') {
                const rels = sec.rows.map((r) => r.acts.find((a) => a.act === 'remove-pack')?.data?.rel).filter(Boolean);
                if (!rels.length) return;
                state.pending = { rid: '#section:packs', act: 'remove-pack', label: 'Delete all packs', text: `Deletes all ${plural(rels.length, 'pack file', 'pack files')} from this song folder, along with their tabs, recordings and mappings. This cannot be undone.`, confirm: 'Delete', go: 'remove-pack-go', danger: true, rels };
                paint();
            }
            return;
        }
        if (act === 'delete-go' && state.pending?.paths) {
            const paths = state.pending.paths;
            return run(() => lib.housekeep('delete', null, { paths, confirmed: true }), () => 'Deleted');
        }
        if (act === 'keep') {
            const r = (upkeep?.rows || []).find((x) => x.id === d.rowId);
            const a = r?.actions.find((x) => x.action === 'keep');
            if (!a) return;
            return run(() => lib.housekeep('keepRow', null, { row: r, action: a }), () => 'Kept. It will not be listed again.');
        }
        if (act === 'relink') {
            const m = data.unmapped.missing.find((x) => x.recording === d.recording && x.path === d.from);
            const c = m?.relink[d.i];
            if (!c) return;
            if (c.needsMove) { setPending({ rid: row.id, act: 'relink', label: 'Move and relink', text: `Moves ${c.path.slice(c.path.lastIndexOf('/') + 1)} into this song and points the recording at it. The copy is checked before the original is removed.`, confirm: 'Move and relink', go: 'relink-go', cand: { recording: d.recording, from: d.from, to: { path: c.path, size: c.size, unfiled: true } } }); return; }
            return run(() => lib.housekeep('relink', path, { recordingId: m.recording, from: m.path, to: { path: c.path, size: c.size } }), () => 'Relinked');
        }
        if (act === 'relink-go' && state.pending?.cand) {
            const c = state.pending.cand;
            return run(() => lib.housekeep('relink', path, { recordingId: c.recording, from: c.from, to: c.to, confirmed: true }), () => 'Moved and relinked');
        }
        if (act === 'remove-rec' && row) { setPending({ rid: row.id, act: 'remove-rec', label: `Remove ${row.name}`, text: removeRecordingText(d), confirm: 'Remove', go: 'remove-rec-go', danger: true, recording: d.recording, recordings: d.recordings }); return; }
        if (act === 'remove-rec-go' && (state.pending?.recording || state.pending?.recordings)) {
            const { recording: recordingId, recordings: recordingIds } = state.pending;
            return run(() => lib.housekeep('removeRecording', path, { recordingId, recordingIds, confirmed: true }), (o) => (o.kept?.length ? 'Removed. A file that changed meanwhile was kept.' : 'Removed'));
        }
        if (act === 'remove-missing' && row) { setPending({ rid: row.id, act: 'remove-missing', label: `Remove ${row.name}`, text: 'Removes this entry from the song. The file is already gone; nothing else changes.', confirm: 'Remove', go: 'remove-missing-go', danger: true, cand: { recording: d.recording, from: d.from } }); return; }
        if (act === 'remove-missing-go' && state.pending?.cand) {
            const c = state.pending.cand;
            return run(() => lib.housekeep('removeMissing', path, { recordingId: c.recording, path: c.from, confirmed: true }), () => 'Removed from the song');
        }
        if (act === 'remove-missing-sync' && row) { setPending({ rid: row.id, act: 'remove-missing-sync', label: `Remove ${row.name}`, text: 'Removes this mapping from the song. The file is already gone; nothing else changes.', confirm: 'Remove', go: 'remove-missing-sync-go', danger: true, file: d.file }); return; }
        if (act === 'remove-missing-sync-go' && state.pending?.file) {
            const { file } = state.pending;
            return run(() => lib.housekeep('removeMissingSync', path, { file, confirmed: true }), () => 'Removed from the song');
        }
        if (act === 'move-in' && row) { setPending({ rid: row.id, act: 'move', label: `Move ${row.name}`, text: 'Moves this file into the song folder.', confirm: 'Move', go: 'move-go', files: [d.path] }); return; }
        if (act === 'move-go' && state.pending?.files) {
            const files = state.pending.files;
            return run(() => lib.housekeep('moveUnfiled', null, { files, folder: path, confirmed: true }), () => 'Moved into this song');
        }
    });

    await load();
    return true;
}

/** The library's Needs attention list. Does nothing where this device keeps no library. */
export async function openNeedsAttentionDialog({ onChanged = null, lib = getFolderLibrary() } = {}) {
    setInstrument(getInstrumentMode());
    if (!lib?.enabled) return false;
    const { modal, body } = mount({ id: 'needsAttentionModal', labelId: 'naTitle', title: 'Needs attention', subtitle: 'Folder library' });
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'tabpick-act';
    copy.textContent = 'Copy list';
    copy.disabled = true;   // until there is something to copy
    modal.querySelector('.theme-modal-actions').prepend(copy);
    const state = { pending: null, selected: new Set() };   // selected: the ticked rows to delete together
    let sections = [], upkeep = null, busy = false;
    const load = async () => {
        await lib.refresh();
        upkeep = await lib.upkeep();
        sections = upkeep ? attentionSections(upkeep) : [];
        const ids = new Set(sections.flatMap((s) => s.rows).filter((r) => r.select).map((r) => r.selectKey));
        for (const k of [...state.selected]) if (!ids.has(k)) state.selected.delete(k);
        copy.disabled = !sections.some((s) => s.rows.length);
        paint();
    };
    const { paint, setPending } = createDialogRenderer({
        body,
        state,
        getSections: () => sections,
        render: () => ((upkeep?.counts.total ?? 0) ? '' : '<p class="sf-empty">Nothing needs attention.</p>') + sectionsHtml(sections.filter((s) => s.rows.length), state),
        focusSelector: '.sf-confirm [data-act]',
    });
    const rowOf = (btn) => { const li = btn.closest('.sf-row'); return li ? sections.flatMap((s) => s.rows).find((r) => r.id === li.dataset.rid) : null; };
    const run = async (fn, okText) => {
        busy = true;
        try {
            const out = await fn();
            if (out?.ok) { showToast(okText(out), 'success'); onChanged?.(); } else showToast(failText(out), 'danger');
        } catch (err) { console.warn('[Needs attention]', err); showToast('Could not do that. Nothing was changed.', 'danger'); }
        state.pending = null; busy = false;
        await load();
    };
    copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(attentionText(sections)); showToast('Copied the list', 'success'); }
        catch (err) { console.warn('[Needs attention]', err); showToast('Could not copy the list.', 'danger'); }
    });
    body.addEventListener('change', (e) => {
        if (e.target.dataset?.act !== 'tick') return;
        const r = rowOf(e.target);
        if (r?.selectKey) { if (e.target.checked) state.selected.add(r.selectKey); else state.selected.delete(r.selectKey); state.pending = null; paint(); }
    });
    body.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn || busy) return;
        const act = btn.dataset.act, d = dataOf(btn), row = rowOf(btn);
        if (act === 'cancel') { setPending(null); return; }
        if (act === 'bulk-delete') { setPending({ rid: '#bulkdelete', text: `Deletes ${plural(state.selected.size, 'file', 'files')} from the folder library. This cannot be undone.` }); return; }
        if (act === 'bulk-delete-go') {
            const rows = sections.flatMap((s) => s.rows).filter((r) => r.select && state.selected.has(r.selectKey));
            const paths = rows.flatMap((r) => r.paths);
            return run(() => lib.housekeep('delete', null, { paths, confirmed: true }), (o) => `Deleted ${plural(o.deleted.length, 'file', 'files')}`).then(() => state.selected.clear());
        }
        if (act === 'delete' && row) { setPending({ rid: row.id, label: `Delete ${row.name}`, text: 'Deletes this file from the folder library. This cannot be undone.', confirm: 'Delete', go: 'delete-go', danger: true, paths: d.paths }); return; }
        if (act === 'delete-go' && state.pending?.paths) { const paths = state.pending.paths; return run(() => lib.housekeep('delete', null, { paths, confirmed: true }), () => 'Deleted'); }
        if (act === 'keep') {
            const r = upkeep.rows.find((x) => x.id === d.rowId), a = r?.actions.find((x) => x.action === 'keep');
            if (a) return run(() => lib.housekeep('keepRow', null, { row: r, action: a }), () => 'Kept. It will not be listed again.');
            return;
        }
        if (act === 'keep-unfiled') return run(() => lib.housekeep('keepRow', null, { row: { path: d.path }, action: { action: 'keep', ignoreRecord: { path: d.path, size: d.size } } }), () => 'Kept. It will not be listed again.');
        if (act === 'move-to' && row) { setPending({ rid: row.id, label: `Move ${row.name}`, text: `Moves this file into ${d.folder.slice(d.folder.lastIndexOf('/') + 1)}.`, confirm: 'Move', go: 'move-go', req: { files: [d.path], folder: d.folder } }); return; }
        if (act === 'make-song' && row) { setPending({ rid: row.id, label: `Make a song from ${row.name}`, text: `Makes a song folder called ${d.title} next to this file and moves the file into it.`, confirm: 'Make song', go: 'move-go', req: { files: [d.path], create: { title: d.title } } }); return; }
        if (act === 'move-go' && state.pending?.req) { const req = state.pending.req; return run(() => lib.housekeep('moveUnfiled', null, { ...req, confirmed: true }), () => 'Moved'); }
    });
    await load();
    return true;
}
