// storage/lateEdits.js
// The cloud hand-over, step 2 (cloud-handover-design.md, decided 2026-11-28): a device that downloads a library another device converted carries
// over what changed in its own old library after that device's source time (the marker's `sourceAt`). Pure with respect to the app: the old
// library's facts come in as plain data (conversionLateEdits.js collects them, read only), and the writes go to a store that follows contract.js.
//
// What "changed after" means (decided 2026-11-28: compare with the old cloud copy, not clocks). The converting device pins, in the marker, the
// old cloud layout as it converted it (pinOldCloud): per pack, the manifest version its copy matched (from its own old-sync baseline { l, r }: when
// its song's fingerprint still equals l, the song it converted is the cloud's version r; otherwise it had changes of its own, pinned as null), and
// per setlist a content fingerprint. This device then carries a song when its copy differs from that point (planLateEditsByCloud):
//   changed here and not synced (its fingerprint is not its baseline's l), or never synced          carried
//   synced, and its cloud version is not the pinned one: synced after the conversion, or pushed
//   before it but never pulled by the converting device (the gap), or the converter had its own edits carried (a conflict copy rather than a lost edit)
//   synced, and its cloud version is the pinned one                                                not carried: the converter had it
//   a song with no pack (no stored tab file) cannot be compared                                     carried; if it comes out the same, it is listed as such
// Version strings are opaque and only compared for equality, and nothing has to be read back from the cloud, so it does not matter if the old
// layout has moved on since. A carried song whose files all come out the same as the downloaded ones is listed as "already the same".
// A marker from before this (no `oldCloud`) falls back to the time cutoff below, and the screen says so.
//
// The time cutoff (older markers only), from the times the old library records:
//   a song added after                       song.addedAt
//   a tab added after                        tabOptions[].addedAt
//   a tab file stored after                  the stored file's savedAt (an edited text tab is stored again)
//   a recording added after                  the audio file's savedAt, for a file filed under one of the song's keys
//   sync points changed after                the sync record's updatedAt, under one of the song's keys
//   a setlist changed after                  setlist.updatedAt (or createdAt)
// Not carried, and said so: changes with no time in the old library (song details such as a name or year, pins), and songs removed on this
// device since its last sync (listed only: nothing is removed from the new library). A marker without a source time carries nothing.
//
// Carrying (applyLateEdits): the conversion's own plan, cut down to the carried songs and setlists, is written create-only. Where the downloaded
// library already has the path: the same bytes are left alone; song.json and setlists are merged (the two-way merge tree sync uses); any other file
// that differs is written beside it as a conflict copy ("<name> (conflict xxxxxxxx)"), never over it. The next tree sync sends the results up.
import { runPackBackupConversion } from './packBackupConversion.js';
import { conflictName, mergeTexts } from './treeSync.js';
import { recordPath } from './libraryRecords.js';
import { sha256 } from '../mpak/core/index.js';
import { ConflictError } from './contract.js';
import { fingerprintValue } from '../recordSync.js';

const asArray = (v) => (Array.isArray(v) ? v : []);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const after = (t, at) => { const n = num(t); return n !== null && n > at; };
const name = (s) => [s?.artist, s?.title].filter(Boolean).join(' - ') || String(s?.id || 'a song');

/**
 * Which parts of this device's old library changed after `sourceAt`. Pure.
 * @param o.sourceAt  the converting device's source time (ms), or null when the marker has none
 * @param o.facts     [{ song, fileTimes: [ms], audioTimes: [ms], syncTimes: [ms] }]: per song, the times of its stored tab files, of the audio filed
 *                    under its keys, and of its sync records
 * @param o.setlists  the old library's setlists
 * @param o.deleted   [string] names of songs removed on this device since its last sync of the old library (listed only)
 * @returns { known, carry: [{ songId, name, why: [string] }], setlists: [{ id, name }], deleted: [string], notCarried: [string] }
 */
export function planLateEdits({ sourceAt = null, facts = [], setlists = [], deleted = [] } = {}) {
    const at = num(sourceAt);
    const notCarried = ['Changes to song details, such as a name or a year, and pins: the old library doesn\'t record when they changed.'];
    if (deleted.length) notCarried.push(`${deleted.length === 1 ? '1 song' : `${deleted.length} songs`} removed on this device since its last sync stay in the new library. Removals aren't carried over.`);
    if (at === null) return { known: false, method: 'none', carry: [], setlists: [], deleted: [...deleted], notCarried: ['The other device didn\'t record when it converted, so nothing from this device was carried over.', ...notCarried.slice(1)] };
    // an older marker: matched by time, which depends on both devices' clocks; the screen says so
    notCarried.unshift('The other device converted with an older version of MajesticTab, so changes here were matched by the time they were made. A device clock that is off can move a change to the wrong side.');
    const carry = [];
    for (const f of facts) {
        const s = f.song || {};
        const why = [];
        if (after(s.addedAt, at)) why.push('added after the conversion');
        else {
            if (asArray(s.tabOptions).some((t) => after(t?.addedAt, at))) why.push('a tab was added');
            if (asArray(f.fileTimes).some((t) => after(t, at))) why.push('a tab file changed');
            if (asArray(f.audioTimes).some((t) => after(t, at))) why.push('a recording was added');
            if (asArray(f.syncTimes).some((t) => after(t, at))) why.push('sync points changed');
        }
        if (why.length) carry.push({ songId: s.id, name: name(s), why: [...new Set(why)] });
    }
    const lists = asArray(setlists).filter((l) => after(l?.updatedAt ?? l?.createdAt, at)).map((l) => ({ id: String(l.id), name: String(l.name || 'Setlist') }));
    return { known: true, method: 'time', carry, setlists: lists, deleted: [...deleted], notCarried };
}

/** A setlist's content fingerprint: the same on every device for the same name and entries. */
export const setlistFingerprint = (l) => fingerprintValue({ name: String(l?.name || ''), items: asArray(l?.items).map((i) => [i?.songId ?? null, i?.tabId ?? null]) });

/**
 * The converting device's pin of the old cloud layout it converted (stored in the marker as `oldCloud`). Pure.
 * @param o.baseline   this device's old-sync baseline for the location ({ items: { 'p:<id>': { l, r } } }) or null (never synced there)
 * @param o.items      [{ packId, fp }] this device's songs with a pack, and their fingerprints now
 * @param o.setlists   this device's setlists
 */
export function pinOldCloud({ baseline = null, items = [], setlists = [] } = {}) {
    const packs = {};
    for (const { packId, fp } of items) {
        const b = baseline?.items?.[`p:${packId}`];
        packs[packId] = b && b.l === fp && b.r != null ? String(b.r) : null;   // null: not in the cloud as converted (its own edits, or never synced)
    }
    return { packs, setlists: Object.fromEntries(asArray(setlists).map((l) => [String(l.id), setlistFingerprint(l)])) };
}

/**
 * Which parts of this device's old library differ from the old cloud copy the other device converted (see the header). Pure.
 * @param o.pin        the marker's `oldCloud` ({ packs, setlists })
 * @param o.songs      [{ song, packId, fp }] this device's songs; packId and fp null for a song with no pack
 * @param o.baseline   this device's old-sync baseline for the location, or null
 * @param o.setlists, o.deleted   as planLateEdits
 */
export function planLateEditsByCloud({ pin, songs = [], baseline = null, setlists = [], deleted = [] } = {}) {
    const notCarried = ['Pins: they aren\'t part of what the old sync compares, so a pin changed here isn\'t carried over.'];
    if (deleted.length) notCarried.push(`${deleted.length === 1 ? '1 song' : `${deleted.length} songs`} removed on this device since its last sync stay in the new library. Removals aren't carried over.`);
    const carry = [];
    const packs = pin?.packs || {};
    for (const { song: s = {}, packId, fp } of songs) {
        let why = null;
        if (!packId) why = asArray(s.tabOptions).length ? 'its tab file is not stored here, so it could not be compared' : 'it has no tab file, so it could not be compared';
        else {
            const b = baseline?.items?.[`p:${packId}`];
            if (!b) why = 'never synced from this device';
            else if (b.l !== fp) why = 'changed on this device and not synced';
            else if (!(packId in packs)) why = 'not in the library the other device converted';
            else if (packs[packId] === null) why = 'the other device had its own changes to it';
            else if (String(b.r) !== packs[packId]) why = 'synced from this device after the other device last synced';
        }
        if (why) carry.push({ songId: s.id, name: name(s), why: [why] });
    }
    const pinned = pin?.setlists || {};
    const lists = asArray(setlists).filter((l) => pinned[String(l.id)] !== setlistFingerprint(l)).map((l) => ({ id: String(l.id), name: String(l.name || 'Setlist') }));
    return { known: true, method: 'cloud', carry, setlists: lists, deleted: [...deleted], notCarried };
}

/**
 * Cuts a conversion plan (planPackBackupConversion) down to the carried songs and setlists: their files, song.json, book.json and text files, and
 * the setlist records. No SoundFonts, Classical archive, profile, recents, pins or tombstones. Pure.
 */
export function limitPlan(plan, { songIds, setlistIds }) {
    const songs = new Set(songIds);
    const lists = new Set(setlistIds);
    const mine = (x) => x?.songId != null && songs.has(x.songId);
    return {
        ...plan,
        files: asArray(plan.files).filter(mine),
        // pins are not carried (the old sync does not compare them): a carried song.json leaves `pinned` to the downloaded one
        songJson: asArray(plan.songJson).filter(mine).map((j) => { const doc = { ...j.doc }; delete doc.pinned; return { ...j, doc }; }),
        bookJson: asArray(plan.bookJson).filter(mine),
        textFiles: asArray(plan.textFiles).filter(mine),
        profile: null,
        records: { setlists: [], pins: [], tombstones: [], songPins: [], recents: null },
        carriedSetlists: asArray(plan.records?.setlists).filter((r) => lists.has(String(r.doc?.id))),
    };
}

async function readAll(chunks) {
    const parts = []; let size = 0;
    for await (const c of chunks) { parts.push(c); size += c.length; }
    const out = new Uint8Array(size); let at = 0;
    for (const c of parts) { out.set(c, at); at += c.length; }
    return out;
}
const dec = new TextDecoder(), enc = new TextEncoder();

/** Writes `bytes` at `path` create-only; a different file there gets it as a conflict copy beside it. Resolves 'added' | 'unchanged' | { copy }. */
async function putOrCopy(store, path, bytes) {
    const there = await store.stat(path);
    if (!there) {
        try { await store.write(path, bytes, { ifVersion: null }); return 'added'; } catch (err) { if (!(err instanceof ConflictError)) throw err; }
    }
    const have = await store.read(path);
    const [a, b] = [await sha256(have), await sha256(bytes)];
    if (a === b) return 'unchanged';
    const copy = conflictName(path, b);
    if (await store.stat(copy)) return { copy };
    await store.write(copy, bytes, { ifVersion: null });
    return { copy };
}

const foldName = (n) => String(n ?? '').normalize('NFC').trim().toLowerCase();

/**
 * The carried song.json of a song that is already in the downloaded library, without the names its folder already says. The conversion writes a song's
 * title, artist and album into song.json for a song with no pack (that is what makes a song with no file a song), and a carried song has no pack in the
 * live library's description, so every carried song got them. They are the folder's own names (Artist/Album/Title/), so they tell nothing new, and
 * writing them changed every carried song.json for nothing (and made the next sync send it). A name that differs from its folder's is kept.
 */
async function withoutFolderNames(store, j) {
    const segs = j.path.split('/');
    if (segs.length !== 4 || !j.doc?.song || !(await store.stat(j.path))) return j.doc;
    const own = { artist: segs[0], album: segs[1], title: segs[2] };
    const song = { ...j.doc.song };
    for (const k of Object.keys(own)) if (typeof song[k] === 'string' && foldName(song[k]) === foldName(own[k])) delete song[k];
    const doc = { ...j.doc };
    if (Object.keys(song).length) doc.song = song; else delete doc.song;
    return doc;
}

/** Merges `text` into the mergeable JSON file at `path` (song.json, a setlist), or writes it when absent. 'added' | 'merged' | 'unchanged' | { copy }. */
async function putOrMerge(store, path, text) {
    const there = await store.stat(path);
    if (!there) {
        try { await store.write(path, enc.encode(text), { ifVersion: null }); return 'added'; } catch (err) { if (!(err instanceof ConflictError)) throw err; }
    }
    const st = await store.stat(path);
    const haveText = dec.decode(await store.read(path));
    if (haveText === text) return 'unchanged';
    const m = mergeTexts(path, haveText, text, null);
    if (m.text === undefined) return putOrCopy(store, path, enc.encode(text));   // cannot be combined: kept beside it
    if (m.text === haveText) return 'unchanged';
    await store.write(path, enc.encode(m.text), { ifVersion: st.version });
    return 'merged';
}

/**
 * Writes a limited plan (limitPlan) into the downloaded library. Resolves { ok, added, merged, unchanged, copies: [{ path, copy }], failed: [{ path, reason }] }.
 * Every write is create-only, a merge, or a conflict copy: nothing in the downloaded library is replaced.
 */
export async function applyLateEdits(store, plan, source, { onProgress = () => {}, shouldStop = () => false } = {}) {
    const out = { ok: true, added: [], merged: [], unchanged: 0, copies: [], failed: [] };
    const tally = (path, r) => { if (r === 'added') out.added.push(path); else if (r === 'merged') out.merged.push(path); else if (r === 'unchanged') out.unchanged++; else if (r?.copy) out.copies.push({ path, copy: r.copy }); };
    // Files first, through the conversion's own create-only writer (checked, read back); what it keeps because a different file is there becomes a conflict copy
    const filePlan = { ...plan, songJson: [], bookJson: [], textFiles: [], profile: null };
    const run = await runPackBackupConversion(store, filePlan, source, { onProgress, shouldStop });
    for (const f of run.files) {
        if (f.change === 'added') out.added.push(f.path);
        else if (f.change === 'unchanged') out.unchanged++;
        else if (f.change === 'kept') {
            const planned = plan.files.find((x) => x.to === f.path);
            try { tally(f.path, await putOrCopy(store, f.path, await readAll(source.chunks(planned)))); } catch (err) { out.failed.push({ path: f.path, reason: err.message }); }
        } else if (f.change === 'failed') out.failed.push({ path: f.path, reason: f.reason || 'not written' });
    }
    if (run.stopped && run.stopped.reason === 'stopped') return { ...out, ok: false, stopped: true };
    // song.json, book.json and text files: merged or written; a book.json or text file that differs is kept beside it
    const { serializeSongJson } = await import('./songJson.js');
    const { serializeBookJson } = await import('./bookJson.js');
    for (const j of [...asArray(plan.songJson), ...asArray(plan.bookJson), ...asArray(plan.textFiles)]) {
        if (shouldStop()) return { ...out, ok: false, stopped: true };
        const text = typeof j.content === 'string' ? j.content : j.path.endsWith('/book.json') ? serializeBookJson(j.doc) : serializeSongJson(await withoutFolderNames(store, j));
        try { tally(j.path, j.path.endsWith('/song.json') ? await putOrMerge(store, j.path, text) : await putOrCopy(store, j.path, enc.encode(text))); } catch (err) { out.failed.push({ path: j.path, reason: err.message }); }
    }
    // setlists changed after: merged with the downloaded ones
    const { KINDS } = await import('./libraryRecords.js');
    for (const { stem, doc } of asArray(plan.carriedSetlists)) {
        const path = recordPath('setlist', stem);
        try { tally(path, await putOrMerge(store, path, KINDS.setlist.serialize(doc))); } catch (err) { out.failed.push({ path, reason: err.message }); }
    }
    out.ok = out.failed.length === 0;
    return out;
}
