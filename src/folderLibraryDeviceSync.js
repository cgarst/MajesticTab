// folderLibraryDeviceSync.js
// What a folder library sync carries besides songs, between the library tree and this device's own stores (decided 2026-11-28):
//   search providers   `_library/settings/search-providers.json` and this device's list (majestictab_tab_sources and its deleted markers), kept in
//                      step both ways with the existing merge. When the file is missing it is seeded once from this device's list and, read
//                      only, the old layout's profile.json in the same location. The old layout's profile.json is never written.
//   SoundFonts         `_library/soundfonts/`. In the app the folder is the SoundFont store itself (soundFontStore.js, decided 2026-11-30:
//                      `fontsInFolder`), so the sync carries them as files and nothing is copied here. A separate device store (`deps` without
//                      `fontsInFolder`, tests) is kept in step: a font added there goes into the folder, a font in the folder comes into it (its
//                      bytes when here, else listed as "in the cloud"), and a removal on one side reaches the other (`known` remembers which
//                      fonts were in both).
// No other setting syncs. `before` runs on this device's bytes before the tree sync, `after` once it is done.
import { PROVIDERS_PATH, parseProviders, serializeProviders, mergeProviders, newProviders, SOUNDFONT_DIR, fontFilePath, fontMetaPath, fontIdOfPath, serializeFontMeta, parseFontMeta } from './storage/librarySettings.js';
import { TAB_SOURCES_KEY, TAB_SOURCES_DELETED_KEY, readSourceList, readTombstones, defaultFirst } from './recordSync.js';
import { NotFoundError } from './storage/contract.js';

const KNOWN_FONTS_KEY = 'majestictab_library_soundfonts_known';
const dec = new TextDecoder(), enc = new TextEncoder();

/** This device's stores (browser); tests pass their own. */
export async function defaultDeviceDeps() {
    const sf = await import('./soundFontStore.js');
    const ls = () => globalThis.localStorage;
    return {
        getProviders: () => ({ sources: readSourceList(ls().getItem(TAB_SOURCES_KEY)), deleted: readTombstones(ls().getItem(TAB_SOURCES_DELETED_KEY)) }),
        setProviders: ({ sources, deleted }) => {
            ls().setItem(TAB_SOURCES_KEY, JSON.stringify(sources));
            ls().setItem(TAB_SOURCES_DELETED_KEY, JSON.stringify(deleted));
            try { globalThis.dispatchEvent?.(new CustomEvent('majestictab:tab-sources-changed')); } catch { /* no events here */ }
        },
        fontsInFolder: true,   // soundFontStore.js reads and writes the library folder
        listFonts: sf.listSoundFonts,
        fontData: sf.getSoundFontData,
        putFont: sf.putSoundFontRecord,
        deleteFont: sf.deleteSoundFont,
        selectedFontIds: sf.getSelectedSoundFontIds,
        known: { get: () => { try { return new Set(JSON.parse(ls().getItem(KNOWN_FONTS_KEY) || '[]')); } catch { return new Set(); } }, set: (ids) => { try { ls().setItem(KNOWN_FONTS_KEY, JSON.stringify([...ids].sort())); } catch { /* storage unavailable */ } } },
    };
}

const exists = async (store, path) => Boolean(await store.stat(path));
async function readText(store, path) { try { return dec.decode(await store.read(path)); } catch (err) { if (err instanceof NotFoundError || err?.name === 'NotFoundError') return null; throw err; } }
async function writeIfChanged(store, path, text) {
    const st = await store.stat(path);
    if (st) { if ((await readText(store, path)) === text) return false; await store.write(path, enc.encode(text), { ifVersion: st.version }); return true; }
    await store.write(path, enc.encode(text), { ifVersion: null });
    return true;
}

/** The old layout's search providers in `remote` (profile.json, read only), or null. */
async function oldLayoutProviders(remote) {
    if (!remote) return null;
    let doc;
    try { doc = JSON.parse(dec.decode(await remote.read('profile.json'))); } catch { return null; }
    const s = doc?.settings || {};
    if (s[TAB_SOURCES_KEY] === undefined && s[TAB_SOURCES_DELETED_KEY] === undefined) return null;
    return { sources: readSourceList(s[TAB_SOURCES_KEY]), deleted: readTombstones(s[TAB_SOURCES_DELETED_KEY]) };
}

/** The SoundFonts the tree describes: id -> meta (from `_library/soundfonts/<id>.json`, always kept on the device). */
async function treeFonts(store) {
    const out = new Map();
    for (const e of await store.list(SOUNDFONT_DIR)) {
        if (!/\.json$/i.test(e.path)) continue;
        const meta = parseFontMeta(await readText(store, e.path) || '');
        if (meta && fontIdOfPath(e.path) === meta.id) out.set(meta.id, meta);
    }
    return out;
}

/**
 * Before a tree sync, on this device's bytes (`raw`; `view` is the library's view, for removing a file kept in the cloud only):
 * the providers file merged with this device's list (seeded when missing), and this device's SoundFonts written into the folder; a font this
 * device removed is removed from the folder (the sync then removes it in the cloud).
 */
export async function beforeTreeSync({ raw, view = raw, remote = null, deps }) {
    // search providers
    const fileText = await readText(raw, PROVIDERS_PATH);
    const parsed = fileText ? parseProviders(fileText) : null;
    if (!parsed || !parsed.readOnly) {
        let doc = mergeProviders(null, parsed?.doc || newProviders(), deps.getProviders());
        if (!parsed) { const old = await oldLayoutProviders(remote); if (old) doc = mergeProviders(null, doc, old); }   // seeded once
        await writeIfChanged(raw, PROVIDERS_PATH, serializeProviders(doc));
    }
    // SoundFonts (a separate device store only: in the app the folder is the store)
    if (deps.fontsInFolder) return;
    const known = deps.known.get();
    const device = new Map((await deps.listFonts()).map((f) => [f.id, f]));
    const tree = await treeFonts(raw);
    for (const [id, f] of device) {
        if (tree.has(id) || f.inCloud) continue;
        const data = await deps.fontData(id);
        if (!data) continue;
        await raw.write(fontFilePath(id, f.name), new Uint8Array(data), { ifVersion: null }).catch(async (err) => { if (!(await exists(raw, fontFilePath(id, f.name)))) throw err; });
        await writeIfChanged(raw, fontMetaPath(id), serializeFontMeta(f));
    }
    for (const [id, meta] of tree) {
        if (device.has(id) || !known.has(id)) continue;   // new from another device: `after` brings it in
        // removed on this device since the last sync: removed from the folder, bytes (here or in the cloud only) and description
        await view.delete(`${SOUNDFONT_DIR}${meta.file}`).catch(() => {});
        await raw.delete(fontMetaPath(id)).catch(() => {});
        known.delete(id);
    }
    deps.known.set(known);
}

/**
 * After a tree sync: the providers file applied to this device's list, and the folder's SoundFonts brought into this device's store (bytes when
 * they are on the device, else listed as in the cloud); a font removed from the folder elsewhere is removed here.
 */
export async function afterTreeSync({ raw, deps }) {
    const parsed = parseProviders(await readText(raw, PROVIDERS_PATH) || '');
    if (parsed.doc && !parsed.readOnly) {
        const merged = mergeProviders(null, parsed.doc, deps.getProviders());
        const now = deps.getProviders();
        if (serializeProviders(newProviders(now.sources, now.deleted)) !== serializeProviders(merged)) {
            // The file lists providers by id; keep this device's order, with new ones at the end and the default first.
            const at = new Map(now.sources.map((s, i) => [s.id, i]));
            const sources = [...merged.sources].sort((a, b) => (at.get(a.id) ?? at.size) - (at.get(b.id) ?? at.size));
            deps.setProviders({ sources: defaultFirst(sources), deleted: merged.deleted });
        }
    }
    if (deps.fontsInFolder) return;   // the folder is the store: nothing to bring in
    const known = deps.known.get();
    const device = new Map((await deps.listFonts()).map((f) => [f.id, f]));
    const tree = await treeFonts(raw);
    for (const [id, meta] of tree) {
        const here = device.get(id);
        const path = `${SOUNDFONT_DIR}${meta.file}`;
        const bytes = await raw.stat(path) ? await raw.read(path) : null;
        if (!here || (here.inCloud && bytes)) await deps.putFont({ id, name: meta.name, size: meta.size, addedAt: meta.addedAt, data: bytes ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : null, inCloud: !bytes });
        known.add(id);
    }
    for (const [id] of device) if (!tree.has(id) && known.has(id)) { await deps.deleteFont(id); known.delete(id); }
    deps.known.set(known);
}

/** The SoundFont files this device keeps whole (online-only): the ones it has selected. */
export function keptFontPrefixes(deps) {
    return deps.selectedFontIds().filter((id) => id && id !== 'builtin').map((id) => `${SOUNDFONT_DIR}${id}.`);
}

/**
 * A SoundFont listed as in the cloud comes down when it is selected (download on demand), through the library (which brings a cloud-only file
 * down and records it). `onChange(cb)` is the SoundFont store's selection listener. Returns the work of one pass, for tests.
 */
export async function fetchSelectedFonts({ lib, deps }) {
    const selected = new Set(deps.selectedFontIds());
    const got = [];
    for (const f of await deps.listFonts()) {
        if (!f.inCloud || !selected.has(f.id)) continue;
        try {
            const meta = parseFontMeta(dec.decode(await lib.readFile(fontMetaPath(f.id))));
            if (!meta) continue;
            const bytes = await lib.readFile(`${SOUNDFONT_DIR}${meta.file}`);   // the download notices come from the library (folderLibrary:cloudFetch)
            await deps.putFont({ id: f.id, name: meta.name, size: meta.size, addedAt: meta.addedAt, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
            got.push(f.id);
        } catch (err) { console.warn('[soundfonts] a selected SoundFont could not be downloaded', err); }
    }
    return got;
}
export async function installSelectedFontFetch(lib) {
    const deps = await defaultDeviceDeps();
    const { onSoundFontSelectionChange } = await import('./soundFontStore.js');
    let busy = false;
    const run = async () => { if (busy || !lib?.enabled) return; busy = true; try { await fetchSelectedFonts({ lib, deps }); } finally { busy = false; } };
    onSoundFontSelectionChange(() => { run(); });
    return run;
}
