// oldLibraryRemovalUi.js
// Settings, Data management, Danger zone, "Remove the old library" (oldLibraryRemoval.js): opens under its row with what is removed, what is kept,
// and one confirm. Then the app reloads.
import { getFolderLibrary } from './folderLibraryPath.js';
import { formatBytes as size } from './backupRestore.js';   // the same sizes as the Settings row

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const say = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };
function button(label, onClick, { primary = false, danger = false } = {}) {
    const b = el('button', primary ? 'btn btn-sm btn-theme-primary px-4' : `btn btn-sm btn-theme-outline px-3${danger ? ' btn-theme-danger' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
}
const actions = (...b) => { const d = el('div', 'conv-actions'); d.append(...b.filter(Boolean)); return d; };
let running = false;

export async function toggleOldLibraryTask(slot) {
    const { setTaskOpenState } = await import('./backupRestore.js');
    if (!slot) return;
    if (!slot.hidden) { if (!running) setTaskOpenState(null); return; }
    setTaskOpenState('oldlib');
    const box = el('div', 'conv');
    slot.replaceChildren(box);
    await showOldLibraryRemoval(box, { keep: () => setTaskOpenState(null) });
}

/**
 * Draws the removal into `box`: what is removed and kept, then Remove the old library (danger) and Keep it. Used under its Settings row and on the
 * conversion's done screen (conversionUi.js). `keep` runs on Keep it. A finished removal restarts the app.
 */
export async function showOldLibraryRemoval(box, { keep = () => {} } = {}) {
    const m = await import('./oldLibraryRemoval.js');
    const lib = getFolderLibrary();
    if (!(await m.oldLibraryRemovable(lib))) { box.replaceChildren(say('info', 'There is no old library to remove here.')); return; }
    const used = await m.oldLibrarySize();
    const ul = el('ul', 'conv-notes');
    const what = used.files + used.audio ? `Removes your library from before the conversion: ${plural(used.files, 'file')} and ${plural(used.audio, 'recording')}, ${size(used.bytes)}.`
        : 'Removes what is left of your library from before the conversion.';
    for (const t of [what, ...(used.fonts ? ['Your SoundFonts are moved into your library folder first.'] : []),
        'Your new library, SoundFonts, the Classical tab archive and your settings are kept.']) ul.appendChild(el('li', '', t));
    box.replaceChildren(ul, actions(
        button('Remove the old library', async () => {
            running = true;
            box.replaceChildren(say('info', 'Removing the old library…'));
            let out;
            try { out = await m.removeOldLibrary(lib); } catch (err) { out = { ok: false, reason: err?.message || String(err) }; }
            running = false;
            if (out?.ok) { box.replaceChildren(say('done', `Removed. ${size(used.bytes)} freed. MajesticTab restarts.`)); setTimeout(() => globalThis.location.reload(), 1500); return; }
            box.replaceChildren(say('error', out?.reason === 'sync-running' ? 'A sync is running. Wait for it to finish, then try again.' : `The old library could not be removed completely: ${out?.reason}. Open this again to finish.`));
        }, { danger: true }),
        button('Keep it', keep, { primary: true })));
}
