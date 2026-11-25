// Run with: node --test tests/conversionLiveSource.test.mjs
// The conversion's live reader (src/conversionLiveSource.js) on fake stores: every audio file reaches the tree (also ones only the audio store links to a song, and the
// audio of a song with no tab file), packs are assembled when written and come out the same on a second run, nothing is written to the stores, undo empties the tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openLiveLibrary } from '../src/conversionLiveSource.js';
import { planConversion, describeConversion, runConversion, undoConversion } from '../src/storage/libraryConversion.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { openMpak, sha256 } from '../src/mpak/core/index.js';
import { readSongJson } from '../src/storage/songJson.js';

const enc = new TextEncoder();
const bytes = (s, n = 0) => { const b = new Uint8Array(n || s.length); if (n) for (let i = 0; i < n; i++) b[i] = (i * 7 + s.charCodeAt(0)) % 251; else b.set(enc.encode(s)); return b; };
function withClash(deps) {
    // two songs with a tab named "Intro", and a file filed under that name: it matches both
    const extra = { meta: { id: 'a5', name: 'intro.mp3', type: 'audio/mpeg', size: 700, songKeys: ['Intro'] }, data: bytes('e', 700) };
    const songs0 = deps.getAllSongs;
    return {
        ...deps,
        getAllSongs: async () => [...(await songs0()), { id: 's4', title: 'Prelude', artist: 'Band A', album: 'One', defaultTabId: 't4', tabOptions: [{ id: 't4', name: 'Intro.gp5', fileStoreId: 'f1', fileType: 'gp' }] }, { id: 's5', title: 'Opening', artist: 'Band B', album: 'Two', defaultTabId: 't5', tabOptions: [{ id: 't5', name: 'Intro.gp5', fileStoreId: 'f2', fileType: 'gp' }] }],
        listAudio: async () => [...(await deps.listAudio()), structuredClone(extra.meta)],
        audioBytes: async (id) => (id === 'a5' ? extra.data : deps.audioBytes(id)),
        songKeys: (s) => [`${s.artist} - ${s.title}`, ...s.tabOptions.map((t) => t.name.replace(/\.[^.]+$/, ''))],
    };
}
const SNAP = { verified: true, key: 'k', name: 'snap.mtbackup', saved: 'file' };
const newKv = () => { const m = new Map(); return { get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => { m.delete(k); } }; };

function fakeStores() {
    const stored = new Map([['f1', bytes('gp5 score one')], ['f2', bytes('gp5 score two')]]);
    const audio = new Map([
        ['a1', { meta: { id: 'a1', name: 'take.mp3', type: 'audio/mpeg', size: 3000, songKeys: ['The Beatles - Blackbird'] }, data: bytes('a', 3000) }],          // in the slot
        ['a2', { meta: { id: 'a2', name: 'live.mp3', type: 'audio/mpeg', size: 2000, songKeys: ['the beatles - blackbird'] }, data: bytes('b', 2000) }],         // only the audio store links it (other case)
        ['a3', { meta: { id: 'a3', name: 'demo.mp3', type: 'audio/mpeg', size: 1000, songKeys: ['Nobody - Quiet'] }, data: bytes('c', 1000) }],                  // a song with no tab file
        ['a4', { meta: { id: 'a4', name: 'stray.mp3', type: 'audio/mpeg', size: 500, songKeys: ['Gone - Song'] }, data: bytes('d', 500) }],                       // no song has this key
    ]);
    const songs = [
        { id: 's1', title: 'Blackbird', artist: 'The Beatles', album: 'White Album', defaultTabId: 't1', tabOptions: [{ id: 't1', name: 'Blackbird.gp5', fileStoreId: 'f1', fileType: 'gp' }] },
        { id: 's2', title: 'Julia', artist: 'The Beatles', album: 'White Album', defaultTabId: 't2', tabOptions: [{ id: 't2', name: 'Julia.gp5', fileStoreId: 'f2', fileType: 'gp', origin: 'pack' }] },
        { id: 's3', title: 'Quiet', artist: 'Nobody', album: 'Nothing', tabOptions: [] },
    ];
    const calls = [];
    const deps = {
        getAllSongs: async () => structuredClone(songs),
        getRecents: async () => [{ id: 'r1', librarySongId: 's1', tabId: 't1', openedAt: 5 }],
        getAllSetlists: async () => [{ id: 'l1', name: 'Friday', items: [{ id: 'i1', songId: 's2' }] }],
        settings: () => ({}),
        listSoundFonts: async () => [{ id: 'sf1', name: 'Piano.sf2', size: 4 }],
        getSoundFontData: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        listClasstab: async () => [],
        getClasstabData: async () => null,
        storedFileBytes: async (id) => { calls.push(['stored', id]); return stored.get(id) || null; },
        listAudio: async () => [...audio.values()].map((a) => structuredClone(a.meta)),
        audioBytes: async (id) => { calls.push(['audio', id]); return audio.get(id)?.data || null; },
        songKeys: (s) => [`${s.artist} - ${s.title}`],
        attachedAudio: () => [],
        videos: (key) => (key === 'Nobody - Quiet' ? [{ videoId: 'abcdefghijk', slot: 'original' }] : []),
        // buildMpak's describe mode, faked: the slot's file only, unless forced; a mapping for the first audio
        describeSong: async (song, { forceAudioIds, excludeAudioIds = [], createdAt }) => {
            const tab = song.tabOptions[0];
            const score = stored.get(tab.fileStoreId);
            const files = new Map([[`score/${tab.name}`, { blob: new Blob([score]), length: score.length }]]);
            const manifest = { format: 'mpak', version: 1, id: `pk-${song.id}`, createdAt, song: { title: song.title, artist: song.artist }, scores: [{ id: 'gp', path: `score/${tab.name}`, format: 'gp5', sha256: await sha256(score), size: score.length }], recordings: [] };
            const ids = (song.id === 's1' ? [...new Set(['a1', ...forceAudioIds])] : forceAudioIds).filter((id) => !excludeAudioIds.includes(id));
            for (const [i, id] of ids.entries()) {
                const a = audio.get(id);
                files.set(`audio/${a.meta.name}`, { audioId: id, length: a.data.length });
                const rec = { id: i ? `audio-${i}` : 'original', role: i ? 'alternate' : 'original', sources: [{ type: 'file', path: `audio/${a.meta.name}`, sha256: await sha256(a.data), size: a.data.length }] };
                if (!i) { rec.sync = { gp: 'sync/original-gp.json' }; files.set('sync/original-gp.json', enc.encode(JSON.stringify({ version: 1, anchorType: 'bar', points: [{ time: 1, bar: 1 }] }))); }
                manifest.recordings.push(rec);
            }
            return { manifest, files, packId: `pk-${song.id}` };
        },
    };
    const snapshotOf = async () => JSON.stringify([...stored].map(([k, v]) => [k, [...v]])) + JSON.stringify([...audio].map(([k, v]) => [k, v.meta, [...v.data]])) + JSON.stringify(songs);
    return { deps, calls, snapshotOf };
}
const AT = '2026-11-24T00:00:00.000Z';

test('the reader places every audio file it can tie to a song (also by the store\'s own keys, and for a song with no tab file) and lists the rest', async () => {
    const { deps } = fakeStores();
    const live = await openLiveLibrary(deps, { exportedAt: AT });
    assert.equal(live.audit.audioTotal, 4);
    assert.equal(live.audit.placed, 3);
    assert.deepEqual(live.audit.unplaced.map((u) => u.name), ['stray.mp3']);
    assert.equal(live.packs.length, 2);
    assert.ok(live.extraRecordings.has('s3'));
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'signals' });
    const d = describeConversion(plan);
    assert.ok(d.summary[0].startsWith('3 songs will get a folder'), d.summary[0]);
});

test('convert from the live stores: packs assembled with every audio file, loose files byte for byte, a song with no tab keeps its audio and video; a second run writes nothing; the stores are never changed; undo empties the tree', async () => {
    const { deps, snapshotOf } = fakeStores();
    const before = await snapshotOf();
    const live = await openLiveLibrary(deps, { exportedAt: AT });
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'signals', ambiguous: 'pack' });
    const store = createMemoryStore(); await store.open({ create: true });
    const kv = newKv();
    const res = await runConversion({ store, kv, opened: live, plan, deviceId: 'dev', snapshot: SNAP, rule: { packRule: 'signals', ambiguous: 'pack' } });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped));
    const paths = (await store.list('')).map((e) => e.path).sort();
    // Blackbird has no origin and no pack id: loose files; its two audio files and the mapping are there byte for byte
    assert.ok(paths.includes('The Beatles/White Album/Blackbird/Blackbird.gp5'));
    assert.deepEqual([...await store.read('The Beatles/White Album/Blackbird/take.mp3')], [...bytes('a', 3000)]);
    assert.deepEqual([...await store.read('The Beatles/White Album/Blackbird/live.mp3')], [...bytes('b', 2000)]);
    const bb = await readSongJson(store, 'The Beatles/White Album/Blackbird');
    assert.equal(bb.doc.recordings.length, 2);
    assert.equal(bb.doc.sync.length, 1);
    // Julia came from a pack (origin): one .mpak, assembled from the stores, opens and holds its score
    const pk = paths.find((p) => p.endsWith('Julia/Julia.mpak'));
    assert.ok(pk);
    const blob = new Blob([await store.read(pk)]);
    const opened = await openMpak({ size: blob.size, read: async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer()) });
    assert.equal(opened.manifest.scores[0].sha256, await sha256(bytes('gp5 score two')));
    // Quiet has no tab file: its audio and its video are its recordings
    const q = await readSongJson(store, 'Nobody/Nothing/Quiet');
    assert.deepEqual(q.doc.recordings.map((r) => r.sources[0].type).sort(), ['file', 'youtube']);
    assert.deepEqual([...await store.read('Nobody/Nothing/Quiet/demo.mp3')], [...bytes('c', 1000)]);
    // second run from the stores read again: nothing written, nothing changed
    const versions = JSON.stringify((await store.list('')).map((e) => [e.path, e.version]).sort());
    const live2 = await openLiveLibrary(deps, { exportedAt: AT });
    const { plan: plan2 } = await planConversion(live2, { deviceId: 'dev', packRule: 'signals', ambiguous: 'pack' });
    const { runPackBackupConversion } = await import('../src/storage/packBackupConversion.js');
    const again = await runPackBackupConversion(store, plan2, live2.source);
    assert.equal(again.ok, true);
    assert.equal(again.bytesWritten, 0);
    assert.equal(again.counts.added, 0);
    assert.equal(JSON.stringify((await store.list('')).map((e) => [e.path, e.version]).sort()), versions);
    assert.equal(await snapshotOf(), before, 'the old stores are exactly as they were');
    assert.equal((await undoConversion({ store, kv })).ok, true);
    assert.equal((await store.list('')).length, 0);
});

test('the reader and the app wiring by source: read-only calls only', async () => {
    const { readFileSync } = await import('node:fs');
    const m0 = () => readFileSync(new URL('../src/mpak.js', import.meta.url), 'utf8');
    const src = readFileSync(new URL('../src/conversionLiveSource.js', import.meta.url), 'utf8');
    assert.match(src, /lib\.getRecents\(500, \{ purge: false \}\)/);
    assert.match(src, /readOnly: true, describe: true, forceAudioIds, excludeAudioIds/);
    assert.match(m0(), /const add = \(id, slot\) => \{ if \(id && !excluded\.has\(id\)/);
    assert.doesNotMatch(src, /\b(saveAudioFile|putLibraryRecord|saveStoredFile|setItem|deleteRecord|saveRecord|setSongPackId|linkAudioFile)\b/);
    const m = readFileSync(new URL('../src/mpak.js', import.meta.url), 'utf8');
    assert.match(m, /if \(options\.describe\) return \{ manifest, files, packId \};/);
    assert.match(m, /if \(!forced\.has\(id\) && isForeignAudio\(/);
});

test('restore: waveforms are decoded one file at a time and a restore waits for them after each pack (the 373 MB stem pack crashed the tab); nothing else in the restore changed', async () => {
    const { readFileSync } = await import('node:fs');
    const m = readFileSync(new URL('../src/mpak.js', import.meta.url), 'utf8');
    assert.equal((m.match(/queuePeaks\(\(\) => decodePeaks\(audioBuf\.slice\(0\)\)/g) || []).length, 2);
    assert.doesNotMatch(m, /\n\s+decodePeaks\(audioBuf\.slice\(0\)\)\n/);
    assert.match(m, /peaksChain = peaksChain\.then\(job\)\.catch\(\(\) => \{\}\);/);
    assert.match(readFileSync(new URL('../src/mtbackup.js', import.meta.url), 'utf8'), /saveMpakToLibrary\(await b\.packSource\(entry\), \{ queryMusicBrainz: false \}\);\n\s+await peaksSettled\(\);/);
});

test('a recording that matches more than one song (a tab name two songs share) goes to none of them and the dry run names the songs it matched', async () => {
    const { deps } = fakeStores();
    const live = await openLiveLibrary(withClash(deps), { exportedAt: AT });
    assert.deepEqual(live.audit.clashes.map((c) => [c.name, c.songs]), [['intro.mp3', ['Band A - Prelude', 'Band B - Opening']]]);
    assert.ok(!live.audit.unplaced.some((u) => u.id === 'a5'), 'listed as a clash, not as a file of no song');
    for (const [, v] of live.packScores) assert.ok(!v.manifestRecordings.some((r) => r.sources.some((x) => x.path === 'audio/intro.mp3')));
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'loose' });
    assert.equal(plan.files.some((f) => f.to.endsWith('/intro.mp3')), false, 'no song gets the file');
    const d = describeConversion(plan, { audit: live.audit });
    assert.ok(d.parked.includes('Not carried: intro.mp3 (1 KB) matches more than one song (Band A - Prelude, Band B - Opening), so it goes to none of them.'), d.parked.join('\n'));
    // and the files that match one song still go to it
    assert.ok(live.audit.placed >= 3);
});
