// recordSync.js
// The settings that sync (everything else stays on the device) and the merge of the search provider list.

export const TAB_SOURCES_KEY = 'majestictab_tab_sources';
export const TAB_SOURCES_DELETED_KEY = 'majestictab_tab_sources_deleted';
/** Sent on `window` when this device's search provider list is saved (webSearch.saveSources), so the library folder's copy follows (folderLibraryProviders.js). */
export const SOURCES_SAVED_EVENT = 'majestictab:tab-sources-saved';

/**
 * The only settings a sync moves between devices (AGENTS.md, "Settings: persist on the device, do not sync"): pins, the search
 * provider list, and the per-song media choices and sync points the pack format carries. Every other preference stays on the
 * device; a local backup still holds all of them.
 */
export const SYNCED_SETTING_KEYS = new Set([
    'majestictab_pinned_artists', 'majestictab_classtab_pins',
    TAB_SOURCES_KEY, TAB_SOURCES_DELETED_KEY,
    'ytCache', 'audioSync'
]);
export const isSyncedSetting = (key) => SYNCED_SETTING_KEYS.has(key);
/** `settings` without the keys a sync must not carry. */
export const syncedSettings = (settings) => Object.fromEntries(Object.entries(settings || {}).filter(([k]) => isSyncedSetting(k)));

export function readSourceList(value) {
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { return []; }
    }
    return Array.isArray(value) ? value.filter(s => s && s.id) : [];
}

export function readTombstones(value) {
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { return {}; }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Moves the default search provider to the front of the list: the default is the first entry, and which entry that is syncs as
 * `defaultAt`, the time it was picked (the newest pick wins). A list with no pick keeps its order.
 */
export function defaultFirst(sources) {
    let best = 0;
    for (let i = 1; i < sources.length; i++) if ((Number(sources[i].defaultAt) || 0) > (Number(sources[best].defaultAt) || 0)) best = i;
    if (best > 0) sources.unshift(...sources.splice(best, 1));
    return sources;
}

/**
 * Merge two tab-source lists by id: newer updatedAt wins, and a deletion tombstone wins over older edits. `defaultAt` and `audioDefaultAt` (the
 * default for audio searches, picked apart from the default for tabs) are merged on their own, so picking the default on one device and editing that provider on another keeps both.
 */
export function mergeSourceLists(mine, theirs, mineTombs, theirTombs) {
    const tombs = { ...theirTombs };
    for (const [id, at] of Object.entries(mineTombs)) tombs[id] = Math.max(Number(tombs[id]) || 0, Number(at) || 0);
    const theirById = new Map(theirs.map(x => [x.id, x]));
    const mineIds = new Set(mine.map(x => x.id));
    const sources = [];
    for (const x of [...mine, ...theirs.filter(t => !mineIds.has(t.id))]) {
        const other = theirById.get(x.id);
        const pick = other && mineIds.has(x.id) && (other.updatedAt || 0) > (x.updatedAt || 0) ? other : x;
        if (!pick.isSeed && (Number(tombs[pick.id]) || 0) > (pick.updatedAt || 0)) continue;
        const { defaultAt, audioDefaultAt, ...entry } = pick;
        const pickedAt = Math.max(Number(defaultAt) || 0, Number(x.defaultAt) || 0, Number(other?.defaultAt) || 0);
        const audioPickedAt = Math.max(Number(audioDefaultAt) || 0, Number(x.audioDefaultAt) || 0, Number(other?.audioDefaultAt) || 0);
        if (pickedAt) entry.defaultAt = pickedAt;
        if (audioPickedAt) entry.audioDefaultAt = audioPickedAt;
        sources.push(entry);
    }
    return { sources, tombs };
}
