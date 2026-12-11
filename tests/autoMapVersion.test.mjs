// Run with: node --test tests/autoMapVersion.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

function makeMemStorage() {
    const mem = new Map();
    return {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, v),
        removeItem: (k) => mem.delete(k),
        key: (i) => [...mem.keys()][i] ?? null,
        get length() { return mem.size; },
    };
}

test('autoMapVersion persists through saveRecord, collectAudioSync, mergeAudioSync, and isAutoMapOutdated', async () => {
    globalThis.localStorage ??= makeMemStorage();
    globalThis.localStorage.setItem('majestictab_library_here', '1');
    const { saveRecord, loadRecord, collectAudioSync, mergeAudioSync, AUTO_MAP_VERSION, isAutoMapOutdated } = await import('../src/audioSync/syncStore.js');
    const storage = makeMemStorage();
    const media = { kind: 'local', audioId: 'a1', name: 'track.mp3' };
    const autoPts = [
        { id: 'p0', barIndex: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'auto' },
        { id: 'p1', barIndex: 1, occurrence: 0, pos: 0, timeMs: 3000, source: 'auto' },
    ];

    const saved = saveRecord('song1', media, autoPts, storage, 100, 'bar', { autoMapVersion: 1 });
    assert.equal(saved.autoMapVersion, 1);
    assert.equal(loadRecord('song1', media, storage).autoMapVersion, 1);
    assert.equal(isAutoMapOutdated(saved, AUTO_MAP_VERSION), false);
    assert.equal(isAutoMapOutdated(saved, 2), true);

    // Manual edit keeping an auto point preserves autoMapVersion
    const edited = saveRecord('song1', media, [
        { ...autoPts[0], timeMs: 1100, source: 'manual' },
        autoPts[1],
    ], storage, 200, 'bar');
    assert.equal(edited.autoMapVersion, 1);

    // Backup round-trip preserves autoMapVersion
    const collected = collectAudioSync(storage);
    const storage2 = makeMemStorage();
    mergeAudioSync(collected, { wipe: true }, storage2);
    assert.equal(loadRecord('song1', media, storage2).autoMapVersion, 1);

    // Manual-only, borrowed, inherited, and stale records are never flagged as outdated
    assert.equal(isAutoMapOutdated({ points: [{ source: 'manual' }] }, 2), false);
    assert.equal(isAutoMapOutdated({ points: autoPts, autoMapVersion: 1, borrowed: true }, 2), false);
    assert.equal(isAutoMapOutdated({ points: autoPts, autoMapVersion: 1, inherited: true }, 2), false);
    assert.equal(isAutoMapOutdated({ points: autoPts, autoMapVersion: 1, mappingStale: true }, 2), false);
});

test('migrateAutoMapRecords marks legacy auto-mapped records as version 1 and leaves manual or versioned ones alone', async () => {
    globalThis.localStorage ??= makeMemStorage();
    globalThis.localStorage.setItem('majestictab_library_here', '1');
    const { saveRecord, loadRecord, migrateAutoMapRecords } = await import('../src/audioSync/syncStore.js');
    const storage = makeMemStorage();

    const mAutoLegacy = { kind: 'local', audioId: 'legacy', name: 'legacy.mp3' };
    const mManual = { kind: 'local', audioId: 'manual', name: 'manual.mp3' };
    const mVersioned = { kind: 'local', audioId: 'v2', name: 'v2.mp3' };

    saveRecord('s1', mAutoLegacy, [{ id: 'p0', barIndex: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'auto' }], storage, 10);
    saveRecord('s1', mManual, [{ id: 'p0', barIndex: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'manual' }], storage, 10);
    saveRecord('s1', mVersioned, [{ id: 'p0', barIndex: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'auto' }], storage, 10, 'bar', { autoMapVersion: 2 });

    assert.equal(loadRecord('s1', mAutoLegacy, storage).autoMapVersion, undefined);
    const count = migrateAutoMapRecords(storage);
    assert.equal(count, 1);
    assert.equal(loadRecord('s1', mAutoLegacy, storage).autoMapVersion, 1);
    assert.equal(loadRecord('s1', mManual, storage).autoMapVersion, undefined);
    assert.equal(loadRecord('s1', mVersioned, storage).autoMapVersion, 2);

    // Running again is a no-op
    assert.equal(migrateAutoMapRecords(storage), 0);
});

test('backfillAutoMapVersion marks existing auto sync files in folder library as version 1 and writeMappingFile writes autoMapVersion', async () => {
    const { createMemoryStore } = await import('../src/storage/memoryStore.js');
    const { readText, writeText } = await import('../src/storage/contract.js');
    const { backfillAutoMapVersion } = await import('../src/folderLibrary.js');
    const { writeMappingFile } = await import('../src/folderLibraryWrite.js');

    const store = createMemoryStore();
    const songPath = 'Artist/Album/Song';
    const autoRel = 'sync/rec-auto.json';
    const manualRel = 'Tab/sync/rec-manual.json';
    const v2Rel = 'Tab/sync/rec-v2.json';

    const autoDoc = { version: 1, recording: 'rec-auto', anchorType: 'bar', scoreSha256: 'a'.repeat(64), points: [{ bar: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'auto' }] };
    const manualDoc = { version: 1, recording: 'rec-manual', anchorType: 'bar', scoreSha256: 'a'.repeat(64), points: [{ bar: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'manual' }] };
    const v2Doc = { version: 1, recording: 'rec-v2', anchorType: 'bar', scoreSha256: 'a'.repeat(64), autoMapVersion: 2, points: [{ bar: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'auto' }] };

    await writeText(store, `${songPath}/${autoRel}`, JSON.stringify(autoDoc, null, 2));
    await writeText(store, `${songPath}/${manualRel}`, JSON.stringify(manualDoc, null, 2));
    await writeText(store, `${songPath}/${v2Rel}`, JSON.stringify(v2Doc, null, 2));

    const roots = [{ kind: 'song', path: songPath, hidden: false }];
    const inputsByPath = new Map([[songPath, {
        inputs: {
            syncData: { [autoRel]: structuredClone(autoDoc) },
            tabSyncData: { [manualRel]: structuredClone(manualDoc), [v2Rel]: structuredClone(v2Doc) },
        },
    }]]);

    const updated = await backfillAutoMapVersion(store, roots, inputsByPath);
    assert.equal(updated, 1);

    const diskAuto = JSON.parse(await readText(store, `${songPath}/${autoRel}`));
    const diskManual = JSON.parse(await readText(store, `${songPath}/${manualRel}`));
    const diskV2 = JSON.parse(await readText(store, `${songPath}/${v2Rel}`));
    assert.equal(diskAuto.autoMapVersion, 1);
    assert.equal(diskManual.autoMapVersion, undefined);
    assert.equal(diskV2.autoMapVersion, 2);
    assert.equal(inputsByPath.get(songPath).inputs.syncData[autoRel].autoMapVersion, 1);

    // Running again is a no-op
    assert.equal(await backfillAutoMapVersion(store, roots, inputsByPath), 0);

    // writeMappingFile writes autoMapVersion when passed and strips it when replaced by manual points
    const view = {
        path: songPath,
        scores: [{ sha256: 'a'.repeat(64), sources: [{ kind: 'tab-folder', dir: 'Tab' }] }],
        recordings: [{ id: 'rec-auto', syncs: [{ score: 'a'.repeat(64), origins: [{ kind: 'song.json', file: autoRel }] }] }],
    };
    const w1 = await writeMappingFile(store, view, {
        scoreSha: 'a'.repeat(64),
        recordingId: 'rec-auto',
        anchorType: 'bar',
        points: [{ bar: 0, occurrence: 0, pos: 0, timeMs: 1200, source: 'auto' }],
        autoMapVersion: 3,
    });
    assert.equal(w1.ok, true);
    assert.equal(JSON.parse(await readText(store, `${songPath}/${autoRel}`)).autoMapVersion, 3);

    const w2 = await writeMappingFile(store, view, {
        scoreSha: 'a'.repeat(64),
        recordingId: 'rec-auto',
        anchorType: 'bar',
        points: [{ bar: 0, occurrence: 0, pos: 0, timeMs: 1300, source: 'manual' }],
    });
    assert.equal(w2.ok, true);
    assert.equal(JSON.parse(await readText(store, `${songPath}/${autoRel}`)).autoMapVersion, undefined);
});
