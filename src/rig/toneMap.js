// toneMap.js
// Which preset each bar of a tab wants: clean, rhythm or lead. Pure: no DOM; `describeTrack` reads an AlphaTab score.
// The person playing follows one main part made from every guitar track, not any single track (`mainPart`).
// Two questions, asked apart: clean or driven, and rhythm or lead. The strongest evidence wins: the file's own sound
// names, then programs and written words, then the track's name, then how the notes are played.

import { cleanProgramForSoundName } from '../gpProcessor/gpSoundHints.js';
import { sectionKind } from '../gpProcessor/sectionKinds.js';

export const SLOTS = ['Clean', 'Rhythm', 'Lead']; // the rig's presets, in this order
export const CLEAN = 0;
export const RHYTHM = 1;
export const LEAD = 2;

const DRIVEN = /dist|overdr|crunch|drive|fuzz|high.?gain|metal/i;
const LEAD_WORDS = /\b(solo|lead)\b/i;
const RHYTHM_WORDS = /\brhythm\b/i;
// Someone else's solo: the guitars are not soloing there
const OTHERS_SOLO = /\b(organ|synth|keys?|keyboards?|piano|bass|drums?|sax\w*|violin|flute|vocals?)\b[^,&+]*\bsolo\b/i;
const INSTRUMENT_AUTOMATION = 2; // AlphaTab AutomationType.Instrument
const SHORTEST_GUESS = 2; // bars: a shorter guessed change is a fill, not a new part

/** 'clean', 'driven' or null when the name says neither. */
export function gainOfName(name) {
    if (!name) return null;
    if (DRIVEN.test(name)) return 'driven';
    return cleanProgramForSoundName(name) !== null || /acoustic/i.test(name) ? 'clean' : null;
}

export function gainOfProgram(program) {
    if (program >= 24 && program <= 27) return 'clean';
    return program === 29 || program === 30 ? 'driven' : null;
}

/** Lead or rhythm from how one bar is played. */
export function roleOfNotes(s) {
    if (!s || !s.noteBeats) return null;
    if (s.palmMute > 0.3 || s.chords > 0.4 || s.letRing > 0.5) return 'rhythm';
    let score = 0;
    if (s.singles > 0.85) score += 1;
    if (s.fret >= 10) score += 1;
    if (s.expression >= 2) score += 1;
    if (s.density >= 3 && s.fret >= 7) score += 1;
    return score >= 3 ? 'lead' : 'rhythm'; // lean to rhythm when unsure
}

/**
 * @param {{name: string, sound: string, program: number, bars: Array<{section: ?string, sounds: string[],
 *   programs: number[], words: string[], notes: object}>}} track
 * @returns {Array<{slot: number, why: string, section: string}>} one entry per bar
 */
export function classify(track) {
    let gain = gainOfName(track.sound);
    let gainWhy = 'sound name';
    if (!gain) { gain = gainOfName(track.name); gainWhy = 'track name'; }
    if (!gain) { gain = gainOfProgram(track.program); gainWhy = 'instrument'; }
    if (!gain) { gain = 'driven'; gainWhy = 'guess'; }
    // A part named for both ("Lead / Rhythm Extras") plays either, so the name says neither
    const [namedLead, namedRhythm] = [LEAD_WORDS.test(track.name), RHYTHM_WORDS.test(track.name)];
    const trackRole = namedLead === namedRhythm ? null : namedLead ? 'lead' : 'rhythm';
    let marked = null; // a solo named by a section or a note above the staff, up to the next section
    let soundRole = LEAD_WORDS.test(track.sound || '') ? 'lead' : null;
    let section = '';
    let asked = null; // clean or driven as written above the staff, up to the next section
    const out = track.bars.map((bar) => {
        const words = bar.words.join(' ');
        if (bar.section !== null) {
            section = bar.section;
            asked = null;
            marked = isGuitarSolo(section) ? 'lead' : null;
        }
        const named = bar.sounds[bar.sounds.length - 1];
        const program = bar.programs[bar.programs.length - 1];
        const written = `${bar.section || ''} ${words}`;
        if (named !== undefined) {
            soundRole = LEAD_WORDS.test(named) ? 'lead' : null;
            if (gainOfName(named)) { gain = gainOfName(named); gainWhy = 'sound name'; }
            else if (gainOfProgram(program)) { gain = gainOfProgram(program); gainWhy = 'instrument'; }
        } else if (gainOfProgram(program)) {
            gain = gainOfProgram(program); gainWhy = 'instrument';
        }
        if (gainOfName(written)) asked = gainOfName(written);
        else if (named !== undefined || program !== undefined) asked = null;
        if (LEAD_WORDS.test(words)) marked = 'lead';
        else if (RHYTHM_WORDS.test(words)) marked = null;

        if ((asked || gain) === 'clean') return { slot: CLEAN, why: asked ? 'written in the tab' : gainWhy, section };
        // A part called rhythm keeps playing rhythm under someone else's solo; only a note above its own staff says not
        if (trackRole === 'rhythm' && !LEAD_WORDS.test(words)) return { slot: RHYTHM, why: 'track name', section };
        if (marked || soundRole) return { slot: LEAD, why: marked ? 'marked as a solo' : 'sound name', section };
        const role = roleOfNotes(bar.notes);
        // A part called lead plays riffs too: palm mutes and chords are still rhythm
        if (trackRole === 'lead') {
            const riff = bar.notes?.palmMute > 0.3 || bar.notes?.chords > 0.4;
            return { slot: role === null ? null : riff ? RHYTHM : LEAD, why: riff ? 'guessed from the notes' : 'track name', section };
        }
        // An empty bar keeps whatever came before
        return { slot: role === null ? null : role === 'lead' ? LEAD : RHYTHM, why: 'guessed from the notes', section };
    });
    let last = out.find((b) => b.slot !== null)?.slot ?? RHYTHM;
    for (const b of out) {
        if (b.slot === null) b.slot = last;
        last = b.slot;
    }
    smooth(out, track.bars);
    return out;
}

const isGuitarSolo = (section) => !OTHERS_SOLO.test(section) && (sectionKind(section)?.family === 'solo' || LEAD_WORDS.test(section));

/**
 * The part to play, from all the guitars: lead while any of them solos, else rhythm while any of them is driven,
 * else clean. A track only counts in the bars where it has notes.
 * @param {Array<Parameters<typeof classify>[0]>} tracks
 */
export function mainPart(tracks) {
    // A track called lead is not soloing all song: only solos and the notes themselves say when
    const maps = tracks.map((t) => classify(RHYTHM_WORDS.test(t.name) ? t : { ...t, name: t.name.replace(/\blead\b/ig, '') }));
    const bars = tracks[0]?.bars || [];
    let section = '';
    const out = bars.map((bar, i) => {
        if (bar.section !== null) section = bar.section;
        const playing = maps.filter((_, t) => sounding(tracks[t], i) && !(bar.section !== null && ringingOut(tracks, t, i))).map((map) => map[i]);
        const best = playing.reduce((a, b) => (!a || b.slot > a.slot ? b : a), null);
        if (best?.slot === RHYTHM && (melodyOver(tracks, i) || linesOverClean(tracks, maps, i))) return { slot: LEAD, why: 'guessed from the notes', section };
        return best ? { slot: best.slot, why: best.why, section } : { slot: null, why: 'nobody playing', section };
    });
    let last = out.find((b) => b.slot !== null)?.slot ?? CLEAN;
    for (const b of out) {
        if (b.slot === null) b.slot = last;
        last = b.slot;
    }
    // A solo section stays lead through the bars where the soloist takes a breath
    for (let start = 0; start < out.length;) {
        let end = start + 1;
        while (end < out.length && bars[end].section === null) end++;
        const lead = isGuitarSolo(out[start].section) && out.slice(start, end).find((b) => b.slot === LEAD);
        if (lead) for (let i = start; i < end; i++) out[i] = { ...lead, section: out[i].section };
        start = end;
    }
    smooth(out, bars);
    return out;
}

const sounding = (track, i) => Boolean(track.bars[i]?.notes?.noteBeats);

/** A last chord left ringing while another guitar comes in: the player has already moved on to the new part. */
function ringingOut(tracks, t, i) {
    const own = tracks[t];
    return own.bars[i].notes.noteBeats === 1 && sounding(own, i - 1) && !sounding(own, i + 1)
        && tracks.some((other) => sounding(other, i) && !sounding(other, i - 1));
}

/** A single line, not chugged: what a melody is played as. */
const line = (n) => n?.singles > 0.85 && n.palmMute <= 0.3;

/**
 * One guitar stays clean and every driven one plays a single line over it: the melody, whatever those parts are called.
 */
function linesOverClean(tracks, maps, i) {
    const playing = tracks.map((t, k) => ({ notes: t.bars[i]?.notes, slot: maps[k][i].slot })).filter((t) => t.notes?.noteBeats);
    const driven = playing.filter((t) => t.slot !== CLEAN);
    return driven.length > 0 && driven.length < playing.length && driven.every((t) => line(t.notes));
}

/**
 * A guitar playing a single-note line high up the neck, an octave or more over another guitar: a melody, though it has
 * none of a solo's bends or speed. A part called rhythm is not one.
 */
function melodyOver(tracks, i) {
    const playing = tracks.map((t) => ({ name: t.name, notes: t.bars[i]?.notes })).filter((t) => t.notes?.noteBeats);
    return playing.some(({ name, notes: n }) => !RHYTHM_WORDS.test(name) && gainOfName(name) !== 'clean'
        && n.singles > 0.85 && n.palmMute <= 0.3 && n.fret >= 10 && n.density >= 1
        && playing.some((other) => other.notes.pitch <= n.pitch - 12));
}

/** Guessed runs shorter than a part take the preset before them, unless a section starts there. */
function smooth(out, bars) {
    // A solo that holds back for one bar, still a single line, is still the solo
    for (let i = 1; i + 1 < out.length; i++) {
        if (out[i].why === 'guessed from the notes' && out[i].slot === RHYTHM && line(bars[i].notes) && bars[i].section === null && bars[i + 1].section === null
            && out[i - 1].slot === LEAD && out[i + 1].slot === LEAD) out[i] = { ...out[i], slot: LEAD };
    }
    for (let start = 1; start < out.length;) {
        let end = start + 1;
        while (end < out.length && out[end].slot === out[start].slot) end++;
        const guessed = out[start].why === 'guessed from the notes';
        // Only lead against rhythm is ever a guess: clean against driven comes from the file
        const bothDriven = out[start].slot !== CLEAN && out[start - 1].slot !== CLEAN;
        if (guessed && bothDriven && end - start < SHORTEST_GUESS && bars[start].section === null) {
            for (let i = start; i < end; i++) out[i] = { ...out[i], slot: out[start - 1].slot };
        }
        start = end;
    }
}

/** Runs of bars (1-based) with the same preset in the same section, with the person's corrections applied. */
export function ranges(map, corrections = {}) {
    const out = [];
    map.forEach((bar, i) => {
        const corrected = corrections[i + 1];
        const slot = corrected ?? bar.slot;
        const why = corrected === undefined ? bar.why : 'your choice';
        const last = out[out.length - 1];
        if (last && last.slot === slot && last.section === bar.section && (last.why === 'your choice') === (why === 'your choice')) {
            last.to = i + 1;
        } else {
            out.push({ from: i + 1, to: i + 1, slot, why, section: bar.section });
        }
    });
    return out;
}

function statsOfBar(bar) {
    const beats = bar.voices.flatMap((v) => v.beats).filter((b) => !b.isRest && b.notes?.length);
    if (!beats.length) return { noteBeats: 0 };
    const notes = beats.flatMap((b) => b.notes);
    const frets = notes.map((n) => n.fret).sort((a, b) => a - b);
    const pitches = notes.map((n) => n.realValue).sort((a, b) => a - b);
    const share = (list, test) => list.filter(test).length / list.length;
    const mb = bar.masterBar;
    const quarters = (mb?.timeSignatureNumerator || 4) * 4 / (mb?.timeSignatureDenominator || 4);
    return {
        noteBeats: beats.length,
        singles: share(beats, (b) => b.notes.length === 1),
        chords: share(beats, (b) => b.notes.length >= 3),
        fret: frets[Math.floor(frets.length / 2)],
        pitch: pitches[Math.floor(pitches.length / 2)],
        expression: notes.filter((n) => n.bendType || n.vibrato).length + beats.filter((b) => b.vibrato).length,
        density: beats.length / quarters,
        palmMute: share(notes, (n) => n.isPalmMute),
        letRing: share(notes, (n) => n.isLetRing)
    };
}

/** What `classify` needs from one track of an AlphaTab score. */
export function describeTrack(score, track) {
    const hints = score.soundHints?.[track.index];
    const staff = track.staves.find((s) => !s.isPercussion) || track.staves[0];
    return {
        name: track.name || '',
        sound: hints?.[0]?.name || '',
        program: track.originalProgram ?? track.playbackInfo?.program,
        bars: staff.bars.map((bar, i) => {
            const mb = score.masterBars[i];
            const beats = bar.voices.flatMap((v) => v.beats);
            return {
                section: mb?.section ? (mb.section.text || mb.section.marker || '') : null,
                sounds: (hints?.changes || []).filter((c) => c.bar === i).map((c) => c.name),
                programs: beats.flatMap((b) => (b.automations || []).filter((a) => a.type === INSTRUMENT_AUTOMATION).map((a) => a.originalValue ?? a.value)),
                words: beats.map((b) => b.text).filter(Boolean),
                notes: statsOfBar(bar)
            };
        })
    };
}
