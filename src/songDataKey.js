// songDataKey.js
// The key a song's packs read its audio choices, videos and sync points from. Normally its own key (songKey.js). A song that was given a key of its own by mistake (a restore or a pack sync
// removed it and put it back, and the name it had a moment before counted as taken) still has its data under the plain "Artist - Title" key, and its packs left that out. So: when the
// song's own key holds nothing, the plain key holds something, and no other song in the library has that artist and title, the plain key is the song's. A song that shares its artist
// and title with another (the studio and the live version) never reads the plain key: that data is the other song's.

import { SLOTS } from './audioSync/slots.js';
import { songKeyFor, ownSongKey, baseSongKey } from './songKey.js';

const enc = encodeURIComponent;

/** Whether the reader keeps anything under a key: a slot's audio file or video, or sync points. `listOwnRecords` (syncStore) is passed in so this runs under node. */
export function keyHasData(key, { storage = globalThis.localStorage, listOwnRecords = null } = {}) {
    if (!key) return false;
    try { if (listOwnRecords && listOwnRecords(key).length) return true; } catch { /* none */ }
    try {
        for (const slot of SLOTS) if (storage.getItem(`audio_file_${enc(key)}_${slot}`) || storage.getItem(`yt_track_${enc(key)}_${slot}`)) return true;
        if (storage.getItem(`audio_file_last_${enc(key)}`)) return true;
    } catch { /* none */ }
    return false;
}

/**
 * The key a song's data is read from for its packs.
 * @param song      the library song
 * @param o.hasData (key) => boolean
 * @param o.others  async () => the library's songs (read only when the fallback is in question)
 */
export async function dataSongKey(song, { hasData, others }) {
    const key = songKeyFor(song);
    const own = ownSongKey(song?.id);
    if (!own || hasData(own)) return key;
    const plain = baseSongKey(song);
    if (!plain || !hasData(plain)) return key;
    const lower = plain.toLowerCase();
    const shared = (await others()).some((s) => s.id !== song.id && !s.isCustom && !s.isAlbumTabContainer && baseSongKey(s).toLowerCase() === lower);
    return shared ? key : plain;
}

/**
 * The own keys given by mistake: a song's own key (`audio_key_<id>`) that holds nothing while no other song has the song's artist and title, or the own key of a song the library no
 * longer has that holds nothing. Removing them puts the song back on its plain key, where its data is. A key that holds something, or a song that shares its name, is never touched.
 * Pure but for reading `storage`; returns [{ songId, key }].
 */
export function mistakenOwnKeys(songs, { hasData, storage = globalThis.localStorage }) {
    const byId = new Map(songs.map((s) => [s.id, s]));
    const named = new Map();
    for (const s of songs) {
        if (s.isCustom || s.isAlbumTabContainer) continue;
        const k = baseSongKey(s).toLowerCase();
        if (k) named.set(k, (named.get(k) || 0) + 1);
    }
    const out = [];
    const prefix = 'audio_key_';
    const keys = [];
    for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (k && k.startsWith(prefix)) keys.push(k); }
    for (const k of keys) {
        const songId = k.slice(prefix.length);
        const key = storage.getItem(k);
        if (!key || hasData(key)) continue;
        const song = byId.get(songId);
        if (song && (named.get(baseSongKey(song).toLowerCase()) || 0) > 1) continue;   // a real second song of that name
        out.push({ songId, key });
    }
    return out;
}

/** Removes the own keys given by mistake (see mistakenOwnKeys). Run at start, after the sync points are loaded, so `hasData` sees them. Returns how many were removed. */
export async function removeMistakenOwnKeys({ getAllSongs, listOwnRecords, listAudioFiles = async () => [], storage = globalThis.localStorage }) {
    // a key is in use when the reader's slots or sync points hold something under it, any other stored entry names it (recording details, video history, ...), or an audio file is filed under it
    const names = [];
    for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (k && !k.startsWith('audio_key_')) names.push(k); }
    const filed = new Set((await listAudioFiles()).flatMap((m) => (Array.isArray(m?.songKeys) ? m.songKeys : [])).map((k) => String(k).toLowerCase()));
    const inUse = (k) => keyHasData(k, { storage, listOwnRecords }) || filed.has(k.toLowerCase()) || names.some((n) => n.includes(k) || n.includes(enc(k)));
    const found = mistakenOwnKeys(await getAllSongs(), { hasData: inUse, storage });
    for (const { songId } of found) storage.removeItem(`audio_key_${songId}`);
    return found.length;
}
