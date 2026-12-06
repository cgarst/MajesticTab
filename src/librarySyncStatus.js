// Sync status in the library. It replaces the sync toasts; nothing is drawn at the top of the screen while all is well.
//
// States: syncing ("Syncing", "12 of 40") and synced, which stays and counts up ("Synced just now", "Synced 3 min ago",
// with "3 changes" as a link when the last sync changed something), are a line at the end of the Artists | Tunings row.
// Paused or failed needs the person: a row above the library says what to do. Nothing shows while auto sync is off or
// before the first sync on this device.

const TICK_MS = 30000;

let hooks = { openSync: () => {}, openHistory: () => {}, isEnabled: () => true, lastSyncedAt: () => 0, ago: () => '' };
let model = { mode: 'idle' };   // see render()
let syncedHere = 0;             // when a sync finished while this page was open; the stored time (Settings shows it too) is the other source
let changes = 0;                // what the last sync changed; set by its report, which may land just before or after the state change
let tickTimer = 0;

export function initLibrarySyncStatus(h) {
    hooks = { ...hooks, ...h };
    settle();
    render();
}

/** What the person has to do for each paused reason. Reasons not listed (offline, needs-setup) show nothing. */
function problemFor(auto) {
    if (auto.status === 'error') return { title: 'Could not sync', sub: auto.detail || '', action: 'Open Sync' };
    if (auto.status !== 'paused') return null;
    switch (auto.reason) {
        case 'needs-auth': return { title: 'Sign in to resume sync', sub: '', action: 'Sign in' };
        case 'needs-permission': return { title: 'Allow folder access to resume sync', sub: '', action: 'Allow' };
        case 'needs-review': return { title: 'Review changes to resume sync', sub: auto.detail || '', action: 'Review' };
        case 'needs-upgrade': return { title: 'The sync location needs an upgrade', sub: '', action: 'Open Sync' };
        case 'store-too-new': return { title: 'Update MajesticTab to keep syncing', sub: '', action: null };
        default: return null;
    }
}

function changeCount(report) {
    const c = report?.counts || {};
    const r = report?.records || {};
    return (c.sent || 0) + (c.received || 0) + (c.merged || 0) + (c.removedHere || 0) + (c.removedThere || 0) + (c.conflicts || 0) + (c.failed || 0)
        + (r.pulled || 0) + (r.pushed || 0) + (r.removedHere || 0) + (r.removedThere || 0);
}

/** The problem row, created once as the first child of the library page. Null while the page does not exist yet. */
function ensureRow() {
    const page = document.getElementById('libraryPage');
    if (!page) return null;
    let el = page.querySelector(':scope > #librarySyncStatus');
    if (!el) {
        el = document.createElement('div');
        el.id = 'librarySyncStatus';
        el.className = 'library-sync-status';
        el.setAttribute('role', 'status');
        el.hidden = true;
        el.innerHTML = `<div class="lss-row"><div class="lss-row-text"><span class="lss-row-title"></span><span class="lss-row-sub"></span></div><button type="button" class="lss-row-action"></button></div>`;
        el.querySelector('.lss-row-action').addEventListener('click', () => hooks.openSync());
        page.prepend(el);
    }
    if (!page.dataset.syncLineBound) {
        // The line is redrawn with the library content, so its button is handled here
        page.dataset.syncLineBound = '1';
        page.addEventListener('click', (e) => { if (e.target.closest('.lss-link')) hooks.openHistory(); });
    }
    return el;
}

/** The quiet states as a line. The library puts it at the end of the Artists | Tunings row, and in the empty library's welcome. */
export function librarySyncLineHtml() {
    const shown = model.mode === 'syncing' || model.mode === 'synced';
    // Progress changes with every file: announce the settled state only
    return `<div class="lss-line" role="status" aria-live="${model.mode === 'syncing' ? 'off' : 'polite'}" data-mode="${model.mode}"${shown ? '' : ' hidden'}>`
        + `<span class="lss-main"><span class="mt-loader lss-loader" aria-hidden="true"><i></i><i></i><i></i></span><span class="lss-text">${shown ? model.text : ''}</span></span>`
        + `<span class="lss-count"${model.count ? '' : ' hidden'}>${model.count || ''}</span>`
        + `<button type="button" class="lss-link"${model.changes ? '' : ' hidden'}>${model.changes || ''}</button></div>`;
}

function syncedAt() {
    return Math.max(hooks.lastSyncedAt() || 0, syncedHere);
}

function syncedText() {
    const rel = hooks.ago(syncedAt());
    return rel === 'just now' ? 'Synced just now' : `Synced ${rel}`;
}

/** Model for "not syncing, no problem": the time since the last sync, or nothing. */
function settle() {
    model = syncedAt() && hooks.isEnabled()
        ? { mode: 'synced', text: syncedText(), changes: changes ? `${changes} ${changes === 1 ? 'change' : 'changes'}` : '' }
        : { mode: 'idle' };
}

function render() {
    const el = ensureRow();
    if (!el) return;
    const m = model;
    el.hidden = !m.problem;
    if (m.problem) {
        el.querySelector('.lss-row-title').textContent = m.problem.title;
        el.querySelector('.lss-row-sub').textContent = m.problem.sub;
        el.querySelector('.lss-row-sub').hidden = !m.problem.sub;
        const act = el.querySelector('.lss-row-action');
        act.hidden = !m.problem.action;
        act.textContent = m.problem.action || '';
    }
    const shown = m.mode === 'syncing' || m.mode === 'synced';
    document.querySelectorAll('#libraryPage .lss-line').forEach((line) => {
        const modeChanged = line.dataset.mode !== m.mode;
        line.setAttribute('aria-live', m.mode === 'syncing' ? 'off' : 'polite');
        line.dataset.mode = m.mode;
        line.hidden = !shown;
        line.querySelector('.lss-text').textContent = shown ? m.text : '';
        const count = line.querySelector('.lss-count');
        count.hidden = !m.count;
        count.textContent = m.count || '';
        const link = line.querySelector('.lss-link');
        link.hidden = !m.changes;
        link.textContent = m.changes || '';
        // Fade between states, not on every progress count
        if (modeChanged) {
            line.classList.remove('is-swapping');
            void line.offsetWidth;
            line.classList.add('is-swapping');
        }
    });
}

/** Keeps "3 min ago" current while the line is showing. */
function ensureTick() {
    if (tickTimer || typeof setInterval === 'undefined') return;
    tickTimer = setInterval(() => {
        if (model.mode !== 'synced' && model.mode !== 'idle') return;
        settle();
        render();
    }, TICK_MS);
}

let wasSyncing = false;

/** Called on every auto-sync state change. */
export function updateLibrarySyncStatus(auto) {
    if (!auto) return;
    ensureTick();
    if (auto.status === 'syncing') {
        wasSyncing = true;
        changes = 0;
        const p = auto.progress;
        const count = p?.total > 0 ? `${Math.min(p.total, Math.max(1, p.current))} of ${p.total}` : '';
        model = { mode: 'syncing', text: 'Syncing', count };
        render();
        return;
    }
    const problem = problemFor(auto);
    if (problem) {
        wasSyncing = false;
        model = { mode: 'problem', problem };
        render();
        return;
    }
    if (wasSyncing && auto.status === 'idle') {
        wasSyncing = false;
        syncedHere = Date.now();
    } else {
        wasSyncing = false;
    }
    settle();
    render();
}

/** Auto sync wrote its report: what it changed is shown with the time, with a way to read it. */
export function noteSyncReport(report) {
    changes = changeCount(report);
    if (model.mode === 'synced') { settle(); render(); }
}
