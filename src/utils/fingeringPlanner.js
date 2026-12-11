// fingeringPlanner.js
// Chooses a string for every note when a tab is re-fingered for another guitar, so the whole phrase stays playable.
// Pure: no AlphaTab objects, no DOM. tabAdapter.js builds the input and writes the answer back to the score.
//
// Notes are grouped into units (one unit = notes that sound together). The planner picks one fingering per unit
// with a Viterbi search whose state is the hand position (the lowest fretted fret; open strings do not move the hand,
// so an all-open unit carries the position through). What it costs:
//   - a chord that spans more than a few frets
//   - moving the hand between units
//   - drifting from the hand position the source tab had
//   - leaving the string the tab used (small, so untouched notes stay as written)
//   - folding a note by octaves when nothing fits (more for the lowest note)
//   - breaking a tie, slide or hammer-on that should stay on one string (found by repeating the search)
// Frets in and out are relative to the capo: 0 is the open string, or the capo itself.

const MOVE_COST = 6;
const OPEN_FROM_FRETTED_COST = 12;
const SRC_POS_COST = 4;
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
    if (span === 5) return 60;
    return 150 * (span - 4);
}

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
 *   slid from or hammered from.
 * @param {number[]} input.player MIDI pitch of each open string, highest first
 * @returns {{units: Array<Array<{j:number, fret:number, shift:number, parked:boolean}>>, folded:number}}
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

    // Hand position the source had, in this guitar's frets via the static string; carried through open-only units
    const srcPos = [];
    let carry = null;
    units.forEach((unit, ui) => {
        const f = [];
        unit.notes.forEach((n, q) => {
            if (droppedPerUnit[ui][q] || !n.srcFretted || n.fixed || n.staticJ < 0 || n.staticJ >= m) return;
            const r = n.pitch - player[n.staticJ] - capo;
            if (r > 0) f.push(r);
        });
        if (f.length) carry = Math.min(...f);
        srcPos.push(carry);
    });

    const cands = units.map((unit, ui) => {
        const notes = unit.notes;
        const dropped = droppedPerUnit[ui];
        const activeIdx = [];
        for (let q = 0; q < notes.length; q++) if (!dropped[q]) activeIdx.push(q);
        if (!activeIdx.length) {
            return [{ c: notes.map(() => ({ j: -1, fret: -1, shift: 0, dropped: true })), base: 0, pos: null, singleJ: m, parked: false }];
        }
        const activeNotes = activeIdx.map(q => notes[q]);
        const lowest = Math.min(...activeNotes.map(n => n.pitch));

        const gen = (shifts, maxFold) => {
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

        let raw = gen([0], 0);
        if (!raw.length) raw = gen([0, 12, -12, 24, -24], 2);
        if (!raw.length) raw = gen([0, 12, -12, 24, -24], activeNotes.length);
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
            if (f.length) base += spanCost(Math.max(...f) - Math.min(...f));
            activeC.forEach((x, aq) => {
                const n = activeNotes[aq];
                if (n.fixed) return;
                if (x.j !== n.staticJ) {
                    base += MOVE_COST;
                    if (n.srcFretted && x.fret === 0) base += OPEN_FROM_FRETTED_COST;
                }
            });
            const pos = f.length ? Math.min(...f) : null;
            if (pos !== null && srcPos[ui] !== null) base += SRC_POS_COST * Math.abs(pos - srcPos[ui]);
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

    const transTable = Array.from({ length: P }, (_, a) => Float64Array.from({ length: P }, (_, b) => shiftCost(Math.abs(a - b))));
    const jumpTable = Array.from({ length: S }, (_, pj) => Float64Array.from({ length: S }, (_, j) => stringJumpCost(pj, j, m)));
    let assign = null;
    let prefs = null;
    const passes = links.length ? LINK_PASSES : 1;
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
                const sj = cand.singleJ;
                const jRow = jumpTable[sj];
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
        if (!links.length || !changed) break;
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
