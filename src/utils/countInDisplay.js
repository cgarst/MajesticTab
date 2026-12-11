/**
 * Visual count-in indicator shown over the top-center of the score during count-in
 * and hidden as beat 1 of the song begins.
 */

const HIDE_MS = 150; // matches --dur-fast in design.css

let rootEl = null;
let numEl = null;
let dotsEl = null;
let hideTimer = 0;

function ensureElements() {
    if (rootEl || typeof document === 'undefined') return rootEl;
    rootEl = document.createElement('div');
    rootEl.className = 'count-in-display';
    rootEl.hidden = true;
    rootEl.setAttribute('aria-hidden', 'true');

    numEl = document.createElement('div');
    numEl.className = 'count-in-num';

    dotsEl = document.createElement('div');
    dotsEl.className = 'count-in-dots';

    rootEl.append(numEl, dotsEl);
    document.body?.appendChild(rootEl);
    return rootEl;
}

/**
 * Shows the current 1-based count-in beat and updates the beat dots.
 * @param {number} beat 1-based beat index (1..totalBeats)
 * @param {number} totalBeats total beats in the count-in bar
 */
export function showCountInBeat(beat, totalBeats) {
    const el = ensureElements();
    if (!el) return;
    if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = 0;
    }
    el.classList.remove('is-hiding');
    el.classList.toggle('is-beat-one', beat === 1);

    numEl.textContent = String(beat);
    numEl.classList.remove('is-tick');
    void numEl.offsetWidth;
    numEl.classList.add('is-tick');

    const count = Math.max(1, Math.round(totalBeats) || 4);
    if (dotsEl.childElementCount !== count) {
        dotsEl.replaceChildren();
        for (let i = 0; i < count; i++) {
            const dot = document.createElement('span');
            dot.className = 'count-in-dot';
            dotsEl.appendChild(dot);
        }
    }
    for (let i = 0; i < dotsEl.children.length; i++) {
        const dot = dotsEl.children[i];
        dot.classList.toggle('is-active', i + 1 === beat);
        dot.classList.toggle('is-done', i + 1 < beat);
    }

    el.hidden = false;
}

/**
 * Hides the count-in indicator, fading out on song start or hiding immediately on cancel.
 * @param {{ immediate?: boolean }} [options]
 */
export function hideCountInDisplay({ immediate = false } = {}) {
    if (!rootEl || rootEl.hidden) return;
    if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = 0;
    }
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (immediate || reduced) {
        rootEl.classList.remove('is-hiding');
        rootEl.hidden = true;
        return;
    }
    rootEl.classList.add('is-hiding');
    hideTimer = setTimeout(() => {
        hideTimer = 0;
        if (!rootEl) return;
        rootEl.classList.remove('is-hiding');
        rootEl.hidden = true;
    }, HIDE_MS);
}
