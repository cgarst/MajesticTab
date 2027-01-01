// mpak/pack.js
// The page's way to the .mpak code, which is written once, in Rust (build/tauri/library-read: zip.rs, zip_write.rs, check.rs, mpak.rs) and
// built as the WebAssembly module beside this file (pack.wasm: build/tauri/build-pack-wasm.mjs; the module's side is wasm.rs, whose header
// has how a request and its answer look). This file reads the bytes the Rust asks for, so a large pack is read by range and never held
// whole, and puts its answers into the shapes the app uses. The same code serves the app's other ZIP files: rigs and backups.
//
// A ByteSource is what reading needs from outside: { size: number, read(start, end): Promise<Uint8Array> }, the bytes in [start, end).
// A browser wraps a Blob or File, the app a ranged file read, node a file handle.
//
// Everything that reads or writes is async. The few synchronous functions (checkEntryName, placeBarTimes, an opened pack's sync and beats)
// need the module to be loaded already: it is once anything async here has run, or after `await packReady()`.

/** The media type of a .mpak file. It is not written inside the archive. */
export const MEDIA_TYPE = 'application/vnd.mpak+zip';

/** Score format -> the anchor type of its sync points. Filled from the module when it loads. */
export const ANCHOR = {};

export class MpakError extends Error {}

const CHUNK = 1 << 20;
const RANGES_AT_ONCE = 64;
const WASM = new URL('./pack.wasm', import.meta.url);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const isBytes = (d) => d instanceof Uint8Array;

let compiled = null;
let shared = null;
let loading = null;

/** One instance of the module: its memory is that of the work it is made for, and goes with it. */
class Pack {
    constructor(instance) { this.wasm = instance.exports; }

    /** Sends a request with `parts` as its bytes: { answer, bytes }. */
    call(request, parts = []) {
        // half a surrogate pair (a title cut in the middle of an emoji) is not text the module takes
        const json = encoder.encode(JSON.stringify(request).replace(/\\(\\|ud[89a-f][0-9a-f]{2})/g, (m, x) => (x === '\\' ? m : '\\ufffd')));
        const length = parts.reduce((n, p) => n + p.length, 4 + json.length);
        let out;
        try {
            const at = this.wasm.mt_alloc(length) >>> 0;
            const buffer = this.wasm.memory.buffer;
            new DataView(buffer).setUint32(at, json.length, true);
            let q = at + 4;
            for (const part of [json, ...parts]) {
                new Uint8Array(buffer, q, part.length).set(part);
                q += part.length;
            }
            out = this.wasm.mt_call(at, length) >>> 0;
        } catch (err) {
            throw new MpakError(`the pack could not be processed: ${err.message}`);   // out of memory
        }
        const memory = this.wasm.memory.buffer;
        const view = new DataView(memory, out);
        const total = view.getUint32(0, true), jsonLength = view.getUint32(4, true);
        const answer = JSON.parse(decoder.decode(new Uint8Array(memory, out + 8, jsonLength)));
        return { answer, bytes: new Uint8Array(memory.slice(out + 8 + jsonLength, out + 4 + total)) };
    }

    /** A request that reads nothing: its `ok` and bytes, or its error thrown. */
    ask(request, parts) {
        const { answer, bytes } = this.call(request, parts);
        if (answer.error !== undefined) throw new MpakError(answer.error);
        return { ok: answer.ok, bytes };
    }

    /** A request that reads `source`: asked again each time with the ranges it needed. */
    async read(request, source) {
        let failure = null;
        for (;;) {
            const { answer, bytes } = this.call({ ...request, size: source.size });
            if (answer.need) {
                for (let i = 0; i < answer.need.length; i += RANGES_AT_ONCE) {
                    const ranges = answer.need.slice(i, i + RANGES_AT_ONCE);
                    const results = await Promise.allSettled(ranges.map(([start, end]) => readExact(source, start, end)));
                    const fed = [], data = [];
                    results.forEach((result, k) => {
                        const [start] = ranges[k];
                        if (result.status === 'fulfilled') {
                            fed.push([start, result.value.length]);
                            data.push(result.value);
                        } else {
                            failure ??= result.reason;
                            this.ask({ op: 'fail', start, message: String(result.reason?.message || result.reason) });
                        }
                    });
                    this.ask({ op: 'feed', ranges: fed }, data);
                }
                continue;
            }
            if (answer.error !== undefined) {
                // a read that failed and stopped the whole thing is the source's error, as it was
                if (failure && answer.error === String(failure.message || failure)) throw failure;
                throw new MpakError(answer.error);
            }
            return { ok: answer.ok, bytes };
        }
    }
}

async function load() {
    const fs = globalThis.process?.getBuiltinModule?.('node:fs');   // the node tests: there is no fetch of a file
    let bytes;
    if (WASM.protocol === 'file:' && fs) {
        bytes = fs.readFileSync(WASM);
    } else {
        const response = await fetch(WASM);
        if (!response.ok) throw new MpakError(`the pack code could not be loaded (HTTP ${response.status})`);
        bytes = await response.arrayBuffer();
    }
    compiled = await WebAssembly.compile(bytes);
    shared = new Pack(await WebAssembly.instantiate(compiled));
    const { ok } = shared.ask({ op: 'constants' });
    Object.assign(ANCHOR, ok.anchor);
}

/** Loads the module. */
export function packReady() {
    loading ??= load().catch((err) => { loading = null; throw err; });
    return loading;
}

async function newPack() {
    await packReady();
    return new Pack(await WebAssembly.instantiate(compiled));
}

function ready() {
    if (!shared) throw new Error('the pack code is not loaded yet (await packReady())');
    return shared;
}

export const bytesSource = (bytes) => ({
    size: bytes.length,
    read: async (start, end) => bytes.subarray(start, Math.min(end, bytes.length)),
});

/** Reads [start, end) and fails if the source returned fewer bytes than asked for. */
export async function readExact(source, start, end) {
    const out = await source.read(start, end);
    if (out.length !== end - start) throw new Error(`short read at ${start}: wanted ${end - start} bytes, got ${out.length}`);
    return out;
}

function join(chunks) {
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
    return out;
}

/** Throws MpakError for a name an archive entry may not have. */
export function checkEntryName(name) {
    ready().ask({ op: 'checkName', name });
}

/**
 * A pack's manifest and the names in it, `{ manifest, entries, file(path, maxSize) }`, without its scores. `openMpak` reads and
 * checks every score, which for a pack of large PDFs is hundreds of megabytes: use this where the scores are not what is wanted.
 */
export async function openPackIndex(source) {
    const entries = new Map((await readDirectory(source)).map((e) => [e.name, e]));
    const file = async (path, maxSize) => {
        const entry = entries.get(path);
        if (!entry) throw new MpakError(`missing entry ${path}`);
        return readEntry(source, entry, { maxSize });
    };
    const bytes = await file('manifest.json', shared.ask({ op: 'constants' }).ok.limits.maxManifest);
    const manifest = JSON.parse(decoder.decode(bytes));
    if (manifest?.version > 1) throw new MpakError(`unsupported version ${manifest.version}`);
    const errors = shared.ask({ op: 'validateManifest' }, [bytes]).ok;
    if (errors.length) throw new MpakError(`invalid manifest:\n  ${errors.join('\n  ')}`);
    return { manifest, entries: [...entries.keys()], file };
}

/**
 * The central directory of the archive in `source`: [{name, method, crc, csize, usize, offset, dataStart}]. Reads the end of the archive,
 * the directory, and 30 bytes at each entry's local header. `limits` overrides the pack limits (maxEntries, maxRatio, maxDirectory, ...).
 */
export async function readDirectory(source, limits) {
    const pack = await newPack();
    return (await pack.read({ op: 'directory', limits }, source)).ok;
}

/** The archive byte range of a Stored entry, or null for a compressed one. Nothing is read. */
export function entryRange(e) {
    return e.method === 0 ? { start: e.dataStart, end: e.dataStart + e.csize } : null;
}

/** Reads one entry whole, checks its size and CRC-32. `maxSize` caps the output; deflate output is also capped by the ratio. */
export async function readEntry(source, e, { maxSize = Infinity, limits } = {}) {
    const pack = await newPack();
    const { stored } = pack.ask({ op: 'decoder', entry: e, maxSize: Number.isFinite(maxSize) ? maxSize : null, limits }).ok;
    const raw = await readExact(source, e.dataStart, e.dataStart + e.csize);
    const out = [];
    for (let at = 0; at < raw.length; at += CHUNK) out.push(pack.ask({ op: 'push' }, [raw.subarray(at, at + CHUNK)]).bytes);
    pack.ask({ op: 'finish' });
    return stored ? raw.slice() : join(out);
}

/**
 * Streams one entry in chunks, so a large entry is never held whole. Inflated output is counted as it is produced and the stream errors
 * past the ratio cap; the size and CRC-32 are checked when the stream ends. To play a Stored entry without copying it, use entryRange and
 * read the range from the source instead.
 */
export function entryStream(source, e, { limits } = {}) {
    let pack, stored;
    let at = e.dataStart;
    const end = e.dataStart + e.csize;
    return new ReadableStream({
        async start() {
            pack = await newPack();
            ({ stored } = pack.ask({ op: 'decoder', entry: e, limits }).ok);
        },
        async pull(controller) {
            // a pull must give something or close: a piece of compressed data may inflate to nothing yet
            for (;;) {
                if (at >= end) {
                    pack.ask({ op: 'finish' });
                    controller.close();
                    return;
                }
                const next = Math.min(end, at + (stored ? CHUNK : CHUNK >> 2));
                const chunk = await readExact(source, at, next);
                at = next;
                const { bytes } = pack.ask({ op: 'push' }, [chunk]);
                const out = stored ? chunk : bytes;
                if (out.length) { controller.enqueue(out); return; }
            }
        },
    });
}

/**
 * Plans an archive as a list of parts, without building it in memory.
 * files: [{ name, data, store? }] in the order to write. `data` is a Uint8Array, or `{ source, start?, end? }` for a range of a
 * ByteSource (written Stored; its CRC-32 is computed in one pass over the source, and it is not copied).
 * Returns { parts, size }: each part is a Uint8Array, or `{ source, start, end }` for a range to copy from a source.
 * Uses ZIP64 where the format requires it. `zip64Threshold` exists so tests can force ZIP64 on small data.
 */
export async function zipParts(files, { unchecked = false, zip64Threshold } = {}) {
    const pack = await newPack();
    const parts = [], central = [];
    let offset = 0;
    const push = (p) => { parts.push(p); offset += isBytes(p) ? p.length : p.end - p.start; };
    const crc32 = (bytes, crc) => pack.ask({ op: 'crc32', crc }, [bytes]).ok;
    for (const f of files) {
        const name = encoder.encode(f.name);
        const request = { op: 'zipEntry', nameLength: name.length, store: Boolean(f.store), unchecked, offset, threshold: zip64Threshold };
        const given = [name];
        let body;
        if (!isBytes(f.data)) {
            const start = f.data.start ?? 0, end = f.data.end ?? f.data.source.size;
            body = { source: f.data.source, start, end };
            let crc = 0;
            for (let at = start; at < end; at += CHUNK) crc = crc32(await readExact(f.data.source, at, Math.min(end, at + CHUNK)), crc);
            Object.assign(request, { crc, size: end - start });
        } else {
            body = f.data;
            if (f.store || !f.data.length) {
                // written as it is, so it is not copied into the module whole
                let crc = 0;
                for (let at = 0; at < f.data.length; at += CHUNK) crc = crc32(f.data.subarray(at, at + CHUNK), crc);
                Object.assign(request, { crc, size: f.data.length });
            } else {
                given.push(f.data);
            }
        }
        const { ok, bytes } = pack.ask(request, given);
        const slice = ([at, length]) => bytes.subarray(at, at + length);
        push(slice(ok.local));
        push(ok.body ? slice(ok.body) : body);
        central.push(slice(ok.central));
    }
    const directory = join(central);
    const cdOffset = offset;
    push(directory);
    push(pack.ask({ op: 'zipEnd', count: files.length, cdSize: directory.length, cdOffset, threshold: zip64Threshold }).bytes);
    return { parts, size: offset };
}

/** Joins parts into one Uint8Array. For small archives, tests and tools; a large archive is written part by part instead. */
export async function concatParts(parts) {
    const chunks = [];
    for (const p of parts) chunks.push(isBytes(p) ? p : await readExact(p.source, p.start, p.end));
    return join(chunks);
}

/**
 * Builds a bundle as parts (see zipParts), without holding the audio in memory.
 * `files` is a Map or object of archive path -> Uint8Array | { source, start?, end? } (score, audio, sync).
 * The caller puts the score's `format` and `sha256` in `manifest`.
 */
export async function buildMpak(manifest, files, { zip64Threshold } = {}) {
    await packReady();
    const written = encoder.encode(JSON.stringify(manifest, null, 2) + '\n');
    const errors = shared.ask({ op: 'validateManifest' }, [written]).ok;
    if (errors.length) throw new MpakError(`invalid manifest:\n  ${errors.join('\n  ')}`);
    const list = [{ name: 'manifest.json', data: written }];
    for (const [name, data] of files instanceof Map ? files : Object.entries(files))
        list.push({ name, data, store: name.startsWith('audio/') });
    return zipParts(list, { zip64Threshold });
}

/** The `id` a tool gives a pack that has none, from the primary score's SHA-256 (SPEC section 4, "Pack identity"). */
export async function derivedPackId(scoreSha256) {
    await packReady();
    return shared.ask({ op: 'derivedPackId', sha256: String(scoreSha256) }).ok;
}

/** The summary of a pack as the library merge reads it: scores and recordings with their sync files, plus the warnings. */
export async function packSummary(source, { scores = true } = {}) { // scores false: the score files are only looked up, not read
    const pack = await newPack();
    return (await pack.read({ op: 'summary', scores }, source)).ok;
}

/** Whether a sync file is a list of bar times: its points are bare numbers, the start of each played bar in seconds (SPEC section 9.1). */
export const isBarTimes = (sync) => sync?.anchorType === 'bar' && Array.isArray(sync.points) && typeof sync.points[0] === 'number';

/**
 * Puts a list of bar times on the played bars of the score it is for, `[{ barIndex, occurrence }]` with repeats expanded, and returns the
 * sync file with object points, or null when the list does not fit the bars. A file that already has object points is returned as it is.
 */
export function placeBarTimes(sync, playedBars) {
    if (!isBarTimes(sync)) return sync;
    if (!Array.isArray(playedBars)) return null;
    const played = playedBars.map((b) => ({ barIndex: b.barIndex, occurrence: b.occurrence || 0 }));
    return ready().ask({ op: 'placeTimes', sync, played }).ok;
}

/**
 * Opens a bundle from a ByteSource. Throws MpakError for a bundle a reader must reject.
 * Reads the end of the archive, the central directory, the manifest, the score and the sync files, and no audio.
 * Hash mismatches are warnings, not errors (SPEC section 12).
 *
 * Returns { manifest, entries, warnings, score, scoreBytes(id), sync(recId, scoreId), beats(recId), defaultRecording(), file(path, maxSize),
 * stream(path), range(path) }:
 *   score        the primary score file's bytes (or null when it uses externalPath and no externalScore was provided/resolved)
 *   scoreBytes(id)  the same for any score or alternate by its id
 *   readScore(id)   the same, read from the archive now when `scores: false` left it there
 *   beats(id)   the recording's beat file (beats and sections), resolved on its own timeline (section 7), or null
 *   sync(id, scoreId)   the recording's sync points for a score (default: the primary), resolved on its own timeline (section 9), or null
 *   file(path) one entry read whole; stream(path) one entry as chunks; range(path) a Stored entry's {start, end} in the archive
 */
export async function openMpak(source, { limits, externalScore, scores = true } = {}) {
    const pack = await newPack();
    const { ok, bytes } = await pack.read({ op: 'open', limits, scores }, source);
    const blob = ([at, length]) => bytes.slice(at, at + length);
    const json = (range) => JSON.parse(decoder.decode(blob(range)));
    const manifest = json(ok.manifest);

    const warnings = [];
    const scoreBytes = new Map();
    let taken = 0;
    for (const score of ok.scores) {
        warnings.push(...ok.warnings.slice(taken, score.warningsAt));
        taken = score.warningsAt;
        let data = score.bytes ? blob(score.bytes) : null;
        // A score stored outside the archive is null unless it was resolved
        if (score.externalPath && externalScore) {
            data = typeof externalScore === 'function' ? await externalScore(score.externalPath, warnings) : externalScore;
            if (data) {
                const { sha256 } = await import('../utils/sha256.js');
                if (await sha256(data) !== score.sha256) warnings.push(`score sha256 mismatch: ${score.externalPath}`);
            }
        }
        scoreBytes.set(score.id, data ?? null);
    }
    warnings.push(...ok.warnings.slice(taken));

    const syncs = new Map();   // score id -> { recording id: sync file }
    for (const s of ok.syncs) {
        if (!syncs.has(s.score)) syncs.set(s.score, Object.create(null));
        syncs.get(s.score)[s.recording] = json(s.bytes);
    }
    const beatFiles = Object.fromEntries(ok.beats.map((b) => [b.recording, json(b.bytes)]));
    const recordings = manifest.recordings || [];
    const primary = manifest.scores[0];

    const byName = new Map(ok.entries.map((e) => [e.name, e]));
    const need = (path) => { const e = byName.get(path); if (!e) throw new MpakError(`missing entry ${path}`); return e; };
    const readScore = async (id) => {
        const held = scoreBytes.get(id);
        const score = manifest.scores.flatMap((x) => [x, ...(x.alternates || [])]).find((x) => x.id === id);
        if (held || !score?.path) return held ?? null;
        const data = await readEntry(source, need(score.path), { limits });
        const { sha256 } = await import('../utils/sha256.js');
        if (await sha256(data) !== score.sha256) warnings.push(`score sha256 mismatch: ${score.path}`);
        return data;
    };
    return {
        manifest,
        entries: ok.entries.map((e) => e.name),
        warnings,
        score: scoreBytes.get(primary.id),
        scoreBytes: (id) => scoreBytes.get(id) ?? null,
        readScore,
        sync: (id, scoreId = primary.id) => shared.ask({ op: 'resolveSync', recordings, own: syncs.get(scoreId) || {}, id }).ok,
        beats: (id) => shared.ask({ op: 'resolveBeats', recordings, own: beatFiles, id }).ok,
        defaultRecording: () => recordings[0] || null,
        file: async (path, maxSize = Infinity) => readEntry(source, need(path), { maxSize, limits }),
        stream: (path) => entryStream(source, need(path), { limits }),
        range: (path) => entryRange(need(path)),
    };
}
