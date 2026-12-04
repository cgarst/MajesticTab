// storage/unmappedAssign.js
// Stage 5, part 2: plans for what a person does with an unmapped file. A plan is plain data describing the song.json change (or, for a
// file above song level, the move); `applyPlan(doc, plan)` returns a changed copy of a document and nothing else. No function here reads or
// writes the store, hashes audio, moves or deletes: the caller hashes the file (the spec forbids a reader hashing audio to open a pack, so
// this happens at assignment, on demand) and passes `sha256` in, shows the confirmation, applies the plan through `updateSongJson`
//   updateSongJson(store, folder, (draft) => applyPlan(draft, plan))
// (ifVersion and the per-entry merge are songJson.js's), and moves files with `moveFile` (contract.js: the copy is verified before the
// source is deleted). Nothing calls this yet (unwired).
//
// A plan is { ok: true, kind, ... } or { ok: false, problems: [code, ...] }; a plan with `ok: false` changes nothing when applied (it throws).
// Plan kinds:
//  - 'assign'      one audio file as Original recording, Backing track or Alternate version: a `recordings` entry
//                  { id, role: 'original'|'backing'|'solo'|'alternate', label?, sources: [{ type: 'file', path, size, sha256 }] } (spec section 7)
//  - 'stem-set'    several files at once, one recording each with role 'stem' and `stem: { instrument? }` (spec section 8: a stem with no mix
//                  in the file is a recording of role stem). The files are not linked to a mix: the app has no mix to name.
//  - 'ignore'      adds paths to `ignored` ("Ignore", and "Keep" in the upkeep lists)
//  - 'relink'      a renamed or moved file: the recording's source path changes, size and sha256 stay as recorded (nothing is hashed)
//  - 'move-unfiled' a file above song level goes into a song folder: `steps` are moves for the caller to run after confirmation
// Choices (the option that changes less behaviour):
//  - Original, backing and solo are selected by default (`select: false` opts out); alternate and stem sets never change `selected`.
//    `shouldSelect(view, role)` says when the interface may ask for it: no recording of that role is shown and none is selected.
//  - Assigning a path that `ignored` holds takes it out of `ignored` (the person changed their mind); an ignore plan never removes anything.
//  - A file that is already mapped (same path, or the same sha256 in another recording) is refused, not duplicated.
//  - A stem set needs two files or more.
//  - A file moved above song level keeps its name unless the name breaks the portable rules (layoutNames.js) or is taken in the folder
//    (then it is cleaned and made unique with " (2)"); the plan says so.
import { checkStorePath } from './contract.js';
import { isInsideFolder, same } from './songJson.js';
import { cleanLayoutName, foldName, layoutNameProblems, uniqueName } from './layoutNames.js';
import { fileKind } from './songFolderReconcile.js';
import { instrumentFromName } from './unmappedFiles.js';

const SHA256 = /^[0-9a-f]{64}$/;
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;
const clone = (v) => JSON.parse(JSON.stringify(v));
const fail = (...problems) => ({ ok: false, problems });
const ROLES = ['original', 'backing', 'solo', 'alternate'];

const fileProblems = (f) => {
    const out = [];
    if (!f || typeof f !== 'object') return ['no-file'];
    if (!isInsideFolder(f.path)) out.push('path-outside-folder');
    else if (fileKind(f.path.slice(f.path.lastIndexOf('/') + 1)) !== 'audio') out.push('not-audio');
    if (!Number.isInteger(f.size) || f.size < 0) out.push('bad-size');
    if (typeof f.sha256 !== 'string' || !SHA256.test(f.sha256)) out.push('sha256-needed');
    return out;
};

const filesOf = (doc) => (doc?.recordings || []).flatMap((r) => (Array.isArray(r?.sources) ? r.sources : []).filter((s) => s?.type === 'file').map((s) => ({ id: r.id, path: s.path, sha256: s.sha256 })));
const takenIds = (doc) => new Set([...(doc?.recordings || []).flatMap((r) => [r?.id, ...(Array.isArray(r?.stems) ? r.stems.map((s) => s?.id) : [])])].filter(Boolean));

function freshId(base, taken) {
    let id = ID_OK.test(base) ? base : base.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64), n = 2;
    const root = id;
    while (taken.has(id)) id = `${root.slice(0, 60)}-${n++}`;
    taken.add(id);
    return id;
}

const recordingFor = (id, role, f, label, extra) => ({
    id, role, ...(label ? { label } : {}), ...(extra || {}),
    sources: [{ type: 'file', path: f.path, size: f.size, sha256: f.sha256 }],
});

/** True when the interface may offer to make the new recording the selected one: nothing of that role is shown or selected. */
export function shouldSelect(view, role) {
    return role !== 'alternate' && ROLES.includes(role) && !view.selected?.[role] && !view.recordings.some((r) => r.role === role);
}

/**
 * Assign one unmapped audio file as Original recording, Backing track, Solo or Alternate version.
 * @param doc    the song.json document the plan is made for (read-only here; a new one has `newSongJson()` shape)
 * @param input  { role, file: { path, size, sha256 }, label?, select? }
 */
export function planAssignAudio(doc, { role, file, label, select = true } = {}) {
    if (!ROLES.includes(role)) return fail('unknown-role');
    const problems = fileProblems(file);
    const used = filesOf(doc);
    if (!problems.length && used.some((u) => u.path === file.path)) problems.push('already-mapped');
    if (!problems.length && used.some((u) => u.sha256 === file.sha256)) problems.push('same-audio-already-mapped');
    if (problems.length) return fail(...problems);
    const id = freshId(`${role}-${file.sha256.slice(0, 8)}`, takenIds(doc));
    return {
        ok: true, kind: 'assign', role,
        recordings: [recordingFor(id, role, file, label)],
        select: select && role !== 'alternate' ? { [role]: id } : null,
        unignore: (doc?.ignored || []).includes(file.path) ? [file.path] : [],
    };
}

/**
 * Assign several unmapped audio files at once as a stem set: one recording of role 'stem' each. `instrument` comes from the caller or,
 * failing that, from the file name ("drums", "bass", "vocals"); it is left out when neither says.
 * @param input  { files: [{ path, size, sha256, instrument?, label? }] }
 */
export function planAssignStemSet(doc, { files } = {}) {
    if (!Array.isArray(files) || files.length < 2) return fail('stem-set-needs-two-files');
    const problems = [];
    const taken = takenIds(doc), used = filesOf(doc), seenPath = new Set(), seenHash = new Set();
    for (const f of files) {
        const p = fileProblems(f);
        if (p.length) { problems.push(...p.map((c) => `${c}:${f?.path ?? ''}`)); continue; }
        if (used.some((u) => u.path === f.path)) problems.push(`already-mapped:${f.path}`);
        if (used.some((u) => u.sha256 === f.sha256)) problems.push(`same-audio-already-mapped:${f.path}`);
        if (seenPath.has(f.path)) problems.push(`listed-twice:${f.path}`);
        if (seenHash.has(f.sha256)) problems.push(`same-audio-listed-twice:${f.path}`);
        seenPath.add(f.path); seenHash.add(f.sha256);
    }
    if (problems.length) return fail(...problems);
    const recordings = files.map((f) => {
        const instrument = f.instrument ?? instrumentFromName(f.path);
        return recordingFor(freshId(`stem-${f.sha256.slice(0, 8)}`, taken), 'stem', f, f.label, instrument ? { stem: { instrument } } : null);
    });
    return { ok: true, kind: 'stem-set', recordings, select: null, unignore: files.map((f) => f.path).filter((p) => (doc?.ignored || []).includes(p)) };
}

/** Ignore: adds paths (relative to the folder) to `ignored`. Paths already there are listed in `already`, not repeated. */
export function planIgnore(doc, paths) {
    const list = [...new Set(Array.isArray(paths) ? paths : [paths])];
    const bad = list.filter((p) => !isInsideFolder(p));
    if (!list.length) return fail('nothing-to-ignore');
    if (bad.length) return fail(...bad.map((p) => `path-outside-folder:${p}`));
    const have = new Set(doc?.ignored || []);
    return { ok: true, kind: 'ignore', ignore: list.filter((p) => !have.has(p)), already: list.filter((p) => have.has(p)) };
}

/**
 * Relink: a recording's audio file was renamed or moved. `to` is a file in this folder ({ path, size }) or an Unfiled file
 * ({ path, size, unfiled: true, version? }), which the plan also moves in (see planMoveUnfiled, whose `move` input is `moveInto`).
 * The size must equal the recorded size; the sha256 stays as recorded (never hashed here); a `to.sha256` that differs from a recorded one refuses.
 * @param input  { recordingId, from, to, moveInto? }   `moveInto` is a planMoveUnfiled result, required when `to.unfiled`
 */
export function planRelink(doc, { recordingId, from, to, moveInto = null } = {}) {
    const rec = (doc?.recordings || []).find((r) => r?.id === recordingId);
    const src = rec && (Array.isArray(rec.sources) ? rec.sources : []).find((s) => s?.type === 'file' && s.path === from);
    if (!src) return fail('no-such-entry');
    if (typeof src.size !== 'number') return fail('no-size-to-compare');
    if (!to || to.size !== src.size) return fail('size-differs');
    if (src.sha256 && to.sha256 && src.sha256 !== to.sha256) return fail('sha256-differs');
    let target = to.path, steps = [];
    if (to.unfiled) {
        if (!moveInto?.ok || moveInto.steps.length !== 1) return fail('move-plan-needed');
        target = moveInto.targets[0].rel; steps = moveInto.steps;
    }
    if (!isInsideFolder(target)) return fail('path-outside-folder');
    if (filesOf(doc).some((u) => u.path === target)) return fail('target-already-mapped');
    return { ok: true, kind: 'relink', recordingId, from, to: target, steps, needsConfirmation: steps.length > 0 };
}

/**
 * Moving files that sit above song level (Unfiled) into a song folder. Only a plan: `steps` are moves for the caller to run, after the
 * person confirms, with `moveFile(store, step.from, step.to, { ifVersion: step.ifVersion })` (a store without a native move copies, verifies
 * the copy and only then deletes the original). Nothing here touches the store.
 * @param reconciled  the `reconcile(...)` result (the files must be in its `unfiled`; the folder one of its roots, or created by `create`)
 * @param input       { files: [path], folder } or { files: [path], create: { title } } (a new song folder next to the files, see below)
 *   `create`: the new folder is `<the files' own folder>/<cleaned title>`; it becomes a song by its content once an audio file is in it.
 *   It must not be an existing folder or a case or Unicode twin of one. All files must be in the same folder for `create`.
 * Result: { ok, kind: 'move-unfiled', folder, createsFolder, steps: [{ op: 'move', from, to, size, ifVersion }], targets: [{ from, rel, renamed }],
 *           needsConfirmation: true, verifyBeforeDelete: true } or { ok: false, problems }.
 */
export function planMoveUnfiled(reconciled, { files, folder = null, create = null } = {}) {
    const list = [...new Set(Array.isArray(files) ? files : [files])];
    if (!list.length) return fail('no-files');
    const unfiled = new Map(reconciled.unfiled.map((u) => [u.path, u]));
    const missing = list.filter((p) => !unfiled.has(p));
    if (missing.length) return fail(...missing.map((p) => `not-unfiled:${p}`));
    let target = folder, createsFolder = false;
    if (create) {
        const dirs = new Set(list.map((p) => unfiled.get(p).dir));
        if (dirs.size !== 1) return fail('files-in-different-folders');
        const dir = [...dirs][0];
        const name = cleanLayoutName(create.title, { kind: 'folder' });
        target = `${dir}/${name}`;
        if (reconciled.roots.some((r) => foldName(r.path) === foldName(target)) || Object.keys(reconciled.state?.table || {}).some((p) => foldName(p).startsWith(`${foldName(target)}/`))) return fail('folder-exists');
        try { checkStorePath(target); } catch { return fail('bad-folder-name'); }
        createsFolder = true;
    }
    const root = createsFolder ? null : reconciled.roots.find((r) => r.path === target);
    if (!createsFolder) {
        if (!root) return fail('not-a-song-folder');
        if (root.kind === 'both-markers') return fail('folder-has-both-markers');
        if (root.hidden) return fail('folder-is-a-hidden-case-twin');
    }
    const taken = new Set((root?.files || []).map((f) => foldName(f.rel.split('/')[0])));
    const steps = [], targets = [];
    for (const from of list) {
        const u = unfiled.get(from);
        const original = from.slice(from.lastIndexOf('/') + 1);
        let name = layoutNameProblems(original, { kind: 'file' }).length ? cleanLayoutName(original, { kind: 'file', fallback: 'File' }) : original;
        name = uniqueName(name, taken, { kind: 'file' });
        taken.add(foldName(name));
        const to = `${target}/${name}`;
        try { checkStorePath(to); } catch { return fail(`bad-target-name:${original}`); }
        steps.push({ op: 'move', from, to, size: u.size, ifVersion: reconciled.state?.table?.[from]?.version });
        targets.push({ from, rel: name, renamed: name !== original });
    }
    return { ok: true, kind: 'move-unfiled', folder: target, createsFolder, steps, targets, needsConfirmation: true, verifyBeforeDelete: true };
}

/**
 * Applies a plan to a song.json (or book.json, for 'ignore') document and returns the new document; `doc` is not changed. A plan that is
 * not ok, or a move plan (it changes no document), throws. Safe to run again on its own result: recordings with an id already present and
 * ignored paths already listed are not added twice.
 */
export function applyPlan(doc, plan) {
    if (!plan?.ok) throw new Error(`The plan cannot be applied: ${(plan?.problems || ['no plan']).join(', ')}`);
    const next = clone(doc);
    const list = (key) => (Array.isArray(next[key]) ? next[key] : (next[key] = []));
    if (plan.kind === 'assign' || plan.kind === 'stem-set') {
        const have = new Set(list('recordings').map((r) => r?.id));
        for (const r of plan.recordings) if (!have.has(r.id)) next.recordings.push(clone(r));
        if (plan.select) next.selected = { ...(next.selected || {}), ...plan.select };
        if (plan.unignore?.length) next.ignored = list('ignored').filter((p) => !plan.unignore.includes(p));
    } else if (plan.kind === 'ignore') {
        for (const p of plan.ignore) if (!list('ignored').includes(p)) next.ignored.push(p);
    } else if (plan.kind === 'relink') {
        const src = list('recordings').find((r) => r?.id === plan.recordingId)?.sources?.find((s) => s?.type === 'file' && s.path === plan.from);
        if (!src) throw new Error('The recording or its file entry is gone; the relink was not applied');
        src.path = plan.to;
    } else throw new Error(`The plan kind ${plan.kind} changes no document`);
    return same(next, doc) ? doc : next;
}
