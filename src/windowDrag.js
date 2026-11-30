// windowDrag.js
// Moving the window on the desktop shells that draw their own title bar: macOS (overlay title bar) and Windows (no decorations). Linux keeps the
// system's title bar and needs nothing.
//
// One rule for every screen (decided 2026-11-29), so a new screen, a full-window prompt or a dialog never has to opt in: a press of the main button
// in the top band of the window moves the window, unless it lands on something that can be clicked or typed in. A double-click there maximizes
// (zooms), as a title bar does. The band is BAND_PX high, the height the boot screen's drag area already had; in Reading mode it is READING_PX, as
// the Reading mode strip was, so the score just under it stays clickable.
//
// The `data-tauri-drag-region` marks elsewhere (top bar, page titles, the rail) still work below the band; Tauri's own handler takes a press on a
// marked element, so this one leaves those alone.

const BAND_PX = 40;
const READING_PX = 20;

// What a press must reach rather than move the window
const INTERACTIVE = [
    'button', 'a[href]', 'input', 'select', 'textarea', 'label', 'summary', 'option', 'video', 'audio', 'iframe',
    '[contenteditable]:not([contenteditable="false"])',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="slider"]', '[role="switch"]',
    '[role="checkbox"]', '[role="radio"]', '[role="textbox"]', '[role="combobox"]', '[role="scrollbar"]',
    '[tabindex]:not([tabindex="-1"])', '[data-no-drag]',
].join(',');

/** Is a press at this height, on this element, a press on the title bar? */
export function isTitleBarPress({ y, target, readingMode = false, fullscreen = false }) {
    if (fullscreen) return false;
    if (y > (readingMode ? READING_PX : BAND_PX)) return false;
    if (!target || typeof target.closest !== 'function') return true;   // the document itself
    if (target.hasAttribute?.('data-tauri-drag-region')) return false;  // Tauri's own handler takes it
    return !target.closest(INTERACTIVE);
}

/** Call once on macOS or Windows with the current window (Tauri's getCurrentWindow()). */
export function installWindowDrag(appWindow) {
    if (!appWindow || installWindowDrag.done) return;
    installWindowDrag.done = true;
    document.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || e.defaultPrevented) return;
        const root = document.documentElement;
        const press = {
            y: e.clientY, target: e.target,
            readingMode: document.body.classList.contains('reading-mode') && !document.body.classList.contains('library-view-active'),
            fullscreen: root.classList.contains('window-fullscreen'),
        };
        if (!isTitleBarPress(press)) return;
        e.preventDefault();   // no text selection starts under the pointer
        if (e.detail === 2) appWindow.toggleMaximize?.().catch(() => {});
        else appWindow.startDragging?.().catch(() => {});
    });
}
