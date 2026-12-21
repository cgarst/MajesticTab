// webReadOnly.js
// Over web access, while the computer has Allow changes off, every control that would write to the library is out of sight:
// <html> carries `web-read-only`, and design.css lists what that hides. The computer refuses the writes either way
// (web_host.rs); this is so nobody fills in a dialog that cannot be saved. A new editing control goes into that list.

export const READ_ONLY_CLASS = 'web-read-only';

/** Marks the page from the switch, now and each time the browser comes back to it. Does nothing outside web access. */
export function initWebReadOnly({ win = globalThis.window, doc = globalThis.document } = {}) {
    const remote = win?.__MT_REMOTE__;
    if (!remote) return Promise.resolve();
    const root = doc.documentElement;
    // Read-only until the computer says otherwise, so no control shows and then goes
    root.classList.add(READ_ONLY_CLASS);
    const refresh = () => remote.allowsChanges()
        .then((yes) => root.classList.toggle(READ_ONLY_CLASS, !yes))
        .catch(() => {});   // no answer: it stays as it was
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
