// tabAdapter.js
// Re-fingers a tab written for one tuning so it can be played on another instrument tuning
// (optionally with a capo) while every note keeps its sounding pitch.
// A choice made in the Guitar panel is saved with the song; a song without one follows Settings, Default tuning.
import {
    KNOWN_TUNINGS, getActiveInstrumentTracks, isTrackPercussion, getInstrumentMode, tuningsForMode, tuningNotes, writtenTunings,
    computeExtraLowStringTunings, getDefaultTuning, getDefaultGpStringCount,
    getTabStringCountPreference, setTabStringCountPreference, clearTabStringCountPreference
} from './tuningUtils.js';
import { getTabStorageId } from './sessionOverrides.js';
import { planFingering } from './fingeringPlanner.js';

const MAX_FRET = 24;
const MAX_CAPO = 9;
const MISSING_STRING_PENALTY = 12;
const MY_INSTRUMENT_KEY = 'majestictab_my_instrument';

export const getAdaptTuningOptions = tuningsForMode;

export function findAdaptTuning(shortName) {
    return KNOWN_TUNINGS.find(t => t.shortName === shortName) || null;
}

/** A fit as it is used now. Capo was a method of its own before it became an option of "Shift Frets". */
function readFit(pref) {
    if (pref?.method !== 'capo') return pref;
    const { pedal, ...rest } = pref;
    return { ...rest, method: 'shift', useCapo: true };
}

/** Last tuning/method the user picked; used as the starting point when opting a new tab in. */
export function getMyInstrument() {
    try {
        const raw = localStorage.getItem(MY_INSTRUMENT_KEY);
        const parsed = raw ? readFit(JSON.parse(raw)) : null;
        if (parsed && findAdaptTuning(parsed.tuningName)) return parsed;
    } catch { /* fall through */ }
    return { tuningName: 'D Standard', method: 'shift', capo: 'auto' };
}

export function setMyInstrument({ tuningName, method, capo, useCapo }) {
    try {
        localStorage.setItem(MY_INSTRUMENT_KEY, JSON.stringify({ tuningName, method, capo, ...(useCapo && { useCapo }) }));
    } catch (e) {
        console.warn('Could not save instrument preference:', e);
    }
}

const plainFit = (tuningName) => ({ enabled: true, tuningName, method: 'shift', capo: 'auto' });

/** The tuning every new song is fitted to (Settings, Default tuning), or null when songs open as written. */
export function getUsualGuitar(instrumentMode = getInstrumentMode()) {
    const tuning = findAdaptTuning(getDefaultTuning(instrumentMode));
    return tuning ? plainFit(tuning.shortName) : null;
}

function songKey(file) {
    const id = getTabStorageId(file);
    return id ? `gp_tab_adapt_${String(id).toLowerCase().replace(/[^a-z0-9_-]/g, '_')}` : null;
}

/** The fit saved for this song on purpose: undefined (nothing saved), null (saved "as written") or a pref. */
export function getSongGuitar(file) {
    const key = songKey(file);
    if (!key) return undefined;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return undefined;
        const pref = readFit(JSON.parse(raw));
        if (!pref?.enabled) return null;
        return findAdaptTuning(pref.tuningName) ? pref : undefined;
    } catch { return undefined; }
}

/** Pass undefined to forget it, null to save "as written", or a pref. */
export function setSongGuitar(file, pref) {
    const key = songKey(file);
    if (!key) return;
    try {
        if (pref === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(pref && pref.enabled ? pref : { enabled: false }));
    } catch (e) {
        console.warn('Could not save the guitar fit for this song:', e);
    }
}

/*
 * A choice in "Your tuning" is { pref, count }: a fit to a tuning, or (pref null) the tab as written, with low strings
 * added up to `count` unless that is 'native'.
 */

function defaultChoice(instrumentMode) {
    return { pref: getUsualGuitar(instrumentMode), count: getDefaultGpStringCount(instrumentMode) };
}

/** The choice saved for this song, else the one in Settings. */
export function getGuitarChoice(file, instrumentMode = getInstrumentMode()) {
    const fit = getSongGuitar(file);
    if (fit) return { pref: fit, count: 'native' };
    const count = getTabStringCountPreference(file, instrumentMode);
    if (fit === undefined && !count) return defaultChoice(instrumentMode);
    return { pref: null, count: count || getDefaultGpStringCount(instrumentMode) };
}

export const getTabAdaptPref = (file) => getGuitarChoice(file).pref;

/**
 * A choice as it comes out for this score. Added strings that make a tuning with a name are that tuning. Otherwise a
 * count that some part already has is the tab as written, even where another part has fewer strings. `notes`: the
 * strings it makes, when every part comes out the same.
 */
export function resolveChoice(score, choice, instrumentMode = getInstrumentMode()) {
    if (choice.pref || choice.count === 'native') return choice;
    const count = parseInt(choice.count, 10);
    const parts = getPitchedStaves(score, instrumentMode).map(({ staff }) => ({ strings: writtenTunings(staff), capo: (staff._adaptOrig || staff).capo }))
        .filter(({ strings }) => strings.length);
    if (!parts.some(({ strings }) => strings.length < count)) return { pref: null, count: 'native' };
    const shown = parts.map(({ strings }) => [...strings, ...computeExtraLowStringTunings(strings, count - strings.length, instrumentMode === 'bass')]);
    const same = shown.every((strings) => strings.join() === shown[0].join());
    const named = same && parts.every(({ capo }) => !capo) && tuningsForMode(instrumentMode).find((t) => t.midi.join() === shown[0].join());
    if (named) return { pref: plainFit(named.shortName), count: 'native' };
    if (parts.some(({ strings }) => strings.length >= count)) return { pref: null, count: 'native' };
    return { ...choice, notes: same ? tuningNotes(shown[0]) : '' };
}

/** Saves the choice with the song on this device. One that comes to the same as Settings is no choice, so the song follows it again. */
export function setGuitarChoice(file, choice, score, instrumentMode = getInstrumentMode()) {
    if (isDefaultChoice(choice, score, instrumentMode)) { forgetGuitarChoice(file, instrumentMode); return; }
    setSongGuitar(file, choice.pref);
    if (choice.pref) clearTabStringCountPreference(file, instrumentMode);
    else setTabStringCountPreference(file, choice.count, instrumentMode);
}

export function forgetGuitarChoice(file, instrumentMode = getInstrumentMode()) {
    setSongGuitar(file, undefined);
    clearTabStringCountPreference(file, instrumentMode);
}

/** Whether a choice comes to the same as the one in Settings for this score. */
export function isDefaultChoice(choice, score, instrumentMode = getInstrumentMode()) {
    const [a, b] = [choice, defaultChoice(instrumentMode)].map((c) => resolveChoice(score, c, instrumentMode));
    return sameFit(a.pref, b.pref) && a.count === b.count;
}

/** Whether two fits (null: as written) come to the same: what a method does not use makes no difference. */
export function sameFit(a, b) {
    if (!a || !b) return !a && !b;
    const own = { shift: (fit) => (usesCapo(fit) ? `capo ${fit.capo ?? 'auto'}` : usesPedal(fit)), sound: (fit) => Boolean(fit.sections) }[a.method];
    return a.tuningName === b.tuningName && a.method === b.method && (!own || own(a) === own(b));
}

/** Whether "Shift Frets" counts on a pitch pedal. What to set it to is worked out from the tab, never chosen. */
export function usesPedal(pref) {
    return pref?.method === 'shift' && Boolean(pref.pedal) && !usesCapo(pref);
}

/** Whether "Shift Frets" counts on a capo. It takes the place of a pitch pedal: one raises the guitar, the other lowers it. */
export function usesCapo(pref) {
    return pref?.method === 'shift' && Boolean(pref.useCapo);
}

function forEachNote(staff, fn, bars = staff.bars) {
    for (const bar of (bars || [])) {
        for (const voice of (bar.voices || [])) {
            for (const beat of (voice.beats || [])) {
                fn(beat, beat.notes || []);
            }
        }
    }
}

/** Calls fn with the notes of every moment of the staff; voices that sound together in a bar arrive as one moment. */
function forEachMoment(staff, fn, bars = staff.bars) {
    for (const bar of (bars || [])) {
        const moments = [];
        const byStart = new Map();
        (bar.voices || []).forEach((voice, vi) => {
            (voice.beats || []).forEach((beat, bi) => {
                const t = Number.isFinite(beat.playbackStart) ? beat.playbackStart : null;
                const key = t === null ? `v${vi}:${bi}` : t;
                let m = byStart.get(key);
                if (!m) { m = { t, notes: [] }; byStart.set(key, m); moments.push(m); }
                m.notes.push(...(beat.notes || []));
            });
        });
        if (moments.every(x => x.t !== null)) moments.sort((a, b) => a.t - b.t);
        for (const mo of moments) fn(mo.notes);
    }
}

function isStringedNote(note) {
    return note.isStringed !== undefined ? note.isStringed : (note.string > 0 && note.fret >= 0);
}

function getPitchedStaves(score, instrumentMode) {
    const out = [];
    for (const { track } of getActiveInstrumentTracks(score, instrumentMode)) {
        if (isTrackPercussion(track)) continue;
        for (const staff of (track.staves || [])) {
            if (staff.isPercussion || !staff.stringTuning) continue;
            out.push({ track, staff });
        }
    }
    return out;
}

const DROPPED_NOTE_LINKS = [
    ['slideTarget', 'slideOrigin', 'slideInType', 0],
    ['slideOrigin', 'slideTarget', 'slideOutType', 0],
    ['tieDestination', 'tieOrigin', 'isTieDestination', false],
    ['tieOrigin', 'tieDestination', null, null],
    ['hammerPullDestination', 'hammerPullOrigin', null, null],
    ['hammerPullOrigin', 'hammerPullDestination', null, null],
    ['slurDestination', 'slurOrigin', null, null],
    ['slurOrigin', 'slurDestination', null, null],
];

function unlinkDroppedNotes(droppedNotes) {
    for (const note of droppedNotes) {
        for (const [refKey, backKey, flagKey, clearedFlag] of DROPPED_NOTE_LINKS) {
            const peer = note[refKey];
            if (!peer || droppedNotes.has(peer) || peer[backKey] !== note) continue;
            peer._adaptOrigLinks ||= {};
            if (!(backKey in peer._adaptOrigLinks)) peer._adaptOrigLinks[backKey] = peer[backKey];
            peer[backKey] = null;
            if (flagKey) {
                if (!(flagKey in peer._adaptOrigLinks)) peer._adaptOrigLinks[flagKey] = peer[flagKey];
                peer[flagKey] = clearedFlag;
            }
        }
    }
}

/** Puts every adapted staff back to the tuning, capo and note positions it was loaded with. */
export function restoreScoreAdaptation(score, instrumentMode = getInstrumentMode()) {
    if (!score || !Array.isArray(score.tracks)) return;
    for (const { track, staff } of getPitchedStaves(score, instrumentMode)) {
        const orig = staff._adaptOrig;
        if (!orig) continue;
        staff.stringTuning.tunings = [...orig.tunings];
        staff.stringTuning.name = orig.name;
        if (typeof staff.stringTuning.finish === 'function') staff.stringTuning.finish();
        staff.capo = orig.capo;
        if (Array.isArray(track.tuning)) track.tuning = [...orig.tunings];
        for (const bar of (staff.bars || [])) {
            for (const voice of (bar.voices || [])) {
                for (const beat of (voice.beats || [])) {
                    if (!beat._adaptOrigNotes) continue;
                    beat.notes = [...beat._adaptOrigNotes];
                    delete beat._adaptOrigNotes;
                }
            }
        }
        forEachNote(staff, (beat, notes) => {
            for (const note of notes) {
                if (note._adaptOrigLinks) {
                    Object.assign(note, note._adaptOrigLinks);
                    delete note._adaptOrigLinks;
                }
                if (!note._adaptOrig) continue;
                note.string = note._adaptOrig.string;
                note.fret = note._adaptOrig.fret;
                if (note._adaptOrig.style !== undefined) note.style = note._adaptOrig.style;
                delete note._adaptOrig;
                delete note._adaptNew;
                if (note._adaptShifted) { delete note.stringTuning; delete note._adaptShifted; }
            }
        });
        delete staff._adaptOrig;
    }
    // Staves that were transposed at the synth level (non-guitar tracks) go back to their loaded pitch
    for (const track of score.tracks) {
        for (const staff of (track.staves || [])) {
            if (staff._adaptOrigTransposition === undefined) continue;
            staff.transpositionPitch = staff._adaptOrigTransposition;
            delete staff._adaptOrigTransposition;
        }
    }
}

/**
 * How many strings to move the tab over: its string i is played on string i + k. Each note costs the frets it moves, or
 * MISSING_STRING_PENALTY where it cannot be played. Counting playable notes alone is not enough: a part that is mostly
 * on a top string the guitar lacks would put every other string five frets out to keep it. reachOnly does count
 * them alone, for choosing a capo, which makes up for such an offset.
 */
function pickAlignment(tab, player, pitches, { reachOnly = false } = {}) {
    const n = tab.length;
    const m = player.length;
    let best = null;
    for (let k = -(n - 1); k <= m - 1; k++) {
        let noteCost = 0;
        for (const { i, pitch } of pitches) {
            const j = i + k;
            const fret = j < 0 || j >= m ? -1 : pitch - player[j];
            if (fret < 0 || fret > MAX_FRET) noteCost += MISSING_STRING_PENALTY;
            else if (!reachOnly) noteCost += Math.abs(tab[i] - player[j]);
        }
        let offsetCost = 0;
        for (let i = 0; i < n; i++) {
            const j = i + k;
            offsetCost += (j < 0 || j >= m) ? MISSING_STRING_PENALTY : Math.abs(tab[i] - player[j]);
        }
        const better = !best
            || noteCost < best.noteCost
            || (noteCost === best.noteCost && (offsetCost < best.offsetCost
                || (offsetCost === best.offsetCost && Math.abs(k) < Math.abs(best.k))));
        if (better) best = { k, noteCost, offsetCost };
    }
    return best.k;
}

/** The capo that lines the most strings up with the tab, i.e. the most common pitch offset. */
function pickAutoCapo(tab, player, k) {
    const counts = new Map();
    for (let i = 0; i < tab.length; i++) {
        const j = i + k;
        if (j < 0 || j >= player.length) continue;
        const offset = tab[i] - player[j];
        counts.set(offset, (counts.get(offset) || 0) + 1);
    }
    let bestOffset = 0;
    let bestCount = -1;
    for (const [offset, count] of counts) {
        if (offset < 0 || offset > MAX_CAPO) continue;
        if (count > bestCount || (count === bestCount && offset < bestOffset)) {
            bestOffset = offset;
            bestCount = count;
        }
    }
    return bestCount > 0 ? bestOffset : 0;
}

/**
 * What a capo does for a part: the fret to put it on, or 0 where it would not help, since nothing lines up or it would
 * cover low notes the guitar has. `all`: every note then keeps its fret. `fits`: every note does without one.
 */
function capoAdvice(tab, player, pitches) {
    const k = pickAlignment(tab, player, pitches, { reachOnly: true });
    const linesUp = (fret) => pitches.every(({ i }) => tab[i] - player[i + k] === fret);
    const fits = linesUp(0);
    const fret = fits ? 0 : pickAutoCapo(tab, player, k);
    const open = Math.min(...player);
    if (pitches.some(({ pitch }) => pitch >= open && pitch < open + fret)) return { fret: 0, all: false, fits };
    return { fret, all: fret > 0 && linesUp(fret), fits };
}

/** How many semitones the retune moves the sound: the most common pitch difference between aligned strings. */
function pickTransposeSemitones(tab, player, shift) {
    const counts = new Map();
    for (let i = 0; i < tab.length; i++) {
        const j = i + shift;
        if (j < 0 || j >= player.length) continue;
        const diff = player[j] - tab[i];
        counts.set(diff, (counts.get(diff) || 0) + 1);
    }
    let best = 0;
    let bestCount = 0;
    for (const [diff, count] of counts) {
        if (count > bestCount || (count === bestCount && Math.abs(diff) < Math.abs(best))) {
            best = diff;
            bestCount = count;
        }
    }
    return best;
}

/**
 * How far Transpose moves the song: one interval for every part, read from the guitars only (a synth track can carry any
 * tuning). A tab that goes below the guitar is matched from the lowest string, so its low part keeps its frets and the
 * song goes up; otherwise the strings are lined up as they fit best.
 */
function transposeInterval(score, instrumentMode, player) {
    const low = lowestOfScore(score, instrumentMode);
    if (low && low.lowest < Math.min(...player)) return pickTransposeSemitones(low.tunings, player, player.length - low.tunings.length);
    const main = guitarStaves(getPitchedStaves(score, instrumentMode)).find(({ staff }) => staff.stringTuning.tunings?.length);
    if (!main) return 0;
    const tab = main.staff.stringTuning.tunings;
    return pickTransposeSemitones(tab, player, pickAlignment(tab, player, []));
}

/** The string offset at which a retune moves this tab by `semitones` with every fret kept, or null when there is none. */
function retuneOffset(tab, player, semitones) {
    if (tab.length > player.length) return null;
    const offsets = [pickAlignment(tab, player, []), player.length - tab.length];
    return offsets.find((k) => pickTransposeSemitones(tab, player, k) === semitones) ?? null;
}

/** Moves every non-percussion staff the retune did not touch by the same interval, so the band stays in key. */
function transposeRemainingStaves(score, adaptedStaves, semitones) {
    if (!semitones) return;
    for (const track of score.tracks) {
        if (isTrackPercussion(track)) continue;
        for (const staff of (track.staves || [])) {
            if (staff.isPercussion || adaptedStaves.has(staff)) continue;
            if (staff._adaptOrigTransposition === undefined) staff._adaptOrigTransposition = staff.transpositionPitch || 0;
            // AlphaTab sounds a staff at the negative of its transpositionPitch
            staff.transpositionPitch = staff._adaptOrigTransposition - semitones;
        }
    }
}

function retune(track, staff, tuning, capo) {
    staff.stringTuning.tunings = [...tuning.midi];
    staff.stringTuning.name = tuning.shortName;
    if (typeof staff.stringTuning.finish === 'function') staff.stringTuning.finish();
    staff.capo = capo;
    if (Array.isArray(track.tuning)) track.tuning = [...tuning.midi];
}

/** `semitones` is Transpose's interval: the staff is retuned by it, or placed by pitch that far from where it was. */
function adaptStaff(track, staff, pref, tuning, bars = staff.bars, semitones = 0) {
    const orig = staff._adaptOrig;
    const tab = orig.tunings.map((open) => open + semitones);
    const player = tuning.midi;
    const n = tab.length;
    const m = player.length;

    // Collect pitches once; tab string index i is high-to-low (AlphaTab string 1 = lowest = index n-1)
    const pitches = [];
    forEachNote(staff, (beat, notes) => {
        for (const note of notes) {
            const o = note._adaptOrig;
            if (!o || !isStringedNote(note) || o.string < 1 || o.string > n) continue;
            const i = n - o.string;
            pitches.push({ i, pitch: tab[i] + o.fret + orig.capo });
        }
    }, bars);

    const shift = pref.method === 'transpose' ? retuneOffset(orig.tunings, player, semitones) : null;
    if (shift !== null) {
        // Same strings and frets, new tuning: every note sounds lower (or higher) by the tuning difference
        let moved = 0;
        forEachNote(staff, (beat, notes) => {
            for (const note of notes) {
                const o = note._adaptOrig;
                if (!o || !isStringedNote(note) || o.string < 1 || o.string > n) continue;
                const j = Math.min(m - 1, Math.max(0, n - o.string + shift));
                note.string = m - j;
                note._adaptNew = { j, fret: o.fret + orig.capo };
                moved++;
            }
        });
        staff.stringTuning.tunings = [...player];
        staff.stringTuning.name = tuning.shortName;
        if (typeof staff.stringTuning.finish === 'function') staff.stringTuning.finish();
        if (Array.isArray(track.tuning)) track.tuning = [...player];
        return { notes: moved, remapped: 0, unplayable: 0, harmonics: 0, capo: orig.capo, from: orig.tunings, to: player };
    }

    // A capo the tab is written with raises its open strings
    const open = tab.map((n) => n + orig.capo);
    const advice = pref.method === 'shift' && pitches.length ? capoAdvice(open, player, pitches) : null;
    let capo = 0;
    if (usesCapo(pref)) {
        capo = Number.isInteger(pref.capo) ? Math.min(MAX_CAPO, Math.max(0, pref.capo)) : advice?.fret || 0;
    }

    // A guitar that has every string the tab plays keeps the tab's frets
    const over = pitches.length ? player.findIndex((n) => n + capo === open[pitches[0].i]) - pitches[0].i : NaN;
    if (over > -n && pitches.every(({ i }) => player[i + over] + capo === open[i])) {
        forEachNote(staff, (beat, notes) => {
            for (const note of notes) {
                const o = note._adaptOrig;
                if (!o || !isStringedNote(note) || o.string < 1 || o.string > n) continue;
                const j = n - o.string + over;
                note.string = m - j;
                note._adaptNew = { j, fret: o.fret + capo };
            }
        }, bars);
        retune(track, staff, tuning, capo);
        return { notes: pitches.length, remapped: 0, unplayable: 0, harmonics: 0, dropped: 0, capo, advice, from: orig.tunings, to: player, placed: true };
    }
    const k = pickAlignment(capo ? open : tab, player.map((n) => n + capo), pitches);

    const summary = { notes: 0, remapped: 0, unplayable: 0, harmonics: 0 };

    // One unit per moment in time (voices that sound together share a hand), then one plan for the whole staff
    const units = [];
    const refs = [];
    forEachMoment(staff, (notes) => {
        const unit = [];
        const ref = [];
        for (const note of notes) {
            const o = note._adaptOrig;
            if (!o || !isStringedNote(note) || o.string < 1 || o.string > n) continue;
            const i = n - o.string;
            // A string the guitar lacks belongs to the nearest one it has
            const staticJ = Math.min(m - 1, Math.max(0, i + k));
            const link = note.isTieDestination ? note.tieOrigin : (note.slideOrigin || note.hammerPullOrigin);
            const harmonic = note.harmonicType && note.harmonicType !== 0 && staticJ === i + k;
            unit.push({
                pitch: tab[i] + o.fret + orig.capo,
                staticJ,
                srcFretted: o.fret > 0,
                srcFret: o.fret,
                srcJ: i,
                rings: Boolean(note.isLetRing),
                // Harmonic nodes are fret positions, so keep the position relative to the capo
                fixed: harmonic ? { j: staticJ, fret: Math.max(0, o.fret) } : undefined,
                id: note,
                linkId: link || undefined
            });
            ref.push({ note, staticJ, harmonic });
        }
        if (unit.length) { units.push({ notes: unit }); refs.push(ref); }
    }, bars);
    const plan = planFingering({ units, player, capo, maxFret: MAX_FRET });
    const droppedNotes = new Set();
    plan.units.forEach((placed, ui) => {
        placed.forEach((p, q) => {
            const { note, staticJ, harmonic } = refs[ui][q];
            if (p.dropped) {
                droppedNotes.add(note);
                return;
            }
            note.string = m - p.j;
            // AlphaTab stores frets relative to the capo
            note.fret = p.fret;
            note._adaptNew = { j: p.j, fret: p.fret + capo };
            summary.notes++;
            if (harmonic) summary.harmonics++;
            else if (p.j !== staticJ) summary.remapped++;
            if (p.shift !== 0 || p.parked) summary.unplayable++;
        });
    });
    if (droppedNotes.size) {
        unlinkDroppedNotes(droppedNotes);
        for (const bar of (bars || [])) {
            for (const voice of (bar.voices || [])) {
                for (const beat of (voice.beats || [])) {
                    if (!beat.notes?.some(n => droppedNotes.has(n))) continue;
                    beat._adaptOrigNotes = [...beat.notes];
                    beat.notes = beat.notes.filter(n => !droppedNotes.has(n));
                }
            }
        }
    }

    retune(track, staff, tuning, capo);

    return { ...summary, dropped: droppedNotes.size, capo, advice, from: orig.tunings, to: player, placed: true };
}

/**
 * "Shift my NAM": how far the guitar rig shifts the player's sound for this tab. Tunings are open strings, highest
 * first, matched from the top. Strings that differ from the common shift are the player's to retune. When the tab goes
 * lower than the guitar can then reach (it has strings the guitar lacks), the whole guitar is shifted down to the tab's
 * lowest string instead, and the tab needs refingering for it. There is no step in between: a sound is at the guitar's
 * own tuning or at the one it stands in for.
 */
export function soundFit(guitar, tab, lowest) {
    const shared = Math.min(guitar.length, tab.length);
    const offsets = Array.from({ length: shared }, (_, i) => tab[i] - guitar[i]);
    const count = (x) => offsets.filter((o) => o === x).length;
    const common = offsets.reduce((best, o) => (count(o) > count(best) || (count(o) === count(best) && Math.abs(o) < Math.abs(best)) ? o : best), offsets[0] || 0);
    const reach = Math.min(...guitar.map((open, i) => (i < shared ? tab[i] : open + common)));
    if (lowest < reach) return { semitones: Math.max(-12, Math.min(common, Math.min(...tab) - Math.min(...guitar))), retune: [], refinger: true };
    return { semitones: common, retune: offsets.flatMap((o, i) => (o === common ? [] : [[i + 1, o - common]])), refinger: false };
}

/** The staves to listen to. Vocals are often written on strings too, so guitar sounds are taken first. */
function guitarStaves(staves) {
    const guitars = staves.filter(({ track }) => track.playbackInfo?.program >= 24 && track.playbackInfo?.program <= 31);
    return guitars.length ? guitars : staves;
}

/** The pitches a staff plays, over all or some bars. */
function pitchesOf(staff, from = 0, to = Infinity) {
    const tunings = staff.stringTuning.tunings || [];
    const out = [];
    forEachNote(staff, (beat, notes) => {
        for (const n of notes) {
            if (isStringedNote(n) && n.string >= 1 && n.string <= tunings.length) out.push(tunings[tunings.length - n.string] + n.fret + (staff.capo || 0));
        }
    }, staff.bars.slice(from, to + 1));
    return out;
}

/** The tab's side of soundFit: the tuning of the guitar staff that goes lowest, and how low that is. */
function lowestOfScore(score, instrumentMode) {
    let low = null;
    for (const { staff } of guitarStaves(getPitchedStaves(score, instrumentMode))) {
        const note = pitchesOf(staff).reduce((a, b) => Math.min(a, b), Infinity);
        if (note !== Infinity && (!low || note < low.lowest)) low = { tunings: [...staff.stringTuning.tunings], lowest: note };
    }
    return low;
}

/** How long each written bar lasts, at the tempo it starts in. */
function barLengths(score, count) {
    let bpm = Number(score.tempo) || 120;
    return Array.from({ length: count }, (_, i) => {
        const bar = score.masterBars?.[i];
        const tempos = bar?.tempoAutomations || [];
        const first = tempos.find((t) => !t.ratioPosition);
        if (Number(first?.value) > 0) bpm = Number(first.value);
        const ms = (bar?.calculateDuration?.() || 4 * 960) / 960 * 60000 / bpm;
        const last = tempos[tempos.length - 1];
        if (Number(last?.value) > 0) bpm = Number(last.value);
        return ms;
    });
}

/**
 * Whether a note marked let ring is still sounding when the next bar starts: nothing takes its string, and the next
 * bar goes on letting ring (a bar that starts without it ends the ringing).
 */
function ringsOn(staff, bar) {
    if (!staff.bars[bar] || !staff.bars[bar + 1]) return false;
    const held = new Map(); // string -> whether its last note rings
    forEachMoment(staff, (notes) => { for (const n of notes) held.set(n.string, Boolean(n.isLetRing)); }, [staff.bars[bar]]);
    let first = null;
    forEachMoment(staff, (notes) => { first ||= notes; }, [staff.bars[bar + 1]]);
    if (!first?.some((n) => n.isLetRing)) return false;
    return [...held].some(([string, rings]) => rings && !first.some((n) => n.string === string));
}

/**
 * Which written bars are played shifted: those that need it; any bar a note is tied or left ringing into or out of a
 * shifted one, since a sounding note cannot change pitch; and the gaps between two shifted ones that are not worth
 * leaving the shift for (holdThroughGaps). `lengths` is in ms per bar, and `keeps` says whether a bar plays much the
 * same shifted.
 */
function barsToShift(staves, needed, lengths, keeps) {
    const count = needed.length;
    const shift = [...needed];
    const barOf = new Map(), ties = [];
    for (const { staff } of staves) {
        staff.bars.forEach((bar, i) => forEachNote(staff, (beat, notes) => {
            for (const note of notes) {
                barOf.set(note, i);
                if (note.isTieDestination && note.tieOrigin) ties.push([note.tieOrigin, i]);
            }
        }, [bar]));
    }
    const rings = [];
    for (let bar = 0; bar + 1 < count; bar++) if (staves.some(({ staff }) => ringsOn(staff, bar))) rings.push(bar);
    for (let spread = true; spread;) {
        spread = false;
        holdThroughGaps(shift, lengths, keeps);
        for (const bar of rings) {
            if (shift[bar] === shift[bar + 1]) continue;
            shift[bar] = shift[bar + 1] = true;
            spread = true;
        }
        for (const [origin, to] of ties) {
            const from = barOf.get(origin);
            if (from === undefined || shift[from] === shift[to]) continue;
            shift[from] = shift[to] = true;
            spread = true;
        }
    }
    return shift;
}

const SHORTEST_GAP = 2000; // ms out of the shift that are worth changing twice for
const LONGEST_HOLD = 8000; // ms it is held between two low parts when leaving it gains nothing

function holdThroughGaps(shift, lengths, keeps) {
    let last = -1; // the last bar shifted
    shift.forEach((on, bar) => {
        if (!on) return;
        if (last >= 0 && bar > last + 1) {
            const gap = lengths.slice(last + 1, bar).reduce((a, b) => a + b, 0);
            const free = () => lengths.slice(last + 1, bar).every((_, i) => keeps(last + 1 + i));
            if (gap <= SHORTEST_GAP || (gap <= LONGEST_HOLD && free())) shift.fill(true, last + 1, bar);
        }
        last = bar;
    });
}

const SAME_HAND = 2; // frets a note may move and still be played much as written

/** Whether every note of a bar stays on its string, counted from the lowest, and near its fret on a guitar tuned to `midi`. */
function keepsPlace(staff, bar, midi) {
    const tab = staff.stringTuning.tunings;
    let keeps = true;
    forEachNote(staff, (beat, notes) => {
        for (const n of notes) {
            if (!isStringedNote(n) || n.string < 1 || n.string > tab.length) continue;
            const fret = tab[tab.length - n.string] + n.fret + (staff.capo || 0) - midi[midi.length - n.string];
            keeps &&= fret >= 0 && fret <= MAX_FRET && Math.abs(fret - n.fret) <= SAME_HAND;
        }
    }, staff.bars.slice(bar, bar + 1));
    return keeps;
}

/**
 * Has a note's pitch counted from a tuning `by` semitones off its staff's: AlphaTab keeps one tuning for a whole staff,
 * and a section played with the sound shifted further has frets for another.
 */
function shiftNote(note, by) {
    let proto = Object.getPrototypeOf(note), base = null;
    while (proto && !base) { base = Object.getOwnPropertyDescriptor(proto, 'stringTuning')?.get; proto = Object.getPrototypeOf(proto); }
    if (!base) return;
    Object.defineProperty(note, 'stringTuning', { configurable: true, get() { return base.call(this) + by; } });
    note._adaptShifted = true;
}

const pitchedStaves = (score, instrumentMode) => getPitchedStaves(score, instrumentMode).filter(({ staff }) => staff.stringTuning.tunings?.length);
const barCount = (staves) => Math.max(0, ...staves.map(({ staff }) => staff.bars.length));

/**
 * Shifts only the passages that need it, for NAM Rig and a pitch pedal alike. All the guitars count, on screen or not.
 * The guitar sounds `common` semitones off its tuning, and `down` in the bars with notes that are `tooLow` without it
 * and that it brings into reach. Null when there are none.
 */
function adaptWhereNeeded(score, staves, guitar, { common, down, tooLow }) {
    const heard = guitarStaves(staves);
    const shifted = guitar.midi.map((open) => open + down);
    const bottom = Math.min(...shifted);
    const count = barCount(staves);
    const needed = Array.from({ length: count }, (_, bar) => heard.some(({ staff }) => pitchesOf(staff, bar, bar).some((pitch) => pitch >= bottom && tooLow(pitch))));
    if (!needed.includes(true)) return null;
    const keeps = (bar) => heard.every(({ staff }) => keepsPlace(staff, bar, shifted));
    return adaptByBars(staves, guitar, barsToShift(heard, needed, barLengths(score, count), keeps), common, down);
}

/** "Shift only where needed": the sound keeps the guitar's common shift, and goes down to the tab's tuning for the low passages. */
function adaptForRig(score, guitar, instrumentMode, low) {
    const common = soundFit(guitar.midi, low.tunings, Infinity).semitones;
    const down = soundFit(guitar.midi, low.tunings, low.lowest).semitones;
    const tooLow = (pitch) => soundFit(guitar.midi, low.tunings, pitch).refinger;
    const summary = adaptWhereNeeded(score, pitchedStaves(score, instrumentMode), guitar, { common, down, tooLow });
    return summary && { ...summary, from: low.tunings, soundShift: common, retune: [], refingered: true };
}

/**
 * "Shift Frets" with a pitch pedal: the guitar stays in its tuning, and the player presses the pedal for the low
 * passages.
 */
function adaptForPedal(score, guitar, instrumentMode, low, down) {
    const open = Math.min(...guitar.midi);
    const summary = adaptWhereNeeded(score, pitchedStaves(score, instrumentMode), guitar, { common: 0, down, tooLow: (pitch) => pitch < open });
    return summary && { ...summary, from: low.tunings, pedal: down };
}

/** Writes each bar for the guitar `common` semitones off its tuning, or `down` where needed. Bars whose strings it has are left as written. */
function adaptByBars(staves, guitar, needed, common, down) {
    const shifts = needed.map((need) => (need ? down : common));
    const stretches = [];
    shifts.forEach((semitones, bar) => {
        const last = stretches[stretches.length - 1];
        if (last?.semitones === semitones) last.to = bar;
        else stretches.push({ from: bar, to: bar, semitones });
    });

    const total = { notes: 0, remapped: 0, unplayable: 0, harmonics: 0, dropped: 0 };
    for (const { track, staff } of staves) {
        const tab = [...staff.stringTuning.tunings];
        staff._adaptOrig = { tunings: tab, capo: staff.capo || 0, name: staff.stringTuning.name || '' };
        forEachNote(staff, (beat, notes) => {
            for (const note of notes) {
                if (isStringedNote(note)) note._adaptOrig = { string: note.string, fret: note.fret, style: note.style };
            }
        });
        for (const semitones of new Set(shifts)) {
            const bars = staff.bars.filter((_, i) => shifts[i] === semitones);
            const midi = guitar.midi.map((n) => n + semitones);
            const moved = [];
            // A bar that lies on the strings the guitar has stays as the tab writes it
            const rest = bars.filter((bar) => {
                let fits = !staff._adaptOrig.capo;
                const notes = [];
                forEachNote(staff, (beat, list) => notes.push(...list.filter(isStringedNote)), [bar]);
                fits &&= notes.every((n) => tab.length - n.string < midi.length && tab[tab.length - n.string] === midi[tab.length - n.string]);
                if (fits) for (const n of notes) { n.string += midi.length - tab.length; total.notes++; }
                return !fits;
            });
            if (rest.length) {
                const result = adaptStaff(track, staff, { method: 'shift' }, { shortName: guitar.shortName, midi }, rest);
                for (const key of Object.keys(total)) total[key] += result[key];
            }
            forEachNote(staff, (beat, list) => moved.push(...list.filter(isStringedNote)), bars);
            if (semitones !== common) for (const note of moved) shiftNote(note, semitones - common);
        }
        const player = guitar.midi.map((n) => n + common);
        staff.stringTuning.tunings = [...player];
        staff.stringTuning.name = guitar.shortName;
        if (typeof staff.stringTuning.finish === 'function') staff.stringTuning.finish();
        staff.capo = 0;
        if (Array.isArray(track.tuning)) track.tuning = [...player];
    }
    const shifted = stretches.filter((s) => s.semitones !== common);
    return { ...total, capo: 0, to: guitar.midi, sections: shifted };
}

/**
 * Applies (or, with a null pref, removes) the adaptation on every pitched staff of the active
 * instrument. Returns a summary of what changed, or null when nothing was adapted.
 */
export function applyScoreAdaptation(score, pref, instrumentMode = getInstrumentMode()) {
    if (!score || !Array.isArray(score.tracks)) return null;
    restoreScoreAdaptation(score, instrumentMode);
    let tuning = pref?.enabled ? findAdaptTuning(pref.tuningName) : null;
    if (!tuning) return null;

    // 'sound': the guitar rig shifts the player's sound (rig/rig.js). The tab stays as written unless it goes too low
    let sound = null;
    if (pref.method === 'sound') {
        const low = lowestOfScore(score, instrumentMode);
        if (!low) return null;
        const fit = soundFit(tuning.midi, low.tunings, low.lowest);
        sound = { soundShift: fit.semitones, retune: fit.retune, refingered: fit.refinger };
        if (!fit.refinger) return { notes: 0, remapped: 0, unplayable: 0, harmonics: 0, capo: 0, from: low.tunings, to: low.tunings, ...sound };
        const byBar = pref.sections && adaptForRig(score, tuning, instrumentMode, low);
        if (byBar) return byBar;
        // Refinger for the guitar as it will sound
        tuning = { shortName: `${tuning.shortName}, down ${-fit.semitones}`, midi: tuning.midi.map((m) => m + fit.semitones) };
        pref = { ...pref, method: 'shift', useCapo: false };
    }

    // What to set a pitch pedal to, when the tab goes below the guitar
    let pedalFor = null;
    if (pref.method === 'shift') {
        const low = lowestOfScore(score, instrumentMode);
        const bottom = Math.min(...tuning.midi);
        if (low && low.lowest < bottom) {
            const semitones = soundFit(tuning.midi, low.tunings, low.lowest).semitones;
            // A tab whose top strings match can come out with a shift that stops short of its lowest note
            const reach = Math.max(-12, Math.min(semitones, low.lowest - bottom));
            pedalFor = { semitones: reach, all: low.lowest >= bottom + reach };
            const summary = usesPedal(pref) && adaptForPedal(score, tuning, instrumentMode, low, reach);
            if (summary) return { ...summary, pedalFor };
        }
    }

    const total = { notes: 0, remapped: 0, unplayable: 0, harmonics: 0, dropped: 0, capo: 0, from: null, to: tuning.midi, ...(pedalFor && { pedalFor }) };
    let adapted = false;
    const semitones = pref.method === 'transpose' ? transposeInterval(score, instrumentMode, tuning.midi) : 0;
    let placed = false;
    const adaptedStaves = new Set();
    const staves = getPitchedStaves(score, instrumentMode);
    const heard = new Set(guitarStaves(staves).map(({ staff }) => staff));
    const advice = [];
    for (const { track, staff } of staves) {
        const tunings = Array.isArray(staff.stringTuning.tunings) ? [...staff.stringTuning.tunings] : [];
        if (tunings.length === 0) continue;
        staff._adaptOrig = { tunings, capo: staff.capo || 0, name: staff.stringTuning.name || '' };
        forEachNote(staff, (beat, notes) => {
            for (const note of notes) {
                if (isStringedNote(note)) note._adaptOrig = { string: note.string, fret: note.fret, style: note.style };
            }
        });
        const result = adaptStaff(track, staff, pref, tuning, staff.bars, semitones);
        total.notes += result.notes;
        total.remapped += result.remapped;
        total.unplayable += result.unplayable;
        total.harmonics += result.harmonics;
        total.dropped += result.dropped || 0;
        if (heard.has(staff)) {
            total.capo = Math.max(total.capo, result.capo);
            if (result.advice) advice.push(result.advice);
        }
        total.from = total.from || result.from;
        placed ||= Boolean(result.placed);
        adaptedStaves.add(staff);
        adapted = true;
    }
    if (advice.length) {
        const fret = Math.max(...advice.map((a) => a.fret));
        total.capoFor = { fret, all: advice.every((a) => a.all && a.fret === fret), fits: advice.every((a) => a.fits) };
    }
    if (adapted && pref.method === 'transpose') transposeRemainingStaves(score, adaptedStaves, semitones);
    return adapted ? { ...total, ...sound, ...(pref.method === 'transpose' && { transpose: semitones, placed }) } : null;
}
