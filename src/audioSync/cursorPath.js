// cursorPath.js
// How the cursor travels along one line of the score while a recording plays. Going straight from each note to the
// next is exact, but notation is not spaced in proportion to time (a barline, a long note), and sync points wander a
// little, so the speed keeps changing and the cursor seems to be on a rubber band. Instead the cursor may be a few
// pixels ahead of or behind a note, which its own width hides: within that allowance it keeps the straightest course
// in time (a taut string), and the corners that remain are rounded. Pure: no DOM or AlphaTab access.

export const PATH_TOLERANCE_PX = 7;  // the cursor is 20 px wide: a note stays inside it when it is due
export const PATH_EASE_MS = 150;     // a change of speed is spread this far to either side

/**
 * The shortest path through the allowance around each knot: straight until a knot forces a bend. The first and last
 * knots are met exactly. Constant speed wherever the allowance permits it.
 * @param {Array<{t:number, x:number}>} knots in time order
 */
export function tautPath(knots, tolerance) {
    const n = knots.length;
    if (n < 3) return knots.slice();
    const slack = (i) => (i === n - 1 ? 0 : tolerance);
    const out = [knots[0]];
    let from = 0; // knot the current straight stretch starts at
    let low = null; // the knot demanding the steepest course so far, and that slope
    let high = null; // the knot allowing the least steep course, and that slope
    for (let i = 1; i < n; i++) {
        const a = out[out.length - 1];
        const dt = knots[i].t - a.t;
        const min = (knots[i].x - slack(i) - a.x) / dt;
        const max = (knots[i].x + slack(i) - a.x) / dt;
        let bend = null;
        if (high && min > high.slope) bend = { at: high.at, x: knots[high.at].x + slack(high.at) };
        else if (low && max < low.slope) bend = { at: low.at, x: knots[low.at].x - slack(low.at) };
        if (bend) {
            from = bend.at;
            out.push({ t: knots[from].t, x: bend.x });
            low = high = null;
            i = from; // look again from the bend
            continue;
        }
        if (!low || min > low.slope) low = { at: i, slope: min };
        if (!high || max < high.slope) high = { at: i, slope: max };
    }
    out.push(knots[n - 1]);
    return out;
}

/**
 * @param {Array<{t:number, x:number}>} knots where each note of the line is, and when it is due
 * @returns {(t:number) => number} the cursor's x at time t, held within the line's first and last knot times
 */
export function createCursorPath(knots, { tolerance = PATH_TOLERANCE_PX, easeMs = PATH_EASE_MS } = {}) {
    const timed = knots.filter((k, i) => i === 0 || k.t > knots[i - 1].t);
    if (timed.length < 2) return () => timed[0]?.x ?? 0;
    const line = tautPath(timed, tolerance);
    const n = line.length;
    const slope = (i) => (line[i + 1].x - line[i].x) / (line[i + 1].t - line[i].t);
    const area = [0]; // integral of the path up to each of its points
    for (let i = 1; i < n; i++) area.push(area[i - 1] + (line[i].x + line[i - 1].x) / 2 * (line[i].t - line[i - 1].t));
    // Integral up to any time; beyond the ends the path carries straight on, so rounding leaves the ends where they are
    const integral = (t) => {
        let i = 0;
        for (let hi = n - 2; i < hi;) {
            const mid = (i + hi + 1) >> 1;
            if (line[mid].t <= t) i = mid; else hi = mid - 1;
        }
        const d = t - line[i].t;
        return area[i] + line[i].x * d + slope(i) * d * d / 2;
    };
    const first = line[0].t;
    const last = line[n - 1].t;
    return (time) => {
        const t = Math.min(last, Math.max(first, time));
        if (easeMs <= 0) return (integral(t + 0.5) - integral(t - 0.5));
        return (integral(t + easeMs) - integral(t - easeMs)) / (2 * easeMs);
    };
}
