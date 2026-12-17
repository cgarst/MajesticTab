// pathFilesModel.js
// What Manage files (one path song) and Needs attention (the whole folder library) show, as plain data and HTML strings: no DOM, no store, so node can test the
// words, the rows and the markup rules. pathFilesDialog.js draws it and runs the actions. Only used with the folder library; the old dialog never calls it.
// Look rules (agents/ui-principles.md, ui-layout.md, ui-copy.md): rows not cards, tone steps not outlines, no pills or decorative glyphs, text actions in the ghost
// style, sentence case, no filled button (the dialog has no primary action). Words: "mapping" for a score's links, never "sync" ("sync" is cloud sync only).

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The instrument the third part is named for: pathFilesDialog.js says which, since this file imports nothing
let instrument = 'guitar';
export const setInstrument = (mode) => { instrument = mode === 'bass' ? 'bass' : 'guitar'; };
const third = () => (instrument === 'bass' ? 'Bass' : 'Guitars');
export const ROLE_LABEL = { original: 'Original recording', backing: 'Backing track', get solo() { return third(); }, alternate: 'Alternate version', stem: 'Stem' };
/** The choices Assign offers, in the order shown. Nothing is preselected. */
export const ASSIGN_CHOICES = Object.freeze([
    ['original', 'Original recording', 'The recording the song is played from.'],
    ['backing', 'Backing track', 'A track to play along with.'],
    ['solo', 'Guitars', 'The guitar part on its own.'],
    ['alternate', 'Alternate version', 'Another version, such as a live take.'],
]);

/** An Assign choice as shown: the third part is named for the instrument. */
const assignText = ([role, label, hint]) => (role === 'solo' ? [role, third(), instrument === 'bass' ? 'The bass part on its own.' : hint] : [role, label, hint]);

export function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
export function formatDate(ms) {
    const t = typeof ms === 'string' ? Date.parse(ms) : ms;
    if (!t || !Number.isFinite(t)) return '';
    try { return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch { return ''; }
}
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const nice = (list) => list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
/** The extension of a file name or path ("gp5"), or '' when it has none. */
const extOf = (name) => { const b = baseName(String(name || '')); const i = b.lastIndexOf('.'); return i > 0 && i < b.length - 1 ? b.slice(i + 1) : ''; };
/** `name` with the extension of the first of `files` that has one, so Manage files shows the kind of file; left alone when it already ends with it. */
export function withExt(name, ...files) {
    const ext = files.map(extOf).find(Boolean);
    return ext && !String(name).toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${name}.${ext}` : name;
}

/** One suggestion as a sentence (data from unmappedFiles.suggestForAudio). Never applied; the person chooses. */
export function suggestionText(s) {
    const roles = (s.roles || []).map((r) => (r === 'stem' ? (s.instrument ? `a ${s.instrument} stem` : 'a stem') : ROLE_LABEL[r].toLowerCase()));
    if (s.reason === 'filename') return `The file name suggests ${nice(roles)}.`;
    if (s.reason === 'tag-title') return 'The title in the file matches the song.';
    if (s.reason === 'duration-matches-length') return 'The length matches the song.';
    if (s.reason === 'duration-differs-from-length') return 'The length differs a lot from the song, so it may be another version.';
    return '';
}

/** What an upkeep row, a collision or a flag is, in words. */
const KIND_TEXT = {
    'other-file': 'Not part of a song.',
    'conflicted-copy': 'Looks like a second copy of another file.',
    'partial-upload': 'An unfinished upload.',
    'unnamed-sync': 'A mapping file the song does not list.',
    'nothing-usable': 'A song folder with nothing to play.',
    'empty-folder': 'An empty folder.',
    'missing-entry': 'The song lists a file that is not there.',
    'both-markers': 'Marked as both a song and a book. Nothing is done with it until one marker is removed.',
    'book-pdf-missing': 'A song cut from a book, but the book\'s PDF is not there.',
    'name-problem': 'The name may not work on every device.',
    'unreadable-name': 'The name cannot be read here.',
    'stem-group-and-score': 'A stems folder that also holds a score. Nothing is guessed.',
    'case-twin': 'Two folders whose names differ only in capital letters.',
    'nested-folder': 'A song folder inside another song folder.',
    hidden: 'Not shown, because another folder has the same name in different capitals.',
};
export const kindText = (kind) => KIND_TEXT[kind] || 'Needs a look.';

const rowMeta = (r) => [r.size ? formatSize(r.size) : '', formatDate(r.modifiedTime)].filter(Boolean);

/**
 * Manage files for one song, as sections of rows. `data` is `folderLibrary.manage(path)`, `upkeepRows` the song's own rows of `folderLibrary.upkeep()`.
 * A row: { id, name, notes: [text], meta: [text], acts: [{ act, label, danger?, data? }], select? }.
 */
export function songSections(data, upkeepRows = []) {
    const out = [];
    const fileSize = new Map((data.root?.files || []).map((f) => [f.rel, f.size]));
    const tabRows = (data.view?.scores || []).map((s, i) => {
        const src = s.sources?.[0] || {};
        const scoreId = s.sha256 || src.path || s.folder || '';
        const name = s.label || s.folder || (src.path ? baseName(src.path) : s.bookRange ? 'Book pages' : 'Tab');
        const sz = src.path ? fileSize.get(src.path) : null;
        const meta = [s.format || '', s.bookRange ? `Pages ${s.bookRange.startPage ?? '?'}–${s.bookRange.endPage ?? '?'}` : '', sz ? formatSize(sz) : ''].filter(Boolean);
        const notes = src.kind === 'pack' ? [`In ${src.pack}`] : src.kind === 'book' ? [`From ${baseName(src.book)}`] : [];
        const packOnly = src.kind === 'pack' && !(s.sources || []).some((x) => x.kind !== 'pack');
        return {
            id: `tab:${scoreId || i}`, name: withExt(name, src.path), meta, notes,
            acts: scoreId && !packOnly ? [{ act: 'remove-tab', label: 'Delete', danger: true, data: { scoreId, kind: src.kind || 'loose' } }] : [],
        };
    });
    out.push({ key: 'tabs', title: 'Tabs', rows: tabRows, empty: 'No tabs.', deleteAll: tabRows.some((r) => r.acts.length > 0) });
    const audio = data.unmapped.audio.map((a) => ({
        id: `audio:${a.rel}`, name: a.rel, rel: a.rel, select: true,
        meta: [formatSize(a.size), formatDate(a.modifiedTime)].filter(Boolean),
        notes: [...(a.flags.includes('looks-like-a-copy') ? [a.flags.includes('copy-of-existing-file') ? 'Looks like a second copy of a file in this folder.' : 'The name looks like a copy.'] : []), ...a.suggestions.map(suggestionText).filter(Boolean)],
        acts: [{ act: 'assign', label: 'Assign' }, { act: 'ignore', label: 'Ignore' }, { act: 'remove-audio', label: 'Delete', danger: true }],
    }));
    out.push({ key: 'audio', title: 'Audio not yet assigned', rows: audio, empty: 'Every audio file in this folder is assigned.', stemAction: audio.length >= 2, deleteAll: audio.length > 0 });
    const missing = data.unmapped.missing.map((m) => ({
        id: `missing:${m.recording}:${m.path}`, name: m.path, meta: ['Listed by the song, not found'],
        notes: [m.relink.length ? (m.ambiguous ? 'More than one file has the same size. Pick the right one.' : 'A file of the same size is here.') : m.relinkReason === 'no-size-recorded' ? 'No size was recorded, so no file can be matched.' : 'No file of that size was found.'],
        acts: [...m.relink.map((c, i) => ({ act: 'relink', label: `Relink to ${baseName(c.path)}${c.needsMove ? ' (move it here)' : ''}`, data: { recording: m.recording, from: m.path, i } })),
            // nothing to relink to: the entry can go (decided 2026-11-28)
            ...(!m.relink.length && m.recording ? [{ act: 'remove-missing', label: 'Remove from the song', danger: true, data: { recording: m.recording, from: m.path } }] : [])],
    }));
    const missingSync = data.unmapped.missingSync.map((m) => ({ id: `missing-sync:${m.file}`, name: m.file, meta: ['Mapping file listed by the song, not found'], notes: [],
        acts: [{ act: 'remove-missing-sync', label: 'Remove from the song', danger: true, data: { file: m.file } }] }));
    out.push({ key: 'missing', title: 'Missing files', rows: [...missing, ...missingSync], empty: '', hideEmpty: true });
    // recordings the person added (song.json or a stem group folder, never a pack's): each can be removed with its files and mappings (decided 2026-11-28)
    // a recording whose files are all missing is listed under Missing files only
    const missingPaths = new Set((data.view?.missing || []).map((m) => m.path));
    const allMissing = (r) => { const f = (r.sources || []).filter((x) => x.type === 'file' && x.path); return f.length > 0 && f.length === (r.sources || []).length && f.every((x) => missingPaths.has(x.path)); };
    const added = (data.view?.recordings || []).filter((r) => !r.alternateSyncOf && !allMissing(r) && !r.origins.some((o) => o.kind === 'pack') && (r.origins.some((o) => o.kind === 'song.json') || r.stemGroup));
    const mappingsOf = (r) => (data.view.recordings || []).filter((x) => x.id === r.id || x.alternateSyncOf === r.id).reduce((n, x) => n + (x.syncs || []).length, 0);
    const fileOf = (r) => (r.sources || []).find((s) => s.type === 'file' && s.path)?.path;
    // song.json stems (one recording per stem, as a converted library or an older stem set writes them) are one stem set: one row, removed together
    const looseStems = added.filter((r) => r.role === 'stem' && !r.stemGroup);
    const recRows = added.filter((r) => !looseStems.includes(r)).map((r) => {
        const file = fileOf(r);
        const yt = (r.sources || []).find((s) => s.type === 'youtube')?.videoId;
        const maps = mappingsOf(r);
        return {
            id: `rec:${r.id}`, name: r.label ? withExt(r.label, file) : (r.stemGroup ? r.stemGroup.dir : file ? baseName(file) : yt ? `YouTube video ${yt}` : r.id),
            meta: [ROLE_NAME[r.role] || '', maps ? plural(maps, 'mapping', 'mappings') : ''].filter(Boolean),
            notes: r.stemGroup ? [r.stemGroup.stems.map((x) => x.file).join(', ')] : [],
            acts: [{ act: 'remove-rec', label: 'Remove', danger: true, data: { recording: r.id, files: r.stemGroup ? 'folder' : file ? 'file' : 'none', maps } }],
        };
    });
    if (looseStems.length) {
        const maps = looseStems.reduce((n, r) => n + mappingsOf(r), 0);
        const files = looseStems.map(fileOf).filter(Boolean);
        recRows.push({
            id: 'stems', name: 'Stem set',
            meta: [plural(looseStems.length, 'stem', 'stems'), maps ? plural(maps, 'mapping', 'mappings') : ''].filter(Boolean),
            notes: [looseStems.map((r) => (fileOf(r) ? baseName(fileOf(r)) : r.label || r.id)).join(', ')],
            acts: [{ act: 'remove-rec', label: 'Remove', danger: true, data: { recordings: looseStems.map((r) => r.id), files: files.length ? 'stems' : 'none', maps } }],
        });
    }
    out.push({ key: 'recordings', title: 'Recordings you added', hideEmpty: true, empty: '', rows: recRows, deleteAll: recRows.length > 0 });
    const fileByRel = new Map((data.root?.files || []).map((f) => [f.rel, f]));
    const packRows = (data.root?.parts?.mpak || []).map((rel) => {
        const f = fileByRel.get(rel);
        return {
            id: `pack:${rel}`, name: baseName(rel),
            meta: f ? rowMeta(f) : [],
            notes: ['Includes tabs, recordings and mappings stored in this file.'],
            acts: [{ act: 'remove-pack', label: 'Delete', danger: true, data: { rel } }],
        };
    });
    out.push({ key: 'packs', title: 'Music packs', hideEmpty: true, empty: '', rows: packRows, deleteAll: packRows.length > 0 });
    const other = upkeepRows.filter((r) => r.kind !== 'missing-entry' && r.actions.some((a) => a.action === 'delete' || a.action === 'keep')).map((r) => ({
        id: `${r.kind}:${r.path}`, name: r.rel || baseName(r.path), meta: rowMeta(r), notes: [kindText(r.kind)],
        acts: [...(r.actions.some((a) => a.action === 'delete') ? [{ act: 'delete', label: 'Delete', danger: true, data: { paths: r.actions.find((a) => a.action === 'delete').paths } }] : []),
            ...(r.actions.some((a) => a.action === 'keep') ? [{ act: 'keep', label: 'Keep', data: { rowId: r.id } }] : [])],
    }));
    out.push({ key: 'other', title: 'Other files', rows: other, empty: 'No other files.', hideEmpty: true, deleteAll: other.some((r) => r.acts.some((a) => a.act === 'delete')) });
    const unfiled = data.unfiled.map((u) => ({
        id: `unfiled:${u.path}`, name: u.name, meta: [formatSize(u.size), formatDate(u.modifiedTime)].filter(Boolean),
        notes: [u.suggestedSongs.some((s) => s.song === data.path) ? 'The name matches this song.' : 'Sits above the songs, in the same folder.', ...u.suggestions.map(suggestionText).filter(Boolean)],
        acts: [{ act: 'move-in', label: 'Move into this song', data: { path: u.path } }],
    }));
    out.push({ key: 'unfiled', title: 'Unfiled files nearby', rows: unfiled, empty: '', hideEmpty: true });
    return out;
}

const ROLE_NAME = { original: 'Original', backing: 'Backing', get solo() { return third(); }, alternate: 'Alternate', stem: 'Stem set' };

/** The note before a recording is removed: what goes with it. */
export function removeRecordingText({ files = 'file', maps = 0 } = {}) {
    const what = files === 'folder' ? 'its folder of stems' : files === 'stems' ? 'their files' : files === 'file' ? 'its file' : '';
    const parts = [what, maps ? `${files === 'stems' ? 'their' : 'its'} ${plural(maps, 'mapping', 'mappings')}` : ''].filter(Boolean);
    return `Removes ${files === 'stems' ? 'these stems' : 'this recording'}${parts.length ? ` with ${parts.join(' and ')}` : ''} from the song. This cannot be undone.`;
}

/** The library's Needs attention list as sections. `data` is `folderLibrary.upkeep()`. */
export function attentionSections(data) {
    const unfiled = data.unfiled.map((u) => {
        const songs = (u.suggestedSongs.length ? u.suggestedSongs.map((s) => s.song) : u.songsInFolder).slice(0, 3);
        return {
            id: `unfiled:${u.path}`, name: u.name, path: u.path, meta: [u.dir, formatSize(u.size)].filter(Boolean),
            notes: [u.suggestedSongs.length ? 'The name matches a song in the same folder.' : 'Not in a song folder.', ...u.suggestions.map(suggestionText).filter(Boolean)],
            acts: [...songs.map((s) => ({ act: 'move-to', label: `Move to ${baseName(s)}`, data: { path: u.path, folder: s } })),
                { act: 'make-song', label: 'Make a song', data: { path: u.path, title: baseName(u.path).replace(/\.[^.]+$/, '') } },
                { act: 'keep-unfiled', label: 'Keep', data: { path: u.path, size: u.size } }],
        };
    });
    const withActions = data.rows.filter((r) => r.actions.length);
    const noActions = data.rows.filter((r) => !r.actions.length);
    const files = withActions.map((r) => ({
        id: r.id, name: r.rel || baseName(r.path) || r.path, path: r.path, meta: [r.level === 'above-song' ? r.folder : (r.folder ? baseName(r.folder) : ''), ...rowMeta(r)].filter(Boolean),
        // a deletable file can be ticked, so several are deleted with one confirm (decided 2026-11-28)
        ...(r.actions.some((a) => a.action === 'delete') ? { select: true, selectKey: r.id, selectLabel: 'Select for deleting', paths: r.actions.find((a) => a.action === 'delete').paths } : {}),
        notes: [kindText(r.kind)],
        acts: [...(r.actions.some((a) => a.action === 'delete') ? [{ act: 'delete', label: 'Delete', danger: true, data: { paths: r.actions.find((a) => a.action === 'delete').paths } }] : []),
            ...(r.actions.some((a) => a.action === 'keep') ? [{ act: 'keep', label: 'Keep', data: { rowId: r.id } }] : [])],
    }));
    const decide = [
        ...noActions.map((r) => ({ id: r.id, name: r.path, meta: rowMeta(r), notes: [kindText(r.kind), ...(r.suggestedName ? [`Suggested name: ${r.suggestedName}`] : [])], acts: [] })),
        ...data.others.map((o, i) => ({ id: `other:${i}:${o.path}`, name: o.path, meta: [], notes: [kindText(o.code || o.kind)], acts: [] })),
    ];
    return [
        { key: 'unfiled', title: 'Unfiled files', rows: unfiled, empty: 'No unfiled files.' },
        { key: 'files', title: 'Other files', rows: files, empty: 'No other files.', bulkDelete: files.some((f) => f.select) },
        { key: 'decide', title: 'Needs your decision', rows: decide, empty: 'Nothing to decide.' },
    ];
}

/** The Needs attention list as plain text for the clipboard: each section's heading, then one line per item with its full path and what is wrong. */
export function attentionText(sections) {
    return sections.filter((s) => s.rows.length)
        .map((s) => [`${s.title} (${s.rows.length})`, ...s.rows.map((r) => `- ${r.path || r.name}: ${r.notes.filter(Boolean).join(' ')}`)].join('\n'))
        .join('\n\n');
}

/** What a failed housekeeping call says to the person (the reason codes are folderLibraryHousekeeping.js's). */
export function failText(out) {
    if (!out) return 'Could not do that. Nothing was changed.';
    const p = out.problems || [];
    if (p.some((x) => String(x).startsWith('same-audio-already-mapped'))) return 'That audio is already a recording of this song. Nothing was changed.';
    if (p.some((x) => String(x).startsWith('already-mapped'))) return 'That file is already a recording of this song. Nothing was changed.';
    if (out.reason === 'changed') return 'The file changed while this list was open. Nothing was changed. Try again.';
    if (out.reason === 'not-offered') return 'That file can no longer be deleted from here. Nothing was changed.';
    if (out.reason === 'pack-never-deleted') return 'A music pack is never deleted from here.';
    if (out.reason === 'song-json-unreadable') return 'This song\'s file was made by a newer version, so it was not changed.';
    if (out.reason === 'book-folder') return 'A book folder has no recordings to assign.';
    if (out.partial) return 'Stopped part way. Files already moved are listed; nothing else was changed.';
    return 'Could not do that. Nothing was changed.';
}

// ---- markup ------------------------------------------------------------------------------------------------------------------------

const actButton = (a) => `<button type="button" class="tabpick-act${a.danger ? ' tabpick-danger' : ''}" data-act="${esc(a.act)}"${a.data ? ` data-d='${esc(JSON.stringify(a.data))}'` : ''}>${esc(a.label)}</button>`;

/**
 * One row. `state`: { pending: { rid, act, text, confirm, go }, chosen (the role picked in an open Assign), selected: Set (stem set ticks) }.
 * An open Assign shows the three kinds with nothing preselected and the Assign button off until one is picked; a pending delete or move shows its note and a
 * Cancel and a confirm button (the second step).
 */
export function rowHtml(r, state = {}) {
    const open = state.pending && state.pending.rid === r.id ? state.pending : null;
    const meta = r.meta.filter(Boolean).join(' · ');
    let tail;
    if (open && open.act === 'assign') {
        tail = `<div class="sf-confirm" role="group" aria-label="Assign ${esc(r.name)}">
            <span class="sf-confirm-note">What is this file?</span>
            <div role="radiogroup" aria-label="Kind of recording">${ASSIGN_CHOICES.map(assignText).map(([role, label, hint]) => `<label class="add-audio-role-row"><input type="radio" name="pfRole" value="${role}"${state.chosen === role ? ' checked' : ''}><span class="add-audio-role-text"><span>${esc(label)}</span><span class="add-stems-meta">${esc(hint)}</span></span></label>`).join('')}</div>
            <div class="sf-acts"><button type="button" class="tabpick-act" data-act="cancel">Cancel</button><button type="button" class="tabpick-act" data-act="assign-go"${state.chosen ? '' : ' disabled'}>Assign</button></div></div>`;
    } else if (open) {
        tail = `<div class="sf-confirm" role="group" aria-label="${esc(open.label || 'Confirm')}"><span class="sf-confirm-note">${esc(open.text)}</span>
            <div class="sf-acts"><button type="button" class="tabpick-act" data-act="cancel">Cancel</button><button type="button" class="tabpick-act${open.danger ? ' tabpick-danger' : ''}" data-act="${esc(open.go)}">${esc(open.confirm)}</button></div></div>`;
    } else tail = `<div class="sf-acts">${r.acts.map(actButton).join('')}</div>`;
    const key = r.selectKey ?? r.rel;
    const tick = r.select ? `<input type="checkbox" class="form-check-input flex-shrink-0" data-act="tick" aria-label="${esc(r.selectLabel ? `${r.selectLabel}: ${r.name}` : `Select ${r.name} for a stem set`)}"${state.selected?.has(key) ? ' checked' : ''}>` : '';
    return `<li class="sf-row" data-rid="${esc(r.id)}">${tick}<div class="sf-text"><span class="sf-name">${esc(r.name)}</span>${meta ? `<span class="sf-meta">${esc(meta)}</span>` : ''}${r.notes.filter(Boolean).map((n) => `<span class="sf-detail">${esc(n)}</span>`).join('')}</div>${tail}</li>`;
}

/** The sections as markup. A section with `hideEmpty` and no rows is left out; the stem set action sits under the audio rows once two are ticked. */
export function sectionsHtml(sections, state = {}) {
    return sections.map((s) => {
        if (!s.rows.length && s.hideEmpty) return '';
        const ticked = state.selected?.size || 0;
        const stem = s.stemAction && ticked >= 2
            ? (state.pending?.rid === '#stemset'
                ? `<div class="sf-bulk sf-confirm" role="group" aria-label="Make a stem set"><span class="sf-confirm-note">${esc(state.pending.text)}</span><div class="sf-acts"><button type="button" class="tabpick-act" data-act="cancel">Cancel</button><button type="button" class="tabpick-act" data-act="stemset-go">Make stem set</button></div></div>`
                : `<div class="sf-bulk"><span class="sf-confirm-note">${esc(plural(ticked, 'file', 'files'))} selected.</span><button type="button" class="tabpick-act" data-act="stemset">Make a stem set</button></div>`)
            : '';
        const del = s.bulkDelete && ticked >= 1
            ? (state.pending?.rid === '#bulkdelete'
                ? `<div class="sf-bulk sf-confirm" role="group" aria-label="Delete selected"><span class="sf-confirm-note">${esc(state.pending.text)}</span><div class="sf-acts"><button type="button" class="tabpick-act" data-act="cancel">Cancel</button><button type="button" class="tabpick-act tabpick-danger" data-act="bulk-delete-go">Delete</button></div></div>`
                : `<div class="sf-bulk"><span class="sf-confirm-note">${esc(plural(ticked, 'file', 'files'))} selected.</span><button type="button" class="tabpick-act tabpick-danger" data-act="bulk-delete">Delete selected</button></div>`)
            : '';
        const secRid = `#section:${s.key}`;
        const secOpen = state.pending?.rid === secRid ? state.pending : null;
        const secConfirm = secOpen
            ? `<div class="sf-bulk sf-confirm" role="group" aria-label="${esc(secOpen.label || 'Delete all')}"><span class="sf-confirm-note">${esc(secOpen.text)}</span><div class="sf-acts"><button type="button" class="tabpick-act" data-act="cancel">Cancel</button><button type="button" class="tabpick-act tabpick-danger" data-act="${esc(secOpen.go)}">${esc(secOpen.confirm)}</button></div></div>`
            : '';
        const headBtn = s.deleteAll && s.rows.length && !secOpen
            ? `<button type="button" class="tabpick-act tabpick-danger" data-act="section-delete" data-section="${esc(s.key)}" aria-label="Delete all ${esc(s.title.toLowerCase())}">Delete all</button>`
            : '';
        return `<section class="sf-section" aria-labelledby="pf_${esc(s.key)}"><div class="sf-section-head"><h6 class="sf-heading" id="pf_${esc(s.key)}">${esc(s.title)}${s.rows.length ? `<span class="sf-count"> · ${s.rows.length}</span>` : ''}</h6>${headBtn}</div>${secConfirm}
            ${s.rows.length ? `<ul class="sf-list">${s.rows.map((r) => rowHtml(r, state)).join('')}</ul>` : `<p class="sf-empty">${esc(s.empty)}</p>`}${stem}${del}</section>`;
    }).join('');
}
