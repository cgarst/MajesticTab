// webSearch.js
// Web search for tabs: the search provider list and the handoff of a search to the system's default web browser.

import { defaultFirst, SOURCES_SAVED_EVENT } from './recordSync.js';
import { isApiTemplate, canReachProviders } from './urlImport/providerApi.js';
import { showToast } from './utils/toast.js';

export const SOURCES_STORAGE_KEY = 'majestictab_tab_sources';
export const SOURCES_DELETED_KEY = 'majestictab_tab_sources_deleted';
const API_AUDIO_KEY = 'majestictab_tab_sources_api_audio';
export const DUCKDUCKGO_FIRST_KEY = 'majestictab_tab_sources_duckduckgo_first';
export const PENDING_BROWSER_TARGET_KEY = 'majestictab_pending_browser_target';

// The words a search that opens a web page carries after the artist and song are a setting of each provider (`tabWords`, `audioWords`),
// and `forTab` / `forAudio` say which searches a provider takes. These two keys held the words for all providers before that.
const LEGACY_SEARCH_WORDS = {
    tab: { key: 'majestictab_search_words_tab', fallback: 'guitar pro tab' },
    audio: { key: 'majestictab_search_words_audio', fallback: 'mp3' }
};

function legacyWords(kind) {
    const { key, fallback } = LEGACY_SEARCH_WORDS[kind];
    try { return (localStorage.getItem(key) ?? fallback).trim(); } catch { return fallback; }
}

/**
 * True when a provider takes this kind of search by opening a web page. A provider that says nothing takes both.
 * An API provider's audio is not a page: see `servesAudio`.
 */
export function supportsKind(source, kind) {
    if (!source) return false;
    if (kind === 'audio') return source.forAudio !== false && !isApiSource(source);
    return source.forTab !== false && (!isApiSource(source) || canReachProviders());
}

/**
 * The providers in the order a person sees them: the built-in ones as DEFAULT_SOURCES lists them, then the custom ones by name.
 * Picking the default moves it to the front of the saved list, but never changes this order.
 */
export function listedSources(sources = getSources()) {
    const seedAt = (s) => DEFAULT_SOURCES.findIndex((d) => d.id === s.id);
    const byName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
    const seeds = sources.filter((s) => s.isSeed).sort((a, b) => seedAt(a) - seedAt(b));
    return [...seeds, ...sources.filter((s) => !s.isSeed).sort(byName)];
}

/** True when an API provider is set to get audio and can be reached from here. */
export const servesAudio = (source) => isApiSource(source) && source.forAudio !== false && canReachProviders();

/** The provider picked as the default for audio searches, or null when none was picked or the pick no longer takes audio. */
export function pickedAudioSource(sources = getSources()) {
    let best = null;
    for (const s of sources) if ((Number(s.audioDefaultAt) || 0) > (Number(best?.audioDefaultAt) || 0)) best = s;
    return best && supportsKind(best, 'audio') ? best : null;
}

/**
 * The provider last picked as the default for audio searches, of any kind that gets audio: a website, or an API that
 * fetches the file. Null when none was picked.
 */
export function newestAudioPick(sources = getSources()) {
    const picks = sources.filter((s) => s.audioDefaultAt && (isApiSource(s) || supportsKind(s, 'audio')));
    return picks.sort((a, b) => b.audioDefaultAt - a.audioDefaultAt)[0] || null;
}

/**
 * The provider a search of this kind uses. Tabs: the default provider when it takes tabs, else the first listed one that does.
 * Audio: the default picked for audio; before one is picked, the default provider when it takes audio, else the first listed one that does.
 */
export function defaultSourceFor(kind) {
    try {
        const sources = getSources();
        if (kind === 'audio') {
            const picked = pickedAudioSource(sources);
            if (picked) return picked;
        }
        return supportsKind(sources[0], kind) ? sources[0] : listedSources(sources).find((s) => supportsKind(s, kind)) || null;
    } catch { return null; }
}

/** The search text for a provider: its own words for this kind of search go after the artist and song. */
export function searchQueryFor(source, query, kind) {
    const words = String((kind === 'audio' ? source?.audioWords : source?.tabWords) ?? '').trim();
    return [String(query || '').trim(), words].filter(Boolean).join(' ');
}

/** True when a provider is a custom API, told by its address (urlImport/providerApi.js). */
export const isApiSource = (source) => Boolean(source && !source.isSeed && isApiTemplate(source.urlTemplate));

/**
 * True when the default search provider is an API that fetches a file itself, so a search needs no browser window.
 */
export function defaultSourceFetches() {
    return isApiSource(defaultSourceFor('tab'));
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
        urlTemplate: 'https://duckduckgo.com/?q=%s',
        defaultUrl: 'https://duckduckgo.com/?q=%s',
        forTab: true,
        forAudio: true,
        tabWords: 'guitar pro tab',
        audioWords: 'mp3',
        isSeed: true
    },
    {
        id: 'google',
        name: 'Google',
        urlTemplate: 'https://www.google.com/search?q=%s',
        defaultUrl: 'https://www.google.com/search?q=%s',
        forTab: true,
        forAudio: true,
        tabWords: 'guitar pro tab',
        audioWords: 'mp3',
        isSeed: true
    },
    {
        id: 'ultimate-guitar',
        name: 'Ultimate Guitar (Free Account Required)',
        urlTemplate: 'https://www.ultimate-guitar.com/search.php?title=%s&page=1&type=500',
        defaultUrl: 'https://www.ultimate-guitar.com/search.php?title=%s&page=1&type=500',
        forTab: true,
        forAudio: false,
        tabWords: '',
        audioWords: '',
        isSeed: true
    },
    {
        id: 'songsterr',
        name: 'Songsterr (Plus Account Required)',
        urlTemplate: 'https://www.songsterr.com/?pattern=%s',
        defaultUrl: 'https://www.songsterr.com/?pattern=%s',
        forTab: true,
        forAudio: false,
        tabWords: '',
        audioWords: '',
        isSeed: true
    }
];

/** What a provider is searched for: the artist and the song name. */
export function formatSearchQuery(artist = '', songName = '') {
    return [artist, songName].map((part) => (part || '').trim()).filter(Boolean).join(' ');
}

export function getSources() {
    try {
        const raw = localStorage.getItem(SOURCES_STORAGE_KEY);
        if (raw) {
            let parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
                const apiAudioMigrated = Boolean(localStorage.getItem(API_AUDIO_KEY));
                const seedIds = new Set(DEFAULT_SOURCES.map(s => s.id));
                const pruned = parsed.filter(s => !s.isSeed || seedIds.has(s.id));
                let changed = pruned.length !== parsed.length;
                if (changed) {
                    parsed = pruned;
                    saveSources(parsed.length > 0 ? parsed : []);
                }
                if (parsed.length === 0) return resetToDefaultSources();
                // A built-in that arrived as a default pick only (the library folder's file) gets the rest from the code.
                parsed = parsed.map((s) => (s.isSeed && !s.urlTemplate ? { ...DEFAULT_SOURCES.find((d) => d.id === s.id), ...s } : s));
                // A provider saved before the words and the kinds of search were its own settings gets them from what it said then.
                // The upgrade is stamped as an edit, so the library folder's older copy cannot win the merge and bring the old shape back.
                for (const s of parsed) {
                    const before = changed;
                    changed = false;
                    if (s.tabWords === undefined || s.audioWords === undefined) {
                        const own = s.includeSearchWords !== false;
                        if (s.tabWords === undefined) s.tabWords = own ? legacyWords('tab') : '';
                        if (s.audioWords === undefined) s.audioWords = own ? legacyWords('audio') : '';
                        changed = true;
                    }
                    if (s.forTab === undefined) { s.forTab = true; changed = true; }
                    if (s.forAudio === undefined) { s.forAudio = !(s.isSeed && DEFAULT_SOURCES.find((d) => d.id === s.id)?.forAudio === false); changed = true; }
                    // An API used to be saved with audio off whatever it did. Audio is now its own choice for an API too: once, turn it on.
                    if (!apiAudioMigrated && s.isApi && !s.isSeed && s.forAudio === false) { s.forAudio = true; changed = true; }
                    if ('includeSearchWords' in s) { delete s.includeSearchWords; changed = true; }
                    if (changed) s.updatedAt = Date.now();
                    changed = changed || before;
                }
                if (!apiAudioMigrated) { try { localStorage.setItem(API_AUDIO_KEY, '1'); } catch {} }
                for (let i = 0; i < DEFAULT_SOURCES.length; i++) {
                    const seed = DEFAULT_SOURCES[i];
                    const existing = parsed.find(s => s.id === seed.id);
                    if (existing && existing.isSeed) {
                        // A built-in's address always comes from the code, whatever copy is saved.
                        // Stamp updatedAt so the folder sync pushes the code's address instead of reverting to an older file copy.
                        if (existing.urlTemplate !== seed.urlTemplate || existing.defaultUrl !== seed.defaultUrl) {
                            existing.urlTemplate = seed.urlTemplate;
                            existing.defaultUrl = seed.defaultUrl;
                            existing.updatedAt = Date.now();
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
    try { globalThis.dispatchEvent?.(new CustomEvent(SOURCES_SAVED_EVENT)); } catch {}   // the library folder's copy follows (folderLibraryProviders.js)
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

    if (template && !template.includes('%s')) {
        return template;
    }

    if (!term) {
        if (source.id === 'google') return GOOGLE_HOME_URL;
        if (source.id === 'duckduckgo') return DUCKDUCKGO_HOME_URL;
        if (source.defaultUrl) {
            return source.defaultUrl.replace(/%s/g, '').replace(/[?&]$/, '');
        }
        if (template) {
            try {
                const u = new URL(template);
                return u.origin + (u.pathname && u.pathname !== '/' ? u.pathname : '/');
            } catch {
                return template.replace(/%s/g, '').replace(/[?&]$/, '');
            }
        }
        return GOOGLE_HOME_URL;
    }

    const encoded = encodeURIComponent(term).replace(/%20/g, '+');
    return template.replace(/%s/g, () => encoded);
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
    const content = ({ updatedAt, defaultAt, audioDefaultAt, ...rest }) => JSON.stringify(rest);
    const now = Date.now();
    const current = getSources();
    const before = new Map(current.map(s => [s.id, s]));
    let tombs = {};
    try { tombs = JSON.parse(localStorage.getItem(SOURCES_DELETED_KEY)) || {}; } catch {}
    for (const s of edited) {
        const old = before.get(s.id);
        if (old?.defaultAt) s.defaultAt = Math.max(old.defaultAt, s.defaultAt || 0);
        if (old?.audioDefaultAt) s.audioDefaultAt = Math.max(old.audioDefaultAt, s.audioDefaultAt || 0);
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
    const kind = options.kind === 'audio' ? 'audio' : 'tab';
    const songId = options.songId || options.targetSong?.id || null;
    if (kind === 'tab' && songId && typeof localStorage !== 'undefined') {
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
        || defaultSourceFor(kind)
        || sources[0]
        || DEFAULT_SOURCES[0];

    let query = options.query || '';
    if (!query) {
        const artist = options.artist || options.targetSong?.artist || '';
        const songName = options.songName || options.targetSong?.title || '';
        query = formatSearchQuery(artist, songName);
    }
    if (!query) {
        query = 'Carulli Duo No 2 In G Major';
    }

    const startUrl = /^https?:\/\//i.test(options.startUrl || '') ? options.startUrl : '';

    // An API provider gets the file itself, with a progress bar, instead of opening the browser.
    if (!startUrl && kind !== 'audio' && isApiSource(activeSource)) {
        const { openTabFromProvider } = await import('./fileProviders.js');
        const { startUrl: _ignored, ...rest } = options;
        await openTabFromProvider(activeSource, query, rest);
        return;
    }
    await openInBrowser(startUrl || buildSearchUrl(activeSource, searchQueryFor(activeSource, query, kind)));
}

/**
 * Searches the web for a song's audio file in the system browser: with the first provider that takes audio and opens a web page,
 * else with DuckDuckGo. It asks nothing first, so the web app's new tab opens on the press itself.
 * @param {string} query artist and title
 * @param {{hasAudio?: boolean}} [options] `hasAudio`: a provider was found that gets audio
 */
export async function openAudioSearch(query, { hasAudio = false } = {}) {
    const first = getSources()[0];
    const source = defaultSourceFor('audio') || DEFAULT_SOURCES[0];
    // A download service with no audio is a fault in the provider (out of date or unreachable), not a normal choice.
    // With a default picked for audio, the search never meant to use the service.
    if (first && isApiSource(first) && !pickedAudioSource()) {
        const why = hasAudio ? `${first.name} can’t open a web search` : `${first.name} didn’t offer audio`;
        showToast(`${why}, so this search uses ${source.name}.`, hasAudio ? 'info' : 'error', 6000);
    }
    await openInBrowser(buildSearchUrl(source, searchQueryFor(source, query, 'audio')));
}

/** Opens an address in the system browser (a new tab in the web app). */
export async function openInBrowser(url) {
    const opener = window.__TAURI__?.opener;
    if (opener?.openUrl) {
        await opener.openUrl(url);
    } else {
        window.open(url, '_blank', 'noopener');
    }
}

function normalizeProviderUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) return null;
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const parsed = new URL(withScheme.replace(/%s/g, '__MT_QUERY__'));
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return null;
        return {
            urlTemplate: withScheme,
            normalizedKey: parsed.href.replace(/__MT_QUERY__/g, '%s'),
            hostname: parsed.hostname.replace(/^www\./i, '')
        };
    } catch {
        return null;
    }
}

/**
 * Adds a custom search provider if one with the same URL template (or id) does not already exist.
 * When `makeDefault` is true, the added (or existing) provider is also moved to the front as the default.
 * @param {{ name?: string, urlTemplate: string, isApi?: boolean, forTab?: boolean, forAudio?: boolean, tabWords?: string, audioWords?: string, id?: string, makeDefault?: boolean }} options
 * @returns {{ added: boolean, reason?: 'exists'|'invalid', madeDefault?: boolean, source?: object, error?: string }}
 */
export function addSearchProvider(options = {}) {
    const normalized = normalizeProviderUrl(options.urlTemplate);
    if (!normalized) {
        return { added: false, reason: 'invalid', error: 'Invalid search provider URL' };
    }

    const makeDefault = Boolean(options.makeDefault);
    const sources = getSources();
    const requestedId = String(options.id || '').trim();
    const existing = sources.find((s) => {
        if (requestedId && s.id === requestedId) return true;
        const t = normalizeProviderUrl(s.urlTemplate);
        if (t && t.normalizedKey === normalized.normalizedKey) return true;
        const d = normalizeProviderUrl(s.defaultUrl);
        return Boolean(d && d.normalizedKey === normalized.normalizedKey);
    });
    if (existing) {
        let madeDefault = false;
        if (makeDefault && sources[0]?.id !== existing.id) {
            const all = [existing, ...sources.filter((s) => s.id !== existing.id)];
            stampSourceChanges(all);
            saveSources(all);
            madeDefault = true;
        }
        return { added: false, reason: 'exists', madeDefault, source: existing };
    }

    let id = requestedId || `source_${Date.now()}`;
    if (sources.some((s) => s.id === id)) {
        let n = 1;
        while (sources.some((s) => s.id === `${id}_${n}`)) n++;
        id = `${id}_${n}`;
    }

    const newSrc = {
        id,
        name: String(options.name || '').trim() || normalized.hostname || 'Custom Source',
        urlTemplate: normalized.urlTemplate,
        defaultUrl: normalized.urlTemplate,
        isSeed: false,
        isApi: Boolean(options.isApi),
        forTab: options.forTab !== false,
        forAudio: options.forAudio !== false,
        tabWords: String(options.tabWords ?? '').trim(),
        audioWords: String(options.audioWords ?? '').trim()
    };

    const all = makeDefault ? [newSrc, ...sources] : [...sources, newSrc];
    stampSourceChanges(all);
    saveSources(all);
    return { added: true, madeDefault: makeDefault, source: newSrc };
}

/**
 * Handles a majestictab://add-provider?... deep link.
 * Returns null when the URL is not an add-provider deep link, or the addSearchProvider result otherwise.
 * @param {string|URL} rawOrParsedUrl
 */
export function addSearchProviderFromDeepLink(rawOrParsedUrl) {
    let parsed;
    if (rawOrParsedUrl instanceof URL) {
        parsed = rawOrParsedUrl;
    } else {
        try {
            parsed = new URL(String(rawOrParsedUrl || '').trim());
        } catch {
            return null;
        }
    }
    if (parsed.protocol !== 'majestictab:') return null;

    const action = [parsed.hostname, parsed.pathname.replace(/^\/+/, '')].filter(Boolean).join('/').toLowerCase();
    if (action !== 'add-provider' && action !== 'add-search-provider') return null;

    const urlTemplate = parsed.searchParams.get('url')
        || parsed.searchParams.get('urlTemplate')
        || parsed.searchParams.get('template')
        || '';
    const name = parsed.searchParams.get('name') || '';
    const id = parsed.searchParams.get('id') || '';
    const apiParam = (parsed.searchParams.get('api') || parsed.searchParams.get('type') || '').toLowerCase();
    const isApi = ['1', 'true', 'yes', 'api'].includes(apiParam);
    const flag = (...names) => {
        for (const n of names) {
            const v = parsed.searchParams.get(n);
            if (v != null) return !['0', 'false', 'no'].includes(v.toLowerCase());
        }
        return undefined;
    };
    // includeSearchWords=1 asks for the words DuckDuckGo and Google carry; tabWords and audioWords give a provider its own
    const defaults = flag('includeSearchWords', 'searchWords', 'words') === true;
    const tabWords = parsed.searchParams.get('tabWords') ?? (defaults ? 'guitar pro tab' : '');
    const audioWords = parsed.searchParams.get('audioWords') ?? (defaults ? 'mp3' : '');
    const forTab = flag('forTab');
    const forAudio = flag('forAudio');
    const defaultParam = (parsed.searchParams.get('default') ?? parsed.searchParams.get('makeDefault') ?? '').toLowerCase();
    const makeDefault = ['1', 'true', 'yes'].includes(defaultParam);

    const result = addSearchProvider({ id, name, urlTemplate, isApi, forTab, forAudio, tabWords, audioWords, makeDefault });
    if (result.added) {
        const msg = result.madeDefault
            ? `Added ${result.source.name} as default search provider`
            : `Added ${result.source.name} to search providers`;
        showToast(msg, 'success', 3000);
    } else if (result.reason === 'exists') {
        const msg = result.madeDefault
            ? `${result.source.name} set as default search provider`
            : `${result.source.name} is already in your search providers`;
        showToast(msg, 'info', 3000);
    } else {
        showToast(result.error || 'Could not add search provider', 'error', 3500);
    }
    return result;
}
