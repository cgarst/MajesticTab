// songFilesDialog.js
// "Manage files" on a library song's ellipsis menu: every tab, audio file, YouTube video and set of sync points the song
// holds, with where it came from, when it was added and whether this device has it. Each row can be moved to another song or
// deleted, and the references to it go with it (songFiles.js). Sync points move and delete with the audio or video they map.

import { getSongById, getAllSongs } from './libraryStore.js';
import { listSongFiles, deleteSongFile, moveSongFile, deleteSongFiles, hasSyncCopyTarget, syncStatusOf, locateInSyncCopy } from './songFiles.js';
import { showToast } from './utils/toast.js';
import { pathLibrary } from './folderLibraryPath.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SECTIONS = [
    { key: 'tabs', title: 'Tabs', empty: 'No tabs.' },
    { key: 'audio', title: 'Audio', empty: 'No audio files.' },
    { key: 'videos', title: 'YouTube videos', empty: 'No YouTube videos.' },
    { key: 'sync', title: 'Sync points without a file', empty: '' },
];
const WHERE = { device: '', cloud: 'In the cloud library, not downloaded', partial: 'Partly on this device', link: 'A link, nothing stored' };
// What the last sync recorded for the song, said once at the top: it is the same for every row of the song
const syncLine = (status, at) => ({
    synced: `Everything this device holds is in the cloud library. Last sync ${at}.`,
    pending: `Changes since the last sync (${at}) are not in the cloud library yet.`,
    never: 'This song has not been synced yet.',
}[status] || '');

function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function formatDate(ms) {
    if (!ms || !Number.isFinite(ms)) return '';
    try { return `Added ${new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`; } catch { return ''; }
}

function formatWhen(ms) {
    try { return new Date(ms).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
}

const rowId = (r) => `${r.kind}:${r.id}`;

/** What a delete takes with it, said where it is confirmed. */
function deleteNote(row) {
    if (row.kind === 'audio') return 'Deletes the file and its sync points.';
    if (row.kind === 'youtube') return 'Removes the video and its sync points.';
    if (row.kind === 'tab') return 'Deletes the tab. The song keeps its audio.';
    return 'Deletes these sync points.';
}

export async function openSongFilesDialog(songId, { onChanged = null } = {}) {
    const pathLib = pathLibrary(songId);   // folder library (path id): Manage files of a path song is pathFilesDialog.js; otherwise the code below runs unchanged
    if (pathLib) return (await import('./pathFilesDialog.js')).openPathFilesDialog(songId, { onChanged, lib: pathLib });
    const song = await getSongById(songId);
    if (!song) return;
    document.getElementById('songFilesModal')?.remove();

    const modal = document.createElement('div');
    modal.id = 'songFilesModal';
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card sf-card" role="dialog" aria-modal="true" aria-labelledby="sfTitle">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="sfTitle">Files</h5>
          <div class="small text-muted sf-subtitle" title="${esc(song.title)}">${esc(song.title)}${song.artist ? ` · ${esc(song.artist)}` : ''}</div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="sfClose" aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
      </div>
      <div class="theme-modal-body sf-body" id="sfBody" aria-live="polite"></div>
    </div>`;
    document.body.appendChild(modal);
    modal.style.display = 'flex';
    const body = modal.querySelector('#sfBody');
    const opener = document.activeElement;

    let data = null;
    let view = 'list';
    let moving = null;
    let moveSongs = [];
    let busy = false;
    let confirmRid = null;
    let confirmBulk = false;
    let confirmSection = null;
    let working = '';   // shown in place of the confirm buttons while a delete runs
    const workingText = (stage) => (stage === 'cloud' ? 'Removing from the cloud library\u2026' : 'Deleting on this device\u2026');
    let syncStatus = 'none';
    let syncedAt = 0;
    let copy = null;   // where rows sit in the sync copy, once read: { found, paths }
    const syncCopyAvailable = await hasSyncCopyTarget();

    const close = () => {
        document.removeEventListener('keydown', onKey, true);
        modal.classList.add('is-closing');
        setTimeout(() => modal.remove(), 160);
        if (opener?.isConnected) opener.focus?.({ preventScroll: true });
    };
    function onKey(e) {
        if (e.key !== 'Escape') return;
        e.preventDefault(); e.stopPropagation();
        if (view === 'move') { view = 'list'; paint(); } else close();
    }
    document.addEventListener('keydown', onKey, true);
    modal.querySelector('#sfClose').addEventListener('click', close);
    modal.addEventListener('click', async (e) => {
        const a = e.target.closest?.('a.sf-link');
        if (!a) return;
        const opener = window.__TAURI__?.opener;
        if (!opener?.openUrl) return; // a browser follows the link itself
        e.preventDefault();
        try { await opener.openUrl(a.href); } catch { /* the link stays */ }
    });
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });

    const allRows = () => SECTIONS.flatMap((s) => data[s.key]).flatMap((r) => [r, ...(r.children || [])]);
    const find = (rid) => allRows().find((r) => rowId(r) === rid);

    const missingFromCopy = () => allRows().some((r) => r.location === 'device' && copy.paths.has(rowId(r)) && !copy.paths.get(rowId(r)).length);

    function rowHtml(r, nested = false) {
        const meta = [r.source, formatDate(r.addedAt), formatSize(r.size), r.location === 'device' ? '' : WHERE[r.location]].filter(Boolean).join(' · ');
        const canMove = r.kind !== 'sync';
        const inCopy = copy?.paths.get(rowId(r));
        const copyPaths = (inCopy || []).length > 2 ? [`${inCopy[0]} and ${inCopy.length - 1} more`] : (inCopy || []);
        const notInCopy = copy?.found && r.location === 'device' && copy.paths.has(rowId(r)) && !inCopy.length;
        return `<li class="${nested ? 'sf-row sf-nested' : 'sf-row'}" data-rid="${esc(rowId(r))}">
          <div class="sf-text">
            ${r.url ? `<a class="sf-name sf-link" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" title="Open on YouTube">${esc(r.name)}</a>` : `<span class="sf-name">${esc(r.name)}</span>`}
            ${r.detail && !r.name.toLowerCase().startsWith(r.detail.toLowerCase()) ? `<span class="sf-detail">${esc(r.detail)}</span>` : ''}
            <span class="sf-meta">${r.kind !== 'tab' && !nested ? `<span class="${r.selected ? 'sf-state is-on' : 'sf-state'}">${r.selected ? `Selected for ${esc(r.selected)}` : 'Not selected'}</span>${meta ? ' \u00b7 ' : ''}` : ''}${esc(meta)}</span>
            ${r.kind === 'tab' || r.kind === 'audio' ? `<span class="sf-path" title="Path in the library on this device">Library: ${esc(r.location === 'cloud' ? 'not on this device' : (r.libraryPath || r.name))}</span>` : ''}
            ${(r.kind === 'tab' || r.kind === 'audio') && copy?.found ? `<span class="sf-path" title="Path in the cloud library">Cloud: ${notInCopy || !copyPaths.length ? 'not in the cloud library' : esc(copyPaths.join(', '))}</span>` : ''}
          </div>
          ${confirmRid === rowId(r) ? `<div class="sf-confirm" role="group" aria-label="Delete ${esc(r.name)}">
            <span class="sf-confirm-note">${esc(deleteNote(r))}${syncCopyAvailable && r.kind !== 'sync' ? ' The cloud library copy stays unless you remove it too, so a later sync can bring the file back.' : ''}</span>
            ${working ? `<p class="sf-working" role="status">${esc(working)}</p>` : `<div class="sf-acts">
              <button type="button" class="tabpick-act" data-act="cancel-delete">Cancel</button>
              <button type="button" class="tabpick-act tabpick-danger" data-act="delete-here">${syncCopyAvailable && r.kind !== 'sync' ? 'Delete here' : 'Delete'}</button>
              ${syncCopyAvailable && r.kind !== 'sync' ? '<button type="button" class="tabpick-act tabpick-danger" data-act="delete-all">Delete here and in the cloud library</button>' : ''}
            </div>`}
          </div>` : `<div class="sf-acts">
            ${canMove ? `<button type="button" class="tabpick-act" data-act="move" aria-label="Move ${esc(r.name)} to another song">Move</button>` : ''}
            <button type="button" class="tabpick-act tabpick-danger" data-act="delete" aria-label="Delete ${esc(r.name)}">Delete</button>
          </div>`}
        </li>`;
    }

    // Sync points under a file go with it, so only the files and the unmapped sync points are counted
    const unusedRows = () => ['audio', 'videos', 'sync'].flatMap((k) => data[k]).filter((r) => !r.selected);
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    function bulkHtml() {
        const rows = unusedRows();
        if (!rows.length) return '<p class="sf-note">Nothing unused: every audio file, video and set of sync points is selected.</p>';
        const parts = [
            ['audio', 'audio file', 'audio files'], ['youtube', 'video', 'videos'], ['sync', 'set of sync points', 'sets of sync points'],
        ].map(([kind, one, many]) => [rows.filter((r) => r.kind === kind).length, one, many]).filter(([n]) => n)
            .map(([n, one, many]) => plural(n, one, many)).join(', ');
        if (!confirmBulk) {
            return `<div class="sf-bulk"><span class="sf-confirm-note">Unused: ${esc(parts)}. These are not selected as Original or Backing.</span>
              <button type="button" class="tabpick-act tabpick-danger" data-act="bulk">Delete all unused</button></div>`;
        }
        return `<div class="sf-bulk sf-confirm" role="group" aria-label="Delete all unused">
            <span class="sf-confirm-note">Deletes ${esc(parts)}, with the sync points of the audio and videos.${syncCopyAvailable ? ' The cloud library copy stays unless you remove it too, so a later sync can bring them back.' : ''}</span>
            ${working ? `<p class="sf-working" role="status">${esc(working)}</p>` : `<div class="sf-acts">
              <button type="button" class="tabpick-act" data-act="bulk-cancel">Cancel</button>
              <button type="button" class="tabpick-act tabpick-danger" data-act="bulk-here">${syncCopyAvailable ? 'Delete here' : 'Delete'}</button>
              ${syncCopyAvailable ? '<button type="button" class="tabpick-act tabpick-danger" data-act="bulk-all">Delete here and in the cloud library</button>' : ''}
            </div>`}</div>`;
    }

    function sectionDeleteNote(key, count) {
        if (key === 'tabs') return `Deletes all ${plural(count, 'tab', 'tabs')}. The song keeps its audio.`;
        if (key === 'audio') return `Deletes all ${plural(count, 'audio file', 'audio files')} and their sync points.`;
        if (key === 'videos') return `Removes all ${plural(count, 'video', 'videos')} and their sync points.`;
        return `Deletes all ${plural(count, 'set of sync points', 'sets of sync points')}.`;
    }

    function sectionConfirmHtml(s, rows) {
        if (confirmSection !== s.key) return '';
        const hasCloud = syncCopyAvailable && s.key !== 'sync';
        return `<div class="sf-bulk sf-confirm" role="group" aria-label="Delete all ${esc(s.title.toLowerCase())}">
            <span class="sf-confirm-note">${esc(sectionDeleteNote(s.key, rows.length))}${hasCloud ? ' The cloud library copy stays unless you remove it too, so a later sync can bring them back.' : ''}</span>
            ${working ? `<p class="sf-working" role="status">${esc(working)}</p>` : `<div class="sf-acts">
              <button type="button" class="tabpick-act" data-act="section-cancel">Cancel</button>
              <button type="button" class="tabpick-act tabpick-danger" data-act="section-here">${hasCloud ? 'Delete here' : 'Delete'}</button>
              ${hasCloud ? '<button type="button" class="tabpick-act tabpick-danger" data-act="section-all">Delete here and in the cloud library</button>' : ''}
            </div>`}</div>`;
    }

    function listHtml() {
        const at = syncedAt ? formatWhen(syncedAt) : '';
        // Once the pack has been read, what it says about each file beats the song-level guess
        const line = copy?.found && missingFromCopy()
            ? `Some files here are not in the cloud library yet.${at ? ` Last sync ${at}.` : ''}`
            : syncLine(syncStatus, at);
        const syncNote = line ? `<p class="sf-sync">${esc(line)}</p>` : '';
        return syncNote + SECTIONS.map((s) => {
            const rows = data[s.key];
            if (s.key === 'sync' && !rows.length) return '';
            return `<section class="sf-section" aria-labelledby="sf_${s.key}">
              <div class="sf-section-head">
                <h6 class="sf-heading" id="sf_${s.key}">${s.title}${rows.length ? `<span class="sf-count"> · ${rows.length}</span>` : ''}</h6>
                ${rows.length && confirmSection !== s.key ? `<button type="button" class="tabpick-act tabpick-danger" data-act="section-delete" data-section="${s.key}" aria-label="Delete all ${esc(s.title.toLowerCase())}">Delete all</button>` : ''}
              </div>
              ${sectionConfirmHtml(s, rows)}
              ${rows.length ? `<ul class="sf-list">${rows.map((r) => rowHtml(r) + (r.children || []).map((c) => rowHtml(c, true)).join('')).join('')}</ul>` : `<p class="sf-empty">${s.empty}</p>`}
            </section>`;
        }).join('') + bulkHtml() + '<p class="sf-note">Sync points sit under the audio or video they map and move or delete with it. You can also delete a set on its own.</p>';
    }

    function moveRows(query) {
        const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = moveSongs.filter((x) => words.every((w) => `${x.title} ${x.artist || ''} ${x.album || ''}`.toLowerCase().includes(w)));
        if (!hits.length) return '<li class="tabpick-note">No song matches.</li>';
        return hits.slice(0, 40).map((x) => `<li><button type="button" class="tabpick-row tabpick-song" data-act="moveto" data-song-id="${esc(x.id)}">
            <span class="tabpick-name">${esc(x.title)}</span><span class="tabpick-meta">${esc([x.artist, x.album].filter(Boolean).join(' · '))}</span></button></li>`).join('')
            + (hits.length > 40 ? '<li class="tabpick-note">Keep typing to narrow the list.</li>' : '');
    }

    function paint(focusSel) {
        if (view === 'move') {
            body.innerHTML = `
              <div class="tabpick-bar"><button type="button" class="tabpick-back" data-act="back">Back</button></div>
              <p class="tabpick-label" id="sfMoveLabel">Move ${esc(moving?.name || '')} to</p>
              <input type="search" class="tabpick-search" aria-labelledby="sfMoveLabel" placeholder="Search songs" autocomplete="off" spellcheck="false">
              <ul class="tabpick-list" id="sfMoveList">${moveRows('')}</ul>`;
            body.querySelector('.tabpick-search')?.focus({ preventScroll: true });
            return;
        }
        body.innerHTML = listHtml();
        (focusSel && body.querySelector(focusSel))?.focus({ preventScroll: true });
    }

    async function reload(focusSel) {
        data = await listSongFiles((await getSongById(songId)) || song);
        paint(focusSel);
    }

    body.addEventListener('input', (e) => {
        if (!e.target.classList?.contains('tabpick-search')) return;
        const list = body.querySelector('#sfMoveList');
        if (list) list.innerHTML = moveRows(e.target.value);
    });

    body.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn || busy) return;
        const act = btn.dataset.act;
        if (act === 'back') { view = 'list'; paint(); return; }
        if (act === 'moveto' && moving) {
            busy = true;
            const target = moveSongs.find((x) => x.id === btn.dataset.songId);
            try {
                const ok = await moveSongFile((await getSongById(songId)) || song, btn.dataset.songId, moving);
                showToast(ok ? `Moved to ${target?.title || 'the song'}` : 'Could not move that.', ok ? 'success' : 'danger');
                if (ok) onChanged?.();
            } catch (err) {
                console.warn('[Song files] move failed:', err);
                showToast('Could not move that.', 'danger');
            }
            busy = false;
            view = 'list';
            await reload();
            return;
        }
        async function runDelete(rows, { syncCopy, okText, focusSel, reset }) {
            busy = true;
            // Say so at once: the cloud library step can take a while
            working = syncCopy ? workingText('cloud') : workingText('device');
            paint();
            try {
                const r = await deleteSongFiles((await getSongById(songId)) || song, rows, { syncCopy, onProgress: (stage) => { working = workingText(stage); paint(); } });
                showToast(syncCopy && r.syncCopy === 'none' ? 'Deleted. The cloud library has no copy of this song.' : okText, 'success');
                onChanged?.();
            } catch (err) {
                console.warn('[Song files] delete failed:', err);
                showToast(syncCopy ? 'Could not reach the cloud library, so nothing was deleted.' : 'Could not delete those.', 'danger');
            }
            busy = false;
            working = '';
            reset();
            if (syncStatus === 'synced') syncStatus = 'pending';   // the song now differs from what was synced
            await reload(focusSel);
        }

        if (act === 'bulk') { confirmBulk = true; confirmSection = null; confirmRid = null; paint('[data-act="bulk-here"]'); return; }
        if (act === 'bulk-cancel') { confirmBulk = false; paint('[data-act="bulk"]'); return; }
        if (act === 'bulk-here' || act === 'bulk-all') {
            const rows = unusedRows();
            return runDelete(rows, {
                syncCopy: act === 'bulk-all',
                okText: `Deleted ${plural(rows.length, 'unused item', 'unused items')}`,
                reset: () => { confirmBulk = false; },
            });
        }
        if (act === 'section-delete') {
            confirmSection = btn.dataset.section || null;
            confirmBulk = false;
            confirmRid = null;
            paint('[data-act="section-here"]');
            return;
        }
        if (act === 'section-cancel') {
            const key = confirmSection;
            confirmSection = null;
            paint(key ? `[data-act="section-delete"][data-section="${CSS.escape(key)}"]` : undefined);
            return;
        }
        if (act === 'section-here' || act === 'section-all') {
            const key = confirmSection;
            const rows = key ? [...(data[key] || [])] : [];
            if (!rows.length) { confirmSection = null; paint(); return; }
            const sec = SECTIONS.find((s) => s.key === key);
            return runDelete(rows, {
                syncCopy: act === 'section-all' && key !== 'sync',
                okText: `Deleted ${rows.length} ${sec ? sec.title.toLowerCase() : 'items'}`,
                reset: () => { confirmSection = null; },
            });
        }
        const li = btn.closest('.sf-row');
        const row = li && find(li.dataset.rid);
        if (!row) return;
        if (act === 'move') {
            moving = row;
            const current = (await getSongById(songId)) || song;
            moveSongs = (await getAllSongs())
                .filter((x) => !x.isAlbumTabContainer && x.id !== current.id)
                .map((x) => ({ id: x.id, title: x.title, artist: x.artist, album: x.album }))
                .sort((x, y) => (x.artist || '').localeCompare(y.artist || '') || (x.title || '').localeCompare(y.title || ''));
            view = 'move';
            paint();
            return;
        }
        if (act === 'delete') { confirmBulk = false; confirmSection = null; confirmRid = rowId(row); paint(`[data-rid="${CSS.escape(rowId(row))}"] [data-act="delete-here"]`); return; }
        if (act === 'cancel-delete') { confirmRid = null; paint(`[data-rid="${CSS.escape(rowId(row))}"] [data-act="delete"]`); return; }
        if (act === 'delete-here' || act === 'delete-all') {
            return runDelete([row], {
                syncCopy: act === 'delete-all',
                okText: 'Deleted',
                focusSel: '.sf-row .tabpick-act',
                reset: () => { confirmRid = null; },
            });
        }
    });

    await reload();
    // Where each file sits in the sync copy: one manifest read, skipped when it would need a prompt
    locateInSyncCopy((await getSongById(songId)) || song, SECTIONS.flatMap((x) => data[x.key])).then((c) => { if (c && modal.isConnected) { copy = c; if (view === 'list' && !confirmRid && !confirmSection && !confirmBulk) paint(); } });
    // The sync status reads every song's fingerprint, so it fills in after the list is up
    syncStatusOf((await getSongById(songId)) || song).then((r) => { if (modal.isConnected && (r.status !== syncStatus || r.syncedAt !== syncedAt)) { syncStatus = r.status; syncedAt = r.syncedAt; if (view === 'list' && !confirmRid && !confirmSection && !confirmBulk) paint(); } });
    modal.querySelector('.sf-row .tabpick-act, #sfClose')?.focus({ preventScroll: true });
}
