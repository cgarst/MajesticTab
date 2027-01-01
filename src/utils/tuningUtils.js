// tuningUtils.js
// Helpers for parsing, formatting, and detecting guitar tunings & string counts from score data and binary files.
import { readScore } from './sharedScore.js';
import { getTabStorageId } from './sessionOverrides.js';

export const KNOWN_TUNINGS = [
    { name: 'Standard (E A D G B E)', shortName: 'E Standard', midi: [64, 59, 55, 50, 45, 40], strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'E2'] },
    { name: 'Drop D (D A D G B E)', shortName: 'Drop D', midi: [64, 59, 55, 50, 45, 38], strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'D2'] },
    { name: 'Eb Standard (Eb Ab Db Gb Bb Eb)', shortName: 'Eb Standard', midi: [63, 58, 54, 49, 44, 39], strings: ['Eb4', 'Bb3', 'Gb3', 'Db3', 'Ab2', 'Eb2'] },
    { name: 'Drop Db (Db Ab Db Gb Bb Eb)', shortName: 'Drop Db', midi: [63, 58, 54, 49, 44, 37], strings: ['Eb4', 'Bb3', 'Gb3', 'Db3', 'Ab2', 'Db2'] },
    { name: 'D Standard (D G C F A D)', shortName: 'D Standard', midi: [62, 57, 53, 48, 43, 38], strings: ['D4', 'A3', 'F3', 'C3', 'G2', 'D2'] },
    { name: 'Drop C (C G C F A D)', shortName: 'Drop C', midi: [62, 57, 53, 48, 43, 36], strings: ['D4', 'A3', 'F3', 'C3', 'G2', 'C2'] },
    { name: 'C# Standard (C# F# B E G# C#)', shortName: 'C# Standard', midi: [61, 56, 52, 47, 42, 37], strings: ['C#4', 'G#3', 'E3', 'B2', 'F#2', 'C#2'] },
    { name: 'Drop B (B F# B E G# C#)', shortName: 'Drop B', midi: [61, 56, 52, 47, 42, 35], strings: ['C#4', 'G#3', 'E3', 'B2', 'F#2', 'B1'] },
    { name: 'C Standard (C F Bb Eb G C)', shortName: 'C Standard', midi: [60, 55, 51, 46, 41, 36], strings: ['C4', 'G3', 'Eb3', 'Bb2', 'F2', 'C2'] },
    { name: 'Drop A# (A# F A# D# G C)', shortName: 'Drop A#', midi: [60, 55, 51, 46, 41, 34], strings: ['C4', 'G3', 'Eb3', 'Bb2', 'F2', 'Bb1'] },
    { name: 'B Standard (B E A D F# B)', shortName: 'B Standard', midi: [59, 54, 50, 45, 40, 35], strings: ['B3', 'F#3', 'D3', 'A2', 'E2', 'B1'] },
    { name: 'Drop A (A E A D F# B)', shortName: 'Drop A', midi: [59, 54, 50, 45, 40, 33], strings: ['B3', 'F#3', 'D3', 'A2', 'E2', 'A1'] },
    { name: 'Open D (D A D F# A D)', shortName: 'Open D', midi: [62, 57, 54, 50, 45, 38], strings: ['D4', 'A3', 'F#3', 'D3', 'A2', 'D2'] },
    { name: 'Open G (D G D G B D)', shortName: 'Open G', midi: [62, 59, 55, 50, 43, 38], strings: ['D4', 'B3', 'G3', 'D3', 'G2', 'D2'] },
    { name: 'Open E (E B E G# B E)', shortName: 'Open E', midi: [64, 59, 56, 52, 47, 40], strings: ['E4', 'B3', 'G#3', 'E3', 'B2', 'E2'] },
    { name: 'Open A (E A E A C# E)', shortName: 'Open A', midi: [64, 61, 57, 52, 45, 40], strings: ['E4', 'C#4', 'A3', 'E3', 'A2', 'E2'] },
    { name: 'DADGAD (D A D G A D)', shortName: 'DADGAD', midi: [62, 57, 55, 50, 45, 38], strings: ['D4', 'A3', 'G3', 'D3', 'A2', 'D2'] },
    { name: 'DADFAD (D A D F A D)', shortName: 'DADFAD', midi: [62, 57, 53, 50, 45, 38], strings: ['D4', 'A3', 'F3', 'D3', 'A2', 'D2'] },
    { name: 'DADFAE (D A D F A E)', shortName: 'DADFAE', midi: [64, 57, 53, 50, 45, 38], strings: ['E4', 'A3', 'F3', 'D3', 'A2', 'D2'] },
    // 7-String
    { name: '7-String Standard (B E A D G B E)', shortName: '7-String Standard', midi: [64, 59, 55, 50, 45, 40, 35], strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'E2', 'B1'] },
    { name: '7-String Drop A (A E A D G B E)', shortName: '7-String Drop A', midi: [64, 59, 55, 50, 45, 40, 33], strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'E2', 'A1'] },
    { name: '7-String Drop G (G D G C F A D)', shortName: '7-String Drop G', midi: [62, 57, 53, 48, 43, 38, 31], strings: ['D4', 'A3', 'F3', 'C3', 'G2', 'D2', 'G1'] },
    { name: '7-String Drop E (E B E A D G B)', shortName: '7-String Drop E', midi: [59, 55, 50, 45, 40, 35, 28], strings: ['B3', 'G3', 'D3', 'A2', 'E2', 'B1', 'E1'] },
    { name: '7-String Half-Step Down (Bb Eb Ab Db Gb Bb Eb)', shortName: '7-String Eb', midi: [63, 58, 54, 49, 44, 39, 34], strings: ['Eb4', 'Bb3', 'Gb3', 'Db3', 'Ab2', 'Eb2', 'Bb1'] },
    // 8-String
    { name: '8-String Standard (F# B E A D G B E)', shortName: '8-String Standard', midi: [64, 59, 55, 50, 45, 40, 35, 30], strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'E2', 'B1', 'F#1'] },
    { name: '8-String Drop E (E B E A D G B E)', shortName: '8-String Drop E', midi: [64, 59, 55, 50, 45, 40, 35, 28], strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'E2', 'B1', 'E1'] },
    { name: '8-String Half-Step Down (F Bb Eb Ab Db Gb Bb Eb)', shortName: '8-String F', midi: [63, 58, 54, 49, 44, 39, 34, 29], strings: ['Eb4', 'Bb3', 'Gb3', 'Db3', 'Ab2', 'Eb2', 'Bb1', 'F1'] },
    // Bass (4-string)
    { name: 'Bass Standard (E A D G)', shortName: 'Bass Standard', midi: [43, 38, 33, 28], strings: ['G2', 'D2', 'A1', 'E1'] },
    { name: 'Bass Drop D (D A D G)', shortName: 'Bass Drop D', midi: [43, 38, 33, 26], strings: ['G2', 'D2', 'A1', 'D1'] },
    { name: 'Bass Eb Standard (Eb Ab Db Gb)', shortName: 'Bass Eb', midi: [42, 37, 32, 27], strings: ['Gb2', 'Db2', 'Ab1', 'Eb1'] },
    { name: 'Bass D Standard (D G C F)', shortName: 'Bass D Standard', midi: [41, 36, 31, 26], strings: ['F2', 'C2', 'G1', 'D1'] },
    // Bass (5-string)
    { name: '5-String Bass (B E A D G)', shortName: '5-String Bass', midi: [43, 38, 33, 28, 23], strings: ['G2', 'D2', 'A1', 'E1', 'B0'] },
    { name: '5-String Bass Drop A (A E A D G)', shortName: '5-String Bass Drop A', midi: [43, 38, 33, 28, 21], strings: ['G2', 'D2', 'A1', 'E1', 'A-1'] },
    // Bass (6-string)
    { name: '6-String Bass (B E A D G C)', shortName: '6-String Bass', midi: [48, 43, 38, 33, 28, 23], strings: ['C3', 'G2', 'D2', 'A1', 'E1', 'B0'] },
];

// Note-string tunings that have a name but are not offered for adapting a Guitar Pro tab (key is the notes, low to high)
const NAMED_NOTE_TUNINGS = { 'EADF#BE': 'Lute tuning' };
export const CUSTOM_TUNINGS_STORAGE_KEY = 'majestictab_custom_tuning_names';
export const INSTRUMENT_MODE_STORAGE_KEY = 'majestictab_instrument_mode';

export function getDefaultInstrumentMode() {
    try {
        if (typeof localStorage === 'undefined') return 'guitar';
        const mode = localStorage.getItem('instrumentMode') || localStorage.getItem(INSTRUMENT_MODE_STORAGE_KEY);
        return mode === 'bass' ? 'bass' : 'guitar';
    } catch {
        return 'guitar';
    }
}

export function getTabInstrumentModePreference(file) {
    if (!file) return null;
    if (file.preferredInstrumentMode) return file.preferredInstrumentMode;
    const key = `gp_tab_instrument_mode_${String(getTabStorageId(file)).toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`;
    try { return localStorage.getItem(key); } catch { return null; }
}

export function setTabInstrumentModePreference(file, mode) {
    if (!file) return;
    file.preferredInstrumentMode = mode;
    const key = `gp_tab_instrument_mode_${String(getTabStorageId(file)).toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`;
    try {
        if (mode) localStorage.setItem(key, mode);
        else localStorage.removeItem(key);
    } catch {}
}

export function getInstrumentMode() {
    try {
        const file = typeof window !== 'undefined' ? window.gpState?.currentFile : null;
        if (file) {
            const saved = getTabInstrumentModePreference(file);
            if (saved === 'bass' || saved === 'guitar') return saved;
        }
        return getDefaultInstrumentMode();
    } catch {
        return 'guitar';
    }
}

export function setInstrumentMode(mode) {
    const safeMode = mode === 'bass' ? 'bass' : 'guitar';
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('instrumentMode', safeMode);
            localStorage.setItem(INSTRUMENT_MODE_STORAGE_KEY, safeMode);
        }
    } catch (e) {
        console.warn('Could not save instrument mode:', e);
    }
    return safeMode;
}

export function isBassTuning(tuningInput) {
    if (!tuningInput) return false;
    const str = typeof tuningInput === 'string' ? tuningInput.trim() : '';
    if (str && /\bbass\b/i.test(str)) return true;

    const info = (typeof tuningInput === 'object' && tuningInput !== null && tuningInput.key)
        ? tuningInput
        : getTuningInfo(tuningInput);

    if (!info) {
        return /\bbass\b/i.test(str);
    }

    if (/\bbass\b/i.test(info.displayName || '') ||
        /\bbass\b/i.test(info.defaultName || '') ||
        /\bbass\b/i.test(info.notes || '')) {
        return true;
    }
    if (info.key && (info.key.toLowerCase().includes('bass') || info.key === 'EADG' || info.key === 'DADG' || info.key === 'BEADG' || info.key === 'BEADGC' || info.key === 'AEADG' || info.key === 'EbAbDbGb' || info.key === 'DGCF')) {
        return true;
    }
    return false;
}

export function isGuitarTuning(tuningInput) {
    return !isBassTuning(tuningInput);
}

export function isTuningMatchingInstrument(tuningInput, instrumentMode = getInstrumentMode()) {
    return instrumentMode === 'bass' ? isBassTuning(tuningInput) : isGuitarTuning(tuningInput);
}

export function getCustomTuningNames() {
    try {
        if (typeof localStorage === 'undefined') return {};
        const raw = localStorage.getItem(CUSTOM_TUNINGS_STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

export function getCustomTuningName(tuningKey) {
    if (!tuningKey) return null;
    const names = getCustomTuningNames();
    return names[tuningKey] || null;
}

export function setCustomTuningName(tuningKey, name) {
    if (!tuningKey || typeof localStorage === 'undefined') return;
    const names = getCustomTuningNames();
    if (name && name.trim()) {
        names[tuningKey] = name.trim();
    } else {
        delete names[tuningKey];
    }
    try {
        localStorage.setItem(CUSTOM_TUNINGS_STORAGE_KEY, JSON.stringify(names));
    } catch (e) {
        console.warn('Could not save custom tuning name:', e);
    }
}

// ---- Per-song hidden tunings ------------------------------------------------------------------------------------------
// A song can hide a tuning from labels and from Browse by tunings (a track that is not really a guitar can report a
// strange 10-string tuning). The song keeps the detected tuning in `song.tunings`; `song.hiddenTunings` is only a
// filter on top, so a rescan that re-detects the tuning does not bring it back into view.

/** The stable key of a tuning name or note string (the same key Browse by tunings groups by), or null. */
export function tuningKeyOf(tuning) {
    return getTuningInfo(tuning)?.key || null;
}

export function getHiddenTuningKeys(song) {
    return new Set((Array.isArray(song?.hiddenTunings) ? song.hiddenTunings : []).filter((k) => typeof k === 'string' && k));
}

export function isTuningHiddenForSong(song, tuning) {
    const hidden = getHiddenTuningKeys(song);
    if (hidden.size === 0) return false;
    const key = tuningKeyOf(tuning);
    return Boolean(key) && hidden.has(key);
}

/** The song's tunings (or `list`) with the ones this song hides taken out. */
export function visibleTuningsForSong(song, list = song?.tunings) {
    const tunings = Array.isArray(list) ? list : [];
    if (getHiddenTuningKeys(song).size === 0) return tunings;
    return tunings.filter((t) => !isTuningHiddenForSong(song, t));
}

// The tuning keys the open song hides, kept here so the reader (the fretboard's tuning badge) can read them without
// asking the library. The Song menu's Tuning row sets it whenever a song opens or the choice changes.
let currentHiddenTunings = new Set();

export function getCurrentHiddenTunings() {
    return currentHiddenTunings;
}

export function setCurrentHiddenTunings(keys) {
    const next = new Set(keys || []);
    const same = next.size === currentHiddenTunings.size && [...next].every((k) => currentHiddenTunings.has(k));
    currentHiddenTunings = next;
    if (!same && typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('tunings:hidden-changed'));
}

/** A tuning name with the name the user may have given it, or '' when this song hides it. */
export function visibleTuningLabel(song, tuning) {
    if (!tuning || isTuningHiddenForSong(song, tuning)) return '';
    return getTuningInfo(tuning)?.displayName || tuning;
}

function noteToPitchClass(noteStr) {
    const clean = (noteStr || '').replace(/[^a-zA-Z#b]/g, '').toUpperCase();
    const map = {
        'C': 0, 'B#': 0,
        'C#': 1, 'DB': 1,
        'D': 2,
        'D#': 3, 'EB': 3,
        'E': 4, 'FB': 4,
        'F': 5, 'E#': 5,
        'F#': 6, 'GB': 6,
        'G': 7,
        'G#': 8, 'AB': 8,
        'A': 9,
        'A#': 10, 'BB': 10,
        'B': 11, 'CB': 11
    };
    return map[clean] ?? null;
}

function arePitchClassesEqual(arr1, arr2) {
    if (!arr1 || !arr2 || arr1.length !== arr2.length) return false;
    for (let i = 0; i < arr1.length; i++) {
        const p1 = noteToPitchClass(arr1[i]);
        const p2 = noteToPitchClass(arr2[i]);
        if (p1 === null || p2 === null || p1 !== p2) return false;
    }
    return true;
}

// Note names in a search query as pitch classes, or [] when the text is not only notes ("DADGAD", "D A D G A D", "Bb Eb").
// A compact "b" is ambiguous (flat or the note B), so every reading is returned.
function queryNoteReadings(text) {
    const q = text.replace(/♯/g, '#').replace(/♭/g, 'b').replace(/[\s,-]+/g, ' ').trim();
    if (!q || /[^a-gA-G#b ]/.test(q)) return [];
    const readings = [];
    const walk = (words, wi, acc) => {
        if (wi === words.length) { readings.push(acc); return; }
        const word = words[wi];
        const eat = (i, cur) => {
            if (i === word.length) { walk(words, wi + 1, cur); return; }
            const ch = word[i];
            const pc = /[A-Ga-g]/.test(ch) ? noteToPitchClass(ch.toUpperCase()) : null;
            if (pc === null) return;
            eat(i + 1, [...cur, pc]);
            const nx = word[i + 1];
            if (nx === '#' || nx === 'b') {
                const pc2 = noteToPitchClass(ch.toUpperCase() + nx);
                if (pc2 !== null) eat(i + 2, [...cur, pc2]);
            }
        };
        eat(0, acc);
    };
    walk(q.split(' '), 0, []);
    return readings;
}

/**
 * Whether a tuning group ({ name, defaultName, notes, key }) answers a search query: by name ("Drop D", "open g"),
 * or by notes with or without spaces ("D A D G A D", "DADGAD", "C# F# B E G# C#"), enharmonics included.
 * A note query needs three notes and matches a run of the tuning's strings, so "DADG" finds Drop D too.
 */
export function tuningMatchesQuery(group, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!group || !q) return false;
    if ([group.name, group.defaultName].some(n => n && String(n).toLowerCase().includes(q))) return true;
    const tuningPcs = String(group.notes || group.key || '').match(/[A-G](?:#|b)?/g)?.map(noteToPitchClass);
    if (!tuningPcs || tuningPcs.some(p => p === null)) return false;
    return queryNoteReadings(String(query).trim()).some(r => {
        if (r.length < 3 || r.length > tuningPcs.length) return false;
        for (let i = 0; i + r.length <= tuningPcs.length; i++) {
            if (r.every((p, j) => p === tuningPcs[i + j])) return true;
        }
        return false;
    });
}

/**
 * Returns structured tuning metadata: canonical key (e.g. EADGBE), notes (e.g. E A D G B E),
 * default name, display name (with user override), and string count.
 */
export function getTuningInfo(tuningInput) {
    if (!tuningInput || typeof tuningInput !== 'string') return null;
    const trimmed = tuningInput.trim();
    if (!trimmed || trimmed === 'Untuned / Other' || trimmed.toLowerCase() === 'untuned' || trimmed.toLowerCase() === 'other') return null;

    // 1. Direct match on KNOWN_TUNINGS by name, shortName, key, notes, etc.
    for (const known of KNOWN_TUNINGS) {
        const noteArr = [...known.strings].reverse().map(s => s.replace(/[^a-zA-Z#b]/g, ''));
        const key = noteArr.join('');
        const notes = noteArr.join(' ');
        const nameBeforeParen = known.name.split('(')[0].trim();
        const notesInsideParen = known.name.match(/\(([^)]+)\)/)?.[1]?.trim() || '';
        const defaultName = known.shortName === 'E Standard' ? 'Standard' : (known.shortName || nameBeforeParen);

        if (
            trimmed.toLowerCase() === key.toLowerCase() ||
            trimmed.toLowerCase() === notes.toLowerCase() ||
            trimmed.toLowerCase() === known.name.toLowerCase() ||
            trimmed.toLowerCase() === (known.shortName || '').toLowerCase() ||
            trimmed.toLowerCase() === defaultName.toLowerCase() ||
            trimmed.toLowerCase() === nameBeforeParen.toLowerCase() ||
            (notesInsideParen && trimmed.toLowerCase() === notesInsideParen.toLowerCase()) ||
            (known.shortName === 'E Standard' && trimmed.toLowerCase() === 'standard')
        ) {
            const customName = getCustomTuningName(key);
            return {
                key,
                notes,
                defaultName,
                displayName: customName || defaultName || notes,
                stringCount: known.strings.length,
                midi: known.midi,
                strings: known.strings
            };
        }
    }

    // 2. Check if string contains parentheses with notes, e.g. "Custom (D A D G B E)" or is note string
    let noteSource = trimmed;
    const parenMatch = trimmed.match(/\(([^)]+)\)/);
    if (parenMatch) {
        noteSource = parenMatch[1];
    }

    // Extract note tokens (A-G with optional sharp/flat)
    let noteTokens = [];
    if (/\s+/.test(noteSource.trim())) {
        const tokens = noteSource.trim().split(/\s+/);
        noteTokens = tokens.map(t => {
            const m = t.match(/^[A-G](?:#+|b+|♭)?/i);
            return m ? m[0] : null;
        }).filter(Boolean);
    } else {
        const matches = noteSource.match(/[A-G](?:#+|b+|♭)?/g);
        noteTokens = matches || [];
    }

    if (noteTokens.length >= 3) {
        const noteArr = noteTokens.map(n => {
            const clean = n.replace(/[^a-zA-Z#b♭]/g, '');
            if (clean.length === 1) return clean.toUpperCase();
            return clean.charAt(0).toUpperCase() + clean.slice(1);
        });
        const key = noteArr.join('');
        const notes = noteArr.join(' ');

        // Check if this matches a known tuning by pitch classes (handles enharmonics)
        for (const known of KNOWN_TUNINGS) {
            const kArr = [...known.strings].reverse().map(s => s.replace(/[^a-zA-Z#b]/g, ''));
            if (arePitchClassesEqual(noteArr, kArr)) {
                const kKey = kArr.join('');
                const kNotes = kArr.join(' ');
                const defaultName = known.shortName === 'E Standard' ? 'Standard' : (known.shortName || known.name.split('(')[0].trim());
                const customName = getCustomTuningName(kKey) || getCustomTuningName(key);
                return {
                    key: kKey,
                    notes: kNotes,
                    defaultName,
                    displayName: customName || defaultName || kNotes,
                    stringCount: known.strings.length,
                    midi: known.midi,
                    strings: known.strings
                };
            }
        }

        const customName = getCustomTuningName(key);
        const inferredName = NAMED_NOTE_TUNINGS[key] || (noteArr.length === 4 ? `Bass (${notes})` : (noteArr.length > 6 ? `${noteArr.length}-String (${notes})` : notes));
        return {
            key,
            notes,
            defaultName: inferredName,
            displayName: customName || inferredName,
            stringCount: noteArr.length
        };
    }

    // 3. Fallback: if inferTuningFromTextOrName can detect a known tuning name
    const inferred = inferTuningFromTextOrName(trimmed);
    if (inferred && inferred !== trimmed) {
        const result = getTuningInfo(inferred);
        if (result) return result;
    }

    const cleanKey = trimmed.replace(/[^a-zA-Z0-9#]/g, '');
    if (!cleanKey) return null;
    const customName = getCustomTuningName(cleanKey);
    return {
        key: cleanKey,
        notes: trimmed,
        defaultName: trimmed,
        displayName: customName || trimmed,
        stringCount: 6
    };
}

export const GUITAR_PROGRAM_WHITELIST = [24, 25, 26, 27, 28, 29, 30, 31];
export const BASS_PROGRAM_WHITELIST = [32, 33, 34, 35, 36, 37, 38, 39];

export function isTrackPercussion(track) {
    if (!track) return false;
    if (
        track.isPercussion ||
        track.playbackInfo?.isPercussion ||
        track.staves?.some(s => s.isPercussion)
    ) {
        return true;
    }

    // Check MIDI channel 10 (channel index 9 in 0-indexed MIDI)
    const primaryChannel = track.playbackInfo?.primaryChannel;
    const secondaryChannel = track.playbackInfo?.secondaryChannel;
    if (primaryChannel === 9 || secondaryChannel === 9) {
        return true;
    }

    // Check GM Percussion program numbers (112-119: tinkle bell, agogo, steel drums, woodblock, taiko, melodic tom, synth drum, reverse cymbal)
    const program = track.originalProgram ?? track.playbackInfo?.program ?? track.program;
    if (typeof program === 'number' && (program >= 112 && program <= 119)) {
        return true;
    }

    const name = (track.name || '').toLowerCase();
    const percussionTerms = [
        'drum', 'drums', 'percussion', 'batterie', 'schlagzeug',
        'cymbals', 'cymbal', 'snare', 'hi-hat', 'hihat', 'kick drum', 'bass drum', 'toms'
    ];
    if (percussionTerms.some(term => name.includes(term))) {
        return true;
    }

    return false;
}

export function isTrackBass(track) {
    if (!track || isTrackPercussion(track)) return false;
    const program = track.originalProgram ?? track.playbackInfo?.program ?? track.program;
    if (typeof program === 'number' && BASS_PROGRAM_WHITELIST.includes(program)) {
        return true;
    }
    const name = (track.name || '').toLowerCase();
    if (/\bbass\b/i.test(name)) {
        return true;
    }

    // Check staff strings and tuning
    let maxStrings = 0;
    let hasBassTuning = false;
    for (const staff of (track.staves || [])) {
        if (staff.isPercussion) continue;
        const tunings = staff.stringTuning?.tunings || [];
        if (tunings.length > maxStrings) maxStrings = tunings.length;
        if (tunings.length > 0) {
            const formatted = formatTuningFromMidi(tunings);
            if (formatted && isBassTuning(formatted)) {
                hasBassTuning = true;
            }
        }
    }
    if (track.tuning && Array.isArray(track.tuning) && track.tuning.length > 0) {
        if (track.tuning.length > maxStrings) maxStrings = track.tuning.length;
        const formatted = formatTuningFromMidi(track.tuning);
        if (formatted && isBassTuning(formatted)) {
            hasBassTuning = true;
        }
    }

    if (hasBassTuning) return true;
    const nonBassTerms = ['ukulele', 'banjo', 'mandolin', 'violin', 'viola', 'cello', 'piano', 'keyboard', 'organ', 'flute', 'trumpet', 'drum'];
    if ((maxStrings === 4 || maxStrings === 5) && !nonBassTerms.some(t => name.includes(t))) {
        return true;
    }

    return false;
}

export function isTrackGuitar(track) {
    if (!track || isTrackPercussion(track)) return false;
    if (isTrackBass(track)) return false;

    const name = (track.name || '').toLowerCase();
    const hasGuitarName = (
        name.includes('guitar') ||
        name.includes('gtr') ||
        /\bgit\b/.test(name) ||
        name.includes('rhythm') ||
        name.includes('lead') ||
        name.includes('clean') ||
        name.includes('distort') ||
        name.includes('overdrive') ||
        name.includes('acoustic') ||
        name.includes('electric')
    );

    const nonGuitarTerms = [
        'piano', 'keyboard', 'keys', 'organ', 'synth', 'synthesizer',
        'vocal', 'voice', 'choir', 'strings', 'violin', 'viola', 'cello',
        'contrabass', 'brass', 'horn', 'trumpet', 'trombone', 'tuba',
        'sax', 'saxophone', 'flute', 'clarinet', 'oboe', 'bassoon',
        'harp', 'accordion', 'harmonica'
    ];
    // "(8 Strings)" or "7-string" counts a guitar's strings; only a bare "Strings" is a string section
    const instrumentName = name.replace(/\b\d+[\s-]*strings?\b/g, ' ');
    const hasNonGuitarTerm = nonGuitarTerms.some(term => instrumentName.includes(term));

    // If the name explicitly mentions a non-guitar instrument (and doesn't explicitly mention guitar), reject
    if (hasNonGuitarTerm && !name.includes('guitar') && !name.includes('gtr')) {
        return false;
    }

    const program = track.originalProgram ?? track.playbackInfo?.program ?? track.program;
    if (typeof program === 'number') {
        if (GUITAR_PROGRAM_WHITELIST.includes(program)) {
            return true;
        }
        // If program is explicitly set to a non-guitar GM category (e.g. Piano: 0-7, Chromatic: 8-15, Organ: 16-23, Strings/Ensemble/Brass/etc.: 40-127)
        // and track name does NOT explicitly indicate guitar, reject
        if (!hasGuitarName && (program < 24 || program > 31)) {
            return false;
        }
    }

    if (hasGuitarName) {
        return true;
    }

    // Check staff strings and tuning
    let maxStrings = 0;
    for (const staff of (track.staves || [])) {
        if (staff.isPercussion) continue;
        const tunings = staff.stringTuning?.tunings || [];
        if (tunings.length > maxStrings) maxStrings = tunings.length;
    }
    if (track.tuning && Array.isArray(track.tuning)) {
        if (track.tuning.length > maxStrings) maxStrings = track.tuning.length;
    }

    // Only treat as guitar if strings >= 6 AND not excluded by nonGuitarTerms
    if (maxStrings >= 6 && !hasNonGuitarTerm) {
        return true;
    }

    return false;
}

export function getGuitarTracks(score) {
    if (!score || !Array.isArray(score.tracks)) return [];
    return score.tracks
        .map((track, index) => ({ track, index }))
        .filter(ti => isTrackGuitar(ti.track));
}

export function getBassTracks(score) {
    if (!score || !Array.isArray(score.tracks)) return [];
    return score.tracks
        .map((track, index) => ({ track, index }))
        .filter(ti => isTrackBass(ti.track));
}

export function getActiveInstrumentTracks(score, mode = getInstrumentMode()) {
    if (!score || !Array.isArray(score.tracks)) return [];
    if (mode === 'bass') {
        const bass = getBassTracks(score);
        if (bass.length > 0) return bass;
        const nonPerc = score.tracks
            .map((track, index) => ({ track, index }))
            .filter(ti => !isTrackPercussion(ti.track));
        return nonPerc.length > 0 ? nonPerc : score.tracks.map((track, index) => ({ track, index }));
    } else {
        const guitar = getGuitarTracks(score);
        if (guitar.length > 0) return guitar;
        const nonPerc = score.tracks
            .map((track, index) => ({ track, index }))
            .filter(ti => !isTrackPercussion(ti.track));
        return nonPerc.length > 0 ? nonPerc : score.tracks.map((track, index) => ({ track, index }));
    }
}

/**
 * Categorizes a tuning into string-count sections:
 * 1. 6-String (Standard guitar range: lowest string above B)
 * 2. 6-String Baritone (6-string guitar with lowest string at B or below)
 * 3. 7-String
 * 4. 8-String
 * 5. 9-String+
 * 6. 5-String (Bass / Extended)
 * 7. 4-String (Bass / Standard)
 */
export function getTuningCategory(tuningInputOrGroup, instrumentMode = getInstrumentMode()) {
    let stringCount = 6;
    let notes = '';
    let defaultName = '';
    let name = '';
    let midi = null;
    const rawInput = typeof tuningInputOrGroup === 'string'
        ? tuningInputOrGroup
        : (tuningInputOrGroup?.name || tuningInputOrGroup?.tuning || tuningInputOrGroup?.defaultName || '');

    if (typeof tuningInputOrGroup === 'object' && tuningInputOrGroup !== null) {
        const info = (tuningInputOrGroup.key || tuningInputOrGroup.tuning) ? getTuningInfo(tuningInputOrGroup.key || tuningInputOrGroup.tuning) : null;
        notes = tuningInputOrGroup.notes || info?.notes || '';
        const noteTokenCount = notes ? notes.trim().split(/\s+/).length : 0;
        stringCount = info?.stringCount || (noteTokenCount >= 3 ? noteTokenCount : (tuningInputOrGroup.stringCount || 6));
        defaultName = tuningInputOrGroup.defaultName || info?.defaultName || '';
        name = tuningInputOrGroup.name || info?.displayName || '';
        midi = tuningInputOrGroup.midi || info?.midi || null;
    } else if (typeof tuningInputOrGroup === 'string') {
        const info = getTuningInfo(tuningInputOrGroup);
        if (info) {
            stringCount = info.stringCount;
            notes = info.notes;
            defaultName = info.defaultName;
            name = info.displayName;
            midi = info.midi || null;
        }
    }

    const isBass = (defaultName && defaultName.toLowerCase().includes('bass')) ||
                   (name && name.toLowerCase().includes('bass')) ||
                   (rawInput && rawInput.toLowerCase().includes('bass')) ||
                   (instrumentMode === 'bass') ||
                   isBassTuning(tuningInputOrGroup);

    if (stringCount === 6 && isBass) {
        return {
            id: '6-string-bass',
            title: '6-String Bass',
            label: '6-String Bass',
            order: instrumentMode === 'bass' ? 3 : 8,
            stringCount: 6,
            isBaritone: false
        };
    }

    if (stringCount === 6 && !isBass) {
        let isBaritone = false;
        const combinedName = `${rawInput} ${name} ${defaultName}`.toLowerCase();

        // 1. Explicit baritone designation in name
        if (/\bbaritone\b/i.test(combinedName)) {
            isBaritone = true;
        }
        // 2. Drop tunings based on C standard or higher with a dropped 6th string (Drop A#, Drop B, Drop C, Drop D, etc.)
        // These are standard 6-string electric guitar tunings, NOT baritone.
        else if (/\bdrop\s*(?:a#|bb|b|c#|db|c|d)(?:[^a-z0-9#b♯♭]|$)/i.test(combinedName) || /\b(?:c(?![#b♯♭])|c#|db|d(?![#b♯♭])|eb|e(?![#b♯♭]))\s*standard\b/i.test(combinedName)) {
            isBaritone = false;
        }
        // 3. Known baritone standard & drop tunings based on B standard or lower (B, Bb, A, Ab, G, F#)
        else if (/\bdrop\s*(?:a(?![#b♯♭])|ab|g#|g(?![#b♯♭])|gb|f#|f(?![#b♯♭])|e(?![#b♯♭]))(?:[^a-z0-9#b♯♭]|$)/i.test(combinedName) ||
                 /\b(?:b(?![#b♯♭])|bb|a(?![#b♯♭])|ab|g#|g(?![#b♯♭])|gb|f#|f(?![#b♯♭]))\s*standard\b/i.test(combinedName)) {
            isBaritone = true;
        }
        // 4. Evaluation based on MIDI pitches (overall string range):
        // Standard guitar tunings have the top string at C4 (MIDI 60) or above (Standard=64, Drop D=64, D Standard=62, C Standard=60, Drop A#=60, Drop B=61).
        // Baritone guitar tunings have the top string at B3 (MIDI 59) or below (B Standard=59, Drop A=59, A Standard=57, Drop G=57).
        else if (Array.isArray(midi) && midi.length === 6) {
            const maxMidi = Math.max(...midi);
            isBaritone = maxMidi <= 59;
        }
        // 5. Fallback based on overall note tokens:
        // When checking outer strings, if the highest string reaches C, C#, D, Eb, E, F, it's standard 6-string range.
        // A baritone guitar has all strings tuned to B or below (B, Bb, A, Ab, G, F#).
        else {
            const noteTokens = (notes || '').trim().split(/\s+/).map(t => t.replace(/[^a-zA-Z#b]/g, ''));
            if (noteTokens.length >= 6) {
                const STANDARD_OR_HIGHER_TOP_NOTES = ['C', 'C#', 'DB', 'D', 'D#', 'EB', 'E', 'F'];
                const BARITONE_TOP_NOTES = ['B', 'BB', 'A#', 'A', 'AB', 'G#', 'G', 'GB', 'F#'];

                const firstNote = (noteTokens[0] || '').toUpperCase();
                const lastNote = (noteTokens[noteTokens.length - 1] || '').toUpperCase();

                // If either outer note is in standard/higher range, the guitar is tuned C4 or higher -> not baritone
                if (STANDARD_OR_HIGHER_TOP_NOTES.includes(lastNote) || STANDARD_OR_HIGHER_TOP_NOTES.includes(firstNote)) {
                    isBaritone = false;
                } else if (BARITONE_TOP_NOTES.includes(lastNote) && BARITONE_TOP_NOTES.includes(firstNote)) {
                    isBaritone = true;
                } else {
                    isBaritone = false;
                }
            }
        }

        if (isBaritone) {
            return {
                id: '6-string-baritone',
                title: '6-String Baritone',
                label: '6-String Baritone',
                order: 2,
                stringCount: 6,
                isBaritone: true
            };
        }

        return {
            id: '6-string',
            title: '6-String',
            label: '6-String',
            order: 1,
            stringCount: 6,
            isBaritone: false
        };
    }

    if (stringCount === 7) {
        return {
            id: '7-string',
            title: '7-String',
            label: '7-String',
            order: 3,
            stringCount: 7,
            isBaritone: false
        };
    }

    if (stringCount === 8) {
        return {
            id: '8-string',
            title: '8-String',
            label: '8-String',
            order: 4,
            stringCount: 8,
            isBaritone: false
        };
    }

    if (stringCount > 8) {
        return {
            id: `${stringCount}-string`,
            title: `${stringCount}-String`,
            label: `${stringCount}-String`,
            order: 5,
            stringCount,
            isBaritone: false
        };
    }

    if (stringCount === 5) {
        return {
            id: '5-string',
            title: isBass ? '5-String Bass' : '5-String',
            label: isBass ? '5-String Bass' : '5-String',
            order: instrumentMode === 'bass' ? 2 : 6,
            stringCount: 5,
            isBaritone: false
        };
    }

    if (stringCount === 4) {
        return {
            id: '4-string',
            title: isBass ? '4-String Bass' : '4-String',
            label: isBass ? '4-String Bass' : '4-String',
            order: instrumentMode === 'bass' ? 1 : 7,
            stringCount: 4,
            isBaritone: false
        };
    }

    return {
        id: `${stringCount}-string`,
        title: `${stringCount}-String`,
        label: `${stringCount}-String`,
        order: 8,
        stringCount,
        isBaritone: false
    };
}

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToNoteName(midiNumber) {
    if (typeof midiNumber !== 'number' || isNaN(midiNumber)) return '';
    const note = NOTE_NAMES[midiNumber % 12];
    const octave = Math.floor(midiNumber / 12) - 1;
    return `${note}${octave}`;
}

/** The notes of a tuning, lowest string first: "A D G C F A D". */
export const tuningNotes = (midi) => midi.map((m) => NOTE_NAMES[m % 12]).reverse().join(' ');

export function formatTuningFromMidi(midiArray) {
    if (!Array.isArray(midiArray) || midiArray.length === 0) return null;

    // Normalize order (highest to lowest)
    const normalized = [...midiArray];
    if (normalized[0] < normalized[normalized.length - 1]) {
        normalized.reverse();
    }

    for (const known of KNOWN_TUNINGS) {
        if (known.midi.length === normalized.length) {
            let match = true;
            for (let i = 0; i < normalized.length; i++) {
                if (normalized[i] !== known.midi[i]) {
                    match = false;
                    break;
                }
            }
            if (match) return known.shortName || known.name;
        }
    }

    // Format notes from lowest string to highest string
    const notes = tuningNotes(normalized);
    if (normalized.length === 7) return `7-String (${notes})`;
    if (normalized.length === 8) return `8-String (${notes})`;
    if (normalized.length > 8) return `${normalized.length}-String (${notes})`;
    if (normalized.length === 4) return `Bass (${notes})`;
    if (normalized.length === 5) return `5-String Bass (${notes})`;
    return notes;
}

/**
 * Extract rich score metadata including tunings, max guitar string count, primary tuning, title, artist, album.
 */
/** The tuning the file gives a staff, under any fit (tabAdapter.js) or added strings (applyScoreStringCount). */
export function writtenTunings(staff) {
    return staff._adaptOrig?.tunings || staff._originalTunings || staff.stringTuning?.tunings || [];
}

export function extractScoreMetadata(score, instrumentMode = getInstrumentMode()) {
    if (!score || !Array.isArray(score.tracks)) {
        return {
            tunings: [],
            stringCount: instrumentMode === 'bass' ? 4 : 6,
            primaryTuning: null,
            title: null,
            artist: null,
            album: null,
            guitarTunings: [],
            bassTunings: [],
            allTunings: [],
            primaryGuitarTuning: null,
            primaryBassTuning: null,
            hasEmbeddedAudio: false
        };
    }

    const guitarTunings = [];
    const bassTunings = [];
    const otherTunings = [];
    let maxGuitarStrings = 0;
    let maxBassStrings = 0;
    let maxOtherStrings = 0;   // keyboards and such can be written on 12 "strings"; counted only when there is no guitar

    for (const track of score.tracks) {
        if (isTrackPercussion(track)) continue;

        const staffTunings = [];
        for (const staff of (track.staves || [])) {
            if (staff.isPercussion) continue;
            const tunings = writtenTunings(staff);
            if (tunings.length > 0) staffTunings.push(tunings);
        }
        if (staffTunings.length === 0 && track.tuning && Array.isArray(track.tuning) && track.tuning.length > 0) {
            staffTunings.push(track.tuning);
        }

        const isBass = isTrackBass(track);
        const isGuitar = !isBass && isTrackGuitar(track);

        for (const rawTuning of staffTunings) {
            const formatted = formatTuningFromMidi(rawTuning);
            const strCount = rawTuning.length;
            if (isGuitar) {
                if (strCount > maxGuitarStrings) maxGuitarStrings = strCount;
                if (formatted && !guitarTunings.some(g => g.tuning === formatted)) {
                    guitarTunings.push({ tuning: formatted, strings: strCount });
                }
            } else if (isBass) {
                if (strCount > maxBassStrings) maxBassStrings = strCount;
                if (formatted && !bassTunings.some(b => b.tuning === formatted)) {
                    bassTunings.push({ tuning: formatted, strings: strCount });
                }
            } else {
                if (isBassTuning(formatted) || strCount <= 5) {
                    if (strCount > maxBassStrings) maxBassStrings = strCount;
                    if (formatted && !bassTunings.some(b => b.tuning === formatted)) {
                        bassTunings.push({ tuning: formatted, strings: strCount });
                    }
                } else {
                    if (strCount >= 6 && strCount > maxOtherStrings) maxOtherStrings = strCount;
                    if (formatted && !otherTunings.some(o => o.tuning === formatted)) {
                        otherTunings.push({ tuning: formatted, strings: strCount });
                    }
                }
            }
        }
    }

    // Sort tunings so maximum string count comes first
    guitarTunings.sort((a, b) => b.strings - a.strings);
    bassTunings.sort((a, b) => b.strings - a.strings);
    otherTunings.sort((a, b) => b.strings - a.strings);

    const guitarTuningNames = guitarTunings.map(g => g.tuning);
    const bassTuningNames = bassTunings.map(b => b.tuning);
    const otherTuningNames = otherTunings.map(o => o.tuning);

    // Combine all unique tunings across guitar, other, and bass tracks
    const allTunings = Array.from(new Set([
        ...guitarTuningNames,
        ...otherTuningNames,
        ...bassTuningNames
    ]));

    const primaryGuitarTuning = guitarTuningNames[0] || otherTuningNames[0] || null;
    const primaryBassTuning = bassTuningNames[0] || null;

    let activeTunings = [];
    let defaultStringCount = 6;
    let primaryTuning = null;

    if (instrumentMode === 'bass') {
        activeTunings = bassTuningNames.length > 0 ? bassTuningNames : (otherTuningNames.length > 0 ? otherTuningNames : guitarTuningNames);
        primaryTuning = primaryBassTuning || primaryGuitarTuning || (allTunings[0] || null);
        defaultStringCount = maxBassStrings > 0 ? maxBassStrings : (primaryTuning?.includes('5-String') ? 5 : 4);
    } else {
        activeTunings = guitarTuningNames.length > 0 ? guitarTuningNames : (otherTuningNames.length > 0 ? otherTuningNames : bassTuningNames);
        primaryTuning = primaryGuitarTuning || primaryBassTuning || (allTunings[0] || null);
        if (maxGuitarStrings > 0 || maxOtherStrings > 0) {
            defaultStringCount = maxGuitarStrings || maxOtherStrings;
        } else if (primaryTuning) {
            if (primaryTuning.includes('8-String')) defaultStringCount = 8;
            else if (primaryTuning.includes('7-String')) defaultStringCount = 7;
            else defaultStringCount = 6;
        }
    }

    return {
        tunings: activeTunings,
        stringCount: defaultStringCount,
        primaryTuning,
        tuning: primaryTuning,
        guitarTunings: guitarTuningNames,
        bassTunings: bassTuningNames,
        allTunings,
        primaryGuitarTuning,
        primaryBassTuning,
        title: score.title?.trim() || null,
        artist: score.artist?.trim() || null,
        album: score.album?.trim() || null,
        hasEmbeddedAudio: Boolean(score?.backingTrack?.rawAudioFile?.byteLength || score?.backingTrack?.rawAudioFile)
    };
}

export function inferTuningFromTextOrName(text) {
    if (!text) return null;
    const lower = text.toLowerCase();

    if (lower.includes('drop c#') || lower.includes('drop db')) return 'Drop Db';
    if (lower.includes('drop c')) return 'Drop C';
    if (lower.includes('drop b')) return 'Drop B';
    if (lower.includes('drop a#') || lower.includes('drop bb')) return 'Drop A#';
    if (lower.includes('7 string drop a') || lower.includes('7-string drop a')) return '7-String Drop A';
    if (lower.includes('7 string drop e') || lower.includes('7-string drop e')) return '7-String Drop E';
    if (lower.includes('8 string drop e') || lower.includes('8-string drop e')) return '8-String Drop E';
    if (lower.includes('8 string') || lower.includes('8-string')) return '8-String Standard';
    if (lower.includes('7 string') || lower.includes('7-string')) return '7-String Standard';
    if (lower.includes('drop a')) return 'Drop A';
    if (lower.includes('drop d')) return 'Drop D';
    if (lower.includes('eb standard') || lower.includes('half step down') || lower.includes('1/2 step down') || lower.includes('d# standard')) return 'Eb Standard';
    if (lower.includes('d standard') || lower.includes('one step down') || lower.includes('1 step down') || lower.includes('whole step down')) return 'D Standard';
    if (lower.includes('c# standard') || lower.includes('db standard')) return 'C# Standard';
    if (lower.includes('c standard')) return 'C Standard';
    if (lower.includes('b standard')) return 'B Standard';
    if (lower.includes('dadgad')) return 'DADGAD';
    if (lower.includes('dadfad')) return 'DADFAD';
    if (lower.includes('dadfae')) return 'DADFAE';
    if (lower.includes('open d')) return 'Open D';
    if (lower.includes('open g')) return 'Open G';
    if (lower.includes('open e')) return 'Open E';
    if (lower.includes('open a')) return 'Open A';
    if (lower.includes('standard')) return 'E Standard';

    return null;
}

/**
 * Asynchronously detect tuning, string count, and score metadata from a File, Blob, ArrayBuffer, or Uint8Array
 */
export async function detectFileMetadata(fileOrData, fileName = '') {
    const name = fileName || (fileOrData && fileOrData.name) || '';
    const ext = name.split('.').pop().toLowerCase();
    const isGp = ['gp', 'gp3', 'gp4', 'gp5', 'gpx'].includes(ext);

    let inferredTuning = inferTuningFromTextOrName(name);
    let inferredStrings = inferredTuning?.includes('8-String') ? 8 : (inferredTuning?.includes('7-String') ? 7 : 6);

    const fallback = {
        tunings: inferredTuning ? [inferredTuning] : [],
        stringCount: inferredStrings,
        primaryTuning: inferredTuning,
        title: null,
        artist: null,
        album: null,
        hasEmbeddedAudio: false
    };

    if (!isGp || !fileOrData) {
        // PDF and text tabs carry no tuning in the file. Take the best the data gives: the classical archive's flag,
        // the tab's own header text, then the file name (see tabTuningMeta.js).
        try {
            let headerText = '';
            if (ext === 'txt' && typeof fileOrData?.slice === 'function' && typeof Blob !== 'undefined' && fileOrData instanceof Blob) {
                headerText = await fileOrData.slice(0, 6000).text();
            }
            const { resolveTabTuning } = await import('./tabTuningMeta.js');
            const { tuning, source } = resolveTabTuning({ classtabFlag: fileOrData?.classtabTuning, headerText, fileName: name });
            if (tuning) {
                const strings = tuning.includes('8-String') ? 8 : tuning.includes('7-String') ? 7 : (getTuningInfo(tuning)?.stringCount || 6);
                return { ...fallback, tunings: [tuning], primaryTuning: tuning, tuning, stringCount: strings, tuningSource: source };
            }
        } catch (e) {
            console.warn('Could not read tuning for tab:', e);
        }
        return { ...fallback, tuningSource: fallback.primaryTuning ? 'filename' : null };
    }

    try {
        let fileObj = null;
        if (fileOrData instanceof File) {
            fileObj = fileOrData;
        } else if (fileOrData instanceof Blob) {
            fileObj = new File([fileOrData], name || 'score.gp', { type: fileOrData.type || 'application/octet-stream' });
        } else if (fileOrData instanceof Uint8Array || fileOrData instanceof ArrayBuffer) {
            fileObj = new File([fileOrData], name || 'score.gp', { type: 'application/octet-stream' });
        }

        let uint8 = null;
        if (fileObj) {
            const buf = await fileObj.arrayBuffer();
            uint8 = new Uint8Array(buf);
        } else if (fileOrData instanceof Uint8Array) {
            uint8 = fileOrData;
        } else if (fileOrData instanceof ArrayBuffer) {
            uint8 = new Uint8Array(fileOrData);
        }

        if (!uint8) return fallback;

        // Try AlphaTab importer
        const at = typeof alphaTab !== 'undefined' ? alphaTab : (typeof window !== 'undefined' ? window.alphaTab : null);
        if (at && at.importer && typeof at.importer.ScoreLoader?.loadScoreFromBytes === 'function') {
            const score = readScore(at, uint8);
            const scoreMeta = extractScoreMetadata(score);
            if (scoreMeta.tunings.length > 0 || scoreMeta.stringCount) {
                return scoreMeta;
            }
        }
    } catch (e) {
        console.warn('Could not parse score binary for tuning/strings:', e);
    }

    return fallback;
}

/**
 * Computes MIDI pitches for additional lower strings when expanding a tablature.
 * Pads lower strings in standard 4ths (5 semitones), taking into account drop tunings.
 */
export function computeExtraLowStringTunings(tunings, delta, isBass = false) {
    if (!delta || delta <= 0) return [];
    if (!Array.isArray(tunings) || tunings.length === 0) {
        const defaultRoot = isBass ? 23 : 35; // B0 (Bass) or B1 (Guitar)
        return Array.from({ length: delta }, (_, i) => defaultRoot - (i * 5));
    }

    const lowest = tunings[tunings.length - 1];
    let stepBase = lowest;

    if (tunings.length >= 2) {
        const secondLowest = tunings[tunings.length - 2];
        if (secondLowest - lowest === 7) {
            // Drop tuning (e.g. Drop D = 45 and 38; Drop C = 43 and 36)
            // The standard 6th string pitch would be secondLowest - 5 (e.g. 40 = E2)
            stepBase = secondLowest - 5;
        }
    }

    const extra = [];
    for (let i = 0; i < delta; i++) {
        const nextPitch = stepBase - 5;
        extra.push(nextPitch);
        stepBase = nextPitch;
    }
    return extra;
}

/**
 * Gets a stable identifier for a tab file or record to key per-tab preferences.
 */
export { getTabStorageId };

/**
 * Generates the storage key for a specific tab's string count preference.
 */
export function getTabStringCountStorageKey(file, instrumentMode = getInstrumentMode()) {
    const id = getTabStorageId(file);
    if (!id) return null;
    return `gp_tab_strings_${instrumentMode}_${String(id).toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`;
}

/**
 * Gets the persisted string count selection for a specific tab.
 * Returns 'native', '7', '8' for guitar, or 'native', '5', '6' for bass, or null if no preference is saved for this tab.
 */
export function getTabStringCountPreference(file, instrumentMode = getInstrumentMode()) {
    if (!file) return null;
    try {
        if (typeof localStorage !== 'undefined') {
            const primaryKey = getTabStringCountStorageKey(file, instrumentMode);
            if (primaryKey) {
                const val = localStorage.getItem(primaryKey);
                if (val) return val;
            }
            if (file.name && (file.librarySongId || file.libraryBook)) {
                const fallbackKey = `gp_tab_strings_${instrumentMode}_${file.name.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`;
                const fallbackVal = localStorage.getItem(fallbackKey);
                if (fallbackVal) return fallbackVal;
            }
        }
        const modeProp = file[`preferredStringCount_${instrumentMode}`]
            || (file.preferredStringCount && typeof file.preferredStringCount === 'object' ? file.preferredStringCount[instrumentMode] : null)
            || (typeof file.preferredStringCount === 'string' && !file[`preferredStringCount_${instrumentMode === 'bass' ? 'guitar' : 'bass'}`] ? file.preferredStringCount : null);
        if (modeProp) {
            return String(modeProp);
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * Persists the string count selection for a specific tab in storage.
 */
export function setTabStringCountPreference(file, value, instrumentMode = getInstrumentMode()) {
    const safe = (value === '7' || value === '8' || value === '5' || value === '6') ? value : 'native';
    if (!file) return safe;

    if (typeof file === 'object') {
        file[`preferredStringCount_${instrumentMode}`] = safe;
        if (!file.preferredStringCount || typeof file.preferredStringCount !== 'object') {
            file.preferredStringCount = {};
        }
        file.preferredStringCount[instrumentMode] = safe;
    }

    if (typeof localStorage !== 'undefined') {
        const key = getTabStringCountStorageKey(file, instrumentMode);
        if (key) {
            try {
                localStorage.setItem(key, safe);
            } catch (e) {
                console.warn('Could not save tab string count preference to localStorage:', e);
            }
        }
    }

    return safe;
}

const defaultTuningKey = (instrumentMode) => (instrumentMode === 'bass' ? 'gpDefaultStringsBass' : 'gpDefaultStringsGuitar');

/** The string counts a tab can be shown with by adding low strings. */
export const shownStringCounts = (instrumentMode = getInstrumentMode()) => (instrumentMode === 'bass' ? ['5', '6'] : ['7', '8']);

/** The tunings to offer for a guitar, or for a bass. */
export function tuningsForMode(instrumentMode = getInstrumentMode()) {
    return KNOWN_TUNINGS.filter((t) => /\bbass\b/i.test(t.name) === (instrumentMode === 'bass'));
}

/** Notes typed by hand ("D A D F# B E", "DADGBE") to the stored string, or null when they are not a tuning. */
export function parseCustomTuning(text) {
    let cleaned = String(text || '').trim().replace(/♯/g, '#').replace(/♭/g, 'b');
    if (!cleaned) return null;
    // Run together ("dadgbe") every letter is a string, so a flat needs a separator or the flat sign: "D A Eb"
    const run = !/[\s,-]/.test(cleaned);
    if (run) cleaned = cleaned.toUpperCase();
    const tokens = cleaned.match(run ? /[A-G]#?/g : /[A-Ga-g](?:#|b)?/g);
    // Every character must belong to a note: "D A D X B E" is not a tuning
    if (!tokens || tokens.join('').length !== cleaned.replace(/[\s,-]+/g, '').length) return null;
    if (tokens.length < 4 || tokens.length > 10) return null;
    return tokens.map((t) => t[0].toUpperCase() + t.slice(1)).join(' ');
}

// A tuning typed by hand is kept by its pitches, highest string first: "midi:64,57,53,50,45,38". The id is all there is to it
const TYPED_TUNING = /^midi:(\d{1,3}(?:,\d{1,3}){3,7})$/;
const otherTuningKey = (instrumentMode) => `majestictab_other_tuning_${instrumentMode === 'bass' ? 'bass' : 'guitar'}`;

/** What a tuning is saved as: its short name in KNOWN_TUNINGS, or the pitches of a typed one. */
export const tuningId = (tuning) => tuning.id || tuning.shortName;

/** The tuning saved under an id (see tuningId), or null. */
export function findTuning(id) {
    const known = KNOWN_TUNINGS.find((t) => t.shortName === id);
    if (known) return known;
    const midi = TYPED_TUNING.exec(id || '')?.[1].split(',').map(Number);
    if (!midi || midi.some((m) => m > 127)) return null;
    const notes = tuningNotes(midi);
    return { id, name: notes, shortName: notes, midi };
}

/** The tunings to list: the known ones, then the typed ones among `ids` and the last one typed. */
export function tuningChoices(instrumentMode, ...ids) {
    let last = null;
    try { last = localStorage.getItem(otherTuningKey(instrumentMode)); } catch { /* storage can be blocked */ }
    const typed = [...new Set([...ids, last])].map(findTuning).filter((t) => t?.id);
    return [...tuningsForMode(instrumentMode), ...typed];
}

/** Keeps the last tuning typed on this device, so the next song can pick it from the list. */
export function rememberOtherTuning(id, instrumentMode = getInstrumentMode()) {
    if (!findTuning(id)?.id) return;
    try { localStorage.setItem(otherTuningKey(instrumentMode), id); } catch { /* storage can be blocked */ }
}

// Standard tuning by string count, lowest string first: where the strings of a typed tuning are expected
const USUAL_STRINGS = {
    guitar: { 6: [40, 45, 50, 55, 59, 64], 7: [35, 40, 45, 50, 55, 59, 64], 8: [30, 35, 40, 45, 50, 55, 59, 64] },
    bass: { 4: [28, 33, 38, 43], 5: [23, 28, 33, 38, 43], 6: [23, 28, 33, 38, 43, 48] }
};
const TUNED_UP_COST = 5.5; // strings are rarely tuned up by more than a tone, and often tuned far down

/** Pitches for note names, each string no lower than the one before and as near to standard tuning as that allows. */
function placeStrings(pitchClasses, usual) {
    let paths = [{ cost: 0, midi: [] }];
    pitchClasses.forEach((pc, i) => {
        const next = [];
        for (let m = pc; m <= usual[i] + 12; m += 12) {
            if (m < usual[i] - 18) continue;
            const from = paths.filter((p) => !i || p.midi[i - 1] <= m).sort((a, b) => a.cost - b.cost)[0];
            const off = m - usual[i];
            if (from) next.push({ cost: from.cost + (off > 0 ? off * TUNED_UP_COST : -off), midi: [...from.midi, m] });
        }
        paths = next;
    });
    return paths.sort((a, b) => a.cost - b.cost)[0]?.midi || null;
}

/**
 * The id of a tuning typed as notes, lowest string first ("C G C G C E"), or null. Octaves are worked out from standard
 * tuning unless every note has one ("C2 G2 C3 G3 C4 E4"). Notes that make a known tuning are that tuning.
 */
export function parseTypedTuning(text, instrumentMode = getInstrumentMode()) {
    const octaves = (String(text || '').match(/\d/g) || []).map(Number);
    const names = parseCustomTuning(String(text || '').replace(/\d/g, ' '))?.split(' ');
    const usual = USUAL_STRINGS[instrumentMode === 'bass' ? 'bass' : 'guitar'][names?.length];
    if (!usual || (octaves.length && octaves.length !== names.length)) return null;
    const semitones = names.map((n) => ({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 })[n[0]] + (n[1] === '#' ? 1 : n[1] === 'b' ? -1 : 0));
    const midi = octaves.length ? semitones.map((s, i) => s + 12 * (octaves[i] + 1)) : placeStrings(semitones.map((s) => (s + 12) % 12), usual);
    if (!midi || midi.some((m) => m < 12 || m > 88)) return null;
    midi.reverse();
    const known = tuningsForMode(instrumentMode).find((t) => t.midi.join() === midi.join());
    return known ? known.shortName : `midi:${midi.join()}`;
}

const cleanDefaultTuning = (value, instrumentMode) => (shownStringCounts(instrumentMode).includes(value)
    || tuningsForMode(instrumentMode).some((t) => t.shortName === value) || findTuning(value)?.id ? value : 'native');

/**
 * Settings, Default tuning: 'native' (as written), a string count (as written, with low strings added up to it) or the
 * id (tuningId) of the tuning every song is fitted to. The key is from when it held only counts.
 */
export function getDefaultTuning(instrumentMode = getInstrumentMode()) {
    try {
        const saved = localStorage.getItem(defaultTuningKey(instrumentMode));
        // An early version kept a tuning on its own, for guitar and bass alike
        return cleanDefaultTuning(saved ?? JSON.parse(localStorage.getItem('majestictab_usual_guitar') || 'null')?.tuningName, instrumentMode);
    } catch {
        return 'native';
    }
}

export function setDefaultTuning(value, instrumentMode = getInstrumentMode()) {
    try {
        localStorage.setItem(defaultTuningKey(instrumentMode), cleanDefaultTuning(value, instrumentMode));
    } catch (e) {
        console.warn('Could not save the default tuning:', e);
    }
}

/** The string count new tabs are shown with, or 'native' where the default adds none. */
export function getDefaultGpStringCount(instrumentMode = getInstrumentMode()) {
    const value = getDefaultTuning(instrumentMode);
    return shownStringCounts(instrumentMode).includes(value) ? value : 'native';
}

/** Forgets the count saved for this song, so it opens on the Settings default again. */
export function clearTabStringCountPreference(file, instrumentMode = getInstrumentMode()) {
    if (!file) return;
    if (typeof file === 'object') {
        delete file[`preferredStringCount_${instrumentMode}`];
        if (file.preferredStringCount && typeof file.preferredStringCount === 'object') delete file.preferredStringCount[instrumentMode];
    }
    try {
        const key = getTabStringCountStorageKey(file, instrumentMode);
        if (key) localStorage.removeItem(key);
        if (file.name) localStorage.removeItem(`gp_tab_strings_${instrumentMode}_${file.name.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`);
    } catch { /* storage can be blocked */ }
}

/**
 * Returns the maximum native string count among active instrument tracks in a score.
 */
export function getScoreMaxStringsForMode(score, instrumentMode = getInstrumentMode(), tuningsOf = (staff) => staff._originalTunings || staff.stringTuning.tunings || []) {
    if (!score || !Array.isArray(score.tracks)) return instrumentMode === 'bass' ? 4 : 6;
    const activeTracks = getActiveInstrumentTracks(score, instrumentMode).map(ti => ti.track);
    let max = 0;
    for (const track of activeTracks) {
        if (isTrackPercussion(track)) continue;
        for (const staff of (track.staves || [])) {
            if (staff.isPercussion || !staff.stringTuning) continue;
            const count = tuningsOf(staff).length;
            if (count > max) max = count;
        }
    }
    return max > 0 ? max : (instrumentMode === 'bass' ? 4 : 6);
}

/**
 * Transforms score tracks in-place to display a higher string count (e.g. 6 -> 7 or 8)
 * by adding empty lower strings and shifting note string indices up.
 * Reversible: passing 'native' or targetCount <= original reverts notes and tunings.
 */
export function applyScoreStringCount(score, targetCountInput, instrumentMode = getInstrumentMode()) {
    if (!score || !Array.isArray(score.tracks)) return false;
    const isBass = instrumentMode === 'bass';
    const activeTracks = getActiveInstrumentTracks(score, instrumentMode).map(ti => ti.track);

    let targetNum = 0;
    if (typeof targetCountInput === 'number') {
        targetNum = targetCountInput;
    } else if (typeof targetCountInput === 'string' && targetCountInput !== 'native') {
        targetNum = parseInt(targetCountInput, 10) || 0;
    }

    let modified = false;
    for (const track of activeTracks) {
        if (isTrackPercussion(track)) continue;
        for (const staff of (track.staves || [])) {
            if (staff.isPercussion || !staff.stringTuning) continue;

            // Preserve original tuning and note positions once
            if (!staff._originalTunings) {
                staff._originalTunings = Array.isArray(staff.stringTuning.tunings)
                    ? [...staff.stringTuning.tunings]
                    : [];
                staff._originalTuningName = staff.stringTuning.name || '';
            }

            const origTunings = staff._originalTunings;
            const origCount = origTunings.length;
            if (origCount === 0) continue;

            const delta = (targetNum > origCount) ? (targetNum - origCount) : 0;
            const extra = delta > 0 ? computeExtraLowStringTunings(origTunings, delta, isBass) : [];
            const nextTunings = [...origTunings, ...extra];

            staff.stringTuning.tunings = nextTunings;
            if (typeof staff.stringTuning.finish === 'function') {
                staff.stringTuning.finish();
            }
            if (Array.isArray(track.tuning)) {
                track.tuning = [...nextTunings];
            }

            // Shift all note strings by delta so original notes remain on their physical strings
            for (const bar of (staff.bars || [])) {
                for (const voice of (bar.voices || [])) {
                    for (const beat of (voice.beats || [])) {
                        for (const note of (beat.notes || [])) {
                            if (note._origString === undefined) {
                                note._origString = note.string;
                            }
                            note.string = note._origString + delta;
                        }
                    }
                }
            }
            modified = true;
        }
    }
    return modified;
}

