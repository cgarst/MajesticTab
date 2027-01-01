// fingeringPlanner.js
// Chooses a string for every note when a tab is re-fingered for another guitar, so the whole phrase stays playable.
// Pure: no AlphaTab objects, no DOM. tabAdapter.js builds the input and writes the answer back to the score.
//
// Notes are grouped into units (one unit = notes that sound together). The planner picks one fingering per unit
// with a Viterbi search whose state is the hand position (the lowest fretted fret; open strings do not move the hand,
// so an all-open unit carries the position through). What it costs:
//   - a chord that spans more than a few frets
//   - moving the hand between units
//   - drifting from the hand position the source tab had (up the neck more than down, after a change of tuning)
//   - leaving the string the tab used (small, so untouched notes stay as written)
//   - fretting a note the tab played open, when the guitar has that open string
//   - leaving out one of two notes at the same pitch, or inner notes of a big chord that got harder than it was written
//   - a chord that needs extra barres, or sits past fret 12 when the tab had it lower
//   - taking the string of a note that should still be ringing
//   - folding a note by octaves when nothing fits (more for the lowest note)
//   - breaking a tie, slide or hammer-on that should stay on one string (found by repeating the search)
// Frets in and out are relative to the capo: 0 is the open string, or the capo itself.

const MOVE_COST = 6;
const MAX_SPAN = 5; // frets between the lowest and highest finger
const HIGH_FRET = 15; // past here, chords are not played unless the tab itself goes there
const HIGH_COST = 40;
const SKIP_COST = 40; // a string left out in the middle of a chord that was written on neighbouring ones
const OPEN_FROM_FRETTED_COST = 12;
const OPEN_LOST_COST = 24;
const UNISON_COST = 30;
const INNER_DOUBLED_COST = 45; // an inner chord note left out, when another octave of it stays
const INNER_COST = 50;
const SECOND_INNER_COST = 30; // on top, when two go
const BIG_CHORD = 5; // only chords of this many notes may lose inner ones
const FINGER_COST = 8; // per finger a big chord takes
const MUTE_COST = 15; // a string muted inside a big chord that lost two inner notes
const BARRE_COST = 12;
const UP_NECK_FRET = 12;
const UP_NECK_COST = 8;
const RING_COST = 20;
const RING_UNITS = 8; // how many units on a ringing note is looked after
const SRC_POS_COST = 4; // per fret the hand sits above where the tab had it
const SRC_BELOW_COST = 2; // below, when the tab's own strings would push the hand up the neck: take the next string instead
const LINK_COST = 300;
const PARK_COST = 1000;
const LOWEST_FOLD_COST = 120;
const FOLD_COST = new Map([[0, 0], [12, 80], [-12, 80], [24, 200], [-24, 200]]);
const MAX_ENUM = 4000;
const MAX_CANDIDATES = 120;
const LINK_PASSES = 3;

function stringJumpCost(pj, j, m) {
    if (pj >= m || j >= m) return 0;
    const d = Math.abs(pj - j);
    if (d === 0) return 0;
    if (d === 1) return 1;
    return 6 * (d - 1);
}

function spanCost(span) {
    if (span <= 2) return 0;
    if (span === 3) return 4;
    if (span === 4) return 12;
    if (span === 5) return 90;
    return 150 * (span - 4);
}

/**
 * The chord with as few notes left out as brings it under a hand. The bass stays; a note another one doubles goes first.
 */
function thinned(gen, notes, reachable) {
    const bass = Math.min(...notes.map((n) => n.pitch));
    const spare = notes.flatMap((n, i) => (n.fixed || n.pitch === bass ? [] : [i]));
    const subsets = (k, from = 0) => (k ? spare.slice(from).flatMap((i, at) => subsets(k - 1, from + at + 1).map((rest) => [i, ...rest])) : [[]]);
    for (let k = 1; k <= Math.min(spare.length, notes.length - 2); k++) {
        const out = [];
        for (const left of subsets(k)) {
            const kept = notes.filter((_, i) => !left.includes(i));
            const cost = left.reduce((sum, i) => sum + (kept.some((n) => (notes[i].pitch - n.pitch) % 12 === 0) ? 40 : 90), 0);
            for (const found of gen([0], 0, kept)) {
                let next = 0;
                const c = notes.map((_, i) => (left.includes(i) ? { j: -1, fret: -1, shift: 0, dropped: true } : found.c[next++]));
                if (reachable({ c })) out.push({ c, pen: found.pen + cost });
            }
        }
        if (out.length) return out;
    }
    return [];
}

/** Fingers a shape takes, when only the first one lies flat across neighbouring strings. */
const fingersOf = (c) => {
    const f = c.filter((x) => x.fret > 0 && !x.dropped).map((x) => x.fret);
    return f.length ? 1 + f.filter((x) => x > Math.min(...f)).length : 0;
};

/** How hard a shape is to hold, wherever on the neck it is: its stretch, and the barres needed when fingers run out. */
function effort(c) {
    const on = c.filter((x) => x.fret >= 0 && !x.dropped).sort((a, b) => a.j - b.j);
    const fretted = on.filter((x) => x.fret > 0);
    if (fretted.length < 2) return 0;
    const low = Math.min(...fretted.map((x) => x.fret));
    const barres = []; // the strings in a row one finger can hold at a fret; a lower or open string between them ends it
    for (const fret of new Set(fretted.map((x) => x.fret))) {
        let held = false;
        for (const x of on) {
            if (x.fret === fret) { if (!held) barres.push(fret); held = true; } else if (x.fret < fret) held = false;
        }
    }
    const apart = barres.filter((f) => f === low).length + fretted.filter((x) => x.fret > low).length; // only the first finger lies flat
    const split = barres.length - new Set(barres).size;
    return spanCost(Math.max(...fretted.map((x) => x.fret)) - low)
        + (apart > 4 ? BARRE_COST * (apart - 4 + split) : 0) + 60 * Math.max(0, barres.length - 4);
}

/** Strings passed over between a chord's outermost ones. */
const skipped = (strings) => (strings.length ? Math.max(...strings) - Math.min(...strings) + 1 - new Set(strings).size : 0);

function shiftCost(d) {
    return d <= 4 ? 3 * d : 12 + 6 * (d - 4);
}

function frettedOf(cands, notes) {
    const out = [];
    cands.forEach((c, q) => { if (c.fret > 0 && !notes[q].fixed) out.push(c.fret); });
    return out;
}

/**
 * @param {object} input
 * @param {Array<{notes: Array<{pitch:number, staticJ:number, srcFretted?:boolean, fixed?:{j:number,fret:number}, id?:any, linkId?:any}>}>} input.units
 *   pitch is the MIDI pitch to sound; staticJ the string index (0 = highest) the tab alignment would use; srcFretted
 *   says the source note was fretted; fixed pins a note (harmonics); linkId is the id of a note this one is tied to,
 *   slid from or hammered from; srcFret is the fret the tab wrote it at
 *   and srcJ the string, in the tab's own count; rings says it is to ring on over the notes after it.
 * @param {number[]} input.player MIDI pitch of each open string, highest first
 * A chord no hand would play where its exact pitches fall is voiced lower, or without its upper notes. One with more
 * notes than the guitar has strings loses the spare ones, and one of two notes at the same pitch may go.
 * @returns {{units: Array<Array<{j:number, fret:number, shift:number, dropped?:boolean, parked:boolean}>>, folded:number}}
 */
export function planFingering({ units, player, capo = 0, maxFret = 24 }) {
    const m = player.length;
    const S = m + 1;
    const minPitch = m > 0 ? player[m - 1] + capo : 0;
    const maxRel = Math.max(0, maxFret - capo);
    const P = maxRel + 1;

    // Drop out-of-range low notes in a chord when an octave above them is already sounded in the same chord
    const droppedPerUnit = units.map((unit) => {
        const notes = unit.notes;
        if (notes.length <= 1) return notes.map(() => false);
        return notes.map((n, q) => !n.fixed && n.pitch < minPitch
            && notes.some((o, oq) => oq !== q && o.pitch > n.pitch && (o.pitch - n.pitch) % 12 === 0));
    });

    // Hand position the tab had (where it was written, else where its own string puts the note here); carried through
    // open-only units
    const srcPos = [];
    const pushedUp = []; // the tab's strings would put these notes higher up than it wrote them
    let carry = null;
    let up = false;
    units.forEach((unit, ui) => {
        const f = [];
        unit.notes.forEach((n, q) => {
            if (droppedPerUnit[ui][q] || !n.srcFretted || n.fixed || n.staticJ < 0 || n.staticJ >= m) return;
            const r = n.srcFret ?? n.pitch - player[n.staticJ] - capo;
            if (r > 0) f.push(r);
        });
        if (f.length) {
            carry = Math.min(...f);
            up = unit.notes.some((n) => n.srcFret !== undefined && n.staticJ >= 0 && n.staticJ < m && n.pitch - player[n.staticJ] - capo > n.srcFret);
        }
        srcPos.push(carry);
        pushedUp.push(up);
    });

    const cands = units.map((unit, ui) => {
        const notes = unit.notes;
        const dropped = droppedPerUnit[ui];
        const activeIdx = [];
        for (let q = 0; q < notes.length; q++) if (!dropped[q]) activeIdx.push(q);
        if (!activeIdx.length) {
            return [{ c: notes.map(() => ({ j: -1, fret: -1, shift: 0, dropped: true })), base: 0, pos: null, singleJ: m, parked: false }];
        }
        const sounding = activeIdx.map(q => notes[q]);
        const activeNotes = sounding;
        const lowest = Math.min(...activeNotes.map(n => n.pitch));

        const gen = (shifts, maxFold, activeNotes = sounding) => {
            const out = [];
            const used = new Set();
            for (const n of activeNotes) if (n.fixed) used.add(n.fixed.j);
            const cur = [];
            const rec = (aq, nf, pen) => {
                if (out.length >= MAX_ENUM) return;
                if (aq === activeNotes.length) { out.push({ c: cur.map(x => ({ ...x })), pen }); return; }
                const n = activeNotes[aq];
                if (n.fixed) {
                    cur.push({ j: n.fixed.j, fret: n.fixed.fret, shift: 0 });
                    rec(aq + 1, nf, pen);
                    cur.pop();
                    return;
                }
                for (const sh of shifts) {
                    const isFold = sh !== 0;
                    if (isFold && nf >= maxFold) continue;
                    for (let j = 0; j < m; j++) {
                        if (used.has(j)) continue;
                        const r = n.pitch + sh - player[j] - capo;
                        if (r < 0 || r > maxRel) continue;
                        used.add(j);
                        cur.push({ j, fret: r, shift: sh });
                        rec(aq + 1, nf + (isFold ? 1 : 0),
                            pen + (FOLD_COST.get(sh) || 0) + (isFold && n.pitch === lowest ? LOWEST_FOLD_COST : 0));
                        cur.pop();
                        used.delete(j);
                    }
                }
            };
            rec(0, 0, 0);
            return out;
        };

        const crowded = activeNotes.length > m;
        let raw = crowded ? [] : gen([0], 0);
        // A stretch no hand makes (and the tab did not ask for) is worse than a note in another octave
        const written = activeNotes.filter((n) => n.srcFretted && !n.fixed && n.staticJ >= 0 && n.staticJ < m).map((n) => n.pitch - player[n.staticJ]);
        const limit = Math.max(MAX_SPAN, written.length ? Math.max(...written) - Math.min(...written) : 0);
        const ceiling = Math.max(HIGH_FRET, ...activeNotes.map((n) => (n.srcFret || 0) + 4));
        const height = (f) => (f.length > 1 ? Math.max(0, Math.max(...f) - ceiling) : 0);
        const reachable = ({ c }) => { const f = frettedOf(c, activeNotes); return !f.length || (Math.max(...f) - Math.min(...f) <= limit && !height(f)); };
        if (crowded) raw = thinned(gen, sounding, reachable);
        if (!raw.length) raw = gen([0, 12, -12, 24, -24], 2);
        if (!raw.length) raw = gen([0, 12, -12, 24, -24], activeNotes.length);
        if (raw.length && !raw.some(reachable)) raw = raw.concat(gen([0, 12, -12], 2).filter(reachable), thinned(gen, sounding, reachable));
        // Nor does a full chord keep every inner note when that makes it harder to hold than the tab had it
        const source = sounding.every((n) => n.srcFret !== undefined && n.srcJ !== undefined)
            ? effort(sounding.map((n) => ({ j: n.srcJ, fret: n.srcFret }))) : Infinity;
        if (sounding.length >= BIG_CHORD && !raw.some((x) => reachable(x) && !x.c.some((p) => p.dropped || p.shift) && effort(x.c) <= source && skipped(x.c.map((p) => p.j)) <= skipped(sounding.map((n) => n.srcJ)))) {
            const top = Math.max(...sounding.map((n) => n.pitch));
            const inner = sounding.flatMap((n, i) => (n.fixed || n.pitch === lowest || n.pitch === top ? [] : [i]));
            for (const left of inner.flatMap((i, at) => [[i], ...inner.slice(at + 1).map((other) => [i, other])])) {
                const kept = sounding.filter((_, q) => !left.includes(q));
                const costs = left.map((i) => (kept.some((o) => (o.pitch - sounding[i].pitch) % 12 === 0) ? INNER_DOUBLED_COST : INNER_COST));
                const cost = Math.max(...costs) + (left.length > 1 ? SECOND_INNER_COST : 0);
                for (const { c, pen } of gen([0], 0, kept)) {
                    let next = 0;
                    const x = { c: sounding.map((_, q) => (left.includes(q) ? { j: -1, fret: -1, shift: 0, dropped: true } : c[next++])), pen: pen + cost };
                    if (reachable(x)) raw.push(x);
                }
            }
        }
        sounding.forEach((n, i) => {
            if (n.fixed || !sounding.some((o, q) => q !== i && o.pitch === n.pitch)) return;
            for (const { c, pen } of gen([0], 0, sounding.filter((_, q) => q !== i))) {
                raw.push({ c: [...c.slice(0, i), { j: -1, fret: -1, shift: 0, dropped: true }, ...c.slice(i)], pen: pen + UNISON_COST });
            }
        });
        let parked = false;
        if (!raw.length) {
            // Nothing fits at all: park each note on a free string at the nearest legal fret, and flag it
            parked = true;
            const used = new Set();
            const c = activeNotes.map(n => {
                if (n.fixed) { used.add(n.fixed.j); return { j: n.fixed.j, fret: n.fixed.fret, shift: 0 }; }
                let j = -1;
                for (let x = 0; x < m; x++) if (!used.has(x)) { j = x; break; }
                if (j < 0) j = 0;
                used.add(j);
                return { j, fret: Math.min(maxRel, Math.max(0, n.pitch - player[j] - capo)), shift: 0 };
            });
            raw = [{ c, pen: PARK_COST }];
        }

        const scored = raw.map(({ c: activeC, pen }) => {
            const f = frettedOf(activeC, activeNotes);
            let base = pen;
            if (f.length) base += effort(activeC) + HIGH_COST * height(f);
            if (activeNotes.length >= BIG_CHORD) base += FINGER_COST * fingersOf(activeC);
            if (f.length > 1) base += UP_NECK_COST * Math.max(0, Math.max(...f) - Math.max(UP_NECK_FRET, ...activeNotes.map((n) => Math.max(n.srcFret || 0, n.staticJ >= 0 && n.staticJ < m ? n.pitch - player[n.staticJ] - capo : 0))));
            activeC.forEach((x, aq) => {
                const n = activeNotes[aq];
                if (n.fixed || x.dropped) return;
                if (!n.srcFretted && x.fret > 0 && player.includes(n.pitch - capo)) base += OPEN_LOST_COST;
                if (x.j !== n.staticJ) {
                    base += MOVE_COST;
                    if (n.srcFretted && x.fret === 0) base += OPEN_FROM_FRETTED_COST;
                }
            });
            if (!skipped(activeNotes.map((n) => n.staticJ))) base += (activeC.filter((x, q) => x.dropped && !activeNotes.some((n, o) => !activeC[o].dropped && n.pitch === activeNotes[q].pitch)).length > 1 ? MUTE_COST : SKIP_COST) * skipped(activeC.filter((x) => !x.dropped).map((x) => x.j));
            const pos = f.length ? Math.min(...f) : null;
            if (pos !== null && srcPos[ui] !== null) base += (pushedUp[ui] && pos < srcPos[ui] ? SRC_BELOW_COST : SRC_POS_COST) * Math.abs(pos - srcPos[ui]);
            const singleJ = activeC.length === 1 && !activeNotes[0].fixed ? activeC[0].j : m;
            // Expand back to full unit length (dropped notes get a placeholder)
            const fullC = new Array(notes.length);
            let aq = 0;
            for (let q = 0; q < notes.length; q++) {
                fullC[q] = dropped[q] ? { j: -1, fret: -1, shift: 0, dropped: true } : activeC[aq++];
            }
            return { c: fullC, base, pos, singleJ, parked };
        });
        scored.sort((a, b) => a.base - b.base);
        const kept = scored.slice(0, MAX_CANDIDATES);
        return kept;
    });

    // Linked notes (tie, slide, hammer-on) are found by id; the partner's string in the previous pass is the preference
    const where = new Map();
    units.forEach((u, ui) => u.notes.forEach((n, q) => {
        if (n.id !== undefined && !droppedPerUnit[ui][q]) where.set(n.id, [ui, q]);
    }));
    const links = []; // [ui, q, partnerUi, partnerQ]
    units.forEach((u, ui) => u.notes.forEach((n, q) => {
        if (droppedPerUnit[ui][q]) return;
        const w = n.linkId !== undefined ? where.get(n.linkId) : null;
        if (!w) return;
        links.push([ui, q, w[0], w[1]]);
        links.push([w[0], w[1], ui, q]);
    }));

    // Notes written to ring until their own string is played again: [ui, q, later ui]
    const ringing = [];
    const ringsInto = units.map(() => false); // from one single note into the next: the search weighs these two together
    units.forEach((u, ui) => u.notes.forEach((n, q) => {
        if (!n.rings || n.srcJ === undefined || droppedPerUnit[ui][q]) return;
        for (let later = ui + 1; later < units.length && later <= ui + RING_UNITS; later++) {
            const next = units[later].notes;
            if (!next.some((x) => x.rings) || next.some((x) => x.srcJ === n.srcJ)) break;
            if (later === ui + 1 && u.notes.length === 1 && next.length === 1) ringsInto[later] = true;
            else ringing.push([ui, q, later]);
        }
    }));

    const transTable = Array.from({ length: P }, (_, a) => Float64Array.from({ length: P }, (_, b) => shiftCost(Math.abs(a - b))));
    const jumpTable = Array.from({ length: S }, (_, pj) => Float64Array.from({ length: S }, (_, j) => stringJumpCost(pj, j, m)));
    let assign = null;
    let prefs = null;
    let avoid = null; // per unit, the strings that earlier notes ring on
    const passes = links.length || ringing.length ? LINK_PASSES : 1;
    const totalStates = P * S;
    for (let pass = 0; pass < passes; pass++) {
        const NB = units.length;
        const backPrev = new Array(NB);
        const backCi = new Array(NB);
        let prev = new Float64Array(totalStates);
        for (let ui = 0; ui < NB; ui++) {
            const cur = new Float64Array(totalStates).fill(Infinity);
            const bp = new Int32Array(totalStates).fill(-1);
            const bc = new Int32Array(totalStates).fill(-1);
            // cheapest way to arrive at each (hand position, previous single-note string)
            const best = new Float64Array(totalStates).fill(Infinity);
            const arg = new Int16Array(totalStates).fill(-1);
            for (let p = 0; p < P; p++) {
                for (let pj = 0; pj < S; pj++) {
                    let bv = Infinity;
                    let ba = -1;
                    for (let pp = 0; pp < P; pp++) {
                        const v = prev[pp * S + pj] + transTable[pp][p];
                        if (v < bv) { bv = v; ba = pp; }
                    }
                    best[p * S + pj] = bv;
                    arg[p * S + pj] = ba;
                }
            }
            cands[ui].forEach((cand, ci) => {
                let cost = cand.base;
                if (prefs) {
                    for (const [lq, pj] of prefs[ui]) if (cand.c[lq] && !cand.c[lq].dropped && cand.c[lq].j !== pj) cost += LINK_COST;
                }
                if (avoid) for (const j of avoid[ui]) if (cand.c.some((x) => !x.dropped && x.j === j)) cost += RING_COST;
                const sj = cand.singleJ;
                const jRow = ringsInto[ui] && sj < m ? jumpTable[sj].map((v, pj) => (pj === sj ? v + RING_COST : v)) : jumpTable[sj];
                if (cand.pos !== null) {
                    const p = cand.pos;
                    const dst = p * S + sj;
                    for (let pj = 0; pj < S; pj++) {
                        const v = best[p * S + pj] + cost + jRow[pj];
                        if (v < cur[dst]) { cur[dst] = v; bp[dst] = arg[p * S + pj] * S + pj; bc[dst] = ci; }
                    }
                } else {
                    for (let pp = 0; pp < P; pp++) {
                        const dst = pp * S + sj;
                        for (let pj = 0; pj < S; pj++) {
                            const v = prev[pp * S + pj] + cost + jRow[pj];
                            if (v < cur[dst]) { cur[dst] = v; bp[dst] = pp * S + pj; bc[dst] = ci; }
                        }
                    }
                }
            });
            backPrev[ui] = bp;
            backCi[ui] = bc;
            prev = cur;
        }
        let st = 0;
        for (let s = 1; s < totalStates; s++) if (prev[s] < prev[st]) st = s;
        const next = new Array(NB);
        for (let ui = NB - 1; ui >= 0; ui--) {
            next[ui] = cands[ui][backCi[ui][st]];
            st = backPrev[ui][st];
        }
        const changed = !assign || next.some((c, ui) => c.c.some((x, q) => x.j !== assign[ui].c[q].j));
        assign = next;
        if (passes === 1 || !changed) break;
        avoid = units.map(() => []);
        for (const [ui, q, later] of ringing) if (!assign[ui].c[q].dropped) avoid[later].push(assign[ui].c[q].j);
        prefs = units.map(() => []);
        for (const [ui, q, pu, pq] of links) {
            if (!assign[pu].c[pq].dropped) prefs[ui].push([q, assign[pu].c[pq].j]);
        }
    }

    let folded = 0;
    for (const a of assign) folded += a.parked ? a.c.length : a.c.filter(x => !x.dropped && x.shift !== 0).length;
    return {
        units: assign.map(a => a.c.map(x => ({ ...x, dropped: !!x.dropped, parked: a.parked }))),
        folded
    };
}
