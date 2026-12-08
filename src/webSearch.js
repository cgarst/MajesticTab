// webSearch.js
// Web search for tabs: the search provider list and the handoff of a search to the system's default web browser.

import { sourceFetchesCached, sourceFetches } from './urlImport/sourceKind.js';
import { defaultFirst } from './recordSync.js';

export const SOURCES_STORAGE_KEY = 'majestictab_tab_sources';
export const SOURCES_DELETED_KEY = 'majestictab_tab_sources_deleted';
export const DUCKDUCKGO_FIRST_KEY = 'majestictab_tab_sources_duckduckgo_first';
export const PENDING_BROWSER_TARGET_KEY = 'majestictab_pending_browser_target';
// Access tokens for sources that fetch a file from a service. Kept on this device only: the key is not in the backup
// or the sync, so a token typed here never travels with the provider list.
export const SOURCE_TOKENS_KEY = 'majestictab_source_tokens';

/**
 * True when the default search provider fetches a file itself (a service), so a search needs no browser window. It
 * answers from what is already known about the address (its own choice, or what was found earlier); it makes no request.
 */
export function defaultSourceFetches() {
    try { return sourceFetchesCached(getSources()[0]); } catch { return false; }
}

/** True in the native apps, which hand a search to the system browser. */
export function isNative() {
    return typeof window !== 'undefined' && Boolean(window.__TAURI__);
}

const GOOGLE_HOME_URL = 'https://www.google.com/';
const DUCKDUCKGO_HOME_URL = 'https://duckduckgo.com/';

export const DEFAULT_SOURCES = [
    {
        id: 'duckduckgo',
        name: 'DuckDuckGo',
        urlTemplate: 'https://duckduckgo.com/?q=$s+guitar+pro+tab',
        defaultUrl: 'https://duckduckgo.com/?q=$s+guitar+pro+tab',
        queryFormat: 'artist_song',
        isSeed: true
    },
    {
        id: 'google',
        name: 'Google',
        urlTemplate: 'https://www.google.com/search?q=$s+guitar+pro+tab',
        defaultUrl: 'https://www.google.com/search?q=$s+guitar+pro+tab',
        queryFormat: 'artist_song',
        isSeed: true
    }
];

export function formatSearchQueryForSource(source, artist = '', songName = '') {
    const art = (artist || '').trim();
    const song = (songName || '').trim();

    if (source?.queryFormat === 'song_only') {
        return song || art;
    }
    if (art && song) {
        return `${art} ${song}`;
    }
    return song || art;
}

function readTokens() {
    try { return JSON.parse(localStorage.getItem(SOURCE_TOKENS_KEY)) || {}; } catch { return {}; }
}

export function getSourceToken(sourceId) {
    return String(readTokens()[sourceId] || '');
}

/** Stores the access token for a source on this device. An empty token removes it. */
export function setSourceToken(sourceId, token) {
    const tokens = readTokens();
    if (token) tokens[sourceId] = token; else delete tokens[sourceId];
    try { localStorage.setItem(SOURCE_TOKENS_KEY, JSON.stringify(tokens)); } catch {}
}

/** Puts the source's device-only access token where its address template has `$token`; with no token, drops that parameter. */
export function applySourceToken(url, source) {
    if (!url.includes('$token')) return url;
    const token = getSourceToken(source?.id);
    if (token) return url.replace(/\$token/g, () => encodeURIComponent(token));
    return url.replace(/([?&])[^?&=#]+=\$token(?=&|#|$)/g, (m, sep) => (sep === '?' ? '?' : '')).replace('?&', '?').replace(/[?&]$/, '');
}

export function getSources() {
    try {
        const raw = localStorage.getItem(SOURCES_STORAGE_KEY);
        if (raw) {
            let parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
                const seedIds = new Set(DEFAULT_SOURCES.map(s => s.id));
                const pruned = parsed.filter(s => !s.isSeed || seedIds.has(s.id));
                let changed = pruned.length !== parsed.length;
                if (changed) {
                    parsed = pruned;
                    saveSources(parsed.length > 0 ? parsed : []);
                }
                if (parsed.length === 0) return resetToDefaultSources();
                for (let j = 0; j < parsed.length; j++) {
                    const s = parsed[j];
                    if ('userscript' in s || 'userscriptEnabled' in s || 'defaultUserscript' in s) {
                        delete s.userscript;
                        delete s.userscriptEnabled;
                        delete s.defaultUserscript;
                        changed = true;
                    }
                }
                for (let i = 0; i < DEFAULT_SOURCES.length; i++) {
                    const seed = DEFAULT_SOURCES[i];
                    const existing = parsed.find(s => s.id === seed.id);
                    if (existing && existing.isSeed) {
                        if (!existing.queryFormat || ((existing.id === 'google' || existing.id === 'duckduckgo') && existing.queryFormat !== 'artist_song')) {
                            existing.queryFormat = seed.queryFormat;
                        }
                        if ((existing.id === 'google' || existing.id === 'duckduckgo') && /\+guitar\+tab$/.test(existing.urlTemplate || '')) {
                            existing.urlTemplate = seed.urlTemplate;
                            existing.defaultUrl = seed.defaultUrl;
                            changed = true;
                        }
                    } else if (!existing) {
                        const prevSeedId = i > 0 ? DEFAULT_SOURCES[i - 1].id : null;
                        const prevIdx = prevSeedId ? parsed.findIndex(s => s.id === prevSeedId) : -1;
                        if (prevIdx !== -1) {
                            parsed.splice(prevIdx + 1, 0, JSON.parse(JSON.stringify(seed)));
                        } else {
                            parsed.push(JSON.parse(JSON.stringify(seed)));
                        }
                        changed = true;
                    }
                }
                if (!localStorage.getItem(DUCKDUCKGO_FIRST_KEY)) {
                    const di = parsed.findIndex(s => s.id === 'duckduckgo');
                    if (di > 0) parsed.unshift(...parsed.splice(di, 1));
                    localStorage.setItem(DUCKDUCKGO_FIRST_KEY, '1');
                    changed = true;
                }
                // A default picked before picks were timed: mark it with the oldest time, so it syncs and any later pick wins.
                if (!parsed.some(s => s.defaultAt) && parsed[0].id !== DEFAULT_SOURCES[0].id) {
                    parsed[0].defaultAt = 1;
                    changed = true;
                }
                defaultFirst(parsed);
                if (changed) {
                    saveSources(parsed);
                }
                return parsed;
            }
        }
    } catch {}
    return resetToDefaultSources();
}

export function saveSources(sources) {
    try {
        localStorage.setItem(SOURCES_STORAGE_KEY, JSON.stringify(sources));
    } catch {}
}

export function resetToDefaultSources() {
    const sources = [];
    for (const seed of DEFAULT_SOURCES) {
        sources.push(JSON.parse(JSON.stringify(seed)));
    }
    saveSources(sources);
    return sources;
}

export function buildSearchUrl(source, query) {
    if (!source) return GOOGLE_HOME_URL;

    const term = (query || '').trim();
    let template = (source.urlTemplate || '').trim();
    if (template && !/^https?:\/\//i.test(template)) {
        template = 'https://' + template;
    }
    const hasPlaceholder = template.includes('$s') || template.includes('SEARCH+TERM') || template.includes('{search}');

    if (template && !hasPlaceholder) {
        return template;
    }

    if (!term) {
        if (source.id === 'google') return GOOGLE_HOME_URL;
        if (source.id === 'duckduckgo') return DUCKDUCKGO_HOME_URL;
        if (source.defaultUrl) {
            return source.defaultUrl.replace(/\$s|SEARCH\+TERM/g, '').replace(/\{search\}/g, '').replace(/[?&]$/, '');
        }
        if (template) {
            try {
                const u = new URL(template);
                return u.origin + (u.pathname && u.pathname !== '/' ? u.pathname : '/');
            } catch {
                return template.replace(/\$s|SEARCH\+TERM/g, '').replace(/\{search\}/g, '').replace(/[?&]$/, '');
            }
        }
        return GOOGLE_HOME_URL;
    }

    const encodedPlus = encodeURIComponent(term).replace(/%20/g, '+');
    const encodedStandard = encodeURIComponent(term);

    let url = template;
    if (url.includes('$s') || url.includes('SEARCH+TERM')) {
        url = url.replace(/\$s|SEARCH\+TERM/g, () => encodedPlus);
    } else if (url.includes('{search}')) {
        url = url.replace(/\{search\}/g, encodedStandard);
    }
    return url;
}

export function extractSourceWebsite(url) {
    if (!url) return null;
    try {
        const u = new URL(url);
        const host = u.hostname.replace(/^www\./i, '').toLowerCase();
        const sources = getSources();
        for (const s of sources) {
            try {
                const su = new URL(s.defaultUrl || s.urlTemplate);
                const shost = su.hostname.replace(/^www\./i, '').toLowerCase();
                if (shost && (host === shost || host.endsWith('.' + shost))) {
                    return s.name || host;
                }
            } catch {}
        }
        return host;
    } catch {
        return null;
    }
}

export function stampSourceChanges(edited) {
    // A new pick of the default does not count as an edit of the provider: `defaultAt` merges on its own.
    const content = ({ updatedAt, defaultAt, ...rest }) => JSON.stringify(rest);
    const now = Date.now();
    const current = getSources();
    const before = new Map(current.map(s => [s.id, s]));
    let tombs = {};
    try { tombs = JSON.parse(localStorage.getItem(SOURCES_DELETED_KEY)) || {}; } catch {}
    for (const s of edited) {
        const old = before.get(s.id);
        if (old?.defaultAt) s.defaultAt = Math.max(old.defaultAt, s.defaultAt || 0);
        if (!old || content(old) !== content(s)) {
            s.updatedAt = now;
            delete tombs[s.id];
        }
    }
    if (edited[0] && edited[0].id !== current[0]?.id) {
        edited[0].defaultAt = Math.max(now, ...current.map(s => (s.defaultAt || 0) + 1));
    }
    const kept = new Set(edited.map(s => s.id));
    for (const [id, old] of before) {
        if (!kept.has(id) && !old.isSeed) tombs[id] = now;
    }
    try { localStorage.setItem(SOURCES_DELETED_KEY, JSON.stringify(tombs)); } catch {}
}

/** Opens a search for the song in the system browser, and remembers the song so a tab opened next lands on it. */
export async function openWebSearch(options = {}) {
    const songId = options.songId || options.targetSong?.id || null;
    if (songId && typeof localStorage !== 'undefined') {
        try {
            localStorage.setItem(PENDING_BROWSER_TARGET_KEY, JSON.stringify({
                songId,
                artist: options.artist || options.targetSong?.artist || '',
                title: options.songName || options.targetSong?.title || '',
                timestamp: Date.now()
            }));
        } catch {}
    }
    const sources = getSources();
    const activeSource = (options.targetSourceId && sources.find(s => s.id === options.targetSourceId))
        || sources[0]
        || DEFAULT_SOURCES[0];

    let query = options.query || '';
    if (!query) {
        const artist = options.artist || options.targetSong?.artist || '';
        const songName = options.songName || options.targetSong?.title || '';
        query = formatSearchQueryForSource(activeSource, artist, songName);
    }
    if (!query) {
        query = 'Carulli Duo No 2 In G Major';
    }

    const startUrl = /^https?:\/\//i.test(options.startUrl || '') ? options.startUrl : '';

    // A source that fetches a file from a service runs its address as a download, with a progress bar, instead of
    // opening it in the browser. What the address does is read from the service's own description.
    if (!startUrl && await sourceFetches(activeSource)) {
        const { openTabFromUrl } = await import('./fileProviders.js');
        const { startUrl: _ignored, ...rest } = options;
        await openTabFromUrl(applySourceToken(buildSearchUrl(activeSource, query), activeSource), { ...rest, fetchOnly: true });
        return;
    }
    const targetUrl = startUrl || buildSearchUrl(activeSource, query);

    const opener = window.__TAURI__?.opener;
    if (opener?.openUrl) {
        await opener.openUrl(targetUrl);
    } else {
        window.open(targetUrl, '_blank', 'noopener');
    }
}
