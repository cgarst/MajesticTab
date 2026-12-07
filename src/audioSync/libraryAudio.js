// libraryAudio.js
// Which of a song's audio is its Original, Backing or Solo. A song's audio is filed under its song key, the "Artist - Title" the
// reader works out from the open tab's score. Plain localStorage entries, no DOM.

import { slotFileKey, slotSourceKey } from './slotKeys.js';
import { ownSongKey } from '../songKey.js';
import { isPathKey, keyStorage } from '../folderLibraryPlayer.js';
import { soloStemLead } from './stemSet.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { SLOTS } from './slots.js';

const REGISTRY = (songId) => `audio_lib_${songId}`;
const SONG_KEYS = (songId) => `yt_song_keys_${songId}`;

/** The storage keys that say which file is a song's Original, Backing or Solo, and its source: backed up with the video choices. */
export const isAudioChoiceKey = (key) => typeof key === 'string'
    && (key.startsWith('audio_file_') || key.startsWith('real_audio_source_') || key.startsWith('real_audio_last_slot_') || key.startsWith('audio_lib_') || key.startsWith('audio_key_'));

const BACKING_NAME = /backing[\s_.-]*tracks?|no[\s_.-]*guitars?/i;
const SOLO_NAME = /isolated[\s_.-]*(guitars?|bass)|(guitars?|bass)[\s_.-]*only/i;
/** The part a file's name says it is: "backing track" or "no guitar" is Backing, "guitar only" or "isolated guitar" is Solo, anything else Original. */
export const slotOfFileName = (name) => (BACKING_NAME.test(name || '') ? 'backing' : SOLO_NAME.test(name || '') ? 'solo' : 'original');

const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* optional */ } };

/** The song key the library's own names give: how the reader keys a tab with no score title of its own. */
export const libraryAudioKey = (song) => (song?.id && ownSongKey(song.id)) || [song?.artist, song?.title].filter(Boolean).join(' - ');

/** [{ audioId, slot }] attached to a library song by the bulk import. */
export function readLibraryAudio(songId) {
    try {
        const list = JSON.parse(read(REGISTRY(songId)) || '[]');
        return Array.isArray(list) ? list.filter((e) => e && e.audioId && SLOTS.includes(e.slot)) : [];
    } catch { return []; }
}

/** The player removed a file: forget it in every library song's attachments, or opening the song would link it again. */
export function detachLibraryAudio(audioId) {
    try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (!key || !key.startsWith('audio_lib_')) continue;
            const list = JSON.parse(localStorage.getItem(key) || '[]');
            if (!Array.isArray(list) || !list.some((e) => e?.audioId === audioId)) continue;
            const kept = list.filter((e) => e?.audioId !== audioId);
            if (kept.length) localStorage.setItem(key, JSON.stringify(kept)); else localStorage.removeItem(key);
        }
    } catch { /* optional */ }
}

/** Every song key this library song's audio may sit under: its own names and the keys its tabs have been opened under. */
export function songAudioKeys(song) {
    const keys = new Set([libraryAudioKey(song)].filter(Boolean));
    try {
        for (const e of JSON.parse(read(SONG_KEYS(song.id)) || '[]')) {
            const k = typeof e === 'string' ? e : e?.key;
            if (k) keys.add(k);
        }
    } catch { /* none remembered */ }
    return [...keys];
}

/**
 * The song keys that library songs other than `songId` remember (lowercase). A key more than one song remembers does not name
 * one song's audio: a pack built from it would take in every other song's files too.
 */
export function keysOfOtherSongs(songId, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
    const out = new Set();
    if (!storage) return out;
    const prefix = SONG_KEYS('');
    try {
        for (let i = 0; i < storage.length; i++) {
            const name = storage.key(i);
            if (!name || !name.startsWith(prefix) || name === SONG_KEYS(songId)) continue;
            const list = JSON.parse(storage.getItem(name) || '[]');
            if (!Array.isArray(list)) continue;
            for (const e of list) {
                const k = typeof e === 'string' ? e : e?.key;
                if (k) out.add(String(k).toLowerCase());
            }
        }
    } catch { /* what could not be read is not counted */ }
    return out;
}

/**
 * Does a stored file belong to other songs only? True when the file is linked to song keys and none of them is one of this
 * song's own keys (`ownKeys`, lowercase, raw and encoded). A file linked to no key is kept. This holds whichever way the file
 * reached the song: a slot pointer, an attachment by id, or a key lookup.
 */
export function isForeignAudio(meta, ownKeys) {
    const keys = (meta?.songKeys || []).map((k) => String(k).toLowerCase());
    return keys.length > 0 && !keys.some((k) => ownKeys.has(k));
}

/** Is a local audio file the song's file for this slot (attached, and the slot's source not set to a video or the file's own audio)? */
export function songHasLocalSlot(songKey, slot) {
    if (!songKey) return false;
    const source = read(slotSourceKey(songKey, slot));
    if (source === 'youtube' || source === 'embedded') return false;
    if (keyStorage.getItem(slotFileKey(songKey, slot))) return true;
    return slot === 'original' && Boolean(read(`audio_file_last_${encodeURIComponent(String(songKey).toLowerCase())}`));
}

/** Is a local audio file the song's Original? */
export const songHasLocalOriginal = (songKey) => songHasLocalSlot(songKey, 'original');

/** Is there a local audio file in any slot? */
export const songHasLocalAudio = (songKey) => SLOTS.some((slot) => songHasLocalSlot(songKey, slot));

const LAST_SLOT_KEY = (songKey) => `real_audio_last_slot_${encodeURIComponent(String(songKey).toLowerCase())}`;

/** Remembers which slot the player last used for this song. */
export function rememberLastSlot(songKey, slot) {
    if (songKey && SLOTS.includes(slot)) write(LAST_SLOT_KEY(songKey), slot);
}

// The part a song opens on until one is chosen for it (Settings, Defaults). A device preference: not synced or backed up.
const DEFAULT_PART_KEY = 'defaultPart';
export const getDefaultPart = () => { const v = read(DEFAULT_PART_KEY); return SLOTS.includes(v) ? v : 'original'; };
export const setDefaultPart = (part) => { if (SLOTS.includes(part)) write(DEFAULT_PART_KEY, part); };

let hasEmbedded = () => false;
/** The player says whether the open file carries its own audio, which is an Original with nothing stored for it. */
export function setEmbeddedAudioCheck(check) { hasEmbedded = check; }

/** Has the song anything to play in this part: a file, a video, the file's own audio, or a stem set that can leave the guitar out or play it alone? */
function slotHasSound(songKey, slot) {
    if (songHasLocalSlot(songKey, slot) || (slot === 'original' && hasEmbedded())) return true;
    const enc = encodeURIComponent(String(songKey).toLowerCase());
    try { if (keyStorage.getItem(`yt_track_${enc}_${slot}`)) return true; } catch { /* optional */ }
    return slot !== 'original' && Boolean(soloStemLead(songKey, getInstrumentMode()));
}

/**
 * The slot a song opens on: the one last used for it, else the default part, else the first of Original, Backing and Solo.
 * Only a slot with something to play is taken; a song with nothing in any keeps the one last used, or Original.
 */
export function preferredSlot(songKey) {
    if (!songKey) return 'original';
    const last = read(LAST_SLOT_KEY(songKey));
    const used = SLOTS.includes(last) ? last : null;
    return [used, getDefaultPart(), ...SLOTS].find((s) => s && slotHasSound(songKey, s)) || used || 'original';
}

/**
 * Files linked to the song that no slot uses (a restore from a backup that did not save slots, or a file added some other way):
 * a slot with no file and no source chosen takes the first file whose name fits it (slotOfFileName). A slot the player set up, or set to a video, is left alone.
 * Returns true when a slot was filled.
 */
export function adoptUnassignedAudio(songKey, files) {
    if (!songKey || !files?.length) return false;
    if (isPathKey(songKey)) return false;   // folder library: the song's own `selected` decides the slots, nothing is filled in on open
    const enc = encodeURIComponent(String(songKey).toLowerCase());
    const used = new Set(SLOTS.map((slot) => read(slotFileKey(songKey, slot))).filter(Boolean));
    let changed = false;
    for (const slot of SLOTS) {
        if (read(slotFileKey(songKey, slot)) || read(slotSourceKey(songKey, slot))) continue;
        if (slot === 'original' && read(`audio_file_last_${enc}`)) continue;
        const file = files.find((f) => !used.has(f.id) && slotOfFileName(f.name) === slot);
        if (!file) continue;
        write(slotFileKey(songKey, slot), file.id);
        if (slot === 'original') write(`audio_file_last_${enc}`, file.id);
        write(slotSourceKey(songKey, slot), 'local');
        used.add(file.id);
        changed = true;
    }
    return changed;
}
