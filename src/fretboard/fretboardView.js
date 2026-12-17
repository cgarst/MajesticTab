// fretboardView.js
// High-DPI Responsive SVG Neck & Fretboard Visualizer for MajesticTab
import { NOTE_NAMES, midiToNoteName } from '../utils/tuningUtils.js';
import { TRACK_PALETTE } from '../utils/trackColors.js';
import { packRows } from './lookAhead.js';

const TOTAL_FRETS = 24;
export const TRAIL_MS = 750;   // how long a played note's dot takes to fade
const HAND_BAR_STEP = 8;   // one row of hand bars and the gap under it
const HAND_BAR_ROWS = 2;   // rows the neck makes room for, however many parts show
export const SVG_WIDTH = 1150;
const TOP_MARGIN = 27;     // the pick resting on string 1 reaches about 26px above it (23px body plus the overshoot)
const stringGapFor = (strings) => (strings <= 5 ? 20 : (strings === 6 ? 17 : 14));
/** The height of a neck in its own units, `lanes` hand bar rows included. */
export function neckViewHeight(stringCount, lanes = 0) {
    const strings = Math.max(4, Math.min(10, stringCount));
    return TOP_MARGIN + (strings - 1) * stringGapFor(strings) + 24 + Math.min(lanes, HAND_BAR_ROWS) * HAND_BAR_STEP;
}
const SINGLE_INLAY_FRETS = [3, 5, 7, 9, 15, 17, 19, 21];
const DOUBLE_INLAY_FRETS = [12, 24];
const FRET_NUMBERS = [1, 3, 5, 7, 9, 12, 15, 17, 19, 21, 24];

// Outline of the brand guitar pick (the logo shape), in its own 303 x 316 coordinate space
export const PLECTRUM_PATH = 'M243.89,410.70C231.98,405.69 222.99,398.82 207.45,382.85C140.70,314.27 93.23,213.94 105.31,167.00C114.73,130.40 146.89,109.16 207.00,99.85C226.60,96.81 281.05,96.50 301.00,99.31C373.92,109.58 407.60,136.53 407.46,184.50C407.32,232.23 371.35,306.44 318.76,367.50C286.51,404.94 262.77,418.64 243.89,410.70Z';

// The plectrum anchored by its tip: the group's origin is the point that touches the string. The tip points back
// the way the pick came from (UP is turned half a circle from the drawn shape, which has its tip down)
const PICK_TIP_DOWN = 'translate(0 -8.7) scale(0.056) translate(-256 -255)';
const PICK_TIP_UP = 'rotate(180) translate(0 -8.7) scale(0.056) translate(-256 -255)';
const PICK_APPROACH = 9;   // px the pick starts short of the string
const PICK_THROUGH = 2.5;  // px it travels past the string before it settles back

export class FretboardView {
    /**
     * @param {HTMLElement} container
     * @param {Object} options
     * @param {Function} [options.onFretClick] (stringIndex, fret, midiPitch) => void
     * @param {boolean} [options.still] no pick or string animation (the cast draws still pictures)
     */
    constructor(container, options = {}) {
        this.container = container;
        this.onFretClick = options.onFretClick || null;
        this.onFlashEnd = options.onFlashEnd || null;
        this.still = Boolean(options.still);

        this.stringCount = 6;
        this.tuning = [64, 59, 55, 50, 45, 40]; // Standard guitar high to low
        this.capo = 0;
        this.isLeftHanded = false;
        this.isFlipped = false; // false = Standard (high string on top, as in tab), true = Upside down (low on top)
        this.displayMode = 'notes'; // 'notes' | 'frets'

        // Precalculated geometry cache
        this.fretWiresX = [];
        this.fretMidsX = [];
        this.stringYs = [];
        this.openBadgeX = 36;
        this.nutX = 72;
        this.bridgeX = 1128;
        this.pickX = 1088;
        this.neckHeight = 90;
        this.totalHeight = 140;

        // Pooled note marker SVG nodes (expanded to 48 for dense multi-track passages)
        this.poolSize = 48;
        this.markerPool = [];
        this.stringLabels = {};

        this.initDOM();
    }

    initDOM() {
        this.container.innerHTML = '';
        this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        this.svg.setAttribute('class', 'fretboard-svg');
        this.svg.setAttribute('viewBox', `0 0 ${SVG_WIDTH} 140`);
        this.svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        this.container.appendChild(this.svg);

        // Click handler for audition
        this.svg.addEventListener('click', (e) => this.handleSvgClick(e));
    }

    /**
     * Map AlphaTab string index (1 = lowest string, N = highest string)
     * to visual string line index (1 = top line, N = bottom line)
     */
    getVisualString(atString) {
        if (!this.isFlipped) {
            // Standard Tab View: top line is high string, bottom line is low string
            return this.stringCount - atString + 1;
        } else {
            // Inverted Player View: top line is low string, bottom line is high string
            return atString;
        }
    }

    /**
     * Map visual line index (1 = top, N = bottom)
     * to AlphaTab string index (1 = lowest, N = highest)
     */
    getAtString(visualString) {
        if (!this.isFlipped) {
            return this.stringCount - visualString + 1;
        } else {
            return visualString;
        }
    }

    /**
     * Get open MIDI pitch for visual line index (1 to N)
     */
    getVisualLinePitch(visualString) {
        if (!this.isFlipped) {
            // Visual line 1 (top) is highest string -> tuning[0]
            // Visual line N (bottom) is lowest string -> tuning[N - 1]
            return this.tuning[visualString - 1] ?? 60;
        } else {
            // Visual line 1 (top) is lowest string -> tuning[N - 1]
            // Visual line N (bottom) is highest string -> tuning[0]
            return this.tuning[this.stringCount - visualString] ?? 60;
        }
    }

    /**
     * Get stroke width gauge for visual line index (1 to N)
     */
    getVisualLineGauge(visualString) {
        if (!this.isFlipped) {
            // Visual line 1 is thin (1.0px), visual line N is thick (2.8px)
            return 1.0 + ((visualString - 1) / Math.max(1, this.stringCount - 1)) * 1.8;
        } else {
            // Visual line 1 is thick (2.8px), visual line N is thin (1.0px)
            return 2.8 - ((visualString - 1) / Math.max(1, this.stringCount - 1)) * 1.8;
        }
    }

    /**
     * Render or re-render the physical fretboard neck
     */
    renderNeck({ stringCount = 6, tuning = null, capo = 0, isLeftHanded = false, isFlipped = false, displayMode = 'notes', partLanes = 0, label = null } = {}) {
        this.partLanes = partLanes;
        this.label = label;   // { text, color }: which track this neck belongs to, when each has its own
        this.stringCount = Math.max(4, Math.min(10, stringCount));
        if (Array.isArray(tuning) && tuning.length === this.stringCount) {
            this.tuning = [...tuning];
        } else if (!this.tuning || this.tuning.length !== this.stringCount) {
            this.tuning = this.getDefaultTuning(this.stringCount);
        }
        this.capo = Math.max(0, parseInt(capo, 10) || 0);
        this.isLeftHanded = Boolean(isLeftHanded);
        this.isFlipped = Boolean(isFlipped);
        this.displayMode = displayMode === 'frets' ? 'frets' : 'notes';

        // Compute geometry
        const stringGap = stringGapFor(this.stringCount);
        this.neckHeight = (this.stringCount - 1) * stringGap;
        const topMargin = TOP_MARGIN;
        this.totalHeight = neckViewHeight(this.stringCount, this.partLanes);
        this.handBarY = topMargin + this.neckHeight + 23; // under the fret numbers

        this.svg.setAttribute('viewBox', `0 0 ${SVG_WIDTH} ${this.totalHeight}`);

        // Compute horizontal coordinates (980 scale length leaves 76px pickup/picking zone at bridge)
        const scaleLength = 980;
        this.fretWiresX = new Array(TOTAL_FRETS + 1);
        this.fretMidsX = new Array(TOTAL_FRETS + 1);

        if (!this.isLeftHanded) {
            this.openBadgeX = 36;
            this.nutX = 72;
            this.bridgeX = 1128;
            this.pickX = 1088;
            this.fretWiresX[0] = this.nutX;

            for (let n = 1; n <= TOTAL_FRETS; n++) {
                // Compensated logarithmic curve: 70% log + 30% linear
                const rLog = (1 - Math.pow(2, -n / 12)) / (1 - Math.pow(2, -TOTAL_FRETS / 12));
                const rLin = n / TOTAL_FRETS;
                const ratio = 0.70 * rLog + 0.30 * rLin;
                this.fretWiresX[n] = this.nutX + ratio * scaleLength;
                this.fretMidsX[n] = (this.fretWiresX[n - 1] + this.fretWiresX[n]) / 2;
            }
            this.fretMidsX[0] = this.openBadgeX;
        } else {
            this.openBadgeX = SVG_WIDTH - 36;
            this.nutX = SVG_WIDTH - 72;
            this.bridgeX = SVG_WIDTH - 1128;
            this.pickX = SVG_WIDTH - 1088;
            this.fretWiresX[0] = this.nutX;

            for (let n = 1; n <= TOTAL_FRETS; n++) {
                const rLog = (1 - Math.pow(2, -n / 12)) / (1 - Math.pow(2, -TOTAL_FRETS / 12));
                const rLin = n / TOTAL_FRETS;
                const ratio = 0.70 * rLog + 0.30 * rLin;
                this.fretWiresX[n] = this.nutX - ratio * scaleLength;
                this.fretMidsX[n] = (this.fretWiresX[n - 1] + this.fretWiresX[n]) / 2;
            }
            this.fretMidsX[0] = this.openBadgeX;
        }

        // Compute visual string Y coordinates (visual line 1 at topMargin)
        this.stringYs = new Array(this.stringCount + 1);
        for (let v = 1; v <= this.stringCount; v++) {
            this.stringYs[v] = topMargin + (v - 1) * stringGap;
        }

        // Build SVG Elements
        this.svg.innerHTML = '';
        this.buildDefs();
        this.buildNeck(topMargin);
        this.buildInlays(topMargin);
        this.buildNutAndFrets(topMargin);
        this.buildCapo(topMargin);
        this.buildStrings();
        this.buildStringLabels();
        this.buildPickIndicators();
        this.buildFretNumbers(topMargin);
        this.buildMarkerPool();
        this.buildLabel();
    }

    /** The track's name over its neck, on the side away from the pick. */
    buildLabel() {
        this.svg.classList.toggle('is-split', Boolean(this.label));
        if (!this.label) return;
        const svgNS = 'http://www.w3.org/2000/svg';
        const end = this.isLeftHanded;
        const swatch = document.createElementNS(svgNS, 'rect');
        swatch.setAttribute('x', `${end ? SVG_WIDTH - 14 : 8}`);
        swatch.setAttribute('y', '1');
        swatch.setAttribute('width', '6');
        swatch.setAttribute('height', '16');
        swatch.style.fill = this.label.color;
        const text = document.createElementNS(svgNS, 'text');
        text.setAttribute('class', 'fretboard-neck-label');
        text.setAttribute('x', `${end ? SVG_WIDTH - 22 : 22}`);
        text.setAttribute('y', '16');
        text.setAttribute('text-anchor', end ? 'end' : 'start');
        text.textContent = this.label.text;
        this.svg.append(swatch, text);
    }

    buildDefs() {
        const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
        defs.innerHTML = ``;
        this.svg.appendChild(defs);
    }

    buildNeck(topMargin) {
        const neckBg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        const minX = Math.min(this.nutX, this.bridgeX);
        const maxX = Math.max(this.nutX, this.bridgeX);
        neckBg.setAttribute('class', 'fretboard-neck-bg');
        neckBg.setAttribute('x', `${minX}`);
        neckBg.setAttribute('y', `${topMargin - 6}`);
        neckBg.setAttribute('width', `${maxX - minX}`);
        neckBg.setAttribute('height', `${this.neckHeight + 12}`);
        neckBg.setAttribute('rx', '4');
        this.svg.appendChild(neckBg);

        // The frets the hand moves to next, under the inlays and strings
        this.handBand = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        this.handBand.setAttribute('class', 'fretboard-hand-band');
        this.handBand.setAttribute('y', `${topMargin - 6}`);
        this.handBand.setAttribute('height', `${this.neckHeight + 12}`);
        this.handBand.setAttribute('rx', '4');
        this.handBand.style.display = 'none';
        this.svg.appendChild(this.handBand);
    }

    buildInlays(topMargin) {
        const inlaysGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        inlaysGroup.setAttribute('class', 'fretboard-inlays');

        const centerY = topMargin + this.neckHeight / 2;
        const doubleOffset = Math.max(12, this.neckHeight * 0.24);

        // Single dot inlays
        for (const f of SINGLE_INLAY_FRETS) {
            if (f <= TOTAL_FRETS) {
                const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                circle.setAttribute('class', 'fretboard-inlay');
                circle.setAttribute('cx', `${this.fretMidsX[f]}`);
                circle.setAttribute('cy', `${centerY}`);
                circle.setAttribute('r', '5.5');
                inlaysGroup.appendChild(circle);
            }
        }

        // Double dot inlays (12th and 24th frets)
        for (const f of DOUBLE_INLAY_FRETS) {
            if (f <= TOTAL_FRETS) {
                const topDot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                topDot.setAttribute('class', 'fretboard-inlay');
                topDot.setAttribute('cx', `${this.fretMidsX[f]}`);
                topDot.setAttribute('cy', `${centerY - doubleOffset}`);
                topDot.setAttribute('r', '4.8');
                inlaysGroup.appendChild(topDot);

                const btmDot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                btmDot.setAttribute('class', 'fretboard-inlay');
                btmDot.setAttribute('cx', `${this.fretMidsX[f]}`);
                btmDot.setAttribute('cy', `${centerY + doubleOffset}`);
                btmDot.setAttribute('r', '4.8');
                inlaysGroup.appendChild(btmDot);
            }
        }

        this.svg.appendChild(inlaysGroup);
    }

    buildNutAndFrets(topMargin) {
        const fretsGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        fretsGroup.setAttribute('class', 'fretboard-wires');

        // Fret wires (1 to 24)
        for (let n = 1; n <= TOTAL_FRETS; n++) {
            const wire = document.createElementNS('http://www.w3.org/2000/svg', 'line');
            wire.setAttribute('class', 'fretboard-wire');
            wire.setAttribute('x1', `${this.fretWiresX[n]}`);
            wire.setAttribute('y1', `${topMargin - 5}`);
            wire.setAttribute('x2', `${this.fretWiresX[n]}`);
            wire.setAttribute('y2', `${topMargin + this.neckHeight + 5}`);
            fretsGroup.appendChild(wire);
        }

        // Nut (fret 0 divider)
        const nut = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        nut.setAttribute('class', 'fretboard-nut');
        nut.setAttribute('x', `${this.nutX - 3}`);
        nut.setAttribute('y', `${topMargin - 6}`);
        nut.setAttribute('width', '6');
        nut.setAttribute('height', `${this.neckHeight + 12}`);
        nut.setAttribute('rx', '2');
        fretsGroup.appendChild(nut);

        this.svg.appendChild(fretsGroup);
    }

    buildCapo(topMargin) {
        if (this.capo <= 0 || this.capo > TOTAL_FRETS) return;

        const capoGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        capoGroup.setAttribute('class', 'fretboard-capo');

        const capoX = this.fretWiresX[this.capo];
        const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        bar.setAttribute('class', 'fretboard-capo-bar');
        bar.setAttribute('x', `${capoX - 3}`);
        bar.setAttribute('y', `${topMargin - 8}`);
        bar.setAttribute('width', '6');
        bar.setAttribute('height', `${this.neckHeight + 16}`);
        bar.setAttribute('rx', '2');
        capoGroup.appendChild(bar);

        const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        label.setAttribute('class', 'fretboard-capo-label');
        label.setAttribute('x', `${capoX}`);
        label.setAttribute('y', `${topMargin - 12}`);
        label.setAttribute('text-anchor', 'middle');
        label.textContent = `Capo ${this.capo}`;
        if (!this.label) capoGroup.appendChild(label);

        this.svg.appendChild(capoGroup);
    }

    buildStrings() {
        const stringsGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        stringsGroup.setAttribute('class', 'fretboard-strings');

        const xStart = Math.min(this.nutX, this.bridgeX);
        const xEnd = Math.max(this.nutX, this.bridgeX);

        for (let v = 1; v <= this.stringCount; v++) {
            const gauge = this.getVisualLineGauge(v);
            const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
            line.setAttribute('class', 'fretboard-string');
            line.setAttribute('x1', `${xStart}`);
            line.setAttribute('y1', `${this.stringYs[v]}`);
            line.setAttribute('x2', `${xEnd}`);
            line.setAttribute('y2', `${this.stringYs[v]}`);
            line.setAttribute('stroke-width', `${gauge.toFixed(2)}`);
            stringsGroup.appendChild(line);
        }

        this.svg.appendChild(stringsGroup);
    }

    buildStringLabels() {
        const labelsGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        labelsGroup.setAttribute('class', 'fretboard-string-labels');
        this.stringLabels = {};

        for (let v = 1; v <= this.stringCount; v++) {
            const atString = this.getAtString(v);
            const pitch = this.getVisualLinePitch(v);
            const pitchName = midiToNoteName(pitch);

            const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            text.setAttribute('class', 'fretboard-string-label');
            text.setAttribute('x', `${this.openBadgeX}`);
            text.setAttribute('y', `${this.stringYs[v]}`);
            text.setAttribute('text-anchor', 'middle');
            text.setAttribute('dominant-baseline', 'central');
            text.setAttribute('data-string', `${atString}`);
            text.setAttribute('data-visual', `${v}`);
            text.setAttribute('data-pitch', `${pitch}`);
            text.textContent = pitchName;

            labelsGroup.appendChild(text);
            this.stringLabels[atString] = text;
        }

        this.svg.appendChild(labelsGroup);
    }

    buildPickIndicators() {
        const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        group.setAttribute('class', 'fretboard-pick-indicators');
        // Bridge anchor plate / saddles visual on picking side
        const bridgeXPos = !this.isLeftHanded ? this.bridgeX : (this.bridgeX - 6);
        const bridgePlate = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        bridgePlate.setAttribute('class', 'fretboard-bridge-saddle');
        bridgePlate.setAttribute('x', `${bridgeXPos - 2}`);
        bridgePlate.setAttribute('y', `${this.stringYs[1] - 8}`);
        bridgePlate.setAttribute('width', '8');
        bridgePlate.setAttribute('height', `${this.neckHeight + 16}`);
        bridgePlate.setAttribute('rx', '3');
        group.appendChild(bridgePlate);

        // Where one part's pick reaches across several strings (rebuilt on every beat, under the pick markers)
        this.reachGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        this.reachGroup.setAttribute('class', 'fretboard-pick-reach');
        this.partPickPool = []; // the neck was rebuilt, so any earlier part picks are gone with it
        group.appendChild(this.reachGroup);

        this.svg.appendChild(group);
    }

    buildFretNumbers(topMargin) {
        const numsGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        numsGroup.setAttribute('class', 'fretboard-fret-numbers');
        const numY = topMargin + this.neckHeight + 20;

        for (const f of FRET_NUMBERS) {
            if (f <= TOTAL_FRETS) {
                const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
                text.setAttribute('class', 'fretboard-num');
                text.setAttribute('x', `${this.fretMidsX[f]}`);
                text.setAttribute('y', `${numY}`);
                text.setAttribute('text-anchor', 'middle');
                text.textContent = `${f}`;
                numsGroup.appendChild(text);
            }
        }

        this.svg.appendChild(numsGroup);
    }

    buildMarkerPool() {
        const poolGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        poolGroup.setAttribute('id', 'fretboardNotePool');
        poolGroup.setAttribute('class', 'fretboard-note-pool');
        this.markerPool = [];

        for (let i = 0; i < this.poolSize; i++) {
            const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
            g.setAttribute('class', 'fretboard-note-marker');
            g.style.display = 'none';


            // Standard single-track full circle
            const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            circle.setAttribute('class', 'marker-circle');
            circle.setAttribute('r', '11');

            // Unison collision split badge elements
            const splitLeft = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            splitLeft.setAttribute('class', 'marker-split-left');
            splitLeft.setAttribute('d', 'M 0 -11 A 11 11 0 0 0 0 11 Z');
            splitLeft.style.display = 'none';

            const splitRight = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            splitRight.setAttribute('class', 'marker-split-right');
            splitRight.setAttribute('d', 'M 0 -11 A 11 11 0 0 1 0 11 Z');
            splitRight.style.display = 'none';

            const splitDivider = document.createElementNS('http://www.w3.org/2000/svg', 'line');
            splitDivider.setAttribute('class', 'marker-split-divider');
            splitDivider.setAttribute('x1', '0');
            splitDivider.setAttribute('y1', '-11');
            splitDivider.setAttribute('x2', '0');
            splitDivider.setAttribute('y2', '11');
            splitDivider.style.display = 'none';

            const outline = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            outline.setAttribute('class', 'marker-outline');
            outline.setAttribute('r', '11');
            outline.style.display = 'none';

            const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            text.setAttribute('class', 'marker-text');
            text.setAttribute('text-anchor', 'middle');
            text.setAttribute('dominant-baseline', 'central');

            const dead = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            dead.setAttribute('class', 'marker-dead');
            dead.setAttribute('d', 'M -4 -4 L 4 4 M 4 -4 L -4 4');
            dead.style.display = 'none';

            g.appendChild(circle);
            g.appendChild(splitLeft);
            g.appendChild(splitRight);
            g.appendChild(splitDivider);
            g.appendChild(outline);
            g.appendChild(text);
            g.appendChild(dead);

            poolGroup.appendChild(g);
            this.markerPool.push({
                element: g,
                circle,
                splitLeft,
                splitRight,
                splitDivider,
                outline,
                text,
                dead
            });
        }

        // Faded copies of played notes sit under the live markers
        this.trailGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        this.trailGroup.setAttribute('class', 'fretboard-trail');
        this.trailGroup.setAttribute('aria-hidden', 'true');
        this.svg.appendChild(this.trailGroup);
        // Rings for the coming notes, also under the live markers
        this.aheadGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        this.aheadGroup.setAttribute('class', 'fretboard-ahead');
        this.aheadGroup.setAttribute('aria-hidden', 'true');
        this.svg.appendChild(this.aheadGroup);
        this.handGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        this.handGroup.setAttribute('class', 'fretboard-hand-bars');
        this.handGroup.setAttribute('aria-hidden', 'true');
        this.svg.appendChild(this.handGroup);
        this.svg.appendChild(poolGroup);
    }

    /**
     * Ring the coming notes and mark the frets the hand moves to.
     * @param {Array<Array<Object>>} groups notes per coming onset, nearest first
     * @param {Array<{lo: number, hi: number, trackColorIndex: number}>|null} moves where each part's hand
     *     goes next: a band over the neck for a lone part, else a bar per part below it
     */
    showAhead(groups = [], moves = null) {
        if (!this.aheadGroup) return;
        this.aheadGroup.textContent = '';
        const svgNS = 'http://www.w3.org/2000/svg';

        // Farthest first, so the nearest ring is drawn on top
        for (let rank = groups.length - 1; rank >= 0; rank--) {
            for (const note of groups[rank]) {
                if (note.fret < 0 || note.fret > TOTAL_FRETS) continue;
                const open = note.fret === 0;
                const g = document.createElementNS(svgNS, 'g');
                g.setAttribute('class', `fretboard-ahead-marker rank-${rank + 1}${open ? ' is-open' : ''}`);
                g.setAttribute('transform', `translate(${this.fretMidsX[note.fret]}, ${this.stringYs[this.getVisualString(note.string)]})`);
                g.style.setProperty('--track-color', TRACK_PALETTE[note.trackColorIndex % TRACK_PALETTE.length]);
                const ring = document.createElementNS(svgNS, 'circle');
                ring.setAttribute('r', open ? '10' : '7.5');
                g.appendChild(ring);
                if (note.isDead) {
                    const cross = document.createElementNS(svgNS, 'path');
                    cross.setAttribute('d', 'M -3 -3 L 3 3 M 3 -3 L -3 3');
                    g.appendChild(cross);
                }
                this.aheadGroup.appendChild(g);
            }
        }

        this.showMoves(moves);
    }

    /** The hand band or bars alone, for `moves` as showAhead takes them. */
    showMoves(moves = null) {
        if (!this.handBand || !this.handGroup) return;
        const svgNS = 'http://www.w3.org/2000/svg';
        this.handGroup.textContent = '';
        this.handBand.style.display = 'none';
        const packed = packRows(moves || []);
        // More rows than there is room for share it, thinner
        const step = HAND_BAR_STEP * Math.min(1, HAND_BAR_ROWS / Math.max(1, packed.rows));
        for (const move of packed.moves) {
            if (move.lo < 1 || move.hi > TOTAL_FRETS) continue;
            const from = this.fretWiresX[move.lo - 1];
            const to = this.fretWiresX[move.hi];
            const bar = this.partLanes ? document.createElementNS(svgNS, 'rect') : this.handBand;
            bar.setAttribute('x', `${Math.min(from, to)}`);
            bar.setAttribute('width', `${Math.abs(to - from)}`);
            if (this.partLanes) {
                bar.setAttribute('class', 'fretboard-hand-bar');
                bar.setAttribute('y', `${this.handBarY + move.row * step}`);
                bar.setAttribute('height', `${step * 0.625}`);
                bar.setAttribute('rx', '2');
                bar.style.setProperty('--track-color', TRACK_PALETTE[move.trackColorIndex % TRACK_PALETTE.length]);
                this.handGroup.appendChild(bar);
            } else {
                bar.style.display = '';
            }
        }
    }

    /** Turn the trail on or off. */
    setTrail(enabled) {
        this.trailEnabled = Boolean(enabled);
        if (!this.trailEnabled) this.clearTrail();
    }

    clearTrail() {
        if (this.trailGroup) this.trailGroup.textContent = '';
    }

    /** Leave a small dot where each marker now showing sits, fading out over the trail time, before they are redrawn. */
    leaveTrail() {
        if (!this.trailEnabled || !this.trailGroup) return;
        const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        const ms = TRAIL_MS;
        for (const marker of this.markerPool) {
            const el = marker.element;
            if (el.style.display === 'none') continue;
            const key = el.getAttribute('transform');
            for (const old of [...this.trailGroup.children]) {
                if (old.getAttribute('transform') === key) old.remove();
            }
            const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            dot.setAttribute('class', 'fretboard-trail-marker');
            dot.setAttribute('r', '4.5');
            dot.setAttribute('transform', key);
            // A two-part marker keeps the first part's colour
            dot.style.fill = marker.circle.style.display === 'none' ? marker.splitLeft.style.fill : marker.circle.style.fill;
            this.trailGroup.appendChild(dot);
            const fade = reduceMotion || !dot.animate
                ? null
                : dot.animate([{ opacity: 0.8 }, { opacity: 0 }], { duration: ms, easing: 'linear', fill: 'forwards' });
            if (fade) fade.onfinish = () => dot.remove();
            else setTimeout(() => dot.remove(), ms);
        }
        while (this.trailGroup.children.length > 80) this.trailGroup.firstChild.remove();
    }

    /**
     * Update active note markers synchronized with AlphaTab beat playback
     * Picking hand strike indicator animates on the picking side.
     * @param {Array<Object>} notes
     * @param {string} displayMode 'notes' | 'frets'
     */
    updateActiveNotes(notes = [], displayMode = this.displayMode) {
        this.displayMode = displayMode === 'frets' ? 'frets' : 'notes';

        const partPicks = new Map();
        let poolIdx = 0;
        this.clearPickReach();
        this.leaveTrail();

        for (const note of notes) {
            const atString = note.string;
            const fret = note.fret;

            if (atString < 1 || atString > this.stringCount) continue;
            if (fret < 0 || fret > TOTAL_FRETS) continue;

            const colorIndices = Array.isArray(note.trackColorIndices) && note.trackColorIndices.length > 0
                ? note.trackColorIndices
                : [note.trackColorIndex ?? 0];
            const primaryTrackColorIdx = colorIndices[0] % TRACK_PALETTE.length;
            const trackColor = TRACK_PALETTE[primaryTrackColorIdx] || 'var(--accent-primary)';
            const trackGrad = trackColor; // flat fill: the notation and the rules allow no gradients

            const visualLine = this.getVisualString(atString);
            const posY = this.stringYs[visualLine];

            // 1. Collect what each part picks this beat; one pick per part is drawn after the loop
            if (note.isPicked !== false) {
                let part = partPicks.get(primaryTrackColorIdx);
                if (!part) {
                    part = { strings: new Set(), frets: new Map(), trackColor, trackGrad };
                    partPicks.set(primaryTrackColorIdx, part);
                }
                part.strings.add(atString);
                part.frets.set(atString, fret);
            }

            // 2. For Fretted Notes (fret > 0), place Finger Dot Marker on the fret
            if (fret > 0) {
                if (poolIdx >= this.markerPool.length) continue;

                const marker = this.markerPool[poolIdx++];
                const posX = this.fretMidsX[fret];

                marker.struckToggle = !marker.struckToggle;
                const struckClass = marker.struckToggle ? 'is-struck' : 'is-struck-alt';
                marker.element.setAttribute('transform', `translate(${posX}, ${posY})`);
                marker.element.setAttribute('class', `fretboard-note-marker ${struckClass}${note.isGhost ? ' is-ghost' : ''}${note.isTieDestination ? ' is-tie' : ''}`);


                if (colorIndices.length >= 2) {
                    marker.circle.style.display = 'none';
                    marker.splitLeft.style.display = 'inline';
                    marker.splitRight.style.display = 'inline';
                    marker.splitDivider.style.display = 'inline';
                    marker.outline.style.display = 'inline';

                    marker.splitLeft.style.fill = TRACK_PALETTE[colorIndices[0] % TRACK_PALETTE.length];
                    marker.splitRight.style.fill = TRACK_PALETTE[colorIndices[1] % TRACK_PALETTE.length];
                } else {
                    marker.circle.style.display = 'inline';
                    marker.circle.style.fill = trackGrad;
                    marker.splitLeft.style.display = 'none';
                    marker.splitRight.style.display = 'none';
                    marker.splitDivider.style.display = 'none';
                    marker.outline.style.display = 'none';
                }

                if (note.isDead) {
                    marker.dead.style.display = 'inline';
                    marker.text.textContent = '';
                } else {
                    marker.dead.style.display = 'none';
                    marker.text.textContent = this.formatNoteLabel(note, displayMode);
                }

                marker.element.style.display = 'inline';
            }
        }

        // Hide unused pooled markers
        for (let i = poolIdx; i < this.markerPool.length; i++) {
            this.markerPool[i].element.style.display = 'none';
        }

        this.drawPartPicks(partPicks);
    }

    /**
     * Format note badge label text according to display mode ('notes' | 'frets')
     */
    formatNoteLabel(note, mode) {
        if (mode === 'frets') return `${note.fret}`;
        // mode === 'notes' (default): pitch class name without octave (e.g. C, F#, Bb)
        const openPitch = this.tuning[this.stringCount - note.string] ?? 60;
        const midi = note.midiPitch ?? (openPitch + note.fret);
        return NOTE_NAMES[((midi % 12) + 12) % 12] || '';
    }

    clearPickReach() {
        if (this.reachGroup) this.reachGroup.textContent = '';
        (this.partPickPool || []).forEach((p) => { p.sweep?.cancel(); p.sweep = null; p.group.style.display = 'none'; });
    }

    /** A pick marker that belongs to one part, created on first use and then reused. */
    getPartPick(index) {
        this.partPickPool = this.partPickPool || [];
        while (this.partPickPool.length <= index) {
            const svgNS = 'http://www.w3.org/2000/svg';
            const g = document.createElementNS(svgNS, 'g');
            g.setAttribute('class', 'fretboard-pick-marker');
            g.style.display = 'none';
            const inner = document.createElementNS(svgNS, 'g');
            inner.setAttribute('class', 'pick-marker-inner');
            const pick = document.createElementNS(svgNS, 'path');
            pick.setAttribute('class', 'pick-strike-shape');
            pick.setAttribute('d', PLECTRUM_PATH);
            pick.setAttribute('transform', PICK_TIP_UP);
            inner.appendChild(pick);
            g.appendChild(inner);
            this.reachGroup.parentNode.appendChild(g);
            this.partPickPool.push({ group: g, pick });
        }
        return this.partPickPool[index];
    }

    /**
     * One pick per part, each in its own vertical lane so picks sounding together never share a line. Lanes follow the
     * parts' colour order, which keeps a part in the same lane from beat to beat. String 1 is the lowest string
     * and the largest number the top one. When the part plays directly connected strings (no gap) the pick starts on the
     * lowest one and sweeps up to the top one, joined by a solid bar with a bead on every string it passes. When there
     * is any gap the pick is not a strum: the pick only touches the lowest string and the higher strings are plucked, shown by a dotted line and hollow beads.
     * @param {Map<number, {strings: Set<number>, trackColor: string, trackGrad: string}>} partPicks
     */
    drawPartPicks(partPicks) {
        const svgNS = 'http://www.w3.org/2000/svg';
        const laneStep = 22 * (this.isLeftHanded ? 1 : -1);
        const reduceMotion = this.still || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
        const yOf = (str) => this.stringYs[this.getVisualString(str)];
        let lane = 0;
        this.strikes = [];

        [...partPicks.entries()].sort((a, b) => a[0] - b[0]).forEach(([, part]) => {
            const strings = [...part.strings].filter(n => n >= 1 && n <= this.stringCount).sort((a, b) => a - b);
            if (strings.length === 0) return;
            // String 1 is the lowest string (bottom line in tab view), the highest number the top one
            const lowest = strings[0];
            const top = strings[strings.length - 1];
            const connected = strings.every((n, i) => i === 0 || n === strings[i - 1] + 1);
            const pick = this.getPartPick(lane);
            const x = this.pickX + lane * laneStep;
            lane++;

            // A strum ends on the top string; anything else touches only the lowest
            const endString = connected ? top : lowest;
            const strum = connected && strings.length > 1;
            pick.group.setAttribute('transform', `translate(${x}, ${yOf(endString)})`);
            pick.group.style.display = '';
            pick.pick.style.fill = part.trackGrad;

            // The brand pick rests on the string with its tip pointed down
            const dir = Math.sign(yOf(this.stringCount) - yOf(1)) || -1;
            pick.pick.setAttribute('transform', PICK_TIP_DOWN);

            pick.sweep?.cancel();
            pick.sweep = null;

            const canAnimate = !reduceMotion && pick.group.animate;
            const startY = yOf(strum ? lowest : endString) - dir * PICK_APPROACH;
            const endY = yOf(endString);
            const travel = Math.abs(endY - startY);
            const ms = strum ? Math.min(240, 100 + 28 * (strings.length - 1)) : 150;
            // Each sounded string answers when the pick reaches it: a damped shimmer from the fretted note to the bridge
            const shimmers = strings.map((str) => {
                const fret = part.frets.get(str) || 0;
                const x0 = fret > 0 ? this.fretWiresX[fret] : this.nutX;
                const x1 = this.bridgeX;
                const delay = Math.min(1, (Math.abs(yOf(str) - startY)) / travel) * 0.8 * ms;
                return { cx: (x0 + x1) / 2, cy: yOf(str), rx: Math.abs(x1 - x0) / 2, delay };
            });
            // What this stroke is, for a picture drawn frame by frame (the cast)
            this.strikes.push({ x, startY, endY, throughY: endY + dir * PICK_THROUGH, ms, color: part.trackColor, shimmers });
            if (canAnimate) {
                // Tip first: approach, push a little way past the string, settle back onto it
                pick.sweep = pick.group.animate([
                    { transform: `translate(${x}px, ${startY}px)`, easing: 'cubic-bezier(0.3, 0.6, 0.4, 1)' },
                    { transform: `translate(${x}px, ${endY + dir * PICK_THROUGH}px)`, offset: 0.8, easing: 'ease-out' },
                    { transform: `translate(${x}px, ${endY}px)` }
                ], { duration: ms });

                shimmers.forEach(({ cx, cy, rx, delay }) => {
                    const env = document.createElementNS(svgNS, 'ellipse');
                    env.setAttribute('class', 'pick-string-shimmer');
                    env.setAttribute('cx', cx);
                    env.setAttribute('cy', cy);
                    env.setAttribute('rx', rx);
                    env.setAttribute('ry', 2);
                    env.style.stroke = part.trackColor;
                    env.style.opacity = 0;
                    this.reachGroup.appendChild(env);
                    env.animate([
                        { transform: 'scaleY(0.3)', opacity: 0.45 },
                        { transform: 'scaleY(1)', opacity: 0.45, offset: 0.15 },
                        { transform: 'scaleY(-0.7)', opacity: 0.3, offset: 0.35 },
                        { transform: 'scaleY(0.4)', opacity: 0.18, offset: 0.55 },
                        { transform: 'scaleY(-0.15)', opacity: 0.08, offset: 0.8 },
                        { transform: 'scaleY(0)', opacity: 0 }
                    ], { duration: 220, delay, fill: 'backwards', easing: 'ease-out' }).onfinish = () => env.remove();
                });
            }

            if (strings.length === 1 || !this.reachGroup) return;

            // Connected: a solid bar the pick travels along. Not connected: a dotted line to the plucked strings, no pick
            const l = document.createElementNS(svgNS, 'line');
            l.setAttribute('class', connected ? 'pick-reach-strum' : 'pick-reach-pluck');
            l.setAttribute('x1', x);
            l.setAttribute('x2', x);
            l.setAttribute('y1', yOf(top));
            l.setAttribute('y2', yOf(lowest));
            l.style.stroke = part.trackColor;
            this.reachGroup.appendChild(l);

            // Beads mark the other sounding strings: filled when strummed, hollow when plucked
            strings.filter(str => str !== endString).forEach((str) => {
                const bead = document.createElementNS(svgNS, 'circle');
                bead.setAttribute('class', connected ? 'pick-reach-bead is-strum' : 'pick-reach-bead is-pluck');
                bead.setAttribute('cx', x);
                bead.setAttribute('cy', yOf(str));
                bead.setAttribute('r', connected ? '3' : '3.4');
                bead.style.fill = connected ? part.trackColor : 'none';
                bead.style.stroke = part.trackColor;
                this.reachGroup.appendChild(bead);
            });
        });
    }

    /**
     * Clear all active markers from the neck
     */
    clearActiveNotes() {
        this.clearPickReach();
        this.clearTrail();
        this.showAhead();
        for (const marker of this.markerPool) {
            marker.element.style.display = 'none';
        }
    }

    /**
     * Interactive SVG Click Handler: maps click position to string & fret, then auditions note
     */
    handleSvgClick(event) {
        if (!this.onFretClick) return;

        // Check if a static string label was directly clicked
        const labelTarget = event.target.closest('.fretboard-string-label');
        if (labelTarget) {
            const atString = parseInt(labelTarget.getAttribute('data-string'), 10);
            const pitch = parseInt(labelTarget.getAttribute('data-pitch'), 10);
            if (atString && !isNaN(pitch)) {
                this.flashNote(atString, 0, pitch);
                this.onFretClick(atString, 0, pitch);
                return;
            }
        }

        // Convert client click coordinates to SVG coordinates
        const ctm = this.svg.getScreenCTM();
        if (!ctm) return;
        const pt = this.svg.createSVGPoint();
        pt.x = event.clientX;
        pt.y = event.clientY;
        const svgPt = pt.matrixTransform(ctm.inverse());

        // Find closest visual line
        let closestLine = 1;
        let minDy = Infinity;
        for (let v = 1; v <= this.stringCount; v++) {
            const dy = Math.abs(svgPt.y - this.stringYs[v]);
            if (dy < minDy) {
                minDy = dy;
                closestLine = v;
            }
        }

        const atString = this.getAtString(closestLine);

        // Determine fret from X position
        let clickedFret = -1;
        if (!this.isLeftHanded) {
            if (svgPt.x < this.nutX) {
                clickedFret = 0;
            } else {
                for (let n = 1; n <= TOTAL_FRETS; n++) {
                    const xLeft = n === 1 ? this.nutX : this.fretWiresX[n - 1];
                    const xRight = this.fretWiresX[n];
                    if (svgPt.x >= xLeft && svgPt.x <= xRight) {
                        clickedFret = n;
                        break;
                    }
                }
            }
        } else {
            if (svgPt.x > this.nutX) {
                clickedFret = 0;
            } else {
                for (let n = 1; n <= TOTAL_FRETS; n++) {
                    const xRight = n === 1 ? this.nutX : this.fretWiresX[n - 1];
                    const xLeft = this.fretWiresX[n];
                    if (svgPt.x >= xLeft && svgPt.x <= xRight) {
                        clickedFret = n;
                        break;
                    }
                }
            }
        }

        if (clickedFret >= 0 && clickedFret <= TOTAL_FRETS) {
            const openPitch = this.getVisualLinePitch(closestLine);
            const pitch = openPitch + clickedFret;
            this.flashNote(atString, clickedFret, pitch);
            this.onFretClick(atString, clickedFret, pitch);
        }
    }

    flashNote(atString, fret, midiPitch) {
        this.updateActiveNotes([{
            string: atString,
            fret: fret,
            midiPitch: midiPitch,
            isDead: false,
            isGhost: false,
            isTieDestination: false,
            trackColorIndex: 0
        }]);
        setTimeout(() => {
            this.clearActiveNotes();
            this.onFlashEnd?.();
        }, 450);
    }

    getDefaultTuning(stringCount) {
        if (stringCount === 4) return [43, 38, 33, 28]; // Bass EADG
        if (stringCount === 5) return [43, 38, 33, 28, 23]; // Bass BEADG
        if (stringCount === 7) return [64, 59, 55, 50, 45, 40, 35]; // 7-String
        if (stringCount === 8) return [64, 59, 55, 50, 45, 40, 35, 30]; // 8-String
        return [64, 59, 55, 50, 45, 40]; // Standard 6-string
    }
}
