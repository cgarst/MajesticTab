// fretboardController.js
// Controller coordinating AlphaTab events, multi-track note aggregation, layout, and virtual fretboard rendering
import { FretboardView, SVG_WIDTH, neckViewHeight } from './fretboardView.js';
import { placeNecks } from './neckLayout.js';
import { buildPresence, shownAt } from './neckPresence.js';
import { isTabletop } from '../foldState.js';
import { getOverride, setOverride } from '../utils/sessionOverrides.js';
import { formatTuningFromMidi, getCurrentHiddenTunings, tuningKeyOf } from '../utils/tuningUtils.js';
import { getTrackedAudioContext, configureAudioSession } from '../utils/iosAudioUnlock.js';
import { getAudioSyncSession } from '../audioSync/audioSyncController.js';
import { TRACK_PALETTE, getTrackColorIndexFor } from '../utils/trackColors.js';
import { buildOnsets, playedPosition, loopTicks, upcomingGroups } from './lookAhead.js';

const STORAGE_KEY_OPEN = 'majestictab_fretboard_open';
// Shown or not: Settings, Reading holds the value every song opens with. The dock button and F change it for the open song
// only (sessionOverrides.js). A short landscape phone has no room for the fretboard under the tab: it compacts itself
// when the phone turns to landscape, and the portrait choice comes back when it turns upright.
const SHORT_LANDSCAPE_PHONE_QUERY = '(pointer: coarse) and (orientation: landscape) and (max-height: 500px)';
function isLandscapePhone() {
    try { return window.matchMedia(SHORT_LANDSCAPE_PHONE_QUERY).matches; } catch (_) { return false; }
}
export function getDefaultFretboardOpen() {
    try { return localStorage.getItem(STORAGE_KEY_OPEN) === 'true'; } catch (_) { return false; }
}
const openSongFile = () => (typeof window !== 'undefined' ? window.gpState?.currentFile : null);
/** What the fretboard should be now, tabletop aside. */
function wantedOpen() {
    if (isLandscapePhone()) return false;
    return getOverride(openSongFile(), 'fretboardOpen') ?? getDefaultFretboardOpen();
}
const STORAGE_KEY_MODE = 'majestictab_fretboard_display_mode';
const STORAGE_KEY_TRAIL = 'majestictab_fretboard_trail';
const STORAGE_KEY_AHEAD = 'majestictab_fretboard_ahead';
const STORAGE_KEY_LH = 'majestictab_fretboard_left_handed';
const STORAGE_KEY_FLIP = 'majestictab_fretboard_flip_strings';
const STORAGE_KEY_SPLIT = 'majestictab_fretboard_per_track';
// A phone held upright has no room to halve the neck (tabletop's tall band does)
const NARROW_PORTRAIT_QUERY = '(max-width: 640px) and (orientation: portrait)';
function isNarrowPortrait() {
    try { return !isTabletop() && window.matchMedia(NARROW_PORTRAIT_QUERY).matches; } catch (_) { return false; }
}

class FretboardController {
    constructor() {
        this.view = null; // the first neck on screen
        this.necks = []; // [{ spec, view }]: one combined neck, or one per track
        this.splitEnabled = false; // a neck for every track
        this.lastBeat = null; // { beats, struckIds } of what is sounding
        this.isOpen = false;
        this.isScoreAvailable = false;
        this.displayMode = 'notes'; // 'notes' | 'frets'
        this.trailEnabled = false; // played notes linger briefly and fade
        this.aheadEnabled = false; // coming notes are ringed
        this.playbackContext = null; // () => { lookup, loop: { startBar, endBar } | null }, set by the player
        this.position = null; // { barIndex, rel } of the latest struck beat
        this.isLeftHanded = false;
        this.isFlipped = false; // false = Standard (high string on top, as in tab), true = Upside down (low on top)

        this.currentApi = null;
        this.activeScore = null;
        this.visibleTracks = []; // All currently rendered tracks in score

        this.tuning = [64, 59, 55, 50, 45, 40];
        this.stringCount = 6;
        this.capo = 0;

        this.lastBeatNotes = [];
        this.activeBeatIds = new Set();
        this.lastTickPosition = null;
        this.audioCtx = null;
        this.initialized = false;
    }

    init() {
        if (this.initialized) return;
        this.initialized = true;

        // Restore saved preferences
        try {
            // Open unless the player compacted it: there is no other switch for it
            this.isOpen = wantedOpen();
            const savedMode = localStorage.getItem(STORAGE_KEY_MODE);
            this.displayMode = savedMode === 'frets' ? 'frets' : 'notes';
            this.trailEnabled = localStorage.getItem(STORAGE_KEY_TRAIL) === 'true';
            this.aheadEnabled = localStorage.getItem(STORAGE_KEY_AHEAD) === 'true';
            this.splitEnabled = localStorage.getItem(STORAGE_KEY_SPLIT) === 'true';
            this.isLeftHanded = localStorage.getItem(STORAGE_KEY_LH) === 'true';
            this.isFlipped = localStorage.getItem(STORAGE_KEY_FLIP) === null ? false : localStorage.getItem(STORAGE_KEY_FLIP) === 'true';
        } catch (_) {
            this.isOpen = true;
            this.displayMode = 'notes';
            this.isLeftHanded = false;
            this.isFlipped = false;
        }

        this.bindEvents();
        this.updateModeUI();
        this.updateTrailUI();
        this.updateAheadUI();
        this.updateLeftHandedUI();
        this.updateFlippedUI();

        // Render initial view
        this.redrawNeck();
        this.view?.setTrail(this.trailEnabled);
    }

    bindEvents() {
        // Fretboard toggle button in the playback dock (or F key)
        document.getElementById('fretboardDockBtn')?.addEventListener('click', () => {
            this.toggle();
        });
        document.getElementById('fretboardCloseBtn')?.addEventListener('click', () => {
            this.toggle(false);
        });

        // Display mode pill buttons (Notes | Frets)
        const modeButtons = document.querySelectorAll('[data-fretboard-mode]');
        modeButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                const mode = btn.dataset.fretboardMode;
                if (mode === 'notes' || mode === 'frets') {
                    this.setDisplayMode(mode);
                }
            });
        });

        // Trail toggle: played notes linger briefly and fade
        document.getElementById('fretboardTrailBtn')?.addEventListener('click', () => {
            this.trailEnabled = !this.trailEnabled;
            try { localStorage.setItem(STORAGE_KEY_TRAIL, String(this.trailEnabled)); } catch (_) {}
            this.necks.forEach(n => n.view.setTrail(this.trailEnabled));
            this.updateTrailUI();
        });

        // Next toggle: ring the coming notes
        document.getElementById('fretboardAheadBtn')?.addEventListener('click', () => {
            this.aheadEnabled = !this.aheadEnabled;
            try { localStorage.setItem(STORAGE_KEY_AHEAD, String(this.aheadEnabled)); } catch (_) {}
            this.updateAheadUI();
            this.redrawNeck(); // several parts need room below the neck for their bars
        });

        // Per track toggle: a neck for every track in the room of one
        document.getElementById('fretboardSplitBtn')?.addEventListener('click', () => {
            this.splitEnabled = !this.splitEnabled;
            try { localStorage.setItem(STORAGE_KEY_SPLIT, String(this.splitEnabled)); } catch (_) {}
            this.redrawNeck();
            this.triggerLayoutRefresh();
        });
        window.matchMedia?.(NARROW_PORTRAIT_QUERY).addEventListener?.('change', () => this.redrawNeck());

        // Left-handed toggle button
        const lhBtn = document.getElementById('fretboardLhBtn');
        lhBtn?.addEventListener('click', () => {
            this.setLeftHanded(!this.isLeftHanded);
        });

        // Invert strings (flip) toggle button
        const flipBtn = document.getElementById('fretboardFlipBtn');
        flipBtn?.addEventListener('click', () => {
            this.setFlipped(!this.isFlipped);
        });

        // Keyboard shortcut: F key (when not focused in an input)
        window.addEventListener('keydown', (e) => {
            if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const activeEl = document.activeElement;
                const isInput = activeEl && (
                    (activeEl.tagName === 'INPUT' && !['radio', 'checkbox', 'button', 'submit'].includes(activeEl.type)) ||
                    activeEl.tagName === 'TEXTAREA' ||
                    activeEl.isContentEditable
                );
                if (!isInput && this.isScoreAvailable) {
                    e.preventDefault();
                    this.toggle();
                }
            }
        });

        // Responsive dock button placement (desktop: far right of .dock-tools; mobile: flanking play in .dock-tr)
        this.syncDockBtnSlot();
        window.matchMedia?.('(max-width: 640px)').addEventListener?.('change', () => {
            this.syncDockBtnSlot();
        });
        window.addEventListener('resize', () => {
            this.syncDockBtnSlot();
        });
        // A tuning hidden or shown in the Song menu changes the badge
        document.addEventListener('tunings:hidden-changed', () => {
            if (this.visibleTracks?.length) this.updateNeckInstrument(this.getPrimaryTrack());
        });
        // Folding into tabletop shows it; unfolding restores the choice the player had
        window.addEventListener('foldchange', () => {
            this.redrawNeck(); // tabletop has room for per-track necks
            this.toggle(wantedOpen(), { remember: false });
        });
        // Turning the phone: landscape compacts the fretboard, upright restores the portrait choice
        window.matchMedia?.(SHORT_LANDSCAPE_PHONE_QUERY).addEventListener?.('change', () => {
            this.toggle(wantedOpen(), { remember: false });
        });
    }

    /**
     * Position the dock button: in .dock-tools after the sound switch, before the Reading mode button (phones),
     * or at the far right of .dock-tools (desktop). It no longer moves with the viewport width.
     */
    syncDockBtnSlot() {
        const btn = document.getElementById('fretboardDockBtn');
        const tools = document.querySelector('.dock-tools');
        if (!btn || !tools) return;
        const reading = document.getElementById('readingDockBtn');
        if (btn.parentElement !== tools || (reading && btn.nextElementSibling !== reading)) tools.insertBefore(btn, reading || null);
    }

    /**
     * Open or compact the fretboard dock
     * @param {boolean} [forceState]
     * @param {{ remember?: boolean }} [opts] false when the app, not the player, is opening or closing it
     */
    toggle(forceState, { remember = true } = {}) {
        if (!this.isScoreAvailable && (forceState === true || (forceState === undefined && !this.isOpen))) {
            return;
        }

        // iPhone Duo tabletop: the fretboard fills the band under the song row and is always shown, so nothing closes it
        const pinned = isTabletop();
        this.isOpen = pinned ? true : (forceState !== undefined) ? Boolean(forceState) : !this.isOpen;

        // Only the player's own portrait choice holds for the song; landscape's compacting and the tabletop pin are automatic
        if (remember && !pinned && !isLandscapePhone()) setOverride(openSongFile(), 'fretboardOpen', this.isOpen);

        this.syncUIState();
        this.triggerLayoutRefresh();
    }

    /** Settings, Reading: the value songs open with. The open song takes it at once. */
    setDefaultOpen(open) {
        try { localStorage.setItem(STORAGE_KEY_OPEN, String(Boolean(open))); } catch (_) {}
        setOverride(openSongFile(), 'fretboardOpen', undefined);
        this.applyOpenState();
    }

    applyOpenState() {
        const next = isTabletop() || wantedOpen();
        if (next === this.isOpen) return;
        this.isOpen = next;
        this.syncUIState();
        this.triggerLayoutRefresh();
    }

    /**
     * Publish the dock's real height so the score and playback dock clear it
     */
    trackDockHeight(dock) {
        if (!dock || this.dockResizeObserver || typeof ResizeObserver === 'undefined') return;
        const root = document.documentElement;
        this.dockResizeObserver = new ResizeObserver(() => {
            const height = Math.ceil(dock.getBoundingClientRect().height);
            if (height > 0) root.style.setProperty('--fretboard-dock-height', `${height}px`);
        });
        this.dockResizeObserver.observe(dock);
    }

    syncUIState() {
        const dock = document.getElementById('fretboardDock');
        this.trackDockHeight(dock);
        this.syncDockBtnSlot();
        // The dock's toggle button shows on any song that has a fretboard, whether opened or closed
        const dockBtn = document.getElementById('fretboardDockBtn');
        if (dockBtn) {
            dockBtn.style.display = this.isScoreAvailable ? '' : 'none';
            dockBtn.classList.toggle('active', Boolean(this.isOpen));
            dockBtn.setAttribute('aria-pressed', String(Boolean(this.isOpen)));
            const label = this.isOpen ? 'Hide the fretboard' : 'Show the fretboard';
            dockBtn.setAttribute('aria-label', label);
            dockBtn.setAttribute('title', `${label} (F)`);
        }

        if (this.isOpen && this.isScoreAvailable) {
            dock?.style.setProperty('display', 'block');
            dock?.classList.remove('is-hidden');
            document.body.classList.add('fretboard-open');
            const h = Math.ceil(dock?.getBoundingClientRect().height || 0);
            if (h > 0) document.documentElement.style.setProperty('--fretboard-dock-height', `${h}px`);
            if (this.lastBeatNotes?.length) {
                this.showNotes();
                this.drawAhead();
            } else {
                this.refreshCursorNotes();
            }
        } else {
            dock?.classList.add('is-hidden');
            setTimeout(() => {
                if (!this.isOpen || !this.isScoreAvailable) {
                    dock?.style.setProperty('display', 'none');
                }
            }, 250);
            document.body.classList.remove('fretboard-open');
            this.necks.forEach(n => n.view.clearActiveNotes());
        }
    }

    /**
     * Update display mode ('notes' | 'frets')
     * @param {string} mode
     */
    setDisplayMode(mode) {
        if (mode !== 'notes' && mode !== 'frets') return;
        this.displayMode = mode;

        try {
            localStorage.setItem(STORAGE_KEY_MODE, mode);
        } catch (_) {}

        this.updateModeUI();

        if (this.lastBeatNotes?.length) this.showNotes();
        this.drawAhead();
    }

    updateTrailUI() {
        const btn = document.getElementById('fretboardTrailBtn');
        if (!btn) return;
        btn.classList.toggle('active', this.trailEnabled);
        btn.setAttribute('aria-pressed', String(this.trailEnabled));
    }

    /** The fretted tracks on screen, each of which can have a neck of its own. */
    splitTracks() {
        return this.visibleTracks.filter(t => this.trackHasNotes(t) && this.getTrackTunings(t)?.length);
    }

    /**
     * The necks to draw: one for every visible track together, or with `split` one per track with its own strings,
     * tuning and capo. The cast's fretboard draws the same ones.
     */
    neckSpecs(split = this.splitEnabled) {
        const tracks = split ? this.splitTracks() : [];
        if (tracks.length < 2) {
            return [{ tracks: this.visibleTracks, stringCount: this.stringCount, tuning: this.tuning, capo: this.capo, label: null }];
        }
        const hidden = getCurrentHiddenTunings();
        return tracks.map((track) => {
            const tuning = [...this.getTrackTunings(track)];
            const capo = track.capo || track.staves?.[0]?.capo || 0;
            const name = track.name || `Track ${track.index + 1}`;
            let tuningName = formatTuningFromMidi(tuning);
            if (tuningName && hidden.has(tuningKeyOf(tuningName) || tuningName)) tuningName = '';
            const text = [name.length > 40 ? `${name.slice(0, 39)}…` : name, tuningName, capo ? `Capo ${capo}` : ''].filter(Boolean).join(' · ');
            return { tracks: [track], stringCount: tuning.length, tuning, capo, label: { text, color: TRACK_PALETTE[this.getTrackColorIndex(track.index)] } };
        });
    }

    /** The height, in neck units, of the one combined neck: per-track necks share this room, so the dock keeps its size. */
    boxHeight() {
        return neckViewHeight(this.stringCount);
    }

    /** What `renderNeck` needs to draw `spec`. */
    neckSetup(spec) {
        const { stringCount, tuning, capo, label } = spec;
        return { stringCount, tuning, capo, label, isLeftHanded: this.isLeftHanded, isFlipped: this.isFlipped, displayMode: this.displayMode };
    }

    redrawNeck() {
        const container = document.getElementById('fretboardSvgContainer');
        if (!container) return;
        const specs = this.neckSpecs(this.splitEnabled && !isNarrowPortrait());
        container.textContent = '';
        let box = null;
        if (specs.length > 1) {
            box = document.createElement('div');
            box.className = 'fretboard-necks';
            box.style.aspectRatio = `${SVG_WIDTH} / ${this.boxHeight()}`;
            container.appendChild(box);
        }
        this.necks = specs.map((spec) => {
            let host = container;
            if (box) {
                host = document.createElement('div');
                host.className = 'fretboard-neck-cell';
                box.appendChild(host);
            }
            const view = new FretboardView(host, {
                onFretClick: (stringIdx, fret, midiPitch) => this.playPluckSound(midiPitch),
                onFlashEnd: () => this.drawAhead()
            });
            // A lone neck keeps its host: the view empties what it is given
            view.renderNeck(this.neckSetup(spec));
            view.setTrail(this.trailEnabled);
            return { spec, view, host };
        });
        this.view = this.necks[0].view;
        this.shownKey = null;
        this.presence = null;
        this.presenceTick = null;
        clearInterval(this.presenceTimer);
        this.presenceTimer = null;
        if (box) {
            this.updatePresence();
            // Necks come and go between beats (a long rest), so the clock is watched too
            this.presenceTimer = setInterval(() => { if (this.isOpen) this.updatePresence(); }, 200);
        }
        this.updateSplitUI();
        if (this.isOpen && this.lastBeatNotes?.length) this.showNotes();
        this.drawAhead();
    }

    /** With a neck per track, show those whose part is playing or about to (neckPresence.js). */
    updatePresence() {
        if (this.necks.length < 2) return;
        const context = this.playbackContext?.();
        const playedBars = context?.lookup?.masterBars;
        let shown = this.necks.map(() => true);
        let tick = null;
        if (playedBars?.length && context.seconds) {
            if (this.presence?.lookup !== context.lookup || this.presence.speed !== context.speed) {
                this.presence = { lookup: context.lookup, speed: context.speed, parts: buildPresence(playedBars, this.necks.map(n => n.spec.tracks), context.seconds) };
            }
            const at = this.position;
            tick = context.tick ?? (at ? playedPosition(playedBars, at.barIndex, at.rel, at.nearTick) : null) ?? 0;
            const loop = context.loop ? loopTicks(playedBars, context.loop.startBar - 1, context.loop.endBar - 1) : null;
            shown = shownAt(this.presence.parts, tick, { loop, seconds: context.seconds });
        }
        // Only playing through animates: a seek or a paused move switches at once
        const step = tick === null || this.presenceTick === null ? null : context.seconds(tick) - context.seconds(this.presenceTick);
        this.presenceTick = tick;
        const key = shown.join();
        if (key === this.shownKey) return;
        const animate = this.shownKey !== null && Boolean(context?.secondsTo) && step !== null && step > -1 && step < 2;
        this.shownKey = key;
        this.placeCells(shown, animate && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    }

    /**
     * Put the shown necks in their places. When `animate`, a returning neck slides in from its nut's
     * side, a resting one slides back out there, and the others move and resize to match.
     */
    placeCells(shown, animate) {
        const places = placeNecks(this.necks.map(n => neckViewHeight(n.spec.stringCount)), shown, SVG_WIDTH, this.boxHeight());
        const before = this.necks.map(({ host }) => (host.classList.contains('is-away') ? null : host.getBoundingClientRect()));
        const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
        // With none coming in, the leaving neck is gone before the others take its room
        const makeWay = places.some((place, i) => place && !before[i]) ? 0 : 250;
        this.necks.forEach(({ host, view }, i) => {
            const place = places[i];
            host.getAnimations?.().forEach(a => a.cancel());
            view.svg.getAnimations?.().forEach(a => a.cancel());
            host.classList.remove('is-sliding');
            host.classList.toggle('is-away', !place);
            const offstage = `translateX(${view.isLeftHanded ? 100 : -100}%)`;
            // The neck slides within its own cell, so it never crosses a neighbour
            const slide = (frames, timing) => {
                host.classList.add('is-sliding');
                view.svg.animate(frames, timing).onfinish = () => host.classList.remove('is-sliding');
            };
            if (!place) {
                if (!animate || !before[i]) return;
                host.animate([{ visibility: 'visible' }, { visibility: 'visible' }], { duration: 250 });
                slide([{ transform: 'none' }, { transform: offstage }], { duration: 250, easing: 'ease-in', fill: 'forwards' });
                return;
            }
            for (const [side, share] of Object.entries(place)) host.style[side] = `${share * 100}%`;
            view.svg.classList.toggle('is-full', place.width > 0.75);
            if (!animate) return;
            if (!before[i]) {
                const overshoot = `translateX(${view.isLeftHanded ? -2 : 2}%)`;
                slide([{ transform: offstage }, { transform: overshoot, offset: 0.75 }, { transform: 'none' }],
                    { duration: 400, delay: 150, easing: 'ease-out', fill: 'backwards' });
                return;
            }
            const after = host.getBoundingClientRect();
            if (!after.width) return;
            host.animate([
                { transform: `translate(${before[i].left - after.left}px, ${before[i].top - after.top}px) scale(${before[i].width / after.width})` },
                { transform: 'none' }
            ], { duration: 350, delay: makeWay, easing, fill: 'backwards' });
        });
    }

    /** Light what is sounding on every neck. */
    showNotes() {
        for (const { spec, view } of this.necks) {
            view.updateActiveNotes(this.notesOn(spec), this.displayMode);
        }
    }

    /** The sounding notes that belong on `spec`'s neck. */
    notesOn(spec) {
        if (!spec.label || !this.lastBeat) return this.lastBeatNotes;
        return this.composeNotes(this.lastBeat.beats, this.lastBeat.struckIds, spec).notes;
    }

    updateSplitUI() {
        const btn = document.getElementById('fretboardSplitBtn');
        if (!btn) return;
        btn.parentElement.style.display = this.splitTracks().length > 1 ? '' : 'none';
        // Upright phones show it only while casting, for the TV's picture (design.css)
        btn.parentElement.classList.toggle('is-narrow', isNarrowPortrait());
        btn.classList.toggle('active', this.splitEnabled);
        btn.setAttribute('aria-pressed', String(this.splitEnabled));
    }

    updateAheadUI() {
        const btn = document.getElementById('fretboardAheadBtn');
        if (!btn) return;
        btn.classList.toggle('active', this.aheadEnabled);
        btn.setAttribute('aria-pressed', String(this.aheadEnabled));
    }

    /** Note where playback is from the sounding beats: `api.tickPosition` runs ahead of what is drawn (audio latency). */
    notePosition(activeBeats) {
        let position = null;
        for (const beat of activeBeats) {
            const barIndex = beat?.voice?.bar?.index;
            if (barIndex === undefined || barIndex === null) continue;
            const rel = beat.playbackStart ?? 0;
            if (!position || barIndex > position.barIndex || (barIndex === position.barIndex && rel > position.rel)) {
                position = { barIndex, rel };
            }
        }
        if (position) position.nearTick = this.currentApi?.tickPosition ?? 0;
        this.position = position;
    }

    /** Ring the coming notes, or clear the rings when Next is off. */
    drawAhead() {
        if (!this.view) return;
        const context = this.aheadEnabled && this.isOpen && this.position ? this.playbackContext?.() : null;
        const ahead = this.aheadNow(context);
        this.showAheadOnNecks(ahead);
        this.shownAhead = JSON.stringify(ahead);
        // Notes come due between beats (during a long held note), so the clock is watched too
        if (context) this.aheadTimer ??= setInterval(() => this.checkAhead(), 100);
        else this.stopAheadTimer();
    }

    /** Redraw what is coming as it comes due, and when playback pauses or starts. */
    checkAhead() {
        const context = this.aheadEnabled && this.isOpen && this.position ? this.playbackContext?.() : null;
        if (!context) return this.stopAheadTimer();
        const ahead = this.aheadNow(context);
        const shown = JSON.stringify(ahead);
        if (shown === this.shownAhead) return;
        this.shownAhead = shown;
        this.showAheadOnNecks(ahead);
    }

    /** What is coming on each neck, in the necks' order. */
    aheadNow(context) {
        return this.necks.map(({ spec }) => (context ? this.aheadFor(this.position, this.notesOn(spec), context, spec) : null));
    }

    showAheadOnNecks(ahead) {
        this.necks.forEach(({ view }, i) => view.showAhead(ahead[i] || []));
    }

    stopAheadTimer() {
        clearInterval(this.aheadTimer);
        this.aheadTimer = null;
    }

    /**
     * What is coming on `spec`'s neck from `position` ({ barIndex, rel, nearTick }) with `litNotes` sounding: the groups
     * of notes to ring, or null. The cast's fretboard uses it too.
     */
    aheadFor(position, litNotes, context, spec) {
        const playedBars = context.lookup?.masterBars;
        const at = !playedBars ? null : playedPosition(playedBars, position.barIndex, position.rel, position.nearTick);
        if (at === null) return null;

        // Built once per lookup and neck
        if (spec.ahead?.lookup !== context.lookup) {
            spec.ahead = { lookup: context.lookup, onsets: buildOnsets(playedBars, spec.tracks, spec.stringCount) };
        }

        const loop = context.loop ? loopTicks(playedBars, context.loop.startBar - 1, context.loop.endBar - 1) : null;
        const where = { tick: at, loop, secondsTo: context.secondsTo };
        const lit = new Set(litNotes.map(n => `${n.string}:${n.fret}`));
        return upcomingGroups(spec.ahead.onsets, { ...where, lit }).map(notes => notes.map(n => ({
            ...n,
            trackColorIndex: this.getTrackColorIndex(n.trackIndex)
        })));
    }

    updateModeUI() {
        const modeButtons = document.querySelectorAll('[data-fretboard-mode]');
        modeButtons.forEach(btn => {
            const isMatch = btn.dataset.fretboardMode === this.displayMode;
            btn.classList.toggle('active', isMatch);
        });
    }

    /**
     * Set left-handed orientation
     * @param {boolean} isLeftHanded
     */
    setLeftHanded(isLeftHanded) {
        this.isLeftHanded = Boolean(isLeftHanded);

        try {
            localStorage.setItem(STORAGE_KEY_LH, String(this.isLeftHanded));
        } catch (_) {}

        this.updateLeftHandedUI();
        this.redrawNeck();
    }

    updateLeftHandedUI() {
        const lhBtn = document.getElementById('fretboardLhBtn');
        lhBtn?.classList.toggle('active', this.isLeftHanded);
    }

    /**
     * Stringing (Standard vs Upside down)
     * @param {boolean} isFlipped
     */
    setFlipped(isFlipped) {
        this.isFlipped = Boolean(isFlipped);

        try {
            localStorage.setItem(STORAGE_KEY_FLIP, String(this.isFlipped));
        } catch (_) {}

        this.updateFlippedUI();
        this.redrawNeck();
    }

    updateFlippedUI() {
        const flipBtn = document.getElementById('fretboardFlipBtn');
        flipBtn?.classList.toggle('active', this.isFlipped);
    }

    /**
     * Mark whether a Guitar Pro score is actively loaded
     * @param {boolean} isAvailable
     */
    setScoreAvailable(isAvailable) {
        this.isScoreAvailable = Boolean(isAvailable);

        if (this.isScoreAvailable) {
            this.syncUIState();
        } else {
            this.clearActiveNotes();
            this.syncUIState();
        }
    }

    /**
     * Called when AlphaTab API is attached
     * @param {Object} api
     */
    attachAlphaTabApi(api) {
        this.currentApi = api;
        this.setScoreAvailable(Boolean(api?.score));
        this.applyOpenState();   // each song opens on the Settings value

        if (api?.score) {
            this.onScoreLoaded(api, api.tracks);
        }
    }

    /**
     * Called when a score is loaded into AlphaTab
     * @param {Object} api
     * @param {Array<Object>} [renderedTracks]
     */
    onScoreLoaded(api, renderedTracks = null) {
        this.currentApi = api;
        this.activeScore = api.score;
        this.setScoreAvailable(true);

        const tracks = renderedTracks || api.tracks || api.score?.tracks || [];
        this.onTrackSelectionChanged(tracks);
        this.refreshCursorNotes();
    }

    /**
     * Called when visible tracks selection changes in gpHandler
     * @param {Array<Object>|Object} visibleTracksInput
     */
    onTrackSelectionChanged(visibleTracksInput) {
        const tracks = Array.isArray(visibleTracksInput)
            ? visibleTracksInput
            : (visibleTracksInput ? [visibleTracksInput] : []);

        this.visibleTracks = tracks.length > 0
            ? tracks
            : (this.currentApi?.tracks || this.activeScore?.tracks?.slice(0, 1) || []);

        // Primary track determines neck geometry and tunings.
        // The first visible track with notes: an empty placeholder track (a 6-string stub ahead of the real 7-string guitar) must not set the neck.
        const primaryTrack = this.getPrimaryTrack();
        this.updateNeckInstrument(primaryTrack);
        this.updateTrackLegend();
    }

    /**
     * The visible track that sets the neck: the first one with notes, else the first one
     */
    getPrimaryTrack() {
        const tracks = this.visibleTracks || [];
        return tracks.find(t => this.trackHasNotes(t)) || tracks[0] || null;
    }

    /**
     * True when any pitched staff of the track holds at least one note
     */
    trackHasNotes(track) {
        for (const staff of (track?.staves || [])) {
            if (staff.isPercussion) continue;
            for (const bar of (staff.bars || [])) {
                for (const voice of (bar.voices || [])) {
                    for (const beat of (voice.beats || [])) {
                        if (beat.notes && beat.notes.length > 0) return true;
                    }
                }
            }
        }
        return false;
    }

    /**
     * Raw string tunings (MIDI) for a track, or null when it has none
     */
    getTrackTunings(track) {
        if (!track) return null;
        for (const staff of (track.staves || [])) {
            if (staff.isPercussion) continue;
            if (staff.stringTuning?.tunings && staff.stringTuning.tunings.length > 0) {
                return staff.stringTuning.tunings;
            }
        }
        if (Array.isArray(track.tuning) && track.tuning.length > 0) return track.tuning;
        return null;
    }

    /**
     * Update active instrument tuning, string count, and capo from primary track
     */
    updateNeckInstrument(track) {
        if (!track) return;

        const rawTunings = this.getTrackTunings(track);

        if (Array.isArray(rawTunings) && rawTunings.length > 0) {
            this.stringCount = rawTunings.length;
            this.tuning = [...rawTunings];
        } else {
            this.stringCount = 6;
            this.tuning = [64, 59, 55, 50, 45, 40];
        }

        this.capo = track.capo || track.staves?.[0]?.capo || 0;

        const tuningBadgeEl = document.getElementById('fretboardTuningBadge');
        const capoBadgeEl = document.getElementById('fretboardCapoBadge');

        if (tuningBadgeEl) {
            // List every distinct tuning among visible pitched tracks, primary first
            // A tuning this song hides (Song menu, Tuning) is left out; with all of them hidden the primary track's shows
            const hiddenKeys = getCurrentHiddenTunings();
            const labels = [];
            for (const t of this.visibleTracks) {
                const raw = this.getTrackTunings(t);
                if (!raw) continue;
                const label = formatTuningFromMidi(raw) || `${raw.length}-String`;
                if (hiddenKeys.size && hiddenKeys.has(tuningKeyOf(label) || label)) continue;
                if (!labels.includes(label)) labels.push(label);
            }
            const formatted = labels.length > 0 ? labels.join(' · ') : formatTuningFromMidi(this.tuning);
            tuningBadgeEl.textContent = formatted || `${this.stringCount}-String`;
            tuningBadgeEl.setAttribute('title', `Tuning: ${formatted || 'Custom'}`);
        }

        if (capoBadgeEl) {
            if (this.capo > 0) {
                capoBadgeEl.textContent = `Capo ${this.capo}`;
                capoBadgeEl.style.display = 'inline-flex';
            } else {
                capoBadgeEl.style.display = 'none';
            }
        }

        this.redrawNeck();
    }

    /**
     * Render track chips in the dock header legend
     */
    updateTrackLegend() {
        const legendContainer = document.getElementById('fretboardTracksLegend');
        if (!legendContainer) return;

        // A score with several tracks: a strip of names, each with its color bar, that also shows and hides the track
        const trackBoxes = Array.from(document.querySelectorAll('#synthTrackList .gp-track-checkbox'));
        if (trackBoxes.length > 1) {
            const esc = (v) => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            legendContainer.style.display = 'flex';
            legendContainer.innerHTML = `<div class="fretboard-track-strip" role="group" aria-label="Tracks on the fretboard">${trackBoxes.map((cb) => {
                const idx = parseInt(cb.dataset.trackIndex, 10);
                const name = cb.closest('.gp-track-row')?.querySelector('label')?.textContent.trim() || `Track ${idx + 1}`;
                const color = TRACK_PALETTE[getTrackColorIndexFor(idx)];
                return `<button type="button" class="fb-track" data-track-index="${idx}" aria-pressed="${cb.checked}" style="--track-color: ${color};" title="${cb.checked ? 'Hide' : 'Show'} ${esc(name)}"><span class="fb-track-name">${esc(name)}</span></button>`;
            }).join('')}</div>`;
            legendContainer.querySelectorAll('.fb-track').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const box = document.getElementById(`synth_track_${btn.dataset.trackIndex}`);
                    box?.click();
                    // the track selection re-renders the dock; refresh the strip once it has settled
                    setTimeout(() => this.updateTrackLegend(), 60);
                });
            });
            return;
        }

        if (this.visibleTracks.length <= 1) {
            const track = this.visibleTracks[0];
            const name = track?.name || 'Guitar';
            legendContainer.style.display = 'inline-flex';
            legendContainer.innerHTML = `
                <div class="fretboard-track-badge" id="fretboardTrackBadge" title="${name}">
                    <i class="bi-music-note-beamed"></i>
                    <span class="fretboard-track-name text-truncate" id="fretboardTrackName">${name}</span>
                </div>
            `;
            return;
        }

        // Multiple tracks rendered simultaneously: show colors only, names in a popup
        legendContainer.style.display = 'inline-flex';
        const dotsHtml = this.visibleTracks.map((t) => {
            const color = TRACK_PALETTE[getTrackColorIndexFor(t.index)];
            return `<span class="track-chip-dot" style="--track-color: ${color};"></span>`;
        }).join('');

        legendContainer.innerHTML = `
            <button type="button" class="fretboard-track-colors-btn" id="fretboardTrackColorsBtn" title="Show track colors" aria-label="Show track colors">
                ${dotsHtml}
            </button>
        `;
        legendContainer.querySelector('#fretboardTrackColorsBtn')
            ?.addEventListener('click', () => this.showTrackColorsPopup());
    }

    /**
     * Show a popup listing every visible track with its fretboard color
     */
    showTrackColorsPopup() {
        const existing = document.getElementById('fretboardTrackColorsPopover');
        if (existing) { existing._close?.(); return; }
        const btn = document.getElementById('fretboardTrackColorsBtn');
        if (!btn) return;
        const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

        const pop = document.createElement('div');
        pop.id = 'fretboardTrackColorsPopover';
        pop.className = 'fretboard-track-popover';
        pop.setAttribute('role', 'dialog');
        pop.setAttribute('aria-label', 'Track colors');
        pop.innerHTML = this.visibleTracks.map((t) => {
            const color = TRACK_PALETTE[getTrackColorIndexFor(t.index)];
            const name = t.name || `Track ${t.index + 1}`;
            return `
                <div class="fretboard-track-color-row">
                    <span class="track-chip-dot" style="--track-color: ${color};"></span>
                    <span class="fretboard-track-color-name">${esc(name)}</span>
                </div>
            `;
        }).join('');
        document.body.appendChild(pop);

        // Anchor above the button (dock sits at the bottom), clamped to viewport
        const r = btn.getBoundingClientRect();
        const pr = pop.getBoundingClientRect();
        const left = Math.max(8, Math.min(r.left, window.innerWidth - pr.width - 8));
        const top = r.top - pr.height - 8 >= 8 ? r.top - pr.height - 8 : r.bottom + 8;
        pop.style.left = `${left}px`;
        pop.style.top = `${top}px`;

        const onDocDown = (e) => { if (!pop.contains(e.target) && !btn.contains(e.target)) close(); };
        const onKey = (e) => { if (e.key === 'Escape') close(); };
        function close() {
            document.removeEventListener('mousedown', onDocDown, true);
            document.removeEventListener('keydown', onKey);
            pop.remove();
        }
        pop._close = close;
        document.addEventListener('mousedown', onDocDown, true);
        document.addEventListener('keydown', onKey);
    }

    /**
     * Map score track index to its stable color palette index
     */
    getTrackColorIndex(trackIndex) {
        return getTrackColorIndexFor(trackIndex);
    }

    /**
     * Multi-track active beats handler hooked into api.activeBeatsChanged
     * Composites notes from all currently visible score tracks simultaneously.
     * @param {Array<Object>} activeBeats Array of AlphaTab Beats sounding at this tick
     */
    onActiveBeatsChanged(activeBeats) {
        if (!this.isScoreAvailable || !Array.isArray(activeBeats)) {
            return;
        }

        const prevBeatIds = this.activeBeatIds || new Set();
        const currentBeatIds = new Set();
        const newlyStruckBeatIds = new Set();

        const currentTick = this.currentApi?.tickPosition ?? 0;
        const isJumpOrSeek = this.lastTickPosition !== undefined && this.lastTickPosition !== null && currentTick < this.lastTickPosition;
        this.lastTickPosition = currentTick;

        for (const beat of activeBeats) {
            if (!beat) continue;
            currentBeatIds.add(beat.id);
            if (isJumpOrSeek || !prevBeatIds.has(beat.id) || prevBeatIds.size === 0) {
                newlyStruckBeatIds.add(beat.id);
            }
        }
        this.activeBeatIds = currentBeatIds;
        this.notePosition(activeBeats);
        if (this.isOpen) this.updatePresence();

        const { notes: compositeNotes, fretSum, fretCount } = this.composeNotes(activeBeats, newlyStruckBeatIds);
        this.lastBeatNotes = compositeNotes;
        this.lastBeat = { beats: activeBeats, struckIds: newlyStruckBeatIds };

        if (this.isOpen) {
            this.necks.forEach(n => n.view.setTrail(this.trailEnabled));
            this.showNotes();
            this.drawAhead();

            if (fretCount > 0) {
                this.autoCenterFret(Math.round(fretSum / fretCount));
            }
        }
    }

    /**
     * The markers for what the visible tracks sound in `activeBeats`: notes on the same string and fret become one
     * unison entry. Notes of the beats in `struckIds` are picked. `neck` (one of neckSpecs) limits them to its tracks
     * and strings. The cast's fretboard uses it too.
     */
    composeNotes(activeBeats, struckIds, neck = { tracks: this.visibleTracks, stringCount: this.stringCount, tuning: this.tuning }) {
        const trackNotesMap = new Map(); // trackIndex -> notes

        for (const beat of activeBeats) {
            if (!beat) continue;
            const beatTrack = beat.voice?.bar?.staff?.track;
            if (!beatTrack) continue;

            const isVisible = neck.tracks.some(t => t.index === beatTrack.index);
            if (!isVisible) continue;

            const isBeatNewlyStruck = struckIds.has(beat.id);
            const trackColorIdx = this.getTrackColorIndex(beatTrack.index);
            let trackNotes = trackNotesMap.get(beatTrack.index);
            if (!trackNotes) {
                trackNotes = [];
                trackNotesMap.set(beatTrack.index, trackNotes);
            }

            if (Array.isArray(beat.notes)) {
                for (const n of beat.notes) {
                    const s = n.string; // AlphaTab: 1 = lowest string, stringCount = highest string
                    const f = n.fret;

                    if (s >= 1 && s <= neck.stringCount) {
                        const openMidi = neck.tuning[neck.stringCount - s] ?? 60;
                        const midiVal = (typeof n.realValue === 'number' && !isNaN(n.realValue))
                            ? n.realValue
                            : (openMidi + f);

                        const isTie = Boolean(n.isTieDestination);
                        trackNotes.push({
                            string: s,
                            fret: f,
                            midiPitch: midiVal,
                            isDead: Boolean(n.isDead),
                            isGhost: Boolean(n.isGhost),
                            isTieDestination: isTie,
                            isPicked: isBeatNewlyStruck && !isTie,
                            trackIndex: beatTrack.index,
                            trackColorIndex: trackColorIdx
                        });
                    }
                }
            }
        }

        // Composite notes across all active visible tracks
        // Groups notes on the exact same string & fret into unison collision entries
        const compositeMap = new Map();
        let fretSum = 0;
        let fretCount = 0;

        for (const [, tNotes] of trackNotesMap.entries()) {
            for (const n of tNotes) {
                const key = `${n.string}:${n.fret}`;
                if (!compositeMap.has(key)) {
                    compositeMap.set(key, {
                        string: n.string,
                        fret: n.fret,
                        midiPitch: n.midiPitch,
                        isDead: n.isDead,
                        isGhost: n.isGhost,
                        isTieDestination: n.isTieDestination,
                        isPicked: n.isPicked,
                        trackIndices: [n.trackIndex],
                        trackColorIndices: [n.trackColorIndex]
                    });
                } else {
                    const existing = compositeMap.get(key);
                    if (!existing.trackColorIndices.includes(n.trackColorIndex)) {
                        existing.trackColorIndices.push(n.trackColorIndex);
                        existing.trackIndices.push(n.trackIndex);
                    }
                    if (n.isPicked) {
                        existing.isPicked = true;
                    }
                }

                if (n.fret > 0) {
                    fretSum += n.fret;
                    fretCount++;
                }
            }
        }

        return { notes: Array.from(compositeMap.values()), fretSum, fretCount };
    }

    /**
     * Follow a recording: show what every visible track sounds `rel` ticks into bar `barIndex`. Called every frame
     * the recording's position changes, so unlike showBeatsAtCursor it keeps the struck-note state (only beats that
     * began since the last call are new) and does nothing when the same beats are still sounding.
     * @param {number} barIndex master bar index
     * @param {number} rel ticks from the start of the bar (notation timeline)
     */
    followPosition(barIndex, rel) {
        if (!this.isScoreAvailable) return;
        const activeBeats = [];
        for (const track of this.visibleTracks) {
            const bar = track.staves?.[0]?.bars?.[barIndex];
            if (!bar) continue;
            let match = null;
            for (const v of (bar.voices || [])) {
                for (const b of (v.beats || [])) {
                    const bStart = b.playbackStart ?? b.start ?? 0;
                    const bDuration = b.playbackDuration ?? b.duration ?? 0;
                    if (rel >= bStart && (bDuration === 0 || rel < bStart + bDuration) && (!match || bStart > (match.playbackStart ?? 0))) match = b;
                }
            }
            if (match) activeBeats.push(match);
        }
        if (activeBeats.length === 0) return;
        const same = this.activeBeatIds && activeBeats.length === this.activeBeatIds.size
            && activeBeats.every(b => this.activeBeatIds.has(b.id));
        if (same) return;
        this.onActiveBeatsChanged(activeBeats);
    }

    /**
     * Show notes at the current cursor position across all visible tracks (still / paused / seeked)
     * @param {Object} primaryBeat
     */
    showBeatsAtCursor(primaryBeat) {
        if (!this.isScoreAvailable || !primaryBeat) {
            return;
        }

        // Explicit cursor placement (seek/pause/click) marks notes as newly struck
        this.activeBeatIds.clear();
        this.lastTickPosition = null;

        const barIndex = primaryBeat.voice?.bar?.index;
        if (barIndex === undefined || barIndex === null) {
            this.onActiveBeatsChanged([primaryBeat]);
            return;
        }

        const targetStart = primaryBeat.playbackStart ?? primaryBeat.start ?? 0;
        const activeBeats = [];

        for (const track of this.visibleTracks) {
            const bar = track.staves?.[0]?.bars?.[barIndex];
            if (!bar) continue;

            let matchedBeat = null;
            for (const v of (bar.voices || [])) {
                for (const b of (v.beats || [])) {
                    const bStart = b.playbackStart ?? b.start ?? 0;
                    const bDuration = b.playbackDuration ?? b.duration ?? 0;
                    if (targetStart >= bStart && (bDuration === 0 || targetStart < bStart + bDuration)) {
                        matchedBeat = b;
                        break;
                    }
                }
                if (matchedBeat) break;
            }

            if (matchedBeat) {
                activeBeats.push(matchedBeat);
            } else if (track.index === primaryBeat.voice?.bar?.staff?.track?.index) {
                activeBeats.push(primaryBeat);
            }
        }

        const beatsToRender = activeBeats.length > 0 ? activeBeats : [primaryBeat];
        this.onActiveBeatsChanged(beatsToRender);
    }

    /**
     * Determine and display notes at the current score cursor / tick position
     */
    refreshCursorNotes() {
        if (!this.isScoreAvailable) return;

        const primaryTrack = this.getPrimaryTrack() || this.activeScore?.tracks?.[0];
        if (!primaryTrack) return;

        const currentTick = this.currentApi?.tickPosition ?? 0;
        let targetMasterBar = this.activeScore?.masterBars?.[0];
        if (this.activeScore?.masterBars?.length) {
            for (let i = this.activeScore.masterBars.length - 1; i >= 0; i--) {
                const mb = this.activeScore.masterBars[i];
                if (currentTick >= mb.start) {
                    targetMasterBar = mb;
                    break;
                }
            }
        }

        const barIdx = targetMasterBar?.index ?? 0;
        const bar = primaryTrack.staves?.[0]?.bars?.[barIdx];
        const firstBeat = bar?.voices?.[0]?.beats?.[0];
        if (firstBeat) {
            this.showBeatsAtCursor(firstBeat);
        }
    }

    /**
     * Beat transition handler hooked into api.playedBeatChanged
     * Delegates to onActiveBeatsChanged for multi-track composition.
     * @param {Object} beat AlphaTab Beat
     */
    onBeatChanged(beat) {
        if (!beat) return;
        this.showBeatsAtCursor(beat);
    }

    /**
     * Smoothly auto-scroll neck viewport to center active fret
     * @param {number} fret
     */
    autoCenterFret(fret) {
        const scrollEl = document.getElementById('fretboardNeckScroll');
        if (!scrollEl || scrollEl.scrollWidth <= scrollEl.clientWidth) return;

        const midX = this.view?.fretMidsX[fret];
        if (midX == null) return;

        const ratio = midX / 1150;
        const targetX = (ratio * scrollEl.scrollWidth) - (scrollEl.clientWidth / 2);
        const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
        const safeTargetX = Math.max(0, Math.min(maxScroll, targetX));

        // Skip scrolling if the target fret is already comfortably visible
        const currentScroll = scrollEl.scrollLeft;
        const visibleMinX = (currentScroll / scrollEl.scrollWidth) * 1150;
        const visibleMaxX = ((currentScroll + scrollEl.clientWidth) / scrollEl.scrollWidth) * 1150;
        const padding = (visibleMaxX - visibleMinX) * 0.18;

        if (midX >= (visibleMinX + padding) && midX <= (visibleMaxX - padding)) {
            return;
        }

        // Throttle scrolling to avoid interrupting rapid notes (e.g. 16th notes)
        const now = performance.now();
        if (this._lastScrollTime && (now - this._lastScrollTime < 350)) {
            return;
        }
        this._lastScrollTime = now;

        scrollEl.scrollTo({
            left: safeTargetX,
            behavior: 'smooth'
        });
    }

    /**
     * Clear all note markers
     */
    clearActiveNotes() {
        this.lastBeatNotes = [];
        this.activeBeatIds.clear();
        this.lastTickPosition = null;
        this.position = null;
        this.lastBeat = null;
        this.necks.forEach((n) => { n.spec.ahead = null; n.view.clearActiveNotes(); });
    }

    /**
     * Score closed or detached
     */
    onScoreClosed() {
        this.clearActiveNotes();
        clearInterval(this.presenceTimer);
        this.presenceTimer = null;
        this.visibleTracks = [];
        // A long score is hundreds of megabytes: held here it would still be in memory while the next one loads
        this.currentApi = null;
        this.activeScore = null;
        this.playbackContext = null;
        this.presence = null;
        this.necks.forEach((n) => { n.spec.tracks = []; });
        this.setScoreAvailable(false);
    }

    /**
     * Trigger relayout of score so bars do not sit under the dock
     */
    triggerLayoutRefresh() {
        const pageModeRadio = document.getElementById('pageModeRadio');
        const output = document.getElementById('output');

        if (pageModeRadio?.checked && window.gpState?.canvases?.[0]?.container && output) {
            setTimeout(() => {
                if (window.gpState) {
                    window.gpState.lastLayoutDimensions = null;
                }
                if (typeof window.gpState?.renderGPPage === 'function') {
                    window.gpState.renderGPPage(output, true);
                } else {
                    window.dispatchEvent(new Event('resize'));
                }
            }, 60);
        } else if (output) {
            setTimeout(() => {
                if (typeof window.__majesticUpdateContinuousPlaybackScroll === 'function' && this.currentApi?.tickPosition !== undefined) {
                    window.__majesticUpdateContinuousPlaybackScroll(this.currentApi.tickPosition, true);
                }
            }, 60);
        }
    }

    /**
     * Lightweight Web Audio Plucked String Synthesizer for Interactive Audition
     * @param {number} midiPitch
     */
    playPluckSound(midiPitch) {
        if (typeof window === 'undefined' || typeof window.AudioContext === 'undefined') return;

        // A fretboard tap must leave Original playback alone: on iOS, opening a new audio context or
        // resuming one can pause the Original audio element, so reuse a context the app already has
        // and start the recording again if it was paused by the tap.
        const original = getAudioSyncSession()?.source;
        const wasPlayingOriginal = Boolean(original?.isPlaying?.());
        if (wasPlayingOriginal) {
            setTimeout(() => {
                if (!original.isPlaying()) { try { original.play()?.catch?.(() => {}); } catch (_) {} }
            }, 150);
        }

        try {
            if (!this.audioCtx || this.audioCtx.state === 'closed') {
                const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
                this.audioCtx = getTrackedAudioContext() || new AudioCtxClass();
            }
            configureAudioSession(); // heard with the silent switch on

            if (this.audioCtx.state === 'suspended') {
                this.audioCtx.resume();
            }

            const now = this.audioCtx.currentTime;
            const freq = 440 * Math.pow(2, (midiPitch - 69) / 12);

            const osc = this.audioCtx.createOscillator();
            const filter = this.audioCtx.createBiquadFilter();
            const gain = this.audioCtx.createGain();

            // Pluck waveform blend
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(freq, now);

            // Low-pass filter simulating string dampening sweep
            filter.type = 'lowpass';
            filter.frequency.setValueAtTime(Math.min(3200, freq * 5), now);
            filter.frequency.exponentialRampToValueAtTime(Math.max(200, freq * 1.2), now + 0.6);

            // Exponential decay envelope
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.linearRampToValueAtTime(0.35, now + 0.008);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.85);

            osc.connect(filter);
            filter.connect(gain);
            gain.connect(this.audioCtx.destination);

            osc.start(now);
            osc.stop(now + 0.9);
        } catch (_) {}
    }
}

export const fretboardController = new FretboardController();

export function initFretboard() {
    fretboardController.init();
}
