/**
 * Bar numbers on Guitar Pro scores: which bars carry one, and in what color. Every choice but 'file' replaces what the
 * file saved.
 */

import { getSongPref } from './viewPrefs.js';

const SHOW_KEY = 'gpBarNumbers';       // preferences of this device: never synced or backed up
const COLOR_KEY = 'gpBarNumberColor';
export const BAR_NUMBERS_EVENT = 'gp:barNumbers';

// The colors handed to AlphaTab. design.css matches these exact values to keep them apart on dark paper.
const COLORS = { red: '#C80000', gray: '#767676' };

function read(key, allowed) {
    try {
        const v = localStorage.getItem(key);
        return allowed.includes(v) ? v : allowed[0];
    } catch (_) { return allowed[0]; }
}

function write(key, value) {
    try { localStorage.setItem(key, value); } catch (_) {}
    globalThis.dispatchEvent?.(new Event(BAR_NUMBERS_EVENT));
}

export const getDefaultBarNumbers = () => read(SHOW_KEY, ['line', 'all', 'hidden', 'file']);
export const getBarNumbers = () => getSongPref('barNumbers') ?? getDefaultBarNumbers();
export const setBarNumbers = (value) => write(SHOW_KEY, value);
export const getDefaultBarNumberColor = () => read(COLOR_KEY, ['gray', 'red']);
export const getBarNumberColor = () => getSongPref('barNumberColor') ?? getDefaultBarNumberColor();
export const setBarNumberColor = (value) => write(COLOR_KEY, value);
export const barNumberColorValue = () => COLORS[getBarNumberColor()];

/** Sets both choices on a loaded AlphaTab api and its score. Call before a render. */
export function applyBarNumbers(api, score = api?.score) {
    const model = globalThis.alphaTab?.model;
    if (!api || !model) return;
    const color = model.Color.fromJson(barNumberColorValue());
    api.settings.display.resources.barNumberColor = color;
    if (!score) return;
    score._fileBarNumbers ??= score.stylesheet.barNumberDisplay; // kept so 'file' can come back without reopening
    const display = { all: 'AllBars', line: 'FirstOfSystem', hidden: 'Hide' }[getBarNumbers()];
    score.stylesheet.barNumberDisplay = display ? model.BarNumberDisplay[display] : score._fileBarNumbers;
}
