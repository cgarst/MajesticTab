// folderLibraryList.js
// The folder library's songs in the library page (preview, flag on only; plan: song-folder-library-plan.md). Read-only browsing: a flat, searchable list of the songs and
// books `folderLibrary.listSongs()` returns, with the path as the subtitle, a group each for Custom Music, Books and Unfiled files. Tapping a song opens it by path
// (the caller passes `open`, which is openLibraryTab); "Manage files" opens step 5's dialog. Nothing here writes. The model (`listModel`, `listHtml`) is pure and tested in
// node; `mountFolderLibraryList` is the DOM and is checked by source patterns only. Never called with the flag off: libraryModal.js guards the call.
import { esc, plural } from './pathFilesModel.js';

export const LIST_LIMIT = 200;   // rows drawn per group; a search narrows the rest
const CUSTOM = 'Custom Music/';
const norm = (s) => String(s ?? '').toLowerCase();

/**
 * Groups for the list: songs, Custom Music, Books, Unfiled files (an empty group is left out), each { key, title, total, rows, more }.
 * A row is { path, title, subtitle, kind }. `query` filters by title, artist, album and path (case-insensitive).
 */
export function listModel(views = [], unfiled = [], query = '') {
    const q = norm(query).trim();
    const hit = (...parts) => !q || parts.some((p) => norm(p).includes(q));
    const groups = { songs: [], custom: [], books: [], unfiled: [] };
    for (const v of views) {
        if (!v || !hit(v.title, v.artist, v.album, v.path)) continue;
        const row = { path: v.path, title: v.title || v.path, subtitle: v.path, kind: v.kind === 'book' ? 'book' : 'song' };
        (v.kind === 'book' ? groups.books : v.path.startsWith(CUSTOM) ? groups.custom : groups.songs).push(row);
    }
    for (const u of unfiled) if (hit(u.path)) groups.unfiled.push({ path: u.path, title: u.path.slice(u.path.lastIndexOf('/') + 1), subtitle: u.path, kind: 'unfiled' });
    const defs = [['songs', 'Songs'], ['custom', 'Custom Music'], ['books', 'Books'], ['unfiled', 'Unfiled files']];
    return defs.map(([key, title]) => {
        const all = groups[key].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return { key, title, total: all.length, rows: all.slice(0, LIST_LIMIT), more: Math.max(0, all.length - LIST_LIMIT) };
    }).filter((g) => g.total > 0);
}

/** Markup of the groups. A song row is one open button (title over path) and a text action; an Unfiled row has no action, its group has Review. */
export function listHtml(groups, { query = '' } = {}) {
    if (!groups.length) return `<p class="sf-empty">${esc(query ? 'Nothing matches.' : 'No songs found in the folder library.')}</p>`;
    return groups.map((g) => {
        const review = g.key === 'unfiled' ? `<button type="button" class="tabpick-act" data-fl="attention">Review</button>` : '';
        const rows = g.rows.map((r) => r.kind === 'unfiled'
            ? `<li class="sf-row"><div class="sf-text"><span class="sf-name">${esc(r.title)}</span><span class="sf-meta">${esc(r.subtitle)}</span></div></li>`
            : `<li class="sf-row"><button type="button" class="fl-open sf-text" data-fl="open" data-path="${esc(r.path)}"><span class="sf-name">${esc(r.title)}</span><span class="sf-meta">${esc(r.subtitle)}</span></button><div class="sf-acts"><button type="button" class="tabpick-act" data-fl="files" data-path="${esc(r.path)}" aria-label="Manage files of ${esc(r.title)}">Manage files</button></div></li>`).join('');
        return `<section class="sf-section" aria-labelledby="fl_${g.key}"><h6 class="sf-heading" id="fl_${g.key}">${esc(g.title)}<span class="sf-count"> · ${g.total}</span>${review}</h6><ul class="sf-list">${rows}</ul>${g.more ? `<p class="sf-note">${esc(`Showing the first ${LIST_LIMIT} of ${plural(g.total, 'item', 'items')}. Search to narrow the list.`)}</p>` : ''}</section>`;
    }).join('');
}

let expanded = false;   // this session only; nothing is stored

/**
 * Puts the preview block at the top of the library page content: one row "Folder library (preview)" with Show or Hide. Showing reads the tree (a user action), then lists it.
 * `open(path)` opens a song by path. Does nothing when `lib` is missing or the flag is off.
 */
export function mountFolderLibraryList(content, { lib, open, doc = globalThis.document } = {}) {
    if (!content || !lib?.enabled || !doc) return false;
    content.querySelector('#folderLibraryPreview')?.remove();
    const root = doc.createElement('section');
    root.id = 'folderLibraryPreview';
    root.className = 'sf-section fl-preview';
    root.innerHTML = `<div class="sf-row"><div class="sf-text"><span class="sf-name">Folder library (preview)</span><span class="sf-meta">Songs read from your folder library. Browsing only; your current library is unchanged.</span></div><div class="sf-acts"><button type="button" class="tabpick-act" data-fl="toggle" aria-expanded="${expanded}">${expanded ? 'Hide' : 'Show'}</button></div></div><div class="fl-body" aria-live="polite" ${expanded ? '' : 'hidden'}></div>`;
    content.prepend(root);
    const body = root.querySelector('.fl-body'), toggle = root.querySelector('[data-fl="toggle"]');
    let query = '';
    const draw = () => {
        body.innerHTML = `<div class="sf-row"><input type="search" class="form-control fl-search" placeholder="Search the folder library" aria-label="Search the folder library" value="${esc(query)}"></div><div class="fl-list">${listHtml(listModel(lib.listSongs(), lib.needsAttention().filter((n) => n.kind === 'unfiled'), query), { query })}</div>`;
    };
    const load = async () => {
        body.innerHTML = '<p class="sf-empty">Reading the folder library…</p>';
        try { await lib.refresh(); draw(); } catch { body.innerHTML = '<p class="sf-empty">The folder library could not be read.</p>'; }
    };
    const redraw = () => { const l = body.querySelector('.fl-list'); if (l) l.innerHTML = listHtml(listModel(lib.listSongs(), lib.needsAttention().filter((n) => n.kind === 'unfiled'), query), { query }); };
    if (expanded) load();
    root.addEventListener('input', (e) => { if (e.target.classList?.contains('fl-search')) { query = e.target.value; redraw(); } });
    root.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-fl]');
        if (!b) return;
        const kind = b.dataset.fl;
        if (kind === 'toggle') {
            expanded = !expanded;
            toggle.setAttribute('aria-expanded', String(expanded));
            toggle.textContent = expanded ? 'Hide' : 'Show';
            body.hidden = !expanded;
            if (expanded) await load();
        } else if (kind === 'open') {
            const ok = await open?.(b.dataset.path);
            if (ok === false) (await import('./utils/toast.js')).showToast('This song could not be opened.', 'warning');
        } else if (kind === 'files') {
            const { openPathFilesDialog } = await import('./pathFilesDialog.js');
            await openPathFilesDialog(b.dataset.path, { lib, onChanged: redraw });
        } else if (kind === 'attention') {
            const { openNeedsAttentionDialog } = await import('./pathFilesDialog.js');
            await openNeedsAttentionDialog({ lib, onChanged: redraw });
        }
    });
    return true;
}
