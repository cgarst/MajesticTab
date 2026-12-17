// castRender.js
// Renders the open score as a TV video: 1080p frames with the app's own cursor and page-turn countdown, plus the mixed
// audio, muxed into one MP4 the TV can play from a file. It runs far faster than real time (a 4 minute song in under a
// minute), so the device is only a controller afterwards. See castSession.js for what happens to the file.
//
// Vertical scroll shows two rows of staff systems scaled to fit; the cursor's row is always the top one. Horizontal scroll
// shows the one long strip with the cursor held at 30% from the left. The score is laid out by the live AlphaTab
// instance (the reader's tab area is covered while casting) and put back as it was afterwards.

import { getMixerTracks, staffGroupBounds } from '../gpProcessor/gpPlayer.js';
import { buildPillVPath, READER_CURSOR_WIDTH } from '../utils/readerCursorShape.js';
import { countFor, getShowTurnCount } from '../utils/turnCount.js';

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
const RATE = 44100;

/** The profile for a receiver's model name (`md` in its advertisement). */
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
const CURSOR_AT = 0.3;      // horizontal: where in the frame the cursor is held
const AUDIO_CODEC = 'mp4a.40.2';
const MUXER_URL = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.mjs';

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

async function layoutAgain(api, container, widthPx) {
    container.style.width = widthPx == null ? '' : `${widthPx}px`;
    container.style.minWidth = widthPx == null ? '' : '0';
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
const lightSheet = () => !document.body.classList.contains('sheet-mode-dark');

const COLOURED = 'path,text,rect,polygon,polyline,line,circle,ellipse';

/**
 * The tile as an image source. The reader recolours the notation with page CSS (Paper: Dark, Theme), which an SVG drawn
 * as an image does not see, so the colours as the page computes them are written into the copy.
 */
function tileMarkup(t, fontCss) {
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
    style.textContent = fontCss;
    clone.insertBefore(style, clone.firstChild);
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
}

/** A tile drawn to a canvas at TV scale; the last few are kept. */
function tileCache(tiles, scale, fontCss, keep) {
    const cache = new Map();
    const order = [];
    const sources = new Map();
    const paper = sheetBackground();
    return async (i) => {
        if (cache.has(i)) return cache.get(i);
        const t = tiles[i];
        if (!sources.has(i)) sources.set(i, tileMarkup(t, fontCss));
        const image = new Image();
        image.src = sources.get(i);
        await image.decode();
        const canvas = new OffscreenCanvas(Math.ceil(t.w * scale), Math.ceil(t.h * scale));
        const g = canvas.getContext('2d');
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
    const out = { hue: style.color, display: style.fontFamily };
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
            placed = { x: bounds.onNotesX ?? bounds.realBounds.x, system: systemIndex.get(master.staffSystemBounds), top, height };
        }
        cache.set(beat, placed);
        return placed;
    };
}

/** The cursor at a tick, moved smoothly between this beat and the next. */
function cursorAt(api, place) {
    const tracks = new Set(api.tracks.map((t) => t.index));
    return (tick) => {
        const found = api.tickCache.findBeat(tracks, tick, null);
        const a = place(found?.beat);
        if (!a || a.system == null) return { system: 0, x: 0, top: 0, height: 100 };
        const b = place(api.tickCache.findBeat(tracks, found.end, null)?.beat);
        if (!b || b.system !== a.system || b.x <= a.x) return { system: a.system, x: a.x, top: a.top, height: a.height };
        const span = found.end - found.start;
        const f = span > 0 ? Math.min(1, Math.max(0, (tick - found.start) / span)) : 0;
        return { system: a.system, x: a.x + (b.x - a.x) * f, top: a.top, height: a.height };
    };
}

const smooth = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));

/** The default view: two rows of staff systems, the cursor's the top one, scaled so the tallest pair fits the frame. */
async function verticalView(api, container, fontCss) {
    const budget = H - 2 * MARGIN;
    let widthUnits = 800;
    for (let pass = 0; pass < 3; pass++) {
        await layoutAgain(api, container, widthUnits);
        const { systems } = readSurface(api);
        let tallest = 0;
        systems.forEach((s, j) => {
            const a = s.visualBounds;
            const b = systems[j + 1]?.visualBounds;
            tallest = Math.max(tallest, (b ? b.y + b.h : a.y + a.h) - a.y);
        });
        const next = Math.round(W / (budget / tallest));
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
    const state = { target: 0, from: 0, since: -1e9, y: systems[0].realBounds.y };

    const draw = async (g, tick, seconds, mark) => {
        const c = cursor(tick);
        if (c.system !== state.target) { state.from = state.y; state.target = c.system; state.since = seconds; }
        const dest = systems[state.target].realBounds.y;
        state.y = state.from + (dest - state.from) * smooth((seconds - state.since) / EASE_S);
        const viewTop = state.y - MARGIN / scale;
        const viewH = H / scale;
        g.fillStyle = paper;
        g.fillRect(0, 0, W, H);
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (t.top + t.h < viewTop || t.top > viewTop + viewH) continue;
            g.drawImage(await tile(i), t.left * scale, (t.top - viewTop) * scale);
        }
        drawCursor(g, colours, scale, (c.x - READER_CURSOR_WIDTH / 2), c.top - viewTop, c.height);
        if (mark?.n) {
            const staff = staffGroupBounds(systems[c.system].bars?.[0]) || systems[c.system].visualBounds;
            drawTurnMark(g, colours, scale, -6, Math.max(staff.y - 36, viewTop + 2) - viewTop, mark);
        }
    };
    return { draw, system: (tick) => cursor(tick).system };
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

/** Horizontal scroll: the one long strip, the cursor held at a fixed place while the score moves under it. */
async function horizontalView(api, fontCss) {
    const { width, height, tiles, systems } = readSurface(api);
    const scale = Math.min(3, (H * 0.78) / height);
    const bandH = Math.ceil(height * scale);
    const bandTop = Math.round((H - bandH) / 2);
    const tile = tileCache(tiles, scale, fontCss, 4);
    const lookup = api.renderer.boundsLookup;
    const tracks = new Set(api.tracks.map((t) => t.index));
    const xs = new Map();
    const beatX = (beat) => {
        if (!beat) return null;
        if (!xs.has(beat)) { const b = lookup.findBeat(beat); xs.set(beat, b ? (b.onNotesX ?? b.realBounds.x) : null); }
        return xs.get(beat);
    };
    const cursorX = (tick) => {
        const found = api.tickCache.findBeat(tracks, tick, null);
        const x0 = beatX(found?.beat);
        if (x0 == null) return 0;
        const x1 = beatX(api.tickCache.findBeat(tracks, found.end, null)?.beat);
        if (x1 == null || x1 <= x0) return x0;
        const span = found.end - found.start;
        return x0 + (x1 - x0) * (span > 0 ? Math.min(1, Math.max(0, (tick - found.start) / span)) : 0);
    };
    const viewW = W / scale;
    const paper = sheetBackground();
    const draw = async (g, tick) => {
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
        g.fillRect((x - viewX) * scale - 2, bandTop, 4, bandH);
    };
    void systems;
    return { draw, system: () => 0 };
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
            table.push([frames / (RATE / 1000), chunk.currentTick]);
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
    return { chunks, endMs, tickAt };
}

/**
 * @param {object} options
 * @param {object} options.api the open score's AlphaTab instance
 * @param {boolean} options.horizontal the reader's horizontal scroll setting
 * @param {'1080p'|'720p'} [options.profile] the picture size (see `profileFor`)
 * @param {(phase:'layout'|'audio'|'video'|'finish', fraction:number) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ bytes: Uint8Array, seconds: number }>}
 */
export async function renderCastVideo({ api, horizontal, profile = '1080p', onProgress = () => {}, signal }) {
    const chosen = useProfile(profile);
    const { Muxer, ArrayBufferTarget } = await loadMuxer();
    const fontCss = await notationFontCss();
    const container = document.querySelector('#output .alphaTabContainer');
    const saved = { width: container.style.width, minWidth: container.style.minWidth };
    let relaid = false;
    try {
        onProgress('layout', 0);
        let view;
        if (horizontal) {
            view = await horizontalView(api, fontCss);
        } else {
            relaid = true;
            view = await verticalView(api, container, fontCss);
        }
        aborted(signal);
        onProgress('layout', 1);

        const audio = await renderAudio(api, signal, (f) => onProgress('audio', f));
        const total = Math.floor((audio.endMs / 1000) * FPS);

        // The turn countdown needs to know, for every frame, how long until the cursor changes row
        const rows = new Int16Array(total);
        for (let i = 0; i < total; i++) rows[i] = view.system(audio.tickAt((i * 1000) / FPS));
        const nextChange = new Int32Array(total).fill(-1);
        for (let i = total - 2; i >= 0; i--) nextChange[i] = rows[i + 1] !== rows[i] ? i + 1 : nextChange[i + 1];
        const showCount = !horizontal && getShowTurnCount();
        const markAt = (i) => {
            const j = nextChange[i];
            if (!showCount || j < 0) return null;
            const n = countFor((j - i) / FPS);
            return n ? { n, up: rows[j] < rows[i] } : null;
        };

        const target = new ArrayBufferTarget();
        const muxer = new Muxer({
            target,
            video: { codec: 'avc', width: W, height: H },
            audio: { codec: 'aac', numberOfChannels: 2, sampleRate: RATE },
            fastStart: 'in-memory',   // the index first, so the TV starts without reading the file to its end
        });
        let failure = null;
        // An error inside an encoder's callback is swallowed, leaving a file without its video, so each is kept and thrown below
        const keep = (fn) => (chunk, meta) => { try { fn(chunk, meta); } catch (e) { failure ||= e; } };
        const video = new VideoEncoder({
            // This webview's encoder reports no usable duration for a chunk, which the muxer refuses: every frame lasts one tick
            output: keep((chunk, meta) => {
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                muxer.addVideoChunkRaw(data, chunk.type, chunk.timestamp, Math.round(1e6 / FPS), meta);
            }),
            error: (e) => { failure = e; },
        });
        video.configure({ codec: VIDEO_CODEC, width: W, height: H, bitrate: horizontal ? chosen.horizontal : chosen.vertical, framerate: FPS, latencyMode: 'quality' });
        const sound = new AudioEncoder({ output: keep((chunk, meta) => muxer.addAudioChunk(chunk, meta)), error: (e) => { failure = e; } });
        sound.configure({ codec: AUDIO_CODEC, sampleRate: RATE, numberOfChannels: 2, bitrate: 160000 });

        const canvas = new OffscreenCanvas(W, H);
        const g = canvas.getContext('2d', { willReadFrequently: true });
        for (let i = 0; i < total; i++) {
            aborted(signal);
            if (failure) throw failure;
            await view.draw(g, audio.tickAt((i * 1000) / FPS), i / FPS, markAt(i));
            // Handed over as pixels with the colour declared: a frame taken straight from the canvas is encoded as full-range
            // sRGB (yuvj420p), which a Nest Hub decodes as black. TVs and the Hub play limited-range BT.709.
            const frame = new VideoFrame(g.getImageData(0, 0, W, H).data, {
                format: 'RGBA',
                codedWidth: W,
                codedHeight: H,
                timestamp: Math.round((i * 1e6) / FPS),
                colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
            });
            video.encode(frame, { keyFrame: i % (FPS * 2) === 0 });
            frame.close();
            while (video.encodeQueueSize > 8) await pause(1);
            if (i % 15 === 0) { onProgress('video', i / total); await pause(0); }
        }
        await video.flush();
        if (failure) throw failure;

        onProgress('finish', 0);
        let at = 0;
        for (const interleaved of audio.chunks) {
            const n = interleaved.length / 2;
            const planar = new Float32Array(interleaved.length);
            for (let i = 0; i < n; i++) { planar[i] = interleaved[2 * i]; planar[n + i] = interleaved[2 * i + 1]; }
            const data = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((at * 1e6) / RATE), data: planar });
            sound.encode(data);
            data.close();
            at += n;
        }
        await sound.flush();
        if (failure) throw failure;
        muxer.finalize();
        onProgress('finish', 1);
        return { bytes: new Uint8Array(target.buffer), seconds: audio.endMs / 1000 };
    } finally {
        // The reader's own layout comes back
        if (relaid) {
            container.style.width = saved.width;
            container.style.minWidth = saved.minWidth;
            await layoutAgain(api, container, null).catch(() => {});
            container.style.width = saved.width;
            container.style.minWidth = saved.minWidth;
        }
    }
}
