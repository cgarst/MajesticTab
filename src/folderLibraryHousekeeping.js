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
import { SLOTS, partOfRole, roleForPart, isSlot } from './audioSync/slots.js';
import { sha256 } from './mpak/core/index.js';
import { ConflictError, moveFile } from './storage/contract.js';
import { updateSongJson, readSongJson, JsonDocError } from './storage/songJson.js';
import { updateBookJson } from './storage/bookJson.js';
import { planAssignAudio, planIgnore, planRelink, planMoveUnfiled, applyPlan } from './storage/unmappedAssign.js';
import { classifyUnmapped, classifyUnfiled, instrumentFromName } from './storage/unmappedFiles.js';
import { scanUpkeep } from './storage/upkeepScan.js';
import { keepFile } from './storage/libraryRecords.js';
import { saveStemsJson, newStemsJson } from './storage/stemsJson.js';
import { libraryRule } from './storage/libraryRules.js';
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
 * The reader's folder-level `name-problem` flag is left out: the scan has a row for each bad name, and the flag's line would blame the folder.
 */
export function upkeepData(snap, { attention = [], ignored = [], folders = null } = {}) {
    const upkeep = scanUpkeep(snap.reconciled, { views: snap.views, folders, ignored });
    const have = new Set(upkeep.rows.map((r) => `${r.kind}:${r.path}`));
    const others = attention.filter((a) => a.kind !== 'unfiled' && a.code !== 'name-problem' && !have.has(`${a.code || a.kind}:${a.path}`));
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
 * Assign one unmapped audio file as original, backing, solo or alternate. The file is hashed here (never when a pack opens), the plan is made from the stored
 * song.json and applied through updateSongJson, and the new recording becomes the chosen one for original, backing and solo (decided 2026-11-24).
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
        return { ok: true, dir, recordingId: await libraryRule('stemGroupId', { dir }), moved };
    } catch (err) { return failure(err); }
}

/** The loose stems of a view: song.json recordings with role `stem` and one file each, outside any stem group or pack (the shape an older Convert this library wrote). */
export function looseStems(view) {
    return (view?.recordings || []).filter((r) => r.role === 'stem' && !r.stemGroup && !r.alternateSyncOf
        && r.origins.length && r.origins.every((o) => o.kind === 'song.json')
        && (r.sources || []).filter((s) => s.type === 'file' && s.path).length === 1);
}

/**
 * Regroups a song's loose stems (one song.json recording per stem) into a stem group folder, the form the library plays as one set: `<Song>/Stems/` with
 * stems.json, the files MOVED in (each copy verified before its original goes). The set's mapping is the lead's (the stem the others name in syncFrom, else the one
 * with mapping entries): its song.json entries and files are renamed to the group id; a recording that shared a stem's mapping shares the group's; a pick of a stem
 * becomes the group, and the group is picked as the original when nothing is. Order: stems.json, the moves, the mapping files, then song.json, so a stop part way
 * leaves every file in place and a second run continues.
 * A song whose stems.json
 * already lists files that are still at the top of the song folder (same name and size; a run that stopped, or one on a device that did not hold the files)
 * is finished the same way. Needs `confirmed: true`.
 * @returns { ok: true, dir, recordingId, moved } | { ok: false, reason, ... }
 */
export async function groupLooseStems(store, snap, { root, view }, { confirmed = false } = {}, opts = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    if (root.kind === 'book') return { ok: false, reason: 'book-folder' };
    const prefix = `${root.path}/`;
    let listing;
    try { listing = await store.list(prefix); } catch (err) { return failure(err); }
    const byPath = new Map(listing.map((e) => [e.path, e]));
    const runMoves = async (pairs, dir) => {
        const moved = [];
        for (const { rel, from, to } of pairs) {
            try { await moveFile(store, from, to); moved.push(rel); } catch (err) {
                return { ok: false, reason: err instanceof ConflictError ? 'changed' : 'error', message: err?.message, dir, partial: true, moved, notMoved: pairs.map((x) => x.rel).filter((r) => !moved.includes(r)) };
            }
        }
        return { ok: true, moved };
    };

    const stems = looseStems(view);
    if (stems.length < 2) {
        // finish a group whose files are still at the top of the song folder
        const pairs = [];
        let group = null;
        for (const rec of (view?.recordings || []).filter((r) => r.stemGroup)) {
            for (const m of (view.missing || []).filter((x) => x.recording === rec.id)) {
                const file = baseName(m.path);
                const size = rec.sources.find((s) => s.path === m.path)?.size;
                const here = byPath.get(`${prefix}${file}`);
                if (!here || (Number.isInteger(size) && here.size !== size)) continue;
                pairs.push({ rel: file, from: here.path, to: `${prefix}${m.path}` });
                group = rec;
            }
        }
        if (!pairs.length) return { ok: false, reason: 'needs-two-stems' };
        const out = await runMoves(pairs, group.stemGroup.dir);
        return out.ok ? { ok: true, dir: group.stemGroup.dir, recordingId: group.id, moved: out.moved, finished: true } : out;
    }

    const table = snap?.reconciled?.state?.table || {};
    const srcOf = (r) => (r.sources || []).find((s) => s.type === 'file' && s.path);
    const ids = new Set(stems.map((r) => r.id));
    const led = stems.map((r) => r.syncFrom).filter((id) => ids.has(id));
    const lead = stems.find((r) => r.id === led[0]) || stems.find((r) => r.syncs?.length) || stems[0];
    if (stems.some((r) => r !== lead && r.syncs?.length)) return { ok: false, reason: 'several-mappings' };
    try {
        const doc = (await songDocUpdateRead(store, root)).doc;
        // a Stems folder from an earlier run that stopped part way: its stems.json lists these files
        const wanted = stems.map((r) => srcOf(r).sha256 || '').sort().join(',');
        const again = (view.recordings || []).find((r) => r.stemGroup && r.stemGroup.stems.map((x) => (r.sources.find((s) => s.path === x.path)?.sha256) || '').sort().join(',') === wanted);
        const items = stems.map((r) => ({ rec: r, rel: srcOf(r).path, sha256: srcOf(r).sha256, size: srcOf(r).size }));
        let dir;
        if (again) {
            dir = again.stemGroup.dir;
            for (const i of items) i.file = again.stemGroup.stems.find((x) => (again.sources.find((s) => s.path === x.path)?.sha256) === i.sha256)?.file;
        } else {
            const top = new Set(listing.map((e) => foldName(e.path.slice(prefix.length).split('/')[0])));
            top.add('sync');
            dir = uniqueName('Stems', top, { kind: 'folder' });
            const taken = new Set(['stems.json']);
            for (const i of items) {
                i.file = uniqueName(cleanLayoutName(baseName(i.rel), { kind: 'file', fallback: 'Stem' }), taken, { kind: 'file' });
                taken.add(foldName(i.file));
                if (!i.sha256 || !Number.isInteger(i.size)) Object.assign(i, await fileFacts(store, `${prefix}${i.rel}`));
            }
            const stemsDoc = { ...newStemsJson(), stems: items.map((i) => ({ file: i.file, name: i.rec.label || i.file.replace(/\.[^.]+$/, ''), instrument: i.rec.extra?.stem?.instrument || instrumentFromName(i.rel) || 'other', sha256: i.sha256, size: i.size })) };
            await saveStemsJson(store, `${prefix}${dir}`, { base: null, baseVersion: null, next: stemsDoc });
        }
        const id = await libraryRule('stemGroupId', { dir });
        const pairs = items.filter((i) => table[`${prefix}${i.rel}`] || byPath.has(`${prefix}${i.rel}`)).map((i) => ({ rel: i.rel, from: `${prefix}${i.rel}`, to: `${prefix}${dir}/${i.file}` }));
        const out = await runMoves(pairs, dir);
        if (!out.ok) return out;
        // the lead's mapping files say which recording they are for: the group now
        const leadFiles = (doc.sync || []).filter((e) => e?.recording === lead.id && typeof e.file === 'string').map((e) => e.file);
        for (const rel of leadFiles) {
            const path = `${prefix}${rel}`;
            const st = await store.stat(path);
            if (!st) continue;
            let data;
            try { data = JSON.parse(new TextDecoder().decode(await store.read(path))); } catch { continue; }
            if (!data || typeof data !== 'object' || data.recording === id) continue;
            await store.write(path, new TextEncoder().encode(`${JSON.stringify({ ...data, recording: id }, null, 2)}\n`), { ifVersion: st.version });
        }
        await songDocUpdate(store, root, (draft) => {
            draft.recordings = (draft.recordings || []).filter((r) => !ids.has(r?.id));
            for (const r of draft.recordings) if (r && ids.has(r.syncFrom)) r.syncFrom = id;
            for (const e of draft.sync || []) if (e?.recording === lead.id) e.recording = id;
            draft.sync = (draft.sync || []).filter((e) => !ids.has(e?.recording));
            draft.selected = draft.selected && typeof draft.selected === 'object' ? draft.selected : {};
            for (const [role, pick] of Object.entries(draft.selected)) if (ids.has(pick)) draft.selected[role] = id;
            if (!draft.selected.original && !draft.recordings.some((r) => r?.role === 'original')) draft.selected.original = id;
            return draft;
        }, opts);
        return { ok: true, dir, recordingId: id, moved: out.moved };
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

// ---- write: the part a YouTube video is listed under (the Sound panel's Move and Remove) -----------------------------------

export { partOfRole };
/** Where a video moved or removed without a said part goes: between Full band and Backing. */
const otherPart = (part) => (part === 'backing' ? 'original' : 'backing');
const isVideo = (videoId) => (s) => s?.type === 'youtube' && s.videoId === videoId;
const videoRecordings = (view, videoId) => (view?.recordings || []).filter((r) => !r.alternateSyncOf && (r.sources || []).some(isVideo(videoId)));
/** A recording that is nothing but this video: its role and its life are the video's. One that also holds audio keeps both. */
const videoOnly = (rec, videoId) => !rec.stemGroup && rec.sources.every(isVideo(videoId));
const inPackOnly = (rec) => rec.origins.some((o) => o.kind === 'pack');

/** Writes `role` on the recording's song.json entry; a recording only a pack holds gets an entry that overrides the pack's role. */
function setRole(draft, rec, videoId, role) {
    const ids = songJsonIds(rec);
    const entry = (draft.recordings || []).find((r) => ids.includes(r?.id));
    if (entry) entry.role = role;
    else (draft.recordings ||= []).push({ id: rec.origins[0].id, role, sources: [{ type: 'youtube', videoId }] });
}

function setPicks(draft, change) {
    const sel = draft.selected && typeof draft.selected === 'object' ? draft.selected : {};
    change(sel);
    if (Object.keys(sel).length) draft.selected = sel; else delete draft.selected;
}

/**
 * Moves a video from one part to another in song.json: the role of a recording that is only this video (its mappings stay with it),
 * and the part's pick, which goes to the new part when that has none. @param req { videoId, from, to }
 */
export async function moveVideo(store, { root, view }, { videoId, from, to = otherPart(from) }, opts = {}) {
    if (!isSlot(to) || to === from) return { ok: false, reason: 'unknown-role' };
    const recs = videoRecordings(view, videoId);
    if (!recs.length) return { ok: false, reason: 'unknown-recording' };
    try {
        await songDocUpdate(store, root, (draft) => {
            for (const rec of recs) {
                if (videoOnly(rec, videoId)) setRole(draft, rec, videoId, roleForPart(rec.role, to));
                setPicks(draft, (sel) => { if (sel[from] === rec.id) { delete sel[from]; sel[to] ||= rec.id; } });
            }
            return draft;
        }, opts);
        return { ok: true };
    } catch (err) { return failure(err); }
}

/**
 * Removes a video's listing in one part. When the other part still lists it, only this part's pick (and role) goes. Otherwise the video
 * leaves the song: a recording that is only this video goes with its mappings; one that also holds audio loses the video source and keeps
 * the rest; one a pack holds is never written into the pack, song.json `removed` hides it. @param req { videoId, from, listedElsewhere }
 */
export async function removeVideo(store, snap, ctx, { videoId, from, listedElsewhere = false }, opts = {}) {
    const { root, view } = ctx;
    const recs = videoRecordings(view, videoId);
    if (!recs.length) return { ok: true };   // not in the song: nothing to take out
    const others = SLOTS.filter((s) => s !== from);
    // the other part that still lists the video: one that remembers it, has it picked, or is what its role says
    const keptIn = (rec) => (listedElsewhere ? (isSlot(listedElsewhere) ? listedElsewhere : otherPart(from)) : null)
        || others.find((s) => view.selected?.[s] === rec.id)
        || (videoOnly(rec, videoId) && rec.role && others.includes(partOfRole(rec.role)) ? partOfRole(rec.role) : null);
    const stays = (rec) => Boolean(keptIn(rec));
    try {
        for (const rec of recs) {
            const only = videoOnly(rec, videoId);
            if (!stays(rec) && only && !inPackOnly(rec)) {
                const out = await removeRecording(store, snap, ctx, { recordingId: rec.id, confirmed: true }, opts);
                if (!out.ok) return out;
                continue;
            }
            if (!stays(rec) && !only && inPackOnly(rec)) return { ok: false, reason: 'in-pack' };
            const files = new Set();
            await songDocUpdate(store, root, (draft) => {
                setPicks(draft, (sel) => { if (sel[from] === rec.id && (stays(rec) || only)) delete sel[from]; });
                if (stays(rec)) {
                    if (only && partOfRole(rec.role) === from) setRole(draft, rec, videoId, roleForPart(rec.role, keptIn(rec)));
                } else if (only) {   // a pack's video: hidden, with what the person added to it
                    for (const id of songJsonIds(rec)) {
                        for (const e of draft.sync || []) if (e?.recording === id && typeof e.file === 'string') files.add(`${root.path}/${e.file}`);
                        dropRecording(draft, id);
                    }
                    setPicks(draft, (sel) => { for (const part of Object.keys(sel)) if (sel[part] === rec.id) delete sel[part]; });
                    draft.removed = [...new Set([...(draft.removed || []), `yt:${videoId}`])];
                } else {
                    const ids = songJsonIds(rec);
                    for (const e of draft.recordings || []) if (ids.includes(e?.id)) e.sources = (e.sources || []).filter((s) => !isVideo(videoId)(s));
                }
                return draft;
            }, opts);
            const table = snap?.reconciled?.state?.table || {};
            for (const p of files) if (table[p]) { try { await store.delete(p, { ifVersion: table[p].version }); } catch (err) { if (!(err instanceof ConflictError)) throw err; } }
        }
        return { ok: true };
    } catch (err) { return failure(err); }
}

// ---- write: remove a recording's audio (the Sound panel's Remove on an audio file) ----------------------------------------

/**
 * Removes the audio of a recording. A recording that is only audio goes as removeRecording takes it. One that also holds a video
 * keeps the video and its mappings: its file sources leave song.json and its files go, unless another recording uses them. A pack's
 * recording is refused (the pack is never written).
 * @param req { recordingId, confirmed }
 */
export async function removeAudio(store, snap, ctx, { recordingId, confirmed = false }, opts = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    const { root, view } = ctx;
    const rec = (view?.recordings || []).find((r) => r.id === recordingId);
    if (!rec) return { ok: false, reason: 'unknown-recording' };
    if (rec.stemGroup || rec.sources.every((s) => s.type === 'file')) return removeRecording(store, snap, ctx, { recordingId, confirmed }, opts);
    if (inPackOnly(rec)) return { ok: false, reason: 'in-pack' };
    const ids = songJsonIds(rec);
    if (!ids.length) return { ok: false, reason: 'not-removable' };
    const usedElsewhere = new Set(view.recordings.filter((r) => r.id !== rec.id && r.alternateSyncOf !== rec.id).flatMap((r) => (r.sources || []).filter((s) => s.type === 'file').map((s) => s.path)));
    try {
        await songDocUpdate(store, root, (draft) => {
            for (const e of draft.recordings || []) if (ids.includes(e?.id)) e.sources = (e.sources || []).filter((s) => s?.type !== 'file');
            return draft;
        }, opts);
    } catch (err) { return failure(err); }
    const table = snap?.reconciled?.state?.table || {};
    const deleted = [], kept = [];
    for (const s of rec.sources) {
        const p = s.type === 'file' && s.path && !usedElsewhere.has(s.path) ? `${root.path}/${s.path}` : null;
        if (!p || !table[p]) continue;
        try { await store.delete(p, { ifVersion: table[p].version }); deleted.push(p); } catch (err) { if (err instanceof ConflictError) kept.push(p); else return { ...failure(err), deleted, kept }; }
    }
    return { ok: true, deleted, kept };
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

/**
 * "Remove from the song" for a mapping file song.json names that is not there: its entries leave song.json and nothing else changes.
 * Refused when the file is there after all. Needs `confirmed: true`.
 * @param req { file (the path in the song folder, as song.json names it), confirmed }
 */
export async function removeMissingSync(store, { root, view }, { file, confirmed = false }, opts = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    if (!(view?.problems || []).some((p) => p.code === 'sync-file-unreadable' && p.detail === 'missing' && p.file === file)) return { ok: false, reason: 'not-missing' };
    try {
        if (await store.stat(`${root.path}/${file}`)) return { ok: false, reason: 'not-missing' };
        await songDocUpdate(store, root, (draft) => {
            draft.sync = (draft.sync || []).filter((e) => e?.file !== file);
            return draft;
        }, opts);
        return { ok: true };
    } catch (err) { return failure(err); }
}

const scoreIdOf = (s) => s.sha256 || s.sources?.[0]?.path || s.folder || '';

/**
 * Remove one or more tabs (scores) from a song in the folder library. Deletes loose score files and tab-folder files,
 * and removes book page-range entries from song.json. A score that lives only in a `.mpak` is refused (`in-pack`):
 * delete the pack file instead. Needs `confirmed: true`.
 * @param req  { scoreIds: [string], confirmed }
 * @returns { ok, deleted: [path], kept: [path] } | { ok: false, reason }
 */
export async function removeScores(store, snap, { root, view }, { scoreIds = [], confirmed = false } = {}, opts = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed' };
    const wanted = [...new Set((scoreIds || []).filter(Boolean))];
    if (!wanted.length) return { ok: false, reason: 'nothing-to-remove' };
    const scores = (view?.scores || []).filter((s) => wanted.includes(scoreIdOf(s)));
    if (!scores.length) return { ok: false, reason: 'unknown-score' };
    if (scores.some((s) => (s.sources || []).length > 0 && (s.sources || []).every((x) => x.kind === 'pack'))) {
        return { ok: false, reason: 'in-pack' };
    }

    const removing = new Set(scores);
    const remaining = (view?.scores || []).filter((s) => !removing.has(s));
    const usedFiles = new Set(remaining.flatMap((s) => (s.sources || []).filter((x) => x.kind === 'loose' && x.path).map((x) => x.path)));
    const table = snap?.reconciled?.state?.table || {};
    const inFolder = (rel) => `${root.path}/${rel}`;
    const files = new Set();
    const removeHashes = new Set();
    const removeTabKeys = new Set();

    for (const s of scores) {
        if (s.sha256) { removeTabKeys.add(s.sha256); removeHashes.add(s.sha256); }
        if (s.folder) removeTabKeys.add(s.folder);
        for (const src of s.sources || []) {
            if (src.kind === 'loose' && src.path && !usedFiles.has(src.path)) files.add(inFolder(src.path));
            if (src.kind === 'tab-folder' && src.dir) {
                const prefix = `${inFolder(src.dir)}/`;
                for (const p of Object.keys(table)) if (p.startsWith(prefix)) files.add(p);
            }
        }
    }

    const needSongJson = root.parts?.songJson || scores.some((s) => (s.sources || []).some((x) => x.kind === 'book'));
    try {
        if (needSongJson) {
            await songDocUpdate(store, root, (draft) => {
                for (const k of removeTabKeys) delete draft.tabs?.[k];
                for (const [k, entry] of Object.entries(draft.tabs || {})) {
                    if (entry && typeof entry === 'object' && typeof entry.book === 'string' && removeHashes.has(entry.book)) delete draft.tabs[k];
                }
                if (draft.defaultTab && removeTabKeys.has(draft.defaultTab)) delete draft.defaultTab;
                return draft;
            }, opts);
        }
    } catch (err) { return failure(err); }

    const deleted = [], kept = [];
    for (const p of [...files].sort()) {
        if (!table[p]) continue;
        try { await store.delete(p, { ifVersion: table[p].version }); deleted.push(p); } catch (err) {
            if (err instanceof ConflictError) kept.push(p);
            else return { ...failure(err), deleted, kept: [...files].filter((x) => !deleted.includes(x)) };
        }
    }
    return { ok: true, deleted, kept };
}

/**
 * Delete audio files listed under "Audio not yet assigned" in Manage files. Refuses without `confirmed: true` and refuses any
 * path the song's view does not list as unmapped now, so a file a recording uses is never deleted here.
 * @param req  { rels: [string], confirmed }
 * @returns { ok, deleted: [path], kept: [path] } | { ok: false, reason }
 */
export async function removeUnmapped(store, snap, { root, view }, { rels = [], confirmed = false } = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', deleted: [], kept: [] };
    const list = [...new Set((rels || []).filter(Boolean))];
    if (!list.length) return { ok: false, reason: 'nothing-to-remove', deleted: [], kept: [] };
    const known = new Set(view?.unmapped?.audio || []);
    if (list.some((rel) => !known.has(rel))) return { ok: false, reason: 'not-unmapped', deleted: [], kept: list };
    const table = snap?.reconciled?.state?.table || {};
    const paths = list.map((rel) => `${root.path}/${rel}`).sort();
    const deleted = [], kept = [];
    for (const p of paths) {
        if (!table[p]) continue;
        try { await store.delete(p, { ifVersion: table[p].version }); deleted.push(p); } catch (err) {
            if (err instanceof ConflictError) kept.push(p);
            else return { ...failure(err), deleted, kept: paths.filter((x) => !deleted.includes(x)) };
        }
    }
    return { ok: true, deleted, kept };
}

/**
 * Delete one or more `.mpak` files from a song folder in Manage files. Refuses without `confirmed: true` and refuses any
 * path that is not a `.mpak` listed in the song's folder. Needs `confirmed: true`.
 * @param req  { rels: [string], confirmed }
 * @returns { ok, deleted: [path], kept: [path] } | { ok: false, reason }
 */
export async function removePacks(store, snap, { root }, { rels = [], confirmed = false } = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', deleted: [], kept: [] };
    const list = [...new Set((rels || []).filter(Boolean))];
    if (!list.length) return { ok: false, reason: 'nothing-to-remove', deleted: [], kept: [] };
    const known = new Set(root?.parts?.mpak || []);
    if (list.some((rel) => !known.has(rel))) return { ok: false, reason: 'unknown-pack', deleted: [], kept: list };
    const table = snap?.reconciled?.state?.table || {};
    const paths = list.map((rel) => `${root.path}/${rel}`).sort();
    const deleted = [], kept = [];
    for (const p of paths) {
        if (!table[p]) continue;
        try { await store.delete(p, { ifVersion: table[p].version }); deleted.push(p); } catch (err) {
            if (err instanceof ConflictError) kept.push(p);
            else return { ...failure(err), deleted, kept: paths.filter((x) => !deleted.includes(x)) };
        }
    }
    return { ok: true, deleted, kept };
}
