// Sync in the library: one button at the end of the Artists | Tunings row (and in the empty library's welcome) that shows
// the state of sync, and a panel that says what happened and starts a sync. Nothing here leads to Settings except the
// panel's "Sync settings". The button is hidden until a sync location is set up.
//
// The button: arrows at rest, turning with the count while syncing, a check for a moment when done, a crossed cloud when
// offline, and a warning with a word ("Sign in", "Review") when sync needs the person. The panel is a popover under the
// button, and a bottom sheet on a phone.
import { summarizeCounts } from './syncReport.js';
import { treeSummary } from './syncTreeView.js';

const TICK_MS = 30000;
const DONE_MS = 2000;
const CLOSE_MS = 160;
const RECENT_SHOWN = 3;
const SHEET_QUERY = '(max-width: 576px)';

const PLACE = { 'google-drive': 'Google Drive', icloud: 'iCloud Drive', s3: 'S3 bucket', webdav: 'WebDAV server', folder: 'Backup folder' };
const WHERE = { 'google-drive': 'Google Drive', icloud: 'iCloud Drive', s3: 'your S3 bucket', webdav: 'your WebDAV server', folder: 'your backup folder' };

/** What the person has to do for each paused reason: the button's word, the panel's title and its main action. */
const NEEDS = {
    'needs-auth': { word: 'Sign in', title: 'Sign in to resume sync' },
    'needs-permission': { word: 'Allow', title: 'Allow folder access to resume sync', action: 'Allow access' },
    'needs-review': { word: 'Review', title: 'Review changes to resume sync', action: 'Review changes' },
    'needs-upgrade': { word: 'Upgrade', title: 'The sync location needs an upgrade' },
    'store-too-new': { word: 'Update', title: 'Update MajesticTab to keep syncing', action: null },
    'needs-folder': { word: 'Fix', title: 'Choose the sync folder again', action: 'Choose folder' },
    'needs-icloud': { word: 'Fix', title: 'iCloud Drive is not available', action: 'Check iCloud' },
    'needs-s3': { word: 'Fix', title: 'Check the bucket settings', action: 'Bucket settings' },
    'needs-webdav': { word: 'Fix', title: 'Check the server settings', action: 'Server settings' },
};

/**
 * The button and the panel's head for a sync state. Pure, so it runs under node.
 * mode: 'syncing' | 'attention' | 'offline' | 'done' | 'rest'. `action` is the panel's main button, or null for none.
 */
export function syncView(auto, { online = true, justDone = false, syncedText = '' } = {}) {
    if (auto?.status === 'syncing') {
        const p = auto.progress;
        const count = p?.total > 0 ? `${Math.min(p.total, Math.max(1, p.current))} of ${p.total}` : '';
        return { mode: 'syncing', icon: 'bi-arrow-repeat', word: count, title: count ? `Syncing ${count}` : 'Syncing', detail: '', action: 'Syncing', act: null };
    }
    if (auto?.status === 'error') {
        return { mode: 'attention', icon: 'bi-exclamation-triangle', word: 'Retry', title: 'Could not sync', detail: auto.detail || '', action: 'Try again', act: 'now' };
    }
    const need = auto?.status === 'paused' ? NEEDS[auto.reason] : null;
    if (need) {
        const action = need.action === undefined ? need.word : need.action;
        const detail = auto.reason === 'needs-review' ? auto.detail || '' : '';
        return { mode: 'attention', icon: 'bi-exclamation-triangle', word: need.word, title: need.title, detail, action, act: action ? 'fix' : null };
    }
    if (!online || (auto?.status === 'paused' && auto.reason === 'offline')) {
        return { mode: 'offline', icon: 'bi-cloud-slash', word: '', title: 'Offline', detail: syncedText, action: 'Sync now', act: online ? 'now' : null };
    }
    return { mode: justDone ? 'done' : 'rest', icon: justDone ? 'bi-check-lg' : 'bi-arrow-repeat', word: '', title: syncedText || 'Not synced yet', detail: '', action: 'Sync now', act: 'now' };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let hooks = {
    target: () => null, state: () => ({ status: 'idle' }), lastSyncedAt: () => 0, ago: () => '', history: () => [],
    syncNow: () => {}, fix: () => {}, openReport: () => {}, openHistory: () => {}, openSettings: () => {},
};
let auto = { status: 'idle' };
let wasSyncing = false;
let finished = { target: null, at: 0 };   // a sync that finished while this page was open, before its time is stored
let doneTimer = 0;
let tickTimer = 0;
let panel = null;

const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

function syncedText() {
    const target = hooks.target();
    const at = Math.max(hooks.lastSyncedAt() || 0, finished.target === target ? finished.at : 0);
    if (!at) return '';
    const rel = hooks.ago(at);
    return rel === 'just now' ? 'Synced just now' : `Synced ${rel}`;
}

const view = () => syncView(auto, { online: online(), justDone: Boolean(doneTimer), syncedText: syncedText() });

function buttonInner(v) {
    return `<i class="${v.icon} lss-icon" aria-hidden="true"></i>`
        + (v.word ? `<span class="lss-word">${esc(v.word)}</span>` : '')
        + (v.mode === 'syncing' && !v.word ? '<span class="lss-word lss-still">Syncing</span>' : '');
}

const buttonLabel = (v) => `Sync: ${v.title}`;

/** The button, as the library draws it into its own markup. */
export function librarySyncButtonHtml() {
    const v = view();
    return `<button type="button" class="lss-btn" data-mode="${v.mode}" aria-haspopup="dialog" aria-expanded="${panel ? 'true' : 'false'}"`
        + ` aria-label="${esc(buttonLabel(v))}" title="${esc(v.title)}"${hooks.target() ? '' : ' hidden'}>${buttonInner(v)}</button>`;
}

/** Redraws every button on screen and the open panel. */
export function renderLibrarySync() {
    if (typeof document === 'undefined') return;
    const v = view();
    const shown = Boolean(hooks.target());
    document.querySelectorAll('#libraryPage .lss-btn').forEach((btn) => {
        btn.hidden = !shown;
        btn.setAttribute('aria-expanded', String(Boolean(panel)));
        btn.setAttribute('aria-label', buttonLabel(v));
        btn.title = v.title;
        const html = buttonInner(v);
        // Only on a change, so the turning arrows do not start over with every progress count
        if (btn.dataset.mode !== v.mode) { btn.dataset.mode = v.mode; btn.innerHTML = html; return; }
        const word = btn.querySelector('.lss-word');
        if (v.word && word && !word.classList.contains('lss-still')) word.textContent = v.word;
        else if (btn.innerHTML !== html) btn.innerHTML = html;
    });
    if (!shown) closePanel();
    else paintPanel(v);
}

// --- panel ---

function summaryOf(report, where) {
    return (report.tree ? treeSummary(report.counts || {}, where) : summarizeCounts(report.counts || {}, where)) || 'Nothing changed';
}

function recentHtml() {
    const target = hooks.target();
    const list = hooks.history().slice(0, RECENT_SHOWN);
    if (!list.length) return '';
    return `<ul class="lss-recent" aria-label="Recent syncs">${list.map((r, i) => `<li><button type="button" class="lss-recent-row" data-lss="report" data-index="${i}">`
        + `<span class="lss-recent-what">${esc(summaryOf(r, WHERE[target] || 'the cloud'))}</span><span class="lss-recent-when">${esc(hooks.ago(Date.parse(r.at) || r.at))}</span></button></li>`).join('')}</ul>`;
}

function paintPanel(v = view()) {
    if (!panel) return;
    const body = panel.querySelector('.lss-panel-body');
    const place = PLACE[hooks.target()] || '';
    const html = `
        <h2 class="lss-title" id="lssTitle">${esc(v.title)}</h2>
        <p class="lss-sub">${esc([place, v.detail].filter(Boolean).join(' · '))}</p>
        ${recentHtml()}
        ${v.action ? `<button type="button" class="btn btn-theme-primary lss-main-action" data-lss="${v.act || ''}"${v.act ? '' : ' disabled'}>${esc(v.action)}</button>` : ''}
        <div class="lss-links">
            ${hooks.history().length ? '<button type="button" class="lss-link" data-lss="history">All recent syncs</button>' : ''}
            <button type="button" class="lss-link" data-lss="settings">Sync settings</button>
        </div>`;
    if (body.dataset.html === html) return;
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.lss : null;
    body.dataset.html = html;
    body.innerHTML = html;
    if (focused !== null) (body.querySelector(`[data-lss="${focused}"]:not(:disabled)`) || panel.querySelector('.lss-panel')).focus({ preventScroll: true });
}

/** Under the button's right edge, kept inside the window. A phone's sheet is placed by CSS alone. */
function placePanel(btn) {
    const card = panel?.querySelector('.lss-panel');
    if (!card) return;
    if (window.matchMedia(SHEET_QUERY).matches) { card.style.top = ''; card.style.left = ''; return; }
    const r = btn.getBoundingClientRect();
    const width = card.offsetWidth;
    card.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, r.right - width))}px`;
    card.style.top = `${Math.max(8, Math.min(window.innerHeight - card.offsetHeight - 8, r.bottom + 6))}px`;
}

function onKey(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closePanel();
}

const onResize = () => closePanel();

function closePanel({ refocus = true } = {}) {
    if (!panel) return;
    const el = panel;
    panel = null;
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    el.classList.add('is-closing');
    setTimeout(() => el.remove(), CLOSE_MS);
    document.querySelectorAll('#libraryPage .lss-btn').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    if (refocus) document.querySelector('#libraryPage .lss-btn')?.focus({ preventScroll: true });
}

function openPanel(btn) {
    closePanel({ refocus: false });
    // A theme-modal backdrop, so Escape, controllers and the native tab bar treat it as the dialog it is
    panel = document.createElement('div');
    panel.id = 'librarySyncPanel';
    panel.className = 'theme-modal-backdrop lss-layer';
    panel.innerHTML = '<div class="theme-modal-card lss-panel" role="dialog" aria-modal="true" aria-labelledby="lssTitle" tabindex="-1"><div class="lss-panel-body"></div></div>';
    document.body.appendChild(panel);
    panel.style.display = 'flex';
    panel.addEventListener('click', (e) => {
        if (e.target === panel) return closePanel();
        const el = e.target.closest('[data-lss]');
        const act = el?.dataset.lss;
        if (!act) return;
        if (act === 'now') return void hooks.syncNow();
        closePanel({ refocus: false });
        if (act === 'fix') hooks.fix(auto.reason);
        else if (act === 'report') hooks.openReport(Number(el.dataset.index));
        else if (act === 'history') hooks.openHistory();
        else if (act === 'settings') hooks.openSettings();
    });
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    paintPanel();
    placePanel(btn);
    btn.setAttribute('aria-expanded', 'true');
    panel.querySelector('.lss-panel').focus({ preventScroll: true });
}

// --- state ---

export function initLibrarySyncStatus(h) {
    hooks = { ...hooks, ...h };
    auto = hooks.state() || auto;
    // The library redraws its content, so the button is handled from the document
    document.addEventListener('click', (e) => {
        const btn = e.target.closest?.('#libraryPage .lss-btn');
        if (btn) openPanel(btn);
    });
    window.addEventListener('online', renderLibrarySync);
    window.addEventListener('offline', renderLibrarySync);
    if (!tickTimer) tickTimer = setInterval(renderLibrarySync, TICK_MS);   // keeps "3 min ago" current
    renderLibrarySync();
}

/** Called on every auto-sync state change. */
export function updateLibrarySyncStatus(next) {
    if (!next) return;
    auto = next;
    if (next.status === 'syncing') {
        wasSyncing = true;
        clearTimeout(doneTimer);
        doneTimer = 0;
    } else {
        if (wasSyncing && next.status === 'idle') {
            finished = { target: hooks.target(), at: Date.now() };
            clearTimeout(doneTimer);
            doneTimer = setTimeout(() => { doneTimer = 0; renderLibrarySync(); }, DONE_MS);
        }
        wasSyncing = false;
    }
    renderLibrarySync();
}
