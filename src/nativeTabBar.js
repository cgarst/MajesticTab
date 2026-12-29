// nativeTabBar.js
// The Apple (iOS and macOS) app's navigation chrome for the library destinations: system UITabBar (iOS 26+)
// or AppKit Liquid Glass Navigation Rail & Search Bar (macOS Tahoe+) instead of the HTML navigation bar.
// Only this system chrome is glass; web content stays flat. The native side is build/tauri/plugins/apple-nav.
// Everywhere else, and on older OS versions, the HTML navigation stays.
//
// The HTML bar remains the source of truth for what a tap does: a native tap clicks the matching HTML button, so
// navigation, Settings and the "leave Settings" handling stay in one place (libraryModal.js).

import { isIOSDevice } from './utils/iosAudioUnlock.js';

const MIN_APPLE_MAJOR = 26;
const TABS = [
    { key: 'library', title: 'Library', symbol: 'books.vertical' },
    { key: 'setlists', title: 'Setlists', symbol: 'list.bullet' },
    { key: 'tools', title: 'Tools', symbol: 'square.grid.2x2' },
    { key: 'settings', title: 'Settings', symbol: 'gearshape' }
];

const tauri = () => (typeof window !== 'undefined' ? window.__TAURI__ : undefined);

let state = 'idle'; // idle | starting | on | unsupported
let verticalMode = false; // the system keeps its bars in a vertical strip (iPhone Duo / macOS); the native side reports it
let activeKey = 'library';
let wantVisible = false;
let wantDim = null; // a dialog is open beside the macOS rail: how dark the rail is (the scrim's alpha), else null
let shown = null; // what the native bar was last told, to skip repeats
let visibilityTimer = 0;
let firstVisibilitySent = false;

function invoke(cmd, args) {
    return tauri().core.invoke(`plugin:apple-nav|${cmd}`, args);
}

function onEvent(msg) {
    if (!msg) return;
    if (msg.type === 'height') {
        document.documentElement.style.setProperty('--native-tabbar-h', `${Math.round(msg.value)}px`);
    } else if (msg.type === 'width') {
        document.documentElement.style.setProperty('--native-rail-w', `${Math.round(Number(msg.value))}px`);
    } else if (msg.type === 'corner') {
        // The system's status cluster sits in the top-right corner (iPhone Duo upright); the reader's top bar stays left of it
        const width = Math.round(Number(msg.value));
        document.documentElement.classList.toggle('native-status-corner', width > 0);
        document.documentElement.style.setProperty('--native-status-r', `${width}px`);
    } else if (msg.type === 'top') {
        // Room the native search field takes at the top of the window (0 when it is hidden)
        const top = Math.round(msg.value);
        if (top > 0) { lastSearchTop = top; rememberSearchTop(top); }
        // A 0 while the page wants the field shown is the field still hidden (boot screen up): keep the room reserved,
        // or the content sits under the field once it appears. syncSearch sets 0 itself when the field is really gone.
        const wanted = document.body.classList.contains('native-search') && !document.body.classList.contains('native-search-pane');
        const value = top === 0 && wanted && lastSearchTop > 0 ? lastSearchTop : top;
        document.documentElement.style.setProperty('--native-search-top', `${value}px`);
    } else if (msg.type === 'safe') {
        // The window's side safe areas (the Dynamic Island in landscape): the reader floors env() with them
        const root = document.documentElement.style;
        root.setProperty('--native-safe-l', `${Math.round(Number(msg.left))}px`);
        root.setProperty('--native-safe-r', `${Math.round(Number(msg.right))}px`);
    } else if (msg.type === 'side') {
        // Room the vertical rail takes at the screen's left or right edge (0 when the bar is horizontal)
        const root = document.documentElement.style;
        root.setProperty('--native-rail-left', `${Math.round(Number(msg.left))}px`);
        root.setProperty('--native-rail-right', `${Math.round(Number(msg.right))}px`);
    } else if (msg.type === 'mode') {
        verticalMode = msg.vertical === '1';
        document.documentElement.classList.toggle('native-vertical', verticalMode);
        refresh();
    } else if (msg.type === 'search') {
        // The web field keeps the logic (filtering, catalogue lookups, clear); the native field only types into it
        const input = searchInput();
        if (input && input.value !== msg.text) {
            input.value = msg.text;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    } else if (msg.type === 'open') {
        window.dispatchEvent(new CustomEvent('majestictab:open-file'));
    } else if (msg.type === 'submit') {
        // The return key on the native field: the page's own form (Open file's web search) runs as if submitted
        searchInput()?.form?.requestSubmit();
    } else if (msg.type === 'pointer') {
        // The pointer is on the native rail, which the page cannot see: drop hover styles until it moves in the page again
        document.documentElement.classList.toggle('pointer-out', !!msg.inside);
    } else if (msg.type === 'selected') {
        // Same path as a tap on the HTML bar
        const selector = msg.key === 'settings' ? '#libraryNavSettingsBtn' : `[data-lib-tab="${msg.key}"]`;
        document.querySelector(selector)?.click();
    }
}

// The bar follows the app's theme: dark or light from the page ground, and the selected item in the ink colour
function resolveColor(cssColor) {
    const probe = document.createElement('span');
    probe.style.cssText = `color:${cssColor};display:none`;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color.match(/[\d.]+/g)?.slice(0, 3).map(Number);
    probe.remove();
    return rgb && rgb.length === 3 ? rgb : null;
}

let lastStyle = '';
function syncAppearance() {
    if (state !== 'on') return;
    const ground = resolveColor('var(--ground)') || resolveColor(getComputedStyle(document.body).backgroundColor);
    const ink = resolveColor('var(--ink)');
    if (!ground || !ink) return;
    const dark = (0.2126 * ground[0] + 0.7152 * ground[1] + 0.0722 * ground[2]) < 128;
    const tint = '#' + ink.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
    const key = `${dark}${tint}`;
    if (key === lastStyle) return;
    lastStyle = key;
    invoke('appearance', { dark, tint }).catch(() => {});
}

// The library's search field (the page has one on Library and Setlists, none inside an open pane or on Tools)
// (or the Classical tab's list and Open file's web search inside a Tools pane)
function searchInput() {
    return document.querySelector('.library-page-view > .library-page-container > .library-search-box .search-input:not([disabled]), .library-page-view .library-search-box .search-input:not([disabled]), .classtab-tool-embedded .ct-search:not([disabled])');
}

// Inside a Tools pane the native field sits where the page's own field is, under the pane's header, instead of in the
// top band. The page's field keeps its space (design.css hides it with visibility) and the native one is laid over it.
// Returns null outside a pane, and 'hidden' once the page has scrolled the field up under the header.
function paneSearchBounds(input) {
    const host = input.closest('.tool-pane-host');
    if (!host) return null;
    const box = input.closest('.library-search-box') || input;
    const rect = box.getBoundingClientRect();
    if (rect.height === 0 || rect.width === 0) return 'hidden';
    // Pulling down at the top rubber-bands the scroller (scrollTop goes negative on iOS), which carries the page's
    // field down with it. The field stays with the header, so take that overscroll back out.
    let bounce = 0;
    for (let el = input.parentElement; el && el !== document.documentElement; el = el.parentElement) {
        if (el.scrollTop < 0) bounce += el.scrollTop;
    }
    const top = rect.top + bounce;
    if (top < host.getBoundingClientRect().top - 4) return 'hidden';
    return {
        x: Math.round(rect.left),
        y: Math.round(top),
        width: Math.round(rect.width)
    };
}

// The room the native search field takes is the same on every launch, so it is kept from the last run: the first
// layout then already has it instead of padding by 0 and jumping down once the field reports its height
const SEARCH_TOP_KEY = 'majestictab_native_search_top';
function rememberSearchTop(top) {
    try { localStorage.setItem(SEARCH_TOP_KEY, String(top)); } catch (_) {}
}
function storedSearchTop() {
    try {
        const saved = Number(localStorage.getItem(SEARCH_TOP_KEY));
        if (saved > 0) return saved;
    } catch (_) {}
    // The macOS field always reports 68; a first launch there has nothing stored yet
    return document.documentElement.classList.contains('tauri-macos') ? 68 : 0;
}
let lastSearchTop = storedSearchTop();
let lastSearch = '';
function syncSearch() {
    if (state !== 'on') return;
    const input = layoutWanted() ? searchInput() : null;
    const bounds = input ? paneSearchBounds(input) : null;
    const isHidden = bounds === 'hidden';
    const visible = Boolean(input) && !isHidden;
    const isPane = Boolean(input) && bounds !== null && !isHidden;
    document.body.classList.toggle('native-search-pane', isPane);
    // The native field reports its height a moment after it shows. Until then the page would pad by 0 and the content
    // would sit under the field for a frame, then jump down; the field's height does not change, so reuse the last one.
    if (visible && !isPane && lastSearchTop > 0 && !document.body.classList.contains('native-search')) {
        document.documentElement.style.setProperty('--native-search-top', `${lastSearchTop}px`);
    } else if (isPane || !visible) {
        document.documentElement.style.setProperty('--native-search-top', '0px');
    }
    document.body.classList.toggle('native-search', visible);
    // Under the boot screen only the page's layout is settled; the native field is not shown (and so reports nothing) yet
    if (bootScreenUp()) return;
    // The native Open file button shows when the page's own box has one (the Library, once it has a song)
    const open = visible && !isPane && Boolean(input.closest('.library-search-box')?.querySelector('.library-open-file'));
    const args = { visible, placeholder: input?.placeholder || 'Search', text: input?.value || '', open };
    if (isPane && bounds) {
        args.x = bounds.x;
        args.y = bounds.y;
        args.width = bounds.width;
    }
    const key = JSON.stringify(args);
    if (key === lastSearch) return;
    lastSearch = key;
    invoke('search', args).catch(() => {});
}

function applyVisibility() {
    if (state !== 'on') return;
    const isMac = document.documentElement.classList.contains('tauri-macos') ||
                  (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) && !isIOSDevice());
    const inLibrary = document.body.classList.contains('library-view-active');
    document.body.classList.toggle('native-tabbar', inLibrary);
    document.body.classList.toggle('native-rail', inLibrary && isMac);
    const hidden = !wantVisible;
    const dim = hidden ? null : wantDim;
    const key = `${hidden}|${dim}`;
    if (shown === key) return;
    shown = key;
    // The native bar is a separate AppKit view: told at once, it changes before the page does, because opening a song
    // keeps the main thread busy and the page only repaints when that ends (the glass went, then the library sat there
    // for half a second, then the reader cut in). Wait for the page's own next paint so both change in the same frame.
    // The first call (boot) is not a transition and goes straight through.
    const send = () => {
        if (shown !== key) return; // told something else since
        invoke('visibility', { hidden, dim }).catch(() => {});
    };
    if (visibilityTimer) clearTimeout(visibilityTimer);
    visibilityTimer = 0;
    if (!firstVisibilitySent) {
        firstVisibilitySent = true;
        send();
        return;
    }
    let done = false;
    const once = () => { if (done) return; done = true; clearTimeout(visibilityTimer); visibilityTimer = 0; send(); };
    // rAF fires after the blocked work, before the next paint; the second one is after that paint. The timer covers a
    // hidden window, where rAF does not run.
    requestAnimationFrame(() => requestAnimationFrame(once));
    visibilityTimer = setTimeout(once, 400);
}

function refreshAll() {
    applyVisibility();
    syncSearch();
}

// The native bar belongs to the library at every width (phones, iPads, the iPhone Duo in portrait, macOS):
// A dialog floating over the library (such as the From URL box): the glass bar and field are native views above the
// page, so they would sit on top of it (the macOS rail can stay, see railDim). Embedded Tools panes and Settings data tasks are not floating.
const FLOATING_DIALOG = '.theme-modal-backdrop:not(.tool-embedded):not(.is-embedded):not(.is-closing)';
function floatingDialogs() {
    return Array.from(document.querySelectorAll(FLOATING_DIALOG)).filter(el => {
        if (!el.isConnected) return false;
        if (el.closest('.data-task-slot, .tool-pane-host, .tool-embedded, .is-embedded')) return false;
        const style = window.getComputedStyle ? getComputedStyle(el) : el.style;
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    });
}

// The macOS rail stays up beside a dialog, darkened like the page under its scrim. Returns that darkness, or null when
// the rail has to go: a dialog reaches over it, or it is not one of ours (the Drive picker) so its box is unknown.
function railDim() {
    if (!document.documentElement.classList.contains('tauri-macos')) return null;
    if (document.body.classList.contains('drive-picker-active') || document.body.classList.contains('picker-open')) return null;
    const dialogs = floatingDialogs();
    if (!dialogs.length) return null;
    const railWidth = parseFloat(document.documentElement.style.getPropertyValue('--native-rail-w')) || 0;
    let dim = 0;
    for (const dialog of dialogs) {
        const card = dialog.querySelector('.theme-modal-card');
        if (!card || card.getBoundingClientRect().left < railWidth) return null;
        const color = getComputedStyle(dialog).backgroundColor.match(/[\d.]+/g)?.map(Number) || [];
        // Stacked scrims darken on top of each other
        const alpha = color.length === 4 ? color[3] : color.length === 3 ? 1 : 0;
        dim = 1 - (1 - dim) * (1 - alpha);
    }
    return Math.round(dim * 100) / 100;
}

function dialogOpen() {
    if (document.body.classList.contains('drive-picker-active') ||
        document.body.classList.contains('picker-open') ||
        // A tool shown as a page in Tools (chord library, scales, circle of fifths) still sets modal-open when its
        // modal opens, which is not a floating dialog: the bar stays
        (document.body.classList.contains('modal-open') && !document.querySelector('.tool-embedded, .is-embedded, .data-task-slot'))) {
        return true;
    }
    return floatingDialogs().length > 0;
}

// Whether the library layout (rail room, search room) applies. It does not wait for the boot screen, so the page is
// already laid out in its final place under the splash and nothing moves when the splash goes.
function layoutWanted() {
    return document.body.classList.contains('library-view-active') &&
           !dialogOpen();
}

// The boot screen in index.html covers the whole window: the native rail and search field are native views above the
// page, so they wait until it is gone
function bootScreenUp() {
    const splash = document.getElementById('bootSplash');
    return Boolean(splash && !splash.classList.contains('boot-done'));
}

function updateWanted() {
    const inLibrary = !bootScreenUp() && document.body.classList.contains('library-view-active');
    const open = inLibrary && dialogOpen();
    const dim = open ? railDim() : null;
    wantVisible = inLibrary && (!open || dim !== null);
    wantDim = dim;
}

// Resolves once the native chrome has said what room it takes (or that there is none), so the boot screen can wait
// for it and the first frame after it is the final layout. Gives up after a moment: the page works without it.
export function nativeChromeReady(timeoutMs = 1500) {
    return new Promise(resolve => {
        const started = Date.now();
        const check = () => {
            if (state === 'on' || state === 'unsupported' || initNativeTabBar.done !== true || Date.now() - started > timeoutMs) resolve();
            else setTimeout(check, 25);
        };
        check();
    });
}

async function start() {
    state = 'starting';
    try {
        const channel = new (tauri().core.Channel)();
        channel.onmessage = onEvent;
        const index = Math.max(0, TABS.findIndex(t => t.key === activeKey));
        const result = await invoke('configure', { items: TABS, selected: index, minMajor: MIN_APPLE_MAJOR, onEvent: channel });
        state = result?.supported ? 'on' : 'unsupported';
        verticalMode = Boolean(result?.vertical);
        document.documentElement.classList.toggle('native-vertical', verticalMode);
    } catch (err) {
        console.warn('Native navigation unavailable:', err);
        state = 'unsupported';
    }
    if (state === 'on') {
        shown = null;
        lastStyle = '';
        syncAppearance();
        applyVisibility();
        syncSearch();
        invoke('select', { index: TABS.findIndex(t => t.key === activeKey) }).catch(() => {});
    }
}

function refresh() {
    updateWanted();
    if (state === 'idle') start().then(refresh);
    else refreshAll();
}

// Call once. Cheap off Apple platforms: it returns before observing anything.
export function initNativeTabBar() {
    const isNativeApple = (document.documentElement.classList.contains('tauri-ios') ||
                           document.documentElement.classList.contains('tauri-macos') ||
                           (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) && Boolean(tauri()?.core?.Channel))) &&
                          Boolean(tauri()?.core?.Channel);
    if (!isNativeApple || initNativeTabBar.done) return;
    initNativeTabBar.done = true;
    // The bar belongs to the library: the reader and wide layouts hide it
    new MutationObserver(refresh).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    // Dialogs are added to and removed from the body itself
    new MutationObserver(refresh).observe(document.body, { childList: true });
    window.addEventListener('majestictab:boot-done', refresh);
    // The page re-renders its search field or shows/hides floating dialogs, so refresh (once per frame)
    let frame = 0;
    new MutationObserver(() => {
        if (frame || state !== 'on' || !document.body.classList.contains('library-view-active')) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            refresh();
        });
    }).observe(document.body, { childList: true, subtree: true });
    // A pane's field follows the page's own as it scrolls or as the window resizes
    let scrollFrame = 0;
    document.addEventListener('scroll', () => {
        if (scrollFrame || state !== 'on' || !document.body.classList.contains('native-search-pane')) return;
        scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; syncSearch(); });
    }, { capture: true, passive: true });
    window.addEventListener('resize', () => {
        if (state === 'on') refresh(); // a narrower window can bring a dialog over the rail
    }, { passive: true });
    // A theme change sets data-theme (and classes) on the root or body
    const themeChanged = new MutationObserver(syncAppearance);
    themeChanged.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    themeChanged.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] });
    refresh();
}

// Mirror the current destination ('library', 'setlists', 'tools', 'settings', or null for none)
export function setNativeTabActive(key) {
    activeKey = TABS.some(t => t.key === key) ? key : null;
    if (state !== 'on') return;
    invoke('select', { index: TABS.findIndex(t => t.key === activeKey) }).catch(() => {});
    syncSearch();
}

export const syncNativeSearch = syncSearch;

// The "/" shortcut: the web field is hidden while the native one is up, so the key focuses the native field instead.
// Returns true when it did (macOS only; the iOS bar has no keyboard shortcut path).
export function focusNativeSearch() {
    if (state !== 'on' || !document.body.classList.contains('native-search') || document.body.classList.contains('native-search-pane')) return false;
    if (isIOSDevice()) return false;
    invoke('focus_search').catch(() => {});
    return true;
}
