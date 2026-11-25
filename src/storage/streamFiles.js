// storage/streamFiles.js
// Helpers for moving and checking files in pieces (contract.js: readChunks / writeChunks), so no step holds a whole file in memory.
import { readChunks } from './contract.js';
import { createSha256 } from './sha256Stream.js';

/** The chunks of a ReadableStream as an async iterable (a stream is not async-iterable everywhere); an early exit cancels the stream. */
export async function* chunksOf(readable) {
    const reader = readable.getReader();
    let finished = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) { finished = true; return; }
            yield value;
        }
    } finally {
        if (!finished) { try { await reader.cancel(); } catch { /* already closed */ } }
        try { reader.releaseLock(); } catch { /* still reading */ }
    }
}

/** Passes `chunks` on unchanged and feeds each to `hasher` (createSha256()) and to `onChunk`; `counter.size` ends as the byte count. */
export async function* tee(chunks, hasher, counter = { size: 0 }) {
    for await (const c of chunks) { hasher.update(c); counter.size += c.length; yield c; }
}

/** { size, sha256 } of a stored file, read in pieces. */
export async function hashStored(store, path, { chunkSize } = {}) {
    const h = createSha256();
    let size = 0;
    for await (const c of readChunks(store, path, { chunkSize })) { h.update(c); size += c.length; }
    return { size, sha256: h.digest() };
}

/** { size, sha256 } of any async iterable of chunks. */
export async function hashChunks(chunks) {
    const h = createSha256();
    let size = 0;
    for await (const c of chunks) { h.update(c); size += c.length; }
    return { size, sha256: h.digest() };
}
