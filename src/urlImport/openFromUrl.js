// urlImport/openFromUrl.js
// The "From URL" flow: downloads a file directly from a web address, and leaves opening it to the caller.

import { hasNativeHttp } from '../utils/nativeHttp.js';
import { parseWebAddress, fileNameFor } from './urlImport.js';
import { decodeText, charsetOf } from '../utils/decodeText.js';

/**
 * Extracts target URL if wrapped in a known search engine or proxy redirect endpoint
 * (e.g. Google /url?q=..., DuckDuckGo /l/?uddg=..., or generic /url?url=...)
 * @param {string} rawUrl
 * @returns {string}
 */
export function unwrapRedirectUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    try {
        const u = new URL(rawUrl);
        const host = u.hostname.toLowerCase();
        const path = u.pathname.toLowerCase();

        // 1. Google redirect wrapper: ONLY on /url endpoint
        if (host.includes('google.') && (path === '/url' || path.startsWith('/url/'))) {
            const val = u.searchParams.get('url') || u.searchParams.get('q');
            if (val && /^https?:/i.test(val)) return val;
        }

        // 2. DuckDuckGo redirect wrapper: ONLY on /l/ endpoint with uddg
        if (host.includes('duckduckgo.com') && (path === '/l' || path.startsWith('/l/'))) {
            const val = u.searchParams.get('uddg');
            if (val && /^https?:/i.test(val)) return val;
        }

        // 3. Generic redirect wrappers on explicit redirect endpoints
        if (path.includes('url') || path.includes('redirect') || path.includes('goto') || path.includes('link') || path.includes('out')) {
            for (const key of ['url', 'target', 'dest', 'u', 'r', 'uddg']) {
                const val = u.searchParams.get(key);
                if (val && /^https?:/i.test(val)) return val;
            }
        }
    } catch {}
    return rawUrl;
}

const CORS_HINT = 'Could not reach that address. In the browser the site must allow cross-origin requests; the desktop and mobile apps can fetch it.';

export const httpFetch = () => (hasNativeHttp() ? window.__TAURI__.http.fetch : fetch);

async function request(url, accept) {
    let res;
    try {
        res = await httpFetch()(url, { headers: { Accept: accept } });
    } catch {
        throw new Error(CORS_HINT);
    }
    if (!res.ok) throw new Error(`That address answered ${res.status}.`);
    return res;
}

// Browsers undo Content-Encoding themselves, but the native HTTP client can hand back the gzip bytes of a server that
// sends them anyway even when not asked, so a body that starts with the gzip magic is unpacked.
export const fetchText = async url => {
    const res = await request(url, 'application/json, text/html, text/plain, */*');
    let bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === 'function') {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return decodeText(bytes, charsetOf(res.headers?.get?.('content-type')));
};

async function fetchFile(url) {
    const res = await request(url, '*/*');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const name = fileNameFor(url, res.headers?.get?.('content-disposition') || '');
    return new File([bytes], name, { type: res.headers?.get?.('content-type') || '' });
}

/**
 * @param {string} urlText what the user typed
 * @returns {Promise<{file: File}>}
 */
export async function openFromUrl(urlText) {
    const url = parseWebAddress(urlText);
    return { file: await fetchFile(url.href) };
}

const startsWith = (bytes, text) => [...text].every((c, i) => bytes[i] === c.charCodeAt(0));

/** The extension a downloaded body's first bytes and Content-Type show, or '' when it is not a supported tab file. */
async function sniffExtension(bytes, contentType) {
    if (startsWith(bytes, '%PDF')) return 'pdf';
    if (startsWith(bytes, 'BCFZ') || startsWith(bytes, 'BCFS')) return 'gpx';
    if (startsWith(bytes, 'PK')) return (await (await import('../mpak.js')).isMpakBytes(bytes)) ? 'mpak' : 'gp';
    const head = String.fromCharCode(...bytes.slice(1, 40));
    const version = bytes[0] === 0 ? /FICHIER GUITAR PRO v(\d)/.exec(head) : null;
    if (version) return version[1] === '3' ? 'gp3' : version[1] === '4' ? 'gp4' : 'gp5';
    if (/^text\/plain/i.test(contentType)) return 'txt';
    return '';
}

const AUDIO_NAME = /\.(m4a|mp4|aac|mp3|ogg|opus|flac|wav|webm)$/i;

/**
 * Asks an address what it serves: a tab file (or audio, with `audio`) as { file }, else null so the caller can open the
 * address as a page. A page is not read past its headers.
 * @param {string} urlText
 * @param {{strict?: boolean, audio?: boolean}} [options] strict: an address that cannot be reached throws instead of
 *   answering null
 * @returns {Promise<{file: File}|null>}
 */
export async function probeAddress(urlText, { strict = false, audio = false } = {}) {
    let url;
    let res;
    try {
        url = parseWebAddress(urlText);
    } catch (error) {
        if (strict) throw error;
        return null;
    }
    try {
        res = await httpFetch()(url.href, { headers: { Accept: '*/*' } });
    } catch {
        if (strict) throw new Error(CORS_HINT);
        return null;
    }
    const type = res.headers?.get?.('content-type') || '';
    if (!res.ok || /^(text\/html|application\/xhtml|application\/json)/i.test(type)) {
        try { await res.body?.cancel?.(); } catch { /* nothing to cancel */ }
        return null;
    }
    try {
        const bytes = new Uint8Array(await res.arrayBuffer());
        let name = fileNameFor(url.href, res.headers?.get?.('content-disposition') || '');
        if (audio) {
            if (!AUDIO_NAME.test(name)) {
                if (!/^audio\//i.test(type)) return null;
                name = `${name.replace(/\.[^.]*$/, '') || 'audio'}.${/mpeg/i.test(type) ? 'mp3' : 'm4a'}`;
            }
        } else if (!/\.(gp[345x]?|pdf|txt|mpak)$/i.test(name)) {
            const ext = await sniffExtension(bytes, type);
            if (!ext) return null;
            name = `${name.replace(/\.[^.]*$/, '') || 'tab-from-url'}.${ext}`;
        }
        return { file: new File([bytes], name, { type }) };
    } catch {
        return null;
    }
}
