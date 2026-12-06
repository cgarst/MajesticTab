// Sync status in the library: one quiet line above the search bar, and a row for a problem that needs the person.
// It replaces the sync toasts. The 3px bar across the top of the screen (syncUi.js) stays as the "working" signal.
//
// States: syncing ("Syncing · 12 of 40"), done with changes ("Synced · 3 changes" and a View link, kept until the
// next sync), done with none ("Synced just now", gone after a few seconds), paused or failed (the line says so, a row
// below says what to do), idle (nothing). The line is a sibling of the library content, so view changes do not wipe it.

const DONE_FADE_MS = 4000;

let hooks = { openSync: () => {}, openHistory: () => {} };
let model = { mode: 'idle' };   // see render()
let wasSyncing = false;
let fadeTimer = 0;

export function initLibrarySyncStatus({ openSync, openHistory }) {
    hooks = { openSync, openHistory };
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

function clearFade() {
    if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = 0; }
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
        el.innerHTML = `<div class="lss-line"><span class="lss-dot" aria-hidden="true"></span><span class="lss-text"></span><button type="button" class="lss-link" hidden></button></div>
            <div class="lss-row" hidden><div class="lss-row-text"><span class="lss-row-title"></span><span class="lss-row-sub"></span></div><button type="button" class="lss-row-action"></button></div>`;
        el.querySelector('.lss-link').addEventListener('click', () => hooks.openHistory());
        el.querySelector('.lss-row-action').addEventListener('click', () => hooks.openSync());
        page.prepend(el);
    }
    return el;
}

function render() {
    const el = ensureEl();
    if (!el) return;
    const line = el.querySelector('.lss-line');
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
    line.hidden = false;
}

/** Called on every auto-sync state change. */
export function updateLibrarySyncStatus(auto) {
    if (!auto) return;
    if (auto.status === 'syncing') {
        clearFade();
        wasSyncing = true;
        const p = auto.progress;
        const count = p?.total > 0 ? ` · ${Math.min(p.total, Math.max(1, p.current))} of ${p.total}` : '';
        model = { mode: 'syncing', text: `Syncing${count}` };
        render();
        return;
    }
    const problem = problemFor(auto);
    if (problem) {
        clearFade();
        wasSyncing = false;
        model = { mode: 'problem', text: problem.line, problem };
        render();
        return;
    }
    if (wasSyncing && auto.status === 'idle') {
        // Finished. A report with changes (noteSyncReport) turns this into the kept line.
        wasSyncing = false;
        model = { mode: 'done', text: 'Synced just now' };
        render();
        clearFade();
        fadeTimer = setTimeout(() => {
            fadeTimer = 0;
            if (model.mode === 'done') { model = { mode: 'idle' }; render(); }
        }, DONE_FADE_MS);
        return;
    }
    if (model.mode === 'syncing' || model.mode === 'problem') {
        wasSyncing = false;
        model = { mode: 'idle' };
        render();
    }
}

/** Auto sync wrote a report. When it changed something, the line stays with a way to read it. */
export function noteSyncReport(report) {
    const n = changeCount(report);
    if (!n || model.mode === 'syncing' || model.mode === 'problem') return;
    clearFade();
    model = { mode: 'changed', text: `Synced · ${n} ${n === 1 ? 'change' : 'changes'}`, link: 'View' };
    render();
}

/** The library page rebuilt its content: put the line back in place. */
export function mountLibrarySyncStatus() {
    render();
}
