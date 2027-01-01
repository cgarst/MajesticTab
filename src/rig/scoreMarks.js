// scoreMarks.js
// The preset written over the score while the rig follows the tab: at each change, and more quietly at the start of
// each line so it is never scrolled past. The one playing has the dot; pressing one picks another preset for that
// stretch. Also where the sound is shifted by section, or a pitch pedal is to be pressed (utils/pedalMarks.js). Drawn over the notation from AlphaTab's bounds: nothing reflows and no export carries it.

import { staffGroupBounds } from '../gpProcessor/gpPlayer.js';

const GAP = 2;
const MAX_WORD = 28; // px: the tallest text that is words
const MAX_LIFT = 40; // px above its own place
let drawn = null; // { key, lookup, host, menu }
let els = [];
let owner = null; // who draws them: 'rig' or 'pedal'

const shiftText = (n) => (n ? `Pitch ${n > 0 ? '+' : ''}${n}` : 'Real pitch');
const pedalText = (n) => (n ? `Pedal on · \u2212${-n}` : 'Pedal off');

/** Where to say what: every change, and the first bar of every other line. */
export function markedBars(slots, lineStarts) {
    let from = 0;
    return slots.flatMap((slot, bar) => {
        const change = bar === 0 || slots[bar - 1] !== slot;
        if (change) from = bar;
        if (!change && !lineStarts.has(bar)) return [];
        let to = from;
        while (slots[to + 1] === slot) to++;
        return [{ bar, slot, from, to, quiet: !change }];
    });
}

/** Takes the marks away, when they are the caller's. */
export function clearScoreMarks(by) {
    if (owner !== by) return;
    owner = null;
    wipe();
}

function wipe() {
    for (const el of els) el.remove();
    els = [];
    drawn = null;
}

// A press on a mark is not a press on the score: no seek, no page turn
function keep(el) {
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) el.addEventListener(type, (e) => e.stopPropagation());
}

function button(cls, text, press) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = cls;
    el.textContent = text;
    keep(el);
    el.addEventListener('click', (e) => { e.stopPropagation(); press(e); });
    return el;
}

function closeMenu() {
    drawn?.menu?.remove();
    if (drawn) drawn.menu = null;
}

function openMenu(mark, at, names, pick) {
    closeMenu();
    const menu = document.createElement('div');
    menu.className = 'rig-mark-menu';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', `Preset for bars ${mark.from + 1} to ${mark.to + 1}`);
    keep(menu);
    menu.addEventListener('click', (e) => e.stopPropagation());
    menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); at.focus(); } });
    names.forEach((name, slot) => {
        const item = button('rig-mark-item', name, () => { closeMenu(); pick(mark.from, mark.to, slot); });
        item.setAttribute('aria-pressed', String(slot === mark.slot));
        menu.appendChild(item);
    });
    menu.style.left = at.style.left;
    menu.style.top = at.style.top;
    at.parentElement.appendChild(menu);
    els.push(menu);
    drawn.menu = menu;
    menu.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
}

/** Moves a mark up past the score's own words where it would sit on them, but never far from its staff. */
function clear(el, svgRoot) {
    if (!svgRoot) return;
    // Music symbols are text too, in boxes many times their size: only real words count
    const words = [...svgRoot.querySelectorAll('text')].map((t) => t.getBoundingClientRect()).filter((r) => r.width && r.height <= MAX_WORD);
    let lift = 0;
    for (let tries = 0; tries < 3; tries++) {
        const box = el.getBoundingClientRect();
        const hit = words.find((r) => r.right > box.left && r.left < box.right && r.bottom > box.top + 1 && r.top < box.bottom - 1);
        if (!hit) return;
        const next = lift + box.bottom - hit.top + GAP;
        if (next > MAX_LIFT) return;
        lift = next;
        el.style.marginTop = `${-lift}px`;
    }
}

/** A block's place on the sheet, from its own style: Page mode takes the sheet out of the document. */
const placeOf = (block) => ({ x: parseFloat(block.style.left) || 0, y: parseFloat(block.style.top) || 0, w: parseFloat(block.style.width) || 1, h: parseFloat(block.style.height) || 1 });

/**
 * @param o.by who asks: 'rig', or 'pedal', which leaves the marks to the rig while it draws them
 * @param o.pedal the shifts are a pedal's, for the player to press
 * @param o.slots one preset per written bar, or null when the presets do not follow the tab
 * @param o.shifts semitones of sound shift per written bar when it changes by section, else null; o.base is the usual one
 * @param o.bar the bar playback is in (from 0)
 * @param o.active the preset in use, which a switch by hand can make differ from the tab's
 * @param o.pick (firstBar, lastBar, slot) from a press
 */
export function drawScoreMarks({ by, slots = null, shifts = null, pedal = false, base = 0, bar, active = 0, names = [], pick }) {
    if (by === 'pedal' && owner === 'rig') return;
    const api = window.gpApi;
    const container = window.gpState?.canvases?.[0]?.container;
    const lookup = api?.renderer?.boundsLookup;
    const pages = document.querySelector('#output .gp-page-container');
    const host = pages || container?.querySelector('.at-cursors');
    if (!lookup?.staffSystems?.length || !host) return clearScoreMarks(by);
    owner = by;

    const key = `${by}|${pedal}|${slots?.join('')}|${shifts?.join(',')}|${bar}|${active}|${names.join('|')}`;
    if (drawn && drawn.lookup === lookup && drawn.host === host) {
        if (drawn.key === key || drawn.menu?.isConnected) return;
    }
    const focused = els.indexOf(document.activeElement);
    wipe();
    drawn = { key, lookup, host, menu: null };

    const bounds = new Map();
    const lineStarts = new Set();
    for (const system of lookup.staffSystems) {
        if (system.bars?.length) lineStarts.add(system.bars[0].index);
        for (const b of system.bars || []) bounds.set(b.index, b);
    }
    const said = slots || shifts.map(() => null);
    // A change of either is one mark; without presets, a line that is not shifted needs none
    const marks = markedBars(said.map((slot, i) => `${slot}|${shifts?.[i] ?? base}`), lineStarts)
        .map((m) => ({ ...m, slot: said[m.bar], shift: shifts?.[m.bar] ?? base }))
        .filter((m) => slots || m.shift !== base || (!m.quiet && m.bar > 0));
    const now = [...marks].reverse().find((m) => m.bar <= bar);
    // Page mode shows copies of the score's blocks; a mark goes on the copy of the block its bar is drawn in
    const blocks = pages ? [...container.querySelectorAll('div.at-surface > div')].map(placeOf) : null;

    for (const mark of marks) {
        const master = bounds.get(mark.bar);
        const staff = staffGroupBounds(master) || master?.visualBounds;
        if (!staff) continue;
        const x = master.visualBounds.x;
        let parent = host, left = `${x}px`, top = `${staff.y}px`, svg = container.querySelector('.at-surface');
        if (pages) {
            const index = blocks.findIndex((d) => x >= d.x && x < d.x + d.w && staff.y >= d.y && staff.y < d.y + d.h);
            const copy = index < 0 ? null : pages.querySelector(`.alphaTab-gp-content > div[data-block-index="${index}"]`);
            if (!copy) continue;
            const block = blocks[index];
            parent = svg = copy;
            left = `${(x - block.x) / block.w * 100}%`;
            top = `${(staff.y - block.y) / block.h * 100}%`;
        }
        const current = mark === now;
        const preset = slots ? (current && active !== mark.slot ? `${names[active]}, by hand` : names[mark.slot]) : '';
        const shift = shifts && (mark.shift !== base || (mark.bar > 0 && shifts[mark.bar - 1] !== base)) ? (pedal ? pedalText : shiftText)(mark.shift) : '';
        const name = [preset, shift].filter(Boolean).join(' · ');
        const cls = `rig-mark${mark.quiet ? ' is-quiet' : ''}${current ? ' is-current' : ''}`;
        const el = slots ? button(cls, name, () => openMenu(mark, el, names, pick)) : Object.assign(document.createElement('span'), { className: cls, textContent: name });
        el.style.left = left;
        el.style.top = top;
        if (slots) el.setAttribute('aria-label', `${name}, bars ${mark.from + 1} to ${mark.to + 1}. Change preset`);
        parent.appendChild(el);
        els.push(el);
        clear(el, svg);
    }
    if (focused >= 0) els[focused]?.focus({ preventScroll: true });
}

document.addEventListener('pointerdown', (e) => { if (drawn?.menu && !drawn.menu.contains(e.target)) closeMenu(); }, true);
