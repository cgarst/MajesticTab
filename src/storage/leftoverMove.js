// storage/leftoverMove.js
// Libraries converted before the search providers and SoundFonts had their own place (librarySettings.js) hold the earlier conversion's
// root profile.json and soundfonts/<id> files. Decided 2026-11-28: move their contents into the new places, check that each moved file reads
// back equal, and only then remove the root leftovers; a failed check removes nothing. It runs on this device's own library store only (never
// on a sync location: there the root profile.json and soundfonts/ belong to the old layout), once (the caller keeps a device-local done flag),
// and touches nothing else.
//   profile.json      its search providers (and deleted markers) are merged into _library/settings/search-providers.json
//   soundfonts/<id>   each font missing from _library/soundfonts/ is written there with its description (name, size, date from the profile's
//                     SoundFont list); a font already there with the same bytes is not written again; one there with other bytes keeps both
//                     where they are (nothing removed)
import { PROVIDERS_PATH, parseProviders, serializeProviders, mergeProviders, newProviders, SOUNDFONT_DIR, fontFilePath, fontMetaPath, serializeFontMeta, parseFontMeta } from './librarySettings.js';
import { readSourceList, readTombstones } from '../recordSync.js';
import { sha256 } from '../mpak/core/index.js';

const dec = new TextDecoder(), enc = new TextEncoder();
const OLD_FONT = /^soundfonts\/([^/]+)$/;
const parseJson = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

async function writeChecked(store, path, bytes) {
    const st = await store.stat(path);
    await store.write(path, bytes, { ifVersion: st ? st.version : null });
    const back = await store.read(path);
    if (back.length !== bytes.length || (await sha256(back)) !== (await sha256(bytes))) throw new Error(`${path} did not read back the same`);
}

/**
 * Plans and moves. Resolves { moved: [what], removed: [path], kept: [{ path, reason }], ok } where ok means every leftover was moved and
 * removed. `nothing: true` when there were no leftovers.
 */
export async function moveLeftovers(store) {
    const all = await store.list('');
    const profileEntry = all.find((e) => e.path === 'profile.json');
    const oldFonts = all.filter((e) => OLD_FONT.test(e.path));
    if (!profileEntry && !oldFonts.length) return { nothing: true, ok: true, moved: [], removed: [], kept: [] };
    const out = { moved: [], removed: [], kept: [], ok: false };
    const remove = [];
    let profile = null;
    if (profileEntry) {
        try { profile = JSON.parse(dec.decode(await store.read('profile.json'))); } catch { out.kept.push({ path: 'profile.json', reason: 'unreadable' }); }
    }
    try {
        // search providers
        if (profile) {
            const s = profile.settings || {};
            const theirs = newProviders(readSourceList(parseJson(s.majestictab_tab_sources) ?? []), readTombstones(parseJson(s.majestictab_tab_sources_deleted) ?? {}));
            const st = await store.stat(PROVIDERS_PATH);
            const parsed = st ? parseProviders(dec.decode(await store.read(PROVIDERS_PATH))) : null;
            if (parsed?.readOnly) out.kept.push({ path: 'profile.json', reason: 'the search provider file is from a newer version' });
            else {
                const merged = mergeProviders(null, parsed?.doc || newProviders(), theirs);
                await writeChecked(store, PROVIDERS_PATH, enc.encode(serializeProviders(merged)));
                out.moved.push(PROVIDERS_PATH);
                remove.push('profile.json');
            }
        }
        // SoundFonts
        const described = new Map((Array.isArray(profile?.soundFonts) ? profile.soundFonts : []).map((f) => [String(f.id), f]));
        const present = new Map();
        for (const e of await store.list(SOUNDFONT_DIR)) {
            if (!/\.json$/i.test(e.path)) continue;
            const meta = parseFontMeta(dec.decode(await store.read(e.path)));
            if (meta) present.set(meta.id, meta);
        }
        for (const e of oldFonts) {
            const id = OLD_FONT.exec(e.path)[1];
            const bytes = await store.read(e.path);
            const there = present.get(id);
            if (there) {
                const theirs = await store.read(`${SOUNDFONT_DIR}${there.file}`).catch(() => null);
                if (theirs && theirs.length === bytes.length && (await sha256(theirs)) === (await sha256(bytes))) { remove.push(e.path); continue; }   // already moved: no duplicate
                out.kept.push({ path: e.path, reason: 'a different font with this id is already in _library/soundfonts' });
                continue;
            }
            const d = described.get(id) || {};
            const meta = { id, name: d.name || `${id}.sf2`, size: bytes.length, addedAt: d.addedAt || 0 };
            await writeChecked(store, fontFilePath(id, meta.name), bytes);
            await writeChecked(store, fontMetaPath(id), enc.encode(serializeFontMeta(meta)));
            out.moved.push(fontFilePath(id, meta.name));
            remove.push(e.path);
        }
    } catch (err) {
        out.kept.push({ path: '', reason: err?.message || String(err) });
        return out;   // a failed check: nothing is removed
    }
    if (out.kept.length) return out;   // something stays: remove nothing, so the old copy is there to try again
    for (const p of remove) { await store.delete(p); out.removed.push(p); }
    out.ok = true;
    return out;
}
