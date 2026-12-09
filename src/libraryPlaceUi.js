// libraryPlaceUi.js
// Settings, Data management, "Library folder" (folder library): where this device keeps the folder library (libraryLocation.js), and moving it.
//   - In a folder: the folder's path. On the desktop, "Move folder" picks another folder and moves the library there; "Change folder" opens the
//     library in another folder instead (nothing is copied; the library in the current folder stays where it is).
//   - On a phone: "Choose folder" picks any folder (the Files app on iOS, the system folder picker on Android) so a sync tool can keep it in step, and
//     "Use the default folder" goes back. Nothing is copied: the library in the folder left stays there. On iOS "Use iCloud Drive" opens the app's own
//     iCloud Drive folder (no picker); on a Mac it opens that folder as the desktop's library folder.
//   - In a browser: that the library is in the browser's own storage.
// A move copies and checks every file, switches, clears the old place, then reloads the app so the library opens from its new place. It
// can be cancelled between files (nothing is cleared then), and a second run picks up what was already copied.
import { getFolderLibrary } from './folderLibraryPath.js';

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const isDesktop = () => !/iphone|ipad|android/i.test(navigator.userAgent || '') && !(navigator.maxTouchPoints > 1 && /macintosh/i.test(navigator.userAgent || ''));

// The first sentence of an error: the app's file access errors go on to list every permission that would have allowed the call
const shortReason = (r) => String(r || 'it could not finish').split(/\.\s/)[0].replace(/\.$/, '');

let running = false;

function button(label, onClick, { primary = false } = {}) {
    const b = el('button', primary ? 'btn btn-sm btn-theme-primary px-4' : 'btn btn-sm btn-theme-outline px-3', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
}
const actions = (...b) => { const d = el('div', 'conv-actions'); d.append(...b.filter(Boolean)); return d; };
const say = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };

/** Opens the task under its row, or closes it when it is open (and no move is running). */
export async function toggleLibraryPlaceTask(slot) {
    const { setTaskOpenState } = await import('./backupRestore.js');
    if (!slot) return;
    if (!slot.hidden) { if (!running) setTaskOpenState(null); return; }
    setTaskOpenState('libplace');
    await render(slot);
}

async function render(slot) {
    const box = el('div', 'conv');
    slot.replaceChildren(box);
    const lib = getFolderLibrary();
    const loc = await import('./libraryLocation.js');
    if (!lib?.enabled) { box.appendChild(say('info', 'Restart MajesticTab, then open this again. The folder library starts with the app.')); return; }
    let place = lib.place();   // known since startup: no rescan or file count, so the task shows right away
    if (!place) { try { await lib.refresh(); } catch { /* show the folder controls even when the current folder cannot be read */ } place = lib.place(); }   // the store is not open yet (only right after the app starts)
    if (!loc.folderPlaceAvailable()) {
        const kept = await loc.keepBrowserStorage();
        box.append(
            el('p', 'conv-lead', `This browser keeps your library in its own storage. In the MajesticTab app it lives in a folder you can open.`),
            el('p', 'conv-sub', kept === true ? 'The browser keeps it until you clear this site\'s data.' : 'The browser may clear it when space runs low or after weeks without a visit. Back it up, or use the app.'),
        );
        return;
    }
    box.append(el('p', 'conv-lead', place ? `Your library is in ${place.name || place.root}.` : 'Your current library folder could not be read.'));
    if (isDesktop()) {
        const icloud = await import('./icloudDrive.js');
        box.append(actions(button('Change folder', () => changeFolder(box, place)), place ? button('Move folder', () => moveFolder(box, place)) : null,
            icloud.isIcloudDriveSupported() ? button('Use iCloud Drive', () => useIcloudOnDesktop(box, place, icloud)) : null));
        return;
    }
    const phone = await import('./phoneLibraryFolder.js');
    if (!phone.phonePlatform()) return;
    const choice = await phone.phoneFolderState();
    if (choice.kind === 'lost') box.append(say('error', `The folder ${choice.name || 'you chose'} is not available${choice.reason ? `: ${shortReason(choice.reason)}` : ''}. MajesticTab is using the default folder. Choose the folder again, or keep the default.`));
    else if (place?.chosen) box.append(el('p', 'conv-sub', 'A sync tool can keep this folder in step. MajesticTab reads it again each time you come back to the app.'));
    const icloudNow = choice.kind === 'icloud';
    box.append(actions(button('Choose folder', () => choosePhoneFolder(box, place, phone)), icloudNow ? null : button('Use iCloud Drive', () => choosePhoneFolder(box, place, phone, true)), (place?.chosen || choice.kind === 'lost') ? button('Use the default folder', () => useDefault(box, phone)) : null));
}

const restartInLibrary = () => setTimeout(() => {
    try { globalThis.history?.replaceState?.(null, '', '#library'); } catch {
        try { globalThis.location.hash = '#library'; } catch { /* ignore */ }
    }
    globalThis.location.reload();
}, 1500);

// Phones: the system picker, then what is in the folder, then a confirmation; the library restarts in the folder
async function choosePhoneFolder(box, place, phone, icloud = false) {
    let out;
    try { out = await (icloud ? phone.inspectIcloudFolder() : phone.pickPhoneFolder()); } catch (err) {
        box.replaceChildren(say('error', `${icloud ? 'iCloud Drive' : 'That folder'} could not be opened: ${shortReason(err?.message || err)}.`), actions(button('Back', () => render(box.parentElement))));
        return;
    }
    if (out.cancelled) return;
    const { pick, found } = out;
    const what = found.library ? 'MajesticTab opens the library in that folder.'
        : found.empty ? 'That folder is empty, so MajesticTab starts a new library there.'
        : 'That folder has files but no MajesticTab library. Its folders show in your library as artists.';
    const back = async () => { await phone.abandonPhoneFolder(pick).catch(() => {}); render(box.parentElement); };
    const open = async () => {
        try { await phone.adoptPhoneFolder(pick); } catch (err) {
            box.replaceChildren(say('error', `The folder could not be kept: ${shortReason(err?.message || err)}.`), actions(button('Back', back)));
            return;
        }
        box.replaceChildren(say('done', `MajesticTab restarts with the library in ${pick.name}.`));
        restartInLibrary();
    };
    box.replaceChildren(
        el('p', 'conv-lead', `Open the library in ${pick.name}?`),
        el('p', 'conv-sub', `${what} Nothing is copied, and ${place ? `the library in ${place.name || place.root}` : 'your previous library'} stays there; choose it again here to go back.${icloud ? ' iCloud keeps it in step on your other Apple devices.' : ''}`),
        actions(button('Cancel', back), button(found.library || found.empty ? 'Open' : 'Open anyway', open, { primary: true })),
    );
}

async function useDefault(box, phone) {
    await phone.useDefaultPhoneFolder();
    box.replaceChildren(say('done', 'MajesticTab restarts with the library in the default folder. The folder you chose keeps its files.'));
    restartInLibrary();
}

// Mac: the app's iCloud Drive folder opens as the library folder, the same as a folder chosen with Change folder
async function useIcloudOnDesktop(box, place, icloud) {
    const root = await icloud.getIcloudDriveRoot().catch(() => null);
    if (!root) { box.replaceChildren(say('error', icloud.ICLOUD_UNAVAILABLE_MESSAGE), actions(button('Back', () => render(box.parentElement)))); return; }
    if (root === place.root) { box.replaceChildren(say('info', 'The library is in iCloud Drive already.'), actions(button('Back', () => render(box.parentElement)))); return; }
    await openDesktopFolder(box, place, root);
}

const pickFolder = (title) => globalThis.window.__TAURI__.dialog?.open?.({ directory: true, multiple: false, title }).catch(() => null);

// Opens the library in another folder: nothing is copied, and the library in the current folder stays there
async function changeFolder(box, place) {
    const picked = await pickFolder('Choose a library folder to open');
    if (!picked || picked === place.root) return;
    await openDesktopFolder(box, place, picked);
}

async function openDesktopFolder(box, place, picked) {
    const loc = await import('./libraryLocation.js');
    let found;
    try { found = await loc.inspectLibraryFolder(picked); } catch (err) {
        box.replaceChildren(say('error', `That folder could not be read: ${shortReason(err?.message || err)}.`), actions(button('Back', () => render(box.parentElement))));
        return;
    }
    const open = () => {
        loc.useLibraryFolder(picked);
        box.replaceChildren(say('done', `MajesticTab restarts with the library in ${found.root}.`));
        restartInLibrary();
    };
    const what = found.library ? 'MajesticTab opens the library in that folder.'
        : found.empty ? 'That folder is empty, so MajesticTab starts a new library there.'
        : 'That folder has files but no MajesticTab library. Its folders show in your library as artists.';
    box.replaceChildren(
        el('p', 'conv-lead', `Open the library in ${found.root}?`),
        el('p', 'conv-sub', `${what} Nothing is copied, and your library stays in ${place.root}; choose it again here to go back.`),
        actions(button('Cancel', () => render(box.parentElement)), button(found.library || found.empty ? 'Open' : 'Open anyway', open, { primary: true })),
    );
}

// Moves the library into another folder: every file is copied and checked, then the current folder's library files are removed
async function moveFolder(box, place) {
    const picked = await pickFolder('Choose where to move the library');
    if (!picked || picked === place.root) return;
    box.replaceChildren(
        el('p', 'conv-lead', `Move your library from ${place.root} to ${picked}?`),
        el('p', 'conv-sub', 'Every file is copied and checked first. The old folder\'s library files are removed only after that, and the app restarts in the new place.'),
        actions(button('Cancel', () => render(box.parentElement)), button('Move', () => move(box, picked), { primary: true })),
    );
}

async function move(box, toFolder) {
    const loc = await import('./libraryLocation.js');
    const lib = getFolderLibrary();
    if (!lib.localStore()) await lib.refresh();   // the store must be open
    if (!lib.localStore()) { box.appendChild(say('error', 'Your library is not open yet. Try again in a moment.')); return; }
    let stop = false;
    const label = el('span', 'task-progress-label', 'Copying your library…');
    const detail = el('span', 'task-progress-detail', '');
    const fill = el('div', 'task-progress-fill');
    const track = el('div', 'task-progress-track'); track.setAttribute('role', 'progressbar'); track.append(fill);
    const bar = el('div', 'task-progress'); const text = el('div', 'task-progress-text'); text.append(label, detail); bar.append(text, track);
    const cancel = button('Cancel', () => { stop = true; cancel.disabled = true; label.textContent = 'Stopping after this file…'; });
    box.replaceChildren(bar, actions(cancel));
    running = true;
    let out;
    try {
        out = await loc.moveLibrary({
            from: lib.localStore(), toFolder,
            shouldStop: () => stop,
            onProgress: ({ done, total, bytes: b, totalBytes }) => {
                detail.textContent = `${done.toLocaleString()} of ${total.toLocaleString()} · ${size(b)} of ${size(totalBytes)}`;
                fill.style.transform = `scaleX(${totalBytes ? b / totalBytes : done / Math.max(1, total)})`;
            },
        });
    } catch (err) { out = { ok: false, problem: { reason: err?.message || String(err) } }; }
    running = false;
    if (out?.ok) {
        box.replaceChildren(say('done', `Moved ${plural(out.total, 'file')} into ${out.root}.${out.clearFailed ? ' The old copy could not be removed; it is no longer used.' : ''} MajesticTab restarts in the new place.`));
        restartInLibrary();
        return;
    }
    const why = out?.stopped ? 'Stopped. Nothing was removed; the library stays where it was. Moving again picks up where this stopped.'
        : out?.reason === 'same-folder' ? 'That is the folder the library is in already.'
        : `The move stopped${out?.problem?.path ? ` at ${out.problem.path}` : ''}: ${shortReason(out?.problem?.reason)}. Nothing was removed; the library stays where it was.`;
    box.replaceChildren(say(out?.stopped ? 'info' : 'error', why), actions(button('Back', () => render(box.parentElement))));
}
