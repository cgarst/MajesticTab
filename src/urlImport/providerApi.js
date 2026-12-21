// urlImport/providerApi.js
// A search provider with an API. The protocol has one client, in Rust (build/tauri/src-tauri/src/provider_api.rs), which the
// apps call directly and a browser on web access calls through the computer. This file only tells such a provider by its
// address and repeats a step until the file is ready. A browser with neither (the public web app) cannot use one.
// Unit tested in tests/providerApi.test.mjs.

/** True when an address is a provider's API search address: its path ends in /api/v1/search and %s is the q parameter. */
export function isApiTemplate(address) {
    const text = String(address || '').trim();
    if (!text) return false;
    try {
        const url = new URL((/^https?:\/\//i.test(text) ? text : `https://${text}`).replace(/%s/g, '__words__'));
        return url.searchParams.get('q') === '__words__' && url.pathname.replace(/\/+$/, '').endsWith('/api/v1/search');
    } catch {
        return false;
    }
}

const LOCAL_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^/:]+\.local([:/]|$))/i;

/** An address as typed, with a scheme: https, or http for a computer on this network. */
function withScheme(address) {
    const text = String(address || '').trim();
    if (!text || /^https?:\/\//i.test(text)) return text;
    return `${LOCAL_HOST.test(text) ? 'http' : 'https'}://${text}`;
}

/** The API search address a server's address stands for, or '' when it already has %s or a query of its own. */
function searchAddressOf(address) {
    if (address.includes('%s')) return '';
    try {
        const url = new URL(address);
        if (url.search || url.hash) return '';
        const folder = url.pathname.replace(/\/+$/, '').replace(/\/api\/v1(\/search)?$/, '');
        return `${url.origin}${folder}/api/v1/search?q=%s`;
    } catch {
        return '';
    }
}

/** Asks the app whether an address answers as a provider; null where only the computer could (web access). */
async function nativeProbe(provider) {
    const invoke = globalThis.window?.__TAURI__?.core?.invoke;
    return invoke ? invoke('provider_probe', { provider }) : null;
}

/**
 * What to save for an address a person typed: a website's as it is, or an API's search address, checked first.
 * @param {{address: string, username?: string, password?: string}} typed
 * @param {typeof nativeProbe} [probe] replaceable for tests
 * @returns {Promise<{urlTemplate: string, api: boolean, forTab?: false, forAudio?: false, warning?: string}
 *   |{error: string, needsLogin?: boolean}>} `error` means do not save
 */
export async function resolveProvider({ address, username = '', password = '' }, probe = nativeProbe) {
    const typed = withScheme(address);
    const full = isApiTemplate(typed);
    const urlTemplate = full ? typed : searchAddressOf(typed);
    const website = { urlTemplate: typed, api: false };
    if (!urlTemplate) return website;
    const found = await probe({ urlTemplate, username, password });
    if (!found) return full ? { urlTemplate, api: true } : website;
    if (found.access === 'login') {
        return { needsLogin: true, error: username || password ? 'The server refused the user name or password.' : 'This server asks for a password.' };
    }
    if (found.access === 'none') return full ? { error: 'No compatible API answers at that address.' } : website;
    const saved = { urlTemplate, api: true };
    if (found.access === 'unreachable') return { ...saved, warning: 'Saved, but the server didn’t answer.' };
    if (!found.tabs) saved.forTab = false;
    if (!found.audio) saved.forAudio = false;
    return saved;
}

/** True where a provider's API can be reached: in the apps, and in a browser on web access. */
export const canReachProviders = () => Boolean(globalThis.window?.__TAURI__?.core?.invoke || globalThis.window?.__MT_REMOTE__?.providerStep);

/** A provider's settings as the Rust client takes them. */
export const providerOf = (source) => ({ urlTemplate: source.urlTemplate || '', username: source.username || '', password: source.password || '' });

/** One step, with a finished file's bytes in `bytes`. */
async function nativeStep(source, input, audio) {
    const tauri = globalThis.window?.__TAURI__;
    if (!tauri?.core?.invoke) {
        const remote = globalThis.window?.__MT_REMOTE__;
        if (!remote?.providerStep) throw new Error('Search providers with an API work in the desktop and mobile apps.');
        return remote.providerStep({ sourceId: source.id, input, audio });
    }
    let said;
    try {
        said = await tauri.core.invoke('provider_step', { provider: providerOf(source), input, audio });
    } catch (error) {
        throw Object.assign(new Error(error?.message || String(error)), { fatal: Boolean(error?.fatal) });
    }
    if (said.status === 'file') {
        said.bytes = await tauri.fs.readFile(said.path);
        tauri.core.invoke('provider_discard', { path: said.path }).catch(() => {});
    }
    return said;
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Cancelled.')); }, { once: true });
});

/**
 * Asks a provider for `input` (search words, a video link, or a match's address), waiting while its server makes the file.
 * @param {object} source the provider
 * @param {string} input
 * @param {{audio?: boolean, signal?: AbortSignal, onProgress?: (update: {state: string, label: string, fraction: number|null}) => void,
 *   step?: typeof nativeStep, wait?: (ms: number, signal?: AbortSignal) => Promise<void>}} [options] step and wait are replaceable for tests
 * @returns {Promise<{choose: object}|{file: File, sourceUrl: string}|null>} several matches to pick from
 *   (`choose.addressFor(value)` is the next input), the file, or null when the provider has nothing
 * @throws {Error} 'Cancelled.' when aborted; `fatal` set when a whole run should stop (no connection, login refused)
 */
export async function askProvider(source, input, { audio = false, signal, onProgress = () => {}, step = nativeStep, wait = pause } = {}) {
    let next = input, peak = null;
    for (;;) {
        if (signal?.aborted) throw new Error('Cancelled.');
        onProgress({ state: 'running', label: '', fraction: peak });
        const said = await step(source, next, audio);
        if (signal?.aborted) throw new Error('Cancelled.');
        if (said.status === 'missing') return null;
        if (said.status === 'matches') {
            const addresses = new Map(said.matches.map((m) => [m.value, m.address]));
            return { choose: { title: source.name || '', query: said.query, options: said.matches, addressFor: (value) => addresses.get(value) || '' } };
        }
        if (said.status === 'file') return { file: new File([said.bytes], said.filename, { type: said.mime || '' }), sourceUrl: said.sourceUrl };
        // The bar never goes back: a server can start a step's count again
        if (typeof said.progress === 'number') peak = Math.max(peak ?? 0, said.progress);
        onProgress({ state: 'running', label: said.label || '', fraction: peak });
        next = said.address;
        await wait(said.retryAfter * 1000, signal);
    }
}
