// webReadOnly.js
// Over web access while the computer has Allow changes off, and with a library server that only lets this device read,
// every control that would write to the library is out of sight: <html> carries `web-read-only`, and design.css lists
// what that hides. The computer (web_host.rs) or the server refuses the writes either way; this is so nobody fills in a
// dialog that cannot be saved. A new editing control goes into that list.
import { libraryServer, serverAllowsChanges } from './libraryServer.js';

export const READ_ONLY_CLASS = 'web-read-only';

const ASK_SERVER_AFTER = 60000;   // ms: each question is a request to the server

/** Why a change is not offered, for the places that say so. */
export const readOnlyReason = (win = globalThis.window) => (win?.__MT_REMOTE__
    ? 'Changes are off. Turn on Allow changes on the computer.'
    : 'This library is read-only.');

/** Marks the page, now and each time it comes back to the front. Does nothing with a library on this device. */
export function initWebReadOnly({ win = globalThis.window, doc = globalThis.document, askServer = serverAllowsChanges, now = Date.now } = {}) {
    const remote = win?.__MT_REMOTE__;
    const server = remote ? null : libraryServer();
    if (!remote && !server) return Promise.resolve();
    const root = doc.documentElement;
    // Over web access read-only until the computer says otherwise, so no control shows and then goes. A server's last answer is kept
    root.classList.toggle(READ_ONLY_CLASS, remote ? true : Boolean(server.readOnly));
    let asked = -Infinity;
    const refresh = () => {
        if (server && now() - asked < ASK_SERVER_AFTER) return Promise.resolve();
        asked = now();
        return (remote ? remote.allowsChanges() : askServer())
            .then((yes) => root.classList.toggle(READ_ONLY_CLASS, !yes))
            .catch(() => {});   // no answer: it stays as it was
    };
    win.addEventListener('focus', refresh);
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') refresh(); });
    // A dropped file would be added to the library: caught before any of the app's own drop handlers
    for (const type of ['dragover', 'drop']) {
        win.addEventListener(type, (e) => {
            if (!root.classList.contains(READ_ONLY_CLASS) || !e.dataTransfer?.types?.includes('Files')) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            e.dataTransfer.dropEffect = 'none';
        }, true);
    }
    return refresh();
}
