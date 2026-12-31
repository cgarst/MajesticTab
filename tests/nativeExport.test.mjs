// Run with: node --test tests/nativeExport.test.mjs
// The native bulk export (build/tauri/library-read, through library-read-cli): what a pack holds, driven through runPackExport as the app
// drives it, and each song again through Export as .mpak (src/songExport.js). Every expectation is written out here.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore } from './helpers/memoryStore.js';
import { readStoreViews, syncStoreToDir, inExportApp } from './storage/nativeReadHarness.mjs';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { isSyncStub } from '../src/storage/packSyncs.js';
import { libraryRule } from '../src/storage/libraryRules.js';
import { writeRigFile } from '../src/rig/rigFile.js';
import { openMpak, buildMpak, concatParts, bytesSource, readDirectory, readEntry, derivedPackId } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';
import { runPackExport } from '../src/bulkExport/bulkExportTree.js';
import { exportSong, exportEachSong } from '../src/songExport.js';
import { newBookJson, saveBookJson } from '../src/storage/bookJson.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const u8 = (s) => (typeof s === 'string' ? enc.encode(s) : s);
const json = (x) => u8(JSON.stringify(x));
const NOW = Date.parse('2026-12-31T00:00:00Z');
const PLAYED = [{ barIndex: 0, occurrence: 0 }, { barIndex: 1, occurrence: 0 }, { barIndex: 0, occurrence: 1 }, { barIndex: 1, occurrence: 1 }];
const readPlayedBars = async () => PLAYED;
const points = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' }));
const syncFile = (recording, pts, more = {}) => ({ version: 1, recording, score: 'main', anchorType: 'bar', points: pts, ...more });

async function storeOf(files) {
    const s = createMemoryStore();
    await s.open({ create: true });
    for (const [p, c] of Object.entries(files)) await s.write(p, u8(c));
    return s;
}

async function mpakOf(manifest, files) {
    const { parts } = await buildMpak({ format: 'mpak', version: 1, ...manifest }, files);
    return concatParts(parts);
}

/** The merged views of the store's songs, with every pack's sync map as the library's index keeps it: a stub. */
async function stubbedViews(store) {
    const { views } = await readStoreViews(store);
    for (const view of Object.values(views)) for (const rec of view.recordings) for (const s of rec.syncs) {
        if (!s.origins.every((o) => o.kind === 'pack')) continue;
        s.data = (await libraryRule('slimSummary', { summary: { recordings: [{ sync: { x: s.data } }] } })).recordings[0].sync.x;
        assert.ok(isSyncStub(s.data));
    }
    return Object.values(views);
}

/** The picked-folder tree library-read's TreeProvider reads, of a folder on disk. */
function treeOf(dir, name = 'root') {
    if (!fs.statSync(dir).isDirectory()) return { name, mtime: 1, hex: fs.readFileSync(dir).toString('hex') };
    return { name, dir: true, mtime: 1, children: fs.readdirSync(dir).map((n) => treeOf(path.join(dir, n), n)) };
}

/** Runs Export files as the app does, its two commands answered by the CLI. Returns the result with the packs' bytes by song path. */
async function nativeExport(store, views, { saf = false, pipes = false } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-native-export-'));
    try {
        const root = path.join(tmp, 'library'), out = path.join(tmp, 'out');
        fs.mkdirSync(out);
        await syncStoreToDir(store, root);
        let source = [root];
        if (saf) {
            const tree = path.join(tmp, 'tree.json');
            fs.writeFileSync(tree, JSON.stringify(treeOf(root)));
            source = [tree, '--tree', ...(pipes ? ['--pipes'] : [])];
        }
        const lib = { enabled: true, listSongs: () => views, place: () => (saf ? { kind: 'saf-folder', uri: 'x' } : { kind: 'folder', root }) };
        return await inExportApp(async () => {
            const result = await runPackExport({ lib, dir: out, readPlayedBars });
            const packs = {};
            const songs = views.filter((v) => !result.failed.some((f) => f.path === v.path));
            for (const [i, v] of songs.entries()) packs[v.path] = new Uint8Array(fs.readFileSync(result.files[i]));
            // Export as .mpak makes the same pack of each song, reading that song alone
            for (const v of songs) {
                const one = await exportSong(store, v, { place: lib.place(), now: NOW, readPlayedBars });
                const bytes = new Uint8Array(await one.blob.arrayBuffer());
                assert.deepEqual(await contents(bytes), await contents(packs[v.path]), v.path);
                assert.deepEqual(codes(one.warnings), codes(result.warnings.filter((w) => w.path === v.path)), v.path);
            }
            return { ...result, packs };
        }, { source: () => source });
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

/** A pack as data: its manifest without the time it was made, its sync files parsed, every other file's hash. */
async function contents(bytes) {
    const source = bytesSource(bytes), files = {};
    let manifest;
    for (const e of await readDirectory(source)) {
        const data = await readEntry(source, e);
        if (e.name === 'manifest.json') manifest = JSON.parse(dec.decode(data));
        else files[e.name] = e.name.startsWith('sync/') ? JSON.parse(dec.decode(data)) : await sha256(data);
    }
    delete manifest.createdAt;
    return { manifest, files };
}

/** Opens the native pack of one song: every hash and size in it holds. */
async function opened(native, song) {
    const bytes = native.packs[song];
    assert.ok(bytes, `${song} was not exported: ${JSON.stringify(native.failed)}`);
    const pack = await openMpak(bytesSource(bytes));
    assert.deepEqual(pack.warnings, []);
    return { ...pack, ...await contents(bytes) };
}

const codes = (warnings) => warnings.map((w) => [w.code, w.recording ?? '', w.score ?? ''].join(' ')).sort();

const LOOSE = 'Band/Album/Loose', PACKED = 'Band/Album/Packed';
const audio = (seed) => new Uint8Array(2000).map((_, i) => (i * seed) % 251);

/** A song of loose files: provenance on the tab, a recording and the stems, a stem group, bar points and a list of bar times. */
async function looseSong() {
    const score = u8('loose score'), sha = await sha256(score);
    const s = await storeOf({
        [`${LOOSE}/Loose.gp5`]: score, [`${LOOSE}/take.flac`]: audio(3), [`${LOOSE}/live.flac`]: audio(5), [`${LOOSE}/demo.flac`]: audio(7),
        [`${LOOSE}/Stems/drums.flac`]: audio(11), [`${LOOSE}/Stems/bass.flac`]: audio(13),
        [`${LOOSE}/Stems/stems.json`]: json({ format: 'majestictab_stems', version: 1, stems: [
            { file: 'drums.flac', name: 'Drums', instrument: 'drums', provenance: { method: 'generated', tool: 'Demucs htdemucs_6s', date: '2026-12-11' } },
            { file: 'bass.flac', name: 'Bass', provenance: { method: 'generated', tool: ' Demucs ', url: 'x', note: 'from x://y/z' } },
        ] }),
        [`${LOOSE}/sync/r1.json`]: json(syncFile('r1', points(0, 1000, 2000), { scoreSha256: sha, extraKey: 1, updatedAt: '2026-11-14T12:00:00Z' })),
        [`${LOOSE}/sync/r2.json`]: json(syncFile('r2', [0.5, 1.5, 2.5])),
        [`${LOOSE}/sync/r3.json`]: json(syncFile('r3', [1, 2, 3, 4, 5])),   // one more time than bars are played
        [`${LOOSE}/sync/sg.json`]: json(syncFile('sg-Stems', points(500, 1500))),
    });
    await saveSongJson(s, LOOSE, { base: null, next: {
        ...newSongJson(), song: { title: 'Loose', year: 1999, trackNumber: 3, ids: { isrc: 'USABC1234567', musicbrainz: { recording: '11111111-1111-4111-8111-111111111111', release: 'no' } } },
        tabs: { [sha]: { label: 'Main tab', sourceUrl: 'https://tabs.example/t/1?key=secret', provenance: { method: 'downloaded', service: 'Tabs Example', date: '2026-12-11' } } },
        recordings: [
            { id: 'r1', role: 'original', label: 'Studio', provenance: { method: 'supplied', date: '2026-12-11' }, sources: [{ type: 'file', path: 'take.flac', size: 2000, mime: 'audio/flac', offsetMs: 10 }, { type: 'youtube', videoId: 'abc123abc12' }] },
            { id: 'r2', role: 'alternate', sources: [{ type: 'file', path: 'live.flac' }] },
            { id: 'r3', role: 'alternate', sources: [{ type: 'file', path: 'demo.flac' }] },
            { id: 'yt:zzzzzzzzzzz', role: 'alternate', syncFrom: 'r1', syncOffsetMs: 250, sources: [{ type: 'youtube', videoId: 'zzzzzzzzzzz' }] },
        ],
        sync: [...['r1', 'r2', 'r3'].map((r) => ({ recording: r, score: sha, file: `sync/${r}.json` })), { recording: 'sg-Stems', score: sha, file: 'sync/sg.json' }],
        selected: { original: 'r1' },
    } });
    return s;
}

const RIG_CAPTURE = u8('{"nam":"capture"}');
const rigOf = async (id, name) => ({ id, name, tones: [{ role: 'rhythm', name: 'Crunch', amp: { format: 'nam', path: `rig/${id}.nam`, sha256: await sha256(RIG_CAPTURE), size: RIG_CAPTURE.length }, gateDb: -60 }] });

/** A song a pack holds whole: sync maps of bar points and of bar times, stems inside a recording, a rig and tone changes. */
async function addPackSong(store) {
    const score = u8('pack score'), sha = await sha256(score);
    const files = new Map([
        ['score/song.gp5', score], ['audio/mix.flac', audio(17)], ['audio/gtr.flac', audio(19)], ['audio/rest.flac', audio(23)], ['audio/bars.flac', audio(29)],
        ['sync/mix.json', json(syncFile('mix', points(100, 1100, 2100), { revisionId: 4 }))],
        ['sync/bars.json', json(syncFile('bars', [2, 3, 4, 5]))],
        ['rig/lead.nam', RIG_CAPTURE],
    ]);
    const file = (p) => ({ type: 'file', path: p, size: files.get(p).length });
    await store.write(`${PACKED}/Packed.mpak`, await mpakOf({
        id: 'pack-id-1', song: { title: 'Packed', artist: 'Band' },
        scores: [{ id: 'main', path: 'score/song.gp5', format: 'gp5', sha256: sha, label: 'From the pack', toneChanges: [{ bar: 0, role: 'rhythm' }] }],
        rigs: [await rigOf('lead', 'Pack rig')],
        recordings: [
            { id: 'mix', role: 'original', label: 'Mix', sources: [file('audio/mix.flac')], sync: { main: 'sync/mix.json' }, stems: [
                { id: 'gtr', label: 'Guitar', sources: [file('audio/gtr.flac')], stem: { instrument: 'guitar' } },
                { id: 'rest', sources: [file('audio/rest.flac')] },
            ] },
            { id: 'bars', role: 'alternate', sources: [file('audio/bars.flac')], sync: { main: 'sync/bars.json' } },
        ],
    }, files));
    return sha;
}

test('loose files: provenance, stems, a stem group and lists of bar times', async () => {
    const s = await looseSong();
    const views = await stubbedViews(s);
    const native = await nativeExport(s, views);
    const pack = await opened(native, LOOSE);
    const m = pack.manifest;
    assert.deepEqual(m.song, { title: 'Loose', artist: 'Band', album: 'Album', year: 1999, trackNumber: 3, ids: { isrc: 'USABC1234567', musicbrainz: { recording: '11111111-1111-4111-8111-111111111111' } } });
    assert.equal(m.id, await derivedPackId(await sha256(u8('loose score'))));
    assert.deepEqual(m.scores.map((x) => [x.id, x.label, x.provenance]), [['main', 'Main tab', { method: 'downloaded', service: 'Tabs Example', date: '2026-12-11' }]]);
    const rec = (id) => m.recordings.find((r) => r.id === id);
    assert.deepEqual(rec('r1').provenance, { method: 'supplied', date: '2026-12-11' });
    assert.deepEqual(rec('r1').sources, [
        { type: 'file', path: 'audio/take.flac', size: 2000, sha256: await sha256(audio(3)), mime: 'audio/flac', offsetMs: 10 },
        { type: 'youtube', videoId: 'abc123abc12' },
    ]);
    assert.deepEqual(pack.files[rec('r1').sync.main], { version: 1, recording: 'r1', score: 'main', anchorType: 'bar', updatedAt: '2026-11-14T12:00:00Z', points: points(0, 1000, 2000) });
    assert.deepEqual(pack.files[rec('r2').sync.main].points, [{ timeMs: 500, bar: 0, occurrence: 0, pos: 0 }, { timeMs: 1500, bar: 1, occurrence: 0, pos: 0 }, { timeMs: 2500, bar: 0, occurrence: 1, pos: 0 }]);
    assert.equal(rec('r3').sync, undefined);
    assert.ok(codes(native.warnings).includes('sync-invalid r3 main'));
    assert.deepEqual([rec('yt-zzzzzzzzzzz').syncFrom, rec('yt-zzzzzzzzzzz').syncOffsetMs], ['r1', 250]);
    const stems = m.recordings.filter((r) => r.role === 'stem');
    assert.deepEqual(stems.map((r) => [r.label, r.provenance, r.stem]), [
        ['Drums', { method: 'generated', tool: 'Demucs htdemucs_6s', date: '2026-12-11' }, { instrument: 'drums' }],
        ['Bass', { method: 'generated', tool: 'Demucs' }, undefined],
    ]);
    assert.equal(stems[1].syncFrom, stems[0].id);
    assert.deepEqual(pack.files[stems[0].sync.main].points, points(500, 1500));
    assert.equal(pack.files['audio/drums.flac'], await sha256(audio(11)));
    assert.ok(!JSON.stringify(m).includes('tabs.example'));
});

async function packedSongIsWhole(native) {
    const pack = await opened(native, PACKED);
    const m = pack.manifest;
    assert.equal(m.id, 'pack-id-1');
    assert.deepEqual(m.scores.map((x) => [x.label, x.toneChanges]), [['From the pack', [{ bar: 0, role: 'rhythm' }]]]);
    assert.deepEqual(m.rigs, [await rigOf('lead', 'Pack rig')]);
    assert.equal(pack.files['rig/lead.nam'], await sha256(RIG_CAPTURE));
    const rec = (id) => m.recordings.find((r) => r.id === id);
    assert.deepEqual(pack.files[rec('mix').sync.main], { version: 1, recording: 'mix', score: 'main', anchorType: 'bar', revisionId: 4, points: points(100, 1100, 2100) });
    assert.deepEqual(pack.files[rec('bars').sync.main].points.map((p) => [p.timeMs, p.bar, p.occurrence]), [[2000, 0, 0], [3000, 1, 0], [4000, 0, 1], [5000, 1, 1]]);
    for (const [name, seed] of [['mix', 17], ['gtr', 19], ['rest', 23], ['bars', 29]]) assert.equal(pack.files[`audio/${name}.flac`], await sha256(audio(seed)));
    // the stems the pack nests in its mix come out as recordings of their own (the song view does not keep their instrument)
    assert.deepEqual(m.recordings.filter((r) => r.role === 'stem').map((r) => r.label ?? '').sort(), ['', 'Guitar']);
}

test('pack-sourced content: stubbed sync maps, bar times, stems, rig and tone changes come from the pack', async () => {
    const s = await storeOf({});
    await addPackSong(s);
    const views = await stubbedViews(s);
    const native = await nativeExport(s, views);
    await packedSongIsWhole(native);
    assert.deepEqual(native.warnings, []);
});

test('a picked folder on Android, with files that can seek and pipes that cannot, gives the same packs', async () => {
    const s = await looseSong();
    await addPackSong(s);
    const views = await stubbedViews(s);
    for (const pipes of [false, true]) {
        const native = await nativeExport(s, views, { saf: true, pipes });
        assert.deepEqual(native.failed, []);
        await packedSongIsWhole(native);
    }
});

test('the song\'s own rig.mrig wins over a pack\'s; one that cannot be read is said and left out', async () => {
    const s = await storeOf({ [`${LOOSE}/Loose.gp5`]: 'loose score' });
    const sha = await sha256(u8('loose score'));
    const changes = [{ bar: 2, role: 'lead' }];
    await s.write(`${LOOSE}/rig.mrig`, await writeRigFile({ rigs: [await rigOf('own', 'Own rig')], captures: new Map([['rig/own.nam', RIG_CAPTURE]]), tones: [{ scoreSha256: sha, changes }] }));
    await addPackSong(s);
    await s.write(`${PACKED}/rig.mrig`, await writeRigFile({ rigs: [await rigOf('own', 'Own rig')], captures: new Map([['rig/own.nam', u8('another file')]]) }));
    let views = await stubbedViews(s);
    let native = await nativeExport(s, views);
    const loose = await opened(native, LOOSE);
    assert.deepEqual(loose.manifest.rigs, [await rigOf('own', 'Own rig')]);
    assert.deepEqual(loose.manifest.scores[0].toneChanges, changes);
    assert.equal(loose.files['rig/own.nam'], await sha256(RIG_CAPTURE));
    const packed = await opened(native, PACKED);
    assert.equal(packed.manifest.rigs[0].name, 'Own rig');
    assert.equal(packed.files['rig/own.nam'], undefined, 'a capture that is not the file its tone was made with is left out');
    assert.equal(packed.files['rig/lead.nam'], undefined);

    await s.write(`${LOOSE}/rig.mrig`, u8('not a zip'));
    views = await stubbedViews(s);
    native = await nativeExport(s, views);
    assert.equal((await opened(native, LOOSE)).manifest.rigs, undefined);
    assert.ok(native.warnings.some((w) => w.path === LOOSE && w.code === 'rig-unreadable'));
});

/** Export as .mpak of one song of a library Rust cannot read in place (a server's): what it needs is copied down first. */
async function copiedExport(store, view, options = {}) {
    return inExportApp(async ({ cache }) => {
        const made = await exportSong(store, view, { place: { kind: 'server', root: 'x' }, now: NOW, readPlayedBars, ...options });
        assert.deepEqual(fs.readdirSync(path.join(cache, 'song-export')), [], 'the copy and the pack are removed');
        const pack = await openMpak(bytesSource(new Uint8Array(await made.blob.arrayBuffer())));
        assert.deepEqual(pack.warnings, []);
        return { ...made, pack, manifest: pack.manifest };
    });
}
const viewsOf = async (store) => Object.values((await readStoreViews(store)).views);

test('a server library: each file of the song is asked for once, all before the first arrives, and nothing is written to it', async () => {
    const s = await looseSong();
    await addPackSong(s);
    const views = await stubbedViews(s);
    const before = [...s.dump()].map(([p, b]) => [p, [...b].join()]);
    const read = s.read.bind(s), asked = [];
    let arrived = 0, askedFirst = 0;
    s.read = async (p, o) => { asked.push(p); await new Promise((r) => setTimeout(r, 5)); askedFirst ||= asked.length; arrived++; return read(p, o); };
    const loose = await copiedExport(s, views.find((v) => v.path === LOOSE));
    assert.equal(asked.length, new Set(asked).size);
    assert.ok(asked.every((p) => p.startsWith(`${LOOSE}/`) && !p.endsWith('.json')), String(asked));
    assert.equal(askedFirst, asked.length);
    assert.equal(arrived, asked.length);
    assert.equal(loose.manifest.recordings.length, 6);
    assert.equal(loose.filename, 'Band - Loose.mpak');
    s.read = read;
    const packed = await copiedExport(s, views.find((v) => v.path === PACKED));
    assert.equal(packed.manifest.id, 'pack-id-1');
    assert.deepEqual(packed.manifest.rigs.map((r) => r.name), ['Pack rig']);
    assert.equal((await copiedExport(s, views.find((v) => v.path === PACKED), { rig: false })).manifest.rigs, undefined);
    assert.deepEqual([...s.dump()].map(([p, b]) => [p, [...b].join()]), before);
});

test('spec fields only, the default tab and the picked recording first; a missing audio file is a warning', async () => {
    const s = await storeOf({ [`${LOOSE}/a.gp5`]: 'first score', [`${LOOSE}/b.gp5`]: 'second score' });
    const second = await sha256(u8('second score'));
    await saveSongJson(s, LOOSE, { base: null, next: {
        ...newSongJson(), pinned: true, defaultTab: second, selected: { original: 'y2' },
        recordings: [
            { id: 'y1', role: 'alternate', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] },
            { id: 'y2', role: 'alternate', sources: [{ type: 'file', path: 'gone.flac' }, { type: 'youtube', videoId: 'zzzzzzzzzzz' }] },
        ],
    } });
    const [view] = await viewsOf(s);
    const out = await copiedExport(s, view);
    assert.equal(out.manifest.scores[0].sha256, second);
    assert.equal(out.manifest.recordings[0].sources[0].videoId, 'zzzzzzzzzzz');
    assert.ok(out.warnings.some((w) => w.code === 'source-skipped'));
    assert.deepEqual(Object.keys(out.manifest).sort(), ['createdAt', 'format', 'generator', 'id', 'recordings', 'scores', 'song', 'version']);
    for (const word of ['pinned', 'defaultTab', 'majestictab_song']) assert.ok(!JSON.stringify(out.manifest).includes(word), word);
});

test('a book slice exports its page range with the whole parent PDF, and says so; a book is not a song', async () => {
    const pdf = u8('%PDF fake book'), sha = await sha256(pdf);
    const B = 'Band/Album/Books/Fake Book';
    const s = await storeOf({ [`${B}/fake.pdf`]: pdf });
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [sha]: { label: 'Vol 1', pages: 300 } } } });
    await saveSongJson(s, `${B}/Blackbird`, { base: null, next: { ...newSongJson(), song: { artist: 'The Beatles', album: 'White Album' }, tabs: { [sha]: { book: sha, startPage: 41, endPage: 43 } } } });
    const views = await viewsOf(s);
    const slice = views.find((v) => v.title === 'Blackbird'), book = views.find((v) => v.kind === 'book');
    const out = await copiedExport(s, slice);
    assert.deepEqual([out.manifest.scores[0].format, out.manifest.scores[0].startPage, out.manifest.scores[0].endPage], ['pdf', 41, 43]);
    assert.ok(out.warnings.some((w) => w.code === 'book-pdf-whole'));
    // in place too, where one song's export lists only its folder and its book's
    const native = await nativeExport(s, views.filter((v) => v.kind !== 'book'));
    assert.equal((await opened(native, slice.path)).manifest.scores[0].sha256, sha);
    await assert.rejects(() => copiedExport(s, book), /book is not a song/);
});

test('a text tab: the pack carries the text with its real sha256 and its mapping', async () => {
    const s = await storeOf({ [`${LOOSE}/t.txt`]: 'e|--5--|\n' });
    await s.write(`${LOOSE}/sync/yt.json`, json({ version: 1, recording: 'yt-zz', score: 'main', anchorType: 'text', points: [{ timeMs: 0, line: 0 }, { timeMs: 900, line: 1 }] }));
    await saveSongJson(s, LOOSE, { base: null, next: {
        ...newSongJson(), recordings: [{ id: 'yt-zz', role: 'original', sources: [{ type: 'youtube', videoId: 'zzzzzzzzzzz' }] }],
        sync: [{ recording: 'yt-zz', score: 'file:t.txt', file: 'sync/yt.json' }],
    } });
    const native = await nativeExport(s, await viewsOf(s));
    const pack = await opened(native, LOOSE);
    assert.equal(pack.manifest.scores[0].sha256, await sha256(u8('e|--5--|\n')));
    assert.ok(pack.manifest.recordings[0].sync.main);
    assert.ok(!native.warnings.some((w) => ['score-hash-differs', 'score-skipped', 'sync-score-missing'].includes(w.code)));
});

test('a song with no score is listed as failed and the rest go on; Export as .mpak refuses it', async () => {
    const s = await storeOf({ [`${LOOSE}/Loose.gp5`]: 'loose score', 'B2/Alb/Audio Only/take.flac': 'audio only' });
    const views = await viewsOf(s);
    const none = views.find((v) => v.path === 'B2/Alb/Audio Only');
    const native = await nativeExport(s, views);
    assert.deepEqual(native.failed.map((f) => f.path), [none.path]);
    assert.match(native.failed[0].reason, /no score/);
    assert.equal(native.exported, 1);
    await assert.rejects(() => copiedExport(s, none), /no score/);
    // a library that cannot be read in place goes song by song
    const lib = { enabled: true, listSongs: () => views, place: () => ({ kind: 'server' }), exportAll: ({ sink, onProgress, views: chosen }) => exportEachSong(s, chosen, { sink, onProgress, place: { kind: 'server' } }) };
    const one = await inExportApp(() => runPackExport({ lib }));
    assert.deepEqual([one.exported, one.failed.map((f) => f.path), one.files.map((f) => f.name)], [1, [none.path], ['Band - Loose.mpak']]);
});

test('web access asks the computer, with the bars the page read', async () => {
    const s = await looseSong();
    const views = await stubbedViews(s);
    const asked = [];
    globalThis.window = { __MT_REMOTE__: {
        barScores: async () => [{ sha256: 'h', data: btoa('score') }],
        exportSong: async (ask) => { asked.push(ask); return { bytes: u8('PK'), filename: 'a.mpak', warnings: [] }; },
    } };
    try {
        const made = await exportSong(s, views[0], { rig: false, now: NOW, readPlayedBars });
        assert.deepEqual([made.filename, await made.blob.text()], ['a.mpak', 'PK']);
        assert.deepEqual(asked, [{ view: views[0], playedBars: { h: PLAYED }, rig: false, nowMs: NOW }]);
    } finally { delete globalThis.window; }
});
