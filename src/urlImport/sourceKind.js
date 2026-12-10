// urlImport/sourceKind.js
// Decides what a search source's address does, from the service's own description, so the user does not have to say:
//   'job'    the address is an operation that starts a job (fetch a file, with a progress bar);
//   'search' the address is in the description but starts nothing (it only lists matches);
//   'page'   anything else: a web page, opened in the system browser;
//   'unknown' the service could not be reached.
// Only an address on a host that links to its description (Link, rel="service-desc") is ever read further. The link is
// asked for in the folders of the address (findDescription), so an ordinary site costs a request or a few, once a day. The answer is kept on this device only
// (it is not synced: it is a fact about the address, found again when it is missing). Unit tested in
// tests/sourceKind.test.mjs.

import { findDescription, foldersOf, loadSpec, findOperation, asyncMapping, authOf, suggestSource, loadOpenSearch, audioAddress } from './openApiDiscovery.js';

export const SOURCE_KINDS_KEY = 'majestictab_source_kinds';
export const SOURCE_AUDIO_KEY = 'majestictab_source_audio';
const KIND_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 10 * 60 * 1000;

const keyOf = (template) => {
    try {
        const url = new URL(String(template).replace(/%s/g, 'x'));
        return url.origin + url.pathname;
    } catch { return ''; }
};

function readCache() {
    try { return JSON.parse(localStorage.getItem(SOURCE_KINDS_KEY) || '{}') || {}; } catch { return {}; }
}

/** The kind found for an address on this device, 'job' | 'search' | 'page', or '' when it has not been found (or is stale). */
export function cachedKind(template) {
    const entry = readCache()[keyOf(template)];
    return entry && Date.now() - entry.at < KIND_TTL_MS ? entry.kind : '';
}

export function rememberKind(template, kind) {
    const key = keyOf(template);
    if (!key || !['job', 'search', 'page'].includes(kind)) return;
    try {
        const cache = readCache();
        const now = Date.now();
        for (const k of Object.keys(cache)) if (now - cache[k].at >= KIND_TTL_MS) delete cache[k];
        cache[key] = { kind, at: now };
        localStorage.setItem(SOURCE_KINDS_KEY, JSON.stringify(cache));
    } catch { /* storage unavailable: it is found again next time */ }
}

/**
 * Reads an address's own service to say what it does. Never starts a job.
 * @param {string} template an address or a search template (%s)
 * @param {(url: string, init?: object) => Promise<Response>} fetchImpl
 * @returns {Promise<{kind: string, title?: string, needsToken?: boolean, suggestion?: string, problem?: string}>}
 *   `suggestion` is, for a 'search' address, the template of the service's own address that fetches a file
 */
export async function classifyAddress(template, fetchImpl) {
    let url;
    try { url = new URL(String(template).replace(/%s/g, 'x')); } catch { return { kind: 'page' }; }
    if (!/^https?:$/.test(url.protocol)) return { kind: 'page' };
    let described;
    try { described = await findDescription(url, fetchImpl); } catch { return { kind: 'unknown' }; }
    if (!described) return { kind: 'page' };
    const { specUrl, searchUrl } = described;
    let spec;
    try { spec = await loadSpec(specUrl, fetchImpl); } catch { return { kind: 'unknown' }; }
    const title = String(spec.info?.title || url.host);
    const found = findOperation(spec, url.href);
    if (!found) return { kind: 'page', title };
    const { mapping, error } = asyncMapping(found.operation);
    if (mapping) return { kind: 'job', title, needsToken: authOf(spec, found.operation).required };
    if (found.operation['x-async-job']) return { kind: 'page', title, problem: error };
    // In the description but starts nothing: offer the service's own address that does.
    let suggestion = '';
    if (searchUrl) {
        try {
            const made = suggestSource(spec, specUrl, await loadOpenSearch(searchUrl, fetchImpl));
            suggestion = made.template || '';
        } catch { /* no suggestion */ }
    }
    return { kind: 'search', title, suggestion };
}

/**
 * Whether a source fetches a file, without any request: what was found for its address.
 * An address nobody has looked at yet is a page.
 */
export function sourceFetchesCached(source) {
    if (!source || source.isSeed) return false;
    return cachedKind(source.urlTemplate) === 'job';
}

/** Whether a source fetches a file: what was found for its address, looked up now when it is not known yet. */
export async function sourceFetches(source, fetchImpl) {
    if (!source || source.isSeed) return false;
    const known = cachedKind(source.urlTemplate);
    if (known) return known === 'job';
    const impl = fetchImpl || (await import('./openFromUrl.js')).httpFetch();
    const { kind } = await classifyAddress(source.urlTemplate, impl);
    if (kind !== 'unknown') rememberKind(source.urlTemplate, kind);
    return kind === 'job';
}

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
