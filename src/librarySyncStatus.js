// Sync status in the library: one quiet line above the search bar, and a row for a problem that needs the person.
// It replaces the sync toasts. Progress shows here and in Settings; nothing is drawn at the top of the screen.
//
// States: syncing ("Syncing · 12 of 40"); synced, which stays and counts up ("Synced just now", "Synced 3 min ago",
// with "· 3 changes" and a View link when the last sync changed something); paused or failed (the line says so, a row
// below says what to do). Nothing shows while auto sync is off or before the first sync on this device. The line is a
// sibling of the library content, so view changes do not wipe it.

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
    if (auto.status === 'error') return { line: 'Sync failed', title: 'Could not sync', sub: auto.detail || '', action: 'Open Sync' };
    if (auto.status !== 'paused') return null;
    switch (auto.reason) {
        case 'needs-auth': return { line: 'Sync paused', title: 'Sign in to resume sync', sub: '', action: 'Sign in' };
        case 'needs-permission': return { line: 'Sync paused', title: 'Allow folder access to resume sync', sub: '', action: 'Allow' };
        case 'needs-review': return { line: 'Sync paused', title: 'Review changes to resume sync', sub: auto.detail || '', action: 'Review' };
        case 'needs-upgrade': return { line: 'Sync paused', title: 'The sync location needs an upgrade', sub: '', action: 'Open Sync' };
        case 'store-too-new': return { line: 'Sync paused', title: 'Update MajesticTab to keep syncing', sub: '', action: null };
        default: return null;
    }
}

function changeCount(report) {
    const c = report?.counts || {};
    const r = report?.records || {};
    return (c.sent || 0) + (c.received || 0) + (c.merged || 0) + (c.removedHere || 0) + (c.removedThere || 0) + (c.conflicts || 0) + (c.failed || 0)
        + (r.pulled || 0) + (r.pushed || 0) + (r.removedHere || 0) + (r.removedThere || 0);
}

/** The element, created once as the first child of the library page. Null while the page does not exist yet. */
function ensureEl() {
    const page = document.getElementById('libraryPage');
    if (!page) return null;
    let el = page.querySelector(':scope > #librarySyncStatus');
    if (!el) {
        el = document.createElement('div');
        el.id = 'librarySyncStatus';
        el.className = 'library-sync-status';
        el.setAttribute('role', 'status');
        el.hidden = true;
        el.innerHTML = `<div class="lss-line"><span class="mt-loader lss-loader" aria-hidden="true"><i></i><i></i><i></i></span><span class="lss-text"></span><button type="button" class="lss-link" hidden></button></div>
            <div class="lss-row" hidden><div class="lss-row-text"><span class="lss-row-title"></span><span class="lss-row-sub"></span></div><button type="button" class="lss-row-action"></button></div>`;
        el.querySelector('.lss-link').addEventListener('click', () => hooks.openHistory());
        el.querySelector('.lss-row-action').addEventListener('click', () => hooks.openSync());
        page.prepend(el);
    }
    return el;
}

function syncedAt() {
    return Math.max(hooks.lastSyncedAt() || 0, syncedHere);
}

function syncedText() {
    const rel = hooks.ago(syncedAt());
    const ago = rel === 'just now' ? 'Synced just now' : `Synced ${rel}`;
    return changes ? `${ago} · ${changes} ${changes === 1 ? 'change' : 'changes'}` : ago;
}

/** Model for "not syncing, no problem": the time since the last sync, or nothing. */
function settle() {
    model = syncedAt() && hooks.isEnabled()
        ? { mode: 'synced', text: syncedText(), link: changes ? 'View' : '' }
        : { mode: 'idle' };
}

function render() {
    const el = ensureEl();
    if (!el) return;
    const text = el.querySelector('.lss-text');
    const link = el.querySelector('.lss-link');
    const row = el.querySelector('.lss-row');
    const m = model;
    el.hidden = m.mode === 'idle';
    el.dataset.mode = m.mode;
    // Progress changes with every file: announce the settled states only
    el.setAttribute('aria-live', m.mode === 'syncing' ? 'off' : 'polite');
    link.hidden = true;
    row.hidden = true;
    if (m.mode === 'idle') { text.textContent = ''; return; }
    text.textContent = m.text;
    if (m.link) { link.textContent = m.link; link.hidden = false; }
    if (m.problem) {
        row.querySelector('.lss-row-title').textContent = m.problem.title;
        row.querySelector('.lss-row-sub').textContent = m.problem.sub;
        row.querySelector('.lss-row-sub').hidden = !m.problem.sub;
        const act = row.querySelector('.lss-row-action');
        act.hidden = !m.problem.action;
        act.textContent = m.problem.action || '';
        row.hidden = false;
    }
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
        const count = p?.total > 0 ? ` · ${Math.min(p.total, Math.max(1, p.current))} of ${p.total}` : '';
        model = { mode: 'syncing', text: `Syncing${count}` };
        render();
        return;
    }
    const problem = problemFor(auto);
    if (problem) {
        wasSyncing = false;
        model = { mode: 'problem', text: problem.line, problem };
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

/** The library page rebuilt its content: put the line back in place. */
export function mountLibrarySyncStatus() {
    render();
}
