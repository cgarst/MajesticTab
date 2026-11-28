// storage/cloudCopy.js
// The cloud hand-over, step 3 (decided 2026-11-28: copy in the cloud). When the converted tree goes up to a location that still holds the old
// layout, a file whose bytes are already there is copied on the service's side (contract.js `copy`) instead of uploaded. What the old layout
// holds, by content, without downloading anything but small manifests:
//   blobs/<sha256>.bin               the older backup layout: named by the sha256 of its bytes
//   packs/<id>/manifest.json         each pack in directory form lists its scores and audio files with sha256 and size (packStore.expectedFiles);
//                                    an entry counts only when the file is listed there with that size
//   soundfonts/<id>                  the old layout's SoundFonts, by id (the same ids as `_library/soundfonts/<id>.<ext>`; no hash is recorded, so
//                                    the size must match too, and the copy is checked by size and the service's content hashes as for any copy)
// Only the same store (one location) is ever a source: nothing is copied across services.
import { expectedFiles } from './packStore.js';

const BLOB = /^blobs\/([0-9a-f]{64})\.bin$/;
const MANIFEST = /^packs\/([^/]+)\/manifest\.json$/;

/** Uploads below this size are just sent: a copy costs a request or two either way. */
export const COPY_MIN_BYTES = 256 << 10;
/** A sync builds the index only when what it uploads adds up to this: reading every pack's manifest is worth it for a library, not for a song. */
export const COPY_PLAN_MIN_BYTES = 32 << 20;

/** sha256 -> { path, size } of every file the old layout in `remote` holds, and `.fonts`: SoundFont id -> { path, size }. Reads the listings and the pack manifests only. */
export async function buildCopySources(remote) {
    const sources = new Map();
    sources.fonts = new Map();
    let fonts = [];
    try { fonts = await remote.list('soundfonts/'); } catch { fonts = []; }
    for (const e of fonts) { const m = /^soundfonts\/([^/]+?)(?:\.sf[23])?$/i.exec(e.path); if (m) sources.fonts.set(m[1], { path: e.path, size: e.size }); }
    let blobs = [];
    try { blobs = await remote.list('blobs/'); } catch { blobs = []; }
    for (const e of blobs) { const m = BLOB.exec(e.path); if (m) sources.set(m[1], { path: e.path, size: e.size }); }
    let packs = [];
    try { packs = await remote.list('packs/'); } catch { packs = []; }
    const listed = new Map(packs.map((e) => [e.path, e]));
    for (const e of packs) {
        const m = MANIFEST.exec(e.path);
        if (!m) continue;
        let manifest;
        try { manifest = JSON.parse(new TextDecoder().decode(await remote.read(e.path))); } catch { continue; }
        let files;
        try { files = expectedFiles(manifest); } catch { continue; }
        for (const [rel, info] of files) {
            if (!info?.sha256) continue;
            const full = `packs/${m[1]}/${rel}`;
            const there = listed.get(full);
            if (!there || (info.size != null && Number(info.size) !== there.size)) continue;
            if (!sources.has(info.sha256)) sources.set(info.sha256, { path: full, size: there.size });
        }
    }
    return sources;
}
