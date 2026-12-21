// webHost.js
// The desktop app's side of web access (build/tauri/src-tauri/src/web_host.rs): off until switched on in Settings, a setting of
// this computer only. While it is on the app serves the library folder to paired browsers on the local network, and rereads
// the library when one of them changes it.

import { serveSeeds } from './webSeed.js';

export const WEB_HOST_KEY = 'majestictab_web_host';
export const WEB_HOST_CHANGES_KEY = 'majestictab_web_host_changes';   // off unless switched on
export const WEB_HOST_NO_HTTP_KEY = 'majestictab_web_host_no_http';      // plain http is served unless switched off
export const WEB_HOST_NO_CODE_KEY = 'majestictab_web_host_no_code';      // a pairing code is asked for unless switched off
const RESCAN_AFTER_MS = 3000;

const tauri = () => globalThis.window?.__TAURI__ || null;
const invoke = (command, args) => tauri().core.invoke(command, args);

/** True in the desktop app. */
export function webHostAvailable() {
    const nav = globalThis.navigator;
    const ua = nav?.userAgent || '';
    return Boolean(tauri()?.core?.invoke) && !/android|iphone|ipad|ipod/i.test(ua) && !(nav.maxTouchPoints > 1 && /macintosh/i.test(ua));
}

const flag = (key) => { try { return localStorage.getItem(key) === '1'; } catch { return false; } };
export const webHostOn = () => flag(WEB_HOST_KEY);
export const webHostAllowsChanges = () => flag(WEB_HOST_CHANGES_KEY);
export const webHostAllowsHttp = () => !flag(WEB_HOST_NO_HTTP_KEY);
export const webHostRequiresCode = () => !flag(WEB_HOST_NO_CODE_KEY);

async function start() {
    const { libraryFolderRoot } = await import('./libraryLocation.js');
    return invoke('web_host_start', { root: await libraryFolderRoot(), allowChanges: webHostAllowsChanges(), allowHttp: webHostAllowsHttp(), requireCode: webHostRequiresCode() });
}

let listening = false;
const listeners = new Set();
let rescan = null;

// A browser wrote to the library, or paired (the code changes): tell Settings at once, and reread when the writes pause
function listen() {
    if (listening) return;
    listening = true;
    serveSeeds(tauri()).catch((err) => console.warn('[Web access] Browsers start empty:', err));
    serveSplits().catch((err) => console.warn('[Web access] Bulk separation is not offered:', err));
    serveCast().catch((err) => console.warn('[Web access] Casting is not offered:', err));
    tauri().event?.listen('web-host-changed', () => {
        for (const fn of listeners) fn();
        clearTimeout(rescan);
        rescan = setTimeout(async () => {
            const { rescanLibrary } = await import('./phoneLibraryFolder.js');
            rescanLibrary().catch(() => {});
        }, RESCAN_AFTER_MS);
    });
}

// Casting for browsers: this app casts what they ask for, and says what the TV is doing
async function serveCast() {
    const host = await import('./cast/castHost.js');
    await tauri().event?.listen('web-host-cast', ({ payload }) => { host.castHostRequest(payload); });
    host.reportCastHost((state) => invoke('web_host_cast_state', { state }).catch(() => {}));
}

const SPLIT_REPORT_MS = 500;

// Bulk separation for browsers: this app splits what they ask for, and says how far it is
async function serveSplits() {
    const tool = await import('./bulkStems/bulkStemsTool.js');
    let timer = 0;
    const report = () => {
        timer ||= setTimeout(async () => {
            timer = 0;
            invoke('web_host_split_state', { state: await tool.splitHostState() }).catch(() => {});
        }, SPLIT_REPORT_MS);
    };
    tool.onSplitRunChange(report);
    await tauri().event?.listen('web-host-split', ({ payload }) => { tool.splitHostRequest(payload).then(report); });
    report();
}

/** Runs `fn` whenever web access reports a change. */
export function onWebHostChange(fn) { listeners.add(fn); }

/** { port, addresses, code, allowChanges, allowHttp, requireCode, devices: [{ id, name, pairedAt, lastSeen, secure }] } while serving, else null. */
export const webHostStatus = () => invoke('web_host_status');

/** Switches web access on or off and remembers it. Resolves the status; throws when it cannot start. */
export async function setWebHost(on) {
    if (!on) {
        localStorage.removeItem(WEB_HOST_KEY);
        await invoke('web_host_stop');
        return null;
    }
    listen();
    const info = await start();
    localStorage.setItem(WEB_HOST_KEY, '1');
    return info;
}

/** Whether paired browsers may add, edit and delete; remembered, and in force at once. */
export async function setWebHostChanges(allow) {
    if (allow) localStorage.setItem(WEB_HOST_CHANGES_KEY, '1');
    else localStorage.removeItem(WEB_HOST_CHANGES_KEY);
    await invoke('web_host_allow_changes', { allow });
}

/** Whether plain http is served beside https; remembered, and in force at once. */
export async function setWebHostHttp(allow) {
    if (allow) localStorage.removeItem(WEB_HOST_NO_HTTP_KEY);
    else localStorage.setItem(WEB_HOST_NO_HTTP_KEY, '1');
    await invoke('web_host_allow_http', { allow });
}

/** Whether a browser needs the pairing code; remembered, and in force at once. */
export async function setWebHostCode(require) {
    if (require) localStorage.removeItem(WEB_HOST_NO_CODE_KEY);
    else localStorage.setItem(WEB_HOST_NO_CODE_KEY, '1');
    await invoke('web_host_require_code', { require });
}

/** Unpairs one browser. */
export const removeWebDevice = (id) => invoke('web_host_remove', { id });

/** At launch: serve again where it was left on. */
export function resumeWebHost() {
    if (!webHostAvailable() || !webHostOn()) return;
    listen();
    start().catch((err) => console.warn('[Web access] did not start:', err));
}
