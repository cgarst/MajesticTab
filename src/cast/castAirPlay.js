// castAirPlay.js
// AirPlay video on Apple builds (iOS, iPadOS, macOS), next to Chromecast. The system does the discovery, the pairing and the protocol:
// a hidden <video> in the webview plays the same HLS stream the Chromecast gets (served by cast.rs), and Apple's own picker
// (`webkitShowPlaybackTargetPicker`) moves that element to the receiver the person chooses. We write no AirPlay protocol code.
//
// The picker acts only on an element that has a source, and only from a person's tap; the stream takes seconds to draw. So the
// element is made with a tiny silent clip when the picker list opens, the person picks the receiver, and the real stream is
// loaded afterwards. Every step is logged (`airplayLog`) because what WebKit does here is checked on hardware, not assumed.


const tauri = () => window.__TAURI__ || null;
const invoke = (command, args) => tauri().core.invoke(command, args);

/** AirPlay is offered where the webview can show Apple's picker (WebKit on Apple platforms) and the app can serve the stream. */
export const airplaySupported = () => Boolean(
    tauri()?.core?.invoke && typeof HTMLVideoElement !== 'undefined' && typeof HTMLVideoElement.prototype.webkitShowPlaybackTargetPicker === 'function'
);

const LOG_MAX = 300;
const log = [];
/** The recent steps, newest last, for a spike report: `window.airplayLog()`. */
export const airplayLog = () => log.slice();
const note = (what) => {
    log.push(`${new Date().toISOString().slice(11, 23)} ${what}`);
    if (log.length > LOG_MAX) log.shift();
    console.log('[AirPlay]', what);
};
if (typeof window !== 'undefined') window.airplayLog = () => airplayLog().join('\n');

let video = null;
let available = false;
let handlers = new Set();
let poll = null;
let reportedLoading = true;
let resumeAt = null;
let lastState = 'loading';
let ending = false;
let lostTimer = null;
const LOST_AFTER_MS = 6000;

/** A silent clip of 0.1 s, so the element has a source for the picker to act on. */
function placeholder() {
    const samples = 800;
    const bytes = new Uint8Array(44 + samples);
    const view = new DataView(bytes.buffer);
    const tag = (at, text) => [...text].forEach((c, i) => { bytes[at + i] = c.charCodeAt(0); });
    tag(0, 'RIFF'); view.setUint32(4, 36 + samples, true); tag(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 8000, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    tag(36, 'data'); view.setUint32(40, samples, true); bytes.fill(128, 44);
    return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
}

const emit = (state) => {
    lastState = state;
    const payload = { state, time: video?.currentTime || 0 };
    handlers.forEach((h) => { try { h(payload); } catch (e) { console.error('[AirPlay]', e); } });
};

function ensureVideo() {
    if (video) return video;
    const v = document.createElement('video');
    v.id = 'airplayVideo';
    v.setAttribute('playsinline', '');
    v.setAttribute('x-webkit-airplay', 'allow');
    v.preload = 'auto';
    v.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0;pointer-events:none';
    v.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => { available = e.availability === 'available'; note(`target availability: ${e.availability}`); });
    v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
        note(`wireless target: ${v.webkitCurrentPlaybackTargetIsWireless}`);
        // Loading another source (the start, a reload) makes the target flip off and straight back on, so a target that is gone
        // counts as lost only if it stays gone: the person chose this device again in Control Center, or the receiver went away
        clearTimeout(lostTimer);
        if (ending || !streaming || v.webkitCurrentPlaybackTargetIsWireless) return;
        lostTimer = setTimeout(() => { if (!ending && streaming && video && !video.webkitCurrentPlaybackTargetIsWireless) { note('target stayed gone'); emit('lost'); } }, LOST_AFTER_MS);
    });
    for (const name of ['loadstart', 'loadedmetadata', 'canplay', 'stalled', 'suspend', 'abort', 'emptied']) v.addEventListener(name, () => note(`video ${name}`));
    v.addEventListener('playing', () => { note('video playing'); emit('playing'); });
    v.addEventListener('pause', () => { note('video pause'); if (streaming && !v.ended && !v.seeking) emit('paused'); });
    v.addEventListener('waiting', () => { note('video waiting'); if (streaming) emit('buffering'); });
    v.addEventListener('ended', () => { note('video ended'); emit('ended'); });
    v.addEventListener('error', () => { note(`video error ${v.error?.code} ${v.error?.message || ''}`); if (streaming) emit('failed'); });
    v.addEventListener('loadedmetadata', () => {
        if (resumeAt !== null) { v.currentTime = resumeAt; resumeAt = null; }
    });
    document.body.appendChild(v);
    video = v;
    return v;
}
let streaming = false;

/** Makes the element with its silent clip, so that the picker is available by the time the person taps (call when the list opens). */
export function prepareAirPlay() {
    if (!airplaySupported()) return;
    const v = ensureVideo();
    if (!v.src) { v.src = placeholder(); v.load(); note('placeholder source set'); }
}

/**
 * Opens Apple's picker. Call straight from the tap (a picker needs a person's gesture). Resolves once a receiver is chosen
 * (the element's target becomes wireless) and rejects when none is within `waitMs`: the picker has no cancel event.
 */
export function chooseAirPlay(waitMs = 120000) {
    return new Promise((resolve, reject) => {
        const v = ensureVideo();
        if (!v.src) prepareAirPlay();
        let done = false;
        const finish = (ok, error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            v.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', onChange);
            if (ok) resolve(); else reject(error);
        };
        const onChange = () => { if (v.webkitCurrentPlaybackTargetIsWireless) finish(true); };
        const timer = setTimeout(() => finish(false, Object.assign(new Error('No AirPlay receiver was chosen'), { name: 'AbortError' })), waitMs);
        v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', onChange);
        try {
            note(`showing the picker (available: ${available}, wireless: ${v.webkitCurrentPlaybackTargetIsWireless})`);
            v.webkitShowPlaybackTargetPicker();
        } catch (error) {
            finish(false, error);
        }
        if (v.webkitCurrentPlaybackTargetIsWireless) finish(true);
    });
}

/** Serves the stream and plays it on the chosen receiver. `media` is the stream's `{ width, height, codecs, bandwidth }`. */
export async function startAirPlay(seconds, segment, media) {
    const v = ensureVideo();
    ending = false;
    const url = await invoke('airplay_serve', { duration: seconds, segment, ...media });
    note(`serving ${url.replace(/\/[0-9a-f]{32}\//, '/<token>/')}`);
    streaming = true;
    emit('loading');
    v.src = url;
    v.load();
    await v.play().catch((error) => { note(`play() refused: ${error?.name} ${error?.message}`); throw new Error('AirPlay could not start the video'); });
    clearInterval(poll);
    poll = setInterval(() => {
        if (!streaming || lastState === 'loading') return;
        emit(v.paused ? 'paused' : v.readyState < 3 ? 'buffering' : 'playing');
    }, 1000);
}

/** The stream changed: load it again and go to `resume` seconds. */
export async function reloadAirPlay(seconds, segment, resume) {
    const v = ensureVideo();
    const url = await invoke('airplay_reload', { duration: seconds, segment });
    resumeAt = resume;
    emit('loading');
    v.src = url;
    v.load();
    await v.play().catch((error) => note(`play() after reload refused: ${error?.name}`));
}

export async function controlAirPlay(action, seconds) {
    const v = ensureVideo();
    if (action === 'pause') v.pause();
    else if (action === 'play') await v.play();
    else if (action === 'seek') v.currentTime = Math.max(0, seconds ?? 0);
    else throw new Error('Unknown action');
}

export const isAirPlayActive = () => streaming;

export function onAirPlayStatus(handler) {
    handlers.add(handler);
    return () => handlers.delete(handler);
}

/** Lets the receiver go and drops the element. */
export async function stopAirPlay() {
    ending = true;
    streaming = false;
    clearTimeout(lostTimer);
    clearInterval(poll);
    poll = null;
    resumeAt = null;
    if (video) {
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.remove();
        video = null;
        available = false;
    }
    note('stopped');
}

