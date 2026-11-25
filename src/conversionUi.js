// conversionUi.js
// Settings, Data management, "Convert this library" (folder library flag on only): the screen of the in-app conversion of the old library (plan stage 6).
// It opens in place under its row like the other data tasks. The rules of the work are in storage/libraryConversion.js (tested in node); this file is the steps the person sees:
//   1. Snapshot  a full backup of the current library in the old flag-off format, written to a file the person picks and read back and checked; skipping it is a second, warned step.
//   2. Look      a dry run on the snapshot: counts, folder names that clash, what is not carried, and what stays as it is. Nothing is written.
//   3. Convert   progress and Cancel; stops at the first failure; can be continued from the same snapshot file.
//   4. Done      counts and what was parked, with "Undo conversion" (two steps) that removes only what the conversion made.
// The old library and the cloud copy are never changed: this file reads the old stores only through createMtBackup, and no cloud write is started (auto sync is held, the manual sync screen is paused).
import { getFolderLibrary } from './folderLibraryPath.js';
import { setConversionBusy } from './conversionBusy.js';

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const seconds = (ms) => (ms >= 90000 ? `${Math.round(ms / 60000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);
const day = (t) => { try { return new Date(t).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };

let running = false;   // a conversion, a snapshot or an undo is in progress: the row cannot close the task under it

const lazy = {
    core: () => import('./storage/libraryConversion.js'),
    backupFile: () => import('./storage/mtbackup.js'),
    sync: () => import('./autoSync.js'),
};

/** Opens the task under its row, or closes it when it is open (and nothing is running). */
export async function toggleConversionTask(slot) {
    const { setTaskOpenState } = await import('./backupRestore.js');
    if (!slot) return;
    if (!slot.hidden) { if (!running) setTaskOpenState(null); return; }
    setTaskOpenState('convert');
    await render(slot, () => { if (!running) setTaskOpenState(null); });
}

async function render(slot, close) {
    const box = el('div', 'conv');
    slot.replaceChildren(box);
    const lib = getFolderLibrary();
    if (!lib?.enabled) { say(box, 'info', 'Restart MajesticTab, then open this again. The folder library starts with the app.'); return; }
    const ctx = await lib.conversionContext();
    const core = await lazy.core();
    // What the session holds across screens
    const S = { lib, ctx, core, box, close, made: null, opened: null, plan: null, snapshot: null, release: null, stop: false };

    const manifest = await core.conversionStatus(ctx.kv);
    if (manifest?.state === 'done') return viewDone(S, manifest);
    if (manifest) return viewUnfinished(S, manifest);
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

// ---- 1. intro and snapshot ----

async function viewIntro(S) {
    let songs = null;
    try { songs = (await (await import('./libraryStore.js')).getAllSongs()).length; } catch { songs = null; }
    show(S,
        lead('Copy your library into the folder library. First MajesticTab saves a snapshot of your current library to a file you keep, then it copies everything into the new library on this device.'),
        list([...(songs === null ? [] : [['Songs in your current library', String(songs)]]), ['Snapshot', 'A backup file in the old format'], ['Takes', 'A few minutes for a large library']]),
        notes(['Your current library on this device is not changed or removed.', 'Your cloud copy of the old library is not changed.', 'You can undo the conversion.']),
        actions(button('Save a snapshot', () => startSnapshot(S), { primary: true, id: 'convSnapshotBtn' }), button('Skip the snapshot', () => viewSkip(S)), S.close && button('Close', S.close)));
}

function viewSkip(S) {
    show(S,
        lead('Convert without a snapshot?'),
        notes(['Without a snapshot there is no backup file of your library outside this device.', 'A stopped conversion cannot be continued after MajesticTab closes. You would undo it and start again.', 'Your current library is still not changed.']),
        actions(button('Save a snapshot', () => startSnapshot(S), { primary: true }), button('Convert without a snapshot', () => startSnapshot(S, { skip: true })), button('Back', () => viewIntro(S))));
}

async function startSnapshot(S, { skip = false } = {}) {
    // The save dialog needs the click that started this, so the file is chosen before the long packaging step
    let handle = null;
    const name = `MajesticTab-snapshot-${new Date().toISOString().slice(0, 10)}.mtbackup`;
    if (!skip && typeof window.showSaveFilePicker === 'function') {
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
                else if (phase === 'writing') progress(S, { label: 'Putting the snapshot together…', value: 80 });
            },
        });
        S.made = made;
        S.release = () => made.release?.();
        let source = made.blob, saved = 'none';
        if (!skip && handle) {
            const w = await handle.createWritable();
            let n = 0;
            const counter = new TransformStream({ transform(chunk, c) { n += chunk.byteLength; progress(S, { label: 'Saving the snapshot…', detail: `${size(n)} of ${size(made.blob.size)}`, value: 80 + (n / made.blob.size) * 15 }); c.enqueue(chunk); } });
            await made.blob.stream().pipeThrough(counter).pipeTo(w);
            source = await handle.getFile();     // the file as it is on disk, read back for the check
            saved = 'file';
        } else if (!skip) {
            const a = el('a'); a.href = URL.createObjectURL(made.blob); a.download = name; a.style.display = 'none'; document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 60000);
            saved = 'download';
        }
        progress(S, { label: 'Checking the snapshot…', value: 96 });
        const { blobSource, verifyBackupArchive, openBackup } = await lazy.backupFile();
        const check = await verifyBackupArchive(blobSource(source), { songs: made.summary.songs, packs: made.summary.packs, soundFonts: made.summary.soundFonts, size: made.blob.size });
        if (!check.ok) return { error: `The snapshot did not pass its check. Nothing was converted. ${check.problems.slice(0, 3).join(' ')}` };
        if (saved === 'file') { await made.release?.(); S.release = null; }   // the file on disk is the source from here on; the temporary copy is freed
        S.opened = await openBackup(blobSource(source));
        S.snapshot = { name: saved === 'file' ? handle.name : saved === 'download' ? name : '', size: made.blob.size, saved, songs: made.summary.songs, packs: made.summary.packs, seconds: Date.now() - t0, skipped: made.skipped };
        return { ok: true };
    }).catch((err) => ({ error: `The snapshot could not be made. Nothing was converted. ${err.message}` }));
    if (!out) return viewIntro(S);
    if (out.error) { S.release?.(); S.release = null; show(S, say0('error', out.error), actions(button('Back', () => viewIntro(S), { primary: true }))); return; }
    return viewPlan(S);
}
const say0 = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };

// ---- 2. the dry run ----

async function viewPlan(S) {
    const out = await guard(S, async () => {
        progress(S, { label: 'Looking at the snapshot…' });
        S.rule = S.rule || { packRule: 'signals', ambiguous: 'pack' };
        const { plan, scores } = await S.core.planConversion(S.opened, { deviceId: S.ctx.deviceId, ...S.rule, scores: S.scores || null, onProgress: (p) => { if (p.phase === 'scores') progress(S, { label: 'Looking at the snapshot…', detail: `${p.current} of ${p.total}`, value: (p.current / p.total) * 100 }); } });
        S.plan = plan; S.scores = scores;
        S.unreadable = [...scores].filter(([, v]) => v.error).map(([name, v]) => ({ name, reason: v.error }));
        S.existing = (await S.ctx.store.list('')).length;
        return { ok: true };
    }).catch((err) => ({ error: err.message }));
    if (!out) return viewIntro(S);
    if (out.error) { show(S, say0('error', `The snapshot could not be read. ${out.error}`), actions(button('Back', () => viewIntro(S), { primary: true }))); return; }
    const d = S.core.describeConversion(S.plan, { existing: S.existing, unreadablePacks: S.unreadable });
    const snap = S.snapshot;
    const convertBtn = button('Convert', () => startRun(S, { resume: false }), { primary: true, id: 'convRunBtn' });
    convertBtn.disabled = d.blockers.length > 0;
    const snapLine = snap.saved === 'file' ? `Snapshot saved and checked: ${snap.name}, ${size(snap.size)}, ${plural(snap.songs, 'song')}.`
        : snap.saved === 'download' ? `Snapshot checked and downloaded as ${snap.name} (${size(snap.size)}). Look for it in your downloads. MajesticTab cannot see where the browser put it.`
        : 'No snapshot was saved.';
    show(S,
        lead(snapLine),
        S.snapshot.skipped?.length ? notes([`${plural(S.snapshot.skipped.length, 'song')} could not be packed and are converted without their files: ${S.snapshot.skipped.slice(0, 3).map((x) => x.title).join(', ')}${S.snapshot.skipped.length > 3 ? ', …' : ''}.`]) : null,
        list(d.summary),
        ruleChoice(S),
        d.ambiguousList.length ? el('p', 'conv-sub', `Songs that cannot be told apart (${d.ambiguousList.length})`) : null,
        d.ambiguousList.length ? list(d.ambiguousList.slice(0, 12).map((x) => [`${x.title || 'Untitled'}${x.artist ? ` · ${x.artist}` : ''}`, x.decision === 'loose' ? 'Loose files' : 'Pack'])) : null,
        d.ambiguousList.length > 12 ? el('p', 'conv-more', `and ${d.ambiguousList.length - 12} more`) : null,
        d.parked.length ? el('p', 'conv-sub', 'Not carried, or named differently') : null,
        d.parked.length ? list(d.parked.slice(0, 12)) : null,
        d.parked.length > 12 ? el('p', 'conv-more', `and ${d.parked.length - 12} more`) : null,
        notes(d.notices),
        d.blockers.length ? say0('error', d.blockers[0]) : null,
        actions(convertBtn, button('Cancel', () => { S.release?.(); S.release = null; viewIntro(S); })));
}

const RULES = [
    ['signals', 'pack', 'By how each song was added', 'Songs that came from a pack stay packs and songs added as files become files. Anything unclear stays a pack and is listed.'],
    ['pack', 'pack', 'Every song as a pack', 'Each song is one pack file, exactly as the snapshot holds it.'],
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
            snapshot: { name: S.snapshot?.name || '', size: S.snapshot?.size ?? null, saved: S.snapshot?.saved || 'none' },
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
    if (res.ok) { S.release?.(); S.release = null; window.dispatchEvent(new CustomEvent('libraryDataChanged')); return viewDone(S, manifest, { ms, justNow: true }); }
    return viewUnfinished(S, manifest, { ms });
}

function viewRefused(S, res) {
    const why = {
        'sync-running': 'A sync is running. Wait for it to finish, then try again.',
        'already-converted': 'This library was already converted. Open this task again to see it.',
        'undo-unfinished': 'An undo was started and not finished. Open this task again to finish it.',
        unfinished: 'An earlier conversion was not finished. Open this task again to continue or undo it.',
        'other-rule': 'The unfinished conversion used another way of storing songs, so it cannot continue with this one. Undo it and start again.',
        'other-snapshot': 'That is not the snapshot the unfinished conversion was started from.',
        'not-empty': 'The new library already holds files, so the conversion did not start.',
        error: `The conversion could not start. ${res.message || ''}`,
    }[res.reason] || 'The conversion did not start.';
    show(S, say0('error', why), actions(button('Close', S.close, { primary: true })));
}

// ---- unfinished, done, undo ----

function viewUnfinished(S, m, { ms } = {}) {
    const where = m.stopped?.path ? ` at ${m.stopped.path.split('/').slice(-2).join('/')}` : '';
    const state = m.state === 'undoing' ? 'An undo was started and not finished.'
        : m.state === 'failed' ? `The conversion stopped${where}: ${m.stopped?.reason || 'an error'}. The file that failed was removed; the files before it were kept.`
        : m.state === 'stopped' ? 'The conversion was cancelled. The files copied so far were kept.'
        : 'A conversion was started and did not finish.';
    const canContinue = m.state !== 'undoing';
    const have = S.opened && S.core.snapshotKey(S.opened.header) === m.snapshot?.key;
    const noSnapshot = m.snapshot?.saved === 'none';
    show(S,
        lead(state),
        list([['Started', day(m.startedAt)], ...(m.counts ? [['Files in the new library', String(m.counts.files)]] : []), ['Snapshot', m.snapshot?.name || (noSnapshot ? 'None was saved' : 'Downloaded')]]),
        canContinue && !have ? notes([noSnapshot ? 'This conversion was started without a snapshot, so it cannot be continued after MajesticTab closes. Undo it and start again.' : `To continue, choose the same snapshot file again (${m.snapshot?.name || 'the file you saved'}).`]) : null,
        notes(['Your current library is not changed.', 'Your cloud copy of the old library is not changed.']),
        actions(
            canContinue && (have || !noSnapshot) ? button(have ? 'Continue' : 'Choose the snapshot file', () => (have ? startRun(S, { resume: true }) : chooseSnapshot(S, m)), { primary: true }) : null,
            button('Undo conversion', () => viewUndoConfirm(S, m)),
            S.close && button('Close', S.close)));
}

function chooseSnapshot(S, m) {
    const input = el('input'); input.type = 'file'; input.accept = '.mtbackup'; input.style.display = 'none'; document.body.appendChild(input);
    input.addEventListener('change', async () => {
        const file = input.files?.[0]; input.remove();
        if (!file) return;
        try {
            const { blobSource, openBackup } = await lazy.backupFile();
            const opened = await openBackup(blobSource(file));
            if (S.core.snapshotKey(opened.header) !== m.snapshot?.key) { show(S, say0('error', `That is not the snapshot this conversion was started from (made ${day(opened.header.exportedAt)}). Choose ${m.snapshot?.name || 'the file you saved'}.`), actions(button('Back', () => viewUnfinished(S, m), { primary: true }))); return; }
            S.opened = opened;
            S.snapshot = { name: file.name, size: file.size, saved: 'file' };
            const out = await guard(S, async () => { S.rule = m.rule || { packRule: 'pack', ambiguous: 'pack' }; const r = await S.core.planConversion(opened, { deviceId: S.ctx.deviceId, ...S.rule }); S.plan = r.plan; return true; }).catch(() => null);
            if (out) startRun(S, { resume: true });
        } catch (err) { show(S, say0('error', `That file could not be read. ${err.message}`), actions(button('Back', () => viewUnfinished(S, m), { primary: true }))); }
    }, { once: true });
    input.click();
}

function viewDone(S, m, { ms = null, justNow = false } = {}) {
    const sum = m.summary || {};
    const songs = S.lib.listSongs();
    const inLibrary = songs.length;
    const dropped = sum.parked || [];
    show(S,
        lead(justNow ? `Converted. ${plural(sum.songs ?? 0, 'song')} and ${plural(sum.books ?? 0, 'book')} are in the new library.` : `Converted ${day(m.finishedAt)}. ${plural(sum.songs ?? 0, 'song')} and ${plural(sum.books ?? 0, 'book')}.`),
        list([['Files written', String(m.counts?.files ?? sum.created ?? 0)], ['Size', size(sum.bytes || m.counts?.bytesWritten || 0)], ['Songs and books now listed', String(inLibrary)],
            ...(ms ? [['Time', seconds(ms)]] : []), ['Snapshot', m.snapshot?.name || (m.snapshot?.saved === 'none' ? 'None was saved' : 'Downloaded')]]),
        sum.kept?.length ? notes([`${plural(sum.kept.length, 'file')} already in the new library differed and were kept as they were.`]) : null,
        dropped.length ? el('p', 'conv-sub', 'Not carried, or named differently') : null,
        dropped.length ? list(dropped.slice(0, 12)) : null,
        dropped.length > 12 ? el('p', 'conv-more', `and ${dropped.length - 12} more`) : null,
        notes(['Your current library on this device was not changed or removed.', 'Your cloud copy of the old library was not changed.']),
        actions(button('Undo conversion', () => viewUndoConfirm(S, m), { id: 'convUndoBtn' }), S.close && button('Close', S.close)));
}

async function viewUndoConfirm(S, m) {
    const plan = await S.core.undoPlan({ store: S.ctx.store, kv: S.ctx.kv });
    if (!plan) { show(S, say0('info', 'There is nothing to undo.'), actions(button('Close', S.close, { primary: true }))); return; }
    let box = null;
    const check = plan.changed.length ? (() => { const wrap = el('div', 'confirm-check'); box = el('input'); box.type = 'checkbox'; box.id = 'convUndoChanged'; const label = el('label', '', `Also remove the ${plural(plan.changed.length, 'file')} changed since the conversion`); label.htmlFor = box.id; wrap.append(box, label); return wrap; })() : null;
    show(S,
        lead(`Remove the converted library? ${plural(plan.remove.length, 'file')} that the conversion made will be removed from the new library.`),
        notes(['Your current library is not changed. It is exactly as it was.', 'Your cloud copy of the old library is not changed.',
            ...(plan.changed.length ? [`${plural(plan.changed.length, 'converted file')} changed since, such as a pin or a mapping you made in the new library. They stay unless you tick the box below.`] : []),
            ...(plan.addedSince.length ? [`${plural(plan.addedSince.length, 'file')} you added to the new library yourself stay.`] : [])]),
        check,
        actions(button('Remove the converted library', () => doUndo(S, m, { removeChanged: Boolean(box?.checked) }), { danger: true, id: 'convUndoConfirmBtn' }), button('Keep it', () => (m.state === 'done' ? viewDone(S, m) : viewUnfinished(S, m)), { primary: true })));
}

async function doUndo(S, m, { removeChanged }) {
    const t0 = Date.now();
    const res = await guard(S, async () => {
        progress(S, { label: 'Removing the converted library…', value: 0 });
        return S.core.undoConversion({ store: S.ctx.store, kv: S.ctx.kv, removeChanged, shouldStop: () => S.stop, onProgress: (p) => progress(S, { label: 'Removing the converted library…', detail: `${p.current} of ${p.total}`, value: (p.current / Math.max(1, p.total)) * 100 }) });
    }).catch((err) => ({ ok: false, message: err.message }));
    if (!res) return;
    try { await S.lib.refresh(); } catch { /* the lists read the store again next time */ }
    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    S.release?.(); S.release = null;
    if (res.reason || (!res.ok && res.left)) { show(S, say0('error', res.reason === 'sync-running' ? 'A sync is running. Wait for it to finish, then try again.' : `The undo did not finish: ${res.message || `${plural(res.left, 'file')} left`}. Open it again to finish.`), actions(button('Close', S.close, { primary: true }))); return; }
    show(S,
        lead(`Undone. ${plural(res.removed, 'file')} removed in ${seconds(Date.now() - t0)}.`),
        notes([res.kept.length ? `${plural(res.kept.length, 'changed file')} stayed in the new library.` : 'The new library holds no converted files now.', 'Your current library was not touched.']),
        actions(button('Convert again', () => render(S.box.parentElement, S.close), { primary: false }), S.close && button('Close', S.close)));
}
