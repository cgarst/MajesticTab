// storage/songCombine.js
// Combines two song folders of the folder library into one: what Edit song offers when the name it is given already belongs to another song.
//   PLAN   `planSongCombine` reads both folders and says which files move, which are already there (the same bytes) and which need another name. Nothing is written.
//   WRITE  `runSongCombine` applies a plan only with `confirmed: true`: the files move (verified copies, put back on a failure), then the combined song.json is written,
//          and only then are the other folder's duplicates and its song.json removed.
// A filled value is always taken over an empty one. Where both songs have a value, the song that is already there keeps its own.
import { moveFile } from './contract.js';
import { foldName, uniqueName, cleanLayoutName } from './layoutNames.js';
import { readSongJson, saveSongJson, newSongJson } from './songJson.js';
import { fileKind } from './songFolderReconcile.js';

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const isEmpty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);

const hashOf = async (store, path) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await store.read(path))), (b) => b.toString(16).padStart(2, '0')).join('');

const LIST_KEYS = {
    recordings: (r) => r?.id,
    sources: (s) => `${s?.type}|${s?.path ?? s?.videoId ?? s?.url ?? s?.sha256 ?? ''}`,
    sync: (e) => e?.file,
};

/** `keep` with every empty value filled from `other`; objects are filled field by field, the known lists entry by entry. Pure. */
export function fillEmpty(keep, other, name = '') {
    if (isEmpty(keep)) return other === undefined ? keep : other;
    if (isObj(keep) && isObj(other)) {
        const out = { ...keep };
        for (const k of Object.keys(other)) out[k] = fillEmpty(keep[k], other[k], k);
        return out;
    }
    if (Array.isArray(keep) && Array.isArray(other)) {
        const key = LIST_KEYS[name] || ((x) => JSON.stringify(x));
        const theirs = new Map(other.map((e) => [key(e), e]));
        const ours = new Set(keep.map(key));
        return [...keep.map((e) => (theirs.has(key(e)) ? fillEmpty(e, theirs.get(key(e))) : e)), ...other.filter((e) => !ours.has(key(e)))];
    }
    return keep;   // a false or a 0 is a value too
}

// The names inside a song.json that point at a renamed file or subfolder
function renameRefs(value, renames) {
    const one = (s) => {
        for (const [from, to] of renames) {
            if (s === from) return to;
            if (s === `file:${from}`) return `file:${to}`;
            if (s.startsWith(`${from}/`)) return `${to}${s.slice(from.length)}`;
        }
        return s;
    };
    if (typeof value === 'string') return one(value);
    if (Array.isArray(value)) return value.map((v) => renameRefs(v, renames));
    if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [one(k), k === 'song' ? v : renameRefs(v, renames)]));
    return value;
}

/**
 * Plans combining the song folder `from` into the song folder `to`.
 * @returns { ok, problems, from, to, moves: [{ from, to, version }], same: [{ path, version }], renames: [[rel, rel]], count, bytes, docs }
 */
export async function planSongCombine(store, { from, to }) {
    const read = async (folder) => (await store.list(`${folder}/`)).map((f) => ({ ...f, rel: f.path.slice(folder.length + 1) }));
    const [mine, theirs] = [await read(from), await read(to)];
    const problems = [];
    if (!mine.length || !theirs.length || foldName(from) === foldName(to)) problems.push('nothing-there');
    const docs = { from: await readSongJson(store, from), to: await readSongJson(store, to) };
    if (Object.values(docs).some((d) => d && (!d.doc || d.readOnly))) problems.push('unreadable');

    const there = new Map(theirs.map((f) => [foldName(f.rel), f]));
    const identical = async (a, b) => !!b && a.size === b.size && (await hashOf(store, a.path)) === (await hashOf(store, b.path));
    // A subfolder (a tab folder, a stem group) stays whole; the files at the top and in sync/ go one by one
    const units = new Map();
    for (const f of mine) {
        if (foldName(f.rel) === 'song.json') continue;
        const top = f.rel.split('/')[0];
        const unit = f.rel.includes('/') && foldName(top) !== 'sync' ? top : f.rel;
        units.set(unit, [...(units.get(unit) || []), f]);
    }
    const taken = new Set(theirs.flatMap((f) => [foldName(f.rel), foldName(f.rel.split('/')[0])]));
    const moves = [], same = [], renames = [];
    for (const [unit, files] of units) {
        const folder = files[0].rel !== unit;
        const clash = folder ? theirs.some((f) => foldName(f.rel).startsWith(`${foldName(unit)}/`)) : there.has(foldName(unit));
        let name = unit;
        if (clash) {
            let all = true;
            for (const f of files) all = all && (await identical(f, there.get(foldName(f.rel))));
            if (all) {
                for (const f of files) { same.push({ path: f.path, version: f.version }); const kept = there.get(foldName(f.rel)).rel; if (kept !== f.rel) renames.push([f.rel, kept]); }
                continue;
            }
            const slash = unit.lastIndexOf('/');
            const dir = unit.slice(0, slash + 1);
            const inDir = new Set([...taken].filter((p) => p.startsWith(foldName(dir))).map((p) => p.slice(dir.length)));
            name = `${dir}${uniqueName(unit.slice(slash + 1), inDir, { kind: folder ? 'folder' : 'file' })}`;
            renames.push([unit, name]);
        }
        taken.add(foldName(name));
        for (const f of files) moves.push({ from: f.path, to: `${to}/${name}${f.rel.slice(unit.length)}`, version: f.version, size: f.size ?? 0 });
    }
    // what each side really has, so one side's "removed" list cannot hide what the other brings
    const live = async (files, doc) => new Set([
        ...Object.keys(doc?.tabs || {}), ...(doc?.recordings || []).map((r) => r?.id),
        ...(await Promise.all(files.filter((f) => fileKind(f.rel) === 'score').map((f) => hashOf(store, f.path)))),
    ]);
    const has = problems.length ? null : { from: await live(mine, docs.from?.doc), to: await live(theirs, docs.to?.doc) };
    return { ok: !problems.length, problems, from, to, moves, same, renames, has, docs, count: moves.length, bytes: moves.reduce((n, m) => n + m.size, 0) };
}

/** The combined song.json. `typed` ({ trackNumber?, year?, disc?, names? }) is what the person entered in the dialog, which wins. Null when neither song needs one. */
export function combinedSongJson(plan, typed = {}) {
    const keep = plan.docs.to?.doc, other = plan.docs.from?.doc ? renameRefs(plan.docs.from.doc, plan.renames) : null;
    const doc = other ? fillEmpty(keep || newSongJson(), other) : structuredClone(keep || newSongJson());
    const removed = [...(keep?.removed || []).filter((x) => !plan.has.from.has(x)), ...(other?.removed || []).filter((x) => !plan.has.to.has(x))];
    doc.removed = [...new Set(removed)];
    const song = { ...(doc.song || {}) };
    for (const k of ['trackNumber', 'year', 'disc']) if (typed[k] !== undefined && typed[k] !== null) song[k] = typed[k];
    for (const k of ['title', 'artist', 'album']) {
        const name = typed.names?.[k];
        if (name && (song[k] || cleanLayoutName(name) !== name.normalize('NFC'))) song[k] = name;
    }
    if (Object.keys(song).length) doc.song = song;
    return keep || other || Object.keys(song).length ? doc : null;
}

/**
 * Applies a plan, only with `confirmed: true`. Resolves { ok: true, left: [path] } (`left`: duplicates that could not be removed) or
 * { ok: false, reason, moved, rolledBack, stuck }.
 */
export async function runSongCombine(store, plan, { confirmed = false, typed = {} } = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', moved: [] };
    if (!plan?.ok) return { ok: false, reason: 'plan', problems: plan?.problems || [], moved: [] };
    for (const f of [...plan.moves, ...plan.same]) {
        const cur = await store.stat(f.from ?? f.path);
        if (!cur || cur.version !== f.version) return { ok: false, reason: 'changed', moved: [] };
        if (f.to && (await store.stat(f.to))) return { ok: false, reason: 'exists', moved: [] };
    }
    for (const side of ['from', 'to']) {
        if (((await store.stat(`${plan[side]}/song.json`))?.version ?? null) !== (plan.docs[side]?.version ?? null)) return { ok: false, reason: 'changed', moved: [] };
    }
    const done = [];
    try {
        for (const m of plan.moves) { await moveFile(store, m.from, m.to, { ifVersion: m.version }); done.push(m); }
        const next = combinedSongJson(plan, typed);
        if (next) await saveSongJson(store, plan.to, { base: plan.docs.to?.doc ?? null, baseVersion: plan.docs.to?.version ?? null, next });
    } catch (err) {
        const stuck = [];
        for (const m of [...done].reverse()) { try { await moveFile(store, m.to, m.from); } catch { stuck.push(m.to); } }
        return { ok: false, reason: 'error', message: err?.message || String(err), moved: stuck, rolledBack: !stuck.length, stuck };
    }
    const left = [];
    const rest = [...plan.same, ...(plan.docs.from ? [{ path: `${plan.from}/song.json`, version: plan.docs.from.version }] : [])];
    for (const f of rest) { try { await store.delete(f.path, { ifVersion: f.version }); } catch { left.push(f.path); } }
    return { ok: true, moved: done.map((m) => m.to), left };
}
