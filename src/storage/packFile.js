// storage/packFile.js
// A .mpak on its way into the library. It can be hundreds of megabytes, more than a phone's web view can hold beside an open song,
// so it is read, checked and written in pieces.
import { asByteSource } from '../mpak/byteSource.js';
import { openPackIndex, packSummary } from '../mpak/pack.js';
import { sha256 } from '../utils/sha256.js';
import { CAPABILITIES, STREAM_CHUNK, writeChunks } from './contract.js';
import { hashChunks, hashStored } from './streamFiles.js';

const FAR_CHUNK = 8 << 20; // a store that does not stream is asked over the network: fewer, larger reads

/** The source of a pack given as `file` (a File, or anything with a name, a size and slice() or read()) or as `data` (its bytes). */
export const packSourceOf = ({ file = null, data = null }) => asByteSource(file || data);

async function* chunksOfSource(source) {
    for (let at = 0; at < source.size; at += STREAM_CHUNK) yield await source.read(at, Math.min(source.size, at + STREAM_CHUNK));
}

/** Whether the stored file `entry` ({ path, size }) has the same bytes as `source`. Neither is read when the sizes differ. */
export async function sameAsStored(store, entry, source) {
    if (entry.size != null && entry.size !== source.size) return false;
    const chunkSize = store.capabilities?.[CAPABILITIES.stream] ? STREAM_CHUNK : FAR_CHUNK;
    const [stored, given] = [await hashStored(store, entry.path, { chunkSize }), await hashChunks(chunksOfSource(source))];
    return stored.sha256 === given.sha256;
}

/** Writes the whole of `source` as one file. A store without streaming (a library on a server) takes it in one piece. */
export async function writeSource(store, path, source, options) {
    if (store.capabilities?.[CAPABILITIES.stream]) return writeChunks(store, path, chunksOfSource(source), options);
    return store.write(path, await source.read(0, source.size), options);
}

/**
 * The summary of a pack for song.json (`packSummary`), with every score in it read and checked, one at a time. Throws when a score is
 * missing or damaged, so that such a pack is not added. Null for a file that is not a pack this can open.
 */
export async function checkedPackSummary(source) {
    let pack, summary;
    try {
        pack = await openPackIndex(source);
        summary = await packSummary(source, { scores: false });
    } catch { return null; }
    const warnings = [];
    for (const score of pack.manifest.scores.flatMap((x) => [x, ...(x.alternates || [])])) {
        if (!score.path) continue;
        if (await sha256(await pack.file(score.path)) !== score.sha256) warnings.push(`score sha256 mismatch: ${score.path}`);
    }
    return { ...summary, warnings: [...warnings, ...summary.warnings] };
}
