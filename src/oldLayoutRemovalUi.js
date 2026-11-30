// oldLayoutRemovalUi.js
// Settings, Cloud sync, "Remove the old library from <location>" (storage/oldLayoutRemoval.js, decided 2026-11-28). Shown only when the
// preconditions hold (this device converted or downloaded, synced with the location, the marker is there, every song and SoundFont is in the
// folder layout). Opens under its row with what is removed and what stays, the warning, and one confirm; the run raises store.json first (so
// older versions stop), then removes the old layout with progress and Cancel; running it again finishes a stopped one.
import { getFolderLibrary } from './folderLibraryPath.js';
import { formatBytes as size } from './backupRestore.js';

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const say = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };
function button(label, onClick, { primary = false, danger = false } = {}) {
    const b = el('button', primary ? 'btn btn-sm btn-theme-primary px-4' : `btn btn-sm btn-theme-outline px-3${danger ? ' btn-theme-danger' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
}
const actions = (...b) => { const d = el('div', 'conv-actions'); d.append(...b.filter(Boolean)); return d; };
let running = false;

// The check lists the whole sync location (about 40 seconds for a large Drive library): Settings runs it to show the row, and opening the row
// reuses that answer for a while instead of running it again
const REUSE_MS = 5 * 60 * 1000;
let lastStatus = null;   // { at, promise }

/** { ok, place, old, reason } for this device and its sync location. Reads only. An answer from the last few minutes is reused unless `fresh`. */
export function oldLayoutStatus(lib = getFolderLibrary(), { fresh = false } = {}) {
    if (!fresh && lastStatus && Date.now() - lastStatus.at < REUSE_MS) return lastStatus.promise;
    const promise = readOldLayoutStatus(lib).catch((err) => ({ ok: false, reason: 'error', error: err?.message || String(err) }));
    lastStatus = { at: Date.now(), promise };
    return promise;
}

async function readOldLayoutStatus(lib) {
    if (!lib?.enabled) return { ok: false, reason: 'no-library' };
    const place = await (await import('./conversionPrompt.js')).openSyncLocation().catch(() => null);
    if (!place?.remote) return { ok: false, reason: 'offline' };
    const ctx = await lib.conversionContext();
    const core = await import('./storage/libraryConversion.js');
    const { treeBaselineKey } = await import('./storage/treeSync.js');
    const { oldLayoutRemovable } = await import('./storage/oldLayoutRemoval.js');
    const out = await oldLayoutRemovable({ remote: place.remote, manifest: await core.conversionStatus(ctx.kv), baseline: await ctx.kv.get(treeBaselineKey(place.location)) });
    return { ...out, place };
}

export async function toggleOldLayoutTask(slot) {
    const { setTaskOpenState } = await import('./backupRestore.js');
    if (!slot) return;
    if (!slot.hidden) { if (!running) setTaskOpenState(null); return; }
    setTaskOpenState('oldlayout');
    const box = el('div', 'conv');
    slot.replaceChildren(box);
    box.appendChild(say('info', 'Checking your sync location…'));
    const st = await oldLayoutStatus();
    if (!st.ok) { box.replaceChildren(say('info', st.reason === 'nothing-left' ? 'The old library is already removed from your sync location.' : st.reason === 'offline' ? 'Your sync location can\'t be reached. Connect to the internet and open this again.' : 'The old library can\'t be removed from here now.')); return; }
    showOldLayoutRemoval(box, st, { keep: () => setTaskOpenState(null) });
}

/**
 * Draws the removal for a status that allows it (oldLayoutStatus, `ok`) into `box`: what is removed and what stays, the warning, then Remove the old library
 * (danger) and Keep it. Used under its Settings row and on the conversion's done screen (conversionUi.js).
 */
export function showOldLayoutRemoval(box, st, { keep = () => {}, done = null } = {}) {
    const where = st.place.remote.label || 'your sync location';
    const ul = el('ul', 'conv-notes');
    for (const t of [`Removes the old library from ${where}: ${st.old.files.toLocaleString()} files, ${size(st.old.bytes)}.`,
        'Your library in folders stays as it is, in the cloud and on your devices.',
        'Devices with an older version of MajesticTab stop syncing with this location until they\'re updated.',
        'This can\'t be undone.']) ul.appendChild(el('li', '', t));
    box.replaceChildren(ul, actions(button('Remove the old library', () => run(box, st.place, done), { danger: true }), button('Keep it', keep, { primary: true })));
}

async function run(box, place, done = null) {
    const { isSyncRunning, holdSync } = await import('./autoSync.js');
    if (isSyncRunning()) { box.replaceChildren(say('error', 'A sync is running. Wait for it to finish, then try again.')); return; }
    let stop = false;
    const label = el('span', 'task-progress-label', 'Stopping older versions…');
    const detail = el('span', 'task-progress-detail', '');
    const fill = el('div', 'task-progress-fill');
    const track = el('div', 'task-progress-track'); track.setAttribute('role', 'progressbar'); track.append(fill);
    const bar = el('div', 'task-progress'); const text = el('div', 'task-progress-text'); text.append(label, detail); bar.append(text, track);
    const cancel = button('Cancel', () => { stop = true; cancel.disabled = true; label.textContent = 'Stopping after this file…'; });
    box.replaceChildren(bar, actions(cancel));
    running = true;
    let out;
    try {
        const { removeOldLayout } = await import('./storage/oldLayoutRemoval.js');
        const appVersion = await (await import('./syncBackend.js')).appVersion().catch(() => '');
        out = await holdSync(() => removeOldLayout({
            remote: place.remote, appVersion, shouldStop: () => stop,
            onProgress: ({ current, total }) => { label.textContent = 'Removing the old library…'; detail.textContent = `${current.toLocaleString()} of ${total.toLocaleString()}`; fill.style.transform = `scaleX(${current / Math.max(1, total)})`; },
        }));
    } catch (err) { out = { ok: false, error: err?.message || String(err) }; }
    running = false;
    lastStatus = null;   // the location changed: the next check reads it again
    if (out.ok) { box.replaceChildren(say('done', `Removed. ${out.removed.toLocaleString()} files of the old library are gone from your sync location.`)); done?.(); return; }
    box.replaceChildren(say(out.stopped ? 'info' : 'error', out.error ? `Nothing more was removed: ${out.error}`
        : `Stopped with ${out.left.toLocaleString()} files left. Older versions stay stopped. Open this again to finish.`));
}
