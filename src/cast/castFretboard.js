// castFretboard.js
// The fretboard along the bottom of the TV picture, while the reader's own is open (one neck per track when the reader
// is set so, even on a phone too narrow to show it that way). It is the reader's fretboard
// (fretboardView.js) drawn off the page, copied with its page styles into an image, and kept for each set of notes and
// coming notes. What moves (the picks, the string shimmer, the struck notes' pop, the fading trail) is drawn over that image frame by
// frame.

import { FretboardView, PLECTRUM_PATH, TRAIL_MS, neckViewHeight } from '../fretboard/fretboardView.js';
import { placeNecks } from '../fretboard/neckLayout.js';
import { buildPresence, shownAt } from '../fretboard/neckPresence.js';
import { fretboardController } from '../fretboard/fretboardController.js';
import { TRACK_PALETTE } from '../utils/trackColors.js';

const WIDTH = 1150;     // the neck's own units (the view's viewBox)
const PAD = 8;          // neck units above and below
const KEEP = 48;        // images held; a riff comes round again
const COPIED = ['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'stroke-linecap',
    'opacity', 'display', 'font-family', 'font-size', 'font-weight', 'letter-spacing'];

// The motion of the reader's fretboard (fretboardView.js), worked out for a moment instead of animated
const clamp = (u) => Math.min(1, Math.max(0, u));
/** A CSS cubic-bezier timing function: the progress at time `t` (0 to 1). */
function bezier(x1, y1, x2, y2) {
    const at = (a, b, u) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3;
    return (t) => {
        let lo = 0;
        let hi = 1;
        for (let i = 0; i < 20; i++) { const mid = (lo + hi) / 2; if (at(x1, x2, mid) < t) lo = mid; else hi = mid; }
        return at(y1, y2, lo);
    };
}
const approach = bezier(0.3, 0.6, 0.4, 1);
const easeOut = bezier(0, 0, 0.58, 1);
const popEase = bezier(0.22, 1, 0.36, 1);   // --ease-out
const POP_MS = 150;                         // --dur-fast
const POP_SCALE = 1.18;                     // fb-pop (design.css)
const DOT_R = 11;                           // a note marker's radius
const SHIMMER_MS = 220;
const SHIMMER = [[0, 0.3, 0.45], [0.15, 1, 0.45], [0.35, -0.7, 0.3], [0.55, 0.4, 0.18], [0.8, -0.15, 0.08], [1, 0, 0]];   // offset, scaleY, opacity

/** Where the pick is `age` ms into a stroke: in to just past the string, then back onto it. */
export function pickY({ startY, endY, throughY, ms }, age) {
    const t = clamp(age / ms);
    return t < 0.8 ? startY + (throughY - startY) * approach(t / 0.8) : throughY + (endY - throughY) * easeOut((t - 0.8) / 0.2);
}

/** A shaken string `age` ms after the stroke began: its half height (in scales) and opacity, or null once still. */
export function shimmerAt(delay, age) {
    const t = clamp((age - delay) / SHIMMER_MS);
    if (t >= 1) return null;
    const p = easeOut(t);
    const i = Math.max(1, SHIMMER.findIndex(([offset]) => offset >= p));
    const [o0, s0, a0] = SHIMMER[i - 1];
    const [o1, s1, a1] = SHIMMER[i];
    const u = (p - o0) / (o1 - o0);
    return { scale: s0 + (s1 - s0) * u, opacity: a0 + (a1 - a0) * u };
}

/** What of the fretboard shows on the TV, as part of the picture's signature: false while it is closed. */
export function fretboardSignature() {
    const f = fretboardController;
    if (!f.isOpen || !f.isScoreAvailable) return false;
    return [f.displayMode, f.isLeftHanded, f.isFlipped, f.trailEnabled, f.aheadEnabled, f.boxHeight(),
        f.neckSpecs().map((s) => [s.stringCount, s.tuning, s.capo, s.partLanes, s.label])];
}

/**
 * The fretboard for a picture `width` pixels wide, or null while the reader's is closed.
 * @returns {null | { height: number, draw: (g, tick: number, top: number, ms: number, msAt: (tick: number) => number) => Promise<void> }}
 * `tick` null: no notes. `ms` is the moment of the sound, `msAt` where a tick is heard in it.
 */
export function castFretboard(api, width) {
    if (!fretboardSignature()) return null;
    const f = fretboardController;
    const host = document.createElement('div');
    host.className = 'cast-fretboard';
    host.setAttribute('aria-hidden', 'true');
    const scale = width / WIDTH;
    const box = f.boxHeight();
    const neck = Math.round(box * scale);
    const pad = Math.round(PAD * scale);
    const height = neck + 2 * pad;
    const specs = f.neckSpecs();
    // Each neck; its place in the picture depends on which parts are playing
    const necks = specs.map((spec) => {
        const view = new FretboardView(document.createElement('div'), { still: true });
        view.renderNeck(f.neckSetup(spec));
        return { spec, view };
    });
    const heights = specs.map((s) => neckViewHeight(s.stringCount));
    const layouts = new Map();
    /** Where each neck goes, in pixels, when those `shown` are; null for one that is away. */
    const placesFor = (shown) => {
        const key = shown.join();
        if (!layouts.has(key)) {
            layouts.set(key, specs.length < 2 ? [{ x: 0, y: 0, w: width, h: neck }]
                : placeNecks(heights, shown, WIDTH, box).map((p) => p && {
                    x: Math.round(p.left * width), y: Math.round(p.top * box * scale),
                    w: Math.round(p.width * width), h: Math.round(p.height * box * scale),
                }));
        }
        return layouts.get(key);
    };
    let presence = null;
    /** The necks' places at `tick`, on the stream's own clock. */
    const placesAt = (tick, msAt) => {
        const playedBars = api.tickCache.masterBars;
        if (specs.length < 2 || !playedBars?.length) return placesFor(specs.map(() => true));
        presence ??= buildPresence(playedBars, specs.map((s) => s.tracks), (t) => msAt(t) / 1000);
        return placesFor(shownAt(presence, tick ?? 0));
    };
    const dock = document.getElementById('fretboardDock');
    const ground = dock ? getComputedStyle(dock).backgroundColor : '';
    const background = !ground || ground === 'rgba(0, 0, 0, 0)' || ground === 'transparent'
        ? getComputedStyle(document.body).backgroundColor : ground;

    const only = api.tracks.map((t) => new Set([t.index]));
    const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    // A canvas takes no CSS variables, so the part colours are read from the page
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    const colours = new Map(TRACK_PALETTE.map((c) => { probe.style.color = c; return [c, getComputedStyle(probe).color]; }));
    probe.style.color = 'var(--ground)';
    document.body.appendChild(probe);
    const rim = getComputedStyle(probe).color;   // a marker's outline
    probe.remove();

    const states = new Map();
    /**
     * The fretboard from the latest change at or before `tick`: its tick, the notes under the fingers and the beat that
     * began it. Picked notes are the ones that began with that change, so a frame needs no history.
     */
    const stateAt = (tick) => {
        const found = only.map((set) => api.tickCache.findBeat(set, tick, null)).filter(Boolean);
        if (!found.length) return null;
        const start = Math.max(...found.map((b) => b.start));
        let state = states.get(start);
        if (!state) {
            const latest = found.filter((b) => b.start === start);
            const beats = found.map((b) => b.beat);
            const struck = new Set(latest.map((b) => b.beat.id));
            // What sounds on each neck, in the necks' order
            const notes = necks.map(({ spec }) => f.composeNotes(beats, struck, spec).notes);
            state = { start, notes, beat: latest[0].beat };
            states.set(start, state);
        }
        return state;
    };

    /** The rings and hand band for a state on neck `n`, while Next is on. */
    const aheadOf = (n, state, ms, msAt) => {
        if (!f.aheadEnabled || !state) return null;
        const bar = state.beat.voice?.bar;
        if (!bar) return null;
        // No loop: the stream plays the song through
        return f.aheadFor({ barIndex: bar.index, rel: state.beat.playbackStart ?? 0, nearTick: state.start },
            state.notes[n], { lookup: api.tickCache, loop: null, secondsTo: (t) => (msAt(t) - ms) / 1000 }, necks[n].spec);
    };

    /** The dots left where notes were, each fading as the reader's do. */
    const drawTrail = (g, n, state, ms, msAt, covered, dot) => {
        const { view } = necks[n];
        const taken = new Set(covered);
        let replaced = state.start;
        for (let back = 0; back < 64 && replaced > 0; back++) {
            const past = stateAt(replaced - 1);
            if (!past || past.start >= replaced) break;
            const age = ms - msAt(replaced);
            if (age >= TRAIL_MS) break;
            for (const note of past.notes[n]) {
                const key = `${note.string}:${note.fret}`;
                if (note.fret <= 0 || note.fret > 24 || note.string > view.stringCount || taken.has(key)) continue;
                taken.add(key);   // the newest dot at a place is the one there
                g.globalAlpha = still ? 0.8 : 0.8 * (1 - clamp(age / TRAIL_MS));
                dot(view.fretMidsX[note.fret], view.stringYs[view.getVisualString(note.string)], note.trackColorIndices[0]);
            }
            replaced = past.start;
        }
        g.globalAlpha = 1;
    };

    /**
     * A note just struck starts larger and settles. Only what reaches past the marker in the image is drawn, so its label
     * stays on top.
     */
    const drawPop = (g, view, notes, age) => {
        if (still || age >= POP_MS) return;
        const r = DOT_R * (POP_SCALE - (POP_SCALE - 1) * popEase(clamp(age / POP_MS)));
        for (const note of notes) {
            if (note.fret <= 0 || note.fret > 24 || note.string > view.stringCount) continue;
            const x = view.fretMidsX[note.fret];
            const y = view.stringYs[view.getVisualString(note.string)];
            const parts = note.trackColorIndices.slice(0, 2).map((i) => TRACK_PALETTE[i % TRACK_PALETTE.length]);
            g.globalAlpha = note.isTieDestination ? 0.65 : note.isGhost ? 0.6 : 1;
            parts.forEach((part, i) => {
                // Two parts share a dot: left half and right half
                const from = parts.length > 1 ? Math.PI / 2 + i * Math.PI : 0;
                const to = from + (parts.length > 1 ? Math.PI : Math.PI * 2);
                g.fillStyle = colours.get(part) || part;
                g.beginPath();
                g.arc(x, y, r, from, to);
                g.arc(x, y, DOT_R - 0.5, to, from, true);
                g.fill();
            });
            g.strokeStyle = rim;
            g.lineWidth = 1;
            g.beginPath();
            g.arc(x, y, r, 0, Math.PI * 2);
            g.stroke();
        }
        g.globalAlpha = 1;
    };

    const plectrum = new Path2D(PLECTRUM_PATH);
    /** The picks and the shaken strings, `age` ms after they struck. */
    const drawStrikes = (g, strikes, age) => {
        for (const strike of strikes) {
            const colour = colours.get(strike.color) || strike.color;
            if (!still) {
                g.strokeStyle = colour;
                g.lineWidth = 1;
                for (const { cx, cy, rx, delay } of strike.shimmers) {
                    const now = shimmerAt(delay, age);
                    if (!now) continue;
                    g.globalAlpha = now.opacity;
                    g.beginPath();
                    g.ellipse(cx, cy, rx, Math.max(0.01, 2 * Math.abs(now.scale)), 0, 0, Math.PI * 2);
                    g.stroke();
                }
                g.globalAlpha = 1;
            }
            g.save();
            g.translate(strike.x, still ? strike.endY : pickY(strike, age));
            g.translate(0, -8.7);      // the brand pick by its tip, as PICK_TIP_DOWN places it
            g.scale(0.056, 0.056);
            g.translate(-256, -255);
            g.fillStyle = colour;
            g.fill(plectrum);
            g.restore();
        }
    };

    /** The view as it stands, as an image: page CSS does not reach an SVG drawn that way, so it is written into a copy. */
    const picture = async ({ view }, { w, h }) => {
        view.svg.classList.toggle('is-full', specs.length > 1 && w > width * 0.75);
        host.replaceChildren(view.svg);
        document.body.appendChild(host);   // styles are only computed on the page
        const clone = view.svg.cloneNode(true);
        const from = view.svg.querySelectorAll('*');
        const to = clone.querySelectorAll('*');
        for (let i = 0; i < from.length; i++) {
            const style = getComputedStyle(from[i]);
            for (const name of COPIED) to[i].style.setProperty(name, style.getPropertyValue(name));
        }
        host.remove();
        clone.querySelectorAll('.fretboard-pick-marker').forEach((el) => el.remove());   // drawn per frame
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', `${w}`);
        clone.setAttribute('height', `${h}`);
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
        await image.decode();
        const canvas = new OffscreenCanvas(w, h);
        canvas.getContext('2d', { willReadFrequently: true }).drawImage(image, 0, 0, w, h);
        return canvas;
    };

    const cache = new Map();
    /** A neck's still part for these notes and coming notes, and the strokes that go over it. */
    const base = async (n, place, notes, ahead) => {
        const key = JSON.stringify([n, place.w, notes, ahead]);
        let made = cache.get(key);
        if (!made) {
            const { view } = necks[n];
            view.updateActiveNotes(notes);
            view.showAhead?.(ahead?.groups || [], ahead?.position || null);
            const strikes = view.strikes;
            made = { canvas: await picture(necks[n], place), strikes };
            cache.set(key, made);
            if (cache.size > KEEP * necks.length) cache.delete(cache.keys().next().value);
        }
        return made;
    };

    const draw = async (g, tick, top, ms, msAt) => {
        const state = tick === null ? null : stateAt(tick);
        // Every neck's picture first: the frame is painted in one go
        const parts = [];
        const places = placesAt(tick, msAt);
        for (let n = 0; n < necks.length; n++) {
            if (!places[n]) continue;
            const notes = state?.notes[n] || [];
            const ahead = aheadOf(n, state, ms, msAt);
            parts.push({ n, notes, ahead, ...await base(n, places[n], notes, ahead) });
        }
        g.fillStyle = background;
        g.fillRect(0, top, width, height);
        parts.forEach(({ n, notes, ahead, canvas, strikes }) => {
            const { view } = necks[n];
            const { x, y, w } = places[n];
            g.drawImage(canvas, x, top + pad + y);
            if (!state) return;
            g.save();
            g.translate(x, top + pad + y);
            g.scale(w / WIDTH, w / WIDTH);
            if (f.trailEnabled) {
                const covered = [...notes, ...(ahead?.groups.flat() || [])].map((note) => `${note.string}:${note.fret}`);   // markers and rings are on top
                drawTrail(g, n, state, ms, msAt, covered, (dx, dy, colour) => {
                    const c = TRACK_PALETTE[colour % TRACK_PALETTE.length];
                    g.fillStyle = colours.get(c) || c;
                    g.beginPath();
                    g.arc(dx, dy, 4.5, 0, Math.PI * 2);
                    g.fill();
                });
            }
            const age = Math.max(0, ms - msAt(state.start));
            drawStrikes(g, strikes, age);
            drawPop(g, view, notes, age);
            g.restore();
        });
    };
    return { height, draw };
}
