// viewPrefs.js
// The reader options that have both a global value (Settings, Reading) and a per-song value (the View menu).
// The global value of each option stays in its own module and storage key; this holds only what View changed for the
// open song, per tab, on this device (never synced or backed up). No DOM.

import { getTabStorageId } from './sessionOverrides.js';
import { getDefaultView } from './platformUtils.js';

export const VIEW_PREFS_PREFIX = 'majestic_view_prefs_';
const MIN_BARS_KEY = 'majestictab.sectionMinBars';
export const VIEW_PREFS_EVENT = 'majestictab:view-prefs-changed';

function notify() {
    try { window.dispatchEvent(new Event(VIEW_PREFS_EVENT)); } catch { /* no DOM in tests */ }
}

let songKey = null;
let songType = null; // 'gp' | 'pdf' | 'txt'
let values = {};

/** Call when a file opens, before it is drawn. */
export function openViewSong(file) {
    const id = getTabStorageId(file);
    songKey = id ? VIEW_PREFS_PREFIX + String(id).toLowerCase().replace(/[^a-z0-9_-]/g, '_') : null;
    const ext = String(file?.name || '').split('.').pop().toLowerCase();
    songType = ext === 'pdf' || ext === 'txt' ? ext : 'gp';
    values = {};
    try { values = JSON.parse(localStorage.getItem(songKey)) || {}; } catch { /* nothing stored, or storage blocked */ }
    notify();
}

export const getViewSongType = () => songType;

/** The open song's own value, or undefined when it follows Settings. */
export const getSongPref = (name) => values[name];

/** What View chose. Choosing the Settings value again is the same as no choice, so the song follows Settings again. */
export function setSongPref(name, value, globalValue) {
    if (!songKey) return;
    if (value === globalValue) delete values[name];
    else values[name] = value;
    try {
        if (Object.keys(values).length) localStorage.setItem(songKey, JSON.stringify(values));
        else localStorage.removeItem(songKey);
    } catch { /* preference is optional */ }
    notify();
}

export function getDefaultLayout(type = songType) {
    return localStorage.getItem(`${type}DefaultView`) || getDefaultView(type);
}

/** 'page', 'continuous' or 'horizontal' for the open song. */
export const getLayout = () => getSongPref('layout') ?? getDefaultLayout();
export const setSongLayout = (mode) => setSongPref('layout', mode, getDefaultLayout());

export function getDefaultMinSectionBars() {
    try {
        const n = parseInt(localStorage.getItem(MIN_BARS_KEY), 10);
        return [1, 2, 4, 8].includes(n) ? n : 4;
    } catch { return 4; }
}
export const setDefaultMinSectionBars = (n) => { try { localStorage.setItem(MIN_BARS_KEY, String(n)); } catch { /* optional */ } };
export const getMinSectionBars = () => getSongPref('minBars') ?? getDefaultMinSectionBars();

export function getDefaultPageAdvance() {
    const saved = localStorage.getItem('pageAdvancePages');
    if (saved) return saved;
    return localStorage.getItem('advanceOnePage') === 'true' ? '1' : '2'; // the key's earlier name
}
export const setDefaultPageAdvance = (value) => localStorage.setItem('pageAdvancePages', value);
