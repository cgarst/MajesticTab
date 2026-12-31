// libraryPlaceUi.js
// Settings, Data management, "Library folder" (folder library): where this device keeps the folder library (libraryLocation.js), and moving it.
//   - The libraries opened before (libraryPlaces.js) are listed; one is open at a time, and the others can be switched to or taken off the list.
//   - In a folder: the folder's path. On the desktop, "Move folder" picks another folder and moves the library there; "Open another folder"
//     opens the library in another folder instead (nothing is copied; the library in the current folder stays where it is).
//   - On a phone: "Choose folder" picks any folder (the Files app on iOS, the system folder picker on Android) so a sync tool can keep it in step, and
//     "Use the default folder" goes back. Nothing is copied: the library in the folder left stays there. On iOS "Use iCloud Drive" opens the app's own
//     iCloud Drive folder (no picker); on a Mac it opens that folder as the desktop's library folder.
// A move copies and checks every file, switches, clears the old place, then reloads the app so the library opens from its new place. It
// can be cancelled between files (nothing is cleared then), and a second run picks up what was already copied.
import { getFolderLibrary } from './folderLibraryPath.js';
import { savedPlaces, activePlaceId, rememberActivePlace, openSavedPlace, forgetPlace, DEFAULT_PLACE_ID } from './libraryPlaces.js';

const el = (tag, cls = '', text = '') => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const isDesktop = () => !/iphone|ipad|android/i.test(navigator.userAgent || '') && !(navigator.maxTouchPoints > 1 && /macintosh/i.test(navigator.userAgent || ''));

// The first sentence of an error: the app's file access errors go on to list every permission that would have allowed the call
const shortReason = (r) => String(r || 'it could not finish').split(/\.\s/)[0].replace(/\.$/, '');

let running = false;

/**
 * Where the library is, in the words the device's file manager uses; '' when it is not known. A chosen phone folder goes by its name (an Android
 * one by its path, when its URI says it), iCloud Drive and the phone's own folders by where Finder or Files shows them, any other by its path.
 */
export function describeLibraryPlace(place, { userAgent = globalThis.navigator?.userAgent || '', touchPoints = globalThis.navigator?.maxTouchPoints || 0 } = {}) {
    if (!place?.root) return '';
    if (place.kind === 'saf-folder') {
        // the system's storage provider names a folder `<volume>:<path>` in its tree URI; other providers' ids are opaque
        const uri = String(place.uri?.uri || place.uri || '');
        const id = /\/\/com\.android\.externalstorage\.documents\/tree\/([^/]+)/.exec(uri)?.[1];
        let at = '';
        try { at = id ? decodeURIComponent(id) : ''; } catch { /* the name will do */ }
        const [volume, ...rest] = at.split(':');
        const path = rest.join(':').split('/').filter(Boolean);
        return path.length ? [volume === 'primary' ? 'Internal storage' : 'SD card', ...path].join(' > ') : place.name || place.root;
    }
    const cloud = /\/Mobile Documents\/iCloud~[^/]+\/Documents(?:\/(.*))?$/.exec(place.root);
    if (cloud) return ['iCloud Drive', 'MajesticTab', ...(cloud[1] || '').split('/').filter(Boolean)].join(' > ');
    if (place.name) return place.name;
    if (/android/i.test(userAgent) && place.root.startsWith('/data/')) return "MajesticTab's own storage on this device";
    const own = /\/Containers\/Data\/Application\/[^/]+\/Documents\/(.+)$/.exec(place.root);
    if (own && (/iphone|ipad|ipod/i.test(userAgent) || (touchPoints > 1 && /macintosh/i.test(userAgent)))) {
        return [/iphone|ipod/i.test(userAgent) ? 'On My iPhone' : 'On My iPad', 'MajesticTab', ...own[1].split('/')].join(' > ');
    }
    return place.root;
}

/**
 * What Delete all data does to the library at `place` (folderLibrary's place()): { deletesLibrary, note }. The library goes only where it is
 * in the app's private space: the browser store, or a phone's default folder. `lost` is the name of a chosen folder that cannot be reached.
 */
export function deletionPlan(place, { platform = null, remote = false, lost = null, ownDocuments = null, ...device } = {}) {
    // iOS empties the app's Documents folder, so a folder chosen inside it goes too. The same folder is spelled with and without /private.
    const plain = (p) => String(p || '').replace(/^\/private(?=\/)/, '');
    const inDocuments = Boolean(ownDocuments && place?.root) && `${plain(place.root)}/`.startsWith(`${plain(ownDocuments)}/`);
    const inApp = !remote && (place?.kind === 'app-storage' || (place?.kind === 'folder' && Boolean(platform) && (!place.chosen || inDocuments)));
    const where = describeLibraryPlace(place, device);
    const notTouched = lost === null ? '' : ` The folder you chose${lost ? `, ${lost},` : ''} cannot be reached now and is not touched.`;
    if (!place) return { deletesLibrary: false, note: `Library folders outside MajesticTab's own storage are not deleted.${notTouched}` };
    if (inApp) return { deletesLibrary: true, note: `Your library is in MajesticTab's own storage${platform && where && !where.startsWith("MajesticTab's own") ? ` (${where})` : ''}, so it is deleted too.${notTouched}` };
    const at = remote ? `${place.root} on the computer you are connected to` : where;
    return { deletesLibrary: false, note: `Your library is not deleted. It stays in ${at}, with its songs, tabs, audio and setlists, and MajesticTab opens it again afterwards. To remove it too, delete that folder yourself.` };
}

/** deletionPlan for this device's library. */
export async function libraryDeletionPlan() {
    const lib = getFolderLibrary();
    try { if (lib?.enabled && !lib.place?.()) await lib.refresh(); } catch { /* the general note */ }
    const [{ phonePlatform, phoneFolderState }, { isWebRemote }] = await Promise.all([import('./phoneLibraryFolder.js'), import('./libraryHere.js')]);
    const choice = await phoneFolderState().catch(() => null);
    const platform = phonePlatform();
    let ownDocuments = null;
    if (platform === 'ios') {
        // the default library folder is directly inside the app's Documents folder
        const { libraryFolderRoot } = await import('./libraryLocation.js');
        ownDocuments = await libraryFolderRoot(null).then((root) => root.replace(/\/[^/]+\/?$/, ''), () => null);
    }
    return deletionPlan(lib?.place?.() || null, { platform, ownDocuments, remote: isWebRemote(), lost: choice?.kind === 'lost' ? choice.name || '' : null });
}

/** The "Library folder" row's help text says where the library is; it keeps its general text while that is not known. */
export function showLibraryPlace(help) {
    const where = describeLibraryPlace(getFolderLibrary()?.place?.());
    if (help && where) help.textContent = where;
}

function button(label, onClick, { primary = false } = {}) {
    const b = el('button', primary ? 'btn btn-sm btn-theme-primary px-4' : 'btn btn-sm btn-theme-outline px-3', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
}
const actions = (...b) => { const d = el('div', 'conv-actions'); d.append(...b.filter(Boolean)); return d; };
const say = (kind, text) => { const s = el('div', `task-status task-status-${kind}`, text); s.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return s; };
const folderSummary = (found) => (found.library
    ? 'MajesticTab opens the library in that folder.'
    : found.empty
    ? 'That folder is empty, so MajesticTab starts a new library there.'
    : 'That folder has files but no MajesticTab library. Its folders show in your library as artists.');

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
    if (!loc.folderPlaceAvailable()) return;
    const { isWebRemote } = await import('./libraryHere.js');
    const server = await import('./libraryServer.js');
    if (!isWebRemote()) await rememberActivePlace();
    const connected = !isWebRemote() && server.libraryServer();
    // the advanced way, so a quiet link under the folder choices
    const serverLink = () => {
        if (isWebRemote()) return;
        const link = button('Connect to your own server', () => serverForm(box, server));
        link.className = 'conv-link';
        box.append(link);
    };
    box.append(el('p', 'conv-lead', connected ? `Your library is on a server: ${connected.label || 'your server'}.${connected.readOnly ? ' It is read-only.' : ''}`
        : place ? `Your library is in ${describeLibraryPlace(place) || 'the app'}.` : 'Your current library folder could not be read.'));
    const list = () => { if (!isWebRemote() && savedPlaces().length) box.append(placeList(box)); };
    if (isDesktop()) {
        const icloud = await import('./icloudDrive.js');
        list();
        box.append(actions(button('Open another folder', () => changeFolder(box, place)),
            connected ? button('Change server', () => serverForm(box, server)) : null,
            place && !connected ? button('Move folder', () => moveFolder(box, place)) : null,
            icloud.isIcloudDriveSupported() ? button('Use iCloud Drive', () => useIcloudOnDesktop(box, place, icloud)) : null));
        if (!connected) serverLink();
        return;
    }
    const phone = await import('./phoneLibraryFolder.js');
    const platform = phone.phonePlatform();
    if (!platform) return;
    const choice = connected ? { kind: 'server' } : await phone.phoneFolderState();
    if (choice.kind === 'lost') box.append(say('error', `The folder ${choice.name || 'you chose'} is not available${choice.reason ? `: ${shortReason(choice.reason)}` : ''}. MajesticTab is using the default folder. Choose the folder again, or keep the default.`));
    else if (place?.chosen) box.append(el('p', 'conv-sub', 'A sync tool can keep this folder in step. MajesticTab reads it again each time you come back to the app.'));
    const icloudNow = choice.kind === 'icloud';
    list();
    // with a list, the default folder is one of its rows
    const toDefault = (place?.chosen || choice.kind === 'lost') && !savedPlaces().length;
    box.append(actions(button('Choose folder', () => choosePhoneFolder(box, place, phone)),
        platform === 'ios' && !icloudNow ? button('Use iCloud Drive', () => choosePhoneFolder(box, place, phone, true)) : null,
        connected ? button('Change server', () => serverForm(box, server)) : null,
        toDefault ? button('Use the default folder', () => useDefault(box, phone)) : null));
    if (!connected) serverLink();
}

function field(label, type) {
    const wrap = el('label', 'conv-field', label);
    const input = el('input', 'form-control form-control-sm');
    Object.assign(input, { type, autocomplete: 'off', spellcheck: false });
    input.setAttribute('autocapitalize', 'off');
    wrap.append(input);
    return { wrap, input };
}

function serverForm(box, server) {
    const address = field('Server address', 'url'), key = field('Key', 'password');
    key.input.placeholder = 'Empty if the server allows reading without one';
    address.input.value = server.libraryServer()?.url || '';
    const status = el('div');
    const connect = button('Connect', () => form.requestSubmit(), { primary: true });
    const form = el('form', 'conv');
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        connect.disabled = true;
        status.replaceChildren(say('info', 'Connecting…'));
        try {
            const label = await server.connectLibraryServer({ url: address.input.value, key: key.input.value });
            box.replaceChildren(say('done', `MajesticTab restarts with the library on ${label}.`));
            restartInLibrary();
        } catch (err) {
            status.replaceChildren(say('error', `${shortReason(err?.message || err)}.`));
            connect.disabled = false;
        }
    });
    const help = el('a', 'conv-link', 'How to set up a server');
    Object.assign(help, { href: 'https://majestictab.zathu.net/guide/own-server.html', target: '_blank', rel: 'noopener noreferrer' });
    form.append(address.wrap, key.wrap, help, el('p', 'conv-notes', 'Keep the address and key private.'),
        actions(connect, button('Cancel', () => render(box.parentElement))), status);
    box.replaceChildren(form);
    address.input.focus();
}

/** What a listed library is called: a folder by where it is, a server by its name. */
const placeName = (p) => (p.kind === 'server' ? p.label || 'your server'
    : p.kind === 'folder' ? describeLibraryPlace({ kind: 'folder', root: p.path })
    : p.kind === 'saf' ? describeLibraryPlace({ kind: 'saf-folder', root: p.name, name: p.name, uri: p.uri })
    : p.name || 'Folder');

// The libraries to switch between: the default folder and those opened before
function placeList(box) {
    const active = activePlaceId();
    const group = el('div', 'lib-places');
    group.setAttribute('role', 'list');
    for (const p of [{ id: DEFAULT_PLACE_ID, kind: 'default' }, ...savedPlaces()]) {
        const name = p.kind === 'default' ? 'Default folder' : placeName(p);
        const row = el('div', 'lib-place');
        row.setAttribute('role', 'listitem');
        const open = el('button', 'lib-place-open');
        open.type = 'button';
        open.append(el('span', 'lib-place-name', name), el('span', 'lib-place-kind', p.id === active ? 'Open now' : p.kind === 'server' ? 'Server' : 'Folder'));
        if (p.id === active) { row.classList.add('is-active'); open.setAttribute('aria-current', 'true'); open.disabled = true; }
        else open.addEventListener('click', () => confirmSwitch(box, p, name));
        row.append(open);
        if (p.id !== active && p.kind !== 'default') {
            const forget = button('Remove', () => confirmForget(box, p, name));
            forget.className = 'conv-link';
            forget.setAttribute('aria-label', `Remove ${name} from the list`);
            row.append(forget);
        }
        group.append(row);
    }
    return group;
}

function confirmSwitch(box, p, name) {
    const open = async () => {
        try { await openSavedPlace(p.id, { phone: !isDesktop() }); } catch (err) {
            box.replaceChildren(say('error', `${shortReason(err?.message || err)}.`), actions(button('Back', () => render(box.parentElement))));
            return;
        }
        box.replaceChildren(say('done', `MajesticTab restarts with the library in ${name}.`));
        restartInLibrary();
    };
    box.replaceChildren(el('p', 'conv-lead', `Open the library in ${name}?`),
        actions(button('Cancel', () => render(box.parentElement)), button('Open', open, { primary: true })));
}

function confirmForget(box, p, name) {
    box.replaceChildren(el('p', 'conv-lead', `Remove ${name} from the list?`), el('p', 'conv-sub', 'The library itself is not deleted.'),
        actions(button('Cancel', () => render(box.parentElement)), button('Remove', async () => { await forgetPlace(p.id); render(box.parentElement); }, { primary: true })));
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
    const what = folderSummary(found);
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
        el('p', 'conv-sub', `${what}${icloud ? ' iCloud keeps it in step on your other Apple devices.' : ''}`),
        actions(button('Cancel', back), button(found.library || found.empty ? 'Open' : 'Open anyway', open, { primary: true })),
    );
}

async function useDefault(box, phone) {
    await phone.useDefaultPhoneFolder();
    box.replaceChildren(say('done', 'MajesticTab restarts with the library in the default folder.'));
    restartInLibrary();
}

// Mac: the app's iCloud Drive folder opens as the library folder, the same as a folder chosen with Open another folder
async function useIcloudOnDesktop(box, place, icloud) {
    const root = await icloud.getIcloudDriveRoot().catch(() => null);
    if (!root) { box.replaceChildren(say('error', icloud.ICLOUD_UNAVAILABLE_MESSAGE), actions(button('Back', () => render(box.parentElement)))); return; }
    if (root === place?.root) { box.replaceChildren(say('info', 'The library is in iCloud Drive already.'), actions(button('Back', () => render(box.parentElement)))); return; }
    await openDesktopFolder(box, place, root);
}

const pickFolder = (title) => globalThis.window.__TAURI__.dialog?.open?.({ directory: true, multiple: false, title }).catch(() => null);

// Opens the library in another folder: nothing is copied, and the library in the current folder stays there
async function changeFolder(box, place) {
    const picked = await pickFolder('Choose a library folder to open');
    if (!picked || picked === place?.root) return;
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
    const what = folderSummary(found);
    box.replaceChildren(
        el('p', 'conv-lead', `Open the library in ${found.root}?`),
        el('p', 'conv-sub', what),
        actions(button('Cancel', () => render(box.parentElement)), button(found.library || found.empty ? 'Open' : 'Open anyway', open, { primary: true })),
    );
}

// Moves the library into another folder: every file is copied and checked, then the current folder's library files are removed
async function moveFolder(box, place) {
    const picked = await pickFolder('Choose where to move the library');
    if (!picked || picked === place.root) return;
    box.replaceChildren(
        el('p', 'conv-lead', `Move your library from ${describeLibraryPlace(place)} to ${picked}?`),
        el('p', 'conv-sub', 'The app restarts when the move finishes.'),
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

function showFolderChoiceModal({ title, lead, detail, confirmLabel, onConfirm, onCancel, error }) {
    document.getElementById('libraryFolderChoiceModal')?.remove();
    const modal = el('div', 'theme-modal-backdrop');
    modal.id = 'libraryFolderChoiceModal';

    const card = el('div', 'theme-modal-card cm-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'libFolderChoiceTitle');

    const header = el('div', 'theme-modal-header');
    const titles = el('div', 'theme-modal-titles');
    const h = el('h5', 'modal-title mb-0 fs-6 fw-bold text-white', title);
    h.id = 'libFolderChoiceTitle';
    titles.append(h);
    const headerActions = el('div', 'theme-modal-actions');
    const closeBtn = el('button', 'brand-btn theme-modal-close-btn p-1 px-2');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.innerHTML = '<i class="bi-x-lg" aria-hidden="true"></i>';
    headerActions.append(closeBtn);
    header.append(titles, headerActions);

    const body = el('div', 'theme-modal-body cm-body');
    const footer = el('div', 'theme-modal-footer cm-footer');
    card.append(header, body, footer);
    modal.append(card);
    document.body.appendChild(modal);
    modal.style.display = 'flex';

    const opener = document.activeElement;
    let settled = false;
    const close = (fromCancel = true) => {
        if (modal.classList.contains('is-closing')) return;
        document.removeEventListener('keydown', onKey, true);
        modal.classList.add('is-closing');
        setTimeout(() => modal.remove(), 160);
        if (opener?.isConnected) opener.focus?.({ preventScroll: true });
        if (fromCancel && !settled) { settled = true; onCancel?.(); }
    };
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    }
    document.addEventListener('keydown', onKey, true);
    closeBtn.addEventListener('click', () => close(true));
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(true); });

    if (error) {
        body.replaceChildren(say('error', error));
        const okBtn = button('Close', () => close(true));
        footer.replaceChildren(okBtn);
        okBtn.focus({ preventScroll: true });
        return;
    }

    const leadEl = el('p', 'mb-0 fw-bold', lead);
    const detailEl = el('p', 'small text-muted mb-0', detail);
    body.replaceChildren(leadEl, detailEl);

    const cancelBtn = button('Cancel', () => close(true));
    const confirmBtn = button(confirmLabel, async () => {
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        closeBtn.disabled = true;
        try {
            const doneText = await onConfirm();
            settled = true;
            body.replaceChildren(say('done', doneText));
            footer.replaceChildren();
        } catch (err) {
            body.replaceChildren(say('error', err?.message || String(err)));
            const backBtn = button('Close', () => close(true));
            footer.replaceChildren(backBtn);
            closeBtn.disabled = false;
            backBtn.focus({ preventScroll: true });
        }
    }, { primary: true });
    footer.replaceChildren(cancelBtn, confirmBtn);
    confirmBtn.focus({ preventScroll: true });
}

/**
 * Opens the folder picker directly from "Other ways to get started" and asks for confirmation in a modal.
 */
export async function chooseSyncedLibraryFolder() {
    const lib = getFolderLibrary();
    const loc = await import('./libraryLocation.js');
    if (!loc.folderPlaceAvailable()) {
        const { showToast } = await import('./utils/toast.js');
        showToast('Choosing a library folder is only available in the MajesticTab app.', 'info');
        return;
    }
    if (!lib?.enabled) {
        const { showToast } = await import('./utils/toast.js');
        showToast('Restart MajesticTab, then try again. The folder library starts with the app.', 'info');
        return;
    }
    let place = lib.place();
    if (!place) {
        try { await lib.refresh(); } catch { /* ignore */ }
        place = lib.place();
    }

    if (isDesktop()) {
        const picked = await pickFolder('Choose a library folder to open');
        if (!picked) return;
        if (picked === place?.root) {
            const { showToast } = await import('./utils/toast.js');
            showToast('The library is in that folder already.', 'info');
            return;
        }
        let found;
        try { found = await loc.inspectLibraryFolder(picked); } catch (err) {
            showFolderChoiceModal({
                title: 'Could not open folder',
                error: `That folder could not be read: ${shortReason(err?.message || err)}.`,
            });
            return;
        }
        showFolderChoiceModal({
            title: 'Choose a synced library folder',
            lead: `Open the library in ${found.root}?`,
            detail: folderSummary(found),
            confirmLabel: found.library || found.empty ? 'Open' : 'Open anyway',
            onConfirm: async () => {
                loc.useLibraryFolder(picked);
                restartInLibrary();
                return `MajesticTab restarts with the library in ${found.root}.`;
            },
        });
        return;
    }

    const phone = await import('./phoneLibraryFolder.js');
    const platform = phone.phonePlatform();
    if (!platform) return;
    let out;
    try { out = await phone.pickPhoneFolder(); } catch (err) {
        showFolderChoiceModal({
            title: 'Could not open folder',
            error: `That folder could not be opened: ${shortReason(err?.message || err)}.`,
        });
        return;
    }
    if (out.cancelled) return;
    const { pick, found } = out;
    showFolderChoiceModal({
        title: 'Choose a synced library folder',
        lead: `Open the library in ${pick.name}?`,
        detail: folderSummary(found),
        confirmLabel: found.library || found.empty ? 'Open' : 'Open anyway',
        onCancel: () => { phone.abandonPhoneFolder(pick).catch(() => {}); },
        onConfirm: async () => {
            try {
                await phone.adoptPhoneFolder(pick);
            } catch (err) {
                throw new Error(`The folder could not be kept: ${shortReason(err?.message || err)}.`);
            }
            restartInLibrary();
            return `MajesticTab restarts with the library in ${pick.name}.`;
        },
    });
}
