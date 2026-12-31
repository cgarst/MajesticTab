// appLog.js
// A small log kept on this device so a problem on a phone can be looked into: warnings and errors, library reads, background tasks
// and when the app is left and reopened. Nothing is sent anywhere unless the person shares it (Settings, About). Addresses, keys and
// tokens are taken out as each line is written. Not a setting: it is in no backup and does not sync.

export const APP_LOG_KEY = 'majestictab_app_log';
export const APP_LOG_LIMIT = 100 * 1000;   // characters; the oldest lines go first
const LINE_LIMIT = 1000;
const FLUSH_AFTER = 1000;   // ms

const SECRET_NAMES = '(?:key|token|secret|password|authorization|cookie|code)';

/** `text` without addresses, keys, tokens or the user's folder name. */
export function redact(text) {
    return String(text)
        // every address but the app's own pages, which a stack trace names
        .replace(/\b(?!tauri:\/\/localhost|https?:\/\/(?:tauri|asset)\.localhost)[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi, '<address>')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<address>')
        .replace(/\bBearer\s+\S+/gi, 'Bearer <removed>')
        .replace(new RegExp(`\\b(${SECRET_NAMES}["']?\\s*[:=]\\s*["']?)[^"'\\s,&}]+`, 'gi'), '$1<removed>')
        // a long run of letters and digits with no spaces is a key, a token or an id
        .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, '<removed>')
        .replace(/\/(Users|home)\/[^/\s]+/g, '/$1/<user>');
}

function describe(value) {
    if (value instanceof Error || (value && typeof value === 'object' && typeof value.stack === 'string')) {
        const stack = String(value.stack || '').split('\n').slice(0, 4).join(' | ');
        return `${value.name}: ${value.message}${value.cause ? ` (${value.cause?.message || value.cause})` : ''} ${stack}`;
    }
    if (value && typeof value === 'object') {
        try { return JSON.stringify(value); } catch { return String(value); }
    }
    return String(value);
}

/** The library servers' addresses, host names and keys, which a message may carry in any form. */
function serverSecrets(storage) {
    try {
        const listed = JSON.parse(storage.getItem('majestictab_library_places') || '[]');
        const servers = [JSON.parse(storage.getItem('majestictab_library_server') || 'null'), ...listed];
        return servers.flatMap((s) => (s?.url ? [s.url, s.key, new URL(s.url).host].filter(Boolean) : []));
    } catch { return []; }
}

/** One log that keeps its newest lines in `storage`. */
export function createAppLog({ storage, limit = APP_LOG_LIMIT, now = () => new Date() } = {}) {
    let pending = [], timer = null;

    function flush() {
        clearTimeout(timer);
        timer = null;
        if (!pending.length) return;
        try {
            let text = (storage.getItem(APP_LOG_KEY) || '') + pending.join('');
            if (text.length > limit) text = text.slice(text.indexOf('\n', text.length - limit) + 1);
            storage.setItem(APP_LOG_KEY, text);
        } catch { /* a full or closed storage loses the lines, never the app */ }
        pending = [];
    }

    function add(level, ...values) {
        // cut before the redaction, which would else run over whole files' worth of text
        const said = serverSecrets(storage).reduce((text, secret) => text.split(secret).join('<removed>'), values.map(describe).join(' ').slice(0, LINE_LIMIT * 2));
        const line = redact(said).replace(/\s*\n\s*/g, ' | ').slice(0, LINE_LIMIT);
        pending.push(`${now().toISOString()} ${level} ${line}\n`);
        timer ||= setTimeout(flush, FLUSH_AFTER);
    }

    return {
        add,
        flush,
        text() {
            flush();
            try { return storage.getItem(APP_LOG_KEY) || ''; } catch { return ''; }
        },
    };
}

let log = null;

export const appLog = (level, ...values) => log?.add(level, ...values);

function start(page = globalThis.window) {
    let storage;
    try { storage = page.localStorage; } catch { return; }
    log = createAppLog({ storage });
    for (const level of ['warn', 'error']) {
        const own = console[level].bind(console);
        console[level] = (...args) => { own(...args); log.add(level, ...args); };
    }
    page.addEventListener('error', (e) => log.add('error', 'uncaught:', e.error || e.message));
    page.addEventListener('unhandledrejection', (e) => log.add('error', 'unhandled:', e.reason));
    page.document.addEventListener('visibilitychange', () => {
        log.add('info', `app ${page.document.visibilityState === 'hidden' ? 'left' : 'in front'}`);
        log.flush();   // a phone may suspend the page right after
    });
    page.addEventListener('pagehide', () => log.flush());
    // a library read says each step many times: the first of each is kept
    let step = '';
    for (const name of ['folderLibrary:reading', 'folderLibrary:updating']) {
        page.addEventListener(name, (e) => {
            const d = e.detail || {};
            const next = [name.split(':')[1], d.phase, d.scanPhase, d.total].filter((v) => v !== undefined).join(' ');
            if (next !== step) log.add('info', `library ${step = next}`);
        });
    }
    log.add('info', 'app started:', page.navigator.userAgent);
}

/** The log as a file's text: what the app is, the page's lines and, on iOS, the lines of its native code. */
export async function appLogText() {
    let head = 'MajesticTab log';
    try {
        const { default: info } = await import('../build-info.js');
        const { formatBuildVersion } = await import('../updater.js');
        head += `\nVersion: ${formatBuildVersion(info)} (${info.channel}), build ${info.buildId}`;
    } catch { /* a browser has no build-info.js */ }
    let native = '';
    try { native = await globalThis.window?.__TAURI__?.core?.invoke('native_log') || ''; } catch { /* only iOS has one */ }
    return `${head}\n\n${log?.text() || ''}${native ? `\nBackground tasks (times are seconds)\n${redact(native)}` : ''}`;
}

if (globalThis.window?.document && globalThis.window.addEventListener) start();
