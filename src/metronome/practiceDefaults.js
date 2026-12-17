// practiceDefaults.js
// Device-only defaults for Metronome and Count-in when a song opens, plus pure helpers for the 3-way Count-in mode.

export const DEFAULT_METRONOME_KEY = 'majestic_default_metronome';
export const DEFAULT_COUNT_IN_KEY = 'majestic_default_count_in';

export const METRONOME_DEFAULTS = ['off', 'on', 'drums'];
export const COUNT_IN_MODES = ['off', 'on', 'beginning'];

export function normalizeMetronomeDefault(value) {
    return METRONOME_DEFAULTS.includes(value) ? value : 'off';
}

export function normalizeCountInMode(value) {
    if (value === true) return 'on';
    if (value === false || value === null || value === undefined) return 'off';
    return COUNT_IN_MODES.includes(value) ? value : 'off';
}

export function nextCountInMode(current) {
    const idx = COUNT_IN_MODES.indexOf(normalizeCountInMode(current));
    return COUNT_IN_MODES[(idx + 1) % COUNT_IN_MODES.length];
}

export function shouldCountInForBar(mode, isBarOne) {
    const normalized = normalizeCountInMode(mode);
    if (normalized === 'off') return false;
    if (normalized === 'on') return true;
    return Boolean(isBarOne);
}

export function getDefaultMetronome() {
    try {
        return normalizeMetronomeDefault(localStorage.getItem(DEFAULT_METRONOME_KEY));
    } catch (_) {
        return 'off';
    }
}

export function setDefaultMetronome(value) {
    const normalized = normalizeMetronomeDefault(value);
    try {
        localStorage.setItem(DEFAULT_METRONOME_KEY, normalized);
    } catch (_) {}
    return normalized;
}

export function getDefaultCountIn() {
    try {
        return normalizeCountInMode(localStorage.getItem(DEFAULT_COUNT_IN_KEY));
    } catch (_) {
        return 'off';
    }
}

export function setDefaultCountIn(value) {
    const normalized = normalizeCountInMode(value);
    try {
        localStorage.setItem(DEFAULT_COUNT_IN_KEY, normalized);
    } catch (_) {}
    return normalized;
}

/** The default a song opens with: "Without drums" means off where there are no drum notes to click around. */
export function metronomeDefaultFor(hasDrums, value = getDefaultMetronome()) {
    const def = normalizeMetronomeDefault(value);
    return def === 'drums' && !hasDrums ? 'off' : def;
}

/**
 * Whether the current metronome state differs from the device's global default.
 * When "Without drums" is the default but the current song has no drum track, "Off" is the aligned fallback.
 */
export function isMetronomeNonGlobal({ enabled, withoutDrums, hasDrums, defaultMetronome = getDefaultMetronome() }) {
    const effectiveDefault = metronomeDefaultFor(hasDrums, defaultMetronome);
    const current = !enabled ? 'off' : (withoutDrums && hasDrums ? 'drums' : 'on');
    return current !== effectiveDefault;
}
