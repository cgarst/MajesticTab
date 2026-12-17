// mapDoubts.js
// Which points of an automatic mapping the aligner was unsure of, so the timeline can point at them. It stays on this
// device: it is not part of the sync record, a backup or a pack. A doubt holds only while its point has not moved.
// The same goes for a whole mapping that is unchecked (a borderline fit), until the person keeps or discards it.

import { storageKey } from './syncStore.js';

const PREFIX = 'map_doubts_';
const UNCHECKED = 'map_unchecked_';

const keyOf = (songKey, media, prefix = PREFIX) => {
    const key = storageKey(songKey, media);
    return key ? `${prefix}${key}` : null;
};

const signature = (points) => points.map((p) => `${p.barIndex}:${p.occurrence || 0}:${Math.round(p.timeMs)}`).sort().join(';');

/** Marks `points` as a mapping still to be checked, holding what discarding it brings back. Null points clear the mark. */
export function saveUnchecked(songKey, media, points, previous = [], storage = globalThis.localStorage) {
    const key = keyOf(songKey, media, UNCHECKED);
    if (!key) return;
    try {
        if (points?.length) storage.setItem(key, JSON.stringify({ sig: signature(points), previous }));
        else storage.removeItem(key);
    } catch { /* the points are saved either way */ }
}

/** `{ previous }` while `points` are the unchecked mapping as it was made, else null: an edit or a tap settles it. */
export function uncheckedMap(songKey, media, points, storage = globalThis.localStorage) {
    const key = media && points?.length && keyOf(songKey, media, UNCHECKED);
    if (!key) return null;
    try {
        const held = JSON.parse(storage.getItem(key) || 'null');
        return held?.sig === signature(points) ? { previous: held.previous || [] } : null;
    } catch { return null; }
}

/** @param {Array<{ id: string, timeMs: number }>} doubts replaces what the recording had */
export function saveDoubts(songKey, media, doubts, storage = globalThis.localStorage) {
    const key = keyOf(songKey, media);
    if (!key) return;
    try {
        if (doubts.length) storage.setItem(key, JSON.stringify(doubts.map((d) => [d.id, d.timeMs])));
        else storage.removeItem(key);
    } catch { /* the points are saved either way */ }
}

/** The ids of the points still in doubt among `points`. */
export function doubtfulIds(songKey, media, points, storage = globalThis.localStorage) {
    const key = media && keyOf(songKey, media);
    if (!key) return new Set();
    let held;
    try { held = new Map(JSON.parse(storage.getItem(key) || '[]')); } catch { return new Set(); }
    return new Set(points.filter((p) => p.source === 'auto' && held.get(p.id) === p.timeMs).map((p) => p.id));
}
