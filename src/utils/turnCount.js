/**
 * The page-turn countdown: 3, 2, 1 with an arrow that says which way, shown before a vertical score or text tab turns,
 * so the turn is seen coming without anything being shaded. One mark and one setting for both kinds of tab.
 * The callers decide whether a turn is coming and where the mark sits.
 */

import { getSongPref } from './viewPrefs.js';

const KEY = 'showTurnCount'; // a preference of this device: never synced or backed up
const TURN_COUNT_FROM = 3;   // seconds

export function getShowTurnCount() {
    return getSongPref('turnCount') ?? getDefaultShowTurnCount();
}

export function getDefaultShowTurnCount() {
    try { return localStorage.getItem(KEY) !== 'false'; } catch (_) { return true; }
}

export function setShowTurnCount(show) {
    try { localStorage.setItem(KEY, show ? 'true' : 'false'); } catch (_) {}
}

/** The number to show with `seconds` to go before a turn: 3, 2, 1, or 0 for nothing. */
export function countFor(seconds) {
    const n = Math.ceil(seconds);
    return n >= 1 && n <= TURN_COUNT_FROM ? n : 0;
}

/**
 * Where playback leaves the line it is on.
 * @param {Array<{barIndex:number, startTick:number, endTick:number}>} bars the bars as played
 * @param {number} from the one playing
 * @param {(barIndex:number) => any} lineOf the line a bar is drawn on
 * @param {{ first:number, last:number }|null} [loop] practice loop, as indexes into `bars`
 * @returns {{ barIndex:number, atTick:number }|null} the first bar played on another line, and the playback tick at which
 *   the one before it ends; null when playback ends, or loops, without leaving the line
 */
export function nextLine(bars, from, lineOf, loop = null) {
    const line = bars[from] && lineOf(bars[from].barIndex);
    if (!line) return null;
    for (let i = from, steps = 0; steps < bars.length; steps++) {
        const wraps = loop && i === loop.last;
        const next = wraps ? loop.first : i + 1;
        const bar = bars[next];
        if (!bar) return null;
        if (lineOf(bar.barIndex) !== line) return { barIndex: bar.barIndex, atTick: bars[i].endTick };
        if (wraps) return null;
        i = next;
    }
    return null;
}

/** The mark itself. `show(n, up)` with n = 0 hides it; the setting hides it too. */
export function createTurnMark(className) {
    const el = document.createElement('div');
    el.className = `turn-count ${className}`;
    el.hidden = true;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<span class="turn-count-n"></span>'
        + '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2 2l4 3.5L10 2M2 6.5l4 3.5 4-3.5"/></svg>';
    const num = el.firstChild;
    let key = '';
    return {
        el,
        show(n, up = false) {
            const count = n && getShowTurnCount() ? n : 0;
            if (`${count}|${up}` === key) return;
            key = `${count}|${up}`;
            el.hidden = !count;
            el.classList.toggle('is-up', up);
            if (count) num.textContent = String(count);
        }
    };
}
