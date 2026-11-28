// conversionPrompt.js
// The conversion at startup (decided 2026-11-28). A device whose old library has songs and is not converted yet sees a full-screen prompt instead of
// its library: the same steps as Settings, Data management, Convert this library (conversionUi.js), plus "Not now". Not now runs this start of the
// app in files-only mode (libraryHere.js: Open and Tools, nothing written) and leaves the old library untouched; the next start asks again.
// An old library with no songs is not asked about: the device starts in the new library. A browser without its library flag never gets here.
import { libraryHere, putConversionOff } from './libraryHere.js';

/** True when this device should convert: an unfinished conversion, or an old library with songs and no finished conversion. Reads only. */
export async function conversionNeeded(lib, { countOldSongs } = {}) {
    if (!lib?.enabled || !libraryHere()) return false;
    const ctx = await lib.conversionContext();
    const { conversionStatus } = await import('./storage/libraryConversion.js');
    const m = await conversionStatus(ctx.kv);
    if (m) return m.state !== 'done';
    const count = countOldSongs || (async () => (await (await import('./libraryStore.js')).getAllSongs()).length);
    return (await count()) > 0;
}

/** Shows the prompt over the app. Converting ends in "Open your library" (reloads into it); Not now reloads in files-only mode. */
export async function showConversionPrompt(lib) {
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
    title.textContent = 'Convert your library';
    const slot = document.createElement('div');
    body.append(title, slot);
    page.appendChild(body);
    document.body.appendChild(page);
    const reload = () => globalThis.location.reload();
    const { renderConversion } = await import('./conversionUi.js');
    await renderConversion(slot, () => {}, { prompt: { later: () => { putConversionOff(); reload(); }, done: reload } });
    page.querySelector('button')?.focus();
}

/** At startup, after the app is ready: asks when this device should convert. Never throws. */
export async function maybeShowConversionPrompt(lib) {
    try { if (await conversionNeeded(lib)) await showConversionPrompt(lib); } catch (err) { console.warn('[conversion] the prompt could not be shown', err); }
}
