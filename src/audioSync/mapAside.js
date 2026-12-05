// mapAside.js
// A map the person set aside to go back to rough follow. Nothing in the map changes: what is remembered is which points
// they are, per song, so the stems of a file and a part that shares its map go with it, and any other points (a new
// mapping, taps, an edit) are used again. It stays on this device: not part of the sync record, a backup or a pack.

import { keyStorage } from '../folderLibraryPlayer.js';

const PREFIX = 'map_aside_';
const keyOf = (songKey) => `${PREFIX}${encodeURIComponent(String(songKey).toLowerCase())}`;

function signature(points) {
    let hash = 5381;
    for (const p of points) {
        for (const c of `${p.barIndex ?? p.page ?? p.line}:${p.occurrence || 0}:${Math.round(p.timeMs)};`) hash = (Math.imul(hash, 33) ^ c.charCodeAt(0)) >>> 0;
    }
    return `${points.length}.${hash.toString(36)}`;
}

function read(songKey) {
    try { return JSON.parse(keyStorage.getItem(keyOf(songKey)) || '[]'); } catch { return []; }
}

function write(songKey, list) {
    try {
        if (list.length) keyStorage.setItem(keyOf(songKey), JSON.stringify(list));
        else keyStorage.removeItem(keyOf(songKey));
    } catch { /* the map stays in use */ }
}

export const isAside = (songKey, points) => Boolean(songKey && points?.length) && read(songKey).includes(signature(points));

export function addAside(songKey, points) {
    if (songKey && points?.length && !isAside(songKey, points)) write(songKey, [...read(songKey), signature(points)]);
}

export function removeAside(songKey, points) {
    if (isAside(songKey, points)) write(songKey, read(songKey).filter((s) => s !== signature(points)));
}

/** Save to library: what was set aside under the open file's key stays so under the song's. */
export function copyAside(fromKey, toKey) {
    const list = read(fromKey);
    if (list.length) write(toKey, [...new Set([...read(toKey), ...list])]);
}
