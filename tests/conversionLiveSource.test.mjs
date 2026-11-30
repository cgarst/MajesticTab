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
function withClash(deps, audio) {
    // two songs with a tab named "Intro", and a file filed under that name: it matches both
    const extra = { meta: { id: 'a5', name: 'intro.mp3', type: 'audio/mpeg', size: 700, songKeys: ['Intro'] }, data: bytes('e', 700) };
    audio.set('a5', extra);   // the faked buildMpak reads the same store
    const songs0 = deps.getAllSongs;
    return {
        ...deps,
        getAllSongs: async () => [...(await songs0()), { id: 's4', title: 'Prelude', artist: 'Band A', album: 'One', defaultTabId: 't4', tabOptions: [{ id: 't4', name: 'Intro.gp5', fileStoreId: 'f1', fileType: 'gp' }] }, { id: 's5', title: 'Opening', artist: 'Band B', album: 'Two', defaultTabId: 't5', tabOptions: [{ id: 't5', name: 'Intro.gp5', fileStoreId: 'f2', fileType: 'gp' }] }],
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
    return { deps, calls, snapshotOf, audio };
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

test('a recording that matches more than one song (a tab name two songs share) goes to each of them and the dry run names the songs it matched', async () => {
    const { deps, audio } = fakeStores();
    const live = await openLiveLibrary(withClash(deps, audio), { exportedAt: AT });
    assert.deepEqual(live.audit.clashes.map((c) => [c.name, c.songs]), [['intro.mp3', ['Band A - Prelude', 'Band B - Opening']]]);
    assert.ok(!live.audit.unplaced.some((u) => u.id === 'a5'), 'listed as a clash, not as a file of no song');
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'loose' });
    const copies = plan.files.filter((f) => f.to.endsWith('/intro.mp3')).map((f) => f.to.split('/')[0]).sort();
    assert.deepEqual(copies, ['Band A', 'Band B'], 'each song gets its own copy');
    const d = describeConversion(plan, { audit: live.audit });
    assert.ok(d.summary.includes('1 audio file (intro.mp3; 1 KB) matches 2 songs (Band A - Prelude, Band B - Opening). Each of them gets a copy.'), d.summary.join('\n'));
    assert.ok(!d.parked.some((p) => p.includes('intro.mp3')), d.parked.join('\n'));
    // and the files that match one song still go to it
    assert.ok(live.audit.placed >= 3);
});

// ---- songs kept in the cloud only (decided 2026-11-29, "migrate in the cloud") ----
import { treeBaselineKey, CLOUD_ONLY, TREE_CURRENT_KEY, planTreeSync, buildTreeSyncReport } from '../src/storage/treeSync.js';
import { keepRule } from '../src/storage/onlineOnly.js';

/** A library whose song s6 has a tab with no file here (online-only gave it up to the cloud) and whose pack is in the old cloud layout; s7 has no pack anywhere. */
async function cloudFixture({ copy = true } = {}) {
    const { deps, snapshotOf, audio } = fakeStores();
    const score = bytes('gp5 cloud score'), take = bytes('t', 300 << 10), syncDoc = enc.encode(JSON.stringify({ version: 1, anchorType: 'bar', points: [{ time: 2, bar: 1 }] }));
    const scoreSha = await sha256(score);
    const manifest = { format: 'mpak', version: 1, id: 'pk6', song: { title: 'Cloudy', artist: 'Sky' },
        scores: [{ id: 'gp', path: 'score/Cloudy.gp5', format: 'gp5', sha256: scoreSha, size: score.length }],
        recordings: [{ id: 'original', role: 'original', sources: [{ type: 'file', path: 'audio/take.mp3', sha256: await sha256(take), size: take.length }], sync: { gp: 'sync/original-gp.json' } }] };
    const remote = createMemoryStore({ capabilities: { copy } }); await remote.open({ create: true });
    await remote.write('packs/pk6/manifest.json', enc.encode(JSON.stringify(manifest)));
    await remote.write('packs/pk6/score/Cloudy.gp5', score);
    await remote.write('packs/pk6/audio/take.mp3', take);
    await remote.write('packs/pk6/sync/original-gp.json', syncDoc);
    const songs0 = deps.getAllSongs;
    const cloudDeps = { ...deps, getAllSongs: async () => [...(await songs0()),
        { id: 'pk6', title: 'Cloudy', artist: 'Sky', album: 'Air', defaultTabId: 't6', tabOptions: [{ id: 't6', name: 'Cloudy.gp5', fileStoreId: null, fileType: 'gp', label: 'Lead' }] },
        { id: 'pk7', title: 'Lost', artist: 'Sky', album: 'Air', defaultTabId: 't7', tabOptions: [{ id: 't7', name: 'Lost.gp5', fileStoreId: null, fileType: 'gp' }] }] };
    // this device still holds a copy of the cloud recording (same bytes), and a second take the cloud pack does not have
    audio.set('a6', { meta: { id: 'a6', name: 'take.mp3', type: 'audio/mpeg', size: take.length, songKeys: ['Sky - Cloudy'] }, data: take });
    audio.set('a7', { meta: { id: 'a7', name: 'other take.mp3', type: 'audio/mpeg', size: 4000, songKeys: ['Sky - Cloudy'] }, data: bytes('o', 4000) });
    return { deps: cloudDeps, remote, take, score, snapshotOf, other: bytes('o', 4000) };
}

test('a song kept in the cloud only is moved in the cloud: its files are copied inside the cloud and stay there (online-only keeps none of a song that is not pinned), with the score\'s hash cached; the mapping comes here; the old cloud layout is untouched', async () => {
    const { deps, remote, take, score, other } = await cloudFixture();
    const before = JSON.stringify(await remote.list(''));
    const location = 's3|bucket';
    const live = await openLiveLibrary(deps, { exportedAt: AT, cloud: { remote, location } });
    assert.deepEqual([...live.cloudSongs.ids], ['pk6']);
    assert.equal(live.cloudSongs.notFound, 1, 'the song with no pack anywhere is counted');
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'pack', ambiguous: 'pack' });
    assert.equal(plan.cloud.songs, 1);
    assert.equal(plan.cloud.recordings, 1);
    const d = describeConversion(plan);
    assert.equal(d.blockers.length, 0, d.blockers.join(' '));
    assert.match(d.summary[0], /^1 song from your cloud: 2 files \(.+\) are copied inside your cloud to the new layout\. This device gets the ones it keeps, as it does after a sync; the rest stay in your cloud until they're opened\.$/);
    assert.ok(d.parked.some((l) => /1 song has no file on this device or in your cloud/.test(l)));
    assert.ok(d.notices.includes('Your old cloud library is not changed. You can remove it later in Settings to free the space.'));
    assert.ok(plan.rule.songs.find((x) => x.songId === 'pk6').decision === 'loose', 'a cloud song is stored as loose files whatever the rule');
    assert.equal(plan.rule.mode, 'pack', 'the person\'s rule is what the dry run names');

    const store = createMemoryStore(); await store.open({ create: true });
    const kv = newKv();
    const res = await runConversion({ store, kv, opened: live, plan, deviceId: 'dev', snapshot: SNAP, rule: { packRule: 'pack', ambiguous: 'pack' }, keepHere: keepRule({}).keep });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped));
    const songDir = plan.files.find((f) => f.kind === 'recording-audio' && f.archive === 'cloud:pk6').to.split('/').slice(0, -1).join('/');
    // here: song.json and the mapping, never the cloud's score or recording
    const here = (await store.list(`${songDir}/`)).map((e) => e.path.slice(songDir.length + 1)).sort();
    assert.ok(here.includes('song.json') && !here.some((p) => p.endsWith('.gp5')) && here.some((p) => p.startsWith('sync/')), here.join(', '));
    assert.ok(!here.includes('take.mp3'), 'the recording is not downloaded');
    // this device's copy of the cloud recording is not carried twice; the take only this device has comes from here, as a recording of the song
    assert.ok(!live.audit.unplaced.some((u) => u.id === 'a6' || u.id === 'a7'), JSON.stringify(live.audit.unplaced));
    assert.equal(here.filter((p) => p.endsWith('.mp3')).length, 1, here.join(', '));
    assert.deepEqual([...(await store.read(`${songDir}/${here.find((p) => p.endsWith('.mp3'))}`))], [...other]);
    const doc = (await readSongJson(store, songDir)).doc;
    assert.deepEqual(doc.recordings.map((r) => r.sources[0].path).sort(), ['other take.mp3', 'take.mp3']);
    // the cloud: the recording at its new place, byte for byte; the old layout as it was
    assert.deepEqual([...(await remote.read(`${songDir}/take.mp3`))], [...take]);
    const after = await remote.list('');
    assert.equal(JSON.stringify(after.filter((e) => e.path.startsWith('packs/'))), before, 'the old cloud layout is not changed');
    // the baseline marks it cloud-only, so the library lists it and the first sync takes it as there and unchanged
    const base = await kv.get(treeBaselineKey(location));
    assert.deepEqual(base.files[`${songDir}/take.mp3`], { l: CLOUD_ONLY, r: after.find((e) => e.path === `${songDir}/take.mp3`).version, size: take.length });
    assert.equal(await kv.get(TREE_CURRENT_KEY), location);
    // the score: copied inside the cloud too and marked cloud-only, its hash cached from the pack so the list keeps the tab without reading it
    const smallScore = plan.files.find((x) => x.archive === 'cloud:pk6' && x.to.endsWith('.gp5')).to;
    assert.deepEqual([...(await remote.read(smallScore))], [...score]);
    const scoreR = after.find((e) => e.path === smallScore).version;
    assert.deepEqual(base.files[smallScore], { l: CLOUD_ONLY, r: scoreR, size: score.length });
    assert.deepEqual(await kv.get(`scoreHash:${smallScore}`), { l: null, r: scoreR, sha256: await sha256(score) });
    assert.equal(res.manifest.counts.inCloud, 2);
    assert.equal(res.manifest.counts.bytesWritten < take.length, true, 'the recording is not counted as written here');
    // the first sync: the copied recording is there and unchanged (no upload, no download, no removal); what was written here goes up
    const sync = planTreeSync({ local: await store.list(''), remote: after, baseline: base, onlineOnly: keepRule({}) });   // online-only, the default
    assert.equal(sync.items.find((i) => i.path === `${songDir}/take.mp3`), undefined);
    assert.ok(sync.items.some((i) => i.path === `${songDir}/song.json` && i.action === 'upload'));
    assert.equal(sync.items.find((i) => i.path === smallScore), undefined, 'the score is not sent again');
    // Drive raises a file's version counter for a while after it is made: a cloud copy then looks changed in the cloud. It is listed, not received, in
    // the preview as in the result, and applying only records the new version (no bytes come down)
    const bumped = after.map((e) => (e.path === `${songDir}/take.mp3` ? { ...e, version: 'v99' } : e));
    const plan2 = planTreeSync({ local: await store.list(''), remote: bumped, baseline: base, onlineOnly: keepRule({}) });
    const it = plan2.items.find((i) => i.path === `${songDir}/take.mp3`);
    assert.equal(it.action, 'note', 'a recording kept in the cloud only: only its record changes, silently');
    const report = buildTreeSyncReport(plan2, { planned: true });
    assert.equal(report.entries.find((e) => e.path === it.path), undefined);
    assert.equal(report.counts.received, 0);
    // a score kept in the cloud only whose cloud copy moved on is still listed: the library reads its hash again from that entry
    const scorePath = `${songDir}/big.gp`;
    const withScore = { ...base, files: { ...base.files, [scorePath]: { l: CLOUD_ONLY, r: 'v1', size: 200000 } } };
    const plan3 = planTreeSync({ local: await store.list(''), remote: [...bumped, { path: scorePath, size: 200000, version: 'v2' }], baseline: withScore, onlineOnly: keepRule({}) });
    assert.equal(buildTreeSyncReport(plan3, { planned: true }).entries.find((e) => e.path === scorePath).change, 'listed');
});


test('a pinned song kept in the cloud only: its files are copied inside the cloud and also come here, recorded as in sync, so the first sync sends none of them', async () => {
    const { deps, remote, score, take } = await cloudFixture();
    const location = 's3|bucket';
    const live = await openLiveLibrary(deps, { exportedAt: AT, cloud: { remote, location } });
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'pack', ambiguous: 'pack' });
    const songDir = plan.files.find((x) => x.archive === 'cloud:pk6' && x.to.endsWith('.gp5')).to.split('/').slice(0, -1).join('/');
    const store = createMemoryStore(); await store.open({ create: true });
    const kv = newKv();
    const res = await runConversion({ store, kv, opened: live, plan, deviceId: 'dev', snapshot: SNAP, rule: { packRule: 'pack', ambiguous: 'pack' }, keepHere: keepRule({ keepRoots: [songDir] }).keep });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped));
    const remoteNow = await remote.list('');
    const base = (await kv.get(treeBaselineKey(location))).files;
    for (const [name, bytes] of [['.gp5', score], ['take.mp3', take]]) {
        const path = plan.files.find((x) => x.archive === 'cloud:pk6' && x.to.endsWith(name)).to;
        assert.deepEqual([...(await store.read(path))], [...bytes], path);
        assert.deepEqual([...(await remote.read(path))], [...bytes], path);
        assert.deepEqual(base[path], { l: (await store.stat(path)).version, r: remoteNow.find((e) => e.path === path).version, size: bytes.length });
    }
    const sync = planTreeSync({ local: await store.list(''), remote: remoteNow, baseline: { ...(await kv.get(treeBaselineKey(location))) }, onlineOnly: keepRule({ keepRoots: [songDir] }) });
    assert.deepEqual(sync.items.filter((i) => i.path.startsWith(`${songDir}/`) && /\.(gp5|mp3)$/.test(i.path) && !i.path.endsWith('other take.mp3')).map((i) => i.path), []);
});
test('songs kept in the cloud only and no reachable cloud: the dry run refuses, nothing is converted as an empty description', async () => {
    const { deps } = await cloudFixture();
    const live = await openLiveLibrary(deps, { exportedAt: AT });
    assert.equal(live.cloudSongs.unreachable, 2);
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'pack' });
    const d = describeConversion(plan);
    assert.match(d.blockers[0], /^2 songs are kept only in your cloud, and your cloud could not be reached\./);
});

test('a cloud without copy: the recording is read from the cloud and written here instead (it is never dropped)', async () => {
    const { deps, remote, take } = await cloudFixture({ copy: false });
    const live = await openLiveLibrary(deps, { exportedAt: AT, cloud: { remote, location: 'webdav|x' } });
    const { plan } = await planConversion(live, { deviceId: 'dev', packRule: 'pack' });
    const store = createMemoryStore(); await store.open({ create: true });
    const kv = newKv();
    const res = await runConversion({ store, kv, opened: live, plan, deviceId: 'dev', snapshot: SNAP, rule: { packRule: 'pack', ambiguous: 'pack' } });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped));
    const to = plan.files.find((f) => f.kind === 'recording-audio' && f.archive === 'cloud:pk6').to;
    assert.deepEqual([...(await store.read(to))], [...take]);
    assert.equal(await kv.get(TREE_CURRENT_KEY), null, 'nothing was marked cloud-only');
});
