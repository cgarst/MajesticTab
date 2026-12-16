// urlImport/audioApi.js
// A search provider that is an audio API: search under /api/v1/search, a video's streams under /api/v1/videos/<id>.
// It is told apart by its search address alone, so telling costs no request, and it only gets audio. Answers in the shapes probeAddress gives (openFromUrl.js),
// so Edit sounds and bulk audio need nothing of their own. Unit tested in tests/audioApi.test.mjs.

const SEARCH_PATH = '/api/v1/search';
const VIDEO_PATH = /\/api\/v1\/videos\/([\w-]{11})$/;
const VIDEO_LINK = /(?:youtu\.be\/|[?&]v=|\/(?:shorts|embed|live)\/)([\w-]{11})(?![\w-])/;
const MAX_MATCHES = 12;
const TRIES = 3;

/**
 * The API's base address from a provider's search address (its path, with %s for the search words), or null when the
 * address is not of this shape.
 */
export function audioApiBase(address) {
    const text = String(address || '').trim();
    try {
        const url = new URL((/^https?:\/\//i.test(text) ? text : `https://${text}`).replace(/%s/g, '__words__'));
        const path = url.pathname.replace(/\/+$/, '');
        if (url.searchParams.get('q') !== '__words__' || !path.endsWith(SEARCH_PATH)) return null;
        return `${url.origin}${path.slice(0, -SEARCH_PATH.length)}`;
    } catch {
        return null;
    }
}

const searchAddress = (base, query) => `${base}${SEARCH_PATH}?q=${encodeURIComponent(query)}&type=video`;

/** The address to ask for search text, or for a video link. */
export function audioApiAddress(base, query) {
    const id = VIDEO_LINK.exec(query)?.[1];
    return id ? `${base}/api/v1/videos/${id}?local=true` : searchAddress(base, query);
}

export function isAudioApiAddress(address) {
    try {
        const url = new URL(address);
        if (VIDEO_PATH.test(url.pathname)) return url.searchParams.get('local') === 'true';
        return url.pathname.endsWith(SEARCH_PATH) && url.searchParams.get('type') === 'video';
    } catch {
        return false;
    }
}

const videosIn = (body) => (Array.isArray(body) ? body.filter((v) => typeof v?.videoId === 'string' && typeof v?.title === 'string') : []);

/** Whether a server answers like such an API: its search answers with videos. For testing a provider, not for telling it apart. */
export async function detectAudioApi(base, fetchImpl) {
    const res = await fetchImpl(searchAddress(base, 'music'), { headers: { Accept: 'application/json' } });
    if (!res.ok) return false;
    try { return videosIn(await res.json()).length > 0; } catch { return false; }
}

const EXTRAS = /\s*[([][^)\]]*\b(?:official|video|audio|lyrics?|visuali[sz]er|remaster(?:ed)?|hd|4k)\b[^)\]]*[)\]]/gi;

/** A match's song and artist, as far as a video's title and channel name say. */
export function matchOf(video) {
    const title = video.title.replace(EXTRAS, '').trim();
    const channel = String(video.author || '').replace(/\s*-\s*Topic$|VEVO$|\s+Official$/i, '').trim();
    // "Artist - Song" or the reverse: split only where the channel says which side is the artist
    const [, left, right] = /^(.+?)\s+[-–—]\s+(.+)$/.exec(title) || [];
    const is = (side) => side?.toLowerCase() === channel.toLowerCase();
    return { label: is(left) ? right : is(right) ? left : title, detail: channel, value: video.videoId };
}

/** The audio stream to take: AAC in MP4, the video's own language, not level-compressed, the best bitrate. */
export function pickStream(formats) {
    const rank = (f) => [
        /xtags=[^&]*drc/i.test(decodeURIComponent(f.url)) ? 0 : 1,
        f.audioTrack && !f.audioTrack.audioIsDefault ? 0 : 1,
        Number(f.bitrate) || 0
    ];
    const better = (a, b) => {
        const x = rank(a), y = rank(b);
        const i = x.findIndex((v, n) => v !== y[n]);
        return i < 0 ? 0 : y[i] - x[i];
    };
    return (formats || []).filter((f) => f.url && /^audio\/mp4\b.*mp4a\.40\.2/i.test(f.type || '')).sort(better)[0] || null;
}

async function readJson(res) {
    let body = null;
    try { body = await res.json(); } catch { /* the status says enough */ }
    if (res.ok && body) return body;
    throw Object.assign(new Error(typeof body?.error === 'string' && body.error ? body.error : `The service answered ${res.status}.`), { status: res.status });
}

/** The response's bytes, saying how far the download is when the stream can be read as it arrives. */
async function readBytes(res, total, onProgress, maxBytes) {
    const reader = res.body?.getReader?.();
    if (!reader) return res.arrayBuffer();
    const parts = [];
    let size = 0, said = -1;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return new Blob(parts).arrayBuffer();
        parts.push(value);
        size += value.byteLength;
        if (size > maxBytes) { await reader.cancel(); return new ArrayBuffer(size); }   // refused by the size check
        const percent = total ? Math.min(100, Math.floor((size / total) * 100)) : null;
        if (percent !== said) onProgress({ state: 'running', label: 'Downloading', fraction: percent === null ? null : (said = percent) / 100 });
    }
}

const fileName = (video) => { const { label, detail } = matchOf(video); return [detail, label].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 150) || 'audio'; };

/**
 * What an address of the API gives: `{ choose }` for a search, `{ file }` for a video, null for a search with no match.
 * A stream that is refused is asked for again with a fresh address.
 * @param {string} address from audioApiAddress
 * @param {{fetchImpl: typeof fetch, maxBytes: number, signal?: AbortSignal, onProgress?: (update: {state: string, label: string, fraction: number|null}) => void, wait?: (ms: number) => Promise<void>}} options
 */
export async function probeAudioApi(address, { fetchImpl, maxBytes, signal, onProgress = () => {}, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    const url = new URL(address);
    const ask = () => fetchImpl(url.href, { headers: { Accept: 'application/json' }, signal });
    if (!VIDEO_PATH.test(url.pathname)) {
        const videos = videosIn(await readJson(await ask())).filter((v) => !v.liveNow).slice(0, MAX_MATCHES);
        if (!videos.length) return null;
        const base = address.slice(0, address.indexOf(SEARCH_PATH));
        return {
            choose: {
                title: '',
                query: url.searchParams.get('q') || '',
                options: videos.map(matchOf),
                addressFor: (id) => `${base}/api/v1/videos/${id}?local=true`
            }
        };
    }
    for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) throw new Error('Cancelled.');
        onProgress({ state: 'running', label: 'Downloading', fraction: null });
        const video = await readJson(await ask());
        const stream = pickStream(video.adaptiveFormats);
        if (!stream) throw new Error('The service has no audio this app can play for that video.');
        const tooLarge = () => new Error('That audio file is too large.');
        if (Number(stream.clen) > maxBytes) throw tooLarge();
        const res = await fetchImpl(new URL(stream.url, url).href, { headers: { Accept: '*/*' }, signal });
        if (res.ok) {
            const bytes = await readBytes(res, Number(stream.clen), onProgress, maxBytes);
            if (bytes.byteLength > maxBytes) throw tooLarge();
            if (stream.clen && bytes.byteLength !== Number(stream.clen)) throw new Error('The download stopped before the end.');
            return { file: new File([bytes], `${fileName(video)}.m4a`, { type: 'audio/mp4' }) };
        }
        try { await res.body?.cancel?.(); } catch { /* nothing to cancel */ }
        if (attempt >= TRIES) throw new Error(`The service refused the audio (${res.status}).`);
        await wait(2000 * attempt);
    }
}
