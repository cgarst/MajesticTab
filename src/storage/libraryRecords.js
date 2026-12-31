// storage/libraryRecords.js
// Stage 4b of the song-folder plan: the per-record files under `_library/` that replace library.json. PURE format code plus read and
// write helpers over a store. Tested on memoryStore.
//
//   _library/setlists/<id>.json        a setlist: name and entries ({ id, path, sha256 }); the id is the file name
//   _library/recents/<device>.json     one device's last N opens; only that device writes it, readers merge them
//   _library/pins/<hash>.json          a pinned artist, Classical composer or piece: { kind, name, pinnedAt } (a piece also has `composer`)
//   _library/ignored/<hash>.json       a file above song level the person chose to Keep in the upkeep scan: { path, size, ignoredAt }
//
// A song's pin is not here: it lives in the song's own song.json (`pinned`).
// The hash in a pin or ignored file name is only a portable file name (no case, accent or character trouble in a path). The identity
// is inside the file, and a different identity found under a name is a collision that is reported and never overwritten.
// Every file has a `format` and a `version`; an unreadable file (not JSON, other format, newer version) is reported and never replaced.
// Writes use ifVersion; on a conflict the stored file is read again and merged per record (setlist entries by id, recents by path, pins by
// identity), so two devices changing different things lose nothing.
import { StorageError, readText } from './contract.js';
import { readFormatFile, saveFormatFile, stableStringify, same, JsonDocError } from './songJson.js';

export const LIBRARY_DIR = '_library';
export const RECORD_VERSION = 1;
export const RECENTS_LIMIT = 15;     // as today's MAX_RECENTS_LIMIT in libraryStore.js

export class LibraryRecordError extends StorageError {}

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');

// ---- file names ------------------------------------------------------------------------------------------------------------

function cyrb53(text, seed) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507); h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507); h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
/** 28 hex characters from a string: a portable file name, not a security hash. */
export const nameHash = (text) => [0, 7].map((seed) => cyrb53(String(text), seed).toString(16).padStart(14, '0')).join('');

/** Lower case, no accents, one space between words: how names are compared (as the Classical pins already do). */
export const foldText = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

const SAFE_STEM = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
/** A record id (setlist id, device name) as a file name stem: itself when it is plain, else a hash of it. */
export const stemFor = (id, prefix) => (SAFE_STEM.test(id) && !/\.json$/i.test(id) && !id.endsWith('.') ? id : `${prefix}-${nameHash(id)}`);

export const pinIdentity = (pin) => (pin.kind === 'piece' ? `piece\u0000${foldText(pin.composer)}\u0001${foldText(pin.name)}` : `${pin.kind}\u0000${foldText(pin.name)}`);
export const pinFileStem = (pin) => nameHash(pinIdentity(pin));
export const ignoreFileStem = (path) => nameHash(String(path).normalize('NFC').toLowerCase());
export const setlistFileStem = (id) => stemFor(String(id), 's');
export const deviceFileStem = (device) => stemFor(String(device), 'd');

// ---- the kinds -------------------------------------------------------------------------------------------------------------

export const PIN_KINDS = Object.freeze(['artist', 'composer', 'piece']);

// The records are the page's own (no Rust reads them), with the same reading rules as song.json
function parseFormatFile(text, format, version) {
    let raw;
    try { raw = JSON.parse(text); } catch { return { doc: null, problems: ['not-json'], readOnly: true }; }
    if (!isObj(raw)) return { doc: null, problems: ['not-an-object'], readOnly: true };
    if (raw.format !== format) return { doc: null, problems: ['wrong-format'], readOnly: true };
    const problems = [];
    let readOnly = false;
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) problems.push('bad-version');
    else if (raw.version > version) { problems.push('newer-version'); readOnly = true; }
    return { doc: raw, problems, readOnly };
}

/** The text written to disk: two-space JSON, known fields first in a fixed order, the rest after, a closing newline. */
function serializeFormatFile(doc, order) {
    const out = {};
    for (const key of order) if (doc[key] !== undefined) out[key] = doc[key];
    for (const key of Object.keys(doc)) if (!(key in out)) out[key] = doc[key];
    return `${JSON.stringify(out, null, 2)}\n`;
}

function parseKind(format, check) {
    return (text) => {
        const parsed = parseFormatFile(text, format, RECORD_VERSION);
        if (!parsed.doc) return parsed;
        check(parsed.doc, parsed.problems);
        return parsed;
    };
}

const checkSetlist = (doc, problems) => {
    if (typeof doc.id !== 'string' || !doc.id) problems.push('setlist-without-id');
    if (typeof doc.name !== 'string') { if (doc.name !== undefined) problems.push('name-not-a-string'); doc.name = ''; }
    if (!Array.isArray(doc.entries)) { if (doc.entries !== undefined) problems.push('entries-not-an-array'); doc.entries = []; }
    const ids = new Set();
    for (const e of doc.entries) {
        if (!isObj(e) || typeof e.id !== 'string' || !e.id) { problems.push('entry-without-id'); continue; }
        if (ids.has(e.id)) problems.push(`duplicate-entry-id:${e.id}`);
        ids.add(e.id);
        if (typeof e.path !== 'string' || !e.path) problems.push(`entry-without-path:${e.id}`);
    }
};
const checkRecents = (doc, problems) => {
    if (typeof doc.device !== 'string' || !doc.device) problems.push('recents-without-device');
    if (!Array.isArray(doc.entries)) { if (doc.entries !== undefined) problems.push('entries-not-an-array'); doc.entries = []; }
    for (const e of doc.entries) if (!isObj(e) || typeof e.path !== 'string' || !e.path || num(e.openedAt) === null) problems.push('bad-recent-entry');
};
const checkPin = (doc, problems) => {
    if (!PIN_KINDS.includes(doc.kind)) problems.push('bad-pin-kind');
    if (typeof doc.name !== 'string' || !doc.name) problems.push('pin-without-name');
    if (doc.kind === 'piece' && (typeof doc.composer !== 'string' || !doc.composer)) problems.push('piece-without-composer');
    if (num(doc.pinnedAt) === null) problems.push('pin-without-time');
};
const checkIgnore = (doc, problems) => {
    if (typeof doc.path !== 'string' || !doc.path) problems.push('ignore-without-path');
    if (num(doc.ignoredAt) === null) problems.push('ignore-without-time');
    if (doc.size !== null && doc.size !== undefined && num(doc.size) === null) problems.push('ignore-bad-size');
};

// ---- merges (base is the document ours was made from, null when we meant to create it) ------------------------------------------

const pick = (base, ours, theirs) => (same(ours, base) ? theirs : ours);

function mergeFields(base = {}, ours = {}, theirs = {}) {
    const out = { ...theirs };
    for (const k of new Set([...Object.keys(base), ...Object.keys(ours)])) {
        const v = pick(base[k], ours[k], theirs[k]);
        if (v === undefined) delete out[k]; else out[k] = v;
    }
    return out;
}

/** Entries by id: one we deleted stays deleted, one they deleted stays deleted unless we edited it, additions on both sides are kept. */
function mergeById(baseList, oursList, theirsList, key, mergeEntry = (b, o, t) => mergeFields(b, o, t)) {
    const b = new Map(baseList.map((e) => [key(e), e])), o = new Map(oursList.map((e) => [key(e), e])), t = new Map(theirsList.map((e) => [key(e), e]));
    const out = new Map();
    for (const [k, te] of t) {
        if (b.has(k) && !o.has(k)) continue;
        out.set(k, !o.has(k) ? te : same(o.get(k), b.get(k)) ? te : mergeEntry(b.get(k) || {}, o.get(k), te));
    }
    for (const [k, oe] of o) if (!t.has(k) && (!b.has(k) || !same(oe, b.get(k)))) out.set(k, oe);
    return out;
}

/** Order of the merged ids: ours when we reordered the entries both sides kept, else theirs; entries only the other side has follow. */
function orderLike(merged, baseList, oursList, theirsList, key) {
    const baseIds = baseList.map(key), oursIds = oursList.map(key), theirsIds = theirsList.map(key);
    const common = (ids) => ids.filter((id) => baseIds.includes(id));
    const oursReordered = stableStringify(common(oursIds)) !== stableStringify(common(baseIds));
    const first = oursReordered ? oursIds : theirsIds, second = oursReordered ? theirsIds : oursIds;
    const order = [...new Set([...first, ...second])].filter((id) => merged.has(id));
    return order.map((id) => merged.get(id));
}

export function mergeSetlist(base, ours, theirs) {
    const b = base || {};
    const out = { ...mergeFields(b, ours, theirs) };
    const key = (e) => e.id;
    const merged = mergeById(b.entries || [], ours.entries || [], theirs.entries || [], key);
    out.entries = clone(orderLike(merged, b.entries || [], ours.entries || [], theirs.entries || [], key));
    out.createdAt = Math.min(...[ours.createdAt, theirs.createdAt].filter((v) => num(v) !== null), Infinity);
    if (out.createdAt === Infinity) delete out.createdAt;
    out.updatedAt = Math.max(num(ours.updatedAt) ?? 0, num(theirs.updatedAt) ?? 0);
    return out;
}

/** The newest open of each path wins; newest first, capped. */
export function mergeRecents(base, ours, theirs, { limit = RECENTS_LIMIT } = {}) {
    const byPath = new Map();
    // An entry this writer removed (in the base, not in ours) stays removed unless the other writer opened it again since the base.
    const oursPaths = new Set((ours.entries || []).map((e) => e.path));
    const baseAt = new Map(((base && base.entries) || []).map((e) => [e.path, e.openedAt]));
    const theirKept = (theirs.entries || []).filter((e) => oursPaths.has(e.path) || !baseAt.has(e.path) || e.openedAt > baseAt.get(e.path));
    for (const e of [...theirKept, ...(ours.entries || [])]) {
        const cur = byPath.get(e.path);
        if (!cur || e.openedAt >= cur.openedAt) byPath.set(e.path, e);
    }
    const entries = [...byPath.values()].sort((a, b) => b.openedAt - a.openedAt || (a.path < b.path ? -1 : 1)).slice(0, limit);
    return { ...theirs, ...ours, entries: clone(entries), updatedAt: Math.max(num(ours.updatedAt) ?? 0, num(theirs.updatedAt) ?? 0) };
}

export const mergePin = (base, ours, theirs) => ({ ...theirs, ...ours, pinnedAt: Math.min(num(ours.pinnedAt) ?? Infinity, num(theirs.pinnedAt) ?? Infinity) });

/** Two devices keeping the same file: the earlier time and the later size stay. */
export const mergeIgnore = (base, ours, theirs) => ({ ...theirs, ...ours, ignoredAt: Math.min(num(ours.ignoredAt) ?? Infinity, num(theirs.ignoredAt) ?? Infinity), size: num(ours.size) ?? num(theirs.size) });

const ORDERS = {
    setlist: ['format', 'version', 'id', 'name', 'createdAt', 'updatedAt', 'entries'],
    recents: ['format', 'version', 'device', 'updatedAt', 'entries'],
    pin: ['format', 'version', 'kind', 'name', 'composer', 'pinnedAt'],
    ignore: ['format', 'version', 'path', 'size', 'ignoredAt'],
};

export const KINDS = Object.freeze({
    setlist: { dir: 'setlists', format: 'majestictab_setlist', parse: parseKind('majestictab_setlist', checkSetlist), merge: mergeSetlist },
    recents: { dir: 'recents', format: 'majestictab_recents', parse: parseKind('majestictab_recents', checkRecents), merge: mergeRecents },
    pin: { dir: 'pins', format: 'majestictab_pin', parse: parseKind('majestictab_pin', checkPin), merge: mergePin },
    ignore: { dir: 'ignored', format: 'majestictab_ignore', parse: parseKind('majestictab_ignore', checkIgnore), merge: mergeIgnore },
});
for (const [name, k] of Object.entries(KINDS)) k.serialize = (doc) => serializeFormatFile(doc, ORDERS[name]);

const kindOf = (kind) => { const k = KINDS[kind]; if (!k) throw new LibraryRecordError(`Unknown library record kind: ${kind}`); return k; };
export const recordPath = (kind, stem) => `${LIBRARY_DIR}/${kindOf(kind).dir}/${stem}.json`;

export const newSetlist = (id, name, now) => ({ format: KINDS.setlist.format, version: RECORD_VERSION, id, name, createdAt: now, updatedAt: now, entries: [] });
export const newRecents = (device, now) => ({ format: KINDS.recents.format, version: RECORD_VERSION, device, updatedAt: now, entries: [] });
export function newPin({ kind, name, composer }, now) {
    const pin = { format: KINDS.pin.format, version: RECORD_VERSION, kind, name, ...(kind === 'piece' ? { composer } : {}), pinnedAt: now };
    return pin;
}
export const newIgnore = (path, size, now) => ({ format: KINDS.ignore.format, version: RECORD_VERSION, path, size: num(size), ignoredAt: now });

// ---- reading and writing ---------------------------------------------------------------------------------------------------

/** { doc, problems, readOnly, version } or null when there is no such file. `doc` is null when the file cannot be used. */
export const readRecord = (store, kind, stem) => readFormatFile(store, recordPath(kind, stem), kindOf(kind).parse);

const usable = (stored) => stored && stored.doc && !stored.readOnly;

/** The identity a file name stands for, so a hash collision is caught instead of one record replacing another. */
function identityOf(kind, doc) {
    if (kind === 'pin') return pinIdentity(doc);
    if (kind === 'ignore') return String(doc.path).normalize('NFC').toLowerCase();
    if (kind === 'setlist') return doc.id;
    return doc.device;
}

/**
 * Read, change, save. `change(doc)` gets a copy of the stored document (or `fresh()` when there is no file) and returns the new
 * one (or mutates it). An unreadable file, or one whose identity differs from the new one, is never replaced.
 * Returns { doc, version, merged, unchanged? }.
 */
export async function updateRecord(store, kind, stem, fresh, change) {
    const k = kindOf(kind);
    const path = recordPath(kind, stem);
    const stored = await readRecord(store, kind, stem);
    if (stored && !usable(stored)) throw new JsonDocError(`${path} cannot be read by this version of the app, so it was not changed`);
    const base = stored ? stored.doc : null;
    const draft = clone(base) || fresh();
    if (base && identityOf(kind, base) !== identityOf(kind, fresh())) throw new LibraryRecordError(`${path} holds another record (${identityOf(kind, base)}); not replaced`);
    const next = change(draft) || draft;
    if (same(next, base)) return { doc: base, version: stored.version, merged: false, unchanged: true };
    return saveFormatFile(store, path, { base, baseVersion: stored ? stored.version : null, next }, { parse: k.parse, merge: k.merge, serialize: k.serialize });
}

export async function deleteRecord(store, kind, stem, { ifVersion } = {}) {
    return store.delete(recordPath(kind, stem), ifVersion === undefined ? {} : { ifVersion });
}

/**
 * Every record of a kind: { records: [{ stem, path, doc, problems, readOnly, version, modifiedTime }], unreadable: [{ path, problems, modifiedTime }], other: [path] }.
 * `unreadable` holds files that are not JSON, have another format, or a newer version (they stay in place and are never replaced);
 * a newer version with a usable body is in `records` with `readOnly: true` and also in `unreadable`. `other` is anything else in the folder
 * (a provider's conflicted copy, a stray file): left alone and reported.
 */
export async function listRecords(store, kind) {
    const k = kindOf(kind);
    const prefix = `${LIBRARY_DIR}/${k.dir}/`;
    const entries = await store.list(prefix);
    const out = { records: [], unreadable: [], other: [] };
    // a server library answers many small files in one request
    const fetched = new Map();
    if (store.readMany) await store.readMany(entries.map((e) => e.path).filter((p) => p.endsWith('.json')), (path, bytes) => { fetched.set(path, new TextDecoder().decode(bytes)); });
    for (const entry of entries.sort((a, b) => (a.path < b.path ? -1 : 1))) {
        const rest = entry.path.slice(prefix.length);
        if (rest.includes('/') || !rest.endsWith('.json')) { out.other.push(entry.path); continue; }
        let parsed;
        try { parsed = k.parse(fetched.get(entry.path) ?? await readText(store, entry.path)); } catch (err) { out.unreadable.push({ path: entry.path, problems: [`read-failed:${err.message}`], modifiedTime: entry.modifiedTime ?? null }); continue; }
        if (!parsed.doc) { out.unreadable.push({ path: entry.path, problems: parsed.problems, modifiedTime: entry.modifiedTime ?? null }); continue; }
        const stem = rest.slice(0, -'.json'.length);
        out.records.push({ stem, path: entry.path, doc: parsed.doc, problems: parsed.problems, readOnly: parsed.readOnly, version: entry.version, modifiedTime: entry.modifiedTime ?? null });
        if (parsed.readOnly) out.unreadable.push({ path: entry.path, problems: parsed.problems, modifiedTime: entry.modifiedTime ?? null });
    }
    return out;
}

// ---- setlists --------------------------------------------------------------------------------------------------------------

export const saveSetlist = (store, id, change, { now = Date.now() } = {}) => updateRecord(store, 'setlist', setlistFileStem(id), () => newSetlist(id, '', now), (d) => {
    const out = change(d) || d;
    out.updatedAt = now;
    return out;
});

// ---- recents (only the owning device writes its file) ----------------------------------------------------------------------------

/** Records an open in this device's file: newest first, one entry per path, at most `limit`. */
export function recordOpen(store, device, entry, { now = Date.now(), limit = RECENTS_LIMIT } = {}) {
    if (!isObj(entry) || typeof entry.path !== 'string' || !entry.path) throw new LibraryRecordError('A recent entry needs a path');
    return updateRecord(store, 'recents', deviceFileStem(device), () => newRecents(device, now), (d) => {
        if (d.device !== device) throw new LibraryRecordError(`${recordPath('recents', deviceFileStem(device))} belongs to device ${d.device}; only that device writes it`);
        const open = { ...entry, openedAt: num(entry.openedAt) ?? now };
        const rest = d.entries.filter((e) => e.path !== open.path);
        d.entries = [open, ...rest].sort((a, b) => b.openedAt - a.openedAt).slice(0, limit);
        d.updatedAt = now;
        return d;
    });
}

/** Removes the entry for `path` from this device's file (other devices' files are never edited). Returns { entry } (what was removed, or null) or null when there is no file. */
export async function removeRecent(store, device, path) {
    let entry = null;
    const out = await updateRecentsOf(store, device, (d) => { entry = d.entries.find((e) => e.path === path) || null; d.entries = d.entries.filter((e) => e.path !== path); });
    return out ? { entry } : null;
}

/** Empties this device's file. Returns { entries } (what was there) or null when there is no file. */
export async function clearRecents(store, device) {
    let entries = [];
    const out = await updateRecentsOf(store, device, (d) => { entries = d.entries; d.entries = []; });
    return out ? { entries } : null;
}

/** Puts back entries removed from this device's file (Undo): the newest of each path, newest first, capped. */
export async function restoreRecents(store, device, entries, { limit = RECENTS_LIMIT, now = Date.now() } = {}) {
    const back = (entries || []).filter((e) => isObj(e) && typeof e.path === 'string' && e.path && num(e.openedAt) !== null).map(({ device: _d, ...e }) => e);
    if (!back.length) return null;
    return updateRecord(store, 'recents', deviceFileStem(device), () => newRecents(device, now), (d) => {
        if (d.device !== device) throw new LibraryRecordError(`${recordPath('recents', deviceFileStem(device))} belongs to device ${d.device}; only that device writes it`);
        const byPath = new Map(d.entries.map((e) => [e.path, e]));
        for (const e of back) { const cur = byPath.get(e.path); if (!cur || e.openedAt > cur.openedAt) byPath.set(e.path, e); }
        d.entries = [...byPath.values()].sort((a, b) => b.openedAt - a.openedAt).slice(0, limit);
        d.updatedAt = now;
        return d;
    });
}

// Changes this device's existing file only (a missing file means nothing to remove: no file is created).
async function updateRecentsOf(store, device, change, now = Date.now()) {
    const stem = deviceFileStem(device);
    if (!(await readRecord(store, 'recents', stem))) return null;
    return updateRecord(store, 'recents', stem, () => newRecents(device, now), (d) => {
        if (d.device !== device) throw new LibraryRecordError(`${recordPath('recents', stem)} belongs to device ${d.device}; only that device writes it`);
        change(d);
        d.updatedAt = now;
        return d;
    });
}

/** The opens of every device merged: the newest open of each path, newest first. Reports unreadable files and the other devices' files. */
export async function readAllRecents(store, { limit = RECENTS_LIMIT } = {}) {
    const { records, unreadable, other } = await listRecords(store, 'recents');
    const byPath = new Map();
    for (const rec of records) {
        for (const e of rec.doc.entries) {
            if (!isObj(e) || typeof e.path !== 'string' || num(e.openedAt) === null) continue;
            const cur = byPath.get(e.path);
            if (!cur || e.openedAt > cur.openedAt) byPath.set(e.path, { ...e, device: rec.doc.device });
        }
    }
    const entries = [...byPath.values()].sort((a, b) => b.openedAt - a.openedAt || (a.path < b.path ? -1 : 1)).slice(0, limit);
    return { entries, devices: records.map((r) => r.doc.device), unreadable, other };
}

// ---- pins ------------------------------------------------------------------------------------------------------------------

/** Pins a name. Pinning what is pinned keeps the earlier time. */
export function pin(store, spec, { now = Date.now() } = {}) {
    if (!PIN_KINDS.includes(spec?.kind) || !str(spec.name).trim() || (spec.kind === 'piece' && !str(spec.composer).trim())) throw new LibraryRecordError('Not a pin');
    const p = { kind: spec.kind, name: spec.name, ...(spec.kind === 'piece' ? { composer: spec.composer } : {}) };
    return updateRecord(store, 'pin', pinFileStem(p), () => newPin(p, now), (d) => d);
}
export const unpin = (store, spec) => deleteRecord(store, 'pin', pinFileStem(spec));

/** All pins: { artists: [name], composers: [name], pieces: [{ composer, title }], unreadable }. In the order pinned. */
export async function readPins(store) {
    const { records, unreadable } = await listRecords(store, 'pin');
    const isGood = (r) => r.problems.every((p) => p === 'newer-version');
    const good = records.filter(isGood).map((r) => r.doc).sort((a, b) => a.pinnedAt - b.pinnedAt);
    return {
        artists: good.filter((p) => p.kind === 'artist').map((p) => p.name),
        composers: good.filter((p) => p.kind === 'composer').map((p) => p.name),
        pieces: good.filter((p) => p.kind === 'piece').map((p) => ({ composer: p.composer, title: p.name })),
        unreadable,
        problems: records.filter((r) => !isGood(r)).map((r) => ({ path: r.path, problems: r.problems })),
    };
}

// ---- ignored files (Keep above song level) --------------------------------------------------------------------------------------

/** Remembers that a file above song level was kept. A file whose size later differs is asked about again (see `isIgnored`). */
export function keepFile(store, path, size, { now = Date.now() } = {}) {
    if (!str(path).trim()) throw new LibraryRecordError('Not a path');
    return updateRecord(store, 'ignore', ignoreFileStem(path), () => newIgnore(path, size, now), (d) => { d.size = num(size); return d; });
}
export const unkeepFile = (store, path) => deleteRecord(store, 'ignore', ignoreFileStem(path));

/** All kept files: { items: [{ path, size }], unreadable }. */
export async function readIgnored(store) {
    const { records, unreadable } = await listRecords(store, 'ignore');
    return { items: records.filter((r) => r.problems.every((p) => p === 'newer-version')).map((r) => ({ path: r.doc.path, size: r.doc.size })), unreadable };
}

/** Index for `isIgnored`: folded path to size. */
export const ignoredIndex = (items) => new Map(items.map((i) => [String(i.path).normalize('NFC').toLowerCase(), i.size]));
/** True when the file was kept and has the same size now (an unknown size on either side counts as the same). */
export function isIgnored(index, path, size) {
    const key = String(path).normalize('NFC').toLowerCase();
    if (!index.has(key)) return false;
    const kept = index.get(key);
    return kept == null || size == null || kept === size;
}
