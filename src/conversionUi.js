// conversionUi.js
// Settings, Data management, "Convert this library", and the startup prompt (conversionPrompt.js): the screen of the in-app conversion of the old library (plan stage 6).
// It opens in place under its row like the other data tasks. The rules of the work are in storage/libraryConversion.js (tested in node); this file is the steps the person sees:
//   1. Backup    optional (decided 2026-11-28): a full backup of the current library in the old flag-off format, written to a file the person picks and read back and checked.
//   2. Look      the live library is read (conversionLiveSource.js, read only) and a dry run shows counts, folder names that clash, what is not carried, and what stays as it is.
//   3. Convert   from the live library; progress and Cancel; stops at the first failure; Continue reads the library again and skips what is there.
//   4. Done      counts and what was parked, with "Undo conversion" (two steps) that removes only what the conversion made.
// The old library and the cloud copy are never changed: the old stores are only read (createMtBackup readOnly, the live reader), and no cloud write is started (auto sync is held, the manual sync screen is paused).
// A device whose sync location holds a library another device converted is offered to download it instead (conversionDownloadUi.js, cloud hand-over step 1).
import { getFolderLibrary } from './folderLibraryPath.js';
import { setConversionBusy } from './conversionBusy.js';

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const seconds = (ms) => (ms >= 90000 ? `${Math.round(ms / 60000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);
const day = (t) => { try { return new Date(t).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };

let running = false;   // a conversion, a snapshot or an undo is in progress: the row cannot close the task under it

// The download of a library another device converted (the cloud hand-over) is its own module: this screen starts no cloud work
const download = () => import('./conversionDownloadUi.js');

const lazy = {
    core: () => import('./storage/libraryConversion.js'),
    backupFile: () => import('./storage/mtbackup.js'),
    sync: () => import('./autoSync.js'),
    live: () => import('./conversionLiveSource.js'),
};

/** Opens the task under its row, or closes it when it is open (and nothing is running). */
export async function toggleConversionTask(slot) {
    const { setTaskOpenState } = await import('./backupRestore.js');
    if (!slot) return;
    if (!slot.hidden) { if (!running) setTaskOpenState(null); return; }
    setTaskOpenState('convert');
    await render(slot, () => { if (!running) setTaskOpenState(null); });
}

/**
 * Draws the conversion into `slot`. `prompt` ({ later, done, download }): the full-screen prompt at startup (conversionPrompt.js) adds Not now and
 * Open your library; `download` ({ marker, remote, location }) offers the library another device converted in place of converting this one.
 */
export async function renderConversion(slot, close, opts) { return render(slot, close, opts); }

async function render(slot, close, { prompt = null } = {}) {
    const box = el('div', 'conv');
    slot.replaceChildren(box);
    const lib = getFolderLibrary();
    if (!lib?.enabled) { say(box, 'info', 'Restart MajesticTab, then open this again. The folder library starts with the app.'); return; }
    const ctx = await lib.conversionContext();
    const core = await lazy.core();
    // What the session holds across screens
    const S = { lib, ctx, core, box, close, prompt, made: null, opened: null, plan: null, snapshot: null, release: null, stop: false };

    const manifest = await core.conversionStatus(ctx.kv);
    if (manifest?.state === 'done') return viewDone(S, manifest);
    if (manifest) return viewUnfinished(S, manifest);
    if (prompt?.download) return (await download()).viewDownload(S, H, prompt.download);
    return viewIntro(S);
}

// ---- small building blocks ----

function say(box, kind, text) {
    const s = el('div', `task-status task-status-${kind}`, text);
    s.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    box.appendChild(s);
    return s;
}
const lead = (text) => el('p', 'conv-lead', text);
function list(rows) {
    const ul = el('ul', 'conv-list');
    for (const r of rows) {
        const li = el('li', 'conv-row');
        if (Array.isArray(r)) { li.append(el('span', 'conv-label', r[0]), el('span', 'conv-value', r[1])); } else li.appendChild(el('span', 'conv-text', r));
        ul.appendChild(li);
    }
    return ul;
}
function notes(lines) { const ul = el('ul', 'conv-notes'); for (const l of lines) ul.appendChild(el('li', '', l)); return ul; }
function button(label, onClick, { primary = false, danger = false, id = '' } = {}) {
    const b = el('button', primary ? 'btn btn-sm btn-theme-primary px-4' : `btn btn-sm btn-theme-outline px-3${danger ? ' btn-theme-danger' : ''}`, label);
    b.type = 'button';
    if (id) b.id = id;
    b.addEventListener('click', onClick);
    return b;
}
const actions = (...buttons) => { const d = el('div', 'conv-actions'); d.append(...buttons.filter(Boolean)); return d; };
function show(S, ...nodes) { S.box.replaceChildren(...nodes.filter(Boolean)); }
function progress(S, { label, detail = '', value = null, onCancel = null }) {
    let node = S.box.querySelector(':scope > .conv-progress');
    if (!node) {
        node = el('div', 'conv-progress');
        node.innerHTML = '<div class="task-progress"><div class="task-progress-text"><span class="task-progress-label"></span><span class="task-progress-detail"></span></div><div class="task-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="task-progress-fill"></div></div></div>';
        const cancel = onCancel ? actions(button('Cancel', () => { S.stop = true; cancel.querySelector('button').disabled = true; node.querySelector('.task-progress-label').textContent = 'Stopping after this file…'; onCancel(); })) : null;
        show(S, node, ...(cancel ? [cancel] : []));
    }
    const track = node.querySelector('.task-progress-track');
    if (!S.stop) node.querySelector('.task-progress-label').textContent = label;
    node.querySelector('.task-progress-detail').textContent = detail;
    const known = typeof value === 'number';
    track.classList.toggle('is-indeterminate', !known);
    track.setAttribute('aria-label', label);
    if (known) track.setAttribute('aria-valuenow', String(Math.round(value))); else track.removeAttribute('aria-valuenow');
    node.querySelector('.task-progress-fill').style.transform = known ? `scaleX(${Math.max(0, Math.min(100, value)) / 100})` : '';
}
async function guard(S, fn) {
    // The conversion writes the new library only; no cloud write may start meanwhile (auto sync is held, the sync screen reads the busy flag), and a sync already running refuses it
    const { isSyncRunning, holdSync } = await lazy.sync();
    if (isSyncRunning()) { say(S.box, 'error', 'A sync is running. Wait for it to finish, then try again.'); return null; }
    running = true; setConversionBusy(true); S.stop = false;
    try { return await holdSync(fn); } finally { running = false; setConversionBusy(false); }
}

// The building blocks the download screens share (conversionDownloadUi.js)
const H = { show, lead, list, notes, button, actions, progress, guard, say0: (kind, text) => say0(kind, text), day, seconds, render: (...a) => render(...a), undo: (S, m) => viewUndoConfirm(S, m), sub: (text) => el('p', 'conv-sub', text), more: (text) => el('p', 'conv-more', text) };

// ---- 1. intro and snapshot ----

async function viewIntro(S) {
    let songs = null;
    try { songs = (await (await import('./libraryStore.js')).getAllSongs()).length; } catch { songs = null; }
    // A backup file first is offered, not required (decided 2026-11-28): the current library stays untouched until the person removes it
    const root = S.ctx.store?.libraryPlace?.kind === 'folder' ? S.ctx.store.libraryPlace.root : null;
    show(S,
        lead('MajesticTab now keeps your library as folders of files on this device. Your current library is copied into it once.'),
        list([...(songs === null ? [] : [['Songs in your current library', String(songs)]]), ...(root ? [['New library', root]] : []), ['Takes', 'A few minutes for a large library']]),
        notes(['Your current library is not changed or removed. You can remove it later in Settings to free the space.', 'Your cloud copy of the old library is not changed.', 'You can undo the conversion.']),
        actions(button('Continue', () => viewPlan(S), { primary: true, id: 'convContinueBtn' }),
            button('Save a backup first', () => startSnapshot(S), { id: 'convSnapshotBtn' }),
            S.prompt ? button('Not now', () => S.prompt.later(), { id: 'convLaterBtn' }) : null));
}

async function startSnapshot(S) {
    // The save dialog needs the click that started this, so the file is chosen before the long packaging step
    let handle = null;
    const name = `MajesticTab-snapshot-${new Date().toISOString().slice(0, 10)}.mtbackup`;
    if (typeof window.showSaveFilePicker === 'function') {
        try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'MajesticTab backup', accept: { 'application/zip': ['.mtbackup'] } }] }); } catch (err) { if (err?.name === 'AbortError') return; handle = null; }
    }
    const out = await guard(S, async () => {
        const t0 = Date.now();
        progress(S, { label: 'Packaging your library…' });
        const { createMtBackup } = await import('./mtbackup.js');
        const made = await createMtBackup({
            includeTree: false, spoolPacks: true, readOnly: true,
            onProgress: ({ phase, current, total, name: n }) => {
                if (phase === 'songs' && total > 0) progress(S, { label: 'Packaging your library…', detail: `${current} of ${total}${n ? ` · ${n}` : ''}`, value: (current / total) * 70 });
                else if (phase === 'cloud' && total > 0) progress(S, { label: 'Fetching songs kept in the cloud…', detail: `${current} of ${total}`, value: 70 + (current / total) * 10 });
                else if (phase === 'writing') progress(S, { label: 'Putting the backup file together…', value: 80 });
            },
        });
        S.made = made;
        S.release = () => made.release?.();
        let source = made.blob, saved = 'download';
        if (handle) {
            const w = await handle.createWritable();
            let n = 0;
            const counter = new TransformStream({ transform(chunk, c) { n += chunk.byteLength; progress(S, { label: 'Saving the backup file…', detail: `${size(n)} of ${size(made.blob.size)}`, value: 80 + (n / made.blob.size) * 15 }); c.enqueue(chunk); } });
            await made.blob.stream().pipeThrough(counter).pipeTo(w);
            source = await handle.getFile();     // the file as it is on disk, read back for the check
            saved = 'file';
        } else {
            const a = el('a'); a.href = URL.createObjectURL(made.blob); a.download = name; a.style.display = 'none'; document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 60000);
            saved = 'download';
        }
        progress(S, { label: 'Checking the backup file…', value: 96 });
        const { blobSource, verifyBackupArchive, openBackup } = await lazy.backupFile();
        const check = await verifyBackupArchive(blobSource(source), { songs: made.summary.songs, packs: made.summary.packs, soundFonts: made.summary.soundFonts, size: made.blob.size });
        if (!check.ok) return { error: `The backup file did not pass its check. Nothing was converted. ${check.problems.slice(0, 3).join(' ')}` };
        if (saved === 'file') { await made.release?.(); S.release = null; }   // the saved file was read back and checked; the temporary copy is freed
        const snapHeader = (await openBackup(blobSource(source))).header;
        if (saved === 'download') setTimeout(() => made.release?.(), 30 * 60 * 1000);   // the browser may still be reading the download
        S.release = null;
        const core = await lazy.core();
        S.snapshot = { verified: true, verifiedAt: Date.now(), key: core.snapshotKey(snapHeader), name: saved === 'file' ? handle.name : name, size: made.blob.size, saved, songs: made.summary.songs, packs: made.summary.packs, seconds: Date.now() - t0, skipped: made.skipped };
        return { ok: true };
    }).catch((err) => ({ error: `The backup file could not be made. Nothing was converted. ${err.message}` }));
    if (!out) return viewIntro(S);
    if (out.error) { S.release?.(); S.release = null; show(S, say0('error', out.error), actions(button('Back', () => viewIntro(S), { primary: true }))); return; }
    return viewPlan(S);
}
const say0 = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };

// ---- 2. the dry run ----

async function viewPlan(S) {
    const out = await guard(S, async () => {
        S.rule = S.rule || { packRule: 'signals', ambiguous: 'loose' };
        await readLive(S);
        const { plan } = await S.core.planConversion(S.opened, { deviceId: S.ctx.deviceId, ...S.rule });
        S.plan = plan;
        S.unreadable = [];
        S.existing = S.core.userFileCount(await S.ctx.store.list(''));
        return { ok: true };
    }).catch((err) => ({ error: err.message }));
    if (!out) return viewIntro(S);
    if (out.error) { show(S, say0('error', `Your library could not be read. Nothing was converted. ${out.error}`), actions(button('Back', () => viewIntro(S), { primary: true }))); return; }
    const d = S.core.describeConversion(S.plan, { existing: S.existing, unreadablePacks: S.unreadable, audit: S.opened.audit });
    const snap = S.snapshot;
    const convertBtn = button('Convert', () => startRun(S, { resume: false }), { primary: true, id: 'convRunBtn' });
    convertBtn.disabled = d.blockers.length > 0;
    const snapLine = !snap ? 'No backup file was saved. Your current library stays on this device as it is.'
        : snap.saved === 'file' ? `Backup file saved and checked: ${snap.name}, ${size(snap.size)}, ${plural(snap.songs, 'song')}.`
        : `Backup file checked and downloaded as ${snap.name} (${size(snap.size)}). Look for it in your downloads. MajesticTab cannot see where the browser put it.`;
    show(S,
        lead(snapLine),
        S.snapshot?.skipped?.length ? notes([`${plural(S.snapshot.skipped.length, 'song')} could not be put in the backup file. They are still converted from your library: ${S.snapshot.skipped.slice(0, 3).map((x) => x.title).join(', ')}${S.snapshot.skipped.length > 3 ? ', …' : ''}.`]) : null,
        list(d.summary),
        ruleChoice(S),
        d.parked.length ? el('p', 'conv-sub', 'Not carried, or named differently') : null,
        d.parked.length ? list(d.parked.slice(0, 12)) : null,
        d.parked.length > 12 ? el('p', 'conv-more', `and ${d.parked.length - 12} more`) : null,
        notes(d.notices),
        d.blockers.length ? say0('error', d.blockers[0]) : null,
        actions(convertBtn, button('Save list', () => saveReport(S, d), { id: 'convSaveListBtn' }), button('Cancel', () => viewIntro(S))));
}

/** "Save list": the whole dry run as a text file (every song with a pack, how it is stored and why, and what is not carried). Writes nothing to the library. */
function saveReport(S, d) {
    const text = S.core.conversionReportText(S.plan, d, { when: day(Date.now()), snapshot: S.snapshot?.name || '' });
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = `MajesticTab-dry-run-${new Date().toISOString().slice(0, 10)}.txt`;
    a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/** Reads the live library once per screen (the conversion's source). A resume passes the record time the first run used. */
async function readLive(S, recordTime = null) {
    progress(S, { label: 'Reading your library…' });
    const live = await lazy.live();
    if (!S.deps) S.deps = await live.defaultLiveDeps();
    if (!S.opened || recordTime) {
        S.opened = await live.openLiveLibrary(S.deps, { exportedAt: recordTime || new Date().toISOString(), onProgress: (p) => progress(S, { label: 'Reading your library…', detail: `${p.current} of ${p.total}`, value: (p.current / Math.max(1, p.total)) * 100 }) });
    }
    S.existing = S.core.userFileCount(await S.ctx.store.list(''));
}

const RULES = [
    ['signals', 'loose', 'By how each song was added', 'Songs that came from a pack stay packs and songs added as files become files. Anything unclear becomes files, as the old library kept it. Save list shows how each song is stored.'],
    ['pack', 'pack', 'Every song as a pack', 'Each song is one pack file, exactly as your library holds it.'],
    ['loose', 'pack', 'Every song as loose files', 'Scores, audio and mappings are taken out of the packs and stored as plain files.'],
];
/** The choice of how songs are stored. Changing it plans again from the same snapshot; nothing is written. */
function ruleChoice(S) {
    const wrap = el('div', 'conv-rules');
    wrap.setAttribute('role', 'radiogroup');
    wrap.setAttribute('aria-label', 'How songs are stored');
    for (const [mode, amb, label, help] of RULES) {
        const row = el('label', 'conv-row conv-choice');
        const input = el('input'); input.type = 'radio'; input.name = 'convRule'; input.checked = S.rule.packRule === mode;
        input.addEventListener('change', () => { S.rule = { packRule: mode, ambiguous: amb }; viewPlan(S); });
        const text = el('span', 'conv-text'); text.append(el('span', 'conv-choice-title', label), el('span', 'conv-choice-help', help));
        row.append(input, text);
        wrap.appendChild(row);
    }
    return wrap;
}

// ---- 3. run ----

async function startRun(S, { resume }) {
    const t0 = Date.now();
    let counters = { files: 0, total: 0 };
    const res = await guard(S, async () => {
        progress(S, { label: 'Converting…', value: 0, onCancel: () => {} });
        return S.core.runConversion({
            store: S.ctx.store, kv: S.ctx.kv, opened: S.opened, plan: S.plan, deviceId: S.ctx.deviceId, rule: S.rule, resume,
            snapshot: S.snapshot,
            shouldStop: () => S.stop,
            isSyncRunning: () => false,   // the guard already refused a running sync and holds auto sync off
            onProgress: (p) => {
                if (p.phase === 'files' || p.phase === 'song.json') { counters = { files: p.current, total: p.total }; progress(S, { label: 'Copying files…', detail: `${p.current} of ${p.total}${p.name ? ` · ${p.name.split('/').pop()}` : ''}`, value: (p.current / Math.max(1, p.total)) * 100 }); }
                else if (p.phase === 'records') progress(S, { label: 'Writing setlists, recents and pins…', value: 99 });
                else if (p.phase === 'sealing') progress(S, { label: 'Checking the result…', value: 99 });
            },
        });
    }).catch((err) => ({ ok: false, reason: 'error', message: err.message }));
    if (!res) return;
    const ms = Date.now() - t0;
    if (res.reason) return viewRefused(S, res);
    progress(S, { label: 'Opening the new library…' });
    try { await S.lib.refresh(); } catch (err) { console.warn('[conversion] the new library could not be read yet', err); }
    S.ms = ms;
    S.run = res;
    const manifest = await S.core.conversionStatus(S.ctx.kv);
    if (res.ok) { window.dispatchEvent(new CustomEvent('libraryDataChanged')); return viewDone(S, manifest, { ms, justNow: true }); }
    return viewUnfinished(S, manifest, { ms });
}

function viewRefused(S, res) {
    const why = {
        'sync-running': 'A sync is running. Wait for it to finish, then try again.',
        'already-converted': 'This library was already converted. Open this task again to see it.',
        'undo-unfinished': 'An undo was started and not finished. Open this task again to finish it.',
        unfinished: 'An earlier conversion was not finished. Open this task again to continue or undo it.',
        'other-rule': 'The unfinished conversion used another way of storing songs, so it cannot continue with this one. Undo it and start again.',
        'other-snapshot': 'The unfinished conversion was started from another source. Undo it and start again.',
        'no-snapshot': 'The backup file did not pass its check. Save it again, or continue without one.',
        'not-empty': 'The new library already holds files, so the conversion did not start.',
        error: `The conversion could not start. ${res.message || ''}`,
    }[res.reason] || 'The conversion did not start.';
    show(S, say0('error', why), actions(button('Close', S.close, { primary: true })));
}

// ---- unfinished, done, undo ----

const backupName = (m) => (m.snapshot?.saved === 'none' ? 'None' : m.snapshot?.name || 'Saved');

function viewUnfinished(S, m, { ms } = {}) {
    if (m.source === 'download') return download().then((d) => d.viewDownloadUnfinished(S, H, m));
    const where = m.stopped?.path ? ` at ${m.stopped.path.split('/').slice(-2).join('/')}` : '';
    const state = m.state === 'undoing' ? 'An undo was started and not finished.'
        : m.state === 'failed' ? `The conversion stopped${where}: ${m.stopped?.reason || 'an error'}. The file that failed was removed; the files before it were kept.`
        : m.state === 'stopped' ? 'The conversion was cancelled. The files copied so far were kept.'
        : 'A conversion was started and did not finish.';
    const canContinue = m.state !== 'undoing' && m.source === 'live';
    show(S,
        lead(state),
        list([['Started', day(m.startedAt)], ...(m.counts ? [['Files in the new library', String(m.counts.files)]] : []), ['Backup file', backupName(m)]]),
        notes(['Continue reads your library again and copies what is not there yet.', 'Your current library is not changed.', 'Your cloud copy of the old library is not changed.']),
        actions(
            canContinue ? button('Continue', () => continueRun(S, m), { primary: true }) : null,
            button('Undo conversion', () => viewUndoConfirm(S, m))));
}

async function continueRun(S, m) {
    S.rule = m.rule || { packRule: 'pack', ambiguous: 'pack' };
    S.snapshot = m.snapshot?.saved === 'none' ? null : { ...m.snapshot, verified: true };
    const out = await guard(S, async () => { await readLive(S, m.recordTime); const r = await S.core.planConversion(S.opened, { deviceId: S.ctx.deviceId, ...S.rule }); S.plan = r.plan; return true; })
        .catch((err) => { show(S, say0('error', `Your library could not be read. ${err.message}`), actions(button('Back', () => viewUnfinished(S, m), { primary: true }))); return null; });
    if (out) startRun(S, { resume: true });
}

function viewDone(S, m, { ms = null, justNow = false } = {}) {
    if (m.source === 'download') return download().then((d) => d.viewDownloadDone(S, H, m, { justNow }));
    const sum = m.summary || {};
    const songs = S.lib.listSongs();
    const inLibrary = songs.length;
    const dropped = sum.parked || [];
    show(S,
        lead(justNow ? `Converted. ${plural(sum.songs ?? 0, 'song')} and ${plural(sum.books ?? 0, 'book')} are in the new library.` : `Converted ${day(m.finishedAt)}. ${plural(sum.songs ?? 0, 'song')} and ${plural(sum.books ?? 0, 'book')}.`),
        list([['Files written', String(m.counts?.files ?? sum.created ?? 0)], ['Size', size(m.counts?.bytesWritten || sum.bytes || 0)], ['Songs and books now listed', String(inLibrary)],
            ...(ms ? [['Time', seconds(ms)]] : []), ['Backup file', backupName(m)]]),
        sum.kept?.length ? notes([`${plural(sum.kept.length, 'file')} already in the new library differed and were kept as they were.`]) : null,
        dropped.length ? el('p', 'conv-sub', 'Not carried, or named differently') : null,
        dropped.length ? list(dropped.slice(0, 12)) : null,
        dropped.length > 12 ? el('p', 'conv-more', `and ${dropped.length - 12} more`) : null,
        notes([m.oldRemovedAt ? `The old library was removed ${day(m.oldRemovedAt)}.` : 'Your current library on this device was not changed or removed.', 'Your cloud copy of the old library was not changed.']),
        actions(S.prompt ? button('Open your library', () => S.prompt.done(), { primary: true, id: 'convOpenBtn' }) : null,
            m.oldRemovedAt ? null : button('Undo conversion', () => viewUndoConfirm(S, m), { id: 'convUndoBtn' })));   // the old library was removed: nothing to undo to
}

async function viewUndoConfirm(S, m) {
    const plan = await S.core.undoPlan({ store: S.ctx.store, kv: S.ctx.kv });
    if (!plan) { show(S, say0('info', 'There is nothing to undo.'), actions(button('Close', S.close, { primary: true }))); return; }
    let box = null;
    // A downloaded library (conversionDownloadUi.js) is removed from this device only; the cloud library stays as it is
    const dl = m.source === 'download';
    const what = dl ? 'downloaded' : 'converted';
    const check = plan.changed.length ? (() => { const wrap = el('div', 'confirm-check'); box = el('input'); box.type = 'checkbox'; box.id = 'convUndoChanged'; const label = el('label', '', `Also remove the ${plural(plan.changed.length, 'file')} changed since the ${dl ? 'download' : 'conversion'}`); label.htmlFor = box.id; wrap.append(box, label); return wrap; })() : null;
    show(S,
        lead(dl ? `Remove the downloaded library from this device? ${plural(plan.remove.length, 'file')} will be removed here. Your cloud library stays as it is.`
            : `Remove the converted library? ${plural(plan.remove.length, 'file')} that the conversion made will be removed from the new library.`),
        notes([...(dl ? ['Only this device changes. Your cloud library is not changed, and a later sync on this device downloads it again.'] : []),
            'Your current library is not changed. It is exactly as it was.', ...(dl ? [] : ['Your cloud copy of the old library is not changed.']),
            ...(plan.changed.length ? [`${plural(plan.changed.length, `${what} file`)} changed since, such as a pin or a mapping you made in the new library. They stay unless you tick the box below.`] : []),
            ...(plan.addedSince.length ? [`${plural(plan.addedSince.length, 'file')} you added to the new library yourself stay.`] : [])]),
        check,
        actions(button(`Remove the ${what} library`, () => doUndo(S, m, { removeChanged: Boolean(box?.checked) }), { danger: true, id: 'convUndoConfirmBtn' }), button('Keep it', () => (m.state === 'done' ? viewDone(S, m) : viewUnfinished(S, m)), { primary: true })));
}

async function doUndo(S, m, { removeChanged }) {
    const t0 = Date.now();
    const dl = m.source === 'download';
    const label = dl ? 'Removing the downloaded library from this device…' : 'Removing the converted library…';
    const res = await guard(S, async () => {
        progress(S, { label, value: 0 });
        return S.core.undoConversion({ store: S.ctx.store, kv: S.ctx.kv, removeChanged, shouldStop: () => S.stop, onProgress: (p) => progress(S, { label, detail: `${p.current} of ${p.total}`, value: (p.current / Math.max(1, p.total)) * 100 }) });
    }).catch((err) => ({ ok: false, message: err.message }));
    if (!res) return;
    try { await S.lib.refresh(); } catch { /* the lists read the store again next time */ }
    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    if (res.reason || (!res.ok && res.left)) { show(S, say0('error', res.reason === 'sync-running' ? 'A sync is running. Wait for it to finish, then try again.' : `The undo did not finish: ${res.message || `${plural(res.left, 'file')} left`}. Open it again to finish.`), actions(button('Close', S.close, { primary: true }))); return; }
    show(S,
        lead(`Undone. ${plural(res.removed, 'file')} removed${dl ? ' from this device' : ''} in ${seconds(Date.now() - t0)}.`),
        notes([res.kept.length ? `${plural(res.kept.length, 'changed file')} stayed in the new library.` : `The new library holds no ${dl ? 'downloaded' : 'converted'} files now.`,
            ...(dl ? ['Your cloud library was not changed.'] : []), 'Your current library was not touched.']),
        actions(button(dl ? 'Back' : 'Convert again', () => render(S.box.parentElement, S.close, { prompt: S.prompt }), { primary: false })));
}
