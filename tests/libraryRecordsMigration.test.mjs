// Run with: node --test tests/libraryRecordsMigration.test.mjs
// Planner, dry run and executor for the move from library.json to _library/ records, on memoryStore and a backup-shaped object.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeText, readText } from '../src/storage/contract.js';
import { planLibraryMigration } from '../src/storage/libraryMigrationPlan.js';
import { planRecordsMigration, describeRecordsMigration, runRecordsMigration } from '../src/storage/libraryRecordsMigration.js';
import { readRecord, readPins, listRecords, readAllRecents, setlistFileStem, deviceFileStem, recordPath, pinFileStem } from '../src/storage/libraryRecords.js';
import { readSongJson } from '../src/storage/songJson.js';
import { readTombstones } from '../src/storage/libraryTombstones.js';

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
const H1 = '1'.repeat(64), H2 = '2'.repeat(64);
const tab = (id, fileStoreId, name, sha256) => ({ id, fileStoreId, name, fileType: 'gp', ...(sha256 ? { sha256 } : {}) });

function fixture() {
    const library = {
        format: 'majestictab_library', version: 1,
        songs: [
            { id: 's1', title: 'Blackbird', artist: 'The Beatles', album: 'White Album', addedAt: 1, pinned: true, defaultTabId: 't2', tabOptions: [tab('t1', 'f1', 'a.gp5', H1), tab('t2', 'f2', 'b.gp5', H2)] },
            { id: 's2', title: 'Yesterday', artist: 'The Beatles', album: 'Help', addedAt: 2, tabOptions: [tab('t3', 'f3', 'y.gp5')] },
            { id: 's3', title: 'Ghost', artist: 'X', album: 'Y', addedAt: 3, packId: 'pack3', tabOptions: [] },
        ],
        recents: [
            { id: 's1_recent', librarySongId: 's1', tabId: 't1', openedAt: 500 },
            { id: 's2_recent', librarySongId: 's2', tabId: null, openedAt: 900 },
            { id: 'x_recent', librarySongId: 'gone', openedAt: 100 },
        ],
        setlists: [
            { id: 'setlist_1', name: 'Friday', createdAt: 5, updatedAt: 6, items: [{ id: 'i1', songId: 's1', tabId: 't1' }, { id: 'i2', songId: 's2', tabId: null }, { id: 'i3', songId: 'gone', tabId: null }] },
        ],
        collections: [{ id: 'c1', name: 'Old' }],
    };
    const storedFiles = [{ id: 'f1', name: 'a.gp5', size: 1 }, { id: 'f2', name: 'b.gp5', size: 1 }, { id: 'f3', name: 'y.gp5', size: 1 }];
    const migration = planLibraryMigration({ songs: library.songs, storedFiles, setlists: library.setlists, recents: library.recents });
    const settings = { majestictab_pinned_artists: JSON.stringify(['The Beatles', 'Queen']), majestictab_classtab_pins: JSON.stringify({ composers: ['Sor'], pieces: [{ composer: 'Sor', title: 'Study 1' }] }) };
    const tombstones = { version: 1, items: { 'p:s3': { at: 777 }, 'p:nobody': { at: 1 }, 's:font': { at: 2 } } };
    return { library, migration, settings, tombstones };
}

test('the planner turns a backup-shaped library into setlist, recents, pin, tombstone and song pin records', () => {
    const { library, migration, settings, tombstones } = fixture();
    const plan = planRecordsMigration(deepFreeze({ library, migration, settings, tombstones, deviceId: 'laptop', now: 4000 }));
    const sl = plan.setlists[0].doc;
    assert.equal(plan.setlists[0].stem, 'setlist_1');
    assert.equal(sl.name, 'Friday');
    const p1 = migration.songs.find((s) => s.songId === 's1').path, p2 = migration.songs.find((s) => s.songId === 's2').path;
    assert.deepEqual(sl.entries, [{ id: 'i1', path: p1, sha256: H1 }, { id: 'i2', path: p2, sha256: null }]);
    assert.deepEqual(plan.recents.doc.entries, [{ path: p2, sha256: null, openedAt: 900 }, { path: p1, sha256: H1, openedAt: 500 }]);
    assert.equal(plan.recents.stem, 'laptop');
    assert.deepEqual(plan.pins.map((p) => [p.doc.kind, p.doc.name, p.doc.composer ?? null, p.doc.pinnedAt]).sort(), [
        ['artist', 'Queen', null, 4000], ['artist', 'The Beatles', null, 4000], ['composer', 'Sor', null, 4000], ['piece', 'Study 1', 'Sor', 4000],
    ]);
    assert.deepEqual(plan.songPins, [{ songId: 's1', path: p1 }]);
    const p3 = migration.songs.find((s) => s.songId === 's3').path;
    assert.deepEqual(plan.tombstones.map((t) => t.doc.path), [p3]);
    assert.equal(plan.tombstones[0].doc.deletedAt, 777);
    const kinds = plan.unmapped.map((u) => u.kind).sort();
    assert.deepEqual(kinds, ['recent-unknown-song', 'setlist-entry-unknown-song', 'tombstone-unmapped']);
    assert.ok(plan.notes.some((n) => /collections are ignored/.test(n)));
    assert.ok(plan.notes.some((n) => /s:font/.test(n)));
    assert.ok(plan.warnings.every((w) => w.kind === 'score-hash-unknown'));
});

test('the planner changes nothing it is given and needs the migration plan for paths', () => {
    const { library, migration } = fixture();
    const before = JSON.stringify({ library, migration });
    planRecordsMigration(deepFreeze({ library, migration, deviceId: 'd', now: 1 }));
    assert.equal(JSON.stringify({ library, migration }), before);
    assert.throws(() => planRecordsMigration({ library }), TypeError);
});

test('recents without a device are reported, not guessed; a long list is capped and says so', () => {
    const { library, migration } = fixture();
    assert.equal(planRecordsMigration({ library, migration }).recents, null);
    assert.ok(planRecordsMigration({ library, migration }).unmapped.some((u) => u.kind === 'recents-without-device'));
    const capped = planRecordsMigration({ library, migration, deviceId: 'd', recentsLimit: 1 });
    assert.equal(capped.recents.doc.entries.length, 1);
    assert.ok(capped.notes.some((n) => /older recent/.test(n)));
});

test('the dry-run report counts and says library.json is untouched', () => {
    const { library, migration, settings, tombstones } = fixture();
    const { counts, lines } = describeRecordsMigration(planRecordsMigration({ library, migration, settings, tombstones, deviceId: 'd', now: 1 }));
    assert.deepEqual([counts.setlists, counts.setlistEntries, counts.recents, counts.pins, counts.songPins, counts.tombstones], [1, 2, 2, 4, 1, 1]);
    assert.ok(lines.at(-1).includes('library.json is not changed'));
    assert.ok(lines.some((l) => /could not be carried/.test(l)));
});

test('the executor writes the files, reads them back, and leaves library.json alone', async () => {
    const { library, migration, settings, tombstones } = fixture();
    const s = createMemoryStore(); await s.open({ create: true });
    await writeText(s, 'library.json', JSON.stringify(library));
    const libBefore = await readText(s, 'library.json');
    const plan = planRecordsMigration({ library, migration, settings, tombstones, deviceId: 'laptop', now: 4000 });
    const report = await runRecordsMigration(s, plan);
    assert.equal(report.verified, true, JSON.stringify(report));
    assert.equal(report.written.length, 1 + 1 + 4 + 1 + 1);       // setlist, recents, pins, tombstone, song pin
    assert.equal(await readText(s, 'library.json'), libBefore);
    const p1 = migration.songs.find((x) => x.songId === 's1').path;
    assert.equal((await readSongJson(s, p1)).doc.pinned, true);
    assert.deepEqual((await readPins(s)).artists.sort(), ['Queen', 'The Beatles']);
    assert.equal((await readRecord(s, 'setlist', setlistFileStem('setlist_1'))).doc.entries.length, 2);
    assert.equal((await readAllRecents(s)).entries[0].device, 'laptop');
    assert.equal((await readTombstones(s)).docs.length, 1);
    // nothing outside _library/ and the pinned song's folder
    const outside = [...s.dump().keys()].filter((k) => !k.startsWith('_library/') && k !== 'library.json');
    assert.deepEqual(outside, [`${p1}/song.json`]);
});

test('a second run creates nothing new and replaces nothing; changes made after the first run survive', async () => {
    const { library, migration, settings, tombstones } = fixture();
    const s = createMemoryStore(); await s.open({ create: true });
    const plan = planRecordsMigration({ library, migration, settings, tombstones, deviceId: 'laptop', now: 4000 });
    await runRecordsMigration(s, plan);
    const path = recordPath('setlist', 'setlist_1');
    const edited = JSON.parse(await readText(s, path)); edited.name = 'Edited later';
    await writeText(s, path, JSON.stringify(edited));
    const again = await runRecordsMigration(s, plan);
    assert.deepEqual(again.written, []);
    assert.equal(again.existing.length, 8);
    assert.equal(again.verified, true);
    assert.equal(JSON.parse(await readText(s, path)).name, 'Edited later');
});

test('an unreadable file already in place is reported and never replaced', async () => {
    const { library, migration, settings, tombstones } = fixture();
    const s = createMemoryStore(); await s.open({ create: true });
    await writeText(s, recordPath('setlist', 'setlist_1'), 'not json');
    const p1 = migration.songs.find((x) => x.songId === 's1').path;
    await writeText(s, `${p1}/song.json`, '{"format":"majestictab_song","version":5}');
    const report = await runRecordsMigration(s, planRecordsMigration({ library, migration, settings, tombstones, deviceId: 'laptop', now: 4000 }));
    assert.equal(report.verified, false);
    assert.deepEqual(report.unreadable.map((u) => u.path).sort(), [recordPath('setlist', 'setlist_1'), `${p1}/song.json`].sort());
    assert.equal(await readText(s, recordPath('setlist', 'setlist_1')), 'not json');
    assert.equal(JSON.parse(await readText(s, `${p1}/song.json`)).version, 5);
});

test('a song pin on an existing song.json keeps its other content', async () => {
    const { library, migration } = fixture();
    const s = createMemoryStore(); await s.open({ create: true });
    const p1 = migration.songs.find((x) => x.songId === 's1').path;
    await writeText(s, `${p1}/song.json`, JSON.stringify({ format: 'majestictab_song', version: 1, defaultTab: 'x', 'x-future': 1 }));
    const report = await runRecordsMigration(s, planRecordsMigration({ library, migration, deviceId: 'd', now: 1 }));
    assert.equal(report.verified, true);
    const doc = (await readSongJson(s, p1)).doc;
    assert.deepEqual([doc.pinned, doc.defaultTab, doc['x-future']], [true, 'x', 1]);
});

test('an album container pin is reported, collections never appear, no setlist for an id-less record', () => {
    const { migration } = fixture();
    const library = { songs: [{ id: 'c', title: 'Book', isAlbumTabContainer: true, pinned: true, tabOptions: [] }], setlists: [{ name: 'no id', items: [] }], collections: [{ id: 'k' }] };
    const plan = planRecordsMigration({ library, migration });
    assert.deepEqual(plan.unmapped.map((u) => u.kind).sort(), ['pinned-container', 'setlist-without-id']);
    assert.deepEqual(plan.songPins, []);
});
