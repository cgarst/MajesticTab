// webRemote.js
// Web access: the page as a browser on the local network gets it from the desktop app (build/tauri/src-tauri/src/web_host.rs),
// which puts this classic script at the top of index.html. The browser does NOT get window.__TAURI__, so everything native
// stays off; only the library's file access goes to the computer, through window.__MT_REMOTE__ ({ invoke, fs }).
// Such a page is plain http, not a secure context: what the app needs of crypto.subtle and crypto.randomUUID is filled in here.
(function (global) {
    'use strict';

    const PIECE = 4 * 1024 * 1024;

    async function request(name, params, body) {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(params)) if (value != null) query.set(key, String(value));
        const search = query.toString().replace(/\+/g, '%20');   // the server decodes percent escapes only; a real "+" is %2B
        const response = await global.fetch(`/__web/${name}?${search}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-mt': '1' }, body, cache: 'no-store' });
        if (response.status === 401) global.location.reload();   // unpaired on the computer: the pairing page comes back
        if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `The computer answered ${response.status}`);
        return response;
    }
    const get = async (name, params) => (await request(name, params)).json();
    const post = async (name, params, body = '') => (await request(name, params, body)).json();

    const toDate = (info) => ({ ...info, mtime: new Date(info.mtime) });
    const readPiece = async (path, start, len) => new Uint8Array(await (await request('read', { path, start, len })).arrayBuffer());

    async function readFile(path) {
        const parts = [];
        let total = 0;
        for (;;) {
            const part = await readPiece(path, total, PIECE);
            parts.push(part);
            total += part.length;
            if (part.length < PIECE) break;
        }
        if (parts.length === 1) return parts[0];
        const out = new Uint8Array(total);
        let at = 0;
        for (const part of parts) { out.set(part, at); at += part.length; }
        return out;
    }

    /** Writes `bytes` at `offset` in pieces; offset 0 starts the file over. */
    async function writeAt(path, bytes, offset) {
        let at = 0;
        do {
            const piece = bytes.subarray(at, at + PIECE);
            await post('write', { path, offset: offset + at }, piece);
            at += piece.length;
        } while (at < bytes.length);
    }

    const asBytes = async (data) => (data instanceof Uint8Array ? data : new Uint8Array(data.arrayBuffer ? await data.arrayBuffer() : data));

    // The parts of the Tauri fs plugin that src/storage/folderStore.js uses, with its result shapes
    const fs = {
        readDir: (path) => get('readdir', { path }),
        stat: async (path) => toDate(await get('stat', { path })),
        exists: (path) => get('exists', { path }),
        mkdir: (path) => post('mkdir', { path }),
        readFile,
        readTextFile: async (path) => new TextDecoder().decode(await readFile(path)),
        writeFile: async (path, data) => writeAt(path, await asBytes(data), 0),
        writeTextFile: (path, text) => writeAt(path, new TextEncoder().encode(text), 0),
        rename: (from, to) => post('rename', { from, to }),
        copyFile: (from, to) => post('copy', { from, to }),
        remove: (path) => post('remove', { path }),
        async open(path, options = {}) {
            if (options.truncate) await post('write', { path, offset: 0 });
            else await fs.stat(path);   // fails now when the file is not there
            let at = 0;
            return {
                stat: () => fs.stat(path),
                seek: async (offset) => { at = offset; return at; },
                async read(buffer) {
                    const part = await readPiece(path, at, Math.min(buffer.length, PIECE));
                    buffer.set(part);
                    at += part.length;
                    return part.length || null;
                },
                async write(bytes) {
                    await writeAt(path, bytes, at);
                    at += bytes.length;
                    return bytes.length;
                },
                close: async () => {},
            };
        },
    };

    /** The computer reads the library (libraryReadNative.js): its messages, then how it ended. */
    async function libraryRead(state, known, onEvent) {
        const { events, finish } = await post('library_read', {}, JSON.stringify({ state, known }));
        for (const event of events) onEvent?.(event);
        return finish;
    }

    /** One of the library's file rules (storage/libraryRules.js): the computer answers, and nothing is written. */
    const libraryRules = (op, args) => post('rules', {}, JSON.stringify({ op, args }));

    async function invoke(command, args = {}) {
        if (command === 'library_folder_root') return '/library';
        if (command === 'library_folder_list') return get('list', { path: args.root, prefix: args.prefix });
        throw new Error(`${command} is not available in a browser`);
    }

    // The computer makes a song's .mpak (songExport.js): the pack is the reply's body, its name and warnings are in a header
    async function exportSong(ask) {
        const response = await request('export', {}, JSON.stringify(ask));
        return { ...JSON.parse(decodeURIComponent(response.headers.get('x-mt-step'))), bytes: new Uint8Array(await response.arrayBuffer()) };
    }
    const barScores = (views) => post('bar_scores', {}, JSON.stringify(views));

    // ---- crypto, which a browser offers only to https and localhost ----

    const rotr = (x, n) => (x >>> n) | (x << (32 - n));

    // The message padded to whole 64-byte blocks, its length in bits at the end
    function padded(data) {
        const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        const out = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6);
        out.set(bytes);
        out[bytes.length] = 0x80;
        const view = new DataView(out.buffer);
        view.setUint32(out.length - 8, Math.floor(bytes.length / 0x20000000));
        view.setUint32(out.length - 4, (bytes.length << 3) >>> 0);
        return view;
    }

    function digestOf(words) {
        const view = new DataView(new ArrayBuffer(words.length * 4));
        words.forEach((word, i) => view.setUint32(i * 4, word >>> 0));
        return view.buffer;
    }

    function sha1(data) {
        const view = padded(data);
        const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
        const w = new Int32Array(80);
        for (let block = 0; block < view.byteLength; block += 64) {
            for (let i = 0; i < 80; i++) w[i] = i < 16 ? view.getInt32(block + i * 4) : rotr(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 31);
            let [a, b, c, d, e] = h;
            for (let i = 0; i < 80; i++) {
                const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
                const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
                const t = (rotr(a, 27) + f + e + k + w[i]) | 0;
                e = d; d = c; c = rotr(b, 2); b = a; a = t;
            }
            [a, b, c, d, e].forEach((v, i) => { h[i] = (h[i] + v) | 0; });
        }
        return digestOf(h);
    }

    // The first 32 bits of the fractional parts of the square and cube roots of the first primes
    const primes = [];
    for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
    const fraction = (x) => ((x - Math.floor(x)) * 0x100000000) | 0;
    const H256 = primes.slice(0, 8).map((p) => fraction(Math.sqrt(p)));
    const K256 = primes.map((p) => fraction(Math.cbrt(p)));

    function sha256(data) {
        const view = padded(data);
        const h = H256.slice();
        const w = new Int32Array(64);
        for (let block = 0; block < view.byteLength; block += 64) {
            for (let i = 0; i < 16; i++) w[i] = view.getInt32(block + i * 4);
            for (let i = 16; i < 64; i++) {
                const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
                const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
            }
            let [a, b, c, d, e, f, g, k] = h;
            for (let i = 0; i < 64; i++) {
                const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
                const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
                k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
            }
            [a, b, c, d, e, f, g, k].forEach((v, i) => { h[i] = (h[i] + v) | 0; });
        }
        return digestOf(h);
    }

    async function digest(algorithm, data) {
        const name = String(algorithm?.name || algorithm).toUpperCase();
        if (name === 'SHA-1') return sha1(data);
        if (name === 'SHA-256') return sha256(data);
        throw new Error(`${name} is not available over http`);
    }

    function randomUUID() {
        const b = global.crypto.getRandomValues(new Uint8Array(16));
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const x = Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
        return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
    }

    if (global.crypto && !global.crypto.subtle) Object.defineProperty(global.crypto, 'subtle', { value: { digest }, configurable: true });
    if (global.crypto && !global.crypto.randomUUID) Object.defineProperty(global.crypto, 'randomUUID', { value: randomUUID, configurable: true });

    // One step of a search provider's API, run by the computer (web_host.rs): JSON, or a finished file with what it is in a header
    async function providerStep(ask) {
        const response = await global.fetch('/__web/provider', { method: 'POST', headers: { 'x-mt': '1' }, body: JSON.stringify(ask), cache: 'no-store' });
        if (response.status === 401) global.location.reload();
        const about = response.headers.get('x-mt-step');
        if (about) return { ...JSON.parse(decodeURIComponent(about)), bytes: new Uint8Array(await response.arrayBuffer()) };
        const said = await response.json().catch(() => null);
        if (!response.ok) throw Object.assign(new Error(said?.error || `The computer answered ${response.status}`), { fatal: Boolean(said?.fatal) });
        return said;
    }

    // The computer's Allow changes switch, asked each time: it can be turned at any moment
    const allowsChanges = async () => (await get('allows', {})).changes === true;

    // Bulk separation runs on the computer: what it says about it, and songs to split (or stop)
    const splitState = () => get('split', {});
    const splitRun = (ask) => post('split_run', {}, JSON.stringify(ask));

    // Casting runs on the computer too: what its TV is doing, and what this page asks of it
    const castState = () => get('cast', {});
    const castRun = (ask) => post('cast_run', {}, JSON.stringify(ask));

    // What the host can do: the computer (Remote access) or a server container
    let can = null;
    const hostCan = () => (can ||= get('can', {}).catch((err) => { can = null; throw err; }));

    // A server container splits into a holding folder, and a browser adds what waits there (bulkStems/serverSplit.js)
    const splits = {
        async upload(upload, bytes) {
            let at = 0;
            do {
                const piece = bytes.subarray(at, at + PIECE);
                await post('split_upload', { upload, offset: at }, piece);
                at += piece.length;
            } while (at < bytes.length);
        },
        results: () => get('split_results', {}),
        claim: async (job, claimant) => (await post('split_claim', {}, JSON.stringify({ job, claimant }))).claimed,
        async part(job, part, size) {
            const out = new Uint8Array(size);
            for (let at = 0; at < size;) {
                const piece = new Uint8Array(await (await request('split_file', { job, part, start: at, len: PIECE })).arrayBuffer());
                if (!piece.length) throw new Error('A piece of the stem is missing');
                out.set(piece, at);
                at += piece.length;
            }
            return out;
        },
        done: (job, claimant) => post('split_done', {}, JSON.stringify({ job, claimant })),
    };

    // A server container takes the video this page draws to a TV (cast/castServer.js)
    const tv = {
        find: () => get('tv_find', {}),
        events: (cast) => get('tv_events', { cast }),
        ask: (what, body) => post(`tv_${what}`, {}, JSON.stringify(body)),
        put: (cast, key, bytes) => post('tv_put', { cast, key }, bytes),
        // As the page goes: the request outlives it
        leave: (cast) => { global.fetch('/__web/tv_stop', { method: 'POST', headers: { 'x-mt': '1' }, body: JSON.stringify({ cast }), keepalive: true }).catch(() => {}); },
    };

    // ---- what the computer keeps itself (webSeed.js) ----

    const seed = (part) => get('seed', { part });
    const classtabZip = async (signal) => new Uint8Array(await (await global.fetch('/__web/classtab_zip', { method: 'POST', headers: { 'x-mt': '1' }, cache: 'no-store', signal })
        .then(async (r) => { if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `The computer answered ${r.status}`); return r; })).arrayBuffer());

    const SEEDED = 'mt_web_seeded';   // what each setting was when the computer gave it, hashed
    const PER_SONG = 'majestictab_folderlib_device';   // one entry holding a setting per song and kind: merged one by one

    const mark = (value) => {
        let h = 0x811c9dc5;
        for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 0x01000193) >>> 0;
        return `${value.length}:${h.toString(36)}`;
    };

    // The computer's value holds until this browser changes (or removes) it: then the browser's stays
    function follow(mine, theirs, seeded) {
        const values = { ...mine };
        const marks = {};
        for (const key of new Set([...Object.keys(theirs), ...Object.keys(seeded)])) {
            const have = mine[key];
            const untouched = seeded[key] === undefined ? have === undefined || have === theirs[key] : have !== undefined && mark(have) === seeded[key];
            if (!untouched) {
                if (seeded[key] !== undefined) marks[key] = seeded[key];
            } else if (theirs[key] === undefined) {
                delete values[key];
            } else {
                values[key] = theirs[key];
                marks[key] = mark(theirs[key]);
            }
        }
        return { values, marks };
    }

    const parsed = (text) => { try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

    function applySettings(storage, theirs) {
        const seeded = parsed(storage.getItem(SEEDED));
        const mineSongs = parsed(storage.getItem(PER_SONG));
        const songs = follow(mineSongs, parsed(theirs[PER_SONG]), seeded.songs || {});
        const plain = { ...theirs };
        delete plain[PER_SONG];
        const keys = new Set([...Object.keys(plain), ...Object.keys(seeded.settings || {})]);
        const mine = {};
        for (const key of keys) { const v = storage.getItem(key); if (v !== null) mine[key] = v; }
        const settings = follow(mine, plain, seeded.settings || {});
        const put = (key, value) => { try { storage.setItem(key, value); } catch { /* full: the browser's own stays */ } };
        for (const key of keys) {
            if (settings.values[key] === undefined) storage.removeItem(key);
            else if (settings.values[key] !== mine[key]) put(key, settings.values[key]);
        }
        if (Object.keys(songs.values).length) put(PER_SONG, JSON.stringify(songs.values));
        put(SEEDED, JSON.stringify({ settings: settings.marks, songs: songs.marks }));
    }

    // Before any of the app's scripts read a setting, so this one request holds the page
    if (global.XMLHttpRequest && global.localStorage) {
        try {
            const ask = new global.XMLHttpRequest();
            ask.open('GET', '/__web/seed?part=settings', false);
            ask.setRequestHeader('x-mt', '1');
            ask.send();
            if (ask.status === 200) applySettings(global.localStorage, JSON.parse(ask.responseText).storage || {});
        } catch (err) { global.console?.warn('[Remote access] the settings of the computer did not come:', err); }
    }

    global.__MT_REMOTE__ = { invoke, fs, libraryRead, libraryRules, exportSong, barScores, providerStep, allowsChanges, splitState, splitRun, can: hostCan, splits, tv, castState, castRun, seed, classtabZip };
})(globalThis);
