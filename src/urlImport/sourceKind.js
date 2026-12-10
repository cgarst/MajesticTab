// urlImport/sourceKind.js
// Finds the optional audio endpoint (rel="search" OpenSearch description) for an API search provider.

import { findDescription, foldersOf, loadSpec, loadOpenSearch, audioAddress } from './openApiDiscovery.js';

export const SOURCE_AUDIO_KEY = 'majestictab_source_audio';
const KIND_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 10 * 60 * 1000;

function readAudioCache() {
    try { return JSON.parse(localStorage.getItem(SOURCE_AUDIO_KEY) || '{}') || {}; } catch { return {}; }
}

const failures = new Map();   // folder -> when it last could not be read; forgotten when the app closes

/**
 * Whether the service behind a provider's address gets a song's audio, from its own description. Remembered for a day
 * on this device, like the provider's kind; a service that cannot be read is left alone for 10 minutes. Never starts a
 * job.
 * @returns {Promise<{template: string, tokenName: string|null}|null>} see audioAddress
 */
export async function findAudioAddress(template, fetchImpl) {
    let url;
    try { url = new URL(String(template).replace(/%s/g, 'x')); } catch { return null; }
    if (!/^https?:$/.test(url.protocol)) return null;
    const key = foldersOf(url)[0];
    const entry = readAudioCache()[key];
    if (entry && Date.now() - entry.at < KIND_TTL_MS && (!entry.audio || 'first' in entry.audio)) return entry.audio;
    if (Date.now() - (failures.get(key) ?? -Infinity) < FAILURE_TTL_MS) return null;
    const impl = fetchImpl || (await import('./openFromUrl.js')).httpFetch();
    let audio = null;
    try {
        const described = await findDescription(url, impl);
        if (described?.searchUrl) audio = audioAddress(await loadSpec(described.specUrl, impl), described.specUrl, await loadOpenSearch(described.searchUrl, impl));
    } catch {
        failures.set(key, Date.now());
        return null;
    }
    failures.delete(key);
    try {
        const cache = readAudioCache();
        const now = Date.now();
        for (const k of Object.keys(cache)) if (now - cache[k].at >= KIND_TTL_MS) delete cache[k];
        cache[key] = { audio, at: now };
        localStorage.setItem(SOURCE_AUDIO_KEY, JSON.stringify(cache));
    } catch { /* storage unavailable: it is found again next time */ }
    return audio;
}
