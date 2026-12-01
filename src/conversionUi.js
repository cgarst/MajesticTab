// conversionUi.js
// Settings, Data management, "Convert this library", and the startup prompt (conversionPrompt.js): the screen of the in-app conversion of the old library (plan stage 6).
// It opens in place under its row like the other data tasks. The rules of the work are in storage/libraryConversion.js (tested in node); this file is the steps the person sees:
//   1. Backup    optional (decided 2026-11-28): a full backup of the current library in the earlier format, written to a file the person picks and read back and checked.
//   2. Look      the live library is read (conversionLiveSource.js, read only) and a dry run shows counts, folder names that clash, what is not carried, and what stays as it is.
//   3. Convert   from the live library; progress and Cancel; stops at the first failure; Continue reads the library again and skips what is there.
//   4. Done      counts and what was parked. Undo is not offered (decided 2026-11-29); an undo already under way from an earlier build can still be finished.
// The old library and its cloud copy are never changed: the old stores are only read (createMtBackup readOnly, the live reader), and no sync runs meanwhile (auto sync is held, the manual sync screen is paused).
// Songs kept in the cloud only (decided 2026-11-29, "migrate in the cloud"): the sync location is opened (conversionPrompt.js openSyncLocation), their packs are read
// from the old cloud layout and their files are copied inside the cloud to the new layout (conversionLiveSource.js). This device also gets the ones its online-only rule
// keeps (onlineOnly.js keepRule: pinned songs and songs in setlists, everything with the switch off), as a sync would give it; the rest are cloud-only in the sync baseline.
// The screen then leads with the cloud.
// A device whose sync location holds a library another device converted is offered to download it instead (conversionDownloadUi.js, cloud hand-over step 1).
import { getFolderLibrary } from './folderLibraryPath.js';
import { setConversionBusy } from './conversionBusy.js';

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const seconds = (ms) => (ms >= 90000 ? `${Math.round(ms / 60000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);
const day = (t) => { try { return new Date(t).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };

let running = false;   // a conversion, a snapshot or the finish of an earlier undo is in progress: the row cannot close the task under it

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
const H = { show, lead, list, notes, button, actions, progress, guard, say0: (kind, text) => say0(kind, text), day, seconds, render: (...a) => render(...a), offers: (S, slot) => oldLibraryOffers(S, slot), el, sub: (text) => el('p', 'conv-sub', text), more: (text) => el('p', 'conv-more', text) };

// ---- 1. intro and snapshot ----

async function viewIntro(S) {
    let all = null;
    try { all = await (await import('./libraryStore.js')).getAllSongs(); } catch { all = null; }
    const { isCloudOnlySong } = await lazy.live();
    // three kinds of song: tabs whose files are in the cloud only, tabs with a file here, and entries with no tab at all (an album's track list: details only, no file anywhere)
    const inCloud = all ? all.filter(isCloudOnlySong).length : 0;
    const noTab = all ? all.filter((x) => !(x.tabOptions || []).length).length : 0;
    const here = all ? all.length - inCloud - noTab : null;
    // A backup file first is offered, not required (decided 2026-11-28): the current library stays untouched until the person removes it
    const root = S.ctx.store?.libraryPlace?.kind === 'folder' ? S.ctx.store.libraryPlace.root : null;
    const folder = root || 'A new library on this device';
    // with a sync location the conversion ends by sending the new library there (sendToCloud)
    let syncing = false;
    try { syncing = Boolean((await import('./syncBackend.js')).getTarget()); } catch { syncing = false; }
    const sendLine = syncing ? ['When it is done, the new library is sent to your cloud, so your other devices can download it.'] : [];
    // Says plainly what moves where. A library whose songs are in the cloud is moved there (recordings copied inside the cloud); only songs stored here are copied here.
    const parts = inCloud ? [
        lead('MajesticTab now keeps your library as folders of songs. Your cloud library is moved to the new layout inside your cloud, once.'),
        list([['Songs in your cloud', String(inCloud)], ...(here ? [['Songs with files on this device', String(here)]] : []), ...(noTab ? [['Songs without a tab', String(noTab)]] : []),
            ['Folder on this device', folder]]),
        notes(['Recordings and scores are copied inside your cloud. This device gets the song details and the files it keeps, as it does after a sync; the rest stay in your cloud until they\'re opened.',
            ...(here ? ['Songs with files on this device are copied into the folder on this device.'] : []),
            ...sendLine,
            ...(noTab ? ['Songs without a tab, such as an album\'s track list, keep their details. They have no files to move.'] : []),
            'Your old cloud library is not changed. You can remove it later in Settings to free the space.']),
    ] : [
        lead('MajesticTab now keeps your library as folders of songs. The songs stored on this device are copied once into a new library folder on this device.'),
        list([['Copied from', 'The library on this device'], ...(here === null ? [] : [['Songs with files on this device', String(here)]]), ...(noTab ? [['Songs without a tab', String(noTab)]] : []), ['Copied to', folder]]),
        notes([...(syncing ? sendLine : ['Nothing is read from the cloud or sent to it. Your cloud copy of the library is not changed.']), 'The library on this device is not changed or removed. You can remove it later in Settings to free the space.']),
    ];
    show(S,
        ...parts,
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
/** How songs are stored. Not offered as a choice (decided 2026-11-29). */
const RULE = { packRule: 'signals', ambiguous: 'loose' };
const say0 = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };

// ---- 2. the dry run ----

async function viewPlan(S) {
    const out = await guard(S, async () => {
        // one way of storing songs for everyone (decided 2026-11-29): by how each song was added, anything unclear as files; songs kept in the cloud only are always files
        S.rule = S.rule || RULE;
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
        // songs kept in the cloud only need the sync location: opened without asking; none, offline or not ready leaves them counted as unreachable (the dry run then refuses)
        let cloud = null;
        if ((await S.deps.getAllSongs()).some(live.isCloudOnlySong)) {
            progress(S, { label: 'Opening your cloud…' });
            try { cloud = await (await import('./conversionPrompt.js')).openSyncLocation(); } catch (err) { console.warn('[conversion] the sync location could not be opened', err); cloud = null; }
        }
        S.cloud = cloud;
        S.opened = await live.openLiveLibrary(S.deps, { exportedAt: recordTime || new Date().toISOString(), cloud,
            onProgress: (p) => progress(S, { label: p.phase === 'cloud' ? 'Reading your cloud library…' : 'Reading your library…', detail: `${p.current} of ${p.total}`, value: (p.current / Math.max(1, p.total)) * 100 }) });
    }
    S.existing = S.core.userFileCount(await S.ctx.store.list(''));
}

// ---- 3. run ----

/**
 * Which files copied inside the cloud this device also keeps: the online-only rule a sync uses (onlineOnly.js keepRule), with the converted library's pinned
 * songs as the kept folders. Songs in setlists are left to the first sync, which brings down what the rule keeps.
 */
async function keepHereRule(plan) {
    const { keepRule } = await import('./storage/onlineOnly.js');
    let keepAll = false;
    try { keepAll = globalThis.localStorage?.getItem('majestictab_sync_hybrid') === '0'; } catch { keepAll = false; }
    const keepRoots = (plan?.songJson || []).filter((j) => j.doc?.pinned).map((j) => j.path.split('/').slice(0, -1).join('/'));
    return keepRule({ keepRoots, keepAll }).keep;
}

async function startRun(S, { resume }) {
    const t0 = Date.now();
    let counters = { files: 0, total: 0 };
    const res = await guard(S, async () => {
        progress(S, { label: 'Converting…', value: 0, onCancel: () => {} });
        return S.core.runConversion({
            store: S.ctx.store, kv: S.ctx.kv, opened: S.opened, plan: S.plan, deviceId: S.ctx.deviceId, rule: S.rule, resume, keepHere: await keepHereRule(S.plan),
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
    if (res.ok) {
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        await sendToCloud(S);
        return viewDone(S, await S.core.conversionStatus(S.ctx.kv), { ms, justNow: true });
    }
    return viewUnfinished(S, await S.core.conversionStatus(S.ctx.kv), { ms });
}

/**
 * The conversion's last step (decided 2026-11-29): the new library goes up to this device's sync location with the folder library's own sync, already
 * confirmed, so the cloud is complete when the conversion ends (the conversion marker is left, other devices are offered the download, and the old cloud
 * layout can be removed). Its song details and mappings are sent; files the conversion copied in the cloud are already there. Offline, cancelled
 * or failed, the conversion is still done: the manifest says the library is not in the cloud yet and the next sync sends it. No sync location: nothing to do.
 */
async function sendToCloud(S) {
    const backend = await import('./syncBackend.js');
    if (!backend.getTarget()) { await S.core.noteCloudSync(S.ctx.kv, { state: 'no-location' }); return; }
    let place = S.cloud?.remote ? S.cloud : null;
    if (!place) { try { place = await (await import('./conversionPrompt.js')).openSyncLocation(); } catch { place = null; } }
    if (!place?.remote) { await S.core.noteCloudSync(S.ctx.kv, { state: 'not-sent', why: 'offline' }); return; }
    const where = place.remote.label || 'your cloud';
    show(S);
    const out = await guard(S, async () => {
        progress(S, { label: `Sending your library to ${where}…`, value: 0, onCancel: () => {} });
        const { runWithSyncLock, onManualSyncComplete } = await lazy.sync();
        const r = await runWithSyncLock(() => S.lib.syncTree(place.remote, { location: place.location, confirmed: true, shouldStop: () => S.stop,
            onProgress: (p) => {
                if (p.phase === 'details') { if (p.total > 0) progress(S, { label: 'Reading the files kept in your sync location…', detail: `${p.current} of ${p.total}`, value: (p.current / p.total) * 100 }); }
                else if (p.phase === 'library') progress(S, { label: 'Listing your songs…' });
                else if (p.phase === 'settings') progress(S, { label: 'Adding your SoundFonts and search providers…' });
                else if (p.total > 0) progress(S, { label: `Sending your library to ${where}…`, detail: `${p.current} of ${p.total}`, value: (p.current / p.total) * 100 });
            } }));
        if (r?.status === 'done') { backend.rememberLocation(place.location); onManualSyncComplete(); }
        return r;
    }).catch((err) => ({ error: err?.message || String(err) }));
    const failed = out?.report?.counts?.failed || 0;
    const info = !out ? { state: 'not-sent', why: 'sync-running' }
        : out.error ? { state: 'not-sent', why: 'error', message: out.error }
        : out.status !== 'done' ? { state: 'not-sent', why: out.status }
        : out.stopped ? { state: 'not-sent', why: 'stopped' }
        : failed ? { state: 'partly', failed }
        : { state: 'sent' };
    await S.core.noteCloudSync(S.ctx.kv, { ...info, where, at: Date.now() });
    try { await S.lib.refresh(); } catch { /* the lists read the store again next time */ }
}

function viewRefused(S, res) {
    const why = {
        'sync-running': 'A sync is running. Wait for it to finish, then try again.',
        'already-converted': 'This library was already converted. Open this task again to see it.',
        'undo-unfinished': 'An undo was started and not finished. Open this task again to finish it.',
        unfinished: 'An earlier conversion was not finished. Open this task again to continue it.',
        'other-rule': 'The unfinished conversion used another way of storing songs, so it cannot continue with this one. Delete the new library under Delete all data, then start again.',
        'other-snapshot': 'The unfinished conversion was started from another source. Delete the new library under Delete all data, then start again.',
        'no-snapshot': 'The backup file did not pass its check. Save it again, or continue without one.',
        'not-empty': 'The new library already holds files, so the conversion did not start.',
        error: `The conversion could not start. ${res.message || ''}`,
    }[res.reason] || 'The conversion did not start.';
    show(S, say0('error', why), actions(button('Close', S.close, { primary: true })));
}

// ---- unfinished, done ----

const backupName = (m) => (m.snapshot?.saved === 'none' ? 'None' : m.snapshot?.name || 'Saved');

function viewUnfinished(S, m, { ms } = {}) {
    if (m.source === 'download') return download().then((d) => d.viewDownloadUnfinished(S, H, m));
    const where = m.stopped?.path ? ` at ${m.stopped.path.split('/').slice(-2).join('/')}` : '';
    const state = m.state === 'undoing' ? 'An undo was started by an earlier version of MajesticTab and not finished.'
        : m.state === 'failed' ? `The conversion stopped${where}: ${m.stopped?.reason || 'an error'}. The file that failed was removed; the files before it were kept.`
        : m.state === 'stopped' ? 'The conversion was cancelled. The files copied so far were kept.'
        : 'A conversion was started and did not finish.';
    const canContinue = m.state !== 'undoing' && m.source === 'live';
    show(S,
        lead(state),
        list([['Started', day(m.startedAt)], ...(m.counts ? [['Files in the new library', String(m.counts.files)]] : []), ['Backup file', backupName(m)]]),
        notes([...(canContinue ? ['Continue reads your library again and copies what is not there yet.'] : []), 'The library on this device is not changed.', 'Your old cloud library is not changed.']),
        actions(
            canContinue ? button('Continue', () => continueRun(S, m), { primary: true }) : null,
            // no undo is offered; one an earlier build started is only finished, so the manifest does not stay stuck in 'undoing'
            m.state === 'undoing' ? button('Finish', () => doUndo(S, m, { removeChanged: false }), { primary: true }) : null,
            S.prompt ? button('Not now', () => S.prompt.later(), { id: 'convLaterBtn' }) : null));
}

/** What the done screen says about the cloud step, or '' where this device has no sync location. */
function cloudLine(m) {
    const c = m.cloudSync;
    if (!c || c.state === 'no-location') return '';
    const where = c.where || 'your cloud';
    if (c.state === 'sent') return `Your library is in ${where}. Your other devices can download it.`;
    if (c.state === 'partly') return `${c.failed} ${c.failed === 1 ? 'file was' : 'files were'} not sent to ${where}. The next sync sends ${c.failed === 1 ? 'it' : 'them'}.`;
    return c.why === 'offline' ? `Your library is not in ${where} yet: it could not be reached. The next sync sends it.` : `Your library is not in ${where} yet. The next sync sends it.`;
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
    const offers = el('div', 'conv-offers');
    show(S,
        lead(justNow ? `Converted. ${plural(sum.songs ?? 0, 'song')} and ${plural(sum.books ?? 0, 'book')} are in the new library.` : `Converted ${day(m.finishedAt)}. ${plural(sum.songs ?? 0, 'song')} and ${plural(sum.books ?? 0, 'book')}.`),
        list([['Files written', String(m.counts?.files ?? sum.created ?? 0)], ['Size', size(m.counts?.bytesWritten || sum.bytes || 0)],
            ...(m.counts?.inCloud ? [['Files moved in your cloud', `${m.counts.inCloud} (${size(m.counts.bytesInCloud || 0)})`]] : []), ['Songs and books now listed', String(inLibrary)],
            ...(m.cloudSync && m.cloudSync.state !== 'no-location' ? [['In your cloud', m.cloudSync.state === 'sent' ? 'Yes' : m.cloudSync.state === 'partly' ? `All but ${m.cloudSync.failed} files` : 'Not yet']] : []),
            ...(ms ? [['Time', seconds(ms)]] : []), ['Backup file', backupName(m)]]),
        sum.kept?.length ? notes([`${plural(sum.kept.length, 'file')} already in the new library differed and were kept as they were.`]) : null,
        dropped.length ? el('p', 'conv-sub', 'Not carried, or named differently') : null,
        dropped.length ? list(dropped.slice(0, 12)) : null,
        dropped.length > 12 ? el('p', 'conv-more', `and ${dropped.length - 12} more`) : null,
        cloudLine(m) ? say0(m.cloudSync.state === 'sent' ? 'info' : 'error', cloudLine(m)) : null,
        notes([m.oldRemovedAt ? `The old library was removed ${day(m.oldRemovedAt)}.` : 'The old library on this device was not changed or removed.',
            m.counts?.inCloud ? 'Your old cloud library was not changed.' : 'Your cloud copy of the library was not changed.']),
        offers,
        actions(S.prompt ? button('Open your library', () => S.prompt.done(), { primary: true, id: 'convOpenBtn' }) : null));
    oldLibraryOffers(S, offers);
}

/**
 * The done screen's offer to free the old library's space (decided 2026-11-29): Remove from this device, and Remove from <cloud> once the new library is
 * there (oldLayoutStatus: marker, songs and SoundFonts in place). Each opens the same confirm as its Settings row. Filled in after the screen shows,
 * since the cloud check lists the sync location. Removing it from this device restarts the app, so with both offered the cloud goes first.
 */
async function oldLibraryOffers(S, slot) {
    slot.replaceChildren(el('p', 'conv-more', 'Checking the old library…'));
    let device = null, cloud = null;
    try { const lr = await import('./oldLibraryRemoval.js'); if (await lr.oldLibraryRemovable(S.lib)) device = await lr.oldLibrarySize(); } catch { device = null; }
    try {
        if ((await import('./syncBackend.js')).getTarget()) { const st = await (await import('./oldLayoutRemovalUi.js')).oldLayoutStatus(S.lib); if (st.ok) cloud = st; }
    } catch { cloud = null; }
    if (!device && !cloud) { slot.replaceChildren(); return; }
    const where = cloud?.place.remote.label || 'your cloud';
    const draw = () => slot.replaceChildren(
        el('p', 'conv-sub', 'Your old library'),
        list([...(cloud ? [[`In ${where}`, size(cloud.old.bytes)]] : []), ...(device ? [['On this device', size(device.bytes)]] : [])]),
        notes(['Your new library has everything. Remove the old one now to free the space, or later in Settings.',
            ...(cloud && device ? [`Removing it from this device restarts MajesticTab, so remove it from ${where} first.`] : [])]),
        actions(cloud ? button(`Remove from ${where}`, openCloud, { danger: true }) : null, device ? button('Remove from this device', openDevice, { danger: true }) : null));
    const panel = (title) => { const box = el('div', 'conv'); slot.replaceChildren(el('p', 'conv-sub', title), box); return box; };
    async function openCloud() { (await import('./oldLayoutRemovalUi.js')).showOldLayoutRemoval(panel(`Remove the old library from ${where}`), cloud, { keep: draw, done: () => setTimeout(() => oldLibraryOffers(S, slot), 1500) }); }
    async function openDevice() { await (await import('./oldLibraryRemovalUi.js')).showOldLibraryRemoval(panel('Remove the old library from this device'), { keep: draw }); }
    draw();
}

// Finishes an undo an earlier build started (state 'undoing'); undo is no longer offered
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
