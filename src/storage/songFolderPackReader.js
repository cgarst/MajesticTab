// storage/songFolderPackReader.js
// The default reader the runtime merge uses for a .mpak in a song folder: one range-read archive open (the same openMpak the app
// uses, through packStore's storeSource), turned into the small plain summary the merge works from. The merge takes the reader as an
// injected function, so tests and other callers can pass a fake; this one is for a real archive on a store. Unwired (stage 4).
//
// summary: { id, title, artist, scores: [{ id, sha256, format, path, externalPath, size, label, alternates: [{ id, sha256, format }] }],
//            recordings: [{ id, role, label, sources, stems, syncFrom, syncOffsetMs, sync: { <pack score id>: <sync file object> } }], warnings }
// It reads the manifest, the scores and the sync files, never audio (SPEC section 12) and never writes.
// A sync file that is a list of bar times (SPEC section 9.1) is passed through as-is and placed lazily when the song is opened or exported.
import { openMpak } from '../mpak/core/index.js';
import { flattenStemLayer } from '../mpak/stemLayer.js';
import { storeSource } from './packStore.js';

const decode = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

export function createPackSummaryReader({ open = openMpak } = {}) {
    return async function readPackSummary(store, { path, size }) {
        const opened = await open(storeSource(store, path, size));
        const m = opened.manifest;
        const warnings = [...opened.warnings];
        const scores = (m.scores || []).map((s) => ({
            id: s.id, sha256: s.sha256, format: s.format, path: s.path, externalPath: s.externalPath, size: s.size, label: s.label,
            startPage: s.startPage, endPage: s.endPage,
            alternates: (s.alternates || []).map((a) => ({ id: a.id, sha256: a.sha256, format: a.format })),
        }));
        const recordings = [];
        for (const r of flattenStemLayer(m.recordings || [])) {
            const sync = {};
            for (const [scoreId, syncPath] of Object.entries(r.sync || {})) {
                try {
                    const doc = JSON.parse(decode(await opened.file(syncPath)));
                    if (doc) sync[scoreId] = doc;
                } catch (e) { warnings.push(`${syncPath}: ${e.message}`); }
            }
            const { id, role, label, sources, stems, stem, stemOf, stemsComplete, syncFrom, syncOffsetMs } = r;
            recordings.push({ id, role, label, sources: sources || [], stems, stem, stemOf, stemsComplete, syncFrom, syncOffsetMs, sync });
        }
        return { id: m.id ?? null, title: m.song?.title, artist: m.song?.artist, scores, recordings, warnings };
    };
}
