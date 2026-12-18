// castFmp4.js
// The pieces of a fragmented MP4 that a TV streams as HLS: one init segment (the file header: codecs and sizes) and, for each
// stretch of the song, a media segment (a moof with the position of its samples, then the samples in an mdat).
//
// The init segment comes from Mediabunny, which writes the codec details (avcC, esds) correctly; its fragments are discarded.
// The media segments are written here, because the muxer starts every file at time zero and a segment drawn on its own, after
// a seek, has to say where in the song it belongs (the tfdt box).

const encoder = new TextEncoder();

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

function concat(parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

function box(type, ...parts) {
    const body = concat(parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
    return concat([Uint8Array.from(u32(body.length + 8)), encoder.encode(type), body]);
}

/** The top-level boxes of `bytes` (or the children of a container, from `start` to `end`). */
function boxesIn(bytes, start = 0, end = bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = [];
    let at = start;
    while (at + 8 <= end) {
        const size = view.getUint32(at);
        if (size < 8) break;
        out.push({ type: String.fromCharCode(...bytes.subarray(at + 4, at + 8)), start: at, end: at + size, body: at + 8 });
        at += size;
    }
    return out;
}

/** What the media segments need to know about each track of an init segment. */
function readTracks(init) {
    const view = new DataView(init.buffer, init.byteOffset, init.byteLength);
    const moov = boxesIn(init).find((b) => b.type === 'moov');
    const tracks = {};
    for (const trak of boxesIn(init, moov.body, moov.end).filter((b) => b.type === 'trak')) {
        const kids = boxesIn(init, trak.body, trak.end);
        const tkhd = kids.find((b) => b.type === 'tkhd');
        const mdia = kids.find((b) => b.type === 'mdia');
        const inner = boxesIn(init, mdia.body, mdia.end);
        const mdhd = inner.find((b) => b.type === 'mdhd');
        const hdlr = inner.find((b) => b.type === 'hdlr');
        const wide = (b) => view.getUint8(b.body) === 1;
        const kind = String.fromCharCode(...init.subarray(hdlr.body + 8, hdlr.body + 12));
        tracks[kind === 'vide' ? 'video' : 'audio'] = {
            id: view.getUint32(tkhd.body + (wide(tkhd) ? 20 : 12)),
            timescale: view.getUint32(mdhd.body + (wide(mdhd) ? 20 : 12)),
        };
    }
    if (!tracks.video || !tracks.audio) throw new Error('The video header is missing a track');
    return tracks;
}

/**
 * The AudioSpecificConfig in an AAC encoder's `description`. Chromium gives just that; WebKit (macOS and iOS) gives the whole
 * ES descriptor around it, which the muxer would wrap a second time into a header no TV can read.
 */
export function aacConfig(description) {
    const bytes = ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
        : new Uint8Array(description);
    if (bytes[0] !== 0x03) return bytes;   // an AudioSpecificConfig cannot start so: object type 0 does not exist
    let at = 0;
    // A descriptor is a tag, its length (7 bits a byte, the top bit says more follow) and the body
    const open = (tag) => {
        if (bytes[at++] !== tag) throw new Error('The sound header could not be read');
        let length = 0;
        let byte;
        do { byte = bytes[at++]; length = length * 128 + (byte & 127); } while (byte & 128);
        return length;
    };
    open(0x03);
    const flags = bytes[at + 2];
    at += 3;
    if (flags & 0x80) at += 2;
    if (flags & 0x40) at += 1 + bytes[at];
    if (flags & 0x20) at += 2;
    open(0x04);
    at += 13;
    const length = open(0x05);
    return bytes.slice(at, at + length);
}

/**
 * The init segment, and the timescale and id of each track.
 * @param {object} mediabunny the Mediabunny module
 * @param {{ width: number, height: number, rate: number, video: { data: Uint8Array, meta: any }, audio: { data: Uint8Array, meta: any } }} spec
 *   the first video and audio chunk with the metadata the encoders gave with them
 */
export async function buildInit({ Output, Mp4OutputFormat, BufferTarget, EncodedVideoPacketSource, EncodedAudioPacketSource, EncodedPacket }, spec) {
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target: new BufferTarget() });
    const video = new EncodedVideoPacketSource('avc');
    const audio = new EncodedAudioPacketSource('aac');
    output.addVideoTrack(video);
    output.addAudioTrack(audio);
    await output.start();
    const { decoderConfig, ...rest } = spec.audio.meta;
    const audioMeta = { ...rest, decoderConfig: { ...decoderConfig, description: aacConfig(decoderConfig.description) } };
    // Together: the muxer holds one track back until the other has caught up with it
    await Promise.all([
        video.add(new EncodedPacket(spec.video.data, 'key', 0, 1 / 30), spec.video.meta),
        audio.add(new EncodedPacket(spec.audio.data, 'key', 0, 1024 / spec.rate), audioMeta),
    ]);
    await output.finalize();
    const file = new Uint8Array(output.target.buffer);
    const header = boxesIn(file).filter((b) => b.type === 'ftyp' || b.type === 'moov');
    if (header.length !== 2) throw new Error('The video header could not be written');
    const bytes = concat(header.map((b) => file.subarray(b.start, b.end)));
    return { bytes, tracks: readTracks(bytes) };
}

const SYNC = 0x02000000;
const NOT_SYNC = 0x01010000;

function trackFragment(id, base, samples, dataOffset) {
    const fullBox = (type, version, flags, ...parts) => box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
    const tfhd = fullBox('tfhd', 0, 0x020000, u32(id));                           // offsets are from the start of the moof
    const tfdt = fullBox('tfdt', 1, 0, u32(Math.floor(base / 2 ** 32)), u32(base >>> 0));
    const rows = [];
    for (const s of samples) rows.push(u32(s.duration), u32(s.data.length), u32(s.key ? SYNC : NOT_SYNC));
    const trun = fullBox('trun', 0, 0x000701, u32(samples.length), u32(dataOffset), ...rows);
    return box('traf', tfhd, tfdt, trun);
}

/**
 * One media segment: video samples and audio samples, each with its duration (in the track's timescale) and whether it can be
 * decoded on its own, and where in the song the first of each starts (also in the track's timescale).
 * @param {{ video: { id: number }, audio: { id: number } }} tracks from `buildInit`
 * @param {number} sequence the segment's number
 * @param {{ base: number, samples: Array<{ data: Uint8Array, duration: number, key: boolean }> }} video
 * @param {{ base: number, samples: Array<{ data: Uint8Array, duration: number, key: boolean }> }} audio
 */
export function buildSegment(tracks, sequence, video, audio) {
    const mfhd = box('mfhd', [0, 0, 0, 0], u32(sequence + 1));
    const moof = (videoAt, audioAt) => box('moof', mfhd,
        trackFragment(tracks.video.id, video.base, video.samples, videoAt),
        trackFragment(tracks.audio.id, audio.base, audio.samples, audioAt));
    const headerSize = moof(0, 0).length + 8;               // the moof, then the mdat's own 8 bytes
    const videoBytes = video.samples.reduce((n, s) => n + s.data.length, 0);
    return concat([moof(headerSize, headerSize + videoBytes), box('mdat', ...video.samples.map((s) => s.data), ...audio.samples.map((s) => s.data))]);
}
