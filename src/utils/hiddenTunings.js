// hiddenTunings.js
// The tunings a library song hides from its labels and from Browse by tunings. A display choice, so it stays on this device (never in song.json, a backup or a
// sync). Kept by the score, which a renamed or moved song keeps; a text tab (known by its name) and a book slice (the book's PDF is shared) are kept by song path.
const STORE_KEY = 'majestictab_hidden_tunings';

function read() {
    try { const v = JSON.parse(globalThis.localStorage?.getItem(STORE_KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** The keys a song's choice is kept under. `tabs` are its tab options ({ id, startPage }); a song with no tab is kept by its path. */
function keysFor(path, tabs = []) {
    if (!tabs.length) return [path];
    return tabs.map((t) => (/^[0-9a-f]{64}$/.test(t.id) && t.startPage == null ? t.id : `${path}|${t.id}`));
}

/** The hidden tuning keys of a song: those of any of its tabs. */
export function hiddenTuningsOf(path, tabs) {
    const map = read();
    return [...new Set(keysFor(path, tabs).flatMap((k) => (Array.isArray(map[k]) ? map[k] : [])))];
}

/** Hides one tuning key for the song, or shows it again. */
export function setHiddenTuning(path, tabs, tuningKey, hidden) {
    const map = read();
    for (const k of keysFor(path, tabs)) {
        const set = new Set(Array.isArray(map[k]) ? map[k] : []);
        if (hidden) set.add(tuningKey); else set.delete(tuningKey);
        if (set.size) map[k] = [...set]; else delete map[k];
    }
    try { globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(map)); } catch { /* storage unavailable */ }
}
