// syncStore.js
// Per-song storage for audio sync data (the points that align a score to a recording). One localStorage entry per
// song and recording, so a song can have several (a studio and a live version). Like the cached YouTube choice
// (`yt_track_*`), the entries are collected into backups as one map (`audioSync`), see
// collectAudioSync / mergeAudioSync below.
//
// Records live in IndexedDB (syncRecordStore.js): localStorage's ~10 MB quota filled up with them.
//
// Record: { version: 2, media: { kind: 'youtube', videoId } | { kind: 'local', audioId, name, durationMs, fingerprint },
//           anchorType: 'bar' | 'pdf' | 'text', points, updatedAt }
//
// A stored point is a Music Pack sync point (SPEC section 9) plus an `id` and a `source`, so a record is a sync file
// of a .mpak: `{ timeMs, bar, occurrence, pos }`, `{ timeMs, page, x?, y? }` or `{ timeMs, line, col? }`. The points of a
// text or PDF tab are kept under the song key `text:<song key>` (a namespace of the key, kept so that backups made by
// earlier versions line up); the record's own `anchorType` says which kind they are.
//
// A record can also carry a restore point, `restore: { points, savedAt }`: the points as a pack or an importer brought
// them, or as the person last saved them, kept apart from the points that edits change. The editor's "Restore
// original" puts them back. The first edit of a record that has none keeps the points from before that edit.
//
// In memory a bar point keeps the name the score code has always used, `barIndex` (it is also the position type of the
// timeline and the beat map), and this module is the one place that turns it into `bar` and back. `pdf` and `text`
// points are the same in memory and in storage.
//
// Version 1 records have `barIndex` and no `anchorType`. Under a `text:` key a version 1 point names a unit (a text
// block number or a PDF canvas index) that only the open tab can turn into a line or a page, so such a record is read
// as `anchorType: 'unit'`, with the unit in `unit`, and textSync.js upgrades it.

import { isAside, addAside, removeAside } from './mapAside.js';
import { recordStorage } from './syncRecordStore.js';
import { libraryHere } from '../libraryHere.js';
import { isPackKey } from '../mpakSession.js';
import { pathCtxOf, mappingRecord, mappingRecords, pdfMappingRecords, commitMapping, diagnoseMapping } from '../folderLibraryPlayer.js';

/** Fired on `window` when a recording's sync points change. */
export const SYNC_CHANGED_EVENT = 'audiosync:changed';

export const AUDIO_SYNC_PREFIX = 'audio_sync_';
export const AUDIO_SYNC_VERSION = 2;
export const AUTO_MAP_VERSION = 1;

/** Whether a sync record was auto-mapped with an older algorithm than `currentVersion`. */
export function isAutoMapOutdated(record, currentVersion = AUTO_MAP_VERSION) {
    if (!record || record.borrowed || record.inherited || record.mappingStale) return false;
    if (!record.points?.some((p) => p.source === 'auto')) return false;
    return (record.autoMapVersion ?? 0) < currentVersion;
}

const POINT_SOURCES = new Set(['tap', 'manual', 'auto']);
const ANCHOR_TYPES = new Set(['bar', 'pdf', 'text']);
const UNIT_KEY_PREFIX = `${AUDIO_SYNC_PREFIX}${encodeURIComponent('text:')}`;
const isUnitKey = (key) => typeof key === 'string' && key.startsWith(UNIT_KEY_PREFIX);

export function mediaKey(media) {
    if (media?.kind === 'youtube' && media.videoId) return `yt_${media.videoId}`;
    if (media?.kind === 'local' && media.audioId) return `local_${media.audioId}`;
    return null;
}

/** Storage key for one song and recording. `songKey` is the song identity string (see getSongKey). */
export function storageKey(songKey, media) {
    const m = mediaKey(media);
    return m ? `${AUDIO_SYNC_PREFIX}${encodeURIComponent(String(songKey).toLowerCase())}_${m}` : null;
}

const unit01 = (v) => Number.isFinite(v) && v >= 0 && v <= 1;
const sourceOf = (p) => (POINT_SOURCES.has(p.source) ? p.source : 'manual');

/** One point as the app holds it, or null. Reads a stored point (`bar`) and an in-memory one (`barIndex`). */
function cleanPoint(p, anchorType) {
    if (!p || typeof p !== 'object') return null;
    const { occurrence = 0, pos = 0, timeMs } = p;
    if (!Number.isFinite(timeMs) || timeMs < 0) return null;
    if (anchorType === 'pdf') {
        if (!Number.isInteger(p.page) || p.page < 1) return null;
        const xy = p.x !== undefined || p.y !== undefined;
        if (xy && !(unit01(p.x) && unit01(p.y))) return null;
        return { id: typeof p.id === 'string' && p.id ? p.id : `p_${p.page}_${Math.round(timeMs)}`, page: p.page, ...(xy ? { x: p.x, y: p.y } : {}), timeMs, source: sourceOf(p) };
    }
    if (anchorType === 'text') {
        if (!Number.isInteger(p.line) || p.line < 0) return null;
        if (p.col !== undefined && (!Number.isInteger(p.col) || p.col < 0)) return null;
        return { id: typeof p.id === 'string' && p.id ? p.id : `p_${p.line}_${Math.round(timeMs)}`, line: p.line, ...(p.col !== undefined ? { col: p.col } : {}), timeMs, source: sourceOf(p) };
    }
    if (anchorType === 'unit') {
        if (!Number.isInteger(p.unit) || p.unit < 0) return null;
        return { id: typeof p.id === 'string' && p.id ? p.id : `p_${p.unit}_${Math.round(timeMs)}`, unit: p.unit, timeMs, source: sourceOf(p) };
    }
    const barIndex = p.barIndex ?? p.bar;
    if (!Number.isInteger(barIndex) || barIndex < 0) return null;
    if (!Number.isInteger(occurrence) || occurrence < 0) return null;
    if (!Number.isFinite(pos) || pos < 0 || pos > 1) return null;
    return {
        id: typeof p.id === 'string' && p.id ? p.id : `p_${barIndex}_${occurrence}_${Math.round(pos * 1000)}`,
        barIndex, occurrence, pos, timeMs,
        source: sourceOf(p)
    };
}

/** The anchor type a list of points is written for, from the fields of the first one (bar points when empty). */
export function anchorTypeOf(points) {
    const p = points?.[0];
    if (p && p.page !== undefined) return 'pdf';
    if (p && p.line !== undefined) return 'text';
    return 'bar';
}

/** Points as Music Pack sync points (SPEC section 9): the one place `barIndex` becomes `bar`. */
export function toSyncPoints(points, anchorType) {
    return (points || []).map((p) => {
        if (anchorType !== 'bar') return { ...p };
        const { barIndex, ...rest } = p;
        return { ...rest, bar: barIndex };
    });
}

/** Music Pack sync points as the app holds them (the inverse of toSyncPoints). */
export function fromSyncPoints(points, anchorType) {
    return (points || []).map((p) => {
        if (anchorType !== 'bar') return { ...p };
        const { bar, ...rest } = p;
        return { ...rest, barIndex: bar };
    });
}

/**
 * Returns a clean record, or null when `raw` is not usable. Drops malformed points and sorts by time. `raw` is a stored
 * record or one this function returned earlier. `key` is the storage key it came from, which tells a version 1 record of
 * a text or PDF tab (points that are units) from a version 1 record of bars.
 */
export function normalizeRecord(raw, key = null) {
    if (!raw || typeof raw !== 'object' || (raw.version !== 1 && raw.version !== 2)) return null;
    if (!mediaKey(raw.media) || !Array.isArray(raw.points)) return null;
    let anchorType;
    let rawPoints = raw.points;
    if (raw.version === 1) {
        if (isUnitKey(key)) { anchorType = 'unit'; rawPoints = raw.points.map((p) => ({ ...p, unit: p?.barIndex })); }
        else anchorType = 'bar';
    } else {
        anchorType = raw.anchorType;
        if (!ANCHOR_TYPES.has(anchorType) && !(anchorType === 'unit' && raw.version === 2)) return null;
    }
    const m = raw.media;
    const media = m.kind === 'youtube'
        ? {
            kind: 'youtube',
            videoId: String(m.videoId),
            ...(m.label ? { label: String(m.label) } : {}),
            ...(m.origin && typeof m.origin === 'object' ? { origin: m.origin } : {})
        }
        : {
            kind: 'local', audioId: String(m.audioId), name: String(m.name ?? ''),
            durationMs: Number.isFinite(m.durationMs) ? m.durationMs : null, fingerprint: String(m.fingerprint ?? ''),
            ...(m.origin && typeof m.origin === 'object' ? { origin: m.origin } : {})
        };
    const clean = (list) => list.map((p) => cleanPoint(p, anchorType)).filter(Boolean).sort((a, b) => a.timeMs - b.timeMs);
    const points = clean(rawPoints);
    // A stored restore point that is the record's own points is kept as `{ same: true, savedAt }` (see serializeRecord)
    const restorePoints = raw.restore?.same === true ? points.map((p) => ({ ...p }))
        : Array.isArray(raw.restore?.points) ? clean(raw.restore.points) : [];
    const restore = restorePoints.length ? { points: restorePoints, savedAt: Number.isFinite(raw.restore.savedAt) ? raw.restore.savedAt : 0 } : null;
    const autoMapVersion = Number.isInteger(raw.autoMapVersion) && raw.autoMapVersion >= 1 ? raw.autoMapVersion : null;
    return { version: AUDIO_SYNC_VERSION, media, anchorType, points, updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0, ...(autoMapVersion !== null ? { autoMapVersion } : {}), ...(restore ? { restore } : {}) };
}

/** A mapping the folder library gave, as the store's record (flags kept). */
function fromPathRecord(raw) {
    const rec = normalizeRecord(raw);
    if (!rec) return null;
    return { ...rec, ...(raw.mappingStale ? { mappingStale: true } : {}), ...(raw.borrowedFrom ? { borrowed: true, borrowedFrom: raw.borrowedFrom } : {}) };
}
const pathRecords = (raws) => (raws || []).map(fromPathRecord).filter((r) => r && r.points.length);

/** Whether two point lists put the same positions at the same times. */
export function samePoints(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    const key = (p) => [p.barIndex ?? p.bar, p.occurrence, p.pos, p.page, p.x, p.y, p.line, p.col, p.unit, p.timeMs].join('|');
    return a.every((p, i) => key(p) === key(b[i]));
}

/**
 * A record as it is stored: version 2 with Music Pack points. A record of units (read from version 1 and not yet
 * upgraded) goes back out as version 1, so a device that has not been updated still understands it.
 */
export function serializeRecord(rec) {
    if (rec.anchorType === 'unit') {
        return { version: 1, media: rec.media, points: rec.points.map(({ unit, ...p }) => ({ ...p, barIndex: unit, occurrence: 0, pos: 0 })), updatedAt: rec.updatedAt };
    }
    return {
        version: AUDIO_SYNC_VERSION, media: rec.media, anchorType: rec.anchorType, points: toSyncPoints(rec.points, rec.anchorType), updatedAt: rec.updatedAt,
        ...(rec.autoMapVersion ? { autoMapVersion: rec.autoMapVersion } : {}),
        // A restore point equal to the points (a pack's, until the person edits) is stored as a marker, not a second copy:
        // the copy doubled every record and the pack's stems each held one
        ...(rec.restore ? { restore: samePoints(rec.restore.points, rec.points)
            ? { same: true, savedAt: rec.restore.savedAt }
            : { points: toSyncPoints(rec.restore.points, rec.anchorType), savedAt: rec.restore.savedAt } } : {}),
    };
}

function parse(text, key = null) {
    try { return normalizeRecord(JSON.parse(text), key); } catch { return null; }
}

// Per song option: a backing track with no points of its own uses the original recording's points.
const SHARE_PREFIX = 'audio_sync_share_';
const shareKey = (songKey) => `${SHARE_PREFIX}${encodeURIComponent(String(songKey).toLowerCase())}`;

// One value per song says which parts follow the original's points: '1' Backing (as it always was), '2' Solo, '3' both.
const SHARE_BIT = { backing: 1, solo: 2 };
const shareBits = (songKey, storage) => { try { return Number(storage.getItem(shareKey(songKey))) || 0; } catch { return 0; } };

export function isSyncSharedFromOriginal(songKey, storage = recordStorage, slot = 'backing') {
    return Boolean(shareBits(songKey, storage) & SHARE_BIT[slot]);
}

export function setSyncSharedFromOriginal(songKey, on, storage = recordStorage, slot = 'backing') {
    try {
        const bits = on ? shareBits(songKey, storage) | SHARE_BIT[slot] : shareBits(songKey, storage) & ~SHARE_BIT[slot];
        if (bits) storage.setItem(shareKey(songKey), String(bits));
        else storage.removeItem(shareKey(songKey));
    } catch { /* ignore */ }
}

let stemParentResolver = null;
/** The player registers `(songKey, media) => parent media or null`: the recording a stem was split from, so a stem with no points of its own plays with its parent's. */
export function setStemParentResolver(fn) { stemParentResolver = fn; }

let slotMediaResolver = null;
/** The player registers `(songKey) => ({ original, backing })` (media descriptors or null) so the store knows which recording is which. */
export function setSlotMediaResolver(fn) { slotMediaResolver = fn; }

let siblingKeysResolver = null;
/**
 * The player registers `(songKey) => [other tab keys of the same song]`, empty for any key but the open tab's. A tab with no
 * points of its own for a recording reads the song's other tabs (in that order) and shows their points as `borrowed: true`.
 * Nothing is copied: a save goes to the tab's own key (copy on write), so there is one stored copy per edit, not one per tab.
 */
export function setSiblingKeysResolver(fn) { siblingKeysResolver = fn; }
function siblingKeysOf(songKey) {
    if (!siblingKeysResolver) return [];
    try { return (siblingKeysResolver(songKey) || []).filter((k) => k && String(k).toLowerCase() !== String(songKey).toLowerCase()); } catch { return []; }
}

/**
 * Only bar points are read through: the open tab's song key is the key of Guitar Pro bars, so a sibling's text or PDF points
 * (placed by page or line, kept under a score key) do not fit it. Points that run past the end of this score are dropped
 * per point when the player resolves them (pointCheck.js `resolvePoints`), as for the tab's own points.
 */
const canBorrow = (rec) => rec.anchorType === 'bar';

function loadOwnRecord(songKey, media, storage) {
    const key = storageKey(songKey, media);
    if (!key) return null;
    try { const text = storage.getItem(key); return text === null ? null : parse(text, key); } catch { return null; }
}

/**
 * The record for a recording. A backing track without points of its own gets the original recording's points
 * (marked `inherited`) when the song's option is on; saving after an edit stores them under the backing track.
 */
export function loadRecord(songKey, media, storage = recordStorage) {
    return followed(songKey, loadStoredRecord(songKey, media, storage));
}

/** Diagnostic snapshot for why `loadRecord(songKey, media)` returned empty. */
export function diagnoseRecordLoss(songKey, media, storage = recordStorage) {
    const stored = loadStoredRecord(songKey, media, storage);
    if (stored && isAside(songKey, stored.points)) return { reason: 'aside', count: stored.points.length };
    if (stored?.points?.length) return { reason: 'ok', count: stored.points.length };
    return { songKey, ...diagnoseMapping(songKey, media) };
}

const followed = (songKey, rec) => (rec && isAside(songKey, rec.points) ? null : rec);

/** The same, a map the person set aside included: for whatever keeps or moves records and does not follow them. */
export function loadStoredRecord(songKey, media, storage = recordStorage) {
    if (pathCtxOf(songKey)) return loadRecordOfKey(songKey, media, storage, pathRecord);
    return findRecord(songKey, media, storage);
}

/** Folder library: the merged view's mapping. */
function pathRecord(songKey, media) {
    const r = fromPathRecord(mappingRecord(songKey, media));
    return r?.points.length ? r : null;
}

function findRecord(songKey, media, storage) {
    const own = loadRecordOfKey(songKey, media, storage);
    if (own) return own;
    for (const sibling of siblingKeysOf(songKey)) {
        const rec = loadRecordOfKey(sibling, media, storage);
        if (rec?.points.length && canBorrow(rec)) return { ...rec, borrowed: true, borrowedFrom: sibling };
    }
    return null;
}

/** A record stored for exactly this key (or inherited within it from a stem's parent or the original), never from another tab. */
function loadRecordOfKey(songKey, media, storage, readDirect = (k, m) => loadOwnRecord(k, m, storage)) {
    const stored = readDirect(songKey, media);
    // A record with no points (cleared, but holding a restore point) is not a synced recording
    const own = stored?.points.length ? stored : null;
    if (!own && stemParentResolver) {
        let parent = null;
        try { parent = stemParentResolver(songKey, media); } catch { parent = null; }
        if (parent && mediaKey(parent) && mediaKey(parent) !== mediaKey(media)) {
            const rec = readDirect(songKey, parent);
            if (rec?.points.length) return { ...rec, media: normalizeRecord({ ...rec, media }).media, inherited: true };
        }
    }
    if (own || !slotMediaResolver || !shareBits(songKey, storage)) return own;
    let slots = null;
    try { slots = slotMediaResolver(songKey); } catch { slots = null; }
    const follows = (slot) => slots?.[slot] && mediaKey(slots[slot]) === mediaKey(media) && isSyncSharedFromOriginal(songKey, storage, slot);
    if (!slots?.original || !(follows('backing') || follows('solo'))) return own;
    if (mediaKey(slots.original) === mediaKey(media)) return own;
    const orig = readDirect(songKey, slots.original);
    if (!orig?.points.length) return own;
    return { ...orig, media: normalizeRecord({ ...orig, media }).media, inherited: true };
}

const changed = () => globalThis.window?.dispatchEvent?.(new CustomEvent(SYNC_CHANGED_EVENT));

/** The map this recording has but is not using (mapAside.js), or null. */
export function asideRecord(songKey, media, storage = recordStorage) {
    const rec = loadStoredRecord(songKey, media, storage);
    return rec && isAside(songKey, rec.points) ? rec : null;
}

/** Back to rough follow: the recording's map is kept and no longer followed. */
export function setMapAside(songKey, media, storage = recordStorage) {
    const rec = loadRecord(songKey, media, storage);
    if (!rec?.points.length) return;
    addAside(songKey, rec.points);
    changed();
}

export function useSavedMap(songKey, media, storage = recordStorage) {
    const rec = asideRecord(songKey, media, storage);
    if (!rec) return;
    removeAside(songKey, rec.points);
    changed();
}

/** The restore point of a recording, `{ points, savedAt }`, or null. */
export function loadRestorePoint(songKey, media, storage = recordStorage) {
    if (pathCtxOf(songKey)) return fromPathRecord(mappingRecord(songKey, media))?.restore || null;   // folder library
    return loadOwnRecord(songKey, media, storage)?.restore || null;
}

/**
 * Saves `points` for a recording, stamping `updatedAt`. An empty point list removes the entry, unless it holds a
 * restore point. The record keeps the restore point it has. `restoreTo` replaces it with those points (a pack's or an
 * importer's, or the current ones the person chose to keep); `holdPrevious` (an edit in the sync editor) makes the
 * points the record had before into its restore point when it has none yet. Returns the record.
 */
export function saveRecord(songKey, media, points, storage = recordStorage, now = Date.now(), anchorType = anchorTypeOf(points), { restoreTo = null, holdPrevious = false, autoMapVersion = null } = {}) {
    if (pathCtxOf(songKey)) return savePathRecord(songKey, media, points, now, anchorType, { restoreTo, holdPrevious, autoMapVersion });   // folder library: to the library store, not a per-key record
    if (!libraryHere() && !isPackKey(songKey)) return null;   // a browser without its library flag keeps only what an opened pack carries (libraryHere.js)
    const key = storageKey(songKey, media);
    if (!key) return null;
    const before = loadOwnRecord(songKey, media, storage);
    const resolvedVersion = Number.isInteger(autoMapVersion) && autoMapVersion >= 1 ? autoMapVersion
        : (points?.some((p) => p?.source === 'auto') && before?.autoMapVersion ? before.autoMapVersion : null);
    const record = normalizeRecord({ version: AUDIO_SYNC_VERSION, media, anchorType, points, updatedAt: now, ...(resolvedVersion ? { autoMapVersion: resolvedVersion } : {}) });
    if (!record) return null;
    // New points over a map set aside keep it as the restore point, where there is none
    const replacesAside = isAside(songKey, before?.points);
    let restore = before?.restore || null;
    if (restoreTo) {
        const kept = normalizeRecord({ version: AUDIO_SYNC_VERSION, media, anchorType, points: restoreTo, updatedAt: now })?.points || [];
        if (kept.length) restore = { points: kept, savedAt: now };
    } else if ((holdPrevious || replacesAside) && !restore && before?.points.length && !samePoints(before.points, record.points)) {
        restore = { points: before.points, savedAt: before.updatedAt };
    }
    if (restore) record.restore = restore;
    try {
        if (!record.points.length && !restore) storage.removeItem(key);
        else storage.setItem(key, JSON.stringify(serializeRecord(record)));
        if (storage === recordStorage) {
            globalThis.window?.dispatchEvent?.(new CustomEvent('majestictab:data-changed'));
        }
    } catch (e) {
        console.warn('[Audio Sync] Could not save sync points:', e);
        return null;
    }
    removeAside(songKey, record.points);   // points saved are points meant to be used
    return record;
}

/** saveRecord for a path song: the same record and restore rules, kept in the session and written as a mapping file (an emptied mapping is written with no points, nothing is deleted). */
function savePathRecord(songKey, media, points, now, anchorType, { restoreTo, holdPrevious, autoMapVersion = null }) {
    const prev = fromPathRecord(mappingRecord(songKey, media));
    const before = prev && !prev.borrowed ? prev : null;
    const resolvedVersion = Number.isInteger(autoMapVersion) && autoMapVersion >= 1 ? autoMapVersion
        : (points?.some((p) => p?.source === 'auto') && before?.autoMapVersion ? before.autoMapVersion : null);
    const record = normalizeRecord({ version: AUDIO_SYNC_VERSION, media, anchorType, points, updatedAt: now, ...(resolvedVersion ? { autoMapVersion: resolvedVersion } : {}) });
    if (!record) return null;
    if (!record.points.length && !before) return record;   // nothing to clear
    let restore = before?.restore || null;
    if (restoreTo) {
        const kept = normalizeRecord({ version: AUDIO_SYNC_VERSION, media, anchorType, points: restoreTo, updatedAt: now })?.points || [];
        if (kept.length) restore = { points: kept, savedAt: now };
    } else if ((holdPrevious || isAside(songKey, before?.points)) && !restore && before?.points.length && !samePoints(before.points, record.points)) {
        restore = { points: before.points, savedAt: before.updatedAt };
    }
    if (restore) record.restore = restore;
    const stored = { anchorType: record.anchorType, points: toSyncPoints(record.points, record.anchorType), updatedAt: now, ...(record.autoMapVersion ? { autoMapVersion: record.autoMapVersion } : {}), ...(restore ? { restore: { points: toSyncPoints(restore.points, record.anchorType), savedAt: restore.savedAt } } : {}) };
    if (!commitMapping(songKey, media, stored)) return null;
    removeAside(songKey, record.points);
    return record;
}

export function deleteRecord(songKey, media, storage = recordStorage) {
    if (pathCtxOf(songKey)) { const had = fromPathRecord(mappingRecord(songKey, media)); if (had && !had.borrowed) savePathRecord(songKey, media, [], Date.now(), had.anchorType, {}); return; }   // folder library: the mapping is emptied, never deleted
    const key = storageKey(songKey, media);
    if (key) {
        try {
            storage.removeItem(key);
            if (storage === recordStorage) {
                globalThis.window?.dispatchEvent?.(new CustomEvent('majestictab:data-changed'));
            }
        } catch { /* ignore */ }
    }
}

/**
 * Every record of a song, newest first: the tab's own, then the points of the song's other tabs for recordings the tab has none
 * for (marked `borrowed: true`; see setSiblingKeysResolver).
 */
export function listRecords(songKey, storage = recordStorage) {
    if (pathCtxOf(songKey)) return pathRecords(mappingRecords(songKey)).sort((a, b) => b.updatedAt - a.updatedAt);   // folder library
    const own = listOwnRecords(songKey, storage);
    const siblings = siblingKeysOf(songKey);
    if (!siblings.length) return own;
    const have = new Set(own.map((r) => mediaKey(r.media)));
    const borrowed = [];
    for (const sibling of siblings) {
        for (const rec of listOwnRecords(sibling, storage)) {
            const m = mediaKey(rec.media);
            if (!m || have.has(m) || !canBorrow(rec)) continue;
            have.add(m);
            borrowed.push({ ...rec, borrowed: true, borrowedFrom: sibling });
        }
    }
    return [...own, ...borrowed].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Every record stored under exactly this key, newest first. */
export function listOwnRecords(songKey, storage = recordStorage) {
    if (pathCtxOf(songKey)) return pathRecords(mappingRecords(songKey)).filter((r) => !r.borrowed).sort((a, b) => b.updatedAt - a.updatedAt);   // folder library
    const prefix = `${AUDIO_SYNC_PREFIX}${encodeURIComponent(String(songKey).toLowerCase())}_`;
    const out = [];
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(prefix)) {
            const rec = parse(storage.getItem(k), k);
            if (rec?.points.length) out.push(rec);
        }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Every stored `pdf` record for `songKey` and `media` (under `score:<sha256>:<songKey>` or `text:<songKey>`), newest first. */
export function listPdfRecordsForMedia(songKey, media, storage = recordStorage) {
    if (pathCtxOf(songKey)) return pathRecords(pdfMappingRecords(songKey, media)).filter((r) => r.anchorType === 'pdf');   // folder library
    const own = listOwnPdfRecordsForMedia(songKey, media, storage);
    if (own.length || !stemParentResolver) return own;
    // A stem whose map equals its parent's has no record of its own (it plays with the parent's), so its PDF map is the parent's
    let parent = null;
    try { parent = stemParentResolver(songKey, media); } catch { parent = null; }
    return parent && mediaKey(parent) && mediaKey(parent) !== mediaKey(media) ? listOwnPdfRecordsForMedia(songKey, parent, storage) : own;
}

function listOwnPdfRecordsForMedia(songKey, media, storage) {
    const m = mediaKey(media);
    if (!songKey || !m) return [];
    const encodedSong = encodeURIComponent(String(songKey).toLowerCase());
    const scorePrefix = `${AUDIO_SYNC_PREFIX}${encodeURIComponent('score:')}`;
    const scoreSuffix = `${encodeURIComponent(':')}${encodedSong}_${m}`;
    const legacyKey = storageKey(`text:${songKey}`, media);
    const out = [];
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (!k) continue;
        const matchesScore = k.startsWith(scorePrefix) && k.endsWith(scoreSuffix);
        const matchesLegacy = legacyKey && k === legacyKey;
        if (!matchesScore && !matchesLegacy) continue;
        const rec = parse(storage.getItem(k), k);
        if (rec?.anchorType === 'pdf' && rec.points.length) out.push(rec);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** True when any recording of the song has at least one sync point. */
export function songHasSyncPoints(songKey, storage = recordStorage) {
    try { return listRecords(songKey, storage).some(r => r.points.length > 0); } catch { return false; }
}

// --- Backup plumbing ---------------------------------------------------------------------------------------------

/** All entries as `{ storageKey: record }` for a backup or snapshot. Empty when there are none. */
export function collectAudioSync(storage = recordStorage) {
    const out = {};
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (!k || !k.startsWith(AUDIO_SYNC_PREFIX)) continue;
        if (k.startsWith(SHARE_PREFIX)) {
            if (storage.getItem(k) === '1') out[k] = { shared: true };
            continue;
        }
        const rec = parse(storage.getItem(k), k);
        if (rec) out[k] = serializeRecord(rec);
    }
    return out;
}

/**
 * Applies a collected map. With `wipe` the incoming entries replace everything; otherwise an incoming record only
 * replaces a local one when it is newer, so editing on two devices keeps the latest edit. Returns the number written.
 */
export function mergeAudioSync(incoming, { wipe = false } = {}, storage = recordStorage) {
    let written = 0;
    for (const [key, raw] of Object.entries(incoming || {})) {
        if (!key.startsWith(AUDIO_SYNC_PREFIX)) continue;
        if (key.startsWith(SHARE_PREFIX)) {
            // The per song "backing track uses the original's points" option has no timestamp, so it only turns on
            if (raw?.shared === true && storage.getItem(key) !== '1') {
                try { storage.setItem(key, '1'); written++; } catch { /* quota: skip */ }
            }
            continue;
        }
        const rec = normalizeRecord(raw, key);
        if (!rec || !rec.points.length) continue;
        const local = wipe ? null : parse(storage.getItem(key), key);
        if (local && local.updatedAt >= rec.updatedAt) continue;
        try { storage.setItem(key, JSON.stringify(serializeRecord(rec))); written++; } catch { /* quota: skip */ }
    }
    return written;
}

/** Removes every entry (for a wipe or reset). */
export function clearAudioSync(storage = recordStorage) {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(AUDIO_SYNC_PREFIX)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
}

/**
 * Marks existing auto-mapped records that have no `autoMapVersion` as version 1.
 * @returns {number} number of records updated
 */
export function migrateAutoMapRecords(storage = recordStorage) {
    let migrated = 0;
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(AUDIO_SYNC_PREFIX) && !k.startsWith(SHARE_PREFIX)) keys.push(k);
    }
    for (const k of keys) {
        const rec = parse(storage.getItem(k), k);
        if (!rec || rec.autoMapVersion || !rec.points.some((p) => p.source === 'auto')) continue;
        rec.autoMapVersion = 1;
        try {
            storage.setItem(k, JSON.stringify(serializeRecord(rec)));
            migrated++;
        } catch { /* quota: skip */ }
    }
    return migrated;
}
