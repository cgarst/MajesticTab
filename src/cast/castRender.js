// castRender.js
// Draws the open score as TV video: frames with the app's own cursor, page-turn countdown and (while open) fretboard, plus
// the mixed audio, cut into the segments of an HLS stream (castFmp4.js). The audio is mixed and encoded once up front; a video
// segment is drawn only when the TV asks for it (castFeed.js), so playing starts after the first few seconds are drawn, and a
// seek on the TV is a request for a different segment. See castSession.js for how it is played.
//
// Vertical scroll shows two rows of staff systems scaled to fit; the cursor's row is always the top one. Horizontal scroll
// shows the one long strip with the cursor held at 30% from the left. The score is laid out by the live AlphaTab
// instance (the reader's tab area is covered while casting) and put back as it was afterwards.

import { getMixerTracks, scoreMetronome, staffGroupBounds } from '../gpProcessor/gpPlayer.js';
import { shouldCountInForBar } from '../metronome/practiceDefaults.js';
import { addClicks, countInBar, inCountIn, toSong, toStream } from './castCount.js';
import { gpState, renderGPPage, waitForGpLayout } from '../gpProcessor/gpHandler.js';
import { GP_DENSITY_STEPS, GP_STRETCH_FORCE } from '../gpProcessor/gpProcessor.js';
import { buildPillVPath, READER_CURSOR_WIDTH } from '../utils/readerCursorShape.js';
import { countFor, getShowTurnCount } from '../utils/turnCount.js';
import { buildInit, buildSegment } from './castFmp4.js';
import { chooseSound, clickSamples, mixRecording, readySound } from './castSound.js';
import { castFretboard, fretboardSignature } from './castFretboard.js';

// The picture's size follows the receiver. Google's supported-media table: a Chromecast (1st to 3rd generation) and Android
// TV take H.264 High to level 4.1 at 1080p30, but a Nest Hub is limited to 720p (720p60 on the Hub, 720p30 on the Hub Max)
// and plays only the sound of a larger picture. Both use the level 4.0 string the table lists for MP4 with AAC-LC.
const PROFILES = {
    '1080p': { w: 1920, h: 1080, codec: 'avc1.640028', vertical: 6e6, horizontal: 4e6 },
    '720p': { w: 1280, h: 720, codec: 'avc1.640028', vertical: 3.5e6, horizontal: 2.5e6 },
};
let W = 1920;
let H = 1080;
let VIDEO_CODEC = PROFILES['1080p'].codec;
let MARGIN = 40;            // frame pixels above the first row (vertical)
const FPS = 30;
const RATE = 48000;   // castSound.js mixes a recording at the same rate
// A segment is 6.4 s: a whole number of video frames (192) and of AAC frames (300 of 1024 samples at 48 kHz), so each starts on both
const SEGMENT_FRAMES = 192;
const AAC_PER_SEGMENT = 300;
const AAC_SAMPLES = 1024;
// The stream runs on past the song with its last picture and silence: the TV is paused in there, so the picture stays up (a
// video that finishes gives way to the TV's own idle screen)
const HOLD_SECONDS = 12;

/** The profile for a receiver's model name (`md` in its advertisement). An AirPlay receiver reports `AppleTV`: 1080p, H.264 High (an Apple TV plays level 4.2; unconfirmed on hardware). */
export function profileFor(model = '') {
    return /hub|display|home/i.test(model) && !/streaming|tv|chromecast/i.test(model) ? '720p' : '1080p';
}

function useProfile(name) {
    const p = PROFILES[name] || PROFILES['1080p'];
    W = p.w;
    H = p.h;
    VIDEO_CODEC = p.codec;
    MARGIN = Math.round(H * 0.037);
    return p;
}
const EASE_S = 0.45;        // the scroll to the next row
// How big the notation may be on the TV, as how many layout units go across the screen (fewer is bigger), whatever the
// picture size. Without the limits a one-staff song is drawn huge and a full band's tiny.
export const MIN_UNITS = 1100;
export const MAX_UNITS = 1600;
const READAHEAD = 0.75;     // how much of the next system the fit tries to keep on screen under the cursor's
const CURSOR_AT = 0.3;      // horizontal: where in the frame the cursor is held
const AUDIO_CODEC = 'mp4a.40.2';
const MUXER_URL = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';

let muxerModule = null;
const loadMuxer = () => (muxerModule ||= import(MUXER_URL).catch((error) => { muxerModule = null; throw error; }));

/** Whether this webview can make the video: both encoders, in the codecs a TV plays. */
export async function canRenderCast() {
    useProfile('1080p');
    try {
        if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined' || typeof OffscreenCanvas === 'undefined') return false;
        const video = await VideoEncoder.isConfigSupported({ codec: VIDEO_CODEC, width: W, height: H, bitrate: 6e6, framerate: FPS });
        const audio = await AudioEncoder.isConfigSupported({ codec: AUDIO_CODEC, sampleRate: RATE, numberOfChannels: 2, bitrate: 160000 });
        return Boolean(video.supported && audio.supported);
    } catch (_) {
        return false;
    }
}

/** The settings that change what is drawn, as a comparable string: the cast lays the picture out again when they do. */
export function pictureSignature(api) {
    const { layoutMode, scale, staveProfile } = api.settings.display;   // not the note spacing: the TV has its own
    const root = document.documentElement;
    return JSON.stringify([
        layoutMode, scale, staveProfile,
        (api.tracks || []).map((t) => t.index),
        (api.score?.tracks || []).map((t) => (t.staves || []).map((staff) => [staff.stringTuning?.tunings, staff.capo])),
        api.score?._adaptSummary || null,
        root.getAttribute('data-theme'), root.getAttribute('data-sheet-dark'), root.getAttribute('data-theme-sheet'),
        getComputedStyle(document.body).getPropertyValue('--hue'),
        Boolean(document.getElementById('tabTrackColorSwitch')?.checked),
        getShowTurnCount(),
        fretboardSignature(),
    ]);
}

/** The volume of each track as heard now: muted tracks are silent, and with a solo only the soloed ones sound. */
function trackVolumes() {
    const tracks = getMixerTracks();
    const anySolo = tracks.some((t) => t.solo);
    return new Map(tracks.map((t) => [t.index, (anySolo ? t.solo : !t.mute) ? t.volume : 0]));
}

const aborted = (signal) => { if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError'); };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let fontPromise = null;
/** The notation font as CSS, so a score drawn as an image has its music symbols. */
function notationFontCss() {
    fontPromise ||= (async () => {
        const script = [...document.scripts].find((s) => /alphaTab(\.min)?\.js/i.test(s.src));
        if (!script) throw new Error('The notation font is not loaded');
        const bytes = new Uint8Array(await (await fetch(new URL('font/Bravura.woff2', script.src).href)).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return `@font-face{font-family:'alphaTab';src:url(data:font/woff2;base64,${btoa(binary)}) format('woff2');} .at{font-family:'alphaTab';}`;
    })().catch((error) => { fontPromise = null; throw error; });
    return fontPromise;
}

const surfaceOf = () => document.querySelector('#output .at-surface');

/** The score's tiles (one SVG each) and staff systems, in surface units. */
function readSurface(api) {
    const surface = surfaceOf();
    const box = surface.getBoundingClientRect();
    const tiles = [...surface.querySelectorAll('svg')].map((svg) => {
        const r = svg.getBoundingClientRect();
        return { svg, top: r.top - box.top, left: r.left - box.left, w: r.width, h: r.height };
    });
    // A system is a full-width row; the narrow things AlphaTab also lists are not
    const systems = api.renderer.boundsLookup.staffSystems.filter((s) => s.realBounds.w > box.width * 0.4);
    return { width: box.width, height: box.height, tiles, systems };
}

/** `width` is a CSS width, or a number of px, or null for the sheet's own. */
async function layoutAgain(api, container, width) {
    container.style.width = width == null ? '' : typeof width === 'number' ? `${width}px` : width;
    container.style.minWidth = typeof width === 'number' ? '0' : '';
    const done = new Promise((resolve) => { const off = api.postRenderFinished.on(() => { off(); resolve(); }); });
    api.updateSettings();
    api.render();
    await done;
    await pause(400);   // AlphaTab fills its tiles a moment after it says it is finished
}

/** The paper: the sheet's own background, so Paper: Dark and Theme come out as they are in the reader. */
function sheetBackground() {
    const container = document.querySelector('#output .alphaTabContainer');
    const colour = container ? getComputedStyle(container).backgroundColor : '';
    return !colour || colour === 'rgba(0, 0, 0, 0)' || colour === 'transparent' ? '#ffffff' : colour;
}

/** The reader's cursor is multiplied onto a light sheet and drawn plainly on a dark one (design.css). */
const lightSheet = () => !document.body.matches('.sheet-mode-dark, .theme-sheet-active');

const COLOURED = 'path,text,rect,polygon,polyline,line,circle,ellipse';

/**
 * The tile as an image source. The reader recolours the notation with page CSS (Paper: Dark, Theme), which an SVG drawn
 * as an image does not see, so the colours as the page computes them are written into the copy.
 */
function tileMarkup(t) {
    const clone = t.svg.cloneNode(true);
    const from = t.svg.querySelectorAll(COLOURED);
    const to = clone.querySelectorAll(COLOURED);
    for (let i = 0; i < from.length; i++) {
        const style = getComputedStyle(from[i]);
        to[i].style.fill = style.fill;
        to[i].style.stroke = style.stroke;
    }
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('viewBox', `0 0 ${t.w} ${t.h}`);
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = FONT_PLACE;
    clone.insertBefore(style, clone.firstChild);
    return new XMLSerializer().serializeToString(clone);
}

const FONT_PLACE = '/*notation-font*/';   // the font is large, so it goes into a copy only when the copy is drawn

/** A tile drawn to a canvas at TV scale; the last few are kept. */
function tileCache(tiles, scale, fontCss, keep) {
    const cache = new Map();
    const order = [];
    // Every tile's copy is made now, from the page as it is: later the reader may have drawn something else
    const sources = tiles.map(tileMarkup);
    const paper = sheetBackground();
    return async (i) => {
        if (cache.has(i)) return cache.get(i);
        const t = tiles[i];
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sources[i].replace(FONT_PLACE, () => fontCss));
        await image.decode();
        const canvas = new OffscreenCanvas(Math.ceil(t.w * scale), Math.ceil(t.h * scale));
        // On the CPU like the frame they are drawn into: a tile held by the graphics card is read back for every frame
        const g = canvas.getContext('2d', { willReadFrequently: true });
        g.fillStyle = paper;
        g.fillRect(0, 0, canvas.width, canvas.height);
        g.drawImage(image, 0, 0, canvas.width, canvas.height);
        cache.set(i, canvas);
        order.push(i);
        while (order.length > keep) cache.delete(order.shift());
        return canvas;
    };
}

/** The playhead colour and display font, read from the page's own styles. */
function themeColours() {
    const probe = document.createElement('span');
    probe.style.cssText = 'color:var(--hue);font-family:var(--font-display);position:absolute;visibility:hidden';
    document.body.appendChild(probe);
    const style = getComputedStyle(probe);
    // Colored tracks: the same neutral ink or paper-white as the reader's cursor (design.css)
    const neutral = lightSheet() ? 'rgba(26, 29, 33, 0.88)' : 'rgba(242, 243, 245, 0.92)';
    const hue = document.body.classList.contains('track-colors-on') ? neutral : style.color;
    const out = { hue, display: style.fontFamily };
    // The count-in's card, in the colours of the reader's own (.count-in-display)
    for (const name of ['s2', 'ink', 'ink2', 'action']) {
        probe.style.color = `var(--${name})`;
        out[name] = getComputedStyle(probe).color;
    }
    probe.remove();
    return out;
}

/** Where a beat sits: its x, its system and the cursor's top and height, as the reader's own cursor has them. */
function beatPlacer(api, systems) {
    const lookup = api.renderer.boundsLookup;
    const systemIndex = new Map(systems.map((s, i) => [s, i]));
    const cache = new Map();
    return (beat) => {
        if (!beat) return null;
        if (cache.has(beat)) return cache.get(beat);
        let placed = null;
        const bounds = lookup.findBeat(beat);
        if (bounds) {
            const master = bounds.barBounds.masterBarBounds;
            const group = staffGroupBounds(master) || master.lineAlignedBounds || master.visualBounds;
            const system = master.staffSystemBounds?.visualBounds || master.staffSystemBounds?.realBounds;
            let top = group.y - 15;
            let height = group.h + 27;
            if (system && top + height > system.y + system.h) height = Math.max(30, system.y + system.h - top);
            placed = { x: bounds.onNotesX ?? bounds.realBounds.x, right: master.realBounds.x + master.realBounds.w, system: systemIndex.get(master.staffSystemBounds), top, height };
        }
        cache.set(beat, placed);
        return placed;
    };
}

/**
 * Keeps a tick inside the score. The sound runs on after the last note (its ring, or the end of a recording), and there the
 * cursor and the page stay where the song ended.
 */
function withinScore(api) {
    const bars = api.tickCache.masterBars;
    const last = bars[bars.length - 1].end - 1;
    return (tick) => Math.min(last, Math.max(0, tick));
}

/**
 * Where the music is at a tick: what `place(beat)` says, its `x` gliding from one placed beat to the next. Many beats have no
 * place on the page (often a track resting under another), so each track is asked. The cursor is at the latest beat that has
 * a place and is on its way to the first later one further along the line that has one, however many lie between; so it
 * never waits on a beat that cannot be placed. The last one of a line has no other to go to, so it heads for the end of its
 * bar (`here.right`), as the reader's cursor does. Null only before the first beat with a place.
 */
function followBeats(api, place) {
    const all = new Set(api.tracks.map((t) => t.index));
    const each = api.tracks.map((t) => new Set([t.index]));
    const inside = withinScore(api);
    /** The end of the bar at `from`, as something to glide to; null if it is not further along. */
    const barEnd = (from) => {
        const bar = api.tickCache.masterBars.find((b) => from.start >= b.start && from.start < b.end);
        return bar && from.here.right > from.here.x ? { start: bar.end, here: { x: from.here.right } } : null;
    };
    /** Every track's beat at `tick`, with its place (or null). */
    const beatsAt = (tick) => each.map((only) => api.tickCache.findBeat(only, tick, null)).filter(Boolean)
        .map((found) => ({ start: found.start, end: found.end, here: place(found.beat) }));
    /** The first placed beat starting after `from` that is further along the same line, or null. */
    const onward = (from, beats) => {
        let at = Math.min(...beats.map((b) => b.end));
        for (let step = 0; step < 32 && Number.isFinite(at); step++) {
            const next = beatsAt(at);
            const placed = next.filter((b) => b.here && b.start > from.start);
            if (placed.some((b) => b.here.system !== from.here.system)) return null;   // the line ends first
            const further = placed.filter((b) => b.here.x > from.here.x).sort((a, b) => a.start - b.start)[0];
            if (further) return further;
            const later = Math.min(...next.map((b) => b.end));
            if (!(later > at)) return null;
            at = later;
        }
        return null;
    };
    return (at) => {
        let tick = inside(at);
        for (let back = 0; back < 16; back++) {
            const beats = beatsAt(tick);
            const from = beats.filter((b) => b.here).sort((a, b) => b.start - a.start)[0];
            if (from) {
                const next = onward(from, beats) || barEnd(from);
                if (!next) return from.here;
                const now = back ? inside(at) : tick;   // a held beat still glides with the music
                const f = Math.min(1, Math.max(0, (now - from.start) / (next.start - from.start)));
                return { ...from.here, x: from.here.x + (next.here.x - from.here.x) * f };
            }
            const found = api.tickCache.findBeat(all, tick, null);
            if (!found || found.start <= 0) return null;
            tick = found.start - 1;
        }
        return null;
    };
}

/** The cursor at a tick in the vertical view. */
function cursorAt(api, place) {
    const follow = followBeats(api, (beat) => {
        const placed = place(beat);
        return placed && placed.system != null ? placed : null;
    });
    return (tick) => follow(tick) || { system: 0, x: 0, top: 0, height: 100 };
}

const smooth = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));

/**
 * How many layout units the vertical view puts across a `w` pixel wide picture. It aims to fit a system and most of the next
 * (`ahead`, their tallest height in units) into `budget` pixels, within the size limits; the tallest single system (`single`)
 * must fit whole, even if that takes a smaller size than the limit.
 */
export function unitsAcross({ w, budget, ahead, single }) {
    const fit = (height) => (w * height) / budget;
    return Math.round(Math.max(Math.min(MAX_UNITS, Math.max(MIN_UNITS, fit(ahead))), fit(single)));
}

/** The default view: the cursor's staff system on top and the next below it (more when they are short). */
async function verticalView(api, container, fontCss) {
    const board = castFretboard(api, W);
    const area = H - (board?.height || 0);   // the score's part of the picture
    const inside = withinScore(api);
    const budget = area - 2 * MARGIN;
    let widthUnits = MIN_UNITS;
    for (let pass = 0; pass < 3; pass++) {
        await layoutAgain(api, container, widthUnits);
        const { systems } = readSurface(api);
        let ahead = 0;
        let single = 0;
        systems.forEach((s, j) => {
            const a = s.visualBounds;
            const b = systems[j + 1]?.visualBounds;
            ahead = Math.max(ahead, (b ? b.y + b.h * READAHEAD : a.y + a.h) - a.y);
            single = Math.max(single, a.h);
        });
        const next = unitsAcross({ w: W, budget, ahead, single });
        if (Math.abs(next - widthUnits) < 6) break;
        widthUnits = next;
    }
    const { width, tiles, systems } = readSurface(api);
    const scale = W / width;
    const tile = tileCache(tiles, scale, fontCss, 10);
    const place = beatPlacer(api, systems);
    const cursor = cursorAt(api, place);
    const colours = themeColours();
    const paper = sheetBackground();
    // The scroll position of every frame, worked out up front so that a segment can be drawn without the ones before it
    const scroll = (rows) => {
        const ys = new Float32Array(rows.length);
        let target = 0;
        let from = systems[0].realBounds.y;
        let since = -1e9;
        let y = from;
        for (let i = 0; i < rows.length; i++) {
            const seconds = i / FPS;
            if (rows[i] !== target) { from = y; target = rows[i]; since = seconds; }
            y = from + (systems[target].realBounds.y - from) * smooth((seconds - since) / EASE_S);
            ys[i] = y;
        }
        return ys;
    };

    const draw = async (g, tick, y, mark, cursorShown = true, ms = 0, msAt = null) => {
        const c = cursor(tick);
        const viewTop = y - MARGIN / scale;
        const viewH = H / scale;
        g.fillStyle = paper;
        g.fillRect(0, 0, W, H);
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (t.top + t.h < viewTop || t.top > viewTop + viewH) continue;
            g.drawImage(await tile(i), t.left * scale, (t.top - viewTop) * scale);
        }
        if (cursorShown) drawCursor(g, colours, scale, (c.x - READER_CURSOR_WIDTH / 2), c.top - viewTop, c.height);
        if (mark?.n) {
            const staff = staffGroupBounds(systems[c.system].bars?.[0]) || systems[c.system].visualBounds;
            drawTurnMark(g, colours, scale, -6, Math.max(staff.y - 36, viewTop + 2) - viewTop, mark);
        }
        await board?.draw(g, cursorShown ? inside(tick) : null, area, ms, msAt);
    };
    return { draw, scroll, system: (tick) => cursor(tick).system };
}

/** The app's cursor: a pill with a pointed bottom and a 2 px outline in the playhead colour. */
function drawCursor(g, colours, scale, x, y, height) {
    g.save();
    g.globalCompositeOperation = lightSheet() ? 'multiply' : 'source-over';
    g.translate(x * scale, y * scale);
    g.scale(scale, scale);
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.lineCap = 'round';
    g.strokeStyle = colours.hue;
    g.stroke(new Path2D(buildPillVPath(READER_CURSOR_WIDTH, height)));
    g.restore();
}

/** The page-turn countdown: the number and a double chevron, as the reader draws it. */
function drawTurnMark(g, colours, scale, x, y, mark) {
    g.save();
    g.translate(x * scale, y * scale);
    g.scale(scale, scale);
    g.fillStyle = colours.hue;
    g.strokeStyle = colours.hue;
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    g.font = `600 20px ${colours.display}`;
    g.fillText(String(mark.n), 16, mark.up ? 33 : 18);
    g.save();
    g.translate(10, mark.up ? 0 : 21);
    if (mark.up) { g.translate(6, 6); g.rotate(Math.PI); g.translate(-6, -6); }
    g.lineWidth = 1.6;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(2, 2); g.lineTo(6, 5.5); g.lineTo(10, 2);
    g.moveTo(2, 6.5); g.lineTo(6, 10); g.lineTo(10, 6.5);
    g.stroke();
    g.restore();
    g.restore();
}

/** The count-in over the top of the picture, as the reader shows it: the beat's number and a dot for each beat. */
function drawCount(g, colours, beat, beats) {
    const u = (H / 1080) * 2;   // read from across a room
    const w = Math.max(72, beats * 12 + 24) * u;
    const top = 16 * u;
    g.save();
    g.fillStyle = colours.s2;
    g.beginPath();
    g.roundRect((W - w) / 2, top, w, 82 * u, 10 * u);
    g.fill();
    g.fillStyle = colours.ink;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `700 ${44 * u}px ${colours.display}`;
    g.fillText(String(beat), W / 2, top + 34 * u);
    for (let i = 0; i < beats; i++) {
        const active = i + 1 === beat;
        g.globalAlpha = active ? 1 : i + 1 < beat ? 0.7 : 0.35;
        g.fillStyle = !active ? colours.ink2 : beat === 1 ? colours.action : colours.ink;
        g.beginPath();
        g.arc(W / 2 + (i - (beats - 1) / 2) * 12 * u, top + 68 * u, (active ? 3.75 : 3) * u, 0, Math.PI * 2);
        g.fill();
    }
    g.restore();
}

/** Horizontal scroll: the one long strip, the cursor held at a fixed place while the score moves under it. */
async function horizontalView(api, fontCss) {
    const { width, height, tiles, systems } = readSurface(api);
    const board = castFretboard(api, W);
    const area = H - (board?.height || 0);   // the score's part of the picture
    const inside = withinScore(api);
    // The one long system, within the same size limits, and never taller than its part of the picture
    const scale = Math.min((area * 0.92) / height, Math.max(W / MAX_UNITS, Math.min(W / MIN_UNITS, (area * 0.78) / height)));
    const bandH = Math.ceil(height * scale);
    const bandTop = Math.round((area - bandH) / 2);
    const tile = tileCache(tiles, scale, fontCss, 4);
    const lookup = api.renderer.boundsLookup;
    const xs = new Map();
    const follow = followBeats(api, (beat) => {
        if (!beat) return null;
        if (!xs.has(beat)) {
            const b = lookup.findBeat(beat);
            const bar = b?.barBounds.masterBarBounds.realBounds;
            xs.set(beat, b ? { x: b.onNotesX ?? b.realBounds.x, right: bar.x + bar.w } : null);
        }
        return xs.get(beat);
    });
    const cursorX = (tick) => follow(tick)?.x ?? 0;
    const viewW = W / scale;
    const paper = sheetBackground();
    const draw = async (g, tick, _y, _mark, cursorShown = true, ms = 0, msAt = null) => {
        const x = cursorX(tick);
        const viewX = Math.min(Math.max(0, x - viewW * CURSOR_AT), Math.max(0, width - viewW));
        g.fillStyle = '#1b2230';
        g.fillRect(0, 0, W, H);
        g.fillStyle = paper;
        g.fillRect(0, bandTop, W, bandH);
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (t.left + t.w < viewX || t.left > viewX + viewW) continue;
            g.drawImage(await tile(i), (t.left - viewX) * scale, bandTop + t.top * scale);
        }
        g.fillStyle = 'rgba(40,110,255,.75)';
        if (cursorShown) g.fillRect((x - viewX) * scale - 2, bandTop, 4, bandH);
        await board?.draw(g, cursorShown ? inside(tick) : null, area, ms, msAt);
    };
    void systems;
    return { draw, scroll: null, system: () => 0 };
}

/** The song's audio and, for each moment of it, the tick it is at (a chunk's tick is where it ends, so pair it by samples). */
async function renderAudio(api, signal, report) {
    const exporter = await api.exportAudio({
        sampleRate: RATE,
        masterVolume: 1,          // the TV's own volume is the volume
        metronomeVolume: 0,
        trackVolume: trackVolumes(),
        trackTranspositionPitches: new Map(),
        useSyncPoints: false,
    });
    const chunks = [];
    const table = [[0, 0]];
    let frames = 0;
    let endMs = 0;
    try {
        for (;;) {
            aborted(signal);
            const chunk = await exporter.render(100);
            if (!chunk) break;
            chunks.push(chunk.samples);
            frames += chunk.samples.length / 2;
            // The synth goes back to tick 0 once the last note is played, while its ring is still being exported
            table.push([frames / (RATE / 1000), Math.max(table[table.length - 1][1], chunk.currentTick)]);
            endMs = chunk.endTime;
            report(Math.min(1, endMs / Math.max(1, api.endTime || endMs)));
        }
    } finally {
        exporter.destroy();
    }
    const tickAt = (ms) => {
        let lo = 0;
        let hi = table.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (table[mid][0] <= ms) lo = mid; else hi = mid - 1; }
        const [t0, k0] = table[lo];
        const next = table[lo + 1];
        return next ? k0 + (next[1] - k0) * ((ms - t0) / (next[0] - t0 || 1)) : k0;
    };
    // Where a tick of the score is heard: the first moment whose tick has reached it
    const msAt = (tick) => {
        let lo = 0;
        let hi = table.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (table[mid][1] >= tick) hi = mid; else lo = mid + 1; }
        const [t1, k1] = table[lo];
        const [t0, k0] = table[Math.max(0, lo - 1)];
        return k1 > k0 ? t0 + (t1 - t0) * ((tick - k0) / (k1 - k0)) : t1;
    };
    return { chunks, endMs, tickAt, msAt };
}

/** The mix as AAC frames, one per 1024 samples, and the codec details the init segment needs. */
async function encodeAudio(chunks, signal, report) {
    const frames = [];
    let meta = null;
    let failure = null;
    const sound = new AudioEncoder({
        output: (chunk, info) => {
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            frames.push(data);
            meta ||= info;
        },
        error: (e) => { failure = e; },
    });
    sound.configure({ codec: AUDIO_CODEC, sampleRate: RATE, numberOfChannels: 2, bitrate: 160000 });
    let at = 0;
    for (const interleaved of chunks) {
        aborted(signal);
        const n = interleaved.length / 2;
        const planar = new Float32Array(interleaved.length);
        for (let i = 0; i < n; i++) { planar[i] = interleaved[2 * i]; planar[n + i] = interleaved[2 * i + 1]; }
        const data = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((at * 1e6) / RATE), data: planar });
        sound.encode(data);
        data.close();
        at += n;
        while (sound.encodeQueueSize > 16) await pause(1);
        report(at / Math.max(1, chunks.reduce((m, c) => m + c.length / 2, 0)));
    }
    await sound.flush();
    if (failure) throw failure;
    if (!frames.length || !meta) throw new Error('The sound could not be encoded');
    return { frames, meta };
}

/**
 * The song as a stream: the audio is ready, and `init()` and `segment(n)` draw the pieces the TV asks for. The reader's own
 * layout is changed (vertical) until `dispose()`.
 * @param {object} options
 * @param {object} options.api the open score's AlphaTab instance
 * @param {'1080p'|'720p'} [options.profile] the picture size (see `profileFor`)
 * @param {(phase:'layout'|'audio', fraction:number) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ seconds: number, segmentSeconds: number, count: number, init: () => Promise<Uint8Array>, segment: (n: number) => Promise<Uint8Array>, dispose: () => Promise<void> }>}
 */
export async function createCastStream({ api, profile = '1080p', onProgress = () => {}, signal }) {
    const chosen = useProfile(profile);
    const muxerModule = await loadMuxer();
    // AlphaTab sizes its music symbols (clefs, time signatures, rests) with page CSS, which a tile drawn as an image does not
    // see; each symbol's own size is a percentage of this one
    const fontCss = `${await notationFontCss()} .at{font-size:${api.settings.display.resources.engravingSettings.musicFontSize}px;}`;
    const container = gpState.canvases[0]?.container;
    if (!container) throw new Error('The tab is not ready');
    const output = document.getElementById('output');
    let saved = { width: container.style.width, minWidth: container.style.minWidth };
    let ours = null;   // the width the cast last gave the sheet; any other is the reader's own, to be put back later
    let touched = false;
    let view = null;
    let horizontal = false;
    let showCount = false;
    let colours = null;

    /** Lays the score out for the TV as the reader's settings have it now, and copies what there is to draw. */
    const buildView = async () => {
        await waitForGpLayout();
        if (gpState.canvases[0]?.container !== container) throw new DOMException('Cancelled', 'AbortError');   // another score
        if (container.style.width !== ours) saved = { width: container.style.width, minWidth: container.style.minWidth };
        // The Page layout shows copies of the score and holds the sheet itself off the page; the cast draws from the sheet
        if (!output.contains(container)) output.appendChild(container);
        horizontal = api.settings.display.layoutMode === window.alphaTab.LayoutMode.Horizontal;
        showCount = !horizontal && getShowTurnCount();
        touched = true;
        colours = themeColours();
        // The TV is a large display whatever this device is: it has the spacing a large display gets, not the one chosen here
        api.settings.display.stretchForce = GP_DENSITY_STEPS.normal;
        if (horizontal) {
            await layoutAgain(api, container, 'max-content');
            view = await horizontalView(api, fontCss);
        } else {
            view = await verticalView(api, container, fontCss);
        }
        ours = container.style.width;
    };
    const dispose = async () => {
        // The reader's own layout comes back; a different score has a sheet of its own and needs nothing
        if (!touched || gpState.canvases[0]?.container !== container) return;
        touched = false;
        api.settings.display.stretchForce = GP_STRETCH_FORCE;   // the reader's own spacing again
        const pages = document.getElementById('pageModeRadio');
        if (pages?.checked) {
            container.remove();
            container.style.width = '';
            api.updateSettings();
            gpState.lastLayoutDimensions = null;
            renderGPPage(output, true, document.getElementById('continuousModeRadio'));
            return;
        }
        if (container.style.width !== ours) return;   // the reader has laid it out again since
        await layoutAgain(api, container, saved.width || null).catch(() => {});
        container.style.minWidth = saved.minWidth;
    };
    try {
        onProgress('layout', 0);
        await buildView();
        aborted(signal);
        onProgress('layout', 1);

        /** What the TV hears: the Synth, or the Original's mix, already encoded. */
        const listen = async (report) => {
            await readySound();
            const choice = chooseSound();
            let audio = null;
            let notice = choice.kind === 'unavailable' ? choice.reason : '';
            if (choice.kind === 'recording') {
                try {
                    audio = await mixRecording(choice.recording, { signal, report: (f) => report(f * 0.7) });
                } catch (error) {
                    if (error?.name === 'AbortError') throw error;
                    notice = error.message || String(error);
                }
            }
            const kind = audio ? 'recording' : 'synth';
            audio ||= await renderAudio(api, signal, (f) => report(f * 0.7));
            // A recording without sync points has no beats to click on or count to
            const metronome = audio.mapped === false ? null : scoreMetronome({ recording: kind === 'recording' });
            if (metronome?.on) {
                const clicks = metronome.beats.filter((_, i) => !metronome.mask || metronome.mask[i])
                    .map((b) => ({ ms: audio.msAt(b.tick), accent: b.accent }));
                addClicks(audio.chunks, clicks, await clickSamples(), RATE);
            }
            const silence = Array.from({ length: HOLD_SECONDS }, () => new Float32Array(RATE * 2));
            const aac = await encodeAudio([...audio.chunks, ...silence], signal, (f) => report(0.7 + 0.3 * f));
            return { kind, notice, audio, aac, beats: metronome?.beats || null, source: kind === 'recording' ? choice.recording.source : null };
        };
        /** Everything drawn over that sound's timing. */
        const place = (heard) => {
            const { audio } = heard;
            const total = Math.floor((audio.endMs / 1000 + HOLD_SECONDS) * FPS);
            const counting = showCount && audio.mapped !== false;
            // The turn countdown needs to know, for every frame, how long until the cursor changes row
            const rows = new Int16Array(total);
            for (let i = 0; i < total; i++) rows[i] = view.system(audio.tickAt((i * 1000) / FPS));
            const nextChange = new Int32Array(total).fill(-1);
            for (let i = total - 2; i >= 0; i--) nextChange[i] = rows[i + 1] !== rows[i] ? i + 1 : nextChange[i + 1];
            return {
                ...heard, total, songFrames: total,
                lead: null,                 // the count-in in the stream (see setCountIn)
                sound: heard.aac.frames,    // the stream's AAC frames, the count-in's among them
                count: Math.ceil(total / SEGMENT_FRAMES),
                scrolls: view.scroll ? view.scroll(rows) : null,
                markAt: (i) => {
                    const j = nextChange[i];
                    if (!counting || j < 0) return null;
                    const n = countFor((j - i) / FPS);
                    return n ? { n, up: rows[j] < rows[i] } : null;
                },
            };
        };
        let now = place(await listen((f) => onProgress('audio', f)));

        /** `now` with the count-in `lead` (from countInAt) in its stream, or with none. */
        const withCountIn = async (lead) => {
            let sound = now.aac.frames;
            if (lead) {
                const samples = lead.frames * AAC_SAMPLES;
                const chunk = new Float32Array(samples * 2);
                const clicks = Array.from({ length: lead.beats }, (_, n) => ({ ms: n * lead.intervalMs, accent: n === 0 }));
                addClicks([chunk], clicks, await clickSamples(), RATE);
                const { frames: counted } = await encodeAudio([chunk], signal, () => {});
                const cut = Math.round((lead.at * RATE) / AAC_SAMPLES);
                sound = [...sound.slice(0, cut), ...counted.slice(0, lead.frames), ...sound.slice(cut)];
            }
            const total = now.songFrames + Math.round((lead?.length || 0) * FPS);
            return { ...now, lead, sound, total, count: Math.ceil(total / SEGMENT_FRAMES) };
        };

        let failure = null;
        let bucket = [];
        let videoMeta = null;
        // This webview's encoder reports no usable duration for a chunk, so each is kept with its data and counted by position
        const video = new VideoEncoder({
            output: (chunk, info) => {
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                bucket.push({ data, key: chunk.type === 'key' });
                videoMeta ||= info;
            },
            error: (e) => { failure = e; },
        });
        // Real time rather than quality: no frame is held back to be reordered, so the samples stay in the order they were drawn
        video.configure({ codec: VIDEO_CODEC, width: W, height: H, bitrate: horizontal ? chosen.horizontal : chosen.vertical, framerate: FPS, latencyMode: 'realtime' });
        const canvas = new OffscreenCanvas(W, H);
        const g = canvas.getContext('2d', { willReadFrequently: true });

        /** Draws frames `first` up to `last` and returns them encoded, the first one a keyframe. */
        const frames = async (first, last) => {
            bucket = [];
            for (let i = first; i < last; i++) {
                aborted(signal);
                if (failure) throw failure;
                const t = i / FPS;
                const song = toSong(now.lead, t);
                const j = Math.max(0, Math.min(now.songFrames - 1, Math.round(song * FPS)));   // the same moment of the song
                const counting = inCountIn(now.lead, t);
                await view.draw(g, now.audio.tickAt(song * 1000), now.scrolls?.[j], counting ? null : now.markAt(j), now.audio.mapped !== false, song * 1000, now.audio.msAt);
                if (counting) {
                    const beat = Math.min(now.lead.beats, 1 + Math.floor(((t - now.lead.at) * 1000) / now.lead.intervalMs));
                    drawCount(g, colours, beat, now.lead.beats);
                }
                // Handed over as pixels with the colour declared: a frame taken straight from the canvas is encoded as full-range
                // sRGB (yuvj420p), which a Nest Hub decodes as black. TVs and the Hub play limited-range BT.709.
                const frame = new VideoFrame(g.getImageData(0, 0, W, H).data, {
                    format: 'RGBA',
                    codedWidth: W,
                    codedHeight: H,
                    timestamp: Math.round((i * 1e6) / FPS),
                    colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
                });
                video.encode(frame, { keyFrame: i === first });
                frame.close();
                while (video.encodeQueueSize > 8) await pause(1);
                if (i % 8 === 0) await pause(0);
            }
            await video.flush();
            if (failure) throw failure;
            if (bucket.length !== last - first) throw new Error('The video encoder gave a different number of frames than it was sent');
            return bucket;
        };

        let init = null;
        const initOnce = async () => {
            if (init) return init;
            const first = (await frames(0, 1))[0];
            init = await buildInit(muxerModule, {
                width: W, height: H, rate: RATE,
                video: { data: first.data, meta: videoMeta },
                audio: { data: now.sound[0], meta: now.aac.meta },
            });
            return init;
        };

        // One piece is drawn at a time (they share the canvas and the encoder), and the layout is not put back during one
        let chain = Promise.resolve();
        const serial = (fn) => {
            const run = chain.then(fn);
            chain = run.catch(() => {});
            return run;
        };

        return {
            /** What an AirPlay receiver is told in the master playlist: the one picture's size, codecs and top bit rate */
            get media() { return { width: W, height: H, codecs: `${VIDEO_CODEC},${AUDIO_CODEC}`, bandwidth: Math.round(Math.max(chosen.horizontal, chosen.vertical) + 160000) }; },
            get seconds() { return now.total / FPS; },
            /** Where the music ends; `seconds` is the whole stream, the held picture after it included. */
            get songSeconds() { return now.audio.endMs / 1000; },
            segmentSeconds: SEGMENT_FRAMES / FPS,
            get count() { return now.count; },
            /** The score tick at `seconds` of the song's sound, and the reverse: the cast's clock is the sound's own */
            tickAt: (seconds) => now.audio.tickAt(seconds * 1000),
            secondsAt: (tick) => now.audio.msAt(tick) / 1000,
            /** The TV's clock runs through the count-in too; these go between it and the song's */
            songTime: (seconds) => toSong(now.lead, seconds),
            streamTime: (seconds) => toStream(now.lead, seconds),
            countingAt: (seconds) => inCountIn(now.lead, seconds),
            get countIn() { return now.lead; },
            /** The count-in that Play at `seconds` of the song has under `mode` (Off, On, Beginning only), or null. */
            countInAt: (seconds, mode) => {
                const bar = countInBar(now.beats, now.audio.msAt, seconds * 1000);
                if (!bar || !shouldCountInForBar(mode, bar.isBeatOne)) return null;
                // Whole AAC frames, so that the sound joins and the picture stays with it
                const frames = Math.round((bar.beats * bar.intervalMs * RATE) / (1000 * AAC_SAMPLES));
                const at = (Math.floor((Math.max(0, seconds) * RATE) / AAC_SAMPLES) * AAC_SAMPLES) / RATE;
                return { ...bar, at, frames, length: (frames * AAC_SAMPLES) / RATE };
            },
            /** Puts that count-in into the stream (null takes it out). Segments drawn before are out of date. */
            setCountIn: (lead) => serial(async () => { now = await withCountIn(lead); }),
            /** 'synth' or 'recording': the sound the TV has, and why it is not the one chosen when that is so */
            get sound() { return { kind: now.kind, notice: now.notice, source: now.source }; },
            init: () => serial(async () => (await initOnce()).bytes),
            segment: (n) => serial(async () => {
                const { tracks } = await initOnce();
                const first = n * SEGMENT_FRAMES;
                const last = Math.min(now.total, first + SEGMENT_FRAMES);
                if (n < 0 || first >= now.total) throw new Error('There is no such part of the song');
                const drawn = await frames(first, last);
                const at = (i) => Math.round((i * tracks.video.timescale) / FPS);
                const samples = drawn.map((d, k) => ({ data: d.data, key: d.key, duration: at(first + k + 1) - at(first + k) }));
                const firstSound = n * AAC_PER_SEGMENT;
                const sound = now.sound.slice(firstSound, last === now.total ? undefined : firstSound + AAC_PER_SEGMENT)
                    .map((data) => ({ data, key: true, duration: AAC_SAMPLES }));
                return buildSegment(tracks, n, { base: at(first), samples }, { base: firstSound * AAC_SAMPLES, samples: sound });
            }),
            /**
             * A setting changed: mixes the sound again, lays the picture out again, or both, and returns where `seconds` of the
             * old stream is in the new (the same bar and beat). Segments drawn before are out of date, so the caller drops them.
             */
            change: ({ sound = false, picture = false }, report = () => {}) => serial(async () => {
                const before = now;
                if (picture) await buildView();
                const next = place(sound ? await listen(report) : before);
                now = next;   // without a count-in: its timing was the old sound's
                return {
                    kind: next.kind,
                    notice: next.notice,
                    seconds: next.total / FPS,
                    songSeconds: next.audio.endMs / 1000,
                    count: next.count,
                    resume: (sec) => Math.min(next.audio.endMs / 1000 - 0.5, Math.max(0, next.audio.msAt(before.audio.tickAt(sec * 1000)) / 1000)),
                };
            }),
            /** `keepLayout` when the reader is about to open another file, which lays itself out. */
            dispose: async ({ keepLayout = false } = {}) => { await chain; try { video.close(); } catch (_) {} if (!keepLayout) await dispose(); },
        };
    } catch (error) {
        await dispose();
        throw error;
    }
}
