// folderLibraryHousekeeping.js
// What a person does about files that are not mapped, in the folder library (path songs only; plan: song-folder-library-plan.md,
// stage 5, wiring step 5). Two halves, both over a store and a snapshot of what reconcile and the merge computed:
//   READ   `manageData` (one song: unmapped audio and other files, missing entries with relink candidates, the Unfiled files beside it) and
//          `upkeepData` (the whole tree: upkeep rows, Unfiled files, collisions and flags). Pure over the snapshot.
//   WRITE  assign, stem set, ignore, relink, keep, move Unfiled, delete. Plans come from storage/unmappedAssign.js; song.json changes go through
//          updateSongJson (ifVersion, merge entry by entry), moves through moveFile (the copy is verified before the source is deleted).
// Safety rules, each tested:
//   * nothing is deleted or moved unless the caller passes `confirmed: true`; the interface asks twice (the action, then Confirm);
//   * a delete is refused unless the path is one the upkeep scan offers to delete right now, so only noise is ever deletable; a `.mpak` is never deleted;
//   * a failure stops the run and deletes nothing more; the result lists what was done and what was not;
//   * a file the person did not ask about is never touched; no recents, nothing runs at startup, nothing is written to a pack or to library.json.
// Writes go only to the library's own store (the flag-gated IndexedDB library), which is passed in.
import { sha256 } from './mpak/core/index.js';
import { ConflictError, moveFile } from './storage/contract.js';
import { updateSongJson, readSongJson, JsonDocError } from './storage/songJson.js';
import { updateBookJson } from './storage/bookJson.js';
import { planAssignAudio, planIgnore, planRelink, planMoveUnfiled, applyPlan } from './storage/unmappedAssign.js';
import { classifyUnmapped, classifyUnfiled, instrumentFromName } from './storage/unmappedFiles.js';
import { scanUpkeep } from './storage/upkeepScan.js';
import { keepFile } from './storage/libraryRecords.js';
import { saveStemsJson, newStemsJson } from './storage/stemsJson.js';
import { stemGroupId } from './storage/songFolderMerge.js';
import { cleanLayoutName, foldName, uniqueName } from './storage/layoutNames.js';

const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

class PlanRefused extends Error { constructor(problems) { super(problems.join(', ')); this.problems = problems; } }

/** A failed write as the result the interface shows: a conflict is "changed", an unreadable song.json is "unreadable". */
function failure(err) {
    if (err instanceof PlanRefused) return { ok: false, reason: 'plan', problems: err.problems };
    if (err instanceof ConflictError) return { ok: false, reason: 'changed' };
    if (err instanceof JsonDocError) return { ok: false, reason: 'song-json-unreadable' };
    return { ok: false, reason: 'error', message: err?.message || String(err) };
}

// ---- read ------------------------------------------------------------------------------------------------------------------------

/**
 * Everything Manage files shows for one song: `classifyUnmapped` for its folder plus the Unfiled files of the same folder (the ones whose
 * suggested songs name this song are first). Null for an unknown path or a folder that has both markers (it has no view).
 * @param snap  { reconciled: { roots, unfiled, issues, state }, views: Map }
 */
export function manageData(snap, path, { meta = {} } = {}) {
    const root = snap?.reconciled?.roots?.find((r) => r.path === path);
    const view = snap?.views?.get(path);
    if (!root || !view) return null;
    const unmapped = classifyUnmapped({ root, view, unfiled: snap.reconciled.unfiled, meta });
    const dir = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const unfiled = classifyUnfiled(snap.reconciled, { meta }).items.filter((i) => i.dir === dir)
        .sort((a, b) => Number(b.suggestedSongs.some((s) => s.song === path)) - Number(a.suggestedSongs.some((s) => s.song === path)) || (a.path < b.path ? -1 : 1));
    return { path, root, view, kind: root.kind, unmapped, unfiled, flags: root.flags || [] };
}

/**
 * The library's Needs attention list: upkeep rows over the whole tree, the Unfiled files (audio and scores, with the songs they may belong to), and the
 * collisions and flags the folder library reports that the upkeep scan does not list. `attention` is `folderLibrary.needsAttention()`.
 */
export function upkeepData(snap, { attention = [], ignored = [], folders = null } = {}) {
    const upkeep = scanUpkeep(snap.reconciled, { views: snap.views, folders, ignored });
    const have = new Set(upkeep.rows.map((r) => `${r.kind}:${r.path}`));
    const others = attention.filter((a) => a.kind !== 'unfiled' && !have.has(`${a.code || a.kind}:${a.path}`));
    const unfiled = classifyUnfiled(snap.reconciled);
    const keptIndex = new Set(ignored.map((i) => String(i.path).normalize('NFC').toLowerCase()));
    const items = unfiled.items.filter((i) => !keptIndex.has(i.path.normalize('NFC').toLowerCase()));
    return { rows: upkeep.rows, notScanned: upkeep.notScanned, unfiled: items, others, counts: { upkeep: upkeep.rows.length, unfiled: items.length, others: others.length, total: upkeep.rows.length + items.length + others.length } };
}

// ---- write: assign ---------------------------------------------------------------------------------------------------------------

async function fileFacts(store, path) {
    const bytes = await store.read(path);
    return { size: bytes.byteLength, sha256: await sha256(bytes) };
}

const songDocUpdate = (store, root, change, { songBaseline } = {}) =>
    (root.kind === 'book' ? Promise.reject(new JsonDocError('A book folder has no song.json')) : updateSongJson(store, root.path, change, songBaseline ? { baseline: songBaseline.get() } : {}));

/**
 * Assign one unmapped audio file as original, backing or alternate. The file is hashed here (never when a pack opens), the plan is made from the stored
 * song.json and applied through updateSongJson, and the new recording becomes the chosen one for original and backing (decided 2026-11-24).
 * @param ctx  { root, view }   req { rel, role }   opts { songBaseline? }
 */
export async function assignAudio(store, { root, view }, { rel, role }, opts = {}) {
    if (!view.unmapped.audio.includes(rel)) return { ok: false, reason: 'not-unmapped' };
    if (root.kind === 'book') return { ok: false, reason: 'book-folder' };
    try {
        const path = `${root.path}/${rel}`;
        const facts = await fileFacts(store, path);
        let id = null;
        await songDocUpdate(store, root, (draft) => {
            const plan = planAssignAudio(draft, { role, file: { path: rel, ...facts } });
            if (!plan.ok) throw new PlanRefused(plan.problems);
            id = plan.recordings[0].id;
            return applyPlan(draft, plan);
        }, opts);
        return { ok: true, recordingId: id, role };
    } catch (err) { return failure(err); }
}

/** Ignore: the file stays where it is and is not offered again (song.json `ignored`). */
export async function ignoreAudio(store, { root }, { rel }, opts = {}) {
    if (root.kind === 'book') return keepInBook(store, root, rel);
    try {
        await songDocUpdate(store, root, (draft) => {
            const plan = planIgnore(draft, [rel]);
            if (!plan.ok) throw new PlanRefused(plan.problems);
            return applyPlan(draft, plan);
        }, opts);
        return { ok: true };
    } catch (err) { return failure(err); }
}

const keepInBook = async (store, root, rel) => {
    try {
        await updateBookJson(store, root.path, (draft) => { const l = Array.isArray(draft.ignored) ? draft.ignored : (draft.ignored = []); if (!l.includes(rel)) l.push(rel); return draft; });
        return { ok: true };
    } catch (err) { return failure(err); }
};

/**
 * Several unmapped audio files become one stem set: a stem group folder `<Song>/<Group name>/` with stems.json (stemsJson.js), the files MOVED in (the copy is
 * verified before the original is deleted), as decided for stem groups on 2026-11-24 (not one song.json recording per file). stems.json is written first, with each
 * file's hash and size; a failure stops, deletes nothing more and lists what moved and what did not. Needs `confirmed: true` (the move is the confirmed step).
 * @param req  { rels: [name], groupName?: 'Stems', instruments?: { [rel]: name }, confirmed }
 */
export async function assignStemSet(store, { root, view }, { rels, groupName = 'Stems', instruments = {}, confirmed = false }) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    if (root.kind === 'book') return { ok: false, reason: 'book-folder' };
    const list = [...new Set(rels || [])];
    if (list.length < 2) return { ok: false, reason: 'needs-two-files' };
    if (list.some((r) => !view.unmapped.audio.includes(r))) return { ok: false, reason: 'not-unmapped' };
    try {
        const items = [];
        for (const rel of list) items.push({ rel, from: `${root.path}/${rel}`, ...(await fileFacts(store, `${root.path}/${rel}`)) });
        const wanted = items.map((i) => i.sha256).sort().join(',');
        if (view.recordings.some((r) => r.stemGroup && r.sources.map((x) => x.sha256 || '').sort().join(',') === wanted)) return { ok: false, reason: 'already-a-group' };
        const prefix = `${root.path}/`;
        const top = new Set((await store.list(prefix)).map((e) => foldName(e.path.slice(prefix.length).split('/')[0])));
        top.add('sync');
        const dir = uniqueName(cleanLayoutName(groupName, { kind: 'folder', fallback: 'Stems' }), top, { kind: 'folder' });
        const folder = `${root.path}/${dir}`;
        const taken = new Set(['stems.json']);
        for (const i of items) { i.file = uniqueName(cleanLayoutName(baseName(i.rel), { kind: 'file', fallback: 'Stem' }), taken, { kind: 'file' }); taken.add(foldName(i.file)); }
        const doc = { ...newStemsJson(), stems: items.map((i) => ({ file: i.file, name: i.file.replace(/\.[^.]+$/, ''), instrument: instruments[i.rel] || instrumentFromName(i.rel) || 'other', sha256: i.sha256, size: i.size })) };
        await saveStemsJson(store, folder, { base: null, baseVersion: null, next: doc });
        const moved = [];
        for (const i of items) {
            try { await moveFile(store, i.from, `${folder}/${i.file}`); moved.push(i.rel); } catch (err) {
                return { ok: false, reason: err instanceof ConflictError ? 'changed' : 'error', dir, partial: true, moved, notMoved: items.map((x) => x.rel).filter((r) => !moved.includes(r)) };
            }
        }
        return { ok: true, dir, recordingId: stemGroupId(dir), moved };
    } catch (err) { return failure(err); }
}

// ---- write: relink, move ---------------------------------------------------------------------------------------------------------

/**
 * Relink a missing entry to a same-size file: in the folder (only song.json changes) or Unfiled (the file is moved into the folder first, verified, then song.json
 * changes). The sha256 stays as recorded. Needs `confirmed: true` when a file moves.
 * @param req  { recordingId, from (the entry's rel path), to: { path (full store path), size, unfiled? }, confirmed? }
 */
export async function relinkEntry(store, snap, { root, view }, { recordingId, from, to, confirmed = false }, opts = {}) {
    if (root.kind === 'book') return { ok: false, reason: 'book-folder' };
    try {
        const doc = (await songDocUpdateRead(store, root)).doc;
        let moveInto = null;
        if (to.unfiled) {
            moveInto = planMoveUnfiled(snap.reconciled, { files: [to.path], folder: root.path });
            if (!moveInto.ok) return { ok: false, reason: 'plan', problems: moveInto.problems };
            if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
        }
        const toRel = to.unfiled ? null : to.path.slice(root.path.length + 1);
        const plan = planRelink(doc, { recordingId, from, to: to.unfiled ? { ...to, unfiled: true } : { path: toRel, size: to.size }, moveInto });
        if (!plan.ok) return { ok: false, reason: 'plan', problems: plan.problems };
        for (const step of plan.steps) await moveFile(store, step.from, step.to, { ifVersion: step.ifVersion });
        await songDocUpdate(store, root, (draft) => applyPlan(draft, plan), opts);
        return { ok: true, to: plan.to };
    } catch (err) { return failure(err); }
}

async function songDocUpdateRead(store, root) {
    const s = await readSongJson(store, root.path);
    if (!s) return { doc: { recordings: [], ignored: [] } };
    if (!s.doc || s.readOnly) throw new JsonDocError('song.json cannot be read');
    return s;
}

/**
 * Move Unfiled files into a song folder (or into a new song folder next to them). Needs `confirmed: true`. Each move is verified before the original goes; the
 * first failure stops the run and the result lists what moved and what did not.
 * @param req  { files: [path], folder } or { files, create: { title } }, confirmed
 */
export async function moveUnfiled(store, snap, req) {
    const plan = planMoveUnfiled(snap.reconciled, req);
    if (!plan.ok) return { ok: false, reason: 'plan', problems: plan.problems };
    if (req.confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    const moved = [];
    for (const step of plan.steps) {
        try { await moveFile(store, step.from, step.to, { ifVersion: step.ifVersion }); moved.push(step.to); } catch (err) {
            return { ...failure(err), partial: moved.length > 0, moved, notMoved: plan.steps.map((s) => s.to).filter((t) => !moved.includes(t)) };
        }
    }
    return { ok: true, folder: plan.folder, moved, targets: plan.targets };
}

// ---- write: keep, delete ---------------------------------------------------------------------------------------------------------

/**
 * Keep a row of the upkeep list: a file in a song or book folder goes into that document's `ignored`; a file above song level is recorded in
 * `_library/ignored/` with its size (a changed size asks again). `action` is the row's `keep` action as the scan gave it.
 */
export async function keepRow(store, row, action, opts = {}) {
    try {
        if (action?.ignoreRecord) { await keepFile(store, action.ignoreRecord.path, action.ignoreRecord.size); return { ok: true }; }
        const ig = action?.ignore;
        if (!ig) return { ok: false, reason: 'no-keep-action' };
        if (ig.doc === 'book.json') return keepInBook(store, { path: ig.folder }, ig.entry);
        await updateSongJson(store, ig.folder, (draft) => {
            const plan = planIgnore(draft, [ig.entry]);
            if (!plan.ok) throw new PlanRefused(plan.problems);
            return applyPlan(draft, plan);
        }, opts.songBaseline ? { baseline: opts.songBaseline.get() } : {});
        return { ok: true };
    } catch (err) { return failure(err); }
}

/** The paths the upkeep scan offers to delete right now (a file path only). */
export function deletablePaths(upkeepRows) {
    const out = new Set();
    for (const r of upkeepRows) for (const a of r.actions || []) if (a.action === 'delete') for (const p of a.paths) if (!p.endsWith('/')) out.add(p);
    return out;
}

/**
 * Delete files the upkeep scan offers to delete. Refuses without `confirmed: true`, refuses any path the scan does not offer now, and never deletes a `.mpak`.
 * Each file is deleted with the version the scan saw, so a file changed since is kept and reported. Stops at the first failure.
 * @param req  { paths: [full store path], confirmed }   `rows` the current upkeep rows
 */
export async function deleteOffered(store, snap, rows, { paths, confirmed = false }) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', deleted: [], kept: [] };
    const list = [...new Set(paths || [])];
    if (!list.length) return { ok: false, reason: 'nothing-to-delete', deleted: [], kept: [] };
    const allowed = deletablePaths(rows);
    const refused = list.filter((p) => /\.mpak$/i.test(p) || !allowed.has(p));
    if (refused.length) return { ok: false, reason: refused.some((p) => /\.mpak$/i.test(p)) ? 'pack-never-deleted' : 'not-offered', refused, deleted: [], kept: list };
    const table = snap.reconciled.state?.table || {};
    const deleted = [];
    for (const p of list) {
        try { await store.delete(p, { ifVersion: table[p]?.version }); deleted.push(p); } catch (err) {
            return { ...failure(err), deleted, kept: list.filter((x) => !deleted.includes(x)) };
        }
    }
    return { ok: true, deleted, kept: [] };
}

// ---- write: remove a recording the person added, or a missing entry ---------------------------------------------------------------

/** The song.json recording ids of a view recording (an alternate mapping row shares its lead's id). */
const songJsonIds = (rec) => (rec?.origins || []).filter((o) => o.kind === 'song.json').map((o) => o.id);

/** Drops a recording id from a song.json draft: its entry, its song-level mapping entries and any role picking it. */
function dropRecording(draft, id) {
    draft.recordings = (draft.recordings || []).filter((r) => r?.id !== id);
    draft.sync = (draft.sync || []).filter((e) => e?.recording !== id);
    for (const [role, pick] of Object.entries(draft.selected || {})) if (pick === id) delete draft.selected[role];
    return draft;
}

/**
 * Removes a recording the person added to a song (decided 2026-11-28): only one song.json holds, never a pack's (the pack is never written).
 * First song.json drops its entry, its mapping entries and any role that picked it; then its files in the song folder go: its audio files that
 * no other recording uses, and its mapping files, each with the version the list saw (a file changed since is kept and reported). A stem group
 * goes with its folder. Needs `confirmed: true`.
 * @param req { recordingId, recordingIds (several, removed together), confirmed }
 * @returns { ok, deleted: [path], kept: [path] } | { ok: false, reason }
 */
export async function removeRecording(store, snap, { root, view }, { recordingId, recordingIds = null, confirmed = false }, opts = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    // recordingIds: several at once (a stem set kept as one song.json recording per stem), in one song.json write
    const wanted = Array.isArray(recordingIds) && recordingIds.length ? recordingIds : [recordingId];
    const recs = wanted.map((id) => (view?.recordings || []).find((r) => r.id === id));
    if (recs.some((r) => !r)) return { ok: false, reason: 'unknown-recording' };
    if (recs.some((r) => r.origins.some((o) => o.kind === 'pack'))) return { ok: false, reason: 'in-pack' };
    const ids = recs.flatMap(songJsonIds), groups = recs.map((r) => r.stemGroup?.dir).filter(Boolean);
    if (recs.some((r) => !songJsonIds(r).length && !r.stemGroup)) return { ok: false, reason: 'not-removable' };
    const removing = new Set(recs.map((r) => r.id));
    const table = snap?.reconciled?.state?.table || {};
    const inFolder = (rel) => `${root.path}/${rel}`;
    // their files: audio sources no other recording names, their mapping files, and a stem group's whole folder
    const usedElsewhere = new Set(view.recordings.filter((r) => !removing.has(r.id) && !removing.has(r.alternateSyncOf)).flatMap((r) => (r.sources || []).filter((s) => s.type === 'file' && s.path).map((s) => s.path)));
    const files = new Set();
    for (const rec of recs) if (!rec.stemGroup) for (const s of rec.sources || []) if (s.type === 'file' && s.path && !usedElsewhere.has(s.path)) files.add(inFolder(s.path));
    for (const r of view.recordings.filter((x) => removing.has(x.id) || removing.has(x.alternateSyncOf))) {
        for (const sy of r.syncs || []) for (const o of sy.origins || []) {
            if (o.kind === 'song.json' && o.file) files.add(inFolder(o.file));
            if (o.kind === 'tab-folder' && o.file) files.add(inFolder(o.file));
        }
    }
    for (const group of groups) for (const p of Object.keys(table)) if (p.startsWith(`${inFolder(group)}/`)) files.add(p);
    try {
        if (ids.length || groups.length) {
            await songDocUpdate(store, root, (draft) => {
                // every mapping file song.json lists for the recording goes too, also one the view could not attach to a score
                for (const e of draft.sync || []) if (ids.includes(e?.recording) && typeof e.file === 'string') files.add(inFolder(e.file));
                for (const id of ids) dropRecording(draft, id);
                for (const rec of recs) if (rec.stemGroup) for (const [role, pick] of Object.entries(draft.selected || {})) if (pick === rec.id) delete draft.selected[role];
                return draft;
            }, opts);
        }
    } catch (err) { return failure(err); }
    const deleted = [], kept = [];
    for (const p of [...files].sort()) {
        if (!table[p]) continue;   // already gone
        try { await store.delete(p, { ifVersion: table[p].version }); deleted.push(p); } catch (err) { if (err instanceof ConflictError) kept.push(p); else return { ...failure(err), deleted, kept: [...files].filter((x) => !deleted.includes(x)) }; }
    }
    return { ok: true, deleted, kept };
}

/**
 * "Remove from the song" for a missing entry (a file song.json names that is not there, with nothing to relink to): the source goes from its recording;
 * a recording left with no source goes with its mapping entries and picks. Only song.json changes (the file is already gone). Needs `confirmed: true`.
 * @param req { recordingId, path (the missing source's path in the song folder), confirmed }
 */
export async function removeMissing(store, { root, view }, { recordingId, path, confirmed = false }, opts = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    if (!(view?.missing || []).some((m) => m.recording === recordingId && m.path === path)) return { ok: false, reason: 'not-missing' };
    try {
        let changed = false;
        await songDocUpdate(store, root, (draft) => {
            const entry = (draft.recordings || []).find((r) => r?.id === recordingId);
            if (!entry) return draft;
            entry.sources = (entry.sources || []).filter((s) => !(s?.type === 'file' && s.path === path));
            if (!entry.sources.length) dropRecording(draft, recordingId);
            changed = true;
            return draft;
        }, opts);
        return changed ? { ok: true } : { ok: false, reason: 'not-in-song-json' };
    } catch (err) { return failure(err); }
}
