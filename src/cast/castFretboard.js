// castFretboard.js
// The fretboard along the bottom of the TV picture, while the reader's own is open. It is the reader's fretboard
// (fretboardView.js) drawn off the page, copied with its page styles into an image, and kept for each set of notes.

import { FretboardView } from '../fretboard/fretboardView.js';
import { fretboardController } from '../fretboard/fretboardController.js';

const WIDTH = 1150;     // the neck's own units (the view's viewBox)
const PAD = 8;          // neck units above and below
const KEEP = 48;        // images held; a riff comes round again
const COPIED = ['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'stroke-linecap',
    'opacity', 'display', 'font-family', 'font-size', 'font-weight', 'letter-spacing'];

/** What of the fretboard shows on the TV, as part of the picture's signature: false while it is closed. */
export function fretboardSignature() {
    const f = fretboardController;
    if (!f.isOpen || !f.isScoreAvailable) return false;
    return [f.displayMode, f.isLeftHanded, f.isFlipped, f.stringCount, f.tuning, f.capo];
}

/**
 * The fretboard for a picture `width` pixels wide, or null while the reader's is closed.
 * @returns {null | { height: number, draw: (g, tick: number, top: number) => Promise<void> }} `tick` null: no notes
 */
export function castFretboard(api, width) {
    if (!fretboardSignature()) return null;
    const f = fretboardController;
    const host = document.createElement('div');
    host.className = 'cast-fretboard';
    host.setAttribute('aria-hidden', 'true');
    const view = new FretboardView(host, { still: true });
    const setup = {
        stringCount: f.stringCount, tuning: f.tuning, capo: f.capo,
        isLeftHanded: f.isLeftHanded, isFlipped: f.isFlipped, displayMode: f.displayMode,
    };
    view.renderNeck(setup);
    const scale = width / WIDTH;
    const neck = Math.round(view.totalHeight * scale);
    const pad = Math.round(PAD * scale);
    const height = neck + 2 * pad;
    const dock = document.getElementById('fretboardDock');
    const ground = dock ? getComputedStyle(dock).backgroundColor : '';
    const background = !ground || ground === 'rgba(0, 0, 0, 0)' || ground === 'transparent'
        ? getComputedStyle(document.body).backgroundColor : ground;

    const only = api.tracks.map((t) => new Set([t.index]));
    /** The notes under the fingers at `tick`. Picked: the ones that began with the latest change, so no history is needed. */
    const notesAt = (tick) => {
        if (tick === null) return [];
        const found = only.map((set) => api.tickCache.findBeat(set, tick, null)).filter(Boolean);
        const latest = Math.max(...found.map((b) => b.start));
        return f.composeNotes(found.map((b) => b.beat), new Set(found.filter((b) => b.start === latest).map((b) => b.beat.id))).notes;
    };

    /** The view as it stands, as an image: page CSS does not reach an SVG drawn that way, so it is written into a copy. */
    const picture = async () => {
        document.body.appendChild(host);   // styles are only computed on the page
        const clone = view.svg.cloneNode(true);
        const from = view.svg.querySelectorAll('*');
        const to = clone.querySelectorAll('*');
        for (let i = 0; i < from.length; i++) {
            const style = getComputedStyle(from[i]);
            for (const name of COPIED) to[i].style.setProperty(name, style.getPropertyValue(name));
        }
        host.remove();
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', `${width}`);
        clone.setAttribute('height', `${neck}`);
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
        await image.decode();
        const canvas = new OffscreenCanvas(width, neck);
        canvas.getContext('2d', { willReadFrequently: true }).drawImage(image, 0, 0, width, neck);
        return canvas;
    };

    const cache = new Map();
    const draw = async (g, tick, top) => {
        const notes = notesAt(tick);
        const key = JSON.stringify(notes);
        let canvas = cache.get(key);
        if (!canvas) {
            view.updateActiveNotes(notes);
            canvas = await picture();
            cache.set(key, canvas);
            if (cache.size > KEEP) cache.delete(cache.keys().next().value);
        }
        g.fillStyle = background;
        g.fillRect(0, top, width, height);
        g.drawImage(canvas, 0, top + pad);
    };
    return { height, draw };
}
