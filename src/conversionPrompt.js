// conversionPrompt.js
// The conversion at startup (decided 2026-11-28). A device whose old library has songs and is not converted yet sees a full-screen prompt instead of
// its library: the same steps as Settings, Data management, Convert this library (conversionUi.js), plus "Not now". Not now runs this start of the
// app in files-only mode (libraryHere.js: Open and Tools, nothing written) and leaves the old library untouched; the next start asks again.
// An old library with no songs is not asked about: the device starts in the new library. A browser without its library flag never gets here.
// The cloud hand-over, step 1 (storage/conversionMarker.js): a device with a sync location first looks there for the marker another device left
// after converting. When it is there (and this device has not converted, and has an old library with songs), the prompt offers to download that library
// in place of converting this one. A device with no old songs is not prompted at all: its library comes by sync. The look is bounded by a timeout; offline, no location, or no answer in time means the usual prompt.
import { libraryHere, putConversionOff } from './libraryHere.js';

const REMOTE_TIMEOUT_MS = 5000;
const withTimeout = (p, ms) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

/** This device's sync location, opened without asking anything: { remote, location } or null (none set, offline, or not ready). */
export async function openSyncLocation() {
    if (globalThis.navigator?.onLine === false) return null;
    const backend = await import('./syncBackend.js');
    const target = backend.getTarget();
    if (!target) return null;
    const opened = await backend.openSyncStore(target, { interactive: false });
    if (opened?.status !== 'ready' || !opened.store) return null;
    return { remote: opened.store, location: `${target}|${opened.store.location}` };   // the same key as the sync screens (baseline of that location)
}

/**
 * What the startup prompt shows, or null for no prompt. Reads only.
 *   { kind: 'convert' }                                       convert this device's old library (or continue / undo an unfinished conversion)
 *   { kind: 'download', marker, remote, location }            download the library another device converted (remote null: an unfinished download
 *                                                             whose location cannot be reached now)
 * deps (tests): countOldSongs, openRemote, timeoutMs
 */
export async function conversionPromptState(lib, { countOldSongs, openRemote = openSyncLocation, timeoutMs = REMOTE_TIMEOUT_MS } = {}) {
    if (!lib?.enabled || !libraryHere()) return null;
    const ctx = await lib.conversionContext();
    const core = await import('./storage/libraryConversion.js');
    const m = await core.conversionStatus(ctx.kv);
    if (m?.state === 'done') return null;
    if (m && m.source !== 'download') return { kind: 'convert' };   // an unfinished conversion of this device's own library
    // Look in the cloud: an unfinished download, or no conversion yet
    let place = null, marker = null;
    try {
        place = await withTimeout(Promise.resolve().then(openRemote), timeoutMs);
        if (place?.remote) marker = await withTimeout((await import('./storage/conversionMarker.js')).readConversionMarker(place.remote), timeoutMs);
    } catch (err) { console.warn('[conversion] the sync location could not be read; the usual prompt is shown', err); place = null; marker = null; }
    if (m) return { kind: 'download', marker: marker || m.marker || null, remote: place?.remote || null, location: place?.location || m.location || '' };
    // This prompt migrates an old library. A device with no old songs (a new install, whose library comes by sync, for example from the empty
    // start screen) has nothing to migrate, and is not asked about a library another device converted.
    const count = countOldSongs || (async () => (await (await import('./libraryStore.js')).getAllSongs()).length);
    if ((await count()) === 0) return null;
    // Another device converted: download it. Also when the new library already has files (a sync brought them, for example after an undo of a
    // download): the download is a sync and a record, so the device gets the same library and the prompt is settled; converting is never offered
    // on top of a library the cloud already holds.
    if (marker && place?.remote) return { kind: 'download', marker, remote: place.remote, location: place.location };
    return { kind: 'convert' };
}

/** True when the startup prompt has something to show. Reads only. */
export async function conversionNeeded(lib, deps = {}) {
    return Boolean(await conversionPromptState(lib, deps));
}

/** Shows the prompt over the app. Converting or downloading ends in "Open your library" (reloads into it); Not now reloads in files-only mode. */
export async function showConversionPrompt(lib, state = { kind: 'convert' }) {
    if (document.getElementById('conversionPrompt')) return;
    const page = document.createElement('div');
    page.id = 'conversionPrompt';
    page.className = 'conv-prompt';
    page.setAttribute('role', 'dialog');
    page.setAttribute('aria-modal', 'true');
    page.setAttribute('aria-labelledby', 'conversionPromptTitle');
    const body = document.createElement('div');
    body.className = 'conv-prompt-body';
    const title = document.createElement('h1');
    title.id = 'conversionPromptTitle';
    title.textContent = state.kind === 'download' ? 'Download your library' : 'Convert your library';
    const slot = document.createElement('div');
    body.append(title, slot);
    page.appendChild(body);
    document.body.appendChild(page);
    const reload = () => globalThis.location.reload();
    const { renderConversion } = await import('./conversionUi.js');
    await renderConversion(slot, () => {}, { prompt: { later: () => { putConversionOff(); reload(); }, done: reload, download: state.kind === 'download' ? state : null } });
    page.querySelector('button')?.focus();
}

/** At startup, after the app is ready: asks when this device should convert or download. Never throws. */
export async function maybeShowConversionPrompt(lib) {
    try {
        const state = await conversionPromptState(lib);
        if (state) await showConversionPrompt(lib, state);
    } catch (err) { console.warn('[conversion] the prompt could not be shown', err); }
}
