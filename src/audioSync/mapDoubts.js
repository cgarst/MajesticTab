// mapDoubts.js
// Which points of an automatic mapping the aligner was unsure of, so the timeline can point at them. It stays on this
// device: it is not part of the sync record, a backup or a pack. A doubt holds only while its point has not moved.

import { storageKey } from './syncStore.js';

const PREFIX = 'map_doubts_';

const keyOf = (songKey, media) => {
    const key = storageKey(songKey, media);
    return key ? `${PREFIX}${key}` : null;
};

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
